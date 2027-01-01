// 账户列表页纯格式化与状态判定辅助函数

export const normalizeProxyData = (proxy) => {
  if (!proxy) return null

  let proxyObject = proxy
  if (typeof proxy === 'string') {
    try {
      proxyObject = JSON.parse(proxy)
    } catch {
      return null
    }
  }

  if (!proxyObject || typeof proxyObject !== 'object') return null

  const candidate =
    proxyObject.proxy && typeof proxyObject.proxy === 'object' ? proxyObject.proxy : proxyObject

  const host =
    typeof candidate.host === 'string'
      ? candidate.host.trim()
      : candidate.host !== undefined && candidate.host !== null
        ? String(candidate.host).trim()
        : ''

  const port =
    candidate.port !== undefined && candidate.port !== null ? String(candidate.port).trim() : ''

  if (!host || !port) return null

  const type =
    typeof candidate.type === 'string' && candidate.type.trim() ? candidate.type.trim() : 'socks5'

  const username =
    typeof candidate.username === 'string'
      ? candidate.username
      : candidate.username !== undefined && candidate.username !== null
        ? String(candidate.username)
        : ''

  const password =
    typeof candidate.password === 'string'
      ? candidate.password
      : candidate.password !== undefined && candidate.password !== null
        ? String(candidate.password)
        : ''

  return { type, host, port, username, password }
}

export const formatProxyDisplay = (proxy) => {
  const parsed = normalizeProxyData(proxy)
  if (!parsed) return null

  const typeShort = parsed.type.toLowerCase() === 'socks5' ? 'S5' : parsed.type.toUpperCase()
  const host = parsed.host.length > 15 ? parsed.host.substring(0, 12) + '...' : parsed.host
  return parsed.username
    ? `${typeShort}://***@${host}:${parsed.port}`
    : `${typeShort}://${host}:${parsed.port}`
}

export const formatSessionWindow = (windowStart, windowEnd) => {
  if (!windowStart || !windowEnd) return '--'

  const start = new Date(windowStart)
  const end = new Date(windowEnd)

  const startHour = start.getHours().toString().padStart(2, '0')
  const startMin = start.getMinutes().toString().padStart(2, '0')
  const endHour = end.getHours().toString().padStart(2, '0')
  const endMin = end.getMinutes().toString().padStart(2, '0')

  return `${startHour}:${startMin} - ${endHour}:${endMin}`
}

export const formatRemainingTime = (minutes) => {
  if (!minutes || minutes <= 0) return '已结束'

  const hours = Math.floor(minutes / 60)
  const mins = minutes % 60
  return hours > 0 ? `${hours}小时${mins}分钟` : `${mins}分钟`
}

export const formatRateLimitTime = (minutes) => {
  if (!minutes || minutes <= 0) return ''

  const totalMinutes = Math.floor(minutes)
  const days = Math.floor(totalMinutes / 1440)
  const remainingAfterDays = totalMinutes % 1440
  const hours = Math.floor(remainingAfterDays / 60)
  const mins = remainingAfterDays % 60

  if (days > 0) return hours > 0 ? `${days}天${hours}小时` : `${days}天`
  if (hours > 0) return mins > 0 ? `${hours}小时${mins}分钟` : `${hours}小时`
  return `${mins}分钟`
}

export const formatTempUnavailableTime = (seconds) => {
  if (!seconds || seconds <= 0) return ''
  const secsTotal = Math.floor(seconds)
  const mins = Math.floor(secsTotal / 60)
  const secs = secsTotal % 60
  if (mins > 0) return `${mins}m${secs > 0 ? secs + 's' : ''}`
  return `${secs}s`
}

export const toPositiveInteger = (value) => {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0
}

export const getTempUnavailableCooldownSeconds = (tempUnavailable) => {
  if (!tempUnavailable) return 0
  return toPositiveInteger(tempUnavailable.cooldownSeconds)
}

export const getTempUnavailableRecoveryAt = (tempUnavailable) => {
  if (!tempUnavailable) return ''

  if (tempUnavailable.expiresAt) {
    const expiresAt = new Date(tempUnavailable.expiresAt)
    if (!Number.isNaN(expiresAt.getTime())) {
      return tempUnavailable.expiresAt
    }
  }

  if (tempUnavailable.markedAt) {
    const markedAt = new Date(tempUnavailable.markedAt)
    const cooldownSeconds = getTempUnavailableCooldownSeconds(tempUnavailable)
    if (!Number.isNaN(markedAt.getTime()) && cooldownSeconds > 0) {
      return new Date(markedAt.getTime() + cooldownSeconds * 1000).toISOString()
    }
  }

  return ''
}

export const formatTempUnavailableRecoveryAt = (tempUnavailable) => {
  const recoveryAt = getTempUnavailableRecoveryAt(tempUnavailable)
  if (!recoveryAt) return ''

  const recoveryDate = new Date(recoveryAt)
  if (Number.isNaN(recoveryDate.getTime())) return ''

  const month = `${recoveryDate.getMonth() + 1}`.padStart(2, '0')
  const day = `${recoveryDate.getDate()}`.padStart(2, '0')
  const hours = `${recoveryDate.getHours()}`.padStart(2, '0')
  const minutes = `${recoveryDate.getMinutes()}`.padStart(2, '0')
  const seconds = `${recoveryDate.getSeconds()}`.padStart(2, '0')
  return `${month}-${day} ${hours}:${minutes}:${seconds}`
}

export const hasActiveTempUnavailableAccount = (accountsList, nowTs = Date.now()) => {
  if (!Array.isArray(accountsList) || accountsList.length === 0) return false
  return accountsList.some((account) => {
    const tu = account?.tempUnavailable
    if (!tu) return false
    const recoveryAt = getTempUnavailableRecoveryAt(tu)
    if (!recoveryAt) return false
    const recoveryTs = new Date(recoveryAt).getTime()
    return !Number.isNaN(recoveryTs) && recoveryTs > nowTs
  })
}
