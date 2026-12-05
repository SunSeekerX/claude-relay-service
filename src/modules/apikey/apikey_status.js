export const API_KEY_STATUS_RANK = {
  active: 2,
  expired: 1,
  disabled: 0,
  deleted: -1,
}

const VALID_STATUS_FILTERS = new Set(['active', 'expired', 'disabled'])

export const isApiKeyDeleted = (keyData) => keyData?.isDeleted === true || keyData?.isDeleted === 'true'

export const isApiKeyActiveFlag = (keyData) => keyData?.isActive === true || keyData?.isActive === 'true'

export const isApiKeyExpired = (keyData, nowMs = Date.now()) => {
  if (!keyData) {
    return false
  }
  const isActivated = keyData.isActivated === true || keyData.isActivated === 'true'
  if (keyData.expirationMode === 'activation' && !isActivated && !keyData.expiresAt) {
    return false
  }
  if (!keyData.expiresAt) {
    return false
  }
  const expiresAtMs = Date.parse(keyData.expiresAt)
  return Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs
}

export const getApiKeyStatus = (keyData, nowMs = Date.now()) => {
  if (isApiKeyDeleted(keyData)) {
    return 'deleted'
  }
  if (!isApiKeyActiveFlag(keyData)) {
    return 'disabled'
  }
  if (isApiKeyExpired(keyData, nowMs)) {
    return 'expired'
  }
  return 'active'
}

export const normalizeStatusFilter = (status) => {
  if (typeof status !== 'string') {
    return ''
  }
  const normalized = status.trim().toLowerCase()
  return VALID_STATUS_FILTERS.has(normalized) ? normalized : ''
}

export const matchesApiKeyStatusFilter = (keyData, statusFilter = '', isActiveParam = '', nowMs = Date.now()) => {
  const normalizedStatus = normalizeStatusFilter(statusFilter)
  if (normalizedStatus) {
    return getApiKeyStatus(keyData, nowMs) === normalizedStatus
  }
  if (isActiveParam !== '' && isActiveParam !== undefined && isActiveParam !== null) {
    const activeValue = isActiveParam === 'true' || isActiveParam === true
    return isApiKeyActiveFlag(keyData) === activeValue
  }
  return true
}
