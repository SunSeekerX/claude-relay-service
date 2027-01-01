export const isKeyExpired = (key) => {
  if (!key) return false
  if (key.isExpired === true) return true
  if (key.expirationMode === 'activation' && !key.isActivated && !key.expiresAt) return false
  if (!key.expiresAt) return false
  const ts = Date.parse(key.expiresAt)
  return Number.isFinite(ts) && ts <= Date.now()
}
