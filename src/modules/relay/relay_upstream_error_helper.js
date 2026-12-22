import crypto from 'node:crypto'
import { config as appConfig } from '../../../config/config.js'
import { logger } from '../../common/logger.js'
import { HttpError, badRequest } from '../../common/http_result.js'
import { recordAuthFailureAlert } from './relay_auth_failure_alert.js'
import { normalizeTempUnavailablePolicyFromAccountData } from './relay_temp_unavailable_policy.js'
import { RedisKeys, TTL, LIMITS } from '../../infra/redis_key.js'
import { RedisLua } from '../../infra/redis_lua.js'
import { RATE_LIMITED_MODEL_FAMILIES } from './relay_model_helper.js'
import { createRequire } from 'node:module'
import { parseRetryAfterMilliseconds } from '../../common/retry_after.js'

const require = createRequire(import.meta.url)

export const TEMP_UNAVAILABLE_PREFIX = RedisKeys.upstream.tempUnavailablePrefix
export const ERROR_HISTORY_PREFIX = RedisKeys.upstream.errorHistoryPrefix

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
const getHistoryLimits = () => {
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

// TTL 收口到 RedisKeys 的 TTL 表(逐字保留 config ?? env ?? 默认 的兜底链)
const getTtlConfig = () => ({
  service_unavailable: TTL.upstream503(),
  server_error: TTL.upstreamServerError(),
  overload: TTL.upstreamOverload(),
  auth_error: TTL.upstreamAuthError(),
  timeout: TTL.upstreamTimeout(),
  rate_limit: TTL.upstreamRateLimit,
  max_custom: TTL.upstreamMaxCustom(),
})

// 延迟加载 redis，避免循环依赖
let _redis = null
const getRedis = () => {
  if (!_redis) {
    _redis = require('../../infra/redis.js').redis
  }
  return _redis
}

// 延迟加载 claudeRelayConfigService（账号错误收集开关来源），避免循环依赖
let _relayConfigService = null
const getRelayConfigService = () => {
  if (!_relayConfigService) {
    _relayConfigService = require('./relay_claude_relay_config_service.js').claudeRelayConfigService
  }
  return _relayConfigService
}

// 账号类型 -> 主数据 key builder（收口到 RedisKeys.accounts，hash 存储，hgetall 可读）
const ACCOUNT_KEY_BUILDER_BY_TYPE = {
  'claude-official': RedisKeys.accounts.claude,
  'claude-oauth': RedisKeys.accounts.claude,
  claude: RedisKeys.accounts.claude,
  'claude-console': RedisKeys.accounts.claudeConsole,
  ccr: RedisKeys.accounts.ccr,
  openai: RedisKeys.accounts.openai,
  'openai-responses': RedisKeys.accounts.openaiResponses,
  gemini: RedisKeys.accounts.gemini,
  'gemini-api': RedisKeys.accounts.geminiApi,
  'azure-openai': RedisKeys.accounts.azureOpenai,
  azure_openai: RedisKeys.accounts.azureOpenai,
  droid: RedisKeys.accounts.droid,
  grok: RedisKeys.accounts.grok,
}

// JSON 字符串存储（client.get + JSON.parse）的账号类型 key builder
const JSON_ACCOUNT_KEY_BUILDER_BY_TYPE = {
  bedrock: RedisKeys.accounts.bedrock,
}

const EMPTY_TEMP_UNAVAILABLE_POLICY = {
  disableAutoProtection: false,
  disableTempUnavailable: false,
  ttl503Seconds: null,
  ttl5xxSeconds: null,
}

const getAccountTempUnavailablePolicy = async (accountId, accountType) => {
  try {
    const redis = getRedis()
    const client = redis.getClientSafe()

    // JSON 字符串存储（bedrock）：读取后解析，只取 disableAutoProtection
    const jsonBuilder = JSON_ACCOUNT_KEY_BUILDER_BY_TYPE[accountType]
    if (jsonBuilder) {
      const raw = await client.get(jsonBuilder(accountId))
      if (!raw) {
        return EMPTY_TEMP_UNAVAILABLE_POLICY
      }
      const accountData = JSON.parse(raw)
      return {
        ...EMPTY_TEMP_UNAVAILABLE_POLICY,
        disableAutoProtection:
          accountData.disableAutoProtection === true || accountData.disableAutoProtection === 'true',
      }
    }

    const accountBuilder = ACCOUNT_KEY_BUILDER_BY_TYPE[accountType]
    if (!accountBuilder) {
      return EMPTY_TEMP_UNAVAILABLE_POLICY
    }

    const accountData = await client.hgetall(accountBuilder(accountId))
    if (!accountData || Object.keys(accountData).length === 0) {
      return EMPTY_TEMP_UNAVAILABLE_POLICY
    }

    const policy = normalizeTempUnavailablePolicyFromAccountData(accountData)
    // 关闭自动防护：上游错误下账号永不被自动标记临时不可用
    policy.disableAutoProtection =
      accountData.disableAutoProtection === true || accountData.disableAutoProtection === 'true'
    return policy
  } catch (error) {
    logger.warn(
      ` [UpstreamError] Failed to load account temp-unavailable policy for ${accountType}:${accountId}: ${error.message}`,
    )
    return EMPTY_TEMP_UNAVAILABLE_POLICY
  }
}

const resolveAccountTtlOverride = ({ policy, statusCode, errorType }) => {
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

// 安全脱敏：仅保留前缀辨识，尾部不泄露
// （不复用 tokenMask.maskToken：它在中短串上 backLength 可能为 0，slice(-0) 会回退为整串而泄露）
const maskSecret = (str) => {
  const text = String(str ?? '')
  if (text.length <= 8) {
    return '***'
  }
  return `${text.slice(0, 6)}***`
}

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
const truncateUtf8Bytes = (str, maxBytes) => {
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
// 一条即覆盖多写法：apikey 匹配 api_key/api-key/apiKey；awssecretaccesskey 匹配 aws_secret_access_key/awsSecretAccessKey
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

// 字段名“疑似凭证、但也可能是业务字段”（token/secret 等宽泛词）：
// 不无脑整值脱敏，先按值形态判断——既避免误伤业务字段，也不放过不透明凭证
const AMBIGUOUS_SECRET_KEYS = new Set(['token', 'secret', 'credentials', 'key', 'auth'])

// 值是否“像凭证”：含 16+ 连续字母数字段（不含分隔符）即判为不透明 token 形态。
// 仅此一条——opaque token 是无分隔的长串；UUID/长 ID/code/slug 被 - . _ 分隔成更短段，不会命中而得以保留。
// 含空白的描述性文本一律保留（已知凭证形态另由 SECRET_VALUE_PATTERNS 正则兜底）。
// 不再用“总长度/字符类”兜底——那会把 36 位 UUID 这类结构化业务标识误判为凭证。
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
        // 专指凭证的字段：整值脱敏
        result[key] = typeof val === 'string' ? maskSecret(val) : '***'
      } else if (AMBIGUOUS_SECRET_KEYS.has(normKey) && looksLikeSecretValue(val)) {
        // 宽泛字段且值像凭证：脱敏（值不像凭证则落入 else 保留，字符串仍过正则兜底）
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
const sanitizeAndStringifyBody = (value, max) => {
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
// 响应体复用 errorBody 字段名，兼容前端既有展示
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

const GLOBAL_HMGET_BATCH_SIZE = 500
const ACCOUNT_INFO_BATCH_SIZE = 200
const PER_ACCOUNT_BACKFILL_LIMIT = 500
const GLOBAL_CLEAR_BATCH_SIZE = 200

const canonicalizeAccountType = (accountType) => {
  const normalized = String(accountType || '')
    .trim()
    .toLowerCase()
  if (normalized === 'claude' || normalized === 'claude-oauth') {
    return 'claude-official'
  }
  if (normalized === 'azure_openai') {
    return 'azure-openai'
  }
  return normalized
}

const matchesAccountType = (entryType, filterType) => {
  if (!filterType) {
    return true
  }
  return canonicalizeAccountType(entryType) === canonicalizeAccountType(filterType)
}

const normalizeStatusFilter = (status) => {
  const raw = String(status ?? '').trim()
  if (!raw) {
    return ''
  }
  const lower = raw.toLowerCase()
  if (lower === '4xx' || lower === '5xx') {
    return lower
  }
  if (/^\d{3}$/.test(raw)) {
    const code = Number(raw)
    if (code >= 100 && code <= 599) {
      return String(code)
    }
  }
  throw badRequest('status 参数仅支持三位状态码或 4xx / 5xx')
}

const matchesStatusFilter = (statusValue, statusFilter) => {
  if (!statusFilter) {
    return true
  }
  const numeric = Number(statusValue)
  if (!Number.isFinite(numeric)) {
    return false
  }
  if (statusFilter === '4xx') {
    return numeric >= 400 && numeric < 500
  }
  if (statusFilter === '5xx') {
    return numeric >= 500 && numeric < 600
  }
  return numeric === Number(statusFilter)
}

const matchesErrorTypeFilter = (entryErrorType, filterErrorType) => {
  if (!filterErrorType) {
    return true
  }
  const normalizedEntry = String(entryErrorType || '')
    .trim()
    .toLowerCase()
  const normalizedFilter = String(filterErrorType || '')
    .trim()
    .toLowerCase()
  if (normalizedFilter === 'unauthorized' || normalizedFilter === 'auth_error') {
    return normalizedEntry === 'auth_error' || normalizedEntry === 'unauthorized'
  }
  return normalizedEntry === normalizedFilter
}

const normalizeGlobalErrorRecord = (raw, fallbackAccountType = '', fallbackAccountId = '') => {
  if (!raw || typeof raw !== 'object' || !raw.time) {
    return null
  }
  const accountType = String(raw.accountType || fallbackAccountType || '')
  const accountId = String(raw.accountId || fallbackAccountId || '')
  const status = raw.status !== undefined && raw.status !== null ? Number(raw.status) : null
  const normalizedStatus = Number.isFinite(status) ? status : (raw.status ?? null)
  return {
    id: String(raw.id || ''),
    accountId,
    accountType,
    time: String(raw.time),
    status: normalizedStatus,
    errorType: String(raw.errorType || classifyError(normalizedStatus) || 'unknown'),
    context: raw.context && typeof raw.context === 'object' ? raw.context : null,
  }
}

const parseGlobalErrorRecord = (rawJson) => {
  if (!rawJson || typeof rawJson !== 'string') {
    return null
  }
  try {
    return normalizeGlobalErrorRecord(JSON.parse(rawJson))
  } catch {
    return null
  }
}

const writeGlobalErrorHistoryEntry = async (client, recordObj, payload, ttlSeconds, onlyIfAbsent = false) => {
  if (typeof client.eval !== 'function') {
    return 0
  }
  const parsedScore = Date.parse(recordObj.time)
  const scoreMs = Number.isFinite(parsedScore) ? parsedScore : Date.now()
  const minScoreMs = Math.max(0, Date.now() - ttlSeconds * 1000)
  return client.eval(
    RedisLua.upstream.appendErrorHistoryGlobal,
    2,
    RedisKeys.upstream.errorHistoryAllIndex,
    RedisKeys.upstream.errorHistoryAllItems,
    recordObj.id,
    String(scoreMs),
    payload,
    String(LIMITS.errorHistoryAll),
    String(ttlSeconds),
    onlyIfAbsent ? '1' : '0',
    String(minScoreMs),
  )
}

const batchHmgetGlobalItems = async (client, ids) => {
  if (!ids.length) {
    return []
  }
  const results = []
  for (let i = 0; i < ids.length; i += GLOBAL_HMGET_BATCH_SIZE) {
    const chunk = ids.slice(i, i + GLOBAL_HMGET_BATCH_SIZE)
    const values = await client.hmget(RedisKeys.upstream.errorHistoryAllItems, ...chunk)
    for (const value of values) {
      results.push(value)
    }
  }
  return results
}

const scanKeysWithFallback = async (redis, client, pattern) => {
  if (typeof redis.scanKeys === 'function') {
    return redis.scanKeys(pattern)
  }
  const found = []
  const seen = new Set()
  let cursor = '0'
  do {
    const [nextCursor, keys] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 200)
    cursor = nextCursor
    for (const key of keys) {
      if (!seen.has(key)) {
        seen.add(key)
        found.push(key)
      }
    }
  } while (cursor !== '0')
  return found
}

const parsePerAccountHistoryKey = (key) => {
  const prefix = `${ERROR_HISTORY_PREFIX}:`
  if (!key || !key.startsWith(prefix)) {
    return null
  }
  const rest = key.slice(prefix.length)
  const sepIndex = rest.indexOf(':')
  if (sepIndex <= 0 || sepIndex >= rest.length - 1) {
    return null
  }
  return {
    accountType: rest.slice(0, sepIndex),
    accountId: rest.slice(sepIndex + 1),
  }
}

const buildAccountLookupKey = (accountType, accountId) => `${canonicalizeAccountType(accountType)}:${accountId}`

const batchFetchAccountInfoMap = async (client, items) => {
  const map = new Map()
  const uniquePairs = []
  const seenKeys = new Set()

  for (const item of items) {
    if (!item?.accountId || !item?.accountType) {
      continue
    }
    const lookupKey = buildAccountLookupKey(item.accountType, item.accountId)
    if (!seenKeys.has(lookupKey)) {
      seenKeys.add(lookupKey)
      uniquePairs.push({
        lookupKey,
        accountType: item.accountType,
        accountId: item.accountId,
      })
    }
  }

  if (uniquePairs.length === 0) {
    return map
  }

  const hashTargets = []
  const jsonTargets = []
  for (const pair of uniquePairs) {
    const canonicalType = canonicalizeAccountType(pair.accountType)
    const jsonBuilder =
      JSON_ACCOUNT_KEY_BUILDER_BY_TYPE[pair.accountType] || JSON_ACCOUNT_KEY_BUILDER_BY_TYPE[canonicalType]
    if (jsonBuilder) {
      jsonTargets.push({ ...pair, redisKey: jsonBuilder(pair.accountId) })
      continue
    }
    const hashBuilder = ACCOUNT_KEY_BUILDER_BY_TYPE[pair.accountType] || ACCOUNT_KEY_BUILDER_BY_TYPE[canonicalType]
    if (hashBuilder) {
      hashTargets.push({ ...pair, redisKey: hashBuilder(pair.accountId) })
    } else {
      map.set(pair.lookupKey, { accountName: '', accountExists: false })
    }
  }

  for (let i = 0; i < hashTargets.length; i += ACCOUNT_INFO_BATCH_SIZE) {
    const chunk = hashTargets.slice(i, i + ACCOUNT_INFO_BATCH_SIZE)
    const pipeline = client.pipeline()
    for (const target of chunk) {
      pipeline.exists(target.redisKey)
      pipeline.hget(target.redisKey, 'name')
    }
    const rows = await pipeline.exec()
    if (!rows) {
      continue
    }
    for (let j = 0; j < chunk.length; j++) {
      const [existsErr, existsVal] = rows[j * 2] || []
      const [nameErr, nameVal] = rows[j * 2 + 1] || []
      const exists = !existsErr && Number(existsVal) === 1
      const accountName = !nameErr && typeof nameVal === 'string' ? nameVal : ''
      map.set(chunk[j].lookupKey, {
        accountName: exists ? accountName : '',
        accountExists: exists,
      })
    }
  }

  for (let i = 0; i < jsonTargets.length; i += ACCOUNT_INFO_BATCH_SIZE) {
    const chunk = jsonTargets.slice(i, i + ACCOUNT_INFO_BATCH_SIZE)
    const pipeline = client.pipeline()
    for (const target of chunk) {
      pipeline.get(target.redisKey)
    }
    const rows = await pipeline.exec()
    if (!rows) {
      continue
    }
    for (let j = 0; j < chunk.length; j++) {
      const [err, raw] = rows[j] || []
      if (err || !raw) {
        map.set(chunk[j].lookupKey, { accountName: '', accountExists: false })
        continue
      }
      let accountName = ''
      try {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed.name === 'string') {
          accountName = parsed.name
        }
      } catch {
        // 忽略 JSON 解析异常，仅标记账户存在
      }
      map.set(chunk[j].lookupKey, { accountName, accountExists: true })
    }
  }

  return map
}

const GLOBAL_ERROR_HISTORY_KEY_PREFIX = RedisKeys.upstream.errorHistoryAllIndex.replace(/:index$/, '')
const GLOBAL_ERROR_HISTORY_MIGRATED_KEY = `${GLOBAL_ERROR_HISTORY_KEY_PREFIX}:migrated:v1`
const GLOBAL_ERROR_HISTORY_CLEARED_AT_KEY = `${GLOBAL_ERROR_HISTORY_KEY_PREFIX}:cleared_at`

let globalBackfillDone = false
let pendingGlobalBackfill = null

const parseClearedAtMs = (raw) => {
  const num = Number(raw)
  return Number.isFinite(num) && num > 0 ? num : 0
}

// 重置进程内回填状态（用于测试模拟进程重启或隔离）
export const resetGlobalErrorHistoryBackfillState = () => {
  globalBackfillDone = false
  pendingGlobalBackfill = null
}

// 从存量单账户 error_history:{accountType}:{accountId} 按需幂等回填全局错误索引
export const backfillGlobalErrorHistoryFromPerAccount = async () => {
  if (pendingGlobalBackfill) {
    return pendingGlobalBackfill
  }

  pendingGlobalBackfill = (async () => {
    const redis = getRedis()
    const client = redis.getClientSafe()
    const limits = getHistoryLimits()
    const cutoffMs = Date.now() - limits.ttlSeconds * 1000
    const clearedAtMsBefore = parseClearedAtMs(await client.get(GLOBAL_ERROR_HISTORY_CLEARED_AT_KEY))
    const keys = await scanKeysWithFallback(redis, client, RedisKeys.upstream.errorHistoryPattern)
    const parsedKeys = keys
      .map((key) => {
        const parsed = parsePerAccountHistoryKey(key)
        return parsed ? { key, ...parsed } : null
      })
      .filter(Boolean)

    if (parsedKeys.length === 0) {
      await client.set(GLOBAL_ERROR_HISTORY_MIGRATED_KEY, '1')
      globalBackfillDone = true
      return { imported: 0, scannedAccounts: 0, scannedEntries: 0 }
    }

    const candidates = []
    let scannedEntries = 0

    for (let i = 0; i < parsedKeys.length; i += 50) {
      const chunk = parsedKeys.slice(i, i + 50)
      const pipeline = client.pipeline()
      for (const item of chunk) {
        pipeline.lrange(item.key, 0, PER_ACCOUNT_BACKFILL_LIMIT - 1)
      }
      const lists = await pipeline.exec()
      if (!Array.isArray(lists) || lists.length !== chunk.length) {
        throw new Error('Failed to read per-account error history batch during global backfill')
      }

      for (let j = 0; j < chunk.length; j++) {
        const [err, entries] = lists[j] || []
        if (err) {
          throw err
        }
        if (!Array.isArray(entries)) {
          continue
        }
        const { accountType, accountId } = chunk[j]
        for (let idx = 0; idx < entries.length; idx++) {
          let parsed
          try {
            parsed = JSON.parse(entries[idx])
          } catch {
            continue
          }
          if (!parsed || !parsed.time) {
            continue
          }
          const scoreMs = Date.parse(parsed.time)
          if (
            !Number.isFinite(scoreMs) ||
            scoreMs < cutoffMs ||
            (clearedAtMsBefore > 0 && scoreMs <= clearedAtMsBefore)
          ) {
            continue
          }
          scannedEntries += 1
          const id = parsed.id ? String(parsed.id) : `legacy:${accountType}:${accountId}:${parsed.time}:${idx}`
          const recordObj = normalizeGlobalErrorRecord(
            {
              ...parsed,
              id,
              accountType,
              accountId,
            },
            accountType,
            accountId,
          )
          if (recordObj) {
            candidates.push({ scoreMs, recordObj })
          }
        }
      }
    }

    if (candidates.length === 0) {
      await client.set(GLOBAL_ERROR_HISTORY_MIGRATED_KEY, '1')
      globalBackfillDone = true
      return { imported: 0, scannedAccounts: parsedKeys.length, scannedEntries }
    }

    const clearedAtMsAfter = parseClearedAtMs(await client.get(GLOBAL_ERROR_HISTORY_CLEARED_AT_KEY))
    const effectiveClearedAtMs = Math.max(clearedAtMsBefore, clearedAtMsAfter)

    const deduped = new Map()
    for (const candidate of candidates) {
      if (effectiveClearedAtMs > 0 && candidate.scoreMs <= effectiveClearedAtMs) {
        continue
      }
      if (!deduped.has(candidate.recordObj.id)) {
        deduped.set(candidate.recordObj.id, candidate)
      }
    }
    const ordered = [...deduped.values()].sort((a, b) => a.scoreMs - b.scoreMs).slice(-LIMITS.errorHistoryAll)

    let imported = 0
    for (const item of ordered) {
      const written = await writeGlobalErrorHistoryEntry(
        client,
        item.recordObj,
        JSON.stringify(item.recordObj),
        limits.ttlSeconds,
        true,
      )
      if (Number(written) === 1) {
        imported += 1
      }
    }

    await client.set(GLOBAL_ERROR_HISTORY_MIGRATED_KEY, '1')
    globalBackfillDone = true
    logger.info(
      `[ErrorHistory] Global backfill: imported=${imported}, accounts=${parsedKeys.length}, scanned=${ordered.length}`,
    )
    return { imported, scannedAccounts: parsedKeys.length, scannedEntries }
  })().finally(() => {
    pendingGlobalBackfill = null
  })

  return pendingGlobalBackfill
}

const ensureGlobalErrorHistoryBackfilled = async (client) => {
  if (globalBackfillDone) {
    return
  }
  const migratedFlag = await client.get(GLOBAL_ERROR_HISTORY_MIGRATED_KEY)
  if (migratedFlag === '1') {
    globalBackfillDone = true
    return
  }
  await backfillGlobalErrorHistoryFromPerAccount()
}

const matchesGlobalSearchKeyword = (item, lowerSearch, accountInfoMap) => {
  const info = accountInfoMap?.get(buildAccountLookupKey(item.accountType, item.accountId))
  const fields = [
    info?.accountName,
    item.accountId,
    item.accountType,
    canonicalizeAccountType(item.accountType),
    item.context?.message,
    item.context?.model,
    item.context?.url,
    item.context?.path,
    item.context?.apiKeyName,
    item.context?.reason,
  ]
  return fields.some((value) => value && String(value).toLowerCase().includes(lowerSearch))
}

// 记录错误历史到 Redis List，并同步写入跨账户全局索引
export const recordErrorHistory = async (accountId, accountType, statusCode, errorType, context = null) => {
  // 账号错误收集开关（默认开启）：关闭时不写入错误历史
  // fail-open：读取开关异常时按"开启"处理，保持默认采集行为，不因开关读取失败而丢错误
  try {
    if ((await getRelayConfigService().isErrorHistoryCollectionEnabled()) === false) {
      return
    }
  } catch (switchErr) {
    logger.warn(`[ErrorHistory] Failed to read collection switch, defaulting to enabled: ${switchErr.message}`)
  }

  try {
    const redis = getRedis()
    const client = redis.getClientSafe()
    const redisKey = RedisKeys.upstream.errorHistory(accountType, accountId)
    const limits = getHistoryLimits()

    const recordObj = {
      id: crypto.randomUUID(),
      accountId: String(accountId || ''),
      accountType: String(accountType || ''),
      time: new Date().toISOString(),
      status: statusCode,
      // errorType 缺省时按状态码兜底分类（流式 end 处补记历史会传 null）
      errorType: errorType || classifyError(statusCode) || 'unknown',
      context: context
        ? {
            ...context,
            // message 也必须脱敏截断：调用方可能塞入未清洗的上游原文
            message:
              context.message !== undefined && context.message !== null
                ? sanitizeAndStringifyBody(context.message, limits.responseBodyMax)
                : undefined,
            errorBody:
              typeof context.errorBody === 'string'
                ? truncateUtf8Bytes(context.errorBody, limits.responseBodyMax)
                : context.errorBody
                  ? truncateUtf8Bytes(JSON.stringify(context.errorBody), limits.responseBodyMax)
                  : undefined,
          }
        : null,
    }
    const entry = JSON.stringify(recordObj)
    const cutoffIso = new Date(Date.now() - limits.ttlSeconds * 1000).toISOString()

    await client.eval(
      RedisLua.upstream.appendErrorHistoryAccount,
      1,
      redisKey,
      entry,
      String(limits.maxEntries),
      String(limits.ttlSeconds),
      cutoffIso,
    )

    // 全局写入失败仅打 warn 日志，不阻断单账户错误历史记录
    try {
      await writeGlobalErrorHistoryEntry(client, recordObj, entry, limits.ttlSeconds, false)
    } catch (globalErr) {
      logger.warn(
        `[ErrorHistory] Failed to record global error history for ${accountType}:${accountId}: ${globalErr.message}`,
      )
    }
  } catch (err) {
    logger.warn(`[ErrorHistory] Failed to record error history for ${accountId}: ${err.message}`)
  }
}

// 跨账户全局错误历史汇总查询（支持时间范围/平台/账户/状态码/错误类型/关键词筛选与统计聚合）
export const queryGlobalErrorHistory = async ({
  page = 1,
  pageSize = 20,
  accountType = '',
  accountId = '',
  status = '',
  errorType = '',
  search = '',
  startTime = '',
  endTime = '',
  sortOrder = 'desc',
} = {}) => {
  const pageNum = Number(page)
  const pageSizeNum = Number(pageSize)
  if (!Number.isInteger(pageNum) || pageNum < 1) {
    throw badRequest('page 参数必须为正整数')
  }
  if (!Number.isInteger(pageSizeNum) || pageSizeNum < 1 || pageSizeNum > 100) {
    throw badRequest('pageSize 参数必须在 1 到 100 之间')
  }
  if (sortOrder !== 'desc' && sortOrder !== 'asc') {
    throw badRequest('sortOrder 仅支持 desc 或 asc')
  }

  let minScore = '-inf'
  let maxScore = '+inf'
  if (startTime) {
    const startMs = Date.parse(startTime)
    if (!Number.isFinite(startMs)) {
      throw badRequest('startTime 格式无效')
    }
    minScore = startMs
  }
  if (endTime) {
    const endMs = Date.parse(endTime)
    if (!Number.isFinite(endMs)) {
      throw badRequest('endTime 格式无效')
    }
    maxScore = endMs
  }
  if (typeof minScore === 'number' && typeof maxScore === 'number' && minScore > maxScore) {
    throw badRequest('开始时间不能晚于结束时间')
  }

  const normalizedStatus = normalizeStatusFilter(status)
  const trimmedAccountType = typeof accountType === 'string' ? accountType.trim() : ''
  const trimmedAccountId = typeof accountId === 'string' ? accountId.trim() : ''
  const trimmedErrorType = typeof errorType === 'string' ? errorType.trim() : ''
  const trimmedSearch = typeof search === 'string' ? search.trim() : ''
  const lowerSearch = trimmedSearch.toLowerCase()

  try {
    const redis = getRedis()
    const client = redis.getClientSafe()
    const indexKey = RedisKeys.upstream.errorHistoryAllIndex

    if (!globalBackfillDone) {
      try {
        await ensureGlobalErrorHistoryBackfilled(client)
      } catch (backfillErr) {
        logger.warn(`[ErrorHistory] On-demand global backfill failed: ${backfillErr.message}`)
      }
    }

    const { ttlSeconds } = getHistoryLimits()
    const retentionFloorMs = Date.now() - ttlSeconds * 1000
    const effectiveMinScore = typeof minScore === 'number' ? Math.max(minScore, retentionFloorMs) : retentionFloorMs
    const ids =
      typeof maxScore === 'number' && maxScore < effectiveMinScore
        ? []
        : sortOrder === 'asc'
          ? await client.zrangebyscore(indexKey, effectiveMinScore, maxScore)
          : await client.zrevrangebyscore(indexKey, maxScore, effectiveMinScore)

    const rawValues = await batchHmgetGlobalItems(client, ids)
    const parsedRecords = rawValues.map((raw) => parseGlobalErrorRecord(raw)).filter(Boolean)

    // 先做廉价精确/分类筛选，减少关键词搜索时需补读的账户数
    const preFiltered = parsedRecords.filter((item) => {
      if (trimmedAccountType && !matchesAccountType(item.accountType, trimmedAccountType)) {
        return false
      }
      if (trimmedAccountId && item.accountId !== trimmedAccountId) {
        return false
      }
      if (normalizedStatus && !matchesStatusFilter(item.status, normalizedStatus)) {
        return false
      }
      if (trimmedErrorType && !matchesErrorTypeFilter(item.errorType, trimmedErrorType)) {
        return false
      }
      return true
    })

    let searchAccountInfoMap = null
    if (lowerSearch && preFiltered.length > 0) {
      searchAccountInfoMap = await batchFetchAccountInfoMap(client, preFiltered)
    }

    const filtered = []
    const affectedAccounts = new Set()
    const byStatus = {}
    const byPlatform = {}
    const byErrorType = {}

    for (const item of preFiltered) {
      if (lowerSearch && !matchesGlobalSearchKeyword(item, lowerSearch, searchAccountInfoMap)) {
        continue
      }
      filtered.push(item)

      if (item.accountId) {
        affectedAccounts.add(buildAccountLookupKey(item.accountType, item.accountId))
      }
      if (item.status !== null && item.status !== undefined && item.status !== '') {
        const statusKey = String(item.status)
        byStatus[statusKey] = (byStatus[statusKey] || 0) + 1
      }
      const platformKey = canonicalizeAccountType(item.accountType) || 'unknown'
      byPlatform[platformKey] = (byPlatform[platformKey] || 0) + 1
      const errorTypeKey = item.errorType || 'unknown'
      byErrorType[errorTypeKey] = (byErrorType[errorTypeKey] || 0) + 1
    }

    const total = filtered.length
    const totalPages = total === 0 ? 0 : Math.ceil(total / pageSizeNum)
    const start = (pageNum - 1) * pageSizeNum
    const pageItems = filtered.slice(start, start + pageSizeNum)

    // 仅对当前页去重的 (accountType, accountId) 补全账户名称与存活状态；已查过则直接复用
    const pageAccountInfoMap =
      searchAccountInfoMap || (pageItems.length > 0 ? await batchFetchAccountInfoMap(client, pageItems) : new Map())

    const enrichedItems = pageItems.map((item) => {
      const info = pageAccountInfoMap.get(buildAccountLookupKey(item.accountType, item.accountId))
      return {
        ...item,
        accountName: info?.accountExists ? info.accountName : '',
        accountExists: Boolean(info?.accountExists),
      }
    })

    return {
      items: enrichedItems,
      retention: { days: ttlSeconds / 86400, maxEntries: LIMITS.errorHistoryAll },
      pagination: {
        page: pageNum,
        pageSize: pageSizeNum,
        total,
        totalPages,
      },
      summary: {
        totalCount: total,
        affectedAccountCount: affectedAccounts.size,
        byStatus,
        byPlatform,
        byErrorType,
      },
    }
  } catch (error) {
    if (error instanceof HttpError) {
      throw error
    }
    logger.error('[ErrorHistory] Failed to query global error history:', error)
    throw new HttpError(500, 'Failed to get global error history', { expose: false })
  }
}

// 清空跨账户全局错误汇总（支持全量或按平台清理，不影响单账户独立明细）
export const clearGlobalErrorHistory = async ({ accountType = '' } = {}) => {
  const trimmedAccountType = typeof accountType === 'string' ? accountType.trim() : ''
  try {
    const redis = getRedis()
    const client = redis.getClientSafe()
    const indexKey = RedisKeys.upstream.errorHistoryAllIndex
    const itemsKey = RedisKeys.upstream.errorHistoryAllItems

    if (!trimmedAccountType) {
      if (pendingGlobalBackfill) {
        await pendingGlobalBackfill.catch(() => {})
      }
      const deletedCount = await client.zcard(indexKey)
      const clearedAtMs = Date.now()
      await client.del(indexKey, itemsKey)
      // 持久化迁移标记与清空水位，重启后不再自动回填旧存量
      await client.set(GLOBAL_ERROR_HISTORY_MIGRATED_KEY, '1')
      await client.set(GLOBAL_ERROR_HISTORY_CLEARED_AT_KEY, String(clearedAtMs))
      globalBackfillDone = true
      return { clearedAll: true, deletedCount }
    }

    // 按平台清空前先确保迁移完成，避免重启后回填把已清空平台的旧记录重新搬回
    if (!globalBackfillDone) {
      await ensureGlobalErrorHistoryBackfilled(client)
    }

    const ids = await client.zrange(indexKey, 0, -1)
    if (ids.length === 0) {
      return { clearedAll: false, accountType: canonicalizeAccountType(trimmedAccountType), deletedCount: 0 }
    }

    const rawValues = await batchHmgetGlobalItems(client, ids)
    const idsToDelete = []
    for (let i = 0; i < ids.length; i++) {
      const parsed = parseGlobalErrorRecord(rawValues[i])
      if (parsed && matchesAccountType(parsed.accountType, trimmedAccountType)) {
        idsToDelete.push(ids[i])
      }
    }

    for (let i = 0; i < idsToDelete.length; i += GLOBAL_CLEAR_BATCH_SIZE) {
      const chunk = idsToDelete.slice(i, i + GLOBAL_CLEAR_BATCH_SIZE)
      const pipeline = client.pipeline()
      pipeline.zrem(indexKey, ...chunk)
      pipeline.hdel(itemsKey, ...chunk)
      await pipeline.exec()
    }

    return {
      clearedAll: false,
      accountType: canonicalizeAccountType(trimmedAccountType),
      deletedCount: idsToDelete.length,
    }
  } catch (error) {
    logger.error('[ErrorHistory] Failed to clear global error history:', error)
    throw new HttpError(500, 'Failed to clear global error history', { expose: false })
  }
}

// 查询错误历史（分页 + 可选时间窗）
// 返回 { items, total, offset, limit }；无时间窗走 LLEN+LRANGE，有时间窗在有界列表内过滤后再切页
export const getErrorHistory = async (accountType, accountId, offsetOrOpts = 0, limitArg = 50) => {
  try {
    const opts =
      offsetOrOpts && typeof offsetOrOpts === 'object' ? offsetOrOpts : { offset: offsetOrOpts, limit: limitArg }
    const o = Math.max(0, Math.floor(Number(opts.offset) || 0))
    const l = Math.min(500, Math.max(1, Math.floor(Number(opts.limit) || 50)))
    const startMs = opts.startTime ? Date.parse(opts.startTime) : NaN
    const endMs = opts.endTime ? Date.parse(opts.endTime) : NaN
    const hasStart = Number.isFinite(startMs)
    const hasEnd = Number.isFinite(endMs)

    const redis = getRedis()
    const client = redis.getClientSafe()
    const redisKey = RedisKeys.upstream.errorHistory(accountType, accountId)

    const parseEntries = (list) =>
      list
        .map((item) => {
          try {
            return JSON.parse(item)
          } catch {
            return null
          }
        })
        .filter((item) => item?.time)

    const { ttlSeconds, maxEntries } = getHistoryLimits()
    const retention = { days: ttlSeconds / 86400, maxEntries }
    const retentionCutoffMs = Date.now() - ttlSeconds * 1000
    const effectiveStartMs = hasStart ? Math.max(startMs, retentionCutoffMs) : retentionCutoffMs

    // 无时间窗且尾部条目未超保留期：保持 O(page) 读取
    if (!hasStart && !hasEnd) {
      const tailRaw = await client.lindex(redisKey, -1)
      const tailItem = tailRaw ? parseEntries([tailRaw])[0] : null
      const tailMs = tailItem ? Date.parse(tailItem.time) : NaN
      if (!tailRaw || (Number.isFinite(tailMs) && tailMs >= retentionCutoffMs)) {
        const total = await client.llen(redisKey)
        const list = await client.lrange(redisKey, o, o + l - 1)
        return { items: parseEntries(list), total, offset: o, limit: l, retention }
      }
    }

    // 有时间窗或存在超过保留期的尾部条目：列表有 maxEntries 上界（默认 500），过滤后切页
    const raw = await client.lrange(redisKey, 0, -1)
    const filtered = parseEntries(raw).filter((item) => {
      const timeMs = Date.parse(item.time)
      if (!Number.isFinite(timeMs)) {
        return false
      }
      if (timeMs < effectiveStartMs) {
        return false
      }
      if (hasEnd && timeMs > endMs) {
        return false
      }
      return true
    })
    return {
      items: filtered.slice(o, o + l),
      retention,
      total: filtered.length,
      offset: o,
      limit: l,
    }
  } catch (error) {
    logger.error(`[ErrorHistory] Failed to get error history for ${accountId}:`, error)
    // 禁止吞成空列表：前端会显示「暂无记录」掩盖真故障
    throw new HttpError(500, 'Failed to get error history', { expose: false })
  }
}

// 清除错误历史（失败必须抛出，禁止路由仍 200 提示已清空）
export const clearErrorHistory = async (accountType, accountId) => {
  try {
    const redis = getRedis()
    const client = redis.getClientSafe()
    const redisKey = RedisKeys.upstream.errorHistory(accountType, accountId)
    await client.del(redisKey)
  } catch (error) {
    logger.error(`[ErrorHistory] Failed to clear error history for ${accountId}:`, error)
    throw new HttpError(500, 'Failed to clear error history', { expose: false })
  }
}

// 标记账户为临时不可用
export const markTempUnavailable = async (
  accountId,
  accountType,
  statusCode,
  customTtl = null,
  context = null,
  skipHistory = false,
) => {
  try {
    const errorType = classifyError(statusCode)
    if (!errorType) {
      return { success: false, reason: 'not_a_pausable_error' }
    }

    const policy = await getAccountTempUnavailablePolicy(accountId, accountType)
    if (Number(statusCode) === 401 && policy.disableAutoProtection) {
      recordAuthFailureAlert(accountId, accountType).catch((error) =>
        logger.warn('Authentication failure alert failed', { accountId, accountType, error }),
      )
    }
    const policyDecision = resolveAccountTtlOverride({
      policy,
      statusCode,
      errorType,
    })

    const key = RedisKeys.upstream.tempUnavailable(accountType, accountId)
    if (policyDecision.skip) {
      const redis = getRedis()
      const client = redis.getClientSafe()
      await client.del(key).catch(() => {})
      logger.info(
        ` [UpstreamError] Skip temp-unavailable for account ${accountId} (${accountType}), reason: ${policyDecision.reason}`,
      )
      // 跳过暂停不等于跳过留痕：错误历史仍要写，否则 disableAutoProtection 时只剩无请求上下文的薄记录
      if (!skipHistory) {
        const historyContext = context
          ? { ...context, reason: context.reason || policyDecision.reason }
          : buildErrorContext({ reason: policyDecision.reason })
        recordErrorHistory(accountId, accountType, statusCode, errorType, historyContext).catch((error) =>
          console.error(error),
        )
      }
      return { success: true, skipped: true, reason: policyDecision.reason }
    }

    const ttlConfig = getTtlConfig()
    const parsedCustomTtl = Number(customTtl)
    let ttlSeconds
    if (Number.isFinite(parsedCustomTtl) && parsedCustomTtl > 0) {
      // 上游 retry-after 可能是周级限额（数天），必须钳制，否则账号会被长时间下线
      const requestedTtl = Math.ceil(parsedCustomTtl)
      ttlSeconds = Math.min(requestedTtl, ttlConfig.max_custom)
      if (ttlSeconds < requestedTtl) {
        logger.warn(
          ` [UpstreamError] Upstream retry-after ${requestedTtl}s for account ${accountId} (${accountType}) exceeds temp-unavailable cap, clamping to ${ttlSeconds}s`,
        )
      }
    } else {
      ttlSeconds = ttlConfig[errorType]
    }
    if (Number.isFinite(policyDecision.ttlOverrideSeconds) && policyDecision.ttlOverrideSeconds > 0) {
      ttlSeconds = policyDecision.ttlOverrideSeconds
    }
    const markedAtIso = new Date().toISOString()
    const expiresAtIso = new Date(Date.now() + ttlSeconds * 1000).toISOString()

    const redis = getRedis()
    const client = redis.getClientSafe()
    await client.setex(
      key,
      ttlSeconds,
      JSON.stringify({
        statusCode,
        errorType,
        markedAt: markedAtIso,
        ttlSeconds,
        cooldownSeconds: ttlSeconds,
        expiresAt: expiresAtIso,
      }),
    )

    logger.warn(
      ` [UpstreamError] Account ${accountId} (${accountType}) marked temporarily unavailable for ${ttlSeconds}s (${statusCode} ${errorType}), recovers at ${expiresAtIso}`,
    )

    // 异步记录错误历史，不阻塞主流程
    // skipHistory：流式场景在标记时跳过记历史，待响应体收齐后在 end 处补记带响应体的一条
    if (!skipHistory) {
      recordErrorHistory(accountId, accountType, statusCode, errorType, context).catch(() => {})
    }

    return { success: true, ttlSeconds, errorType, expiresAt: expiresAtIso }
  } catch (error) {
    logger.error(`[UpstreamError] Failed to mark account ${accountId} temporarily unavailable:`, error)
    return { success: false }
  }
}

// 检查账户是否临时不可用
export const isTempUnavailable = async (accountId, accountType) => {
  try {
    const redis = getRedis()
    const client = redis.getClientSafe()
    const key = RedisKeys.upstream.tempUnavailable(accountType, accountId)
    const ttl = await client.ttl(key)

    if (ttl === -2) {
      return false
    }

    if (ttl === -1) {
      // 理论上该 key 必须带 TTL；如果无 TTL，自动清理以避免“永久不可用”
      logger.warn(
        ` [UpstreamError] Found temp_unavailable key without TTL for account ${accountId} (${accountType}), auto-clearing`,
      )
      await client.del(key)
      return false
    }

    return ttl > 0
  } catch (error) {
    logger.error(`[UpstreamError] Failed to check temp unavailable status for ${accountId}:`, error)
    return false
  }
}

// 批量检查账户是否临时不可用（单次 pipeline TTL，消除调度循环串行 RTT）
// entries: Array<{ accountId: string, accountType: string }>
// 返回 Map<`${accountType}:${accountId}`, boolean>
export const batchIsTempUnavailable = async (entries) => {
  const result = new Map()
  if (!Array.isArray(entries) || entries.length === 0) {
    return result
  }
  try {
    const redis = getRedis()
    const client = redis.getClientSafe()
    if (!client || typeof client.pipeline !== 'function') {
      for (const { accountId, accountType } of entries) {
        result.set(`${accountType}:${accountId}`, await isTempUnavailable(accountId, accountType))
      }
      return result
    }
    const pipeline = client.pipeline()
    const keys = entries.map(({ accountId, accountType }) => RedisKeys.upstream.tempUnavailable(accountType, accountId))
    for (const key of keys) {
      pipeline.ttl(key)
    }
    const ttls = await pipeline.exec()
    const staleKeys = []
    for (let i = 0; i < entries.length; i++) {
      const { accountId, accountType } = entries[i]
      const [err, ttl] = ttls[i] || []
      const mapKey = `${accountType}:${accountId}`
      if (err || ttl === -2) {
        result.set(mapKey, false)
      } else if (ttl === -1) {
        staleKeys.push(keys[i])
        result.set(mapKey, false)
      } else {
        result.set(mapKey, ttl > 0)
      }
    }
    if (staleKeys.length > 0) {
      logger.warn(` [UpstreamError] Found ${staleKeys.length} temp_unavailable key(s) without TTL, auto-clearing`)
      client.del(...staleKeys).catch(() => {})
    }
    return result
  } catch (error) {
    logger.error('[UpstreamError] Failed to batch check temp unavailable status:', error)
    return result
  }
}

// 清除临时不可用状态
export const clearTempUnavailable = async (accountId, accountType) => {
  try {
    const redis = getRedis()
    const client = redis.getClientSafe()
    const key = RedisKeys.upstream.tempUnavailable(accountType, accountId)
    await client.del(key)
  } catch (error) {
    logger.error(`[UpstreamError] Failed to clear temp unavailable for ${accountId}:`, error)
  }
}

// 批量查询所有临时不可用状态（用于前端展示）
export const getAllTempUnavailable = async () => {
  try {
    const redis = getRedis()
    const client = redis.getClientSafe()
    const pattern = RedisKeys.upstream.tempUnavailablePattern
    const keys = await redis.scanKeys(pattern)
    if (!keys.length) {
      return {}
    }

    const statuses = {}
    for (let offset = 0; offset < keys.length; offset += 200) {
      const batch = keys.slice(offset, offset + 200)
      const pipeline = client.pipeline()
      for (const key of batch) {
        pipeline.get(key)
        pipeline.ttl(key)
      }
      const results = await pipeline.exec()
      const cleanupPipeline = client.pipeline()
      for (let i = 0; i < batch.length; i++) {
        const key = batch[i]
        // key format: temp_unavailable:{accountType}:{accountId}
        const parts = key.split(':')
        const accountType = parts[1]
        const accountId = parts.slice(2).join(':')
        const [getErr, value] = results[i * 2]
        const [ttlErr, ttl] = results[i * 2 + 1]
        if (getErr || ttlErr || !value) {
          continue
        }

        if (ttl === -1) {
          // 自愈：清理无 TTL 的异常键，避免账户被永久阻塞
          cleanupPipeline.del(key)
          continue
        }

        try {
          const data = JSON.parse(value)
          const compositeKey = `${accountType}:${accountId}`
          const cooldownSecondsRaw = Number(data.cooldownSeconds)
          const ttlSecondsRaw = Number(data.ttlSeconds)
          const configuredCooldownSeconds = Number.isFinite(cooldownSecondsRaw)
            ? Math.max(0, Math.floor(cooldownSecondsRaw))
            : Number.isFinite(ttlSecondsRaw)
              ? Math.max(0, Math.floor(ttlSecondsRaw))
              : null

          statuses[compositeKey] = {
            accountId,
            accountType,
            statusCode: data.statusCode,
            errorType: data.errorType,
            markedAt: data.markedAt,
            ttl: ttl > 0 ? ttl : 0,
            remainingSeconds: ttl > 0 ? ttl : 0,
            cooldownSeconds: configuredCooldownSeconds,
            expiresAt: data.expiresAt || null,
          }
        } catch {
          // ignore parse errors
        }
      }
      await cleanupPipeline.exec().catch(() => {})
    }
    return statuses
  } catch (error) {
    logger.error('[UpstreamError] Failed to get all temp unavailable statuses:', error)
    return {}
  }
}

// 语义上仅由自动保护写入的特定 status 取值（用于恢复判定）。
// 不含通用 'error'：'error'含义过宽（token 刷新失败/余额检查/外部直写等），无法在
// 代码层可靠区分来源，作为恢复依据有误恢复风险（见 reviewer #2/#4）。'error'的处理改为
// 在各写入点用 disableAutoProtection 守卫（防止开关开启后再被自动写成 error）。
const AUTO_STOP_STATUSES = new Set([
  'rate_limited',
  'rateLimited',
  'quota_exceeded',
  'quotaExceeded',
  'overloaded',
  'unauthorized',
  'blocked',
])

// 专用自动停止标记字段（自动停用时写入，手动改 schedulable 时被清除，最可靠）
const AUTO_STOP_MARKER_FIELDS = [
  'rateLimitAutoStopped',
  'fiveHourAutoStopped',
  'quotaAutoStopped',
  'tempErrorAutoStopped',
  'blockedAutoStopped',
]

// 判断账户当前是否处于"自动停用"状态（用于区分手动停用，避免误恢复手动停用的账户）
// 仅采信"当前确实导致调度排除、且仅由自动保护写入"的信号，不采信会滞留的历史时间戳
export const hasAutoStopEvidence = (accountData = {}) => {
  if (AUTO_STOP_STATUSES.has(accountData.status)) {
    return true
  }
  if (accountData.rateLimitStatus === 'limited') {
    return true
  }
  if (accountData.overloadStatus === 'overloaded') {
    return true
  }
  if (accountData.blockedStatus === 'blocked') {
    return true
  }
  if (accountData.quotaStoppedAt) {
    return true
  }
  // 注意：模型家族周限（opus/sonnet/haiku/fable 的 ${f}RateLimitEndAt）不算"整账号自动停用"证据——
  // markAccountModelRateLimited 只写家族字段、从不停用整个账号；若据此恢复 schedulable，会误解除管理员手动暂停。
  // 家族残留的清理走 hasModelFamilyRateLimit + 补丁里的家族清空字段，与整账号恢复解耦。
  // autoStoppedAt 为自动停用标记（droid 硬停等使用），手动停用不会写入
  if (accountData.autoStoppedAt) {
    return true
  }
  return AUTO_STOP_MARKER_FIELDS.some((field) => accountData[field] === 'true' || accountData[field] === true)
}

// 判断账户是否存在模型家族限流残留（opus/sonnet/haiku/fable）。
// 仅表示"某模型被限流"，不代表整个账号被停用——因此与 hasAutoStopEvidence 分开。
export const hasModelFamilyRateLimit = (accountData = {}) =>
  RATE_LIMITED_MODEL_FAMILIES.some(
    (family) => accountData[`${family}RateLimitEndAt`] || accountData[`${family}RateLimitedAt`],
  )

// 生成 disableAutoProtection 开启时的清理补丁。两类残留分别处理、互不牵连：
// 1) 整账号自动停用（限流/配额/过载/5h/401/403/硬停标记）→ 清状态字段并恢复 schedulable/status；
// 手动停用（无自动迹象的 schedulable=false / isActive=false / 裸 status='error'）不恢复。
// 2) 模型家族周限残留（opus/sonnet/haiku/fable）→ 仅清对应家族字段，绝不改 schedulable/status，
// 避免误解除管理员手动暂停（模型级限流本不停用整账号）。
// 两者都不存在时返回 null。
export const buildAutoProtectionRecoveryPatch = (accountData = {}) => {
  const autoStopped = hasAutoStopEvidence(accountData)
  const modelFamilyLimited = hasModelFamilyRateLimit(accountData)
  if (!autoStopped && !modelFamilyLimited) {
    return null
  }

  const patch = {}

  // 模型家族限流字段一并清空（无论是否整账号停用，家族残留都应在 toggle-on 时清掉）
  if (modelFamilyLimited) {
    for (const family of RATE_LIMITED_MODEL_FAMILIES) {
      patch[`${family}RateLimitedAt`] = ''
      patch[`${family}RateLimitEndAt`] = ''
    }
  }

  // 仅在确有"整账号自动停用"证据时，才清状态字段并恢复调度
  if (autoStopped) {
    Object.assign(patch, {
      rateLimitStatus: '',
      rateLimitedAt: '',
      rateLimitEndAt: '',
      rateLimitResetAt: '',
      overloadStatus: '',
      overloadedAt: '',
      errorMessage: '',
      rateLimitAutoStopped: '',
      fiveHourAutoStopped: '',
      fiveHourStoppedAt: '',
      tempErrorAutoStopped: '',
      blockedAutoStopped: '',
      blockedStatus: '',
      blockedAt: '',
      unauthorizedAt: '',
      autoStoppedAt: '',
      stoppedReason: '',
      schedulable: 'true',
      status: 'active',
    })
  }

  return patch
}

// 清理账户的临时冷却（temp_unavailable）以及 Claude 的过载 key
export const clearAutoProtectionCooldowns = async (accountId, accountType) => {
  await clearTempUnavailable(accountId, accountType).catch(() => {})
  if (accountType === 'claude' || accountType === 'claude-official') {
    try {
      const redis = getRedis()
      const client = redis.getClientSafe()
      await client.del(RedisKeys.account.overload(accountId))
    } catch (error) {
      logger.warn(`[UpstreamError] Failed to clear overload key for ${accountId}: ${error.message}`)
    }
  }
}

// 清洗上游错误数据，去除内部路由标识（如 [codex/codex]）
export const sanitizeErrorForClient = (errorData) => {
  if (!errorData || typeof errorData !== 'object') {
    return errorData
  }
  try {
    const str = JSON.stringify(errorData)
    const cleaned = str.replace(/ \[[^\]/]+\/[^\]]+\]/g, '')
    return JSON.parse(cleaned)
  } catch {
    return errorData
  }
}
