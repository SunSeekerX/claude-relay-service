import { finishRequestTiming, getRequestTimings } from '../common/request_timing.js'
import { logger } from '../common/logger.js'
import * as httpAccessLog from '../common/http_access_log.js'
import { httpRequestStats } from '../common/http_request_stats.js'
import { modelPromoService, PROMO_SNAPSHOT } from '../modules/pricing/pricing_model_promo_service.js'
import { opsBuffer } from '../modules/relay/relay_ops_metrics.js'
import {
  buildFailedRequestDetailPayload,
  shouldCaptureFailedRequestDetail,
  upstreamTrace,
} from '../modules/relay/relay_request_detail_helper.js'
import { hasStreamContent, IncrementalSSEParser } from '../modules/relay/relay_sse_parser.js'
import { isManagementJsonPath } from './middleware_error_handler.js'

// 请求日志中间件（含 TTFT 观察、运维指标上报与失败转发明细落库）
export const requestLogger = (req, res, next) => {
  const start = Date.now()
  const requestId = Math.random().toString(36).substring(2, 15)
  httpRequestStats.observe(req, res)

  req.requestId = requestId
  req.requestStartedAt = start
  if (req.method === 'POST') {
    req[PROMO_SNAPSHOT] = modelPromoService.capture(start)
  }
  // 首包耗时（TTFT）：第一次向客户端写出「像模型内容」的 body 的时刻 - 请求开始
  // 对齐 new-api FirstResponseTime / sub2api first_token_ms
  // 跳过纯 SSE 控制帧（message_start / ping / 空 data），避免把协议开场误记为首字
  req.firstTokenMs = null
  req.firstTokenAt = null
  if (!res._firstTokenTimerAttached) {
    res._firstTokenTimerAttached = true
    const originalWrite = res.write.bind(res)
    let firstParser
    const writesContent = (chunk) => {
      if (res.statusCode >= 400 || !chunk?.length) {
        return false
      }
      if (req._crsParsedFrame?.frame === chunk) {
        return hasStreamContent(req._crsParsedFrame.event.data)
      }
      if (!String(res.get('Content-Type') ?? '').includes('text/event-stream') && req.body?.stream !== true) {
        return typeof chunk !== 'string' || Boolean(chunk.trim())
      }
      firstParser ??= new IncrementalSSEParser()
      try {
        return firstParser.feed(chunk).some((event) => event.type === 'data' && hasStreamContent(event.data))
      } catch (error) {
        // 监控解析不能影响转发，超大帧沿用中转解析器自己的错误处理。
        firstParser = null
        logger.warn('First content observation failed', { error, requestId })
        return false
      }
    }
    res.write = (chunk, encoding, callback) => {
      if (req.firstTokenAt === null && writesContent(chunk)) {
        req.firstTokenAt = Date.now()
        req.firstTokenMs = Math.max(0, req.firstTokenAt - start)
        firstParser = null
      }

      return originalWrite(chunk, encoding, callback)
    }
  }
  res.setHeader('X-Request-ID', requestId)

  const clientIP = req.ip || req.connection?.remoteAddress || req.socket?.remoteAddress || 'unknown'
  const userAgent = req.get('User-Agent') || 'unknown'
  const referer = req.get('Referer') || 'none'

  const isDebugRoute = req.originalUrl.includes('event_logging')
  const logBody = isManagementJsonPath(req)
  if (req.originalUrl !== '/health' && logger.isDebugEnabled?.()) {
    logger.debug(`> [${requestId}] ${req.method} ${httpAccessLog.sanitizeUrlForLog(req.originalUrl)}`, {
      ip: clientIP,
      // 入口 debug 也摘要，避免 body 刷屏
      body:
        logBody && req.body && Object.keys(req.body).length > 0
          ? httpAccessLog.summarizeForLog(req.body, 'console')
          : undefined,
    })
  }

  // 请求明细与错误分类共用 JSON 快照。转发访问日志仅写协议终态和追踪标识。
  const originalJson = res.json.bind(res)
  res.json = (body) => {
    req._crsResponseBody = body
    return originalJson(body)
  }

  let logged = false
  let responseEndedAt = null
  let clientDisconnected = false
  const logRequest = () => {
    if (logged || responseEndedAt === null) {
      return
    }
    logged = true
    if (req.originalUrl === '/health') {
      return
    }
    const duration = responseEndedAt - start
    finishRequestTiming(req, 'authentication')
    const contentLength = res.get('Content-Length') || '0'
    const status = clientDisconnected && !res.headersSent ? 499 : res.statusCode

    const queryIdx = req.originalUrl.indexOf('?')
    const pathOnly = queryIdx > -1 ? req.originalUrl.substring(0, queryIdx) : req.originalUrl
    const query = queryIdx > -1 ? req.originalUrl.substring(queryIdx + 1) : undefined

    const responseBody = req._crsResponseBody
    const payload = httpAccessLog.buildAccessLogPayload({
      statusCode: status,
      method: req.method,
      url: pathOnly,
      durationMs: duration,
      contentLength,
      requestId,
      apiKey: req.apiKey ? { id: req.apiKey.id, name: req.apiKey.name } : undefined,
      authInfo: req._authInfo,
      ip: clientIP,
      userAgent,
      referer,
      requestBody: logBody && req.method !== 'GET' ? req.body : undefined,
      responseBody: logBody ? responseBody : undefined,
      query,
      includeConsoleDetails: (logger.consoleLogFormat ?? 'compact') !== 'compact' || status >= 400,
    })
    const usage = req._crsUsageSummary
    const result = req._crsRelayResult
    const trace = upstreamTrace(req)
    const relayMeta = {
      ...trace,
      model: usage?.model ?? req._crsRequestedModel ?? req.body?.model,
      accountId: usage?.accountId ?? req._crsAccountId,
      accountType: usage?.accountType ?? req._crsAccountType,
      accountName: req._crsAccountName,
      protocolTerminal: usage?.protocolTerminal ?? req._crsProtocolTerminal,
      ...(usage ? { usage } : {}),
      ...(result ? { relayStatusCode: result.statusCode, errorCode: result.errorCode, hasUsage: result.hasUsage } : {}),
      ...(result?.unmeteredFailure && { unmeteredFailure: true }),
      ...(clientDisconnected ? { clientDisconnected: true, drainDurationMs: Date.now() - responseEndedAt } : {}),
    }
    Object.assign(payload.consoleMeta, relayMeta)
    Object.assign(payload.fileMeta, relayMeta)
    if ((clientDisconnected || result?.statusCode >= 400) && status < 400) {
      payload.level = 'warn'
    }

    // consoleMeta 给控制台树；file 侧 winston 同一 meta 用摘要后的 fileMeta 合并
    const meta = {
      ...payload.consoleMeta,
      timings: getRequestTimings(req),
      // 文件诊断字段（logger console 会跳过过长/低价值的，见 CONSOLE_SKIP）
      _file: payload.fileMeta,
      // 控制台主行彩色（文件仍用 payload.message 纯文本）
      _coloredMessage: payload.coloredMessage,
      _accessMetaLines: () => httpAccessLog.formatAccessConsoleLines(payload),
    }

    if (isDebugRoute) {
      logger.debug(payload.message, meta)
    } else {
      logger[payload.level](payload.message, meta)
    }

    const streaming = req.body?.stream === true || String(res.get('Content-Type') ?? '').includes('text/event-stream')
    if (req._relayOpsKey && (relayMeta.model || req._crsBillingModel || req._relayOpsCode || result || usage)) {
      opsBuffer.observe({
        ...trace,
        requestId,
        keyId: req._relayOpsKey,
        model: relayMeta.model ?? req._crsBillingModel,
        platform: relayMeta.accountType ?? req.apiKey?._relayRoute?.provider,
        account: relayMeta.accountId,
        route: req.apiKey?._relayRoute?.code ?? req.params?.routeCode ?? '默认',
        requested: req._relayRouteModel?.requestedModel ?? req._relayOpsRequested ?? req.body?.model,
        mapped: req._relayRouteModel?.mappedModel ?? req._crsRequestedModel,
        selection: req.apiKey?._ops?.reason ?? req._relayOpsSelection,
        format: req._relayOpsFormat,
        requestedServiceTier: req._relayOpsRequestedTier ?? usage?.requestedServiceTier ?? req.body?.service_tier,
        upstreamServiceTier: usage?.upstreamServiceTier ?? req._crsUpstreamServiceTier,
        serviceTier: usage?.serviceTier,
        status,
        relayStatus: result?.statusCode,
        terminal: relayMeta.protocolTerminal,
        code: req._relayOpsCode ?? result?.errorCode,
        errorBody: status >= 400 ? responseBody : null,
        errorMessage: result?.errorMessage,
        upstreamHeaders: Boolean(req._crsUpstreamHeaders),
        disconnected: clientDisconnected,
        stream: streaming,
        hasUsage: Boolean(usage || result?.hasUsage || req._opsReportedUsage),
        tokenCountEstimate: usage?.tokenCountEstimate,
        durationMs: duration,
        firstTokenMs: req.firstTokenMs,
        timings: meta.timings,
        inputTokens: usage?.inputTokens ?? req._opsReportedUsage?.promptTokenCount,
        outputTokens: usage?.outputTokens ?? req._opsReportedUsage?.candidatesTokenCount,
        cost: usage?.cost,
      })
    }
    const waitMs = streaming ? req.firstTokenMs : duration
    if (waitMs > 5000) {
      const kind = streaming ? 'Slow first token' : 'Slow request'
      logger.warn(`${kind}: ${waitMs}ms ${req.method} ${pathOnly}`, { requestId, durationMs: duration })
    }

    // 失败转发请求写入请求明细（成功路径仍由 recordUsage 采集，这里只补 4xx/5xx）
    // DEC_20260904_162520 失败也要可见 status/error，避免列表只见成功
    if (
      !req._crsUsageDetailHandled &&
      shouldCaptureFailedRequestDetail({ statusCode: status, path: pathOnly, apiKeyId: req.apiKey?.id })
    ) {
      import('../modules/relay/relay_request_detail_service.js')
        .then(({ requestDetailService }) =>
          requestDetailService.captureRequestDetail(
            buildFailedRequestDetailPayload({
              req,
              statusCode: status,
              durationMs: duration,
              responseBody,
              path: pathOnly,
            }),
          ),
        )
        .catch((error) => logger.error('Failed to capture request error', { error, requestId }))
    }
  }
  req._crsFinalizeRequestLog = logRequest
  let finished = false
  res.once('finish', () => {
    finished = true
    responseEndedAt ??= Date.now()
    if (!req._crsRequestResourcesActive) {
      logRequest()
    }
  })
  res.once('close', () => {
    if (finished) {
      return
    }
    clientDisconnected = true
    responseEndedAt ??= Date.now()
    if (!req._crsRequestResourcesActive) {
      logRequest()
    }
  })

  res.on('error', (error) => {
    const duration = Date.now() - start
    logger.error(`[${requestId}] Response error after ${duration}ms:`, error)
  })

  next()
}
