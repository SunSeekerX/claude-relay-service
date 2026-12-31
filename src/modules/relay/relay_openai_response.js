import { createStreamBackpressure, createSseKeepalive } from '../../common/stream_helper.js'
import { logger } from '../../common/logger.js'
import {
  bilingualizeResponsesSseFrame,
  extractSafeMessage,
  extractUpstreamErrorCode,
  summarizeErrorForLog,
} from '../../common/client_error_builder.js'
import { apiKeyService } from '../apikey/apikey_service.js'
import { chatClientFrame, estimateChatCompletion } from './relay_chat_usage.js'
import { rewriteCapacityShedSseFrame } from './relay_openai_capacity_shed.js'
import { IncrementalSSEParser, parseSSEEvent, writeParsedSSEFrame } from './relay_sse_parser.js'
import { ResponsesStreamState, hasReportedTokenUsage } from './relay_responses_stream_state.js'
import { requestDetailService } from './relay_request_detail_service.js'
import {
  buildTokenUsagePayload,
  createRequestDetailMeta,
  normalizeOpenAITokenUsage,
  resolveOpenAIServiceTier,
} from './relay_request_detail_helper.js'

export const readOpenAIJson = async (req, response, requestedModel, protocol) => {
  const { data } = response
  const payload = data?.response ?? data
  const model = payload?.model ?? requestedModel
  const usage = hasReportedTokenUsage(payload?.usage) ? payload.usage : null
  const error = payload?.error ?? data?.error
  const failed = error || ['failed', 'cancelled', 'canceled'].includes(payload?.status)
  const result = {
    statusCode: failed && response.status < 400 ? 502 : response.status,
    errorCode: failed ? extractUpstreamErrorCode({ error }) || 'response_failed' : null,
    errorMessage: failed ? extractSafeMessage({ error }) : null,
  }
  req._crsUpstreamResponseId = payload?.id
  req._crsProtocolTerminal = payload?.status ?? null
  req._crsUpstreamServiceTier = payload?.service_tier
  const estimate =
    !usage && result.statusCode === 200 && protocol === 'chat'
      ? await estimateChatCompletion(req, model, payload)
      : null
  return { model, stream: false, usage, estimate, result }
}

// 上游 2xx 且越过最后重试点后释放多 MB 请求正文，保留下游仍需的轻量标量字段避免空对象访问
export const releaseLargeRequestBody = (req, { keepForChatEstimate = false } = {}) => {
  if (!req || typeof req !== 'object' || keepForChatEstimate) {
    return
  }
  const body = req.body && typeof req.body === 'object' ? req.body : null
  if (body) {
    const snapshot = {
      ...(body.model !== undefined ? { model: body.model } : {}),
      ...(body.stream !== undefined ? { stream: body.stream } : {}),
      ...(body.service_tier !== undefined ? { service_tier: body.service_tier } : {}),
      ...(body.n !== undefined ? { n: body.n } : {}),
      ...(body.stream_options !== undefined ? { stream_options: body.stream_options } : {}),
    }
    req._crsBodySnapshot = snapshot
    req.body = snapshot
  }
  req.rawBody = null
}

// 同一份原始事件用于协议终态、用量和首字计时。客户端离开后只读取上游，不再发送。
export const forwardOpenAIStream = async (req, res, upstream, model, protocol) => {
  const bodyMeta = req._crsBodySnapshot ?? req.body ?? {}
  const state = new ResponsesStreamState({ model, protocol, choices: bodyMeta.n })
  const parser = new IncrementalSSEParser()
  const backpressure = createStreamBackpressure(upstream.data, res)
  // 阶段二 SSE 保活：此时已收到上游 2xx 并提交响应头，长思考期间定期发注释帧防反代 524
  const keepalive = createSseKeepalive(res)
  const includeUsage = bodyMeta.stream_options?.include_usage === true
  const clientGone = () => req._crsClientGone || res.destroyed || res.writableEnded
  const forward = (frame) => {
    const event = parseSSEEvent(frame)
    if (event.type === 'invalid') {
      throw new Error('Invalid JSON in an upstream SSE event')
    }
    if (event.type === 'data') {
      const data = !event.data?.type && event.name ? { ...event.data, type: event.name } : event.data
      state.observe(data)
    } else if (event.type === 'done' && protocol === 'chat') {
      state.sawDone = true
    }
    if (clientGone()) {
      return true
    }
    const output = state.error
      ? bilingualizeResponsesSseFrame(rewriteCapacityShedSseFrame(frame))
      : protocol === 'chat'
        ? chatClientFrame(frame, event.data, includeUsage)
        : frame
    if (output !== null) {
      keepalive.touch()
    }
    return output === null || writeParsedSSEFrame(req, res, output, event)
  }

  let transportError = null
  try {
    for await (const chunk of upstream.data) {
      for (const frame of parser.feedFrames(chunk)) {
        if (!forward(frame)) {
          req._crsClientGone = !(await backpressure.waitForDrain())
        }
        if (state.terminalType || state.sawDone) {
          break
        }
      }
      if (state.terminalType || state.sawDone) {
        break
      }
    }
    if (!state.terminalType && !state.sawDone) {
      for (const frame of parser.finishFrames()) {
        if (!forward(frame)) {
          req._crsClientGone = !(await backpressure.waitForDrain())
        }
        if (state.terminalType || state.sawDone) {
          break
        }
      }
    }
  } catch (error) {
    transportError = error
    logger.error('OpenAI upstream stream failed', {
      ...summarizeErrorForLog(error),
      accountId: req._crsAccountId,
      requestId: req.requestId,
    })
  } finally {
    keepalive.stop()
    backpressure.dispose()
  }

  const hadTerminal = Boolean(state.terminalType)
  const result = state.finish(transportError)
  req._crsUpstreamResponseId = state.responseId
  req._crsProtocolTerminal = state.terminalType
  req._crsUpstreamServiceTier = state.serviceTier
  if (!hadTerminal && result.clientError && !clientGone()) {
    const prefix = result.clientError.type === 'response.failed' ? 'event: response.failed\n' : ''
    res.write(`${prefix}data: ${JSON.stringify(result.clientError)}\n\n`)
  }
  if (req._crsBridgeFailure) {
    Object.assign(result, req._crsBridgeFailure, { statusCode: 502 })
  }
  const estimate = clientGone() ? null : await state.estimateChatUsage(req)
  return { model: state.model, stream: true, usage: state.usage, estimate, result, error: state.error }
}

export const recordOpenAIUsage = async (req, apiKeyId, accountId, accountType, observation) => {
  const { model, stream, usage, estimate, result } = observation
  req._crsUsageDetailHandled = true
  if (!usage && !estimate) {
    await requestDetailService.captureUnmeteredRequest(req, {
      apiKeyId,
      accountId,
      accountType,
      result: { ...result, model, stream },
    })
    return null
  }
  req._crsRecordRelayResult?.({ ...result, hasUsage: true, final: true })
  const tokens = estimate ?? normalizeOpenAITokenUsage(usage)
  const serviceTier = resolveOpenAIServiceTier(req._crsUpstreamServiceTier, req._serviceTier)
  const settlement = await apiKeyService.recordUsage(
    apiKeyId,
    buildTokenUsagePayload({ ...tokens, rawUsage: usage }),
    model,
    accountId,
    accountType,
    serviceTier,
    createRequestDetailMeta(req, { ...result, ...estimate, stream }),
  )
  const totalTokens = (tokens.totalInputTokens ?? tokens.inputTokens) + tokens.outputTokens
  return { tokens, totalTokens, settlement }
}
