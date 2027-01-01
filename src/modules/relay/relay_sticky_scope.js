import crypto from 'node:crypto'

const MAX_SCOPE_TAG_CACHE = 4096
const MAX_TRACKED_SESSIONS = 4096

const _scopeTagCache = new Map()

/**
 * 构造粘性会话命名空间作用域标识，严格隔离：
 * - 分组绑定：group:{groupId}[:key:{apiKeyId}]（防止跨分组或跨租户共享池越权劫持独占账号）
 * - 共享池：shared:key:{apiKeyId}（或无 keyId 时 shared:pool）
 * - CCR 共享池：ccr:key:{apiKeyId}（或无 keyId 时 ccr:pool）
 */
export const buildStickyScope = ({ kind = 'shared', groupId = null, apiKeyId = null } = {}) => {
  if (kind === 'group' && groupId) {
    return apiKeyId ? `group:${groupId}:key:${apiKeyId}` : `group:${groupId}`
  }
  if (kind === 'ccr') {
    return apiKeyId ? `ccr:key:${apiKeyId}` : 'ccr:pool'
  }
  return apiKeyId ? `shared:key:${apiKeyId}` : 'shared:pool'
}

/**
 * 将原始 sessionHash 绑定到指定命名空间作用域，生成定长隔离前缀的复合会话键片段。
 * 缓存 scope -> 16 hex tag，热路径 O(1) 无重复 SHA-256 计算。
 */
export const scopeStickySessionHash = (sessionHash, scope = null) => {
  if (!sessionHash || !scope) {
    return sessionHash
  }
  const normalizedScope = String(scope)
  let tag = _scopeTagCache.get(normalizedScope)
  if (!tag) {
    tag = crypto.createHash('sha256').update(normalizedScope).digest('hex').slice(0, 16)
    if (_scopeTagCache.size >= MAX_SCOPE_TAG_CACHE) {
      const oldestKey = _scopeTagCache.keys().next().value
      _scopeTagCache.delete(oldestKey)
    }
    _scopeTagCache.set(normalizedScope, tag)
  }
  return `s_${tag}:${sessionHash}`
}

/**
 * 进程内有界追踪 sessionHash -> Set<redisKey>，
 * 供错误回调（429/401/403/5xx）仅持有原始 sessionHash 时一并清除对应的隔离粘性键。
 */
export class StickyScopeTracker {
  constructor(maxEntries = MAX_TRACKED_SESSIONS) {
    this._maxEntries = maxEntries
    this._map = new Map()
  }

  track(sessionHash, redisKey) {
    if (!sessionHash || !redisKey) {
      return
    }
    let keys = this._map.get(sessionHash)
    if (keys) {
      this._map.delete(sessionHash)
    } else {
      keys = new Set()
    }
    keys.add(redisKey)
    this._map.set(sessionHash, keys)
    if (this._map.size > this._maxEntries) {
      const oldest = this._map.keys().next().value
      this._map.delete(oldest)
    }
  }

  consumeKeys(sessionHash) {
    if (!sessionHash) {
      return []
    }
    const keys = this._map.get(sessionHash)
    if (!keys) {
      return []
    }
    this._map.delete(sessionHash)
    return [...keys]
  }

  clear() {
    this._map.clear()
  }
}
