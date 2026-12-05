import { fileURLToPath } from 'node:url'
import crypto from 'node:crypto'
import { config } from '../../config/config.js'
import { LRUCache } from './lru_cache.js'
import { RATE_LIMITED_MODEL_FAMILIES } from '../modules/relay/relay_model_helper.js'
import fs from 'node:fs'
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { env } from '../../config/env.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// 通用工具函数集合
// 抽取自各服务的重复代码，统一管理

// ===
// 加密相关 - 工厂模式支持不同 salt
// ===

const ALGORITHM = 'aes-256-cbc'
const IV_LENGTH = 16

// 缓存不同 salt 的加密实例
const _encryptorCache = new Map()

// 创建加密器实例（每个 salt 独立缓存）
export const createEncryptor = (salt) => {
  if (_encryptorCache.has(salt)) {
    return _encryptorCache.get(salt)
  }

  let keyCache = null
  const decryptCache = new LRUCache(4096)

  const getKey = () => {
    if (!keyCache) {
      keyCache = crypto.scryptSync(config.security.encryptionKey, salt, 32)
    }
    return keyCache
  }

  const encrypt = (text) => {
    if (!text) {
      return ''
    }
    const key = getKey()
    const iv = crypto.randomBytes(IV_LENGTH)
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv)
    let encrypted = cipher.update(text, 'utf8', 'hex')
    encrypted += cipher.final('hex')
    return `${iv.toString('hex')}:${encrypted}`
  }

  const decrypt = (text, useCache = true) => {
    if (!text) {
      return ''
    }
    const colonIdx = text.indexOf(':')
    if (colonIdx === -1) {
      return text
    }
    if (useCache) {
      const cached = decryptCache.get(text)
      if (cached !== undefined) {
        return cached
      }
    }
    try {
      const key = getKey()
      const ivHex = text.slice(0, colonIdx)
      const encrypted = text.slice(colonIdx + 1)
      const iv = Buffer.from(ivHex, 'hex')
      const decipher = crypto.createDecipheriv(ALGORITHM, key, iv)
      let decrypted = decipher.update(encrypted, 'hex', 'utf8')
      decrypted += decipher.final('utf8')
      if (useCache) {
        decryptCache.set(text, decrypted, 5 * 60 * 1000)
      }
      return decrypted
    } catch (e) {
      return text
    }
  }

  const instance = {
    encrypt,
    decrypt,
    getKey,
    cleanupCache: () => decryptCache.cleanup(),
    clearCache: () => decryptCache.clear(),
    getStats: () => decryptCache.getStats?.() || { size: decryptCache.size },
  }

  _encryptorCache.set(salt, instance)
  return instance
}

// 默认加密器（向后兼容）
const defaultEncryptor = createEncryptor('claude-relay-salt')
export const { encrypt } = defaultEncryptor
export const { decrypt } = defaultEncryptor
export const getEncryptionKey = defaultEncryptor.getKey
export const clearDecryptCache = defaultEncryptor.clearCache
export const getDecryptCacheStats = defaultEncryptor.getStats

// ===
// 布尔值处理
// ===

// 转换为布尔值（宽松模式）
export const toBoolean = (value) =>
  value === true || value === 'true' || (typeof value === 'string' && value.toLowerCase() === 'true')

// 检查是否为真值（null/undefined 返回 false）
export const isTruthy = (value) => value !== null && value !== undefined && toBoolean(value)

// 检查是否可调度（默认 true，只有明确 false 才返回 false）
export const isSchedulable = (value) => value !== false && value !== 'false'

// 检查是否激活
export const isActive = (value) => value === true || value === 'true'

// 检查账户是否健康（激活且状态正常）
export const isAccountHealthy = (account) => {
  if (!account) {
    return false
  }
  if (!isTruthy(account.isActive)) {
    return false
  }
  const status = (account.status || 'active').toLowerCase()
  return !['error', 'unauthorized', 'blocked', 'temp_error'].includes(status)
}

// ===
// JSON 处理
// ===

// 安全解析 JSON
export const safeParseJson = (value, fallback = null) => {
  if (!value || typeof value !== 'string') {
    return fallback
  }
  try {
    return JSON.parse(value)
  } catch {
    return fallback
  }
}

// 安全解析 JSON 为对象
export const safeParseJsonObject = (value, fallback = null) => {
  const parsed = safeParseJson(value, fallback)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback
}

// 安全解析 JSON 为数组
export const safeParseJsonArray = (value, fallback = []) => {
  const parsed = safeParseJson(value, fallback)
  return Array.isArray(parsed) ? parsed : fallback
}

export const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

// ===
// 模型名称处理
// ===

// 规范化模型名称（用于统计聚合）
export const normalizeModelName = (model) => {
  if (!model || model === 'unknown') {
    return model
  }
  // Bedrock 模型: us-east-1.anthropic.claude-3-5-sonnet-v1:0
  if (model.includes('.anthropic.') || model.includes('.claude')) {
    return model
      .replace(/^[a-z0-9-]+\./, '')
      .replace('anthropic.', '')
      .replace(/-v\d+:\d+$/, '')
  }
  return model.replace(/-v\d+:\d+$|:latest$/, '')
}

// 规范化端点类型
export const normalizeEndpointType = (endpointType) => {
  if (!endpointType) {
    return 'anthropic'
  }
  const normalized = String(endpointType).toLowerCase()
  return ['openai', 'comm', 'anthropic'].includes(normalized) ? normalized : 'anthropic'
}

// 模型映射匹配（对齐 llysc MatchModelMapping）：
// 1) 精确 2) 大小写不敏感精确（非 * 结尾键）3) 前缀通配 prefix*（最长前缀优先）
// 目标值含 * 时用请求模型去掉前缀后的后缀替换一次。空目标不当命中。
export const matchModelMapping = (modelMapping, requestedModel) => {
  if (!modelMapping || typeof modelMapping !== 'object' || Array.isArray(modelMapping)) {
    return null
  }
  if (typeof requestedModel !== 'string' || !requestedModel) {
    return null
  }

  // 1. 精确匹配
  const exact = modelMapping[requestedModel]
  if (typeof exact === 'string' && exact !== '') {
    return exact
  }

  const lower = requestedModel.toLowerCase()

  // 2. 大小写不敏感精确匹配（跳过通配键）
  for (const [key, value] of Object.entries(modelMapping)) {
    if (typeof key !== 'string' || key.endsWith('*')) {
      continue
    }
    if (typeof value !== 'string' || value === '') {
      continue
    }
    if (key.toLowerCase() === lower) {
      return value
    }
  }

  // 3. 前缀通配 prefix*，最长前缀优先
  let bestPrefixLength = -1
  let bestTarget = ''
  let bestSuffix = ''
  for (const [pattern, target] of Object.entries(modelMapping)) {
    if (typeof pattern !== 'string' || !pattern.endsWith('*')) {
      continue
    }
    if (typeof target !== 'string' || target === '') {
      continue
    }
    const prefix = pattern.slice(0, -1)
    const prefixLower = prefix.toLowerCase()
    if (requestedModel.startsWith(prefix) || lower.startsWith(prefixLower)) {
      if (prefix.length > bestPrefixLength) {
        bestPrefixLength = prefix.length
        bestTarget = target
        // 后缀按原串切（与 llysc 一致：requestedModel[len(prefix):]）
        bestSuffix = requestedModel.length >= prefix.length ? requestedModel.slice(prefix.length) : ''
      }
    }
  }

  if (bestPrefixLength < 0) {
    return null
  }
  if (bestTarget.includes('*')) {
    return bestTarget.replace('*', bestSuffix)
  }
  return bestTarget
}

// 检查模型是否在映射表中（空表 = 不限制，全部放行；含通配键）
export const isModelInMapping = (modelMapping, requestedModel) => {
  if (!modelMapping || Object.keys(modelMapping).length === 0) {
    return true
  }
  if (typeof requestedModel !== 'string' || !requestedModel) {
    return false
  }
  // 命中任意键（精确/大小写/通配）即视为在表中；目标空串的通配键不当命中
  if (matchModelMapping(modelMapping, requestedModel) !== null) {
    return true
  }
  // 自映射白名单：值等于键或仅作放行标记时，键本身匹配也算支持
  if (Object.prototype.hasOwnProperty.call(modelMapping, requestedModel)) {
    return true
  }
  const lower = requestedModel.toLowerCase()
  for (const key of Object.keys(modelMapping)) {
    if (typeof key !== 'string') {
      continue
    }
    if (!key.endsWith('*') && key.toLowerCase() === lower) {
      return true
    }
    if (key.endsWith('*')) {
      const prefix = key.slice(0, -1)
      if (requestedModel.startsWith(prefix) || lower.startsWith(prefix.toLowerCase())) {
        return true
      }
    }
  }
  return false
}

// 获取映射后的模型名称（未命中返回原模型）
export const getMappedModelName = (modelMapping, requestedModel) => {
  if (!modelMapping || Object.keys(modelMapping).length === 0) {
    return requestedModel
  }
  const mapped = matchModelMapping(modelMapping, requestedModel)
  return mapped !== null ? mapped : requestedModel
}

// ===
// 账户调度相关
// ===

// 账户是否关闭了上游错误自动防护（开关 ON = 调度判定忽略上游错误类自动暂停，暴力打上游）
// 兼容布尔与字符串存储；只读 disableAutoProtection 单一字段
export const isAutoProtectionDisabled = (account) =>
  !!account && (account.disableAutoProtection === true || account.disableAutoProtection === 'true')

// 按优先级和最后使用时间排序账户（预提取排序键避免 O(N log N) 次 Date 构造）
export const sortAccountsByPriority = (accounts) => {
  if (!Array.isArray(accounts) || accounts.length <= 1) {
    return Array.isArray(accounts) ? [...accounts] : []
  }
  const keyed = accounts.map((account) => ({
    account,
    priority: parseInt(account.priority, 10) || 50,
    lastUsed: account.lastUsedAt ? Date.parse(account.lastUsedAt) : 0,
    created: account.createdAt ? Date.parse(account.createdAt) : 0,
  }))
  keyed.sort((a, b) => {
    if (a.priority !== b.priority) {
      return a.priority - b.priority
    }
    if (a.lastUsed !== b.lastUsed) {
      return a.lastUsed - b.lastUsed
    }
    return a.created - b.created
  })
  return keyed.map((item) => item.account)
}

// 生成粘性会话 Key
export const composeStickySessionKey = (prefix, sessionHash, apiKeyId = null) => {
  if (!sessionHash) {
    return null
  }
  return `sticky:${prefix}:${apiKeyId || 'default'}:${sessionHash}`
}

// 过滤可用账户（激活 + 健康 + 可调度）
export const filterAvailableAccounts = (accounts) =>
  accounts.filter((acc) => acc && isAccountHealthy(acc) && isSchedulable(acc.schedulable))

// 账户"状态类"字段：仅由系统内部（调度/限流/自动保护）写入，外部更新请求禁止写入，防止伪造自动停用证据
// [人工决策-2026-06-02 23:30:05] review#3：账户更新入口字段白名单——剥离这些状态字段，只允许写配置类字段
export const READONLY_ACCOUNT_STATE_FIELDS = new Set([
  'modelCatalog',
  'modelIdentityVersion',
  'status',
  'errorMessage',
  'rateLimitStatus',
  'rateLimitedAt',
  'rateLimitEndAt',
  'rateLimitResetAt',
  'quotaStoppedAt',
  'overloadStatus',
  'overloadedAt',
  'blockedStatus',
  'blockedAt',
  'autoStoppedAt',
  'stoppedReason',
  'rateLimitAutoStopped',
  'fiveHourAutoStopped',
  'fiveHourStoppedAt',
  'quotaAutoStopped',
  'tempErrorAutoStopped',
  'blockedAutoStopped',
  'unauthorizedAt',
  // 各模型家族限流字段（opus/sonnet/haiku/fable 的 ${f}RateLimitedAt / ${f}RateLimitEndAt）
  // 由限流流程写入，外部更新入口禁止伪造/清除，防止排除账号或抹掉真实限流
  ...RATE_LIMITED_MODEL_FAMILIES.flatMap((family) => [`${family}RateLimitedAt`, `${family}RateLimitEndAt`]),
])

// 剥离外部更新请求里的状态类字段（不修改原对象），返回新对象
export const stripReadonlyAccountFields = (updates) => {
  if (!updates || typeof updates !== 'object') {
    return updates
  }
  const cleaned = {}
  for (const [key, value] of Object.entries(updates)) {
    if (!READONLY_ACCOUNT_STATE_FIELDS.has(key)) {
      cleaned[key] = value
    }
  }
  return cleaned
}

// ===
// 字符串处理
// ===

// 截断字符串
export const truncate = (str, maxLen = 100, suffix = '...') => {
  if (!str || str.length <= maxLen) {
    return str
  }
  return str.slice(0, maxLen - suffix.length) + suffix
}

// 掩码敏感信息（保留前后几位）
export const maskSensitive = (str, keepStart = 4, keepEnd = 4, maskChar = '*') => {
  if (!str || str.length <= keepStart + keepEnd) {
    return str
  }
  const maskLen = Math.min(str.length - keepStart - keepEnd, 8)
  return str.slice(0, keepStart) + maskChar.repeat(maskLen) + str.slice(-keepEnd)
}

// ===
// 数值处理
// ===

// 安全解析整数
export const safeParseInt = (value, fallback = 0) => {
  const parsed = parseInt(value, 10)
  return isNaN(parsed) ? fallback : parsed
}

// 安全解析浮点数
export const safeParseFloat = (value, fallback = 0) => {
  const parsed = parseFloat(value)
  return isNaN(parsed) ? fallback : parsed
}

// 限制数值范围
export const clamp = (value, min, max) => Math.min(Math.max(value, min), max)

// 检查是否过期
export const isExpired = (expiresAt) => {
  if (!expiresAt) {
    return false
  }
  return new Date(expiresAt).getTime() < Date.now()
}

// 计算剩余时间（秒）
export const getTimeRemaining = (expiresAt) => {
  if (!expiresAt) {
    return Infinity
  }
  return Math.max(0, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000))
}

// ===
// 版本处理
// ===

// 获取应用版本号
export const getAppVersion = () => {
  if (env.APP_VERSION) {
    return env.APP_VERSION
  }
  if (env.VERSION) {
    return env.VERSION
  }
  try {
    const versionFile = path.join(__dirname, '..', '..', 'VERSION')
    if (fs.existsSync(versionFile)) {
      return fs.readFileSync(versionFile, 'utf8').trim()
    }
  } catch {
    // ignore
  }
  try {
    const pkgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../package.json')
    return JSON.parse(readFileSync(pkgPath, 'utf8')).version
  } catch {
    // ignore
  }
  return '1.0.0'
}

// 版本比较: a > b
export const versionGt = (a, b) => {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) {
      return true
    }
    if ((pa[i] || 0) < (pb[i] || 0)) {
      return false
    }
  }
  return false
}

// 版本比较: a >= b
export const versionGte = (a, b) => a === b || versionGt(a, b)
