// Codex Responses WebSocket → HTTP/SSE 桥（http_bridge）
// 客户端仍走 WS（response.create / response.append），上游走官方 HTTP stream
// 对照：CLIProxyAPI responses websocket HTTP mode + sub2api http_bridge
import axios from 'axios'
import crypto from 'node:crypto'
import { URL } from 'node:url'

import { config } from '../../../config/config.js'
import { env } from '../../../config/env.js'
import { logger } from '../../common/logger.js'
import {
  acceptWebSocketEndpoint,
  encodeWsClientText,
  encodeWsClientPong,
  encodeWsClientClose,
} from '../../common/gateway_ws_endpoint.js'
import { connectWebSocketUpstream } from '../../common/gateway_ws_upstream.js'
import { createWsFrameSniffer, parseWsClientMessage } from '../../common/gateway_ws_frame_sniffer.js'
import { hasStreamContent, IncrementalSSEParser } from './relay_sse_parser.js'
import { ResponsesStreamState, isResponsesRateLimitError } from './relay_responses_stream_state.js'
import * as groupPolicy from '../account/account_group_policy.js'
import { filterForOpenAI, codexCriticalRequestHeaders } from './relay_header_filter.js'
import { proxyResolver } from '../proxy/proxy_resolver.js'
import { getHttpsAgentForStream } from '../../common/performance_optimizer.js'
import * as upstreamErrorHelper from './relay_upstream_error_helper.js'
import { updateRateLimitCounters } from './relay_rate_limit_helper.js'
import { unifiedOpenAIScheduler } from './relay_unified_openai_scheduler.js'
import * as openaiAccountService from '../account/account_openai_service.js'
import { apiKeyService } from '../apikey/apikey_service.js'
import * as wsAuth from '../../common/gateway_ws_api_key_auth.js'
import {
  createRequestDetailMeta,
  upstreamTrace,
  buildFailedRequestDetailPayload,
  resolveOpenAIServiceTier,
  buildTokenUsagePayload,
  normalizeOpenAITokenUsage,
} from './relay_request_detail_helper.js'
import { requestDetailService } from './relay_request_detail_service.js'
import * as responsesWs from './relay_codex_responses_ws.js'
import { repairResponsesToolCallsInBody } from './relay_codex_responses_ws_tool_repair.js'
import { sanitizeOpenAICapacityShedForClient } from './relay_openai_capacity_shed.js'
import { applyOpenAIServiceTierAlias } from './relay_openai_compact_v2.js'
import { applyOpenAIPublicModelAlias, getCodexCompatibleModel } from './relay_openai_model_alias.js'
import { normalizeCodexEfforts } from './relay_codex_models_manifest.js'
import { lastResponsesEffortUpdate, rejectResponsesBackground } from './relay_responses_configuration.js'
import { modelPromoService, PROMO_SNAPSHOT } from '../pricing/pricing_model_promo_service.js'
import { admitHttpModel } from './relay_pricing_admission.js'
import { opsBuffer } from './relay_ops_metrics.js'
import { normalizeCodexBootstrapBody } from './relay_codex_bootstrap_normalize.js'
import { sendResponsesWithToolRecovery } from './relay_responses_tool_context.js'
import { parseHttpErrorBody, readHttpErrorBody } from './relay_http_error_body.js'
import {
  buildClientError,
  extractUpstreamErrorCode,
  extractSafeMessage,
  summarizeErrorForLog,
  buildWebSocketClientError,
  toClientWebSocketEvent,
} from '../../common/client_error_builder.js'
import { assertModelAccess, createWsModelAccessGuard } from './relay_model_access.js'

const MAX_WS_BRIDGE_LANE_HISTORY_BYTES = 16 * 1024 * 1024

// 提取轻量请求模板（剥离 input 避免在 lastRequestBody 重复持有多 MB 历史）
const compactBridgeRequestTemplate = (body) => {
  if (!body || typeof body !== 'object') {
    return null
  }
  const template = { ...body }
  delete template.input
  delete template.generate
  return template
}

// 保存多轮续写历史：剔除已消费的 compaction_trigger；若总字节超 16MiB 上限则放弃本地历史缓存（绝不静默截断早期指令），
// 下一轮续写将明确返回 previous_response_not_found 提示客户端携带完整上下文重发。
export const saveBridgeLaneHistory = (state, responseId, body, outputItems = []) => {
  const merged = [
    ...(Array.isArray(body?.input) ? body.input.filter((item) => item?.type !== 'compaction_trigger') : []),
    ...(Array.isArray(outputItems) ? outputItems.filter((item) => item?.type !== 'compaction_trigger') : []),
  ]
  let totalBytes = 0
  for (const item of merged) {
    totalBytes += Buffer.byteLength(JSON.stringify(item ?? null), 'utf8')
    if (totalBytes > MAX_WS_BRIDGE_LANE_HISTORY_BYTES) {
      state.lastResponseId = null
      state.inputItems = []
      state.lastRequestBody = compactBridgeRequestTemplate(body)
      state.model = body?.model ?? state.model
      logger.warn('WS bridge lane history exceeded 16MiB budget; cleared replay state to prevent silent truncation', {
        responseId,
      })
      return false
    }
  }
  state.lastResponseId = responseId
  state.inputItems = merged
  state.lastRequestBody = compactBridgeRequestTemplate(body)
  state.model = body?.model ?? state.model
  return true
}

// 会话内对话状态：支持 append / previous_response_id 增量
const createBridgeSessionState = () => ({
  model: null,
  // 累积 input（message / function_call / function_call_output 等）
  inputItems: [],
  lastResponseId: null,
  lastRequestBody: null,
  // DEC_20260905_194420 WS 多路径 cyber-policy 命中后，同连接后续 turn 直接拒绝
  cyberPolicyBlocked: false,
  cyberPolicyCode: null,
  cyberPolicyMessage: null,
})

// 仅会话级 cyber/session block 才钉死连接；invalid_prompt/content_filter 等可自愈，不封锁后续 turn
const SESSION_CYBER_BLOCK_CODES = new Set([
  'session_blocked_by_cyber_policy',
  'session_blocked',
  'conversation_blocked',
])
const SESSION_CYBER_BLOCK_MESSAGE_RE =
  /session is blocked|start a new session|blocked by cyber|cyber-security policy|网络安全策略|开启新会话|该会话已被/i

// 透传帧出站前：仅对 JSON response.create 做公开模型别名归一，其它帧原样

// 字符串字段脱敏：在真实空白上匹配，避免 JSON.stringify 后 \\t/\\n 漏 Bearer
// DEC_20260906_011816
const sanitizeCredentialText = (text) => {
  if (typeof text !== 'string' || !text) {
    return text
  }
  return text
    .replace(/Bearer[ \t\r\n]+[A-Za-z0-9._-]+/gi, 'Bearer ***')
    .replace(/\bsk-(?:proj|ant|svcacct)-[A-Za-z0-9_-]{8,}/gi, 'sk-***')
    .replace(/\bsk-[A-Za-z0-9]{8,}/g, 'sk-***')
    .replace(/https?:\/\/[^\s"']+/g, '[upstream]')
    .replace(/([?&](?:key|token|auth|password|secret|api_key)=)[^&\s"']+/gi, '$1***')
}

const sanitizeDeepValue = (value, depth = 0) => {
  if (value === null || value === undefined) {
    return value
  }
  if (depth > 8) {
    return typeof value === 'string' ? sanitizeCredentialText(value).slice(0, 4000) : value
  }
  if (typeof value === 'string') {
    return sanitizeCredentialText(value)
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDeepValue(item, depth + 1))
  }
  if (typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value)) {
      out[key] = sanitizeDeepValue(value[key], depth + 1)
    }
    return out
  }
  return value
}

export const sanitizeUpstreamBodyForDetail = (body) => {
  if (body === null || body === undefined) {
    return null
  }
  if (typeof body === 'string') {
    return sanitizeCredentialText(body).slice(0, 4000)
  }
  try {
    return sanitizeDeepValue(body)
  } catch (error) {
    console.error(error)
    try {
      return sanitizeCredentialText(String(body)).slice(0, 4000)
    } catch {
      return null
    }
  }
}

export const rewriteClientWsTextForUpstream = (text, inheritedModel) => {
  if (typeof text !== 'string' || !text.trim()) {
    return text
  }
  let message
  try {
    message = JSON.parse(text)
  } catch {
    return text
  }
  if (!message || typeof message !== 'object') {
    return text
  }
  const type = message.type || 'response.create'
  if (type !== 'response.create' && type !== 'response.append') {
    return text
  }
  const effortModel =
    message.response?.model ??
    message.model ??
    inheritedModel?.(message.stream_id ?? message.response?.stream_id ?? null)
  normalizeCodexEfforts(message, effortModel)
  normalizeCodexEfforts(message.response, effortModel)
  // 顶层 model 或 response.model
  if (typeof message.model === 'string') {
    const body = { model: message.model }
    applyOpenAIPublicModelAlias(body)
    message.model = body.model
  }
  if (message.response && typeof message.response === 'object' && typeof message.response.model === 'string') {
    const body = { model: message.response.model }
    applyOpenAIPublicModelAlias(body)
    message.response.model = body.model
  }
  if (typeof message.service_tier === 'string') {
    applyOpenAIServiceTierAlias(message)
  }
  try {
    return JSON.stringify(message)
  } catch {
    return text
  }
}

export const isSessionCyberPolicyBlock = (payload) => {
  if (!payload || typeof payload !== 'object') {
    return false
  }
  // 展开嵌套：response.failed 常把 error 放在 response.error
  const candidates = [payload, payload.error, payload.response, payload.response?.error].filter(
    (item) => item && typeof item === 'object',
  )

  for (const candidate of candidates) {
    const code = String(extractUpstreamErrorCode(candidate) || '').toLowerCase()
    if (code && SESSION_CYBER_BLOCK_CODES.has(code)) {
      return true
    }
    if (code && /session_blocked/.test(code)) {
      return true
    }
    const message = extractSafeMessage(candidate) || ''
    if (message && SESSION_CYBER_BLOCK_MESSAGE_RE.test(message)) {
      return true
    }
  }
  return false
}

// 从上游 error / response.failed 事件识别会话级 cyber policy，写入会话态
const noteCyberPolicyFromUpstream = (state, payload, pathLabel = 'ws') => {
  if (!state || !payload || typeof payload !== 'object') {
    return false
  }
  const candidates = [payload, payload.error, payload.response, payload.response?.error].filter(
    (item) => item && typeof item === 'object',
  )

  for (const candidate of candidates) {
    if (!isSessionCyberPolicyBlock(candidate)) {
      continue
    }
    // 从命中候选提取真正 code/message（嵌套 response.error 优先）
    const nestedCandidates = [candidate.response?.error, candidate.error, candidate].filter(
      (item) => item && typeof item === 'object',
    )
    let code = ''
    let message = ''
    for (const nested of nestedCandidates) {
      const nestedCode = extractUpstreamErrorCode(nested)
      const nestedMessage = extractSafeMessage(nested)
      if (nestedCode && SESSION_CYBER_BLOCK_CODES.has(nestedCode.toLowerCase())) {
        code = nestedCode
        message = nestedMessage || message
        break
      }
      if (nestedCode && /session_blocked/i.test(nestedCode)) {
        code = nestedCode
        message = nestedMessage || message
        break
      }
      if (nestedMessage && SESSION_CYBER_BLOCK_MESSAGE_RE.test(nestedMessage)) {
        code = nestedCode || code
        message = nestedMessage
        break
      }
    }
    code = code || 'session_blocked_by_cyber_policy'
    message = message || 'Session blocked by cyber policy; start a new session'
    state.cyberPolicyBlocked = true
    state.cyberPolicyCode = code
    state.cyberPolicyMessage = message
    logger.warn(`[ResponsesWS-bridge] cyber policy recorded path=${pathLabel} code=${code} message=${message}`)
    return true
  }
  return false
}

// 把 client WS 消息规范成可 POST 的 responses body
export const buildHttpResponsesBodyFromWsMessage = (message, state) => {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    throw Object.assign(new Error('Invalid WebSocket message'), { statusCode: 400 })
  }
  const type = message.type ?? 'response.create'
  if (!['response.create', 'response.append'].includes(type)) {
    throw Object.assign(new Error('Unsupported WebSocket message type'), { statusCode: 400 })
  }
  const source =
    message.response && typeof message.response === 'object' ? { ...message, ...message.response } : message
  const model = source.model ?? state.model
  rejectResponsesBackground(source)
  if (!model) {
    throw Object.assign(new Error('Missing model in response.create'), { statusCode: 400 })
  }
  const previousId = type === 'response.append' ? state.lastResponseId : source.previous_response_id
  if (previousId && previousId !== state.lastResponseId) {
    throw Object.assign(new Error('Previous response is unavailable; resend the full input context'), {
      statusCode: 400,
      code: 'previous_response_not_found',
    })
  }
  if (type === 'response.append' && !previousId) {
    throw Object.assign(new Error('response.append requires a completed response'), { statusCode: 400 })
  }
  let input = source.input ?? source.delta ?? source.items ?? source.text ?? []
  if (typeof input === 'string') {
    input = [{ role: 'user', content: input }]
  }
  if (!Array.isArray(input)) {
    throw Object.assign(new Error('Invalid response input'), { statusCode: 400 })
  }
  const body = { ...source, model, input: previousId ? [...state.inputItems, ...input] : [...input] }
  // OAuth HTTP 不持有 WS 的连接内上下文，续写必须发送完整 input
  for (const field of [
    'type',
    'response',
    'previous_response_id',
    'stream_id',
    'generate',
    'delta',
    'items',
    'temperature',
    'top_p',
    'background',
    'conversation',
    'metadata',
    'prompt_cache_retention',
    'safety_identifier',
    'truncation',
    'user',
  ]) {
    delete body[field]
  }
  if (body.max_output_tokens === null) {
    delete body.max_output_tokens
  }
  if (type === 'response.append') {
    Object.assign(body, { ...state.lastRequestBody, ...body })
  } else if (previousId && source.tools === undefined && state.lastRequestBody?.tools !== undefined) {
    body.tools = state.lastRequestBody.tools
  }
  body.model = getCodexCompatibleModel(model)
  body.stream = true
  body.store = false
  body.include = [...new Set([...(Array.isArray(source.include) ? source.include : []), 'reasoning.encrypted_content'])]
  if (source.generate === false) {
    body.generate = false
  }
  applyOpenAIServiceTierAlias(body)
  applyOpenAIPublicModelAlias(body)
  normalizeCodexEfforts(body)
  // DEC_20260904_174000 bootstrap 必须先于 repair，否则 delegation/automation 被丢弃
  return repairResponsesToolCallsInBody(normalizeCodexBootstrapBody(body).body)
}

export const completeHttpBridgeWarmup = (body, state) => {
  const response = {
    id: `resp_crs_${crypto.randomUUID().replaceAll('-', '')}`,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    model: body.model,
    output: [],
    status: 'completed',
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  }
  saveBridgeLaneHistory(state, response.id, body, [])
  return [
    { type: 'response.created', response: { ...response, status: 'in_progress' }, sequence_number: 0 },
    { type: 'response.completed', response, sequence_number: 1 },
  ]
}

const buildUpstreamHeaders = ({ accessToken, account, accountId, clientHeaders }) => {
  const incoming = clientHeaders || {}
  const headers = filterForOpenAI(incoming)
  for (const key of codexCriticalRequestHeaders) {
    if (headers[key] === undefined && incoming[key] !== undefined) {
      headers[key] = incoming[key]
    }
  }
  headers.authorization = `Bearer ${accessToken}`
  headers['chatgpt-account-id'] =
    headers['chatgpt-account-id'] || account?.accountId || account?.chatgptUserId || accountId
  headers.host = 'chatgpt.com'
  headers.accept = 'text/event-stream'
  headers['content-type'] = 'application/json'
  headers['openai-beta'] = responsesWs.mergeResponsesWebsocketBetaHeader(headers['openai-beta'])
  return headers
}

/**
 * 处理一条 WS 客户端消息：HTTP SSE 上游 → 回写 WS 事件
 */
const relayOneHttpTurn = async ({
  body,
  accessToken,
  account,
  accountId,
  accountType,
  clientHeaders,
  sendText,
  apiKeyData,
  reqMeta,
  state,
  turn,
}) => {
  if (body.generate === false) {
    for (const event of completeHttpBridgeWarmup(body, state)) {
      sendText(JSON.stringify(event))
    }
    const groupId = apiKeyData?.groupCostHoldGroupId
    const holdId = apiKeyData?.groupCostHoldMeta?.holdId || null
    if (groupId) {
      await groupPolicy.releaseGroupCostHolds(groupId, holdId)
      apiKeyData.groupCostHoldGroupId = null
      apiKeyData.groupCostHoldMeta = null
    }
    return
  }
  const captureFailure = async (statusCode, responseBody) => {
    const detail = buildFailedRequestDetailPayload({
      req: reqMeta,
      statusCode,
      durationMs: Date.now() - reqMeta.requestStartedAt,
      responseBody: sanitizeUpstreamBodyForDetail(responseBody),
      path: '/openai/v1/responses#ws-bridge',
    })
    reqMeta._opsResult = { status: statusCode, code: detail.errorCode ?? 'upstream_error' }
    await requestDetailService.captureRequestDetail(detail).catch((error) => {
      logger.error('WS bridge failed to capture request detail', { error, requestId: reqMeta.requestId })
    })
  }

  const upstreamUrl = 'https://chatgpt.com/backend-api/codex/responses'
  const contextAbortSignal = turn.controller.signal
  const headers = buildUpstreamHeaders({ accessToken, account, accountId, clientHeaders })
  const proxyResolution = proxyResolver.resolveAgent(account, 'codex')
  const axiosConfig = {
    headers,
    timeout: config.requestTimeout || 600000,
    responseType: 'stream',
    validateStatus: () => true,
    signal: contextAbortSignal,
  }
  if (proxyResolution.agent) {
    axiosConfig.httpAgent = proxyResolution.agent
    axiosConfig.httpsAgent = proxyResolution.agent
    axiosConfig.proxy = false
  } else {
    axiosConfig.httpsAgent = getHttpsAgentForStream()
  }

  let upstream
  try {
    upstream = await sendResponsesWithToolRecovery({
      body,
      signal: contextAbortSignal,
      timeoutMs: axiosConfig.timeout,
      send: (outbound, timeout) => {
        body = outbound
        return axios.post(upstreamUrl, outbound, { ...axiosConfig, timeout })
      },
    })
  } catch (error) {
    if (contextAbortSignal.aborted) {
      return
    }
    logger.error('WS bridge upstream request failed', { ...summarizeErrorForLog(error), requestId: reqMeta.requestId })
    proxyResolver.report(proxyResolution.proxyId, proxyResolution.contextKey, error)
    const networkFailure = buildClientError({ statusCode: 502, protocol: 'openai' })
    sendText(
      JSON.stringify({
        type: 'error',
        status: networkFailure.statusCode,
        ...networkFailure.body,
      }),
    )
    await captureFailure(502, { error: { message: error.message, type: 'api_error' } })
    return
  }

  if (contextAbortSignal.aborted) {
    upstream.data.destroy()
    return
  }

  // DEC_20260905_194420 bridge 成功/失败都挂上游头到 reqMeta；拿到 HTTP 响应即代理传输成功
  proxyResolver.report(proxyResolution.proxyId, proxyResolution.contextKey, null)
  reqMeta._crsUpstreamHeaders = upstream.headers
  reqMeta._crsUpstreamRequestIdHeader = account.upstreamRequestIdHeader ?? account.extra?.upstreamRequestIdHeader

  if (upstream.status >= 400) {
    await readHttpErrorBody(upstream, { signal: contextAbortSignal, timeoutMs: axiosConfig.timeout })
    const { data: errBody } = parseHttpErrorBody(upstream.data, upstream.headers?.['content-type'])
    // 内部 cyber policy 判定仍基于上游原始与降载处理后的响应体；写回客户端必须经 buildClientError 状态码归一化与脱敏双语化
    const rawCapacitySanitized = sanitizeOpenAICapacityShedForClient(errBody)
    noteCyberPolicyFromUpstream(state, rawCapacitySanitized.payload, 'http_error')
    noteCyberPolicyFromUpstream(state, errBody, 'http_error_raw')
    const errorContext = upstreamErrorHelper.buildErrorContext({
      url: upstreamUrl,
      method: 'POST',
      requestHeaders: headers,
      requestBody: body,
      model: body?.model,
      responseStatus: upstream.status,
      responseHeaders: upstream.headers,
      responseBody: errBody,
    })
    if (upstream.status === 429) {
      const retryAfter = upstreamErrorHelper.parseRetryAfter(upstream.headers)
      await unifiedOpenAIScheduler
        .markAccountRateLimited(accountId, 'openai', null, retryAfter)
        .catch((error) => logger.error('WS bridge failed to mark OpenAI rate limit', { error, accountId }))
      await upstreamErrorHelper.markTempUnavailable(accountId, 'openai', 429, retryAfter, errorContext).catch(() => {})
    } else if (upstream.status === 401 || upstream.status === 402) {
      await unifiedOpenAIScheduler
        .markAccountUnauthorized(accountId, 'openai', null, `HTTP ${upstream.status}`)
        .catch((error) => logger.error('WS bridge failed to mark OpenAI unauthorized', { error, accountId }))
      await upstreamErrorHelper
        .markTempUnavailable(accountId, 'openai', upstream.status, null, errorContext)
        .catch(() => {})
    } else if (upstream.status >= 500) {
      await upstreamErrorHelper
        .markTempUnavailable(accountId, 'openai', upstream.status, null, errorContext)
        .catch(() => {})
    }
    const clientError = buildClientError({
      statusCode: upstream.status,
      protocol: 'openai',
      upstreamBody: rawCapacitySanitized.payload?.response?.error
        ? rawCapacitySanitized.payload.response
        : rawCapacitySanitized.payload,
    })
    const clientBody = sanitizeOpenAICapacityShedForClient(clientError.body).payload
    sendText(
      JSON.stringify({
        type: 'error',
        status: clientError.statusCode,
        ...clientBody,
      }),
    )
    await captureFailure(upstream.status, errBody)
    return
  }

  const parser = new IncrementalSSEParser()
  const upstreamState = turn.upstream
  let streamError = null
  let nextSequenceNumber = 0
  let droppedPrivateEvents = 0
  const consumeEvents = (events) => {
    for (const event of events) {
      if (upstreamState.terminalType) {
        break
      }
      if (event.type === 'invalid') {
        throw new Error('Invalid upstream SSE event')
      }
      if (event.type !== 'data') {
        continue
      }
      const { data } = event
      upstreamState.observe(data)
      if (upstreamState.error) {
        noteCyberPolicyFromUpstream(state, data, data.type)
      }
      if (turn.interrupted) {
        continue
      }
      if (typeof data?.type === 'string' && data.type.startsWith('codex.')) {
        droppedPrivateEvents += 1
        continue
      }
      if (!Number.isFinite(reqMeta.firstTokenMs) && hasStreamContent(data)) {
        reqMeta.firstTokenMs = Date.now() - reqMeta.requestStartedAt
      }
      const capacitySanitized = sanitizeOpenAICapacityShedForClient(data).payload
      const outboundEvent = toClientWebSocketEvent(capacitySanitized, reqMeta?.requestId)
      if (droppedPrivateEvents > 0 && Number.isInteger(outboundEvent?.sequence_number)) {
        outboundEvent.sequence_number = nextSequenceNumber
      }
      if (Number.isInteger(outboundEvent?.sequence_number)) {
        nextSequenceNumber = outboundEvent.sequence_number + 1
      }
      sendText(JSON.stringify(outboundEvent))
      if (['response.completed', 'response.done'].includes(upstreamState.terminalType) && data.response?.id) {
        saveBridgeLaneHistory(state, data.response.id, body, data.response.output)
      }
    }
  }
  try {
    for await (const chunk of upstream.data) {
      consumeEvents(parser.feed(chunk))
      if (upstreamState.terminalType) {
        break
      }
    }
    consumeEvents(parser.finish())
  } catch (error) {
    streamError = error
    if (!contextAbortSignal.aborted) {
      logger.error('WS bridge upstream stream failed', { ...summarizeErrorForLog(error), requestId: reqMeta.requestId })
    }
  }
  const hadTerminal = Boolean(upstreamState.terminalType)
  const cancelled = !hadTerminal && contextAbortSignal.aborted
  const result = cancelled
    ? { statusCode: 499, errorCode: 'client_disconnected', errorMessage: '客户端已断开 / Client disconnected.' }
    : upstreamState.finish(streamError)
  const { model: actualModel, responseId, serviceTier: upstreamServiceTier, usage, terminalType } = upstreamState
  const usagePayload = usage && buildTokenUsagePayload({ ...normalizeOpenAITokenUsage(usage), rawUsage: usage })
  reqMeta._crsUpstreamResponseId = responseId
  reqMeta._crsUpstreamServiceTier = upstreamServiceTier
  reqMeta._crsProtocolTerminal = terminalType
  reqMeta._opsResult = {
    status: result.statusCode,
    code: result.errorCode,
    terminal: terminalType,
    disconnected: contextAbortSignal.aborted,
    interrupted: turn.interrupted,
    upstreamServiceTier,
    model: actualModel,
    hasUsage: Boolean(usage),
    inputTokens: usagePayload?.input_tokens,
    outputTokens: usagePayload?.output_tokens,
  }
  if (!hadTerminal && result.clientError && !turn.interrupted) {
    sendText(JSON.stringify(result.clientError))
  }

  if (isResponsesRateLimitError(upstreamState.error)) {
    const resetSeconds = Number(upstreamState.error?.resets_in_seconds)
    const rateLimitResetsInSeconds = Number.isFinite(resetSeconds) && resetSeconds > 0 ? resetSeconds : null
    await unifiedOpenAIScheduler
      .markAccountRateLimited(accountId, 'openai', null, rateLimitResetsInSeconds)
      .catch((error) => logger.error('WS bridge failed to mark OpenAI stream rate limit', { error, accountId }))
    await upstreamErrorHelper
      .markTempUnavailable(
        accountId,
        'openai',
        429,
        rateLimitResetsInSeconds,
        upstreamErrorHelper.buildErrorContext({
          url: upstreamUrl,
          method: 'POST',
          requestHeaders: headers,
          requestBody: body,
          model: actualModel,
          responseStatus: 429,
          responseHeaders: upstream.headers,
          responseBody: upstreamState.error,
        }),
      )
      .catch(() => {})
  }

  const detail = {
    ...result,
    stream: true,
    model: actualModel,
    timings: { afterBodyFirstTokenMs: reqMeta.firstTokenMs },
    clientInterrupted: turn.interrupted,
  }
  if (usagePayload) {
    try {
      const effectiveTier = resolveOpenAIServiceTier(upstreamServiceTier, body.service_tier)
      const charge = await apiKeyService.recordUsage(
        apiKeyData.id,
        usagePayload,
        actualModel,
        accountId,
        'openai',
        effectiveTier,
        createRequestDetailMeta(reqMeta, {
          ...detail,
          throwOnBillingFailure: true,
          billingDedupId: crypto
            .createHash('sha256')
            .update([apiKeyData.id, accountId, responseId ?? reqMeta.requestId].join(':'))
            .digest('hex'),
          billingUsage: usagePayload,
          requestBody: {
            wsBridge: true,
            model: actualModel,
            serviceTier: effectiveTier,
            reasoning: { effort: lastResponsesEffortUpdate(body.input) ?? body.reasoning?.effort },
          },
        }),
      )
      reqMeta._opsResult.serviceTier = effectiveTier
      reqMeta._opsResult.cost = charge?.ratedCost
      reqMeta.apiKey.groupCostHoldGroupId = null
      reqMeta.apiKey.groupCostHoldMeta = null
      if (!charge?.duplicate && reqMeta.rateLimitInfo) {
        await updateRateLimitCounters(
          reqMeta.rateLimitInfo,
          normalizeOpenAITokenUsage(usage),
          actualModel,
          apiKeyData.id,
          'openai',
          charge,
        ).catch((error) => logger.error('WS bridge failed to update rate limit counters', { error, accountId }))
      }
    } catch (error) {
      logger.error('Responses WebSocket bridge billing failed', { error, requestId: reqMeta.requestId })
      throw Object.assign(new Error('WebSocket billing unavailable'), {
        statusCode: 503,
        code: 'billing_unavailable',
      })
    }
  } else {
    await requestDetailService.captureUnmeteredRequest(reqMeta, {
      apiKeyId: apiKeyData.id,
      accountId,
      accountType,
      result: detail,
    })
  }
}

/**
 * 入口：把 upgrade 收成 http_bridge 会话
 * 账户在首条 response.create（已知 model）时再选号，避免握手 null 模型选错号
 */
const runOneTurn = async (args) => {
  const reqMeta = {
    ...args.reqMeta,
    body: args.body,
    _crsAccountId: args.accountId,
    _crsAccountType: args.accountType,
    requestId: crypto.randomUUID(),
    requestStartedAt: args.turn.startedAt,
    [PROMO_SNAPSHOT]: args.turn[PROMO_SNAPSHOT],
  }
  const url = new URL(reqMeta.url, `http://${reqMeta.headers.host ?? 'localhost'}`)
  const auth = await wsAuth.validateWsApiKey(reqMeta, url)
  if (!auth.ok) {
    throw Object.assign(new Error(auth.message), { statusCode: auth.status, code: auth.code })
  }
  assertModelAccess(auth.keyData, args.body.model)
  if (args.body.generate === false) {
    return relayOneHttpTurn({ ...args, reqMeta })
  }
  const rateLimit =
    typeof wsAuth.checkWsRateLimit === 'function'
      ? await wsAuth.checkWsRateLimit(auth.keyData, args.body.model)
      : { ok: true, rateLimitInfo: null }
  if (!rateLimit.ok) {
    throw Object.assign(new Error(rateLimit.message), { statusCode: rateLimit.status, code: rateLimit.code })
  }
  reqMeta.rateLimitInfo = rateLimit.rateLimitInfo
  reqMeta._serviceTier = args.body.service_tier
  reqMeta._relayOpsRequestedTier = args.turn.requestedServiceTier ?? reqMeta._serviceTier
  admitHttpModel(reqMeta, args.body.model)
  const lease = await wsAuth.acquireWsTurnConcurrency(auth.keyData)
  if (!lease.ok) {
    throw Object.assign(new Error(lease.message), { statusCode: lease.status, code: lease.code })
  }
  try {
    auth.keyData.groupCostInput = groupPolicy.groupCostInput(
      args.body, args.turn.inputBytes, reqMeta._crsBillingModel, auth.keyData.serviceRates,
    )
    await unifiedOpenAIScheduler.assertAccountForWebSocket(
      auth.keyData,
      args.accountId,
      args.body.model,
      args.apiKeyData.openaiAccountId,
    )
    reqMeta.apiKey = auth.keyData
    await relayOneHttpTurn({ ...args, reqMeta })
  } finally {
    await lease.release()
    if (!reqMeta._opsResult && args.turn.controller.signal.aborted) {
      reqMeta._opsResult = { status: 499, code: 'client_disconnected', disconnected: true }
    }
    if (reqMeta._opsResult) {
      opsBuffer.observe({
        transport: 'ws',
        stream: true,
        keyId: auth.keyData.id,
        requestId: reqMeta.requestId,
        ...upstreamTrace(reqMeta),
        model: args.body.model,
        platform: args.accountType ?? 'openai',
        account: args.accountId,
        route: auth.keyData._relayRoute?.code ?? '默认',
        durationMs: Date.now() - reqMeta.requestStartedAt,
        firstTokenMs: reqMeta.firstTokenMs,
        requestedServiceTier: reqMeta._relayOpsRequestedTier,
        ...reqMeta._opsResult,
      })
    }
  }
}

// HTTP 上游按 lane 串行；跨 lane 并行，最近回包上下文只保留每条 lane 的最新版本。
export const createHttpBridgeLanes = ({
  run,
  sendText,
  signal,
  initialModel = null,
  allowExternalPreviousResponse = false,
  buildBody = buildHttpResponsesBodyFromWsMessage,
}) => {
  const lanes = new Map()
  const recentResponses = new Map()
  let pendingBytes = 0
  let pendingCount = 0
  let blocked = null

  signal?.addEventListener(
    'abort',
    () => {
      for (const { active } of lanes.values()) {
        if (active && !active.interrupted) {
          active.controller.abort()
        }
      }
    },
    { once: true },
  )

  const getLane = (streamId) => {
    if (!lanes.has(streamId)) {
      if (streamId !== null && [...lanes.keys()].filter((key) => key !== null).length >= 32) {
        throw Object.assign(new Error('WebSocket stream limit reached'), {
          code: 'websocket_stream_limit_reached',
          statusCode: 400,
        })
      }
      lanes.set(streamId, {
        state: { ...createBridgeSessionState(), model: initialModel, allowExternalPreviousResponse },
        queue: Promise.resolve(),
        active: null,
      })
    }
    return lanes.get(streamId)
  }

  const emit = (streamId, text) => {
    if (streamId === null) {
      sendText(text)
      return
    }
    sendText(JSON.stringify({ ...JSON.parse(text), stream_id: streamId }))
  }

  // DEC_20261222_194908 HTTP 桥即时确认中断，停止下发和保存本轮输出，继续读取真实用量结算。
  const interrupt = (message, streamId) => {
    const id = message.response_id
    const active = [...lanes.entries()].filter(
      ([key, lane]) =>
        (streamId === null || key === streamId) &&
        id &&
        lane.active?.upstream.responseId === id &&
        !lane.active.upstream.terminalType &&
        !lane.active.interrupted,
    )
    if (message.mode !== 'discard_partial_items' || active.length !== 1) {
      emit(
        streamId,
        JSON.stringify({
          type: 'response.interrupt.failed',
          response_id: id,
          error:
            message.mode !== 'discard_partial_items'
              ? { code: 'unsupported_parameter', message: '仅支持丢弃部分输出 / Expected discard_partial_items.' }
              : { code: 'response_not_found', message: '未找到正在生成的响应 / No matching active response.' },
        }),
      )
      return
    }
    const [key, lane] = active[0]
    const turn = lane.active
    turn.interrupted = true
    emit(key, JSON.stringify({ type: 'response.interrupt.accepted', response_id: id }))
    emit(
      key,
      JSON.stringify({
        type: 'response.incomplete',
        sequence_number: turn.upstream.sequenceNumber + 1,
        response: {
          id,
          object: 'response',
          created_at: turn.upstream.createdAt ?? Math.floor(turn.startedAt / 1000),
          model: turn.upstream.model,
          status: 'incomplete',
          incomplete_details: { reason: 'interrupted' },
          output: [],
        },
      }),
    )
  }

  const processText = (text) => {
    let message
    let streamId = null
    let lane
    try {
      message = parseWsClientMessage(text)
      streamId = message.stream_id ?? message.response?.stream_id ?? null
      if (streamId !== null && (typeof streamId !== 'string' || !/^[A-Za-z0-9_.-]{1,256}$/.test(streamId))) {
        streamId = null
        throw Object.assign(new Error('Invalid stream_id'), { code: 'invalid_stream_id', statusCode: 400 })
      }
      if (message.type === 'response.interrupt') {
        interrupt(message, streamId)
        return Promise.resolve()
      }
      if (message.type === 'response.steer') {
        throw Object.assign(new Error('Mid-turn steering requires native WebSocket transport'), {
          code: 'steering_not_supported',
          statusCode: 400,
        })
      }
      lane = getLane(streamId)
      if (pendingCount >= 64 || pendingBytes + Buffer.byteLength(text) > 16 * 1024 * 1024) {
        throw Object.assign(new Error('Too many queued WebSocket requests'), {
          code: 'rate_limit_exceeded',
          statusCode: 429,
        })
      }
    } catch (error) {
      emit(streamId, JSON.stringify(buildWebSocketClientError(error)))
      return Promise.resolve()
    }
    const startedAt = Date.now()
    const turn = {
      startedAt,
      [PROMO_SNAPSHOT]: modelPromoService.capture(startedAt),
      requestedServiceTier: message.response?.service_tier ?? message.service_tier,
    }
    const bytes = Buffer.byteLength(text)
    turn.inputBytes = bytes
    pendingBytes += bytes
    pendingCount += 1
    const task = lane.queue
      .then(async () => {
        if (signal?.aborted) {
          return
        }
        if (blocked) {
          throw Object.assign(new Error(blocked.message), {
            code: blocked.code,
            statusCode: blocked.statusCode,
          })
        }
        const previousId = message.previous_response_id ?? message.response?.previous_response_id
        if (previousId && previousId !== lane.state.lastResponseId) {
          const parent = recentResponses.get(previousId)
          if (!parent && !allowExternalPreviousResponse) {
            throw Object.assign(new Error('Previous response is unavailable; resend the full input context'), {
              code: 'previous_response_not_found',
              statusCode: 400,
            })
          }
          if (parent) {
            lane.state = { ...parent.state, inputItems: [...parent.state.inputItems] }
          }
        }
        const oldId = lane.state.lastResponseId
        const body = buildBody(message, lane.state)
        turn.controller = new AbortController()
        turn.upstream = new ResponsesStreamState({ model: body.model })
        lane.active = turn
        try {
          await run(
            body,
            lane.state,
            (output) => {
              if (!turn.interrupted && !signal?.aborted) {
                emit(streamId, output)
              }
            },
            turn,
          )
        } finally {
          lane.active = null
          if (lane.state.cyberPolicyBlocked) {
            blocked = {
              code: lane.state.cyberPolicyCode,
              message: lane.state.cyberPolicyMessage,
              statusCode: 403,
            }
          }
        }
        if (!turn.interrupted && lane.state.lastResponseId !== oldId) {
          if (recentResponses.get(oldId)?.owner === streamId) {
            recentResponses.delete(oldId)
          }
          if (!lane.state.lastResponseId) {
            return
          }
          recentResponses.set(lane.state.lastResponseId, {
            owner: streamId,
            state: { ...lane.state, inputItems: [...lane.state.inputItems] },
          })
        }
      })
      .catch((error) => {
        logger.error('Responses WebSocket bridge turn failed', error)
        if (error.code === 'billing_unavailable') {
          blocked = { code: error.code, message: error.message, statusCode: 503 }
        }
        if (!signal?.aborted && !turn.interrupted) {
          emit(streamId, JSON.stringify(buildWebSocketClientError(error)))
        }
      })
      .finally(() => {
        pendingBytes -= bytes
        pendingCount -= 1
      })
    lane.queue = task
    return task
  }

  return { processText, drain: () => Promise.all([...lanes.values()].map((lane) => lane.queue)) }
}

export const handleResponsesWebSocketHttpBridge = async (
  req,
  socket,
  head,
  { apiKeyData, releaseAuth = async () => {}, initialModel = null, preselectedAccountId = null } = {},
) => {
  const sessionId = req.headers['session-id'] || req.headers['session_id'] || req.headers['x-session-id'] || null
  const sessionHash = sessionId ? crypto.createHash('sha256').update(String(sessionId)).digest('hex') : null

  // 连接级 abort：客户端断开则中止进行中的上游 SSE
  const connectionAbort = new AbortController()
  const accountId = preselectedAccountId
  const ensureAccount = async (requestedModel = null) => {
    const selected = await unifiedOpenAIScheduler.selectAccountForApiKey(apiKeyData, sessionHash, requestedModel, {
      deferGroupAdmission: true,
    })
    if (selected.accountType !== 'openai') {
      throw new Error('http_bridge requires OpenAI OAuth account')
    }
    let selectedAccount = await openaiAccountService.getAccount(selected.accountId)
    if (openaiAccountService.isTokenExpired(selectedAccount) && selectedAccount.refreshToken) {
      await openaiAccountService.refreshAccountToken(selected.accountId)
      selectedAccount = await openaiAccountService.getAccount(selected.accountId)
    }
    const selectedToken = selected.accessToken || openaiAccountService.decrypt(selectedAccount.accessToken)
    if (!selectedToken) {
      throw new Error('Missing OpenAI access token')
    }
    return {
      accessToken: selectedToken,
      account: selectedAccount,
      accountId: selected.accountId,
      accountType: 'openai',
    }
  }

  let endpoint = null
  const lanes = createHttpBridgeLanes({
    signal: connectionAbort.signal,
    initialModel,
    sendText: (text) => endpoint.sendText(text),
    run: async (body, state, sendText, turn) => {
      assertModelAccess(apiKeyData, body.model)
      const selected = await ensureAccount(body.model)
      await runOneTurn({
        body,
        turn,
        ...selected,
        clientHeaders: req.headers,
        sendText,
        apiKeyData,
        reqMeta: req,
        state,
      })
    },
  })
  endpoint = acceptWebSocketEndpoint(req, socket, head, {
    label: 'responses-http-bridge',
    onTextMessage: (text) => {
      lanes.processText(text)
    },
    onClose: () => {
      connectionAbort.abort()
      lanes
        .drain()
        .finally(releaseAuth)
        .catch((error) => logger.error('Failed to release WebSocket bridge', error))
    },
  })

  if (!endpoint) {
    await releaseAuth()
  } else {
    logger.info(`[ResponsesWS-bridge] http_bridge connected key=${apiKeyData.id} account=${accountId || 'deferred'}`)
  }
}

// 从 WS 文本帧提取 response.create 的 model
const extractModelFromResponsesWsText = (text) => {
  try {
    const message = JSON.parse(text)
    if (!message || typeof message !== 'object') {
      return null
    }
    if (message.type && message.type !== 'response.create') {
      // 非 create 帧也可能顶层带 model
      return message.model || message.response?.model || null
    }
    const source =
      message.response && typeof message.response === 'object' ? { ...message, ...message.response } : message
    return source.model || null
  } catch {
    return null
  }
}

/**
 * 默认 passthrough 且握手无 model 时：先完成客户端 101，等首帧 response.create 带 model 后再选号并连上游 WSS。
 * 避免 null 模型选到不支持账户后无法重选。
 */
export const handleResponsesWebSocketLazyPassthrough = async (
  req,
  socket,
  head,
  {
    apiKeyData,
    releaseAuth = async () => {},
    sessionId = null,
    onUpstreamTextMessage = null,
    onClientTextMessage = null,
    beforeClientText = null,
    onUpgrade = null,
    onClose = null,
    hasActiveTurns = null,
  } = {},
) => {
  const sessionHash = sessionId ? crypto.createHash('sha256').update(String(sessionId)).digest('hex') : null
  let upstreamSocket = null
  let connecting = false
  let closed = false
  const pendingTexts = []
  // 首帧无 model 时的积压上限：按字节而非仅帧数（单帧可近 8MiB，20 帧可打到 ~160MiB）
  const PENDING_MAX_FRAMES = 20
  const PENDING_MAX_BYTES = 1 * 1024 * 1024
  let pendingBytes = 0
  let clientForwardQueue = Promise.resolve()
  let forwardingBytes = 0
  let forwardingCount = 0
  const validateModelAccess = createWsModelAccessGuard(apiKeyData)

  const settleClose = async (err = null, clientDisconnected = false) => {
    if (closed) {
      return
    }
    closed = true
    connectionAbort.abort()
    try {
      if (upstreamSocket && !upstreamSocket.destroyed) {
        upstreamSocket.destroy()
      }
    } catch (e) {
      console.error(e)
    }
    try {
      if (typeof onClose === 'function') {
        onClose(err)
      }
    } catch (e) {
      console.error(e)
    }
    try {
      await clientForwardQueue
      await endpoint?._crsBridgeDrain?.()
      await releaseAuth({ clientDisconnected })
    } catch (e) {
      console.error(e)
    }
  }

  const connectionAbort = new AbortController()
  const openUpstream = async ({ selected, account, accessToken }) => {
    const isChatGptOAuth = Boolean(account.accountId || account.chatgptUserId)
    const targetUrl = responsesWs.resolveResponsesUpstreamWebSocketUrl({
      pathname: (req.url ?? '').split('?')[0],
      search: '',
      isChatGptOAuth,
    })
    const headers = responsesWs.buildResponsesWebsocketUpstreamHeaders({
      accessToken,
      account,
      accountId: selected.accountId,
      clientHeaders: req.headers,
    })
    const proxyResolution = proxyResolver.resolveAgent(account, 'codex')
    const connection = await connectWebSocketUpstream({
      targetUrl,
      headers,
      agent: proxyResolution.agent,
      signal: connectionAbort.signal,
    })
    req._crsUpstreamHeaders = connection.headers
    req._crsUpstreamRequestIdHeader = account.upstreamRequestIdHeader ?? account.extra?.upstreamRequestIdHeader ?? null
    return {
      upSocket: connection.socket,
      head: connection.head,
      accountId: selected.accountId,
      proxyResolution,
    }
  }

  let endpoint = null
  const enqueueClientText = (text) => {
    const bytes = Buffer.byteLength(text)
    if (forwardingCount >= 64 || forwardingBytes + bytes > 16 * 1024 * 1024) {
      endpoint.sendText(
        JSON.stringify(
          buildWebSocketClientError(
            Object.assign(new Error('Too many queued WebSocket requests'), {
              statusCode: 429,
              code: 'rate_limit_exceeded',
            }),
          ),
        ),
      )
      return
    }
    forwardingBytes += bytes
    forwardingCount += 1
    socket.pause()
    clientForwardQueue = clientForwardQueue
      .then(async () => {
        if (closed) {
          return
        }
        const admission = await beforeClientText?.(text)
        if (closed) {
          return
        }
        onClientTextMessage?.(text)
        upstreamSocket.write(encodeWsClientText(rewriteClientWsTextForUpstream(text, () => admission?.model)))
      })
      .catch((error) => {
        logger.error('WebSocket request rejected', error)
        if (!closed) {
          endpoint.sendText(JSON.stringify(buildWebSocketClientError(error)))
        }
      })
      .finally(() => {
        forwardingBytes -= bytes
        forwardingCount -= 1
        if (!closed && forwardingCount === 0 && !upstreamSocket.writableNeedDrain) {
          socket.resume()
        }
      })
  }
  endpoint = acceptWebSocketEndpoint(req, socket, head, {
    label: 'responses-lazy-passthrough',
    onTextMessage: async (text) => {
      if (closed) {
        return
      }
      try {
        validateModelAccess(text)
      } catch (error) {
        const rejected =
          error.code === 'model_not_allowed'
            ? error
            : {
                statusCode: 400,
                code: 'invalid_request_error',
                message: 'WebSocket 请求格式无效 / Invalid WebSocket request.',
              }
        endpoint.sendText(JSON.stringify(buildWebSocketClientError(rejected)))
        return
      }

      // 已切入 http_bridge：必须优先处理，否则 !upstreamSocket 会再次入队并重选号
      if (endpoint._crsBridgeMode && typeof endpoint._crsBridgeProcess === 'function') {
        endpoint._crsBridgeProcess(text).catch((error) => {
          console.error(error)
          if (!closed) {
            endpoint.sendText(JSON.stringify(buildWebSocketClientError(error)))
          }
        })
        return
      }

      // 已连上游 WSS：转发
      if (upstreamSocket && !upstreamSocket.destroyed) {
        enqueueClientText(text)
        return
      }

      // 上游未就绪：入队；首次解析到 model 后选号并分流 passthrough / http_bridge
      const frameBytes = Buffer.byteLength(typeof text === 'string' ? text : String(text ?? ''), 'utf8')
      if (pendingTexts.length >= PENDING_MAX_FRAMES || pendingBytes + frameBytes > PENDING_MAX_BYTES) {
        endpoint.sendText(
          JSON.stringify(
            buildWebSocketClientError({
              statusCode: 400,
              code: 'invalid_request_error',
              message:
                '等待模型名称时积压的消息过多，请先指定模型 / Too many pending messages. Specify the model first.',
            }),
          ),
        )
        endpoint.close(1009, 'pending overflow')
        settleClose(new Error('pending overflow'))
        return
      }
      pendingTexts.push(text)
      pendingBytes += frameBytes
      if (connecting) {
        return
      }
      const model = pendingTexts.map(extractModelFromResponsesWsText).find(Boolean)
      if (!model) {
        return
      }
      // 选号传原始 model；白名单候选含公开别名，避免破坏账户映射键
      connecting = true
      ;(async () => {
        const selected = await unifiedOpenAIScheduler.selectAccountForApiKey(apiKeyData, sessionHash, model, {
          deferGroupAdmission: true,
        })
        if (selected.accountType && selected.accountType !== 'openai') {
          throw new Error('Responses WS requires OpenAI OAuth account')
        }
        let account = await openaiAccountService.getAccount(selected.accountId)
        if (!account) {
          throw new Error('OpenAI account not found')
        }
        if (openaiAccountService.isTokenExpired(account) && account.refreshToken) {
          await openaiAccountService.refreshAccountToken(selected.accountId)
          account = await openaiAccountService.getAccount(selected.accountId)
        }
        const accessToken = selected.accessToken || openaiAccountService.decrypt(account.accessToken)
        if (!accessToken) {
          throw new Error('missing accessToken')
        }

        const mode = resolveResponsesWsMode({ account })
        if (closed) {
          return
        }
        if (mode === 'http_bridge') {
          logger.info(
            `[ResponsesWS] lazy→http_bridge key=${apiKeyData.id} account=${selected.accountId} model=${model}`,
          )
          try {
            if (typeof onUpgrade === 'function') {
              // selfBilled：runOneTurn 内已按 turn 记 usage，禁止 app 外层再兜底 request_count
              onUpgrade({ accountId: selected.accountId, model, selfBilled: true })
            }
          } catch (e) {
            console.error(e)
          }
          const lanes = createHttpBridgeLanes({
            signal: connectionAbort.signal,
            initialModel: model,
            sendText: (outputText) => endpoint.sendText(outputText),
            run: (body, state, sendText, turn) =>
              runOneTurn({
                body,
                turn,
                accessToken,
                account,
                accountId: selected.accountId,
                accountType: 'openai',
                clientHeaders: req.headers,
                sendText,
                apiKeyData,
                reqMeta: req,
                state,
              }),
          })
          const { processText } = lanes
          // 先置 bridge 标志，再冲刷队列，避免冲刷期间新帧误入 connecting 路径
          endpoint._crsBridgeMode = true
          endpoint._crsBridgeProcess = processText
          endpoint._crsBridgeDrain = lanes.drain
          connecting = false
          const queued = pendingTexts.splice(0, pendingTexts.length)
          pendingBytes = 0
          await Promise.all(queued.map(processText))
          return
        }

        // passthrough：连上游 WSS
        const opened = await openUpstream({ selected, account, accessToken })
        if (closed) {
          try {
            opened.upSocket.destroy()
          } catch (e) {
            console.error(e)
          }
          return
        }
        upstreamSocket = opened.upSocket
        upstreamSocket.on('drain', () => {
          if (!closed && forwardingCount === 0) {
            socket.resume()
          }
        })
        socket.on('drain', () => {
          if (!closed) {
            upstreamSocket.resume()
          }
        })
        connecting = false
        logger.info(
          `[ResponsesWS] lazy passthrough connected key=${apiKeyData.id} account=${opened.accountId} model=${model}`,
        )
        try {
          if (typeof onUpgrade === 'function') {
            onUpgrade({ accountId: opened.accountId, model })
          }
        } catch (e) {
          console.error(e)
        }

        const upSniffer = createWsFrameSniffer({
          label: 'lazy-up-decode',
          onParseError: (error) => {
            endpoint.close(1011, 'invalid upstream message')
            settleClose(error)
          },
          onCloseFrame: (payload) => {
            upstreamSocket.end(encodeWsClientClose(payload))
          },
          onTextMessage: (upText) => {
            // 跟踪 turn 终端事件：response.created 后无 terminal 就关 = 半截失败
            let parsed
            try {
              parsed = JSON.parse(upText)
            } catch {
              // 非 JSON 忽略
            }
            let clientText = upText
            if (parsed) {
              const eventType = parsed && parsed.type
              if (eventType === 'response.created') {
                endpoint._crsTurnStarted = true
                endpoint._crsTurnTerminal = false
              } else if (
                eventType === 'response.completed' ||
                eventType === 'response.failed' ||
                eventType === 'response.done' ||
                eventType === 'error'
              ) {
                endpoint._crsTurnTerminal = true
              }
              const sanitized = sanitizeOpenAICapacityShedForClient(parsed).payload
              const output = toClientWebSocketEvent(
                sanitized,
                req.requestId ?? req._crsUpstreamHeaders?.['x-request-id'],
              )
              if (output !== parsed) {
                clientText = JSON.stringify(output)
              }
            }

            if (typeof onUpstreamTextMessage === 'function') {
              try {
                onUpstreamTextMessage(upText)
              } catch (e) {
                console.error(e)
              }
            }
            if (!endpoint.sendText(clientText)) {
              upstreamSocket.pause()
            }
          },
          onPing: (payload) => {
            // 本服务作为上游 WS 客户端，必须回 masked Pong，否则上游心跳超时断连
            try {
              if (upstreamSocket && !upstreamSocket.destroyed) {
                upstreamSocket.write(encodeWsClientPong(payload || Buffer.alloc(0)))
              }
            } catch (error) {
              console.error(error)
            }
          },
        })

        upstreamSocket.on('data', (chunk) => {
          upSniffer.push(chunk)
        })
        if (opened.head.length) {
          upSniffer.push(opened.head)
        }
        upstreamSocket.on('error', (err) => {
          console.error(err)
          // 先发终端 error frame 再 settleClose，避免 closed 抢先导致无说明断连
          // DEC_20260905_155232
          try {
            if ((hasActiveTurns?.() ?? (endpoint._crsTurnStarted && !endpoint._crsTurnTerminal)) && !closed) {
              endpoint.sendText(
                JSON.stringify({
                  type: 'error',
                  error: {
                    message: '上游 WebSocket 连接发生异常，请重试 / Upstream WebSocket error, please retry.',
                    type: 'api_error',
                    code: 'upstream_error',
                  },
                }),
              )
              endpoint._crsTurnTerminal = true
            }
          } catch (e) {
            console.error(e)
          }
          try {
            endpoint.close(1011, 'upstream error')
          } catch (e) {
            console.error(e)
          }
          settleClose(err)
        })
        upstreamSocket.on('close', () => {
          // active turn 无 terminal：对客户端报失败，禁止假成功 1000
          // DEC_20260904_170000 对齐 sub2api close-before-terminal
          try {
            if ((hasActiveTurns?.() ?? (endpoint._crsTurnStarted && !endpoint._crsTurnTerminal)) && !closed) {
              endpoint.sendText(
                JSON.stringify({
                  type: 'error',
                  error: {
                    message:
                      '上游连接在响应完成前意外关闭，请重试 / Upstream closed before response completed, please retry.',
                    type: 'api_error',
                    code: 'upstream_incomplete',
                  },
                }),
              )
              endpoint.close(1011, 'upstream incomplete')
            } else {
              endpoint.close(1000, 'upstream closed')
            }
          } catch (e) {
            console.error(e)
          }
          settleClose()
        })

        const queued = pendingTexts.splice(0, pendingTexts.length)
        pendingBytes = 0
        for (const pending of queued) {
          enqueueClientText(pending)
        }
        await clientForwardQueue
      })().catch((error) => {
        console.error(error)
        connecting = false
        endpoint.sendText(JSON.stringify(buildWebSocketClientError(error)))
        endpoint.close(1011, 'select failed')
        settleClose(error)
      })
    },
    onClose: (_error, clientDisconnected) => settleClose(null, clientDisconnected),
  })

  if (!endpoint) {
    await releaseAuth()
  } else {
    logger.info(`[ResponsesWS] lazy entry waiting first frame model key=${apiKeyData.id}`)
  }
}

// 模式：auto | passthrough | http_bridge
export const resolveResponsesWsMode = ({ account, forcedMode } = {}) => {
  if (forcedMode === 'passthrough' || forcedMode === 'http_bridge') {
    return forcedMode
  }
  // 账户可配置 responsesWsMode / extra.responsesWsMode（extra 可能是 JSON 字符串）
  let extra = account?.extra
  if (typeof extra === 'string') {
    try {
      extra = JSON.parse(extra)
    } catch {
      extra = null
    }
  }
  const fromAccount =
    account?.responsesWsMode ||
    (extra && typeof extra === 'object' ? extra.responsesWsMode : null) ||
    (extra && typeof extra === 'object' ? extra.openai_oauth_responses_websockets_v2_mode : null)
  if (fromAccount === 'http_bridge' || fromAccount === 'passthrough') {
    return fromAccount
  }
  // 默认 auto：OAuth 先透传；可由 env.CODEX_RESPONSES_WS_MODE 改默认
  const envMode = env.CODEX_RESPONSES_WS_MODE
  if (envMode === 'http_bridge' || envMode === 'passthrough' || envMode === 'auto') {
    return envMode === 'auto' ? 'passthrough' : envMode
  }
  return 'passthrough'
}
