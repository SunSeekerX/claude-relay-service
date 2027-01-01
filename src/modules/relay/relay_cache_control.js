export const normalizeCacheControl = (cacheControl) => {
  if (!cacheControl || typeof cacheControl !== 'object') {
    return null
  }
  const normalized = { type: cacheControl.type || 'ephemeral' }
  if (typeof cacheControl.ttl === 'string' && cacheControl.ttl) {
    normalized.ttl = cacheControl.ttl
  }
  if (typeof cacheControl.scope === 'string' && cacheControl.scope) {
    normalized.scope = cacheControl.scope
  }
  return normalized
}

export const attachCacheControl = (target, cacheControl) => {
  const normalized = normalizeCacheControl(cacheControl)
  if (normalized && target && typeof target === 'object') {
    target.cache_control = normalized
  }
  return target
}
