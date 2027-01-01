import { fileURLToPath } from 'node:url'
import { createEncryptor, encrypt, decrypt } from './account_crypto_vault.js'
import fs from 'node:fs'
import path from 'node:path'
import { env } from '../../config/env.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// 通用工具函数集合
// 加密相关实现已统一收拢至 account_crypto_vault.js，此处保留向后兼容导出
export { createEncryptor, encrypt, decrypt }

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

// ===
// 数值处理
// ===

// 限制数值范围
export const clamp = (value, min, max) => Math.min(Math.max(value, min), max)

// 检查是否过期
export const isExpired = (expiresAt) => {
  if (!expiresAt) {
    return false
  }
  return new Date(expiresAt).getTime() < Date.now()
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
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version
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
