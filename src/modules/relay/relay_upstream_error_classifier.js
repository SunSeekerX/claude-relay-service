import { config as appConfig } from '../../../config/config.js'
import { logger } from '../../common/logger.js'
import { maskSecret as maskSecretBase } from '../../common/token_mask.js'
import { parseRetryAfterMilliseconds } from '../../common/retry_after.js'
import { TTL } from '../../infra/redis_key.js'

// 需要脱敏的请求/响应头（小写匹配）
const SENSITIVE_HEADER_KEYS = new Set([
  'authorization',
  'x-api-key',
  'api-key',
  'apikey',
  'x-goog-api-key',
  'x-api-token',
  'x-auth-token',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'openai-api-key',
  'anthropic-api-key',
  'x-amz-security-token',
])

// DEC_20261217_123148 错误历史默认单账户 500 条/全局 1000 条/TTL 3 天，正文截断 4KB/头 2KB
export const getHistoryLimits = () => {
  const eh = appConfig.upstreamError || {}
  const positiveInt = (value, fallback) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback)
  return {
    maxEntries: positiveInt(eh.errorHistoryMaxEntries, 500),
    ttlSeconds: TTL.errorHistory(),
    requestBodyMax: positiveInt(eh.errorHistoryRequestBodyMaxBytes, 4096),
    responseBodyMax: positiveInt(eh.errorHistoryResponseBodyMaxBytes, 4096),
    headersMax: positiveInt(eh.errorHistoryHeadersMaxBytes, 2048),
  }
}

export const resolveAccountTtlOverride = ({ policy, statusCode, errorType }) => {
  if (!policy) {
    return { skip: false, ttlOverrideSeconds: null, reason: '' }
  }

  // 关闭自动防护：任何上游错误都不自动标记临时不可用
  if (policy.disableAutoProtection) {
    return {
      skip: true,
      ttlOverrideSeconds: null,
      reason: 'account_auto_protection_disabled',
    }
  }

  if (policy.disableTempUnavailable) {
    return {
      skip: true,
      ttlOverrideSeconds: null,
      reason: 'account_temp_unavailable_disabled',
    }
  }

  if (statusCode === 503 && policy.ttl503Seconds !== null) {
    if (policy.ttl503Seconds <= 0) {
      return {
        skip: true,
        ttlOverrideSeconds: null,
        reason: 'account_503_ttl_disabled',
      }
    }
    return {
      skip: false,
      ttlOverrideSeconds: policy.ttl503Seconds,
      reason: 'account_503_ttl_override',
    }
  }

  if (errorType === 'server_error' && policy.ttl5xxSeconds !== null) {
    if (policy.ttl5xxSeconds <= 0) {
      return {
        skip: true,
        ttlOverrideSeconds: null,
        reason: 'account_5xx_ttl_disabled',
      }
    }
    return {
      skip: false,
      ttlOverrideSeconds: policy.ttl5xxSeconds,
      reason: 'account_5xx_ttl_override',
    }
  }

  return { skip: false, ttlOverrideSeconds: null, reason: '' }
}

// 根据 HTTP 状态码分类错误类型
export const classifyError = (statusCode) => {
  if (statusCode === 529) {
    return 'overload'
  }
  if (statusCode === 503) {
    return 'service_unavailable'
  }
  if (statusCode === 504) {
    return 'timeout'
  }
  // 402 Payment Required：与 401 同属账号鉴权/额度类，需可暂停且必须能写错误历史
  if (statusCode === 401 || statusCode === 402 || statusCode === 403) {
    return 'auth_error'
  }
  if (statusCode === 429) {
    return 'rate_limit'
  }
  if (statusCode >= 500) {
    return 'server_error'
  }
  return null
}

// 解析 429 响应头中的重置时间（返回秒数）
export const parseRetryAfter = (headers) => {
  if (!headers) {
    return null
  }

  // 标准 Retry-After 头（秒数或 HTTP 日期）
  const retryAfterMs = parseRetryAfterMilliseconds(headers['retry-after'])
  if (retryAfterMs > 0) {
    return Math.ceil(retryAfterMs / 1000)
  }

  // Anthropic 限流重置头（ISO 时间）
  const anthropicReset = headers['anthropic-ratelimit-unified-reset']
  if (anthropicReset) {
    const date = new Date(anthropicReset)
    if (!isNaN(date.getTime())) {
      const diff = Math.ceil((date.getTime() - Date.now()) / 1000)
      if (diff > 0) {
        return diff
      }
    }
  }

  // OpenAI/Codex 限流重置头
  const xReset = headers['x-ratelimit-reset-requests'] || headers['x-codex-ratelimit-reset']
  if (xReset) {
    const seconds = parseInt(xReset, 10)
    if (!isNaN(seconds) && seconds > 0) {
      return seconds
    }
  }

  return null
}

// 安全脱敏：仅保留前缀辨识，尾部不泄露（复用 token_mask.js，tail=0 避免泄露尾部）
const maskSecret = (str) =>
  maskSecretBase(str, { minLength: 8, head: 6, tail: 0, ellipsis: '***' }) || '***'

// 脱敏单个敏感头值
const maskSensitiveValue = (value) => {
  const str = Array.isArray(value) ? value.join(', ') : String(value ?? '')
  return str ? maskSecret(str) : str
}

// 脱敏 headers，返回新对象（不修改原对象）
const sanitizeHeaders = (headers) => {
  if (!headers || typeof headers !== 'object') {
    return null
  }
  const result = {}
  for (const [key, value] of Object.entries(headers)) {
    if (SENSITIVE_HEADER_KEYS.has(key.toLowerCase())) {
      result[key] = maskSensitiveValue(value)
    } else {
      result[key] = Array.isArray(value) ? value.join(', ') : value
    }
  }
  return result
}

// 脱敏 URL query 中的凭证（如 ?key=xxx、?access_token=xxx）
const sanitizeUrl = (url) => {
  if (typeof url !== 'string' || !url) {
    return url
  }
  return url.replace(
    /([?&](?:key|api_key|apikey|access_token|token|password)=)([^&#]+)/gi,
    (_match, prefix, secret) => prefix + maskSecret(secret),
  )
}

// 按 UTF-8 字节安全切分，回退至字符起始字节避免切裂多字节字符或代理对
const sliceUtf8Bytes = (buf, maxBytes) => {
  let end = Math.min(buf.length, Math.max(0, maxBytes))
  while (end > 0 && end < buf.length && (buf[end] & 0xc0) === 0x80) {
    end -= 1
  }
  return buf.subarray(0, end).toString('utf8')
}

// 按 UTF-8 字节截断，含提示后缀在内的总字节数严格不超过 maxBytes
export const truncateUtf8Bytes = (str, maxBytes) => {
  const totalBytes = Buffer.byteLength(str, 'utf8')
  if (totalBytes <= maxBytes) {
    return str
  }
  const buf = Buffer.from(str, 'utf8')
  const maxSuffixBytes = Buffer.byteLength(`... [truncated ${totalBytes} bytes]`, 'utf8')
  const budget = maxBytes - maxSuffixBytes
  if (budget <= 0) {
    return sliceUtf8Bytes(buf, maxBytes)
  }
  const prefix = sliceUtf8Bytes(buf, budget)
  const omittedBytes = totalBytes - Buffer.byteLength(prefix, 'utf8')
  return `${prefix}... [truncated ${omittedBytes} bytes]`
}

// 任意值转字符串并按 UTF-8 字节截断到上限
const stringifyAndTruncate = (value, maxBytes) => {
  if (value === undefined || value === null) {
    return undefined
  }
  let str
  if (typeof value === 'string') {
    str = value
  } else {
    try {
      str = JSON.stringify(value)
    } catch {
      str = String(value)
    }
  }
  return truncateUtf8Bytes(str, maxBytes)
}

// 字段名归一化：小写 + 去除 _ 和 -，使一条规则同时匹配 snake_case / kebab-case / camelCase
const normalizeBodyKey = (key) => String(key).toLowerCase().replace(/[_-]/g, '')

// 请求/响应体里需脱敏的“专指凭证”字段名（已归一化形态，命中即整值脱敏）
const SENSITIVE_BODY_KEYS = new Set([
  'authorization',
  'apikey',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'clientsecret',
  'password',
  'passwd',
  'cookie',
  'setcookie',
  'sessiontoken',
  'xapikey',
  'xgoogapikey',
  'anthropicapikey',
  'openaiapikey',
  'awssecretaccesskey',
  'awssessiontoken',
  'privatekey',
])

// 自由文本里的凭证正则（不论字段名，按值形态脱敏；覆盖 sk-/AIza/ya29/Bearer/JWT）
const SECRET_VALUE_PATTERNS = [
  /sk-ant-[a-zA-Z0-9_-]{8,}/g,
  /sk-[a-zA-Z0-9_-]{16,}/g,
  /AIza[a-zA-Z0-9_-]{10,}/g,
  /ya29\.[a-zA-Z0-9._-]{10,}/g,
  /Bearer\s+[a-zA-Z0-9._-]{12,}/gi,
  /eyJ[a-zA-Z0-9_=-]{8,}\.eyJ[a-zA-Z0-9_=-]{8,}\.[a-zA-Z0-9_=-]+/g,
]

// 对字符串里的已知凭证形态脱敏
const maskSecretsInText = (text) => {
  let result = text
  for (const pattern of SECRET_VALUE_PATTERNS) {
    result = result.replace(pattern, (matched) => maskSecret(matched))
  }
  return result
}

const AMBIGUOUS_SECRET_KEYS = new Set(['token', 'secret', 'credentials', 'key', 'auth'])

const looksLikeSecretValue = (value) => {
  if (typeof value !== 'string' || /\s/.test(value)) {
    return false
  }
  return /[A-Za-z0-9]{16,}/.test(value)
}

// 递归脱敏请求/响应体：敏感字段名整值脱敏，其余字符串值再过凭证正则；不修改原对象
const sanitizeBodyValue = (value, depth = 0) => {
  if (depth > 6) {
    return '[too deep]'
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeBodyValue(item, depth + 1))
  }
  if (value && typeof value === 'object') {
    const result = {}
    for (const [key, val] of Object.entries(value)) {
      const normKey = normalizeBodyKey(key)
      if (SENSITIVE_BODY_KEYS.has(normKey)) {
        result[key] = typeof val === 'string' ? maskSecret(val) : '***'
      } else if (AMBIGUOUS_SECRET_KEYS.has(normKey) && looksLikeSecretValue(val)) {
        result[key] = maskSecret(val)
      } else {
        result[key] = sanitizeBodyValue(val, depth + 1)
      }
    }
    return result
  }
  if (typeof value === 'string') {
    return maskSecretsInText(value)
  }
  return value
}

// 脱敏 + 序列化 + 截断请求/响应体：先按字段名与凭证形态脱敏，再截断
export const sanitizeAndStringifyBody = (value, max) => {
  if (value === undefined || value === null) {
    return undefined
  }
  let str
  if (typeof value === 'string') {
    try {
      str = JSON.stringify(sanitizeBodyValue(JSON.parse(value)))
    } catch {
      str = maskSecretsInText(value)
    }
  } else {
    try {
      str = JSON.stringify(sanitizeBodyValue(value))
    } catch {
      str = maskSecretsInText(String(value))
    }
  }
  return truncateUtf8Bytes(str, max)
}

// 构造错误上下文：脱敏 + 截断 + 打包，采集不到的字段忽略，前端按存在性渲染
export const buildErrorContext = (raw) => {
  if (!raw || typeof raw !== 'object') {
    return null
  }
  try {
    const limits = getHistoryLimits()
    const context = {}
    if (raw.model) {
      context.model = String(raw.model)
    }
    if (raw.apiKeyName) {
      context.apiKeyName = String(raw.apiKeyName)
    }
    if (raw.sessionId) {
      context.sessionId = String(raw.sessionId)
    }
    if (raw.path) {
      context.path = String(raw.path)
    }
    if (raw.reason) {
      context.reason = String(raw.reason)
    }
    if (raw.url) {
      context.url = sanitizeUrl(String(raw.url))
    }
    if (raw.method) {
      context.method = String(raw.method).toUpperCase()
    }
    const requestHeaders = sanitizeHeaders(raw.requestHeaders)
    if (requestHeaders) {
      context.requestHeaders = stringifyAndTruncate(requestHeaders, limits.headersMax)
    }
    const requestBody = sanitizeAndStringifyBody(raw.requestBody, limits.requestBodyMax)
    if (requestBody) {
      context.requestBody = requestBody
    }
    const responseHeaders = sanitizeHeaders(raw.responseHeaders)
    if (responseHeaders) {
      context.responseHeaders = stringifyAndTruncate(responseHeaders, limits.headersMax)
    }
    const errorBody = sanitizeAndStringifyBody(raw.responseBody ?? raw.errorBody, limits.responseBodyMax)
    if (errorBody) {
      context.errorBody = errorBody
    }
    if (raw.message) {
      context.message = sanitizeAndStringifyBody(raw.message, limits.responseBodyMax)
    }
    return Object.keys(context).length > 0 ? context : null
  } catch (error) {
    logger.warn(`[ErrorHistory] Failed to build error context: ${error.message}`)
    return null
  }
}
