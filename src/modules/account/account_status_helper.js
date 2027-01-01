/**
 * 检查账户订阅是否过期
 * @param {Object} account - 账户对象
 * @returns {boolean} - true: 已过期, false: 未过期
 */
export const isSubscriptionExpired = (account) => {
  if (!account.subscriptionExpiresAt) {
    return false // 未设置视为永不过期
  }
  const expiryDate = new Date(account.subscriptionExpiresAt)
  return expiryDate <= new Date()
}

// 检查账户是否被限流（固定 1 小时窗口）
export const isRateLimited = (account) => {
  if (account.rateLimitStatus === 'limited' && account.rateLimitedAt) {
    const limitedAt = new Date(account.rateLimitedAt).getTime()
    const now = Date.now()
    const limitDuration = 60 * 60 * 1000 // 1小时

    return now < limitedAt + limitDuration
  }
  return false
}

// localNow 已按业务时区平移，日期和时分均从同一时刻读取。
export const shouldResetDailyQuota = (account, localNow) => {
  if (account.lastResetDate === localNow.toISOString().slice(0, 10)) {
    return false
  }
  const [hour, minute] = (account.quotaResetTime || '00:00').split(':').map(Number)
  return localNow.getUTCHours() * 60 + localNow.getUTCMinutes() >= hour * 60 + minute
}

// 跨日与取消限额只撤销额度自动停用，保留人工禁用、限流及其他异常状态。
export const dailyQuotaRecoveryPatch = (account) => {
  const patch = { quotaStoppedAt: '', quotaAutoStopped: '' }
  if (account.status === 'quota_exceeded') {
    patch.status = 'active'
    patch.errorMessage = ''
  } else if (account.quotaStoppedAt && account.errorMessage?.startsWith('Daily quota exceeded')) {
    patch.errorMessage = ''
  }
  const canResume = !account.status || account.status === 'active' || account.status === 'quota_exceeded'
  if (account.quotaAutoStopped === 'true' && account.rateLimitAutoStopped !== 'true' && canResume) {
    patch.schedulable = 'true'
  }
  return patch
}
