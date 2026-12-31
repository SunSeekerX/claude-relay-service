import { trackRequestTiming, timedUpstreamRequest, getRequestTimings } from '../../common/request_timing.js'
import axios from 'axios'
import crypto from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { logger } from '../../common/logger.js'
import { config } from '../../../config/config.js'
import { redis } from '../../infra/redis.js'
import { RedisKeys, TTL } from '../../infra/redis_key.js'
import { RedisLua } from '../../infra/redis_lua.js'
import { serviceRatesService } from '../payment/payment_service_rates_service.js'
import { grokAccountService } from '../account/account_grok_service.js'
import { grokScheduler } from './relay_grok_scheduler.js'
import { apiKeyService } from '../apikey/apikey_service.js'
import {
  buildTokenUsagePayload,
  normalizeOpenAITokenUsage,
  createRequestDetailMeta,
  resolveOpenAIServiceTier,
} from './relay_request_detail_helper.js'
import { updateRateLimitCounters } from './relay_rate_limit_helper.js'
import { CodexToOpenAIConverter } from './relay_codex_to_openai.js'
import { onClientDisconnect } from '../../common/client_disconnect.js'
import {
  buildClientError,
  buildGatewayClientError,
  buildResponsesEventError,
  resolveClientProtocol,
  buildAnthropicClientErrorBody,
  bilingualizeResponsesSseFrame,
  summarizeErrorForLog,
  extractSafeMessage,
  extractUpstreamErrorCode,
  isClientActionableUpstreamError,
} from '../../common/client_error_builder.js'
import { IncrementalSSEParser, parseSSEEvent } from './relay_sse_parser.js'
import {
  ResponsesStreamState,
  hasReportedTokenUsage,
  isResponsesRateLimitError,
} from './relay_responses_stream_state.js'
import { chatClientFrame, estimateChatCompletion } from './relay_chat_usage.js'
import { requestDetailService } from './relay_request_detail_service.js'
import { modelPromoService, PROMO_SNAPSHOT } from '../pricing/pricing_model_promo_service.js'
import { pricingService } from '../pricing/pricing_service.js'
import { hasGrokChargeDetails } from '../pricing/pricing_grok_tool_pricing.js'
import * as upstreamErrorHelper from './relay_upstream_error_helper.js'
import { proxyResolver } from '../proxy/proxy_resolver.js'
import { createStreamBackpressure, isStreamWritable } from '../../common/stream_helper.js'
import { getHttpsAgentForStream, getHttpsAgentForNonStream } from '../../common/performance_optimizer.js'
import * as xaiHelper from '../../common/xai_helper.js'
import { admitHttpModel } from './relay_pricing_admission.js'
import { rejectResponsesBackground } from './relay_responses_configuration.js'
import { applyFilteredResponseHeaders, pickGrokPassthroughHeaders } from './relay_header_filter.js'
import { isNonProtocolUpstreamBody, handleNonProtocolUpstream } from './relay_upstream_protocol_guard.js'
import * as grokProtocol from './relay_grok_protocol.js'
import { adaptResponsesTools, requiresResponsesToolAdapter } from './relay_responses_tools.js'
import * as claudeResponses from './translator/relay_translator_claude_responses.js'

const buildGrokUsage = (usage, endpoint, mediaBilling, estimate) => {
  const tokens = estimate ?? normalizeOpenAITokenUsage(usage ?? {})
  // xAI 原生 Chat 将推理单列，部分兼容渠道已合入 completion_tokens。保留原始回报供复核。
  const reasoning = Number(usage?.completion_tokens_details?.reasoning_tokens)
  if (
    endpoint === 'chat' &&
    usage?.completion_tokens !== undefined &&
    reasoning > 0 &&
    (usage.total_tokens === undefined ||
      Number(usage.total_tokens) === tokens.totalInputTokens + tokens.outputTokens + reasoning)
  ) {
    tokens.outputTokens += reasoning
  }
  return buildTokenUsagePayload({ ...tokens, rawUsage: usage, extras: mediaBilling })
}

/**
 * Grok / xAI 转发服务
 * OpenAI 兼容 chat/completions + responses；AbortController 清理；usage 捕获
 */

class GrokRelayService {
  async _createVideoTask({
    apiKeyId,
    requestId,
    accountId,
    model,
    body,
    reservationId = null,
    reservedCost = null,
    snapshot = modelPromoService.capture(),
  }) {
    if (!apiKeyId || !requestId) {
      return null
    }
    const duration = Number(body?.duration ?? 6)
    const reservedUsage = {
      video_output_seconds: Number.isFinite(duration) && duration > 0 ? duration : 6,
      video_resolution: body?.resolution ?? body?.video_resolution ?? body?.size,
    }
    const key = RedisKeys.session.grokVideoTask(apiKeyId, requestId)
    const task = {
      apiKeyId,
      requestId,
      accountId,
      model,
      billingUsage: JSON.stringify(this._buildMediaBillingUsage(null, { body }, 'videos_generations')),
      promoAt: snapshot.at,
      modelPromo: JSON.stringify(modelPromoService.getPromo(model, snapshot)),
      reservedCost:
        reservedCost ?? pricingService.calculateCost(reservedUsage, model, null, snapshot.at, snapshot).totalCost,
      reservedDuration: reservedUsage.video_output_seconds,
      reservationId: reservationId || '',
      status: 'processing',
      settled: false,
      createdAt: new Date().toISOString(),
    }
    const client = redis.getClientSafe()
    await client.hset(key, Object.fromEntries(Object.entries(task).map(([k, v]) => [k, String(v)])))
    await client.expire(key, TTL.grokVideoTask)
    await client.zadd(RedisKeys.session.grokVideoTaskIndex, Date.now(), `${apiKeyId}:${requestId}`)
    return task
  }

  async _claimVideoSettlement(apiKeyId, requestId, data) {
    if (!apiKeyId || !requestId) {
      return null
    }
    const status = String(data?.status ?? '').toLowerCase()
    if (
      !['completed', 'succeeded', 'done', 'failed', 'expired', 'cancelled', 'canceled'].includes(status) &&
      !data?.video?.url
    ) {
      return null
    }
    const key = RedisKeys.session.grokVideoTask(apiKeyId, requestId)
    const client = redis.getClientSafe()
    const task = await client.hgetall(key)
    if (!task || !task.requestId) {
      return null
    }
    if (task.settled === 'true') {
      return null
    }
    const settlementOwner = crypto.randomUUID()
    const claimed = await client.eval(
      RedisLua.grokVideo.claimSettlement,
      1,
      key,
      Date.now(),
      settlementOwner,
      TTL.grokVideoSettlementLease * 1000,
    )
    if (claimed !== 1) {
      return null
    }
    const duration = Number(data?.video?.duration ?? data?.duration ?? data?.video?.seconds ?? data?.seconds)
    return {
      ...task,
      settlementOwner,
      actualDuration: Number.isFinite(duration) && duration > 0 ? duration : null,
      key,
    }
  }

  async _finishVideoSettlement(task, settled, actualCost = 0) {
    if (!task?.key) {
      return
    }
    const client = redis.getClientSafe()
    const applied = await client.eval(
      RedisLua.grokVideo.finishSettlement,
      1,
      task.key,
      task.settlementOwner,
      settled ? 'completed' : 'failed',
      String(task.actualDuration ?? ''),
      String(actualCost),
      new Date().toISOString(),
    )
    if (applied !== 1) {
      return
    }
    if (task.reservationId) {
      if (typeof redis.releaseCostReservation === 'function') {
        await redis.releaseCostReservation(task.apiKeyId, task.reservationId)
      }
    }
  }

  async _reserveVideoCost(apiKeyData, model, body, snapshot = modelPromoService.capture()) {
    const duration = Number(body?.duration ?? 6)
    const usage = {
      ...this._buildMediaBillingUsage(null, { body }, 'videos_generations'),
      video_output_seconds: Number.isFinite(duration) && duration > 0 ? duration : 6,
      video_resolution: body?.resolution ?? body?.video_resolution ?? body?.size,
    }
    const estimate = pricingService.calculateCost(usage, model, null, snapshot.at, snapshot)
    const baseCost = Number(estimate.totalCost)
    const amount = await apiKeyService.calculateRatedCost(
      apiKeyData.id,
      serviceRatesService.getService('grok', model),
      baseCost,
      'grok',
      null,
      estimate.userPromoMultiplier,
    )
    const reservationId = crypto.randomUUID()
    if (typeof redis.reserveCost !== 'function') {
      throw Object.assign(new Error('Cost reservation is unavailable'), {
        statusCode: 503,
        code: 'reservation_unavailable',
      })
    }
    await redis.reserveCost(apiKeyData.id, reservationId, amount, {
      dailyLimit: Number(apiKeyData.dailyCostLimit) || 0,
      totalLimit: Number(apiKeyData.totalCostLimit) || 0,
      prepaid: apiKeyData.billingMode === 'prepaid',
    })
    return { reservationId, amount, snapshot }
  }

  constructor() {
    this.defaultTimeout = config.proxy?.timeout || 600000
  }

  sendError(req, res, error, fallbackStatus = 500) {
    logger.error('[GrokRelay] request failed', { requestId: req.requestId, error: summarizeErrorForLog(error) })
    if (res.headersSent) {
      return
    }
    const result =
      error.response || (!error.statusCode && fallbackStatus === 502)
        ? buildClientError({
            statusCode: error.response?.status ?? 502,
            protocol: resolveClientProtocol(req),
            upstreamBody: error.response?.data,
          })
        : buildGatewayClientError({
            req,
            statusCode: error.statusCode ?? fallbackStatus,
            type: error.type,
            code: error.statusCode ? error.code : null,
            param: error.param,
            message: grokProtocol.getGrokGatewayMessage(error),
          })
    res.status(result.statusCode).json(result.body)
  }

  async relayChatCompletions(req, res, apiKeyData, sessionHash = null) {
    // DEC_20261222_194430 拒绝无法查询结果和结算的 Grok 延迟任务。
    if (req.body.deferred === true) {
      const error = buildGatewayClientError({
        statusCode: 400,
        protocol: 'openai',
        code: 'unsupported_parameter',
        param: 'deferred',
        message: '当前不支持延迟生成，请移除 deferred / Deferred generation is not supported. Omit deferred.',
      })
      return res.status(error.statusCode).json(error.body)
    }
    return this._relay(req, res, apiKeyData, sessionHash, 'chat')
  }

  async relayResponses(req, res, apiKeyData, sessionHash = null) {
    rejectResponsesBackground(req.body)
    // 原生 /responses/compact 走 xAI 原生接口；/responses 内嵌 compaction_trigger 走 remote_compaction_v2 摘要桥接
    const path = String(req.path || req.url || '')
    if (path.includes('/compact')) {
      return this._relay(req, res, apiKeyData, sessionHash, 'responses_compact')
    }
    if (grokProtocol.isGrokCompactV2Request(req, req.body)) {
      return this._relay(req, res, apiKeyData, sessionHash, 'responses_compact_v2')
    }
    return this._relay(req, res, apiKeyData, sessionHash, 'responses')
  }

  // Claude Messages → xAI Responses → Anthropic 形态回包（对齐官方 Grok CLI Messages 后端）
  async relayMessages(req, res, apiKeyData, sessionHash = null) {
    const originalBody = req.body
    const responsesBody = claudeResponses.convertClaudeRequestToResponses(originalBody || {}, {})
    responsesBody.store = false
    if (!Array.isArray(responsesBody.include)) {
      responsesBody.include = ['reasoning.encrypted_content']
    } else if (!responsesBody.include.includes('reasoning.encrypted_content')) {
      responsesBody.include = [...responsesBody.include, 'reasoning.encrypted_content']
    }
    const wantStream = originalBody?.stream === true
    responsesBody.stream = wantStream
    req.body = responsesBody
    req._grokMessagesBridge = true
    req._grokMessagesOriginalModel = originalBody?.model || responsesBody.model

    const originalJson = res.json.bind(res)
    res.json = (data) =>
      originalJson(
        res.statusCode >= 400 || data?.error
          ? buildAnthropicClientErrorBody({ statusCode: res.statusCode, upstreamBody: data })
          : data,
      )
    try {
      return await this._relay(req, res, apiKeyData, sessionHash, 'responses')
    } finally {
      res.json = originalJson
      req.body = originalBody
      delete req._grokMessagesBridge
      delete req._grokMessagesOriginalModel
    }
  }

  async relayMedia(req, res, apiKeyData, endpoint, sessionHash = null) {
    return this._relay(req, res, apiKeyData, sessionHash, endpoint)
  }

  async _relay(req, res, apiKeyData, sessionHash, endpointKind) {
    if (res.destroyed) {
      return
    }
    const releaseRequestResources = req._crsRetainRequestResources?.()
    let abortController = null
    let detachClientDisconnect = () => {}
    let proxyResolution = null
    let account = null
    let videoReservation = null
    const deadline = (req.requestStartedAt ?? Date.now()) + this.defaultTimeout
    const attemptedAccountIds = new Set()

    try {
      const requestedModel = req.body?.model || ''
      const mediaGeneration =
        endpointKind === 'images_generations' ||
        endpointKind === 'images_edits' ||
        endpointKind === 'videos_generations' ||
        endpointKind === 'videos_edits' ||
        endpointKind === 'videos_extensions'

      // 视频 status/content：优先绑定创建时的账户
      let forcedAccountId = null
      if (endpointKind === 'video_status' || endpointKind === 'video_content') {
        const requestId = req.params.requestId || req.params.request_id
        if (requestId && apiKeyData?.id) {
          const stickyKey = RedisKeys.session.unifiedGrokMapping(
            grokProtocol.videoSessionHash(requestId, apiKeyData.id),
          )
          try {
            forcedAccountId = await redis.getSessionAccountMapping?.(stickyKey)
          } catch (error) {
            console.error(error)
          }
        }
      }

      if ((endpointKind === 'video_status' || endpointKind === 'video_content') && !forcedAccountId) {
        const error = new Error('Video task is not owned by this API key or has expired')
        error.statusCode = 404
        error.code = 'grok_video_task_not_found'
        throw error
      }

      if (forcedAccountId) {
        account = await grokAccountService.getAccount(forcedAccountId, { decryptSecrets: true })
        if (!account) {
          throw Object.assign(new Error('The original video account is unavailable'), {
            statusCode: 404,
            code: 'grok_video_task_not_found',
          })
        }
      }
      if (!account) {
        account = await trackRequestTiming(req, 'scheduling', () =>
          grokScheduler.selectAccount(apiKeyData, requestedModel, sessionHash, {
            mediaGeneration,
          }),
        )
      }
      if (!account) {
        // selectAccount 正常应直接 throw；此处兜底并带可区分语义
        const error = new Error('No available Grok account')
        error.statusCode = apiKeyData?.grokAccountId ? 403 : 402
        error.code = apiKeyData?.grokAccountId ? 'grok_binding_unavailable' : 'grok_pool_exhausted'
        error.type = apiKeyData?.grokAccountId ? 'binding_error' : 'resource_exhausted'
        throw error
      }

      // 再取一次保证 token 新鲜
      account = (await grokAccountService.ensureFreshToken(account.id)) || account
      req._crsAccountId = account.id
      req._crsAccountName = account.name
      req._crsAccountType = 'grok'

      let token = account.authType === 'apikey' ? account.apiKey : account.accessToken
      if (!token) {
        throw new Error('Grok account has no usable credential')
      }

      const compactV2ClientStream = endpointKind === 'responses_compact_v2' && req.body?.stream !== false
      const isStream =
        Boolean(req.body?.stream) &&
        !String(endpointKind).startsWith('images') &&
        !String(endpointKind).startsWith('videos') &&
        endpointKind !== 'responses_compact' &&
        endpointKind !== 'responses_compact_v2'

      if (isStream) {
        req._crsDrainForUsage = true
      }

      abortController = new AbortController()
      detachClientDisconnect = onClientDisconnect(
        res,
        () => {
          // 流式：不断上游，drain 收 usage；非流式：abort
          if (isStream) {
            req._crsClientGone = true
            logger.info('Grok client disconnected during stream; draining upstream for usage')
            return
          }
          if (abortController && !abortController.signal.aborted) {
            abortController.abort()
          }
        },
        'Grok request',
      )

      // 媒体生成：OAuth Free fail-closed
      if (mediaGeneration) {
        const eligibility = await grokAccountService.ensureMediaEligible(account.id)
        if (!eligibility.eligible) {
          const clientError = buildClientError({
            statusCode: 503,
            protocol: 'openai',
            upstreamBody: {
              error: {
                message: `No eligible Grok media account (${eligibility.reason})`,
                type: 'grok_media_no_eligible_account',
                code: eligibility.reason,
              },
            },
          })
          return res.status(clientError.statusCode).json(clientError.body)
        }
        account = (await grokAccountService.ensureFreshToken(account.id)) || account
        token = account.authType === 'apikey' ? account.apiKey : account.accessToken
      }

      let targetUrl
      let body
      let toolAdapter
      let effectiveEndpointKind
      let reverseBridgeToChat
      const originalChatModel = requestedModel

      const prepareAttempt = () => {
        targetUrl = this._buildTargetUrl(account, endpointKind, req)
        body = this._prepareBody(req.body, endpointKind)
        if (req.method === 'POST' && body?.model) {
          admitHttpModel(req, body.model, requestedModel)
        }
        toolAdapter =
          endpointKind === 'responses' && requiresResponsesToolAdapter(body) ? adaptResponsesTools(body) : null
        if (toolAdapter) {
          ;({ body } = toolAdapter)
        }
        effectiveEndpointKind = endpointKind
        reverseBridgeToChat = false
        if (endpointKind === 'responses_compact') {
          body = grokProtocol.buildGrokCompactRequestBody(body)
        } else if (endpointKind === 'responses_compact_v2') {
          body = grokProtocol.buildGrokCompactV2RequestBody(body)
        } else if (endpointKind === 'responses') {
          body = grokProtocol.convertGrokCompactInputs(body)
        }
        if (endpointKind === 'chat') {
          const bridge = grokProtocol.isChatBridgeEligible(body)
          const preferBridge =
            account.authType === 'oauth' ||
            account.preferResponsesBridge === true ||
            account.preferResponsesBridge === 'true'
          if (preferBridge && bridge.ok) {
            effectiveEndpointKind = 'responses'
            reverseBridgeToChat = true
            targetUrl = this._buildTargetUrl(account, 'responses', req)
            body = grokProtocol.maybeInjectFreeCacheTools(grokProtocol.chatToResponsesBody(body), account)
            logger.debug(`[GrokRelay] chat→responses bridge account=${account.id} reason=${bridge.reason}`)
          } else if (!bridge.ok) {
            logger.debug(`[GrokRelay] chat raw forward account=${account.id} reason=${bridge.reason}`)
          }
          if (effectiveEndpointKind === 'chat') {
            body = xaiHelper.normalizeChatCompletionsBody(
              body,
              xaiHelper.isOfficialBaseUrl(grokAccountService.getUpstreamBaseUrl(account)),
            )
          }
        }
      }
      prepareAttempt()

      if (
        endpointKind === 'videos_generations' ||
        endpointKind === 'videos_edits' ||
        endpointKind === 'videos_extensions'
      ) {
        videoReservation = await this._reserveVideoCost(
          apiKeyData,
          body.model || requestedModel || this._defaultMediaModel(endpointKind),
          body,
          req[PROMO_SNAPSHOT],
        )
      }

      let headers
      const prepareHeaders = () => {
        headers = {
          ...pickGrokPassthroughHeaders(req.headers),
          Authorization: `Bearer ${token}`,
          'Content-Type': req.headers['content-type'] || 'application/json',
        }
        if (account.authType === 'oauth') {
          Object.assign(headers, xaiHelper.buildCliIdentityHeaders())
        }
        if (account.userAgent || req.headers['user-agent']) {
          headers['User-Agent'] = account.userAgent || req.headers['user-agent']
        }
      }
      prepareHeaders()

      const buildRequestOptions = (dataBody) => {
        const remainingMs = deadline - Date.now()
        if (remainingMs <= 0) {
          throw Object.assign(new Error('Grok request budget exhausted'), { code: 'ETIMEDOUT' })
        }
        const options = {
          method: 'POST',
          url: targetUrl,
          headers,
          data: dataBody,
          timeout: remainingMs,
          responseType: isStream ? 'stream' : 'json',
          validateStatus: () => true,
          signal: abortController.signal,
          maxBodyLength: Infinity,
          maxContentLength: Infinity,
        }
        if (endpointKind === 'video_status' || endpointKind === 'video_content') {
          options.method = 'GET'
          delete options.data
          if (endpointKind === 'video_content') {
            options.responseType = 'stream'
          }
        }
        return options
      }

      proxyResolution = proxyResolver.resolveAgent(account, 'grok')
      const applyProxy = (options) => {
        if (proxyResolution?.agent) {
          options.httpAgent = proxyResolution.agent
          options.httpsAgent = proxyResolution.agent
          options.proxy = false
        } else {
          options.httpsAgent =
            options.responseType === 'stream' ? getHttpsAgentForStream() : getHttpsAgentForNonStream()
        }
        return options
      }

      logger.debug(
        `[GrokRelay] forward account=${account.id} url=${targetUrl} stream=${isStream} model=${body?.model || requestedModel || '-'} endpoint=${effectiveEndpointKind} reverseChat=${reverseBridgeToChat}`,
      )

      const compactUnsupported = (status) => endpointKind === 'responses_compact' && [405, 501].includes(status)
      let response
      let transportError
      const sendRequest = async () => {
        const options = applyProxy(buildRequestOptions(body))
        let received
        try {
          received = await timedUpstreamRequest(req, () => axios(options))
          proxyResolver.report?.(proxyResolution?.proxyId, proxyResolution?.contextKey, null)
        } catch (error) {
          proxyResolver.report?.(proxyResolution?.proxyId, proxyResolution?.contextKey, error)
          throw error
        }
        await grokAccountService
          .recordQuotaObservation(account.id, received.headers, {
            statusCode: received.status,
            model: body?.model || requestedModel,
          })
          .catch((error) => logger.warn('Failed to retain Grok quota observation:', error))
        if (received.status >= 400 && typeof received.data?.pipe === 'function') {
          const text = await this._readStreamText(received.data, Math.max(1, Math.min(5000, deadline - Date.now())))
          try {
            received.data = JSON.parse(text)
          } catch {
            received.data = text
          }
        }
        return received
      }
      const forwardAttempt = async () => {
        attemptedAccountIds.add(account.id)
        req._crsAccountId = account.id
        req._crsAccountType = 'grok'
        try {
          response = await sendRequest()
          transportError = null
          // encrypted_content 400 仍只允许同号剥离 reasoning 后重试一次。
          if (
            effectiveEndpointKind === 'responses' &&
            grokProtocol.isInvalidEncryptedContentError(response.status, response.data)
          ) {
            const stripped = grokProtocol.stripEncryptedReasoningContent(body)
            if (stripped.changed) {
              logger.warn(`[GrokRelay] invalid encrypted_content retry account=${account.id}`)
              ;({ body } = stripped)
              response = await sendRequest()
            }
          }
        } catch (error) {
          transportError = error
          response = null
        }
      }
      await forwardAttempt()

      const retryableTransportCodes = new Set([
        'ECONNABORTED',
        'ECONNRESET',
        'ECONNREFUSED',
        'ETIMEDOUT',
        'EAI_AGAIN',
        'ENOTFOUND',
        'EPIPE',
        'EHOSTUNREACH',
        'ENETUNREACH',
        'ERR_NETWORK',
      ])
      const requiresOriginalAccount = Boolean(
        forcedAccountId || req.body?.previous_response_id || req.body?.conversation,
      )
      while (transportError || (response.status >= 400 && !compactUnsupported(response.status))) {
        const retryable = transportError
          ? retryableTransportCodes.has(transportError.code)
          : grokProtocol.shouldFailoverGrokStatus(response.status) &&
            !isClientActionableUpstreamError(response.status, response.data)
        if (response && retryable) {
          if (response.status === 429) {
            const retryAfter = upstreamErrorHelper.parseRetryAfter?.(response.headers) || 3600
            const autoOff = account.disableAutoProtection === true || account.disableAutoProtection === 'true'
            if (!autoOff) {
              await grokAccountService.markAccountRateLimited(account.id, Math.ceil(retryAfter / 60) || 60)
            }
          } else if (response.status === 401 || response.status === 403) {
            await grokAccountService.markAccountUnauthorized(account.id, `Grok upstream ${response.status}`)
          }
          const context = upstreamErrorHelper.buildErrorContext({
            url: targetUrl,
            method: 'POST',
            requestHeaders: headers,
            requestBody: body,
            model: requestedModel,
            responseStatus: response.status,
            responseHeaders: response.headers,
            responseBody: response.data,
          })
          await upstreamErrorHelper
            .markTempUnavailable(
              account.id,
              'grok',
              response.status,
              response.status === 429 ? upstreamErrorHelper.parseRetryAfter?.(response.headers) || 3600 : null,
              context,
            )
            .catch((e) => console.error(e))
        }
        if (
          !retryable ||
          requiresOriginalAccount ||
          res.headersSent ||
          res.destroyed ||
          req._crsClientGone ||
          abortController.signal.aborted ||
          Date.now() >= deadline
        ) {
          break
        }
        let next
        try {
          do {
            next = await trackRequestTiming(req, 'scheduling', () =>
              grokScheduler.selectAccount(apiKeyData, requestedModel, sessionHash, {
                mediaGeneration,
                excludedAccountIds: attemptedAccountIds,
                deferGroupAdmission: true,
              }),
            )
            if (!mediaGeneration || (await grokAccountService.ensureMediaEligible(next.id)).eligible) {
              break
            }
            attemptedAccountIds.add(next.id)
            next = null
          } while (!res.destroyed && !req._crsClientGone && !abortController.signal.aborted && Date.now() < deadline)
        } catch (failoverError) {
          logger.info('[GrokRelay] no further eligible account', {
            requestId: req.requestId,
            attemptedAccounts: attemptedAccountIds.size,
            ...summarizeErrorForLog(failoverError),
          })
          break
        }
        if (!next || res.destroyed || req._crsClientGone || abortController.signal.aborted || Date.now() >= deadline) {
          break
        }
        response?.data?.destroy?.()
        logger.warn(`[GrokRelay] failover ${response?.status || transportError?.code} ${account.id} -> ${next.id}`)
        account = (await grokAccountService.ensureFreshToken(next.id)) || next
        token = account.authType === 'apikey' ? account.apiKey : account.accessToken
        prepareAttempt()
        prepareHeaders()
        proxyResolution = proxyResolver.resolveAgent(account, 'grok')
        await forwardAttempt()
      }
      if (transportError) {
        throw transportError
      }

      if (compactUnsupported(response.status)) {
        req._crsAccountId = account.id
        req._crsAccountType = 'grok'
        logger.warn('[GrokRelay] native compact unsupported', {
          requestId: req.requestId,
          accountId: account.id,
          statusCode: response.status,
        })
        const clientError = buildGatewayClientError({
          req,
          statusCode: 501,
          type: 'unsupported_operation',
          code: 'compact_not_supported',
          message:
            '当前渠道不支持原生 Responses 压缩 / The selected provider does not support native Responses compaction.',
        })
        return res.status(clientError.statusCode).json(clientError.body)
      }

      if (response.status === 429) {
        const retryAfter = upstreamErrorHelper.parseRetryAfter?.(response.headers) || 3600
        const clientError = buildClientError({
          statusCode: 429,
          protocol: 'openai',
          upstreamBody: response.data,
          retryAfterSeconds: retryAfter,
        })
        res.setHeader('Retry-After', String(retryAfter))
        return res.status(clientError.statusCode).json(clientError.body)
      }

      if (response.status === 401 || response.status === 403) {
        const clientError = buildClientError({
          statusCode: response.status,
          protocol: 'openai',
          upstreamBody: response.data,
        })
        return res.status(clientError.statusCode).json(clientError.body)
      }

      if (response.status >= 400) {
        let errorData = response.data
        let bodyPreview = ''
        if (errorData && typeof errorData.pipe === 'function') {
          errorData = await this._readStreamText(errorData)
          bodyPreview = typeof errorData === 'string' ? errorData : ''
          try {
            errorData = JSON.parse(errorData)
          } catch {
            errorData = { error: { message: String(errorData).slice(0, 500) } }
          }
        } else if (typeof errorData === 'string') {
          bodyPreview = errorData
        }

        const autoOff = account.disableAutoProtection === true || account.disableAutoProtection === 'true'
        const previewText = bodyPreview || (typeof errorData === 'string' ? errorData : JSON.stringify(errorData || ''))

        // HTML/非协议体：断粘性 + temp_unavailable（防粘性连打坏上游）
        if (
          isNonProtocolUpstreamBody({
            statusCode: response.status,
            contentType: response.headers?.['content-type'],
            bodyText: previewText,
          })
        ) {
          await handleNonProtocolUpstream({
            accountId: account?.id,
            accountType: 'grok',
            sessionHash,
            statusCode: response.status,
            disableAutoProtection: autoOff,
            clearSticky: sessionHash
              ? async () => {
                  try {
                    await redis.deleteSessionAccountMapping?.(RedisKeys.session.unifiedGrokMapping(sessionHash))
                  } catch (error) {
                    console.error(error)
                  }
                }
              : null,
          })
        }

        const clientError = buildClientError({
          statusCode: response.status,
          protocol: 'openai',
          upstreamBody: errorData,
        })
        return res.status(clientError.statusCode).json(clientError.body)
      }

      grokAccountService.updateAccountUsage(account.id).catch((e) => console.error(e))

      // 视频生成成功：绑定 request_id → 账户，供 status/content 同号
      if (
        mediaGeneration &&
        (endpointKind === 'videos_generations' ||
          endpointKind === 'videos_edits' ||
          endpointKind === 'videos_extensions')
      ) {
        try {
          const requestId =
            response.data?.request_id ||
            response.data?.id ||
            response.data?.data?.request_id ||
            response.data?.data?.id ||
            response.data?.video?.request_id ||
            response.data?.video?.id
          if (requestId && apiKeyData?.id) {
            const stickyKey = RedisKeys.session.unifiedGrokMapping(
              grokProtocol.videoSessionHash(requestId, apiKeyData.id),
            )
            await redis.setSessionAccountMapping?.(stickyKey, account.id)
            await this._createVideoTask({
              apiKeyId: apiKeyData.id,
              requestId,
              accountId: account.id,
              model: body?.model || requestedModel || this._defaultMediaModel(endpointKind),
              body,
              reservationId: videoReservation?.reservationId || null,
              reservedCost: videoReservation?.amount ?? null,
              snapshot: videoReservation?.snapshot,
            })
            req._crsVideoTaskId = requestId
            if (videoReservation) {
              videoReservation.linked = true
            }
          }
        } catch (error) {
          console.error(error)
        }
      }

      req._crsAccountId = account.id
      req._crsAccountType = 'grok'
      req._crsRequestedModel = req._grokMessagesOriginalModel ?? requestedModel
      req._crsUpstreamHeaders = response.headers
      if (endpointKind === 'video_content') {
        const contentType = response.headers?.['content-type'] || 'video/mp4'
        res.setHeader('Content-Type', contentType)
        if (response.headers?.['content-length']) {
          res.setHeader('Content-Length', response.headers['content-length'])
        }
        try {
          await pipeline(response.data, res)
        } catch (pipeError) {
          response.data?.destroy?.()
          if (pipeError?.code === 'ERR_STREAM_PREMATURE_CLOSE' || res.destroyed || abortController.signal.aborted) {
            logger.info('[GrokRelay] video_content stream closed early')
            return
          }
          throw pipeError
        }
        return
      }
      if (endpointKind === 'video_status' && apiKeyData?.id) {
        const requestId = req.params.requestId || req.params.request_id
        req._crsVideoSettlement = await this._claimVideoSettlement(apiKeyData.id, requestId, response.data)
        const status = String(response.data?.status || '').toLowerCase()
        if (req._crsVideoSettlement && ['failed', 'expired', 'cancelled', 'canceled'].includes(status)) {
          await this._finishVideoSettlement(req._crsVideoSettlement, false)
          req._crsVideoSettlement = null
        }
      }
      if (isStream || (response.data && typeof response.data.pipe === 'function')) {
        return await this._handleStreamResponse(
          response,
          res,
          account,
          apiKeyData,
          body?.model || originalChatModel || requestedModel,
          req,
          {
            reverseBridgeToChat,
            reverseBridgeToClaudeMessages: Boolean(req._grokMessagesBridge),
            originalChatModel,
            originalClaudeModel: req._grokMessagesOriginalModel,
            endpointKind,
            effectiveEndpointKind,
            sessionHash,
            toolAdapter,
          },
        )
      }

      return await this._handleNormalResponse(
        response,
        res,
        account,
        apiKeyData,
        body?.model || originalChatModel || requestedModel,
        req,
        {
          reverseBridgeToChat,
          reverseBridgeToClaudeMessages: Boolean(req._grokMessagesBridge),
          originalChatModel,
          originalClaudeModel: req._grokMessagesOriginalModel,
          isCompact: endpointKind === 'responses_compact',
          isCompactV2: endpointKind === 'responses_compact_v2',
          compactV2ClientStream,
          effectiveEndpointKind,
          endpointKind,
          toolAdapter,
        },
      )
    } catch (error) {
      if (error.name === 'AbortError' || error.code === 'ERR_CANCELED') {
        logger.info('[GrokRelay] client aborted')
        return
      }
      this.sendError(req, res, error, 502)
    } finally {
      try {
        if (videoReservation && !videoReservation.linked) {
          if (typeof redis.releaseCostReservation === 'function') {
            await redis
              .releaseCostReservation(apiKeyData?.id, videoReservation.reservationId)
              .catch((error) => logger.error('Failed to release unlinked Grok video reservation', error))
          }
        }
      } finally {
        detachClientDisconnect()
        req._crsDrainForUsage = false
        req.releaseGroupCostHold?.()
        releaseRequestResources?.()
      }
    }
  }

  _buildTargetUrl(account, endpointKind, req) {
    const baseUrl = grokAccountService.getUpstreamBaseUrl(account, {
      media: String(endpointKind).startsWith('images') || String(endpointKind).startsWith('video'),
    })
    switch (endpointKind) {
      case 'chat':
        return xaiHelper.buildChatCompletionsUrl(baseUrl)
      case 'responses':
      case 'responses_compact_v2':
        return xaiHelper.buildResponsesUrl(baseUrl)
      case 'responses_compact':
        return xaiHelper.buildResponsesCompactUrl(baseUrl)
      case 'images_generations':
        return xaiHelper.buildImagesGenerationsUrl(baseUrl)
      case 'images_edits':
        return xaiHelper.buildImagesEditsUrl(baseUrl)
      case 'videos_generations':
        return xaiHelper.buildVideosGenerationsUrl(baseUrl)
      case 'videos_edits':
        return xaiHelper.buildVideosEditsUrl(baseUrl)
      case 'videos_extensions':
        return xaiHelper.buildVideosExtensionsUrl(baseUrl)
      case 'video_status': {
        const requestId = req.params.requestId || req.params.request_id
        return xaiHelper.buildVideoUrl(baseUrl, requestId)
      }
      case 'video_content': {
        const requestId = req.params.requestId || req.params.request_id
        return xaiHelper.buildVideoContentUrl(baseUrl, requestId)
      }
      default:
        return xaiHelper.buildChatCompletionsUrl(baseUrl)
    }
  }

  // 与转发补模、计费查价共用：未传 model 时媒体端点的默认模型名
  _defaultMediaModel(endpointKind) {
    if (endpointKind === 'images_generations') {
      return 'grok-imagine-image'
    }
    if (endpointKind === 'images_edits') {
      return 'grok-imagine-edit'
    }
    if (String(endpointKind || '').startsWith('videos')) {
      return 'grok-imagine-video-1.5'
    }
    return ''
  }

  // 计费模型：上游回包 model > 请求/补全后的 model > 媒体默认；禁止空串落到 unknown
  _resolveBillingModel(responseModel, requestedModel, endpointKind) {
    const pick = (value) => (typeof value === 'string' && value.trim() ? value.trim() : '')
    return pick(responseModel) || pick(requestedModel) || this._defaultMediaModel(endpointKind) || 'unknown'
  }

  _prepareBody(body, endpointKind) {
    // 无 body 时也要产出对象，否则媒体默认 model 补不进去、计费拿到空串
    const next = body && typeof body === 'object' ? { ...body } : {}
    if (next.model) {
      next.model = xaiHelper.mapModel(next.model)
    }
    // 媒体默认模型（转发与计费同一来源）
    if (!next.model) {
      const fallback = this._defaultMediaModel(endpointKind)
      if (fallback) {
        next.model = fallback
      }
    }
    return endpointKind === 'images_generations' || endpointKind === 'images_edits'
      ? grokProtocol.normalizeGrokImageBody(next)
      : next
  }

  // 统计请求体中的输入图片张数（image / images / image_url 等）
  _countInputImages(body) {
    if (!body || typeof body !== 'object') {
      return 0
    }
    let count = 0
    const bump = (value) => {
      if (value === null || value === '') {
        return
      }
      if (Array.isArray(value)) {
        count += value.filter((item) => item !== null && item !== '').length
        return
      }
      count += 1
    }
    bump(body.image)
    bump(body.images)
    bump(body.image_url)
    bump(body.image_urls)
    // OpenAI edits 风格
    if (body.image_file) {
      bump(body.image_file)
    }
    // reference images
    bump(body.reference_images)
    bump(body.ref_images)
    return count
  }

  // 从媒体响应/请求推断非 token 计费量（张数、视频秒、分辨率/质量、输入媒体）
  _buildMediaBillingUsage(data, req, endpointKind) {
    const kind = String(endpointKind || '')
    if (!kind.startsWith('images') && !kind.startsWith('videos')) {
      return null
    }
    const body = req?.body || {}
    const usage = req?._crsVideoSettlement?.billingUsage ? JSON.parse(req._crsVideoSettlement.billingUsage) : {}

    // 分辨率/质量：供 Grok 分档选价（pricingService.resolveGrokMediaUnitPrices）
    if (body.size !== undefined && body.size !== null) {
      usage.size = body.size
    }
    if (body.resolution !== undefined && body.resolution !== null) {
      usage.resolution = body.resolution
    }
    if (body.quality !== undefined && body.quality !== null) {
      usage.quality = body.quality
    }
    if (body.image_size !== undefined && body.image_size !== null) {
      usage.image_size = body.image_size
    }
    if (body.video_resolution !== undefined && body.video_resolution !== null) {
      usage.video_resolution = body.video_resolution
    }
    // 响应回显优先
    if (data?.size) {
      usage.size = data.size
    }
    if (data?.quality) {
      usage.quality = data.quality
    }
    if (data?.resolution) {
      usage.resolution = data.resolution
    }
    if (data?.video?.resolution) {
      usage.video_resolution = data.video.resolution
    }

    if (kind.startsWith('images')) {
      let count = 0
      if (Array.isArray(data?.data)) {
        count = data.data.length
      } else if (Array.isArray(data?.images)) {
        count = data.images.length
      }
      if (!count) {
        const n = Number(body.n)
        count = Number.isFinite(n) && n > 0 ? n : 1
      }
      usage.image_count = count
      usage.image_size = usage.image_size || usage.size
      usage.image_quality = usage.quality
      // 编辑/参考图：输入图张数
      const inputImages = this._countInputImages(body)
      if (inputImages > 0) {
        usage.input_image_count = inputImages
      }
    }

    if (kind.startsWith('videos')) {
      if (req._crsVideoSettlement) {
        delete usage.video_output_seconds
      }
      // 输出时长：优先响应，其次请求
      const outCandidates = [
        data?.seconds,
        data?.duration,
        data?.video?.seconds,
        data?.video?.duration,
        data?.data?.seconds,
        data?.data?.duration,
        body.seconds,
        body.duration,
      ]
      for (const value of outCandidates) {
        const parsed = Number(value)
        if (Number.isFinite(parsed) && parsed > 0) {
          usage.video_output_seconds = parsed
          break
        }
      }
      if (!Number.isFinite(Number(usage.video_output_seconds)) || Number(usage.video_output_seconds) <= 0) {
        if (req._crsVideoSettlement?.reservedDuration) {
          usage.video_output_seconds = Number(req._crsVideoSettlement.reservedDuration)
          usage.video_duration_estimated = true
        } else {
          usage.request_count = 1
        }
      }
      usage.video_resolution = usage.video_resolution || usage.resolution || usage.size
      usage.video_size = usage.size

      // 输入图（图生视频）
      const inputImages = this._countInputImages(body)
      if (inputImages > 0) {
        usage.input_image_count = inputImages
      }

      // 输入视频秒（编辑/延长）：body 或响应
      const inCandidates = [
        body.input_seconds,
        body.source_seconds,
        body.video_input_seconds,
        body.input_video_seconds,
        data?.input_seconds,
        data?.source?.seconds,
        data?.video?.input_seconds,
      ]
      // 若 body 带输入视频 URL/文件但无时长，无法臆造秒数；有明确字段才计
      for (const value of inCandidates) {
        const parsed = Number(value)
        if (Number.isFinite(parsed) && parsed > 0) {
          usage.video_input_seconds = parsed
          break
        }
      }
    }

    return Object.keys(usage).length ? usage : null
  }

  async _handleNormalResponse(response, res, account, apiKeyData, requestedModel, req, options = {}) {
    let { data } = response
    if (options.toolAdapter) {
      data = options.toolAdapter.restoreResponse(data)
    }
    let conversionFailed = false
    if (options.isCompactV2 && !data?.error) {
      const compactObj = grokProtocol.buildGrokCompactResponseObject(data, requestedModel)
      if (!compactObj) {
        conversionFailed = true
        logger.error('[GrokRelay] invalid remote_compaction_v2 summary response', {
          requestId: req.requestId,
          accountId: account.id,
        })
        data = buildClientError({ statusCode: 502, protocol: 'openai' }).body
      } else {
        data = compactObj
      }
    } else if (options.isCompact && !data?.error && !grokProtocol.isValidGrokCompactResponse(data)) {
      conversionFailed = true
      logger.error('[GrokRelay] invalid native compact response', {
        requestId: req.requestId,
        accountId: account.id,
      })
      data = buildClientError({ statusCode: 502, protocol: 'openai' }).body
    }
    // Responses → Chat 回桥
    if (options.reverseBridgeToChat) {
      try {
        const converter = new CodexToOpenAIConverter()
        data = converter.convertResponse(data, options.originalChatModel || requestedModel)
      } catch (error) {
        conversionFailed = true
        logger.error('Grok Chat response conversion failed', summarizeErrorForLog(error))
        data = buildClientError({ statusCode: 502, protocol: 'openai' }).body
      }
    }
    // Responses → Claude Messages 回桥
    if (options.reverseBridgeToClaudeMessages) {
      try {
        data = claudeResponses.convertResponsesResultToClaudeMessage(data)
      } catch (error) {
        conversionFailed = true
        logger.error('Grok Claude response conversion failed', summarizeErrorForLog(error))
        data = buildAnthropicClientErrorBody({ statusCode: 502 })
      }
    }

    const failed = data?.type === 'error' || Boolean(data?.error)
    const clientError =
      failed && !conversionFailed && !options.reverseBridgeToClaudeMessages
        ? buildResponsesEventError(response.data)
        : null
    const statusCode =
      clientError?.statusCode ??
      (failed && response.status < 400 ? (isResponsesRateLimitError(data.error) ? 429 : 502) : response.status)
    const failure = failed
      ? {
          errorCode: conversionFailed
            ? 'protocol_conversion_failed'
            : extractUpstreamErrorCode(response.data) || extractUpstreamErrorCode(data) || 'response_failed',
          errorMessage: conversionFailed ? extractSafeMessage(data) : extractSafeMessage(response.data),
        }
      : {}
    if (clientError) {
      data = clientError.body
    }
    req._crsUpstreamResponseId = response.data?.id
    req._crsUpstreamServiceTier = response.data?.service_tier
    const billingEndpoint = options.endpointKind === 'video_status' ? 'videos_generations' : options.endpointKind
    const mediaBilling = this._buildMediaBillingUsage(response.data, req, billingEndpoint)
    const endpoint = options.effectiveEndpointKind
    const reported = response.data?.usage
    const hasTokens = hasReportedTokenUsage(reported)
    const usage = hasTokens || mediaBilling || hasGrokChargeDetails(reported) ? reported : null
    const estimate =
      endpoint === 'chat' && statusCode === 200 && !hasTokens
        ? await estimateChatCompletion(req, data?.model ?? requestedModel, data)
        : null
    const videoSubmission =
      ['videos_generations', 'videos_edits', 'videos_extensions'].includes(options.endpointKind) &&
      Boolean(req._crsVideoTaskId)
    const billMedia = !videoSubmission && (options.endpointKind !== 'video_status' || Boolean(req._crsVideoSettlement))
    if (videoSubmission) {
      req._crsUsageDetailHandled = true
      await requestDetailService.captureRequestDetail({
        ...createRequestDetailMeta(req, { statusCode, stream: false }),
        apiKeyId: apiKeyData.id,
        accountId: account.id,
        accountType: 'grok',
        model: requestedModel,
      })
    }
    // 媒体：即使上游不回 usage，也要按张数/秒落账
    if (apiKeyData?.id && billMedia && (usage || mediaBilling || estimate)) {
      const usagePayload = buildGrokUsage(usage, endpoint, mediaBilling, estimate)
      const billModel = this._resolveBillingModel(
        data?.model,
        requestedModel || req._crsVideoSettlement?.model,
        billingEndpoint,
      )
      const task = req._crsVideoSettlement
      const snapshot = task?.modelPromo
        ? { at: Number(task.promoAt), promos: new Map([[task.model, JSON.parse(task.modelPromo)]]) }
        : req[PROMO_SNAPSHOT]
      req._crsUsageDetailHandled = true
      const resolvedTier = resolveOpenAIServiceTier(data?.service_tier, req._serviceTier)
      const normalMeta = createRequestDetailMeta(req, {
        ...failure,
        ...estimate,
        statusCode,
        stream: false,
        [PROMO_SNAPSHOT]: snapshot,
        throwOnBillingFailure: Boolean(req._crsVideoSettlement),
        billingDedupTtl: req._crsVideoSettlement ? TTL.grokVideoTask : null,
        billingDedupId: req._crsVideoSettlement
          ? crypto
              .createHash('sha256')
              .update([apiKeyData.id, account.id, req._crsVideoSettlement.requestId].join(':'))
              .digest('hex')
          : null,
      })
      const normalUsageArgs = resolvedTier
        ? [apiKeyData.id, usagePayload, billModel, account.id, 'grok', resolvedTier, normalMeta]
        : [apiKeyData.id, usagePayload, billModel, account.id, 'grok', normalMeta]
      await apiKeyService
        .recordUsage(...normalUsageArgs)
        .then(async (costs) => {
          if (req._crsVideoSettlement) {
            await this._finishVideoSettlement(req._crsVideoSettlement, true, costs?.realCost ?? 0)
          }
          if (costs && !costs.duplicate && req.rateLimitInfo) {
            const normalizedForRl = estimate ?? normalizeOpenAITokenUsage(usage || {})
            await updateRateLimitCounters(
              req.rateLimitInfo,
              normalizedForRl,
              billModel,
              apiKeyData.id,
              'grok',
              costs,
            ).catch((error) =>
              logger.error('Failed to update Grok rate limit counters', { error, accountId: account.id }),
            )
          }
        })
        .catch(async (e) => {
          if (req._crsVideoSettlement) {
            await redis
              .getClientSafe()
              .eval(
                RedisLua.grokVideo.releaseSettlement,
                1,
                req._crsVideoSettlement.key,
                req._crsVideoSettlement.settlementOwner,
              )
          }
          console.error(e)
        })
    }

    if (options.isCompactV2 && options.compactV2ClientStream && statusCode < 400 && !conversionFailed) {
      const frames = grokProtocol.buildGrokCompactSseFrames(data)
      if (frames.length > 0) {
        res.status(200)
        res.setHeader('Content-Type', 'text/event-stream')
        res.setHeader('Cache-Control', 'no-cache')
        if (!res.getHeader?.('Connection')) {
          res.setHeader('Connection', 'keep-alive')
        }
        res.setHeader('X-Accel-Buffering', 'no')
        for (const frame of frames) {
          res.write(frame)
        }
        return res.end()
      }
    }
    if (response.headers['content-type']) {
      res.setHeader('Content-Type', 'application/json')
    }
    return res.status(statusCode).json(data)
  }

  async _handleStreamResponse(response, res, account, apiKeyData, requestedModel, req, options = {}) {
    res.status(response.status)
    const reverseClaude = Boolean(options.reverseBridgeToClaudeMessages)
    const reverseBridge = Boolean(options.reverseBridgeToChat)
    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Cache-Control', 'no-cache')
    if (!res.getHeader?.('Connection')) {
      res.setHeader('Connection', 'keep-alive')
    }
    res.setHeader('X-Accel-Buffering', 'no')
    applyFilteredResponseHeaders(res, response.headers)

    const parser = new IncrementalSSEParser()
    const upstreamState = new ResponsesStreamState({
      model: requestedModel,
      protocol: options.effectiveEndpointKind === 'chat' ? 'chat' : 'responses',
      choices: req.body.n,
    })
    let chargeDetails = null
    let transportError = null
    let bridgeError = null
    let chatDoneSent = false
    let clientGone = Boolean(req?._crsClientGone)
    const converter = reverseBridge ? new CodexToOpenAIConverter() : null
    const includeUsage = req.body.stream_options?.include_usage === true
    const streamState = reverseBridge ? converter.createStreamState(includeUsage) : null
    const claudeState = reverseClaude ? claudeResponses.createClaudeFromResponsesStreamState() : null
    if (claudeState) {
      claudeState.model = options.originalClaudeModel || requestedModel || ''
    }

    const backpressure = createStreamBackpressure(response.data, res)
    const writeClientChunk = async (chunk) => {
      clientGone ||= Boolean(req._crsClientGone) || !isStreamWritable(res)
      if (clientGone) {
        return
      }
      try {
        if (!res.write(chunk)) {
          clientGone ||= !(await backpressure.waitForDrain())
        }
      } catch (error) {
        clientGone = true
        logger.warn('Grok client write failed; draining upstream for usage', summarizeErrorForLog(error))
      }
    }
    const writeClaudeEvents = async (events) => {
      for (const item of events) {
        const eventName = item.event || item.data?.type
        const data = item.data || item
        await writeClientChunk(`${eventName ? `event: ${eventName}\n` : ''}data: ${JSON.stringify(data)}\n\n`)
      }
    }

    const processFrame = async (frame) => {
      if (upstreamState.terminalType || upstreamState.sawDone) {
        return
      }
      if (req?._crsClientGone) {
        clientGone = true
      }
      const parsedEvent = parseSSEEvent(frame)
      if (parsedEvent.name === 'ping' || parsedEvent.data?.type === 'ping') {
        return
      }
      if (parsedEvent.type === 'invalid') {
        throw new Error('Invalid JSON in an upstream SSE event')
      }
      if (parsedEvent.type === 'done' && upstreamState.protocol === 'chat') {
        upstreamState.sawDone = true
      } else if (parsedEvent.type === 'data') {
        upstreamState.observe(parsedEvent.data)
        const reported = parsedEvent.data?.response?.usage ?? parsedEvent.data?.usage
        if (hasGrokChargeDetails(reported)) {
          chargeDetails = reported
        }
      }
      if (clientGone || res.destroyed || bridgeError) {
        return
      }
      if (!reverseBridge && !reverseClaude) {
        if (options.toolAdapter && parsedEvent.type === 'data') {
          for (const event of options.toolAdapter.restoreEvent(parsedEvent.data)) {
            const output = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
            await writeClientChunk(upstreamState.error ? bilingualizeResponsesSseFrame(output) : output)
          }
        } else {
          const output = upstreamState.error
            ? bilingualizeResponsesSseFrame(frame)
            : upstreamState.protocol === 'chat'
              ? chatClientFrame(frame, parsedEvent.data, includeUsage)
              : frame
          if (output !== null) {
            await writeClientChunk(output)
          }
        }
      } else if (parsedEvent.type === 'data') {
        if (reverseBridge) {
          try {
            const chunks = converter.convertStreamChunk(
              parsedEvent.data,
              options.originalChatModel ?? requestedModel,
              streamState,
            )
            for (const out of chunks) {
              chatDoneSent ||= out.includes('data: [DONE]')
              await writeClientChunk(out)
            }
          } catch (error) {
            bridgeError = new Error('Unable to convert upstream Responses events')
            logger.error('Grok Chat stream conversion failed', summarizeErrorForLog(error))
            const clientError = buildClientError({ statusCode: 502, protocol: 'openai' })
            await writeClientChunk(`data: ${JSON.stringify(clientError.body)}\n\n`)
          }
        } else {
          const events = claudeResponses.convertResponsesStreamEventToClaude(parsedEvent.data, claudeState)
          const upstreamFailed =
            upstreamState.terminalType && !['response.completed', 'response.done'].includes(upstreamState.terminalType)
          if (events.some((item) => item.event === 'error') && !upstreamFailed) {
            bridgeError = new Error('Unable to convert upstream Responses events')
          }
          await writeClaudeEvents(events)
        }
      }
    }

    try {
      // 客户端断开后继续读取 usage；协议终态到达后结束上游迭代并释放连接。
      for await (const chunk of response.data) {
        for (const frame of parser.feedFrames(chunk)) {
          await processFrame(frame)
        }
        if (upstreamState.terminalType || upstreamState.sawDone) {
          break
        }
      }
      for (const frame of parser.finishFrames()) {
        await processFrame(frame)
      }
    } catch (error) {
      transportError = error
      logger.error('Grok upstream stream failed', { ...summarizeErrorForLog(error), accountId: account.id })
    }
    const hadTerminal = Boolean(upstreamState.terminalType)
    const result = upstreamState.finish(transportError)
    req._crsUpstreamResponseId = upstreamState.responseId
    req._crsUpstreamServiceTier = upstreamState.serviceTier
    req._crsProtocolTerminal = upstreamState.terminalType
    if (bridgeError) {
      result.statusCode = 502
      result.errorCode = 'protocol_conversion_failed'
      result.errorMessage = bridgeError.message
    }

    if (!clientGone && !res.destroyed && !res.writableEnded) {
      if (reverseClaude) {
        await writeClaudeEvents(claudeResponses.finishClaudeFromResponsesStream(claudeState, upstreamState.error))
      } else if (!hadTerminal && result.clientError && !bridgeError) {
        if (reverseBridge) {
          const chatError = buildClientError({
            statusCode: result.statusCode,
            protocol: 'openai',
            upstreamBody: {
              error: upstreamState.error || { code: result.errorCode, message: result.errorMessage },
            },
          })
          await writeClientChunk(`data: ${JSON.stringify(chatError.body)}\n\n`)
        } else {
          const prefix = result.clientError.type === 'response.failed' ? 'event: response.failed\n' : ''
          await writeClientChunk(`${prefix}data: ${JSON.stringify(result.clientError)}\n\n`)
        }
      } else if (reverseBridge && !chatDoneSent && !result.clientError && !bridgeError) {
        await writeClientChunk('data: [DONE]\n\n')
      }
    }

    try {
      if (isResponsesRateLimitError(upstreamState.error)) {
        const resetSeconds = Number(upstreamState.error.resets_in_seconds)
        const retryAfter =
          Number.isFinite(resetSeconds) && resetSeconds > 0
            ? Number(upstreamState.error.resets_in_seconds)
            : (upstreamErrorHelper.parseRetryAfter?.(response.headers) ?? 3600)
        if (account.disableAutoProtection !== true && account.disableAutoProtection !== 'true') {
          await grokAccountService
            .markAccountRateLimited(account.id, Math.ceil(retryAfter / 60))
            .catch((error) => logger.error('Failed to update Grok stream rate limit', error))
        }
        const context = upstreamErrorHelper.buildErrorContext({
          url: response.config?.url,
          method: 'POST',
          requestBody: req.body,
          responseStatus: 429,
          responseHeaders: response.headers,
          responseBody: { error: upstreamState.error },
          sessionId: options.sessionHash,
        })
        await upstreamErrorHelper
          .markTempUnavailable(account.id, 'grok', 429, retryAfter, context)
          .catch((error) => logger.error('Failed to record Grok stream rate limit', error))
      }

      const usageData = upstreamState.usage ?? chargeDetails
      const mediaBilling = this._buildMediaBillingUsage(null, req, options.endpointKind)
      const estimate = clientGone || res.destroyed || bridgeError ? null : await upstreamState.estimateChatUsage(req)
      req._crsUsageDetailHandled = true
      if (apiKeyData?.id && (usageData || mediaBilling || estimate)) {
        req._crsRecordRelayResult?.({ ...result, hasUsage: true, final: true })
        const usagePayload = buildGrokUsage(usageData, options.effectiveEndpointKind, mediaBilling, estimate)
        const billModel = this._resolveBillingModel(upstreamState.model, requestedModel, options.endpointKind)
        const resolvedTier = resolveOpenAIServiceTier(upstreamState.serviceTier, req._serviceTier)
        const streamMeta = createRequestDetailMeta(req, { ...result, ...estimate, stream: true })
        const streamUsageArgs = resolvedTier
          ? [apiKeyData.id, usagePayload, billModel, account.id, 'grok', resolvedTier, streamMeta]
          : [apiKeyData.id, usagePayload, billModel, account.id, 'grok', streamMeta]
        const costs = await apiKeyService.recordUsage(...streamUsageArgs).catch((e) => {
          console.error(e)
          return null
        })
        if (costs && !costs.duplicate && req.rateLimitInfo) {
          const normalizedForRl = estimate ?? normalizeOpenAITokenUsage(usageData || {})
          await updateRateLimitCounters(
            req.rateLimitInfo,
            normalizedForRl,
            billModel,
            apiKeyData.id,
            'grok',
            costs,
          ).catch((error) =>
            logger.error('Failed to update Grok stream rate limit counters', { error, accountId: account.id }),
          )
        }
      } else if (!usageData && !mediaBilling && !estimate) {
        await requestDetailService.captureUnmeteredRequest(req, {
          apiKeyId: apiKeyData?.id,
          accountId: account.id,
          accountType: 'grok',
          result,
        })
      }
    } finally {
      backpressure.dispose()
      if (!clientGone && !res.destroyed && !res.writableEnded) {
        res.end()
      }
      logger.debug('Grok stream finished', {
        requestId: req.requestId,
        accountId: account.id,
        terminalType: upstreamState.terminalType,
        hasUsage: Boolean(upstreamState.usage),
        statusCode: result.statusCode,
        timings: getRequestTimings(req),
      })
    }
  }

  async _readStreamText(stream, timeoutMs = 5000) {
    const chunks = []
    await new Promise((resolve) => {
      const onData = (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      const finish = () => {
        clearTimeout(timer)
        stream.off('data', onData)
        stream.off('end', finish)
        stream.off('error', finish)
        stream.off('close', finish)
        stream.destroy()
        resolve()
      }
      const timer = setTimeout(finish, timeoutMs)
      stream.on('data', onData)
      stream.on('end', finish)
      stream.on('error', finish)
      stream.on('close', finish)
    })
    return Buffer.concat(chunks).toString()
  }
}

export const grokRelayService = new GrokRelayService()
