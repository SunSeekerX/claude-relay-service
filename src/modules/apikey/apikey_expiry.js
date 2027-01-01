import { DAY_MS } from '../../common/timezone.js'

export const HOUR_MS = 60 * 60 * 1000
export { DAY_MS }

const activationDurationFields = (durationMs) =>
  durationMs % DAY_MS === 0
    ? { activationDays: durationMs / DAY_MS, activationUnit: 'days' }
    : { activationDays: durationMs / HOUR_MS, activationUnit: 'hours' }

export const isPendingApiKeyActivation = (key) =>
  key.expirationMode === 'activation' && key.isActivated !== true && key.isActivated !== 'true' && !key.expiresAt

export const getActivationDurationMs = (key) => {
  const amount = Number(key.activationDays ?? 30)
  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error('API Key 激活时长无效')
  }
  return Math.round(amount * (key.activationUnit === 'hours' ? HOUR_MS : DAY_MS))
}

export const getTimeCreditMs = (amount, unit) => {
  const value = Number(amount)
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error('时间卡时长必须大于 0')
  }
  if (!['hours', 'days', 'months'].includes(unit)) {
    throw new Error('时间卡单位无效')
  }
  const duration = Math.round(value * (unit === 'hours' ? HOUR_MS : unit === 'months' ? 30 * DAY_MS : DAY_MS))
  if (duration <= 0 || !Number.isSafeInteger(duration)) {
    throw new Error('时间卡时长无效')
  }
  return duration
}

export const planTimeCredit = (key, amount, unit, maxExpiryDays, nowMs = Date.now()) => {
  const requestedMs = getTimeCreditMs(amount, unit)
  const deferredActivation = isPendingApiKeyActivation(key)
  const beforeDurationMs = deferredActivation ? getActivationDurationMs(key) : 0
  const baseMs = deferredActivation
    ? beforeDurationMs
    : Math.max(nowMs, key.expiresAt ? Date.parse(key.expiresAt) : nowMs)
  if (!Number.isFinite(baseMs)) {
    throw new Error('API Key 过期时间无效')
  }
  const ceilingMs = maxExpiryDays > 0 ? (deferredActivation ? 0 : nowMs) + maxExpiryDays * DAY_MS : Infinity
  const addedMs = Math.min(requestedMs, Math.max(0, ceilingMs - baseMs))
  const updates = {}
  if (addedMs > 0) {
    if (deferredActivation) {
      Object.assign(updates, activationDurationFields(beforeDurationMs + addedMs))
    } else {
      updates.expiresAt = new Date(baseMs + addedMs).toISOString()
    }
  }
  return {
    updates,
    deferredActivation,
    addedMs,
    beforeDurationMs,
    afterDurationMs: deferredActivation ? beforeDurationMs + addedMs : 0,
    timeAdded: addedMs === requestedMs ? Number(amount) : addedMs / (addedMs % DAY_MS === 0 ? DAY_MS : HOUR_MS),
    timeUnit: addedMs === requestedMs ? unit : addedMs % DAY_MS === 0 ? 'days' : 'hours',
    truncated: addedMs < requestedMs,
  }
}

export const planTimeCreditReversal = (key, durationMs) => {
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) {
    throw new Error('时间卡核销时长无效')
  }
  if (isPendingApiKeyActivation(key)) {
    const currentMs = getActivationDurationMs(key)
    const deductedMs = Math.min(currentMs, durationMs)
    return {
      updates: activationDurationFields(currentMs - deductedMs),
      deductedMs,
    }
  }
  if (!key.expiresAt) {
    return { updates: {}, deductedMs: 0 }
  }
  const expiresAtMs = Date.parse(key.expiresAt)
  if (!Number.isFinite(expiresAtMs)) {
    throw new Error('API Key 过期时间无效')
  }
  return {
    updates: { expiresAt: new Date(expiresAtMs - durationMs).toISOString() },
    deductedMs: durationMs,
  }
}
