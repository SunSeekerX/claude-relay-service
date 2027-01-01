import crypto from 'node:crypto'
import { redis } from '../../infra/redis.js'
import { RedisKeys, TTL, LIMITS } from '../../infra/redis_key.js'
import { RedisLua } from '../../infra/redis_lua.js'
import { logger } from '../../common/logger.js'
import { badRequest } from '../../common/http_result.js'

// DEC_20261205_163303 全站操作审计保留 180 天、最多 10000 条

export const AUDIT_MODULES = Object.freeze([
  'api_keys',
  'accounts',
  'account_groups',
  'quota_cards',
  'payment',
  'pricing',
  'proxy_pool',
  'settings',
  'webhook',
  'relay_routes',
  'system',
  'users',
  'tokenizers',
])

export const AUDIT_METHODS = Object.freeze(['POST', 'PUT', 'PATCH', 'DELETE'])

const AUDIT_MODULE_SET = new Set(AUDIT_MODULES)
const AUDIT_METHOD_SET = new Set(AUDIT_METHODS)
const HMGET_BATCH_SIZE = 500
const DETAIL_MAX_BYTES = 12288
const MAX_SANITIZE_DEPTH = 6
const MAX_ARRAY_ITEMS = 50
const MAX_CHANGE_ITEMS = 50
const MAX_STRING_LEN = 500
const MASKED_VALUE = '***'
const RETENTION_MS = TTL.adminAudit * 1000

const NON_SENSITIVE_KEYS = new Set([
  'apikeyid',
  'apikeyname',
  'apikeycount',
  'keyid',
  'keyname',
  'keysuffix',
  'providerkey',
  'tokenlimit',
  'totaltokens',
  'inputtokens',
  'outputtokens',
  'cachetokens',
  'maxtokens',
  'totalusedtokens',
  'tokenizers',
  'tokenizer',
  'publickey',
  'alipaypublickey',
  'passwordrequired',
  'haspassword',
  'tokenexpiresat',
])

const EXACT_SENSITIVE_KEYS = new Set([
  'key',
  'secret',
  'token',
  'password',
  'pass',
  'passwd',
  'pwd',
  'passphrase',
  'cookie',
  'cookies',
  'credential',
  'credentials',
  'authorization',
  'auth',
  'sso',
  'bottoken',
  'devicekey',
  'webhooksecret',
  'signingsecret',
  'secretkey',
  'accesskey',
  'privatekey',
  'apikey',
  'sessionkey',
])

const SENSITIVE_KEY_PATTERN =
  /(password|passphrase|passwd|secret|private[-_]?key|access[-_]?key|secret[-_]?key|signing[-_]?(?:key|secret)|webhook[-_]?secret|device[-_]?key|bot[-_]?token|access[-_]?token|refresh[-_]?token|session[-_]?key|session[-_]?token|id[-_]?token|csrf[-_]?token|auth[-_]?token|bearer[-_]?token|cookie|credential|api[-_]?key|apiv3[-_]?key|oauth|client[-_]?secret|config[-_]?snapshot|setup[-_]?token|sso[-_]?token|(?:^|[-_])pass$|(?:smtp|proxy|mail|redis|db|auth)[-_]?pass$)/i

const SECRET_STRING_PATTERN =
  /^(Bearer\s+\S+|Basic\s+\S+|sk-[a-zA-Z0-9_-]{12,}|cr_[a-zA-Z0-9_-]{12,}|bot\d+:[A-Za-z0-9_-]{10,})$/i

const SENSITIVE_QUERY_PARAM_PATTERN =
  /^(?:key|token|secret|sign|signature|access[-_]?token|auth|auth[-_]?token|password|pass|pwd|api[-_]?key|device[-_]?key|bot[-_]?token|webhook[-_]?secret|signing[-_]?secret|secret[-_]?key|private[-_]?key|credential|session|session[-_]?key|cookie|ticket|ak|sk)$/i

const BARK_PUBLIC_SEGMENTS = new Set(['push', 'ping', 'info', 'register', 'health', 'healthz'])
const WEBHOOK_ACTION_SEGMENTS = new Set(['send', 'config', 'platforms', 'test', 'health', 'status'])
const EMBEDDED_URL_PATTERN = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>]+/g

const USER_SELF_SERVICE_PATHS = new Set(['/users/login', '/users/register', '/users/logout', '/users/redeem-card'])
const USER_SELF_SERVICE_PREFIXES = ['/users/api-keys']

const MODULE_LABELS = {
  api_keys: 'API Key',
  accounts: '上游账户',
  account_groups: '账户分组',
  quota_cards: '额度卡',
  payment: '支付管理',
  pricing: '模型定价',
  proxy_pool: '代理池',
  settings: '系统设置',
  webhook: 'Webhook 通知',
  relay_routes: '转发路由',
  system: '系统运维',
  users: '用户管理',
  tokenizers: '词表管理',
}

const EXCLUDED_POST_PATHS = new Set([
  '/auth/login',
  '/auth/logout',
  '/auth/refresh',
  '/api-keys/batch-stats',
  '/api-keys/batch-last-usage',
  '/openai-responses-accounts/fetch-models',
  '/tokenizers/count',
  '/accounts/import/inspect',
  '/system/backup/export',
])

const EXCLUDED_POST_PATTERN =
  /(\/batch-stats|\/batch-last-usage|\/test|\/test-notification|\/health-check|\/quality-check|\/balance\/script\/test)$/i

const ACTION_KEYWORDS = [
  { segment: 'quick-adjust', action: 'quick_adjust', label: '快捷调整' },
  { segment: 'api-key-self-renewal-settings', action: 'self_renewal_settings', label: '自助续期设置' },
  { segment: 'manual-complete', action: 'manual_complete', label: '手工入账' },
  { segment: 'clear-all', action: 'clear_all', label: '清空' },
  { segment: 'permanent', action: 'permanent_delete', label: '永久删除' },
  { segment: 'regenerate', action: 'regenerate', label: '重置密钥' },
  { segment: 'restore', action: 'restore', label: '恢复' },
  { segment: 'toggle', action: 'toggle', label: '切换状态' },
  { segment: 'revoke', action: 'revoke', label: '撤销' },
  { segment: 'refund', action: 'refund', label: '退款处理' },
  { segment: 'resolve', action: 'resolve', label: '人工裁决' },
  { segment: 'verify', action: 'verify', label: '查单补单' },
  { segment: 'refresh', action: 'refresh', label: '刷新' },
  { segment: 'refresh-token', action: 'refresh_token', label: '刷新令牌' },
  { segment: 'sync', action: 'sync', label: '同步' },
  { segment: 'pull', action: 'pull', label: '拉取' },
  { segment: 'import', action: 'import', label: '导入' },
  { segment: 'apply', action: 'apply', label: '应用更新' },
  { segment: 'rollback', action: 'rollback', label: '版本回滚' },
  { segment: 'unlock', action: 'unlock', label: '解除锁定' },
  { segment: 'reset', action: 'reset', label: '重置' },
  { segment: 'cancel', action: 'cancel', label: '取消' },
  { segment: 'clear', action: 'clear', label: '清理' },
  { segment: 'purge', action: 'purge', label: '清理缓存' },
  { segment: 'batch', action: 'batch', label: '批量操作' },
  { segment: 'expiration', action: 'update_expiration', label: '更新有效期' },
  { segment: 'disable-keys', action: 'disable_keys', label: '禁用全部 Key' },
  { segment: 'status', action: 'update_status', label: '变更状态' },
  { segment: 'role', action: 'update_role', label: '变更角色' },
]

const NON_ID_SEGMENTS = new Set([
  'admin',
  'api-keys',
  'api-key-history',
  'accounts',
  'account-groups',
  'account-model-catalog',
  'quota-cards',
  'redemptions',
  'redeem-locks',
  'payment',
  'plans',
  'providers',
  'orders',
  'config',
  'models',
  'pricing',
  'source',
  'internal',
  'from-seed',
  'imported',
  'service-rates',
  'grok-media-pricing',
  'proxy-pool',
  'proxies',
  'groups',
  'settings',
  'webhook',
  'platforms',
  'relay-routes',
  'tokenizers',
  'tasks',
  'users',
  'system',
  'system-update',
  'deleted',
  'tags',
  'change-history',
  'error-history',
  'balance',
  'script',
  'members',
  'limits',
  'oem-settings',
  'login-settings',
  'api-key-quick-adjust-settings',
  'claude-relay-config',
  'relay-request-resources',
  'test-model-config',
  'test-prompt-config',
  'claude-code-headers',
  'claude-code-version',
  'request-details',
  'body-preview-purge',
  'backup',
  'export',
  'claude-accounts',
  'claude-console-accounts',
  'ccr-accounts',
  'bedrock-accounts',
  'gemini-accounts',
  'gemini-api-accounts',
  'openai-accounts',
  'openai-responses-accounts',
  'azure-openai-accounts',
  'droid-accounts',
  'grok-accounts',
  'sso-to-oauth',
  'create-from-oauth',
  'exchange-code',
  'generate-auth-url',
  'generate-setup-token-url',
  'exchange-setup-token-code',
  'oauth-with-cookie',
  'setup-token-with-cookie',
  'login',
  'register',
  'logout',
  'profile',
  'usage-stats',
  'stats',
  'redeem-card',
  'redemption-history',
  'quota-info',
  ...ACTION_KEYWORDS.map((item) => item.segment),
])

const isSensitiveKey = (keyName) => {
  const lower = String(keyName || '')
    .trim()
    .toLowerCase()
  const normalized = lower.replace(/[-_]/g, '')
  if (!normalized || NON_SENSITIVE_KEYS.has(normalized)) {
    return false
  }
  if (EXACT_SENSITIVE_KEYS.has(normalized)) {
    return true
  }
  return SENSITIVE_KEY_PATTERN.test(lower)
}

const maskAuditUrlPathname = (hostname, pathname) => {
  if (!pathname || pathname === '/') {
    return pathname
  }
  const lowerHost = String(hostname || '').toLowerCase()
  let masked = pathname

  // Telegram Bot API: /bot<token>/...
  masked = masked.replace(/\/bot\d+:[A-Za-z0-9_-]+/gi, `/bot${MASKED_VALUE}`)
  if (lowerHost.includes('telegram')) {
    masked = masked.replace(/\/bot[^/]+/gi, `/bot${MASKED_VALUE}`)
  }

  // 飞书 Webhook: /open-apis/bot/v2/hook/<token>
  masked = masked.replace(/(\/open-apis\/bot\/v\d+\/hook\/)([^/]+)/gi, `$1${MASKED_VALUE}`)

  // Slack Incoming Webhook
  if (lowerHost.includes('slack.com')) {
    masked = masked.replace(/(\/services\/).+/i, `$1${MASKED_VALUE}`)
  }

  // Discord Webhook
  masked = masked.replace(/(\/api\/webhooks\/[^/]+\/)([^/]+)/gi, `$1${MASKED_VALUE}`)

  // Bark URL: api.day.app/<deviceKey>[/...]、bark.* 或 /<deviceKey>/push、/push/<deviceKey>
  const isBarkHost = /(^|\.)day\.app$/i.test(lowerHost) || /(^|[.-])bark([.-]|$)/i.test(lowerHost)
  if (isBarkHost) {
    const segments = masked.split('/')
    if (segments.length > 1 && segments[1]) {
      const firstSeg = segments[1].toLowerCase()
      if (!BARK_PUBLIC_SEGMENTS.has(firstSeg)) {
        segments[1] = MASKED_VALUE
      } else if (firstSeg === 'push' && segments.length > 2 && segments[2]) {
        segments[2] = MASKED_VALUE
      }
      masked = segments.join('/')
    }
  } else {
    masked = masked.replace(/^\/([^/]{12,})\/push(\/.*)?$/i, `/${MASKED_VALUE}/push$2`)
    masked = masked.replace(/^\/push\/([^/]{12,})(\/.*)?$/i, `/push/${MASKED_VALUE}$2`)
  }

  // 通用 /webhook(s)/<secret> 或 /hook(s)/<secret>
  masked = masked.replace(/(\/(?:web)?hooks?\/)([^/]+)/gi, (full, prefix, token) => {
    if (token === MASKED_VALUE || WEBHOOK_ACTION_SEGMENTS.has(token.toLowerCase())) {
      return full
    }
    return `${prefix}${MASKED_VALUE}`
  })

  return masked
}

const maskAuditQueryString = (search) => {
  if (!search || search === '?') {
    return ''
  }
  const raw = search.startsWith('?') ? search.slice(1) : search
  const maskedParts = raw.split('&').map((pair) => {
    if (!pair) {
      return pair
    }
    const eqIdx = pair.indexOf('=')
    if (eqIdx === -1) {
      return pair
    }
    const rawKey = pair.slice(0, eqIdx)
    const rawVal = pair.slice(eqIdx + 1)
    let decodedKey = rawKey
    try {
      decodedKey = decodeURIComponent(rawKey)
    } catch {
      // 保留原始 key
    }
    if (SENSITIVE_QUERY_PARAM_PATTERN.test(decodedKey.trim())) {
      return `${rawKey}=${rawVal ? MASKED_VALUE : ''}`
    }
    return pair
  })
  return `?${maskedParts.join('&')}`
}

const maskAuditHashString = (hash) => {
  if (!hash || hash === '#' || !hash.includes('=')) {
    return hash
  }
  return `#${maskAuditQueryString(hash.slice(1)).slice(1)}`
}

const maskSingleAuditUrl = (rawUrl) => {
  try {
    const parsed = new URL(rawUrl)
    let authPart = ''
    if (parsed.password) {
      authPart = `${parsed.username}:${MASKED_VALUE}@`
    } else if (parsed.username) {
      authPart = `${MASKED_VALUE}@`
    }
    const rawHasSlashAfterHost = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]+\//.test(rawUrl)
    const maskedPath = maskAuditUrlPathname(parsed.hostname, parsed.pathname)
    const finalPath = maskedPath === '/' && !rawHasSlashAfterHost ? '' : maskedPath
    const maskedSearch = maskAuditQueryString(parsed.search)
    const maskedHash = maskAuditHashString(parsed.hash)
    return `${parsed.protocol}//${authPart}${parsed.host}${finalPath}${maskedSearch}${maskedHash}`
  } catch {
    return rawUrl
      .replace(/:\/\/([^:/@\s]+):([^@\s]+)@/, `://$1:${MASKED_VALUE}@`)
      .replace(/:\/\/([^:/@\s]+)@/, `://${MASKED_VALUE}@`)
      .replace(
        /([?&#](?:key|token|secret|sign|signature|access_token|auth|password|pass|api_key|device_key|bot_token)=)([^&#\s]+)/gi,
        `$1${MASKED_VALUE}`,
      )
      .replace(/\/bot\d+:[A-Za-z0-9_-]+/gi, `/bot${MASKED_VALUE}`)
  }
}

export const maskAuditUrlCredentials = (rawText) => {
  if (typeof rawText !== 'string' || !rawText.includes('://')) {
    return rawText
  }
  const trimmed = rawText.trim()
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/\S+$/.test(trimmed) && trimmed === rawText) {
    return maskSingleAuditUrl(rawText)
  }
  return rawText.replace(EMBEDDED_URL_PATTERN, (matched) => maskSingleAuditUrl(matched))
}

const sanitizeAuditPath = (rawPath) => {
  const str = String(rawPath || '')
  if (!str) {
    return ''
  }
  if (str.includes('://')) {
    return maskAuditUrlCredentials(str)
  }
  const hashIdx = str.indexOf('#')
  const beforeHash = hashIdx === -1 ? str : str.slice(0, hashIdx)
  const rawHash = hashIdx === -1 ? '' : str.slice(hashIdx)
  const qIdx = beforeHash.indexOf('?')
  const pathname = qIdx === -1 ? beforeHash : beforeHash.slice(0, qIdx)
  const rawSearch = qIdx === -1 ? '' : beforeHash.slice(qIdx)
  const maskedPath = maskAuditUrlPathname('', pathname)
  const maskedSearch = rawSearch ? maskAuditQueryString(rawSearch) : ''
  const maskedHash = rawHash ? maskAuditHashString(rawHash) : ''
  return `${maskedPath}${maskedSearch}${maskedHash}`
}

export const sanitizeAuditValue = (value, depth = 0) => {
  if (value === null || value === undefined) {
    return value
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (SECRET_STRING_PATTERN.test(trimmed)) {
      return MASKED_VALUE
    }
    const masked = value.includes('://') ? maskAuditUrlCredentials(value) : value
    if (masked.length > MAX_STRING_LEN) {
      return `${masked.slice(0, MAX_STRING_LEN)}...(${masked.length} chars)`
    }
    return masked
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value
  }
  if (depth >= MAX_SANITIZE_DEPTH) {
    return '[MaxDepth]'
  }
  if (Array.isArray(value)) {
    const sliced = value.slice(0, MAX_ARRAY_ITEMS).map((item) => sanitizeAuditValue(item, depth + 1))
    if (value.length > MAX_ARRAY_ITEMS) {
      sliced.push(`...(+${value.length - MAX_ARRAY_ITEMS} items)`)
    }
    return sliced
  }
  if (typeof value === 'object') {
    const output = {}
    for (const [k, v] of Object.entries(value)) {
      if (isSensitiveKey(k)) {
        output[k] = MASKED_VALUE
      } else if (k === 'proxy' && typeof v === 'string' && v.trim().startsWith('{')) {
        try {
          output[k] = JSON.stringify(sanitizeAuditValue(JSON.parse(v), depth + 1))
        } catch {
          output[k] = maskAuditUrlCredentials(v)
        }
      } else {
        output[k] = sanitizeAuditValue(v, depth + 1)
      }
    }
    return output
  }
  return String(value)
}

const truncateDetail = (detail) => {
  if (detail === null || detail === undefined) {
    return null
  }
  const sanitized = sanitizeAuditValue(detail, 0)
  try {
    const encoded = JSON.stringify(sanitized)
    if (!encoded) {
      return null
    }
    if (Buffer.byteLength(encoded, 'utf8') <= DETAIL_MAX_BYTES) {
      return sanitized
    }

    // 超限时优先保留结构化的 changes 与精简 before，便于审计详情展示
    if (sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)) {
      const compact = {}
      if (Array.isArray(sanitized.changes) && sanitized.changes.length > 0) {
        compact.changes = sanitized.changes.slice(0, MAX_CHANGE_ITEMS)
      }
      if (sanitized.before !== undefined) {
        compact.before = sanitized.before
      }
      if (Object.keys(compact).length > 0) {
        compact._truncated = true
        compact.originalBytes = Buffer.byteLength(encoded, 'utf8')
        const compactEncoded = JSON.stringify(compact)
        if (Buffer.byteLength(compactEncoded, 'utf8') <= DETAIL_MAX_BYTES) {
          return compact
        }
      }
    }

    const fallback = {
      _truncated: true,
      originalBytes: Buffer.byteLength(encoded, 'utf8'),
      preview: encoded.slice(0, 3200),
    }
    if (sanitized && typeof sanitized === 'object' && Array.isArray(sanitized.changes)) {
      const limitedChanges = sanitized.changes.slice(0, 20)
      if (Buffer.byteLength(JSON.stringify(limitedChanges), 'utf8') <= 4096) {
        fallback.changes = limitedChanges
      }
    }
    return fallback
  } catch {
    return null
  }
}

const stripQuery = (url) => {
  if (!url || typeof url !== 'string') {
    return ''
  }
  const idx = url.indexOf('?')
  return idx === -1 ? url : url.slice(0, idx)
}

const normalizeAdminPath = (rawPath) => {
  let clean = stripQuery(rawPath).replace(/\/{2,}/g, '/')
  if (clean.startsWith('/admin/')) {
    clean = clean.slice('/admin'.length)
  } else if (clean === '/admin') {
    clean = '/'
  }
  if (clean.length > 1 && clean.endsWith('/')) {
    clean = clean.slice(0, -1)
  }
  return clean || '/'
}

const applyPathPrefix = (normalizedPath, pathPrefix) => {
  if (!pathPrefix) {
    return normalizedPath
  }
  const cleanPrefix = pathPrefix.startsWith('/') ? pathPrefix.replace(/\/+$/, '') : `/${pathPrefix.replace(/\/+$/, '')}`
  if (!cleanPrefix || cleanPrefix === '/') {
    return normalizedPath
  }
  if (normalizedPath === cleanPrefix || normalizedPath.startsWith(`${cleanPrefix}/`)) {
    return normalizedPath
  }
  return normalizedPath === '/' ? cleanPrefix : `${cleanPrefix}${normalizedPath}`
}

const normalizeClientIp = (req) => {
  const raw = req?.ip || req?.socket?.remoteAddress || ''
  return String(raw).replace(/^::ffff:/, '')
}

const isExcludedAuditRequest = (method, normalizedPath, { onlyAdmin = false } = {}) => {
  if (!AUDIT_METHOD_SET.has(method)) {
    return true
  }
  const lower = normalizedPath.toLowerCase()
  if (lower.startsWith('/auth/')) {
    return true
  }
  if (onlyAdmin || lower.startsWith('/users')) {
    if (USER_SELF_SERVICE_PATHS.has(lower)) {
      return true
    }
    if (USER_SELF_SERVICE_PREFIXES.some((prefix) => lower === prefix || lower.startsWith(`${prefix}/`))) {
      return true
    }
  }
  if (method === 'POST') {
    if (EXCLUDED_POST_PATHS.has(lower)) {
      return true
    }
    if (EXCLUDED_POST_PATTERN.test(lower)) {
      return true
    }
  }
  return false
}

const resolveAuditModule = (normalizedPath) => {
  const lower = normalizedPath.toLowerCase()
  if (lower.startsWith('/api-keys') || lower.startsWith('/api-key-history')) {
    return 'api_keys'
  }
  if (lower.startsWith('/account-groups')) {
    return 'account_groups'
  }
  if (
    lower.startsWith('/accounts') ||
    lower.startsWith('/account-model-catalog') ||
    /^\/(claude|claude-console|ccr|bedrock|gemini|gemini-api|openai|openai-responses|azure-openai|droid|grok)-accounts(\/|$)/.test(
      lower,
    )
  ) {
    return 'accounts'
  }
  if (lower.startsWith('/quota-cards') || lower.startsWith('/redemptions')) {
    return 'quota_cards'
  }
  if (lower.startsWith('/payment')) {
    return 'payment'
  }
  if (lower.startsWith('/models') || lower.startsWith('/service-rates') || lower.startsWith('/grok-media-pricing')) {
    return 'pricing'
  }
  if (lower.startsWith('/proxy-pool')) {
    return 'proxy_pool'
  }
  if (lower.startsWith('/webhook')) {
    return 'webhook'
  }
  if (lower.startsWith('/relay-routes')) {
    return 'relay_routes'
  }
  if (lower.startsWith('/tokenizers')) {
    return 'tokenizers'
  }
  if (lower.startsWith('/users')) {
    return 'users'
  }
  if (
    /^\/(oem-settings|login-settings|api-key-quick-adjust-settings|claude-relay-config|relay-request-resources|test-model-config|test-prompt-config)(\/|$)/.test(
      lower,
    )
  ) {
    return 'settings'
  }
  return 'system'
}

const extractTargetId = (params, normalizedPath, body) => {
  if (params && typeof params === 'object') {
    const paramValues = Object.values(params).filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
    if (paramValues.length > 0) {
      return String(paramValues[0]).trim()
    }
  }

  const segments = normalizedPath.split('/').filter(Boolean)
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i]
    if (!NON_ID_SEGMENTS.has(seg.toLowerCase())) {
      try {
        return decodeURIComponent(seg)
      } catch {
        return seg
      }
    }
  }

  if (body && typeof body === 'object' && !Array.isArray(body)) {
    if (body.id) {
      return String(body.id)
    }
    if (Array.isArray(body.ids) && body.ids.length > 0) {
      return body.ids.length === 1 ? String(body.ids[0]) : `${body.ids.length}项`
    }
    if (Array.isArray(body.keyIds) && body.keyIds.length > 0) {
      return body.keyIds.length === 1 ? String(body.keyIds[0]) : `${body.keyIds.length}项`
    }
    if (body.code) {
      return String(body.code)
    }
    if (body.version) {
      return String(body.version)
    }
    if (body.ip) {
      return String(body.ip)
    }
  }
  return ''
}

const extractTargetName = (obj) => {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return ''
  }
  const candidates = [
    obj.name,
    obj.newName,
    obj.displayName,
    obj.username,
    obj.title,
    obj.siteName,
    obj.email,
    obj.version,
    obj.code,
    obj.outTradeNo,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim().slice(0, 120)
    }
  }
  return ''
}

const ACCOUNT_ROUTE_KEY_MAP = {
  claude: { keyFn: RedisKeys.accounts.claude, type: 'hash' },
  'claude-console': { keyFn: RedisKeys.accounts.claudeConsole, type: 'hash' },
  ccr: { keyFn: RedisKeys.accounts.ccr, type: 'hash' },
  bedrock: { keyFn: RedisKeys.accounts.bedrock, type: 'json' },
  gemini: { keyFn: RedisKeys.accounts.gemini, type: 'hash' },
  'gemini-api': { keyFn: RedisKeys.accounts.geminiApi, type: 'hash' },
  openai: { keyFn: RedisKeys.accounts.openai, type: 'hash' },
  'openai-responses': { keyFn: RedisKeys.accounts.openaiResponses, type: 'hash' },
  'azure-openai': { keyFn: RedisKeys.accounts.azureOpenai, type: 'hash' },
  droid: { keyFn: RedisKeys.accounts.droid, type: 'hash' },
  grok: { keyFn: RedisKeys.accounts.grok, type: 'hash' },
}

const GLOBAL_CONFIG_SNAPSHOT_SPECS = [
  { re: /^\/oem-settings$/i, key: RedisKeys.oemSettings, type: 'json' },
  { re: /^\/webhook(?:\/config)?$/i, key: RedisKeys.webhook.configDefault, type: 'webhookGlobal' },
  { re: /^\/service-rates$/i, key: RedisKeys.system.serviceRates, type: 'json' },
  { re: /^\/grok-media-pricing(?:\/reset)?$/i, key: RedisKeys.system.grokMediaPricing, type: 'json' },
  { re: /^\/(?:pricing|models\/pricing\/source)$/i, key: RedisKeys.pricingSource, type: 'json' },
  { re: /^\/claude-relay-config$/i, key: RedisKeys.relayConfig, type: 'json' },
  {
    re: /^\/(?:relay-request-resources|request-resources)$/i,
    key: RedisKeys.relayRequestResources.config,
    type: 'hash',
  },
  { re: /^\/test-model-config$/i, key: RedisKeys.testModelConfig, type: 'json' },
  { re: /^\/test-prompt-config$/i, key: RedisKeys.testPromptConfig, type: 'json' },
  { re: /^\/login-settings$/i, key: RedisKeys.adminLogin.settings, type: 'json' },
  { re: /^\/api-key-quick-adjust-settings$/i, key: RedisKeys.apiKey.quickAdjustSettings, type: 'json' },
  { re: /^\/api-key-self-renewal-settings$/i, key: RedisKeys.apiKey.selfRenewalSettings, type: 'json' },
  { re: /^\/payment\/config$/i, key: RedisKeys.payment.config, type: 'json' },
  { re: /^\/quota-cards\/limits$/i, key: RedisKeys.system.quotaCardLimits, type: 'json' },
  { re: /^\/proxy-pool\/settings$/i, key: RedisKeys.proxy.settings, type: 'json' },
  { re: /^\/tokenizers\/settings$/i, key: RedisKeys.tokenizer.settings, type: 'json' },
]

const safeDecodeSegment = (segment) => {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

const parseJsonObjectSafe = (raw) => {
  if (!raw || typeof raw !== 'string') {
    return null
  }
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

const readHashSnapshot = async (client, redisKey) => {
  const hash = await client.hgetall(redisKey)
  if (!hash || typeof hash !== 'object' || Object.keys(hash).length === 0) {
    return null
  }
  return hash
}

const readJsonSnapshot = async (client, redisKey) => {
  const raw = await client.get(redisKey)
  return parseJsonObjectSafe(raw)
}

const readHashJsonSnapshot = async (client, redisKey, field) => {
  const raw = await client.hget(redisKey, field)
  return parseJsonObjectSafe(raw)
}

const isCandidateEntityId = (segment) => Boolean(segment && !NON_ID_SEGMENTS.has(segment.toLowerCase()))

export const captureBeforeSnapshot = async (method, normalizedPath) => {
  if (!AUDIT_METHOD_SET.has(String(method || '').toUpperCase())) {
    return null
  }
  try {
    const client = redis.getClientSafe()
    if (!client) {
      return null
    }

    // 1. 全局配置类（PUT / PATCH / POST）
    for (const spec of GLOBAL_CONFIG_SNAPSHOT_SPECS) {
      if (!spec.re.test(normalizedPath)) {
        continue
      }
      if (spec.type === 'hash') {
        return await readHashSnapshot(client, spec.key)
      }
      if (spec.type === 'webhookGlobal') {
        const parsed = await readJsonSnapshot(client, spec.key)
        if (!parsed) {
          return null
        }
        const { platforms: _platforms, ...globalFields } = parsed
        return globalFields
      }
      return await readJsonSnapshot(client, spec.key)
    }

    // 2. Webhook 单平台 PUT/PATCH/DELETE/toggle
    const webhookPlatformMatch = /^\/webhook\/platforms\/([^/]+)(?:\/toggle)?$/i.exec(normalizedPath)
    if (webhookPlatformMatch && isCandidateEntityId(webhookPlatformMatch[1])) {
      const platformId = safeDecodeSegment(webhookPlatformMatch[1])
      const parsed = await readJsonSnapshot(client, RedisKeys.webhook.configDefault)
      if (parsed && Array.isArray(parsed.platforms)) {
        return parsed.platforms.find((item) => item && item.id === platformId) || null
      }
      return null
    }

    // 3. 内部模型定价 /models/internal/:name 与模型限时优惠 /models/promos/:name
    const internalModelMatch = /^\/models\/internal\/([^/]+)$/i.exec(normalizedPath)
    if (internalModelMatch && isCandidateEntityId(internalModelMatch[1])) {
      return await readHashJsonSnapshot(client, RedisKeys.importedModels, safeDecodeSegment(internalModelMatch[1]))
    }
    const modelPromoMatch = /^\/models\/promos\/([^/]+)$/i.exec(normalizedPath)
    if (modelPromoMatch && isCandidateEntityId(modelPromoMatch[1])) {
      return await readHashJsonSnapshot(client, RedisKeys.modelPromos, safeDecodeSegment(modelPromoMatch[1]))
    }

    // 4. API Keys 单实体（排除新建 POST /api-keys 及非 ID 子路由）
    const apiKeyMatch = /^\/api-keys\/([^/]+)(?:\/.*)?$/i.exec(normalizedPath)
    if (apiKeyMatch && isCandidateEntityId(apiKeyMatch[1])) {
      return await readHashSnapshot(client, RedisKeys.apiKey.byId(safeDecodeSegment(apiKeyMatch[1])))
    }

    // 5. 各平台账户单实体
    const accountMatch =
      /^\/(claude|claude-console|ccr|bedrock|gemini|gemini-api|openai|openai-responses|azure-openai|droid|grok)-accounts\/([^/]+)(?:\/.*)?$/i.exec(
        normalizedPath,
      )
    if (accountMatch && isCandidateEntityId(accountMatch[2])) {
      const platformSpec = ACCOUNT_ROUTE_KEY_MAP[accountMatch[1].toLowerCase()]
      if (platformSpec) {
        const accountId = safeDecodeSegment(accountMatch[2])
        return platformSpec.type === 'json'
          ? await readJsonSnapshot(client, platformSpec.keyFn(accountId))
          : await readHashSnapshot(client, platformSpec.keyFn(accountId))
      }
    }

    // 6. 账户分组
    const groupMatch = /^\/account-groups\/([^/]+)(?:\/.*)?$/i.exec(normalizedPath)
    if (groupMatch && isCandidateEntityId(groupMatch[1])) {
      return await readHashSnapshot(client, RedisKeys.accountGroup.group(safeDecodeSegment(groupMatch[1])))
    }

    // 7. 代理池节点与分组
    const proxyNodeMatch = /^\/proxy-pool\/proxies\/([^/]+)(?:\/.*)?$/i.exec(normalizedPath)
    if (proxyNodeMatch && isCandidateEntityId(proxyNodeMatch[1])) {
      return await readHashJsonSnapshot(client, RedisKeys.proxy.configs, safeDecodeSegment(proxyNodeMatch[1]))
    }
    const proxyGroupMatch = /^\/proxy-pool\/groups\/([^/]+)(?:\/.*)?$/i.exec(normalizedPath)
    if (proxyGroupMatch && isCandidateEntityId(proxyGroupMatch[1])) {
      return await readHashJsonSnapshot(client, RedisKeys.proxy.groups, safeDecodeSegment(proxyGroupMatch[1]))
    }

    // 8. 额度卡与兑换记录
    const quotaCardMatch = /^\/quota-cards\/([^/]+)(?:\/.*)?$/i.exec(normalizedPath)
    if (quotaCardMatch && isCandidateEntityId(quotaCardMatch[1])) {
      return await readHashSnapshot(client, RedisKeys.quotaCard.byId(safeDecodeSegment(quotaCardMatch[1])))
    }
    const redemptionMatch = /^\/redemptions\/([^/]+)(?:\/.*)?$/i.exec(normalizedPath)
    if (redemptionMatch && isCandidateEntityId(redemptionMatch[1])) {
      return await readHashSnapshot(client, RedisKeys.redemption.byId(safeDecodeSegment(redemptionMatch[1])))
    }

    // 9. 支付商品、渠道、订单
    const planMatch = /^\/payment\/plans\/([^/]+)(?:\/.*)?$/i.exec(normalizedPath)
    if (planMatch && isCandidateEntityId(planMatch[1])) {
      return await readHashSnapshot(client, RedisKeys.payment.plan(safeDecodeSegment(planMatch[1])))
    }
    const providerMatch = /^\/payment\/providers\/([^/]+)(?:\/.*)?$/i.exec(normalizedPath)
    if (providerMatch && isCandidateEntityId(providerMatch[1])) {
      return await readHashSnapshot(client, RedisKeys.payment.provider(safeDecodeSegment(providerMatch[1])))
    }
    const orderMatch = /^\/payment\/orders\/([^/]+)(?:\/.*)?$/i.exec(normalizedPath)
    if (orderMatch && isCandidateEntityId(orderMatch[1])) {
      return await readHashSnapshot(client, RedisKeys.payment.order(safeDecodeSegment(orderMatch[1])))
    }

    // 10. 转发路由
    const relayRouteMatch = /^\/relay-routes\/([^/]+)(?:\/.*)?$/i.exec(normalizedPath)
    if (relayRouteMatch && isCandidateEntityId(relayRouteMatch[1])) {
      return await readHashJsonSnapshot(client, RedisKeys.relayRoutes, safeDecodeSegment(relayRouteMatch[1]))
    }

    // 11. 用户管理 /users/:userId/...
    const userMatch = /^\/users\/([^/]+)(?:\/.*)?$/i.exec(normalizedPath)
    if (userMatch && isCandidateEntityId(userMatch[1])) {
      return await readJsonSnapshot(client, RedisKeys.user.byId(safeDecodeSegment(userMatch[1])))
    }

    return null
  } catch {
    return null
  }
}

const stableStringify = (value) => {
  if (value === null || value === undefined || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`
  }
  const keys = Object.keys(value).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`
}

const areAuditValuesEqual = (prev, next) => {
  if (prev === next) {
    return true
  }
  if ((prev === undefined || prev === null) && (next === undefined || next === null)) {
    return true
  }
  if (prev === undefined || prev === null || next === undefined || next === null) {
    return false
  }
  // Redis Hash 字段存储为字符串，与请求中的布尔/数字做等价判断避免误报变化
  if (
    (typeof prev === 'string' && (typeof next === 'boolean' || typeof next === 'number')) ||
    (typeof next === 'string' && (typeof prev === 'boolean' || typeof prev === 'number'))
  ) {
    return String(prev) === String(next)
  }
  if (typeof prev === 'object' && typeof next === 'object') {
    try {
      return stableStringify(prev) === stableStringify(next)
    } catch {
      return false
    }
  }
  return false
}

const computeAuditChanges = (rawBefore, rawBody, sanitizedBefore, sanitizedBody) => {
  if (
    !rawBefore ||
    typeof rawBefore !== 'object' ||
    Array.isArray(rawBefore) ||
    !rawBody ||
    typeof rawBody !== 'object' ||
    Array.isArray(rawBody)
  ) {
    return []
  }

  const changes = []
  for (const field of new Set([...Object.keys(rawBefore), ...Object.keys(rawBody)])) {
    const rawNext = rawBody[field]
    if (changes.length >= MAX_CHANGE_ITEMS) {
      break
    }
    const rawPrev = Object.hasOwn(rawBefore, field) ? rawBefore[field] : undefined
    if (areAuditValuesEqual(rawPrev, rawNext)) {
      continue
    }
    const safeBefore = sanitizedBefore && Object.hasOwn(sanitizedBefore, field) ? sanitizedBefore[field] : null
    const safeAfter = sanitizedBody && Object.hasOwn(sanitizedBody, field) ? sanitizedBody[field] : null
    changes.push({
      field,
      before: safeBefore,
      after: safeAfter,
    })
  }
  return changes
}

const METHOD_VERBS = {
  POST: { action: 'create', label: '新建' },
  PUT: { action: 'update', label: '更新' },
  PATCH: { action: 'update', label: '修改' },
  DELETE: { action: 'delete', label: '删除' },
}

const classifyAdminRequest = (method, normalizedPath, params, body, beforeSnapshot = null) => {
  const module = resolveAuditModule(normalizedPath)
  const moduleLabel = MODULE_LABELS[module] || module
  const segments = normalizedPath.toLowerCase().split('/').filter(Boolean)

  let matchedVerb = null
  for (let i = segments.length - 1; i >= 0; i--) {
    const found = ACTION_KEYWORDS.find((item) => item.segment === segments[i])
    if (found) {
      matchedVerb = found
      break
    }
  }

  const fallbackVerb = METHOD_VERBS[method] || { action: method.toLowerCase(), label: method }
  const action = matchedVerb ? `${module}_${matchedVerb.action}` : `${module}_${fallbackVerb.action}`
  const verbLabel = matchedVerb ? matchedVerb.label : fallbackVerb.label

  const targetId = extractTargetId(params, normalizedPath, body)
  const targetName = extractTargetName(body) || extractTargetName(beforeSnapshot)
  const targetSuffix = targetName ? `「${targetName}」` : targetId ? ` (${targetId})` : ''
  const summary = `${verbLabel}${moduleLabel}${targetSuffix}`

  return { module, action, summary, targetId, targetName }
}

const buildRequestAuditDetail = (req, beforeSnapshot = null, method = '', afterSnapshot = null) => {
  const detail = {}
  if (req.query && typeof req.query === 'object' && Object.keys(req.query).length > 0) {
    detail.query = sanitizeAuditValue(req.query, 0)
  }
  const hasBody = req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0
  const sanitizedBody = hasBody ? sanitizeAuditValue(req.body, 0) : null
  if (sanitizedBody) {
    detail.body = sanitizedBody
  }
  const sanitizedBefore = beforeSnapshot ? sanitizeAuditValue(beforeSnapshot, 0) : null
  if (sanitizedBefore) {
    detail.before = sanitizedBefore
  }
  const sanitizedAfter = afterSnapshot ? sanitizeAuditValue(afterSnapshot, 0) : null
  if (sanitizedAfter) {
    detail.after = sanitizedAfter
  }
  if (method !== 'DELETE' && beforeSnapshot && afterSnapshot) {
    const changes = computeAuditChanges(beforeSnapshot, afterSnapshot, sanitizedBefore, sanitizedAfter)
    if (changes.length > 0) {
      detail.changes = changes
    }
  }
  return Object.keys(detail).length > 0 ? detail : null
}

const resolveAuditOperator = (req) => {
  if (req.admin?.username) {
    return req.admin.username
  }
  if (req.user?.role === 'admin' && req.user?.username) {
    return req.user.username
  }
  return ''
}

const normalizeStoredRecord = (raw) => {
  if (!raw || typeof raw !== 'object' || !raw.time) {
    return null
  }
  return {
    id: String(raw.id || ''),
    time: String(raw.time),
    module: String(raw.module || 'system'),
    action: String(raw.action || ''),
    method: String(raw.method || ''),
    path: String(raw.path || ''),
    targetId: String(raw.targetId || ''),
    targetName: String(raw.targetName || ''),
    operator: String(raw.operator || 'admin'),
    ip: String(raw.ip || ''),
    statusCode: Number.isFinite(Number(raw.statusCode)) ? Number(raw.statusCode) : 0,
    summary: String(raw.summary || ''),
    detail: raw.detail !== undefined ? raw.detail : null,
  }
}

const parseRecordJson = (rawJson) => {
  if (!rawJson || typeof rawJson !== 'string') {
    return null
  }
  try {
    return normalizeStoredRecord(JSON.parse(rawJson))
  } catch {
    return null
  }
}

const batchHmgetAuditItems = async (client, ids) => {
  if (!ids.length) {
    return []
  }
  const results = []
  for (let i = 0; i < ids.length; i += HMGET_BATCH_SIZE) {
    const chunk = ids.slice(i, i + HMGET_BATCH_SIZE)
    const values = await client.hmget(RedisKeys.adminAudit.items, ...chunk)
    for (const value of values) {
      results.push(value)
    }
  }
  return results
}

export const recordAdminAudit = async ({
  module = 'system',
  action = '',
  method = '',
  path = '',
  targetId = '',
  targetName = '',
  operator = 'admin',
  ip = '',
  statusCode = 200,
  summary = '',
  detail = null,
  time = '',
} = {}) => {
  try {
    const client = redis.getClientSafe()
    const record = {
      id: crypto.randomUUID(),
      time: time || new Date().toISOString(),
      module: String(module || 'system'),
      action: String(action || ''),
      method: String(method || '').toUpperCase(),
      path: sanitizeAuditPath(path),
      targetId: String(targetId || ''),
      targetName: String(targetName || ''),
      operator: String(operator || 'admin'),
      ip: String(ip || ''),
      statusCode: Number.isFinite(Number(statusCode)) ? Number(statusCode) : 0,
      summary: maskAuditUrlCredentials(String(summary || '')),
      detail: truncateDetail(detail),
    }

    const parsedMs = Date.parse(record.time)
    const scoreMs = Number.isFinite(parsedMs) ? parsedMs : Date.now()
    const minScoreMs = Math.max(0, scoreMs - RETENTION_MS)
    const payload = JSON.stringify(record)

    await client.eval(
      RedisLua.adminAudit.append,
      2,
      RedisKeys.adminAudit.index,
      RedisKeys.adminAudit.items,
      record.id,
      String(scoreMs),
      payload,
      String(LIMITS.adminAudit),
      String(TTL.adminAudit),
      String(minScoreMs),
    )
    return record
  } catch (error) {
    logger.warn(`[admin-audit] record failed (${module}/${action}):`, error)
    return null
  }
}

export const createAdminAuditMiddleware =
  ({ pathPrefix = '', onlyAdmin = false } = {}) =>
  (req, res, next) => {
    const method = String(req.method || '').toUpperCase()
    const rawPath = stripQuery(req.originalUrl || req.url || '')
    const normalizedPath = applyPathPrefix(normalizeAdminPath(rawPath), pathPrefix)

    if (isExcludedAuditRequest(method, normalizedPath, { onlyAdmin })) {
      return next()
    }

    let beforeSnapshot = null
    let afterSnapshot = null
    let afterCaptured = false
    req.captureAdminAuditAfter = async () => {
      if (afterCaptured) {
        return
      }
      afterCaptured = true
      if (method !== 'DELETE') {
        afterSnapshot = await captureBeforeSnapshot(method, normalizedPath)
      }
    }
    const registerFinishListener = () => {
      res.on('finish', async () => {
        const operator = resolveAuditOperator(req)
        if (!operator) {
          return
        }
        const { module, action, summary, targetId, targetName } = classifyAdminRequest(
          method,
          normalizedPath,
          req.params,
          req.body,
          beforeSnapshot,
        )
        await req.captureAdminAuditAfter()
        const detail = buildRequestAuditDetail(req, beforeSnapshot, method, afterSnapshot)
        const ip = normalizeClientIp(req)
        recordAdminAudit({
          module,
          action,
          method,
          path: rawPath,
          targetId,
          targetName,
          operator,
          ip,
          statusCode: res.statusCode,
          summary,
          detail,
        }).catch(() => {})
      })
    }

    captureBeforeSnapshot(method, normalizedPath)
      .then((snapshot) => {
        beforeSnapshot = snapshot
      })
      .catch(() => {
        beforeSnapshot = null
      })
      .finally(() => {
        registerFinishListener()
        next()
      })
  }

const matchesAuditSearch = (item, lowerSearch) => {
  const fields = [
    item.summary,
    item.action,
    item.path,
    item.targetId,
    item.targetName,
    item.operator,
    item.ip,
    item.module,
    item.id,
  ]
  return fields.some((value) => value && String(value).toLowerCase().includes(lowerSearch))
}

export const queryAdminAuditLogs = async ({
  page = 1,
  pageSize = 20,
  module = '',
  method = '',
  operator = '',
  search = '',
  startTime = '',
  endTime = '',
  sortOrder = 'desc',
} = {}) => {
  const pageNum = Number(page === '' || page === undefined || page === null ? 1 : page)
  const pageSizeNum = Number(pageSize === '' || pageSize === undefined || pageSize === null ? 20 : pageSize)
  const trimmedModule = String(module || '').trim()
  const upperMethod = String(method || '')
    .trim()
    .toUpperCase()
  const trimmedOperator = String(operator || '')
    .trim()
    .toLowerCase()
  const trimmedSearch = String(search || '').trim()
  const lowerSearch = trimmedSearch.toLowerCase()

  if (!Number.isInteger(pageNum) || pageNum < 1) {
    throw badRequest('page 参数必须为正整数')
  }
  if (!Number.isInteger(pageSizeNum) || pageSizeNum < 1 || pageSizeNum > 100) {
    throw badRequest('pageSize 参数必须在 1 到 100 之间')
  }
  if (trimmedModule && !AUDIT_MODULE_SET.has(trimmedModule)) {
    throw badRequest('无效的业务模块筛选')
  }
  if (upperMethod && !AUDIT_METHOD_SET.has(upperMethod)) {
    throw badRequest('无效的请求方法筛选')
  }
  if (sortOrder !== 'desc' && sortOrder !== 'asc') {
    throw badRequest('sortOrder 仅支持 desc 或 asc')
  }

  const retentionFloorMs = Date.now() - RETENTION_MS
  let parsedStartMs = null
  let parsedEndMs = null
  if (startTime) {
    const startMs = Date.parse(startTime)
    if (!Number.isFinite(startMs)) {
      throw badRequest('startTime 格式无效')
    }
    parsedStartMs = startMs
  }
  if (endTime) {
    const endMs = Date.parse(endTime)
    if (!Number.isFinite(endMs)) {
      throw badRequest('endTime 格式无效')
    }
    parsedEndMs = endMs
  }
  if (parsedStartMs !== null && parsedEndMs !== null && parsedStartMs > parsedEndMs) {
    throw badRequest('开始时间不能晚于结束时间')
  }

  const minScore = parsedStartMs !== null ? Math.max(parsedStartMs, retentionFloorMs) : retentionFloorMs
  const maxScore = parsedEndMs !== null ? parsedEndMs : '+inf'
  if (typeof maxScore === 'number' && maxScore < minScore) {
    return {
      items: [],
      pagination: {
        page: pageNum,
        pageSize: pageSizeNum,
        total: 0,
        totalPages: 0,
      },
      summary: {
        totalCount: 0,
        successCount: 0,
        failedCount: 0,
        byModule: {},
      },
    }
  }

  const client = redis.getClientSafe()
  const indexKey = RedisKeys.adminAudit.index
  const ids =
    sortOrder === 'asc'
      ? await client.zrangebyscore(indexKey, minScore, maxScore)
      : await client.zrevrangebyscore(indexKey, maxScore, minScore)

  const rawValues = await batchHmgetAuditItems(client, ids)
  const filtered = []
  let successCount = 0
  let failedCount = 0
  const byModule = {}

  for (const raw of rawValues) {
    const item = parseRecordJson(raw)
    if (!item) {
      continue
    }
    const itemMs = Date.parse(item.time)
    if (Number.isFinite(itemMs) && itemMs < retentionFloorMs) {
      continue
    }
    if (trimmedModule && item.module !== trimmedModule) {
      continue
    }
    if (upperMethod && item.method !== upperMethod) {
      continue
    }
    if (trimmedOperator && !item.operator.toLowerCase().includes(trimmedOperator)) {
      continue
    }
    if (lowerSearch && !matchesAuditSearch(item, lowerSearch)) {
      continue
    }
    filtered.push(item)
    if (item.statusCode >= 200 && item.statusCode < 400) {
      successCount += 1
    } else {
      failedCount += 1
    }
    byModule[item.module] = (byModule[item.module] || 0) + 1
  }

  const total = filtered.length
  const totalPages = total === 0 ? 0 : Math.ceil(total / pageSizeNum)
  const start = (pageNum - 1) * pageSizeNum
  const items = filtered.slice(start, start + pageSizeNum)

  return {
    items,
    pagination: {
      page: pageNum,
      pageSize: pageSizeNum,
      total,
      totalPages,
    },
    summary: {
      totalCount: total,
      successCount,
      failedCount,
      byModule,
    },
  }
}
