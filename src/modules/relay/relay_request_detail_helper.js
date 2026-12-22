import { getRequestTimings, normalizeRequestTimings } from '../../common/request_timing.js'
import { getOpenAICacheWriteDetails } from '../../common/openai_cache_write.js'
import { PROMO_SNAPSHOT } from '../pricing/pricing_model_promo_service.js'
import { projectUpstreamUsage } from '../pricing/pricing_billing_audit.js'
import { lastResponsesEffortUpdate } from './relay_responses_configuration.js'

const CREDENTIAL_KEY_PATTERN = /authorization|api[_-]?key|token|secret|password|cookie|private[_-]?key/i
const isSensitiveKey = (key) => CREDENTIAL_KEY_PATTERN.test(key) || /proxy/i.test(key)
const DEFAULT_MAX_STRING_CHARS = 80
const DEFAULT_MAX_ARRAY_ITEMS = 24
const DEFAULT_MAX_DEPTH = 6
const DEFAULT_MAX_TOTAL_CHARS = 12000
const ENCRYPTED_CONTENT_KEY = 'encrypted_content'
const TOOLS_KEY = 'tools'
const PREVIEW_TRUNCATION_SUFFIX_PATTERN = /\.\.\.\[(?:truncated )?(\d+) chars\]$/
const OPENAI_RELATED_ACCOUNT_TYPES = new Set(['openai', 'openai-responses', 'azure-openai'])
const requestMetaRequests = new WeakMap()
const serviceTiers = new Set(['auto', 'default', 'fast', 'priority', 'flex', 'ultrafast', 'scale'])
export const observedTier = (value) => {
  const tier = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return serviceTiers.has(tier) ? tier : null
}
export const CACHE_HIT_FORMULA = 'cacheReadTokens / (inputTokens + cacheReadTokens + cacheCreateTokens)'

const toFiniteNumber = (value) => {
  if (value === undefined || value === null || value === '') {
    return null
  }

  const num = Number(value)
  if (!Number.isFinite(num)) {
    return null
  }

  return num
}

const maskSensitiveValue = (value) => {
  if (value === null || value === undefined) {
    return value
  }

  const str = String(value)
  if (str.length <= 8) {
    return '[REDACTED]'
  }

  return `${str.slice(0, 3)}***${str.slice(-3)}`
}

const truncateString = (value, maxChars = DEFAULT_MAX_STRING_CHARS) => {
  if (typeof value !== 'string') {
    return value
  }

  if (value.length <= maxChars) {
    return value
  }

  return `${value.slice(0, maxChars)}...[${value.length - maxChars} chars]`
}

const getValueCharLength = (value) => {
  if (value === null || value === undefined) {
    return 0
  }

  if (typeof value === 'string') {
    return value.length
  }

  try {
    const json = JSON.stringify(value)
    if (typeof json === 'string') {
      return json.length
    }
  } catch (error) {
    // Fall back to String(value) below when JSON serialization fails.
  }

  return String(value).length
}

const createOmittedValue = (value) => `...[${getValueCharLength(value)} chars]`

const normalizeNonEmptyString = (value) => {
  if (typeof value !== 'string') {
    return null
  }

  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

const normalizeInteger = (value) => {
  const num = toFiniteNumber(value)
  if (num === null) {
    return null
  }

  return Math.trunc(num)
}

const formatReasoningBudget = (value) => `budget:${value}`

const createReasoningInfo = (reasoningDisplay = null, reasoningSource = null) => ({
  reasoningDisplay: reasoningDisplay || null,
  reasoningSource: reasoningSource || null,
})

const summarizeToolEntry = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return sanitizeValue(value, {
      seen: new WeakSet(),
      keyPath: '',
      depth: 0,
    })
  }

  const summary = {}
  if (typeof value.type === 'string' && value.type) {
    summary.type = value.type
  }

  const name =
    typeof value.name === 'string' ? value.name : typeof value.function?.name === 'string' ? value.function.name : null

  if (name) {
    summary.name = name
  }

  return summary
}

const extractOpenAIReasoningInfo = (payload) => {
  const updated = normalizeNonEmptyString(lastResponsesEffortUpdate(payload?.input))
  if (updated) {
    return createReasoningInfo(updated, 'configuration_update.reasoning.effort')
  }
  const effort = normalizeNonEmptyString(payload?.reasoning?.effort)
  if (effort) {
    return createReasoningInfo(effort, 'reasoning.effort')
  }

  const rootEffort = normalizeNonEmptyString(payload?.reasoning_effort)
  if (rootEffort) {
    return createReasoningInfo(rootEffort, 'reasoning_effort')
  }

  return createReasoningInfo()
}

const extractAnthropicReasoningInfo = (payload) => {
  const outputEffort = normalizeNonEmptyString(payload?.output_config?.effort)
  if (outputEffort) {
    return createReasoningInfo(outputEffort, 'output_config.effort')
  }

  const thinking = payload?.thinking

  if (thinking === true) {
    return createReasoningInfo('enabled', 'thinking')
  }

  const thinkingString = normalizeNonEmptyString(thinking)
  if (thinkingString) {
    return createReasoningInfo(thinkingString, 'thinking')
  }

  if (!thinking || typeof thinking !== 'object' || Array.isArray(thinking)) {
    return createReasoningInfo()
  }

  const thinkingType = normalizeNonEmptyString(thinking.type)
  const thinkingEnabled = typeof thinking.enabled === 'boolean' ? thinking.enabled : null
  const thinkingBudget = normalizeInteger(thinking.budget_tokens)

  if (thinkingType === 'disabled' || thinkingType === 'none' || thinkingEnabled === false) {
    return createReasoningInfo('none', 'thinking')
  }

  if (thinkingType && thinkingBudget !== null) {
    return createReasoningInfo(
      `${thinkingType} / ${formatReasoningBudget(thinkingBudget)}`,
      'thinking.type,thinking.budget_tokens',
    )
  }

  if (thinkingType) {
    return createReasoningInfo(thinkingType, 'thinking.type')
  }

  if (thinkingEnabled === true && thinkingBudget !== null) {
    return createReasoningInfo(
      `enabled / ${formatReasoningBudget(thinkingBudget)}`,
      'thinking.enabled,thinking.budget_tokens',
    )
  }

  if (thinkingEnabled === true) {
    return createReasoningInfo('enabled', 'thinking.enabled')
  }

  if (thinkingBudget !== null) {
    return createReasoningInfo(formatReasoningBudget(thinkingBudget), 'thinking.budget_tokens')
  }

  return createReasoningInfo()
}

const extractGeminiReasoningInfo = (payload) => {
  const thinkingConfig = payload?.generationConfig?.thinkingConfig
  if (!thinkingConfig || typeof thinkingConfig !== 'object' || Array.isArray(thinkingConfig)) {
    return createReasoningInfo()
  }

  const thinkingLevel = normalizeNonEmptyString(thinkingConfig.thinkingLevel || thinkingConfig.thinking_level)
  if (thinkingLevel) {
    return createReasoningInfo(thinkingLevel, 'generationConfig.thinkingConfig.thinkingLevel')
  }

  const thinkingBudget = normalizeInteger(thinkingConfig.thinkingBudget ?? thinkingConfig.thinking_budget)
  if (thinkingBudget === -1) {
    return createReasoningInfo('dynamic', 'generationConfig.thinkingConfig.thinkingBudget')
  }

  if (thinkingBudget === 0) {
    return createReasoningInfo('none', 'generationConfig.thinkingConfig.thinkingBudget')
  }

  if (thinkingBudget !== null) {
    return createReasoningInfo(formatReasoningBudget(thinkingBudget), 'generationConfig.thinkingConfig.thinkingBudget')
  }

  if (thinkingConfig.includeThoughts === false || thinkingConfig.include_thoughts === false) {
    return createReasoningInfo('none', 'generationConfig.thinkingConfig.includeThoughts')
  }

  return createReasoningInfo()
}

export const extractRequestReasoningInfo = (payload) => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return createReasoningInfo()
  }

  const extractors = [extractOpenAIReasoningInfo, extractAnthropicReasoningInfo, extractGeminiReasoningInfo]

  for (const extractor of extractors) {
    const result = extractor(payload)
    if (result.reasoningDisplay) {
      return result
    }
  }

  return createReasoningInfo()
}

const parsePreviewJson = (preview) => {
  if (typeof preview !== 'string' || !preview) {
    return null
  }

  const directCandidate = preview.trim()
  try {
    return JSON.parse(directCandidate)
  } catch (error) {
    // fall through to suffix stripping below
  }

  const suffixMatch = directCandidate.match(PREVIEW_TRUNCATION_SUFFIX_PATTERN)
  if (!suffixMatch) {
    return null
  }

  const withoutSuffix = directCandidate.slice(0, -suffixMatch[0].length)
  try {
    return JSON.parse(withoutSuffix)
  } catch (error) {
    return null
  }
}

const extractPreviewReasoningInfo = (preview) => {
  if (typeof preview !== 'string' || !preview) {
    return createReasoningInfo()
  }

  const parsed = parsePreviewJson(preview)
  if (parsed) {
    return extractRequestReasoningInfo(parsed)
  }

  const openAIEffort = preview.match(/"reasoning"\s*:\s*\{[\s\S]{0,240}?"effort"\s*:\s*"([^"]+)"/)
  if (openAIEffort?.[1]) {
    return createReasoningInfo(openAIEffort[1], 'reasoning.effort')
  }

  const legacyOpenAIEffort = preview.match(/"reasoning_effort"\s*:\s*"([^"]+)"/)
  if (legacyOpenAIEffort?.[1]) {
    return createReasoningInfo(legacyOpenAIEffort[1], 'reasoning_effort')
  }

  const anthropicOutputEffort = preview.match(/"output_config"\s*:\s*\{[\s\S]{0,240}?"effort"\s*:\s*"([^"]+)"/)
  if (anthropicOutputEffort?.[1]) {
    return createReasoningInfo(anthropicOutputEffort[1], 'output_config.effort')
  }

  const thinkingSegmentIndex = preview.indexOf('"thinking"')
  if (thinkingSegmentIndex >= 0) {
    const thinkingSegment = preview.slice(thinkingSegmentIndex, thinkingSegmentIndex + 320)
    const thinkingType = thinkingSegment.match(/"type"\s*:\s*"([^"]+)"/)?.[1] || null
    const thinkingBudget = thinkingSegment.match(/"budget_tokens"\s*:\s*(-?\d+)/)?.[1] || null

    if (thinkingType && thinkingBudget !== null) {
      return createReasoningInfo(
        `${thinkingType} / ${formatReasoningBudget(Number(thinkingBudget))}`,
        'thinking.type,thinking.budget_tokens',
      )
    }
    if (thinkingType) {
      return createReasoningInfo(thinkingType, 'thinking.type')
    }
    if (thinkingBudget !== null) {
      return createReasoningInfo(formatReasoningBudget(Number(thinkingBudget)), 'thinking.budget_tokens')
    }
  }

  const geminiSegmentIndex = preview.indexOf('"thinkingConfig"')
  if (geminiSegmentIndex >= 0) {
    const geminiSegment = preview.slice(geminiSegmentIndex, geminiSegmentIndex + 320)
    const thinkingLevel = geminiSegment.match(/"thinkingLevel"\s*:\s*"([^"]+)"/)?.[1] || null
    const thinkingBudget = geminiSegment.match(/"thinkingBudget"\s*:\s*(-?\d+)/)?.[1] || null

    if (thinkingLevel) {
      return createReasoningInfo(thinkingLevel, 'generationConfig.thinkingConfig.thinkingLevel')
    }
    if (thinkingBudget !== null) {
      const budgetValue = Number(thinkingBudget)
      const display = budgetValue === -1 ? 'dynamic' : budgetValue === 0 ? 'none' : formatReasoningBudget(budgetValue)
      return createReasoningInfo(display, 'generationConfig.thinkingConfig.thinkingBudget')
    }
  }

  return createReasoningInfo()
}

export const resolveRequestDetailReasoning = (detail = {}) => {
  const storedDisplay = normalizeNonEmptyString(detail.reasoningDisplay)
  const storedSource = normalizeNonEmptyString(detail.reasoningSource)
  if (storedDisplay) {
    return createReasoningInfo(storedDisplay, storedSource)
  }

  const snapshot = detail.requestBodySnapshot
  if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
    if (typeof snapshot.preview === 'string') {
      const previewResult = extractPreviewReasoningInfo(snapshot.preview)
      if (previewResult.reasoningDisplay) {
        return previewResult
      }
    }

    return extractRequestReasoningInfo(snapshot)
  }

  return createReasoningInfo()
}

const sanitizeValue = (value, ctx, keyPath = '', depth = 0) => {
  if (value === null || value === undefined) {
    return value
  }

  if (typeof value === 'string') {
    if (keyPath && isSensitiveKey(keyPath)) {
      return maskSensitiveValue(value)
    }
    return truncateString(value, ctx.maxStringChars)
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return value
  }

  if (typeof value === 'bigint') {
    return value.toString()
  }

  if (typeof value === 'function') {
    return '[Function]'
  }

  if (depth >= ctx.maxDepth) {
    if (Array.isArray(value)) {
      return `[Array(${value.length})]`
    }
    return '[Object]'
  }

  if (typeof value === 'object') {
    if (ctx.seen.has(value)) {
      return '[Circular]'
    }
    ctx.seen.add(value)

    if (Array.isArray(value)) {
      const limit = value.length < ctx.maxArrayItems ? value.length : ctx.maxArrayItems
      const result = new Array(limit)
      const nextDepth = depth + 1
      for (let index = 0; index < limit; index++) {
        result[index] = sanitizeValue(value[index], ctx, `${keyPath}[${index}]`, nextDepth)
      }

      if (value.length > ctx.maxArrayItems) {
        result.push(`...[${value.length - ctx.maxArrayItems} more items]`)
      }

      return result
    }

    const result = {}
    const nextDepth = depth + 1
    for (const [key, childValue] of Object.entries(value)) {
      const childPath = keyPath ? `${keyPath}.${key}` : key
      if (key === ENCRYPTED_CONTENT_KEY) {
        result[key] = createOmittedValue(childValue)
        continue
      }

      if (key === TOOLS_KEY) {
        if (Array.isArray(childValue)) {
          result[key] = childValue.slice(0, ctx.maxArrayItems).map((item) => summarizeToolEntry(item))

          if (childValue.length > ctx.maxArrayItems) {
            result[key].push(`...[${childValue.length - ctx.maxArrayItems} more items]`)
          }
        } else if (childValue && typeof childValue === 'object') {
          result[key] = summarizeToolEntry(childValue)
        } else {
          result[key] = sanitizeValue(childValue, ctx, childPath, nextDepth)
        }
        continue
      }

      if (isSensitiveKey(key)) {
        result[key] = maskSensitiveValue(childValue)
        continue
      }

      result[key] = sanitizeValue(childValue, ctx, childPath, nextDepth)
    }

    return result
  }

  return String(value)
}

const enforceTotalSize = (snapshot, maxTotalChars = DEFAULT_MAX_TOTAL_CHARS) => {
  // 无总长度上限时跳过多余的整包 JSON.stringify
  if (maxTotalChars >= Number.MAX_SAFE_INTEGER) {
    return snapshot
  }
  let json
  try {
    json = JSON.stringify(snapshot)
  } catch (error) {
    return {
      error: 'snapshot_stringify_failed',
      message: error?.message || String(error),
    }
  }

  if (json.length <= maxTotalChars) {
    return snapshot
  }

  return {
    summary: 'request body snapshot truncated',
    originalChars: json.length,
    maxChars: maxTotalChars,
    preview: truncateString(json, maxTotalChars),
  }
}

export const sanitizeRequestBodySnapshot = (body, options = {}) => {
  if (body === undefined) {
    return null
  }

  const seen = new WeakSet()
  const sanitized = sanitizeValue(
    body,
    {
      seen,
      maxDepth: options.maxDepth || DEFAULT_MAX_DEPTH,
      maxArrayItems: options.maxArrayItems || DEFAULT_MAX_ARRAY_ITEMS,
      maxStringChars: options.maxStringChars || DEFAULT_MAX_STRING_CHARS,
    },
    '',
    0,
  )

  return enforceTotalSize(sanitized, options.maxTotalChars || DEFAULT_MAX_TOTAL_CHARS)
}

const getRequestEndpoint = (req) => {
  if (!req) {
    return null
  }

  const originalUrl = req.originalUrl || req.url || req.path || null
  if (!originalUrl) {
    return null
  }

  const queryIndex = originalUrl.indexOf('?')
  return queryIndex >= 0 ? originalUrl.slice(0, queryIndex) : originalUrl
}

const toTimestampMs = (value) => {
  const numericValue = toFiniteNumber(value)
  if (numericValue !== null) {
    return numericValue
  }

  if (value instanceof Date) {
    const dateValue = value.getTime()
    return Number.isFinite(dateValue) ? dateValue : null
  }

  if (typeof value !== 'string') {
    return null
  }

  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

export const createRequestDetailMeta = (req, overrides = {}) => {
  const nowMs = Date.now()
  const statusCode = toFiniteNumber(overrides.statusCode)
  const durationMs = toFiniteNumber(overrides.durationMs)
  const requestStartedAt = toFiniteNumber(overrides.requestStartedAt)
  const reqStartedAt = toFiniteNumber(req?.requestStartedAt)
  const effectiveStart = requestStartedAt ?? reqStartedAt
  const requestBody = overrides.requestBody !== undefined ? overrides.requestBody : req?.body
  const responseBody = overrides.responseBody !== undefined ? overrides.responseBody : req?._crsResponseBody

  const firstTokenMsOverride = toFiniteNumber(overrides.firstTokenMs)
  const meta = {
    [PROMO_SNAPSHOT]: overrides[PROMO_SNAPSHOT] ?? req?.[PROMO_SNAPSHOT],
    billingModel: overrides.billingModel ?? req?._crsBillingModel ?? null,
    requestedServiceTier: observedTier(
      overrides.requestedServiceTier ?? req?._relayOpsRequestedTier ?? requestBody?.service_tier,
    ),
    upstreamServiceTier: observedTier(overrides.upstreamServiceTier ?? req?._crsUpstreamServiceTier),
    routeBilling: req?.apiKey?._relayRoute
      ? {
          groupId: req.apiKey._relayRoute.binding.startsWith('group:') ? req.apiKey._relayRoute.binding.slice(6) : null,
        }
      : null,
    relayRoute: req?.apiKey?._relayRoute
      ? {
          code: req.apiKey._relayRoute.code,
          name: req.apiKey._relayRoute.name,
          requestedModel: req._relayRouteModel?.requestedModel ?? null,
          mappedModel: req._relayRouteModel?.mappedModel ?? null,
        }
      : null,
    requestId: overrides.requestId || req?.requestId || null,
    billingDedupId: overrides.billingDedupId ?? null,
    billingDedupTtl: overrides.billingDedupTtl ?? null,
    throwOnBillingFailure: overrides.throwOnBillingFailure === true,
    endpoint: overrides.endpoint || getRequestEndpoint(req),
    method: overrides.method || req?.method || null,
    statusCode: statusCode ?? req?.res?.statusCode ?? 200,
    stream:
      typeof overrides.stream === 'boolean' ? overrides.stream : Boolean(requestBody && requestBody.stream === true),
    durationMs: durationMs ?? (effectiveStart ? Math.max(0, nowMs - effectiveStart) : null),
    requestStartedAt: effectiveStart ? new Date(effectiveStart).toISOString() : null,
    requestBody,
    responseBody,
    videoTaskId: req?._crsVideoTaskId || null,
    errorCode: overrides.errorCode ?? null,
    errorMessage: overrides.errorMessage ?? null,
    protocolTerminal: overrides.protocolTerminal ?? req?._crsProtocolTerminal ?? null,
  }
  const groupCostHoldGroupId = overrides.groupCostHoldGroupId || req?.apiKey?.groupCostHoldGroupId
  if (groupCostHoldGroupId) {
    meta.groupCostHoldGroupId = String(groupCostHoldGroupId)
  }
  if (overrides.groupCostHoldMeta ?? req?.apiKey?.groupCostHoldMeta) {
    meta.groupCostHoldMeta = overrides.groupCostHoldMeta ?? req.apiKey.groupCostHoldMeta
  }
  // firstTokenMs 用 getter：流式可能在 create 之后才写出首包，finalize/spread 时再读 req 实时值
  // [人工决策] 对齐 new-api：TTFT 取「首次内容写出」而非 create 时刻快照
  Object.defineProperty(meta, 'firstTokenMs', {
    enumerable: true,
    configurable: true,
    get() {
      if (firstTokenMsOverride !== null) {
        return firstTokenMsOverride
      }
      return toFiniteNumber(req?.firstTokenMs)
    },
  })
  // 计费附加量（按图张数/音频秒等），仅透传给 recordUsage → calculateCost，不进请求体快照语义
  // DEC_20261014_042905 分段耗时沿用明细开关及保留期，同时写日志并在详情展示。
  Object.defineProperty(meta, 'timings', {
    enumerable: true,
    get: () => (overrides.timings !== undefined ? normalizeRequestTimings(overrides.timings) : getRequestTimings(req)),
  })
  if (overrides.billingUsage && typeof overrides.billingUsage === 'object') {
    meta.billingUsage = overrides.billingUsage
  }
  // 跨协议桥 / token 估算标记（管理端请求详情展示）
  const protocolBridge = overrides.protocolBridge || req?._crsProtocolBridge
  if (protocolBridge) {
    meta.protocolBridge = String(protocolBridge)
  }
  if (overrides.clientInterrupted) {
    meta.clientInterrupted = true
  }
  if (overrides.tokenCountEstimate === true) {
    meta.tokenCountEstimate = true
  }
  if (overrides.tokenCountEstimateMethod) {
    meta.tokenCountEstimateMethod = String(overrides.tokenCountEstimateMethod)
  }
  Object.assign(meta, upstreamTrace(req, overrides))
  if (req) {
    requestMetaRequests.set(meta, req)
  }
  return meta
}

// HTTP 请求标识和协议响应标识分别来自响应头与响应体。两者均可由上游控制。
const traceId = (value) => {
  if (typeof value !== 'string' || /^(?:sk-|cr_|xai-|eyJ|https?:)/i.test(value)) {
    return null
  }
  return /^[a-z0-9_.:=/-]{1,200}$/i.test(value) ? value : null
}

export const upstreamTrace = (req, overrides = {}) => {
  const requestId = traceId(
    overrides.upstreamRequestId ||
      extractUpstreamRequestId(overrides.upstreamHeaders || overrides.responseHeaders || req?._crsUpstreamHeaders, {
        headerName: overrides.upstreamRequestIdHeader || req?._crsUpstreamRequestIdHeader,
      }),
  )
  const responseId = traceId(overrides.upstreamResponseId || req?._crsUpstreamResponseId)
  return {
    ...(requestId && { upstreamRequestId: requestId }),
    ...(responseId && { upstreamResponseId: responseId }),
  }
}

// 从上游响应头解析 request id；headerName 非空时只读该头
export const extractUpstreamRequestId = (headers, options = {}) => {
  if (!headers || typeof headers !== 'object') {
    return null
  }
  const configured =
    typeof options.headerName === 'string' && options.headerName.trim() ? options.headerName.trim() : ''
  if (CREDENTIAL_KEY_PATTERN.test(configured)) {
    return null
  }
  const candidates = configured
    ? [configured]
    : [
        'x-request-id',
        'request-id',
        'x-openai-request-id',
        'openai-request-id',
        'cf-ray',
        'anthropic-request-id',
        'x-anthropic-request-id',
      ]
  const lowerMap = new Map()
  for (const [key, value] of Object.entries(headers)) {
    if (typeof key === 'string') {
      lowerMap.set(key.toLowerCase(), value)
    }
  }
  for (const name of candidates) {
    const raw = lowerMap.get(String(name).toLowerCase())
    if (typeof raw === 'string' && raw.trim()) {
      return raw.trim().slice(0, 200)
    }
    if (Array.isArray(raw) && raw.length > 0 && typeof raw[0] === 'string' && raw[0].trim()) {
      return raw[0].trim().slice(0, 200)
    }
  }
  return null
}

export const finalizeRequestDetailMeta = (requestMeta = null) => {
  if (!requestMeta || typeof requestMeta !== 'object') {
    return null
  }

  const requestStartedAtMs = toTimestampMs(requestMeta.requestStartedAt)
  const durationMs =
    requestStartedAtMs !== null ? Math.max(0, Date.now() - requestStartedAtMs) : toFiniteNumber(requestMeta.durationMs)
  // finalize 时再读一遍 req 上可能刚打上的首包点（通过 overrides 传入）
  const firstTokenMs = toFiniteNumber(requestMeta.firstTokenMs)
  requestMetaRequests.get(requestMeta)?._crsRecordRelayResult?.({
    statusCode: requestMeta.statusCode,
    errorCode: requestMeta.errorCode,
    errorMessage: requestMeta.errorMessage,
    hasUsage: true,
  })

  return {
    ...requestMeta,
    durationMs,
    firstTokenMs,
  }
}

export const recordRequestUsageSummary = (requestMeta, record) => {
  const req = requestMetaRequests.get(requestMeta)
  if (!req) {
    return
  }
  const previous = req._crsUsageSummary
  const summary = {
    model: record.model,
    requestedServiceTier: observedTier(requestMeta.requestedServiceTier),
    upstreamServiceTier: observedTier(requestMeta.upstreamServiceTier),
    serviceTier: observedTier(record.billingAudit?.serviceTier ?? record.serviceTier),
    accountId: record.accountId,
    accountType: record.accountType,
    protocolTerminal: record.billingAudit?.protocolTerminal ?? null,
    recordCount: (previous?.recordCount ?? 0) + 1,
    ...(requestMeta.tokenCountEstimate && {
      tokenCountEstimate: true,
      tokenCountEstimateMethod: requestMeta.tokenCountEstimateMethod,
    }),
  }
  for (const field of [
    'inputTokens',
    'outputTokens',
    'cacheReadTokens',
    'cacheCreateTokens',
    'thinkingTokens',
    'totalTokens',
    'cost',
    'realCost',
  ]) {
    summary[field] = (previous?.[field] ?? 0) + (record[field] ?? 0)
  }
  req._crsUsageSummary = summary
}

// 转发 API 路径前缀（鉴权后的上游转发面）
const RELAY_PATH_PREFIXES = [
  '/api/',
  '/claude/',
  '/openai/',
  '/gemini/',
  '/droid/',
  '/grok/',
  '/azure/',
  '/antigravity/',
  '/gemini-cli/',
  '/v1/',
  '/v1beta/',
  '/backend-api/',
]

// 是否应把失败响应写入请求明细（成功仍走 recordUsage 采集，避免双写）
// DEC_20260904_162520 失败请求也要进请求明细并带 status/error，列表可直接看成功失败
export const shouldCaptureFailedRequestDetail = ({ statusCode, path, apiKeyId } = {}) => {
  if (!apiKeyId) {
    return false
  }
  if (!Number.isInteger(statusCode) || statusCode < 400) {
    return false
  }
  const requestPath = typeof path === 'string' ? path : ''
  if (!requestPath || requestPath === '/') {
    return false
  }
  // 管理面/非转发路径排除
  if (
    requestPath.startsWith('/admin') ||
    requestPath.startsWith('/users') ||
    requestPath.startsWith('/web') ||
    requestPath.startsWith('/payment') ||
    requestPath.startsWith('/apiStats') ||
    requestPath === '/health' ||
    requestPath.startsWith('/admin-next')
  ) {
    return false
  }
  if (RELAY_PATH_PREFIXES.some((prefix) => requestPath === prefix.slice(0, -1) || requestPath.startsWith(prefix))) {
    return true
  }
  // 官方别名根路径：/v1/messages 等
  if (requestPath === '/v1' || requestPath.startsWith('/v1/') || requestPath.startsWith('/v1beta')) {
    return true
  }
  return false
}

// 从已返回给客户端的 error body 提取摘要（供失败明细落库）
export const extractClientErrorSummary = (responseBody) => {
  if (!responseBody) {
    return { errorMessage: null, errorCode: null }
  }
  if (typeof responseBody === 'string') {
    const trimmed = responseBody.trim()
    if (!trimmed) {
      return { errorMessage: null, errorCode: null }
    }
    // SSE: 尝试从 data: JSON 行提取 error.message/code
    if (trimmed.includes('data: ') || trimmed.startsWith('{')) {
      const lines = trimmed.split('\n')
      for (const line of lines) {
        const raw = line.startsWith('data: ') ? line.slice(6).trim() : line.trim()
        if (!raw || raw === '[DONE]') {
          continue
        }
        try {
          const parsed = JSON.parse(raw)
          // 支持 OpenAI {error:{message}} 与 Claude {error:string, details, status}
          if (parsed && typeof parsed === 'object') {
            if (typeof parsed.error === 'string' || parsed.details !== undefined) {
              const fromClaude = extractClientErrorSummary(parsed)
              if (fromClaude.errorMessage || fromClaude.errorCode) {
                return fromClaude
              }
            }
            const nested = parsed.error || parsed.response?.error || parsed
            if (nested && typeof nested === 'object') {
              const message =
                typeof nested.message === 'string' ? nested.message : typeof nested.msg === 'string' ? nested.msg : null
              const code =
                typeof nested.code === 'string' ? nested.code : typeof nested.type === 'string' ? nested.type : null
              if (message || code) {
                return {
                  errorMessage: message ? message.trim().slice(0, 500) : null,
                  errorCode: code ? code.trim().slice(0, 120) : null,
                }
              }
            }
          }
        } catch {
          // continue
        }
      }
    }
    return { errorMessage: trimmed.slice(0, 500), errorCode: null }
  }
  if (typeof responseBody !== 'object') {
    return { errorMessage: null, errorCode: null }
  }

  // Claude 流式错误形状：error 为字符串，具体内容在 details（对象或 JSON 字符串）
  // DEC_20260905_110000 仅当 error 为 string 时走此分支，避免 error 对象被 status 盖掉
  if (typeof responseBody.error === 'string') {
    let nested = null
    if (typeof responseBody.details === 'string' && responseBody.details.trim()) {
      try {
        nested = JSON.parse(responseBody.details)
      } catch {
        nested = null
      }
      if (!nested) {
        // details 已是脱敏后的纯文案
        return {
          errorMessage: responseBody.details.trim().slice(0, 500),
          errorCode:
            typeof responseBody.error === 'string'
              ? responseBody.error.trim().slice(0, 120)
              : typeof responseBody.status === 'number'
                ? String(responseBody.status)
                : null,
        }
      }
    } else if (responseBody.details && typeof responseBody.details === 'object') {
      nested = responseBody.details
    }
    if (nested && typeof nested === 'object') {
      const inner = nested.error && typeof nested.error === 'object' ? nested.error : nested
      const message =
        typeof inner.message === 'string'
          ? inner.message
          : typeof inner.msg === 'string'
            ? inner.msg
            : typeof nested.details === 'string'
              ? nested.details
              : null
      const code =
        typeof inner.code === 'string'
          ? inner.code
          : typeof inner.type === 'string'
            ? inner.type
            : typeof responseBody.error === 'string'
              ? responseBody.error
              : null
      if (message || code) {
        return {
          errorMessage: message ? message.trim().slice(0, 500) : null,
          errorCode: code ? String(code).trim().slice(0, 120) : null,
        }
      }
    }
  }

  const err = responseBody.error
  if (err && typeof err === 'object') {
    const message = typeof err.message === 'string' ? err.message : typeof err.msg === 'string' ? err.msg : null
    const code = typeof err.code === 'string' ? err.code : typeof err.type === 'string' ? err.type : null
    return {
      errorMessage: message ? message.trim().slice(0, 500) : null,
      errorCode: code ? code.trim().slice(0, 120) : null,
    }
  }
  // OpenAI SSE/WS：response.failed 常把 error 放在 response.error
  const responseError =
    responseBody.response && typeof responseBody.response === 'object' ? responseBody.response.error : null
  if (responseError && typeof responseError === 'object') {
    const message =
      typeof responseError.message === 'string'
        ? responseError.message
        : typeof responseError.msg === 'string'
          ? responseError.msg
          : null
    const code =
      typeof responseError.code === 'string'
        ? responseError.code
        : typeof responseError.type === 'string'
          ? responseError.type
          : null
    if (message || code) {
      return {
        errorMessage: message ? message.trim().slice(0, 500) : null,
        errorCode: code ? String(code).trim().slice(0, 120) : null,
      }
    }
  }
  if (typeof responseBody.error === 'string' && responseBody.error.trim()) {
    return {
      errorMessage: responseBody.error.trim().slice(0, 500),
      errorCode: typeof responseBody.status === 'number' ? String(responseBody.status) : null,
    }
  }
  if (typeof responseBody.message === 'string' && responseBody.message.trim()) {
    return {
      errorMessage: responseBody.message.trim().slice(0, 500),
      errorCode: typeof responseBody.code === 'string' ? responseBody.code.trim().slice(0, 120) : null,
    }
  }
  return { errorMessage: null, errorCode: null }
}

// 组装失败请求明细 payload（无 token/费用，仅状态与错误摘要）
export const buildFailedRequestDetailPayload = ({ req, statusCode, durationMs, responseBody, path } = {}) => {
  const summary = extractClientErrorSummary(responseBody)
  const body = req && req.body && typeof req.body === 'object' ? req.body : null
  const model =
    (body && typeof body.model === 'string' && body.model) ||
    (req && typeof req._crsRequestedModel === 'string' && req._crsRequestedModel) ||
    null
  return {
    requestId: req?.requestId || null,
    timestamp: new Date().toISOString(),
    requestStartedAt:
      Number.isFinite(req?.requestStartedAt) && req.requestStartedAt > 0
        ? new Date(req.requestStartedAt).toISOString()
        : null,
    endpoint: path || null,
    method: req?.method || null,
    statusCode: Number.isInteger(statusCode) ? statusCode : 500,
    errorMessage: summary.errorMessage,
    errorCode: summary.errorCode,
    requestedServiceTier: observedTier(req?._relayOpsRequestedTier ?? body?.service_tier),
    upstreamServiceTier: observedTier(req?._crsUpstreamServiceTier),
    stream: Boolean(body && body.stream === true),
    durationMs: toFiniteNumber(durationMs),
    firstTokenMs: toFiniteNumber(req?.firstTokenMs),
    timings: getRequestTimings(req),
    requestBody: body || undefined,
    apiKeyId: req?.apiKey?.id || null,
    accountId: req?._crsAccountId || req?.account?.id || null,
    accountType: req?._crsAccountType || req?.account?.accountType || null,
    model: model || 'unknown',
    ...upstreamTrace(req),
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
    totalTokens: 0,
    cost: 0,
    realCost: 0,
  }
}

// 解析实际生效的 OpenAI service_tier：上游回包是唯一事实源，请求体仅在回包「没有该字段」时兜底。
//
// [人工决策-2026-08-24 11:33:43] 上游回传的档位一律照收，包括 default 与 auto——官方定义
// response.service_tier 是「实际用于服务本次请求的处理档位」，且明确「可能与请求参数不同」，
// default 即标准定价。请求 fast 但因无资格/容量回退时上游就回 default/auto，此时若按请求的
// fast 收费就是多收。
//
// 判定边界只有一条：回包「有没有这个字段」，而不是「字段值像不像结论」。
// 把某些回传值（曾是 default，后是 auto）当成「未回传」再回落请求意图，就是按请求意图
// 覆盖上游结果 —— 这是同一个多收缺陷的两次发作，故不再对回包值做任何豁免。
// 反向漏收由回包本身覆盖：请求 auto 而上游实际按 priority 服务时，回包就是 priority。
//
// 回落请求体时仍排除 auto/default：它们不是价格档，等价于「按基础价」。
export const resolveOpenAIServiceTier = (responseTier, requestTier) => {
  const normalize = (value) => (typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : '')

  // 回包有值就是权威结论，原样返回，绝不回落请求值
  const fromResponse = normalize(responseTier)
  if (fromResponse) {
    return fromResponse
  }

  const fromRequest = normalize(requestTier)
  if (fromRequest && fromRequest !== 'auto' && fromRequest !== 'default') {
    return fromRequest
  }
  return null
}

export const extractOpenAICacheReadTokens = (usage = {}) => {
  if (!usage || typeof usage !== 'object') {
    return 0
  }

  const candidates = [
    usage.input_tokens_details?.cached_tokens,
    usage.input_tokens_details?.cached_token,
    usage.prompt_tokens_details?.cached_tokens,
    usage.prompt_tokens_details?.cached_token,
    usage.cache_read_input_tokens,
    usage.cache_read_tokens,
  ]

  for (const value of candidates) {
    if (value === undefined || value === null || value === '') {
      continue
    }

    const parsed = Number(value)
    if (Number.isFinite(parsed)) {
      return Math.max(0, parsed)
    }
  }

  return 0
}

// OpenAI/Responses 的输入总量包含缓存；计费入口使用互不重叠的 token 桶。
export const normalizeOpenAITokenUsage = (usage = {}) => {
  const tokenCount = (value) => Math.max(0, Math.trunc(toFiniteNumber(value) ?? 0))
  const totalInputTokens = tokenCount(usage.input_tokens ?? usage.prompt_tokens)
  const cacheReadTokens = Math.min(totalInputTokens, tokenCount(extractOpenAICacheReadTokens(usage)))
  const details = usage.input_tokens_details ?? usage.prompt_tokens_details ?? {}
  const lifetimes = getOpenAICacheWriteDetails(usage)
  const cacheCreateTokens = Math.min(
    totalInputTokens - cacheReadTokens,
    tokenCount(
      details.cache_write_tokens ??
        details.cache_creation_input_tokens ??
        details.cache_creation_tokens ??
        usage.cache_creation_input_tokens ??
        usage.cache_creation_tokens ??
        (lifetimes ? lifetimes.ttl_30m_tokens + lifetimes.ttl_12h_tokens : 0),
    ),
  )
  return {
    inputTokens: totalInputTokens - cacheReadTokens - cacheCreateTokens,
    outputTokens: tokenCount(usage.output_tokens ?? usage.completion_tokens),
    cacheReadTokens,
    cacheCreateTokens,
    totalInputTokens,
    ...(lifetimes ? { cacheWriteDetails: getOpenAICacheWriteDetails(usage, cacheCreateTokens) } : {}),
  }
}

const GEMINI_COMPONENT_TOKEN_FIELDS = new Set([
  'promptTokenCount',
  'cachedContentTokenCount',
  'candidatesTokenCount',
  'thoughtsTokenCount',
  'toolUsePromptTokenCount',
])

const GEMINI_TOKEN_FIELDS = new Set([...GEMINI_COMPONENT_TOKEN_FIELDS, 'totalTokenCount'])

// 流中的用量是累计快照；缺失或空尾帧保留上次值，显式 0 仍然有效。
// DEC_20261201_172327 本帧更新分项但未显式上报 totalTokenCount 时，按合并后的最新分项重算总数。
export const mergeGeminiUsage = (previous, reported) => {
  if (!reported || typeof reported !== 'object' || Array.isArray(reported)) {
    return previous
  }
  const fields = Object.entries(reported).filter(([key, value]) => {
    if (value === undefined || value === null) {
      return false
    }
    if (!GEMINI_TOKEN_FIELDS.has(key)) {
      return true
    }
    const count = toFiniteNumber(value)
    return count !== null && count >= 0
  })
  if (!fields.some(([key]) => GEMINI_TOKEN_FIELDS.has(key))) {
    return previous
  }
  const merged = { ...previous, ...Object.fromEntries(fields) }
  const hasExplicitTotal = fields.some(([key]) => key === 'totalTokenCount')
  const hasComponentUpdate = fields.some(([key]) => GEMINI_COMPONENT_TOKEN_FIELDS.has(key))
  if (!hasExplicitTotal && hasComponentUpdate) {
    const tokenCount = (value) => Math.max(0, Math.trunc(toFiniteNumber(value) ?? 0))
    const totalInputTokens =
      Math.max(tokenCount(merged.promptTokenCount), tokenCount(merged.cachedContentTokenCount)) +
      tokenCount(merged.toolUsePromptTokenCount)
    const totalOutputTokens = tokenCount(merged.candidatesTokenCount) + tokenCount(merged.thoughtsTokenCount)
    merged.totalTokenCount = totalInputTokens + totalOutputTokens
  }
  return merged
}

// Gemini 普通输入包含缓存命中，工具输入另计，candidate 与 thoughts 分开报告。
export const normalizeGeminiTokenUsage = (usage = {}) => {
  const tokenCount = (value) => Math.max(0, Math.trunc(toFiniteNumber(value) ?? 0))
  const cacheReadTokens = tokenCount(usage.cachedContentTokenCount)
  const totalInputTokens =
    Math.max(tokenCount(usage.promptTokenCount), cacheReadTokens) + tokenCount(usage.toolUsePromptTokenCount)
  return {
    inputTokens: totalInputTokens - cacheReadTokens,
    outputTokens: tokenCount(usage.candidatesTokenCount),
    cacheReadTokens,
    cacheCreateTokens: 0,
    totalInputTokens,
  }
}

// 提取思考/reasoning tokens（OpenAI/Codex/Gemini/Grok 字段名不一）
export const extractThinkingTokens = (usage = {}) => {
  if (!usage || typeof usage !== 'object') {
    return 0
  }

  const candidates = [
    usage.output_tokens_details?.thinking_tokens,
    usage.thinking_tokens,
    usage.thinkingTokens,
    usage.reasoning_tokens,
    usage.reasoningTokens,
    usage.thoughtsTokenCount,
    usage.output_tokens_details?.reasoning_tokens,
    usage.output_token_details?.reasoning_tokens,
    usage.completion_tokens_details?.reasoning_tokens,
  ]

  for (const value of candidates) {
    if (value === undefined || value === null || value === '') {
      continue
    }

    const parsed = Number(value)
    if (!Number.isNaN(parsed)) {
      return Math.max(0, Math.floor(parsed))
    }
  }

  return 0
}

// 思考是否已计入 output/completion（决定计费与 allTokens 是否再加一遍）
// 官方口径：
// - OpenAI Chat/Codex Responses/Azure/Grok Responses 的 reasoning 已含在输出中，Grok Chat 在渠道入口统一口径
// - Gemini 原生 usageMetadata：thoughtsTokenCount 与 candidatesTokenCount 分立，计费需相加
export const isThinkingAlreadyInOutput = (usage = {}) => {
  if (!usage || typeof usage !== 'object') {
    return false
  }

  // 显式标记优先（buildTokenUsagePayload 会写入，避免扁平化丢细节）
  if (usage.reasoning_included_in_output === true || usage._thinkingAlreadyInOutput === true) {
    return true
  }
  if (usage.reasoning_included_in_output === false || usage._thinkingAlreadyInOutput === false) {
    return false
  }

  // 渠道归一化后，details.reasoning_tokens 是 output 子集
  if (
    usage.output_tokens_details?.thinking_tokens !== undefined &&
    usage.output_tokens_details?.thinking_tokens !== null
  ) {
    return true
  }
  if (
    usage.output_tokens_details?.reasoning_tokens !== undefined &&
    usage.output_tokens_details?.reasoning_tokens !== null
  ) {
    return true
  }
  if (
    usage.output_token_details?.reasoning_tokens !== undefined &&
    usage.output_token_details?.reasoning_tokens !== null
  ) {
    return true
  }
  if (
    usage.completion_tokens_details?.reasoning_tokens !== undefined &&
    usage.completion_tokens_details?.reasoning_tokens !== null
  ) {
    return true
  }

  // Gemini 原生：thoughts 与 candidates 分立
  if (usage.thoughtsTokenCount !== undefined && usage.thoughtsTokenCount !== null) {
    return false
  }

  return false
}

// 组装 recordUsage 对象重载入参：保留拆分后的 token，并把 raw usage 中的思考 tokens 一并带上
export const buildTokenUsagePayload = ({
  inputTokens = 0,
  outputTokens = 0,
  cacheCreateTokens = 0,
  cacheReadTokens = 0,
  rawUsage = null,
  cacheWriteDetails = null,
  extras = null,
} = {}) => {
  const raw = rawUsage && typeof rawUsage === 'object' ? rawUsage : {}
  const payload = {
    _upstreamUsage: projectUpstreamUsage(raw),
    input_tokens: inputTokens || 0,
    output_tokens: outputTokens || 0,
    cache_creation_input_tokens: cacheCreateTokens || 0,
    cache_read_input_tokens: cacheReadTokens || 0,
    reasoning_tokens: extractThinkingTokens(raw),
    // 扁平化后仍能判定「思考是否已在 output 内」，避免 OpenAI/Grok 双计、Gemini 漏计
    reasoning_included_in_output: isThinkingAlreadyInOutput(raw),
  }

  const lifetimes = getOpenAICacheWriteDetails(
    { cache_write_tokens_details: cacheWriteDetails ?? getOpenAICacheWriteDetails(raw) },
    cacheCreateTokens,
  )
  if (lifetimes) {
    payload.cache_write_tokens_details = lifetimes
  }

  // 保留官方 details，供下游/日志与兼容旧判定
  if (raw.completion_tokens_details) {
    payload.completion_tokens_details = raw.completion_tokens_details
  }
  if (raw.output_tokens_details) {
    payload.output_tokens_details = raw.output_tokens_details
  }
  if (raw.output_token_details) {
    payload.output_token_details = raw.output_token_details
  }
  if (raw.server_side_tool_usage_details) {
    payload.server_side_tool_usage_details = raw.server_side_tool_usage_details
  }
  if (raw.cost_in_usd_ticks !== undefined && raw.cost_in_usd_ticks !== null) {
    payload.cost_in_usd_ticks = raw.cost_in_usd_ticks
  }
  if (
    raw.thoughtsTokenCount !== undefined &&
    raw.thoughtsTokenCount !== null &&
    (payload.thoughtsTokenCount === undefined || payload.thoughtsTokenCount === null)
  ) {
    payload.thoughtsTokenCount = raw.thoughtsTokenCount
  }

  if (extras && typeof extras === 'object') {
    Object.assign(payload, extras)
  }
  return payload
}

export const buildGeminiTokenUsagePayload = (usage = {}) =>
  buildTokenUsagePayload({ ...normalizeGeminiTokenUsage(usage), rawUsage: usage })

export const isOpenAIRelatedEndpoint = (endpoint) => {
  if (typeof endpoint !== 'string') {
    return false
  }

  if (endpoint.startsWith('/azure/') || endpoint.startsWith('/droid/openai/')) {
    return true
  }

  if (!endpoint.startsWith('/openai/')) {
    return false
  }

  return !(
    endpoint === '/openai/claude' ||
    endpoint === '/openai/gemini' ||
    endpoint.startsWith('/openai/claude/') ||
    endpoint.startsWith('/openai/gemini/')
  )
}

export const getRequestDetailCacheMetrics = (detail = {}) => {
  const read = Math.max(0, Number(detail.cacheReadTokens) || 0)
  const create = Math.max(0, Number(detail.cacheCreateTokens) || 0)
  const input = Math.max(0, Number(detail.inputTokens) || 0)
  const isOpenAIRelated =
    OPENAI_RELATED_ACCOUNT_TYPES.has(detail.accountType) || isOpenAIRelatedEndpoint(detail.endpoint)
  const cacheCreateNotApplicable =
    isOpenAIRelated &&
    create === 0 &&
    [detail.cacheWrite30mTokens, detail.cacheWrite12hTokens].every((value) => value === null || value === undefined)
  const denominator = input + read + create

  if (denominator <= 0) {
    return {
      isOpenAIRelated,
      cacheCreateNotApplicable,
      numerator: read,
      denominator: 0,
      formula: CACHE_HIT_FORMULA,
      cacheHitFormula: CACHE_HIT_FORMULA,
      rate: 0,
    }
  }

  return {
    isOpenAIRelated,
    cacheCreateNotApplicable,
    numerator: read,
    denominator,
    formula: CACHE_HIT_FORMULA,
    cacheHitFormula: CACHE_HIT_FORMULA,
    rate: Number(((read / denominator) * 100).toFixed(2)),
  }
}

export const calculateCacheHitRate = (cacheReadTokensOrDetail = 0, cacheCreateTokens = 0, inputTokens = 0) => {
  if (typeof cacheReadTokensOrDetail === 'object' && cacheReadTokensOrDetail !== null) {
    return getRequestDetailCacheMetrics(cacheReadTokensOrDetail).rate
  }

  const read = Math.max(0, Number(cacheReadTokensOrDetail) || 0)
  const create = Math.max(0, Number(cacheCreateTokens) || 0)
  const input = Math.max(0, Number(inputTokens) || 0)
  const denominator = input + read + create

  if (denominator <= 0) {
    return 0
  }

  return Number(((read / denominator) * 100).toFixed(2))
}
