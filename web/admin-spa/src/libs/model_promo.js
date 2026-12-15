export const PROMO_MODE_MULTIPLIER = 'multiplier'
export const PROMO_APPLY_USER_ONLY = 'user_only'
export const PROMO_APPLY_BASE = 'base'
export const MIN_PROMO_FACTOR = 0.0001

export const PROMO_TIER_OPTIONS = [
  { value: 'standard', label: '标准 (Standard)' },
  { value: 'priority', label: 'Priority / Fast' },
  { value: 'ultrafast', label: 'Ultrafast' },
  { value: 'flex', label: 'Flex' }
]

export const PROMO_FACTOR_PRESETS = [
  { value: '0.5', label: '5折' },
  { value: '0.6', label: '6折' },
  { value: '0.68', label: '6.8折' },
  { value: '0.7', label: '7折' },
  { value: '0.8', label: '8折' },
  { value: '0.85', label: '8.5折' },
  { value: '0.9', label: '9折' }
]

const DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/

const parseNumber = (value) => {
  if (value === '' || value == null) return null
  const text = String(value).trim()
  if (!DECIMAL_RE.test(text)) return null
  const num = Number(text)
  return Number.isFinite(num) ? num : null
}

export const formatCompactNumber = (num, places = 4) => {
  if (num == null || !Number.isFinite(num)) return ''
  const fixed = num.toFixed(places)
  return fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed
}

export const parsePromoTimestampMs = (value) => {
  if (!value) return null
  const ms = Date.parse(String(value).trim())
  return Number.isFinite(ms) ? ms : null
}

// 统一转北京时间(Asia/Shanghai, UTC+8)展示
export const formatBeijingDateTime = (isoStr, withSeconds = false) => {
  const ms = parsePromoTimestampMs(isoStr)
  if (ms == null) return ''
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(new Date(ms))
  const get = (type) => parts.find((p) => p.type === type)?.value ?? '00'
  const hour = get('hour') === '24' ? '00' : get('hour')
  const base = `${get('year')}-${get('month')}-${get('day')} ${hour}:${get('minute')}`
  return withSeconds ? `${base}:${get('second')}` : base
}

// datetime-local 输入框绑定值(按北京时间 YYYY-MM-DDTHH:mm)
export const utcIsoToBeijingInput = (isoStr) => {
  const formatted = formatBeijingDateTime(isoStr, false)
  return formatted ? formatted.replace(' ', 'T') : ''
}

export const beijingInputToUtcIso = (inputStr) => {
  if (!inputStr) return null
  const s = String(inputStr).trim()
  if (!s) return null
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) {
    const ms = Date.parse(s)
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null
  }
  const normalized = s.length === 16 ? `${s}:00` : s.replace(' ', 'T')
  const ms = Date.parse(`${normalized}+08:00`)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

export const buildBeijingEndAfterDays = (days, baseMs = Date.now()) => {
  const target = new Date(baseMs + days * 86400_000)
  const bjDate = formatBeijingDateTime(target.toISOString(), false).slice(0, 10)
  return `${bjDate}T23:59`
}

export const buildBeijingMonthEnd = (baseMs = Date.now()) => {
  const bj = formatBeijingDateTime(new Date(baseMs).toISOString(), false)
  const year = Number(bj.slice(0, 4))
  const month = Number(bj.slice(5, 7))
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
  return `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}T23:59`
}

export const getPromoStatus = (promo, nowMs = Date.now()) => {
  if (!promo || typeof promo !== 'object') return 'none'
  if (promo.enabled === false) return 'disabled'
  if (promo.enabled !== true) return 'none'
  const factor = parseNumber(promo.factor)
  if (factor == null || factor < MIN_PROMO_FACTOR || factor > 1) return 'none'
  const startMs = parsePromoTimestampMs(promo.startAt)
  const endMs = parsePromoTimestampMs(promo.endAt)
  if (startMs != null && nowMs < startMs) return 'pending'
  if (endMs != null && nowMs >= endMs) return 'expired'
  return 'active'
}

export const isPromoActive = (promo, nowMs = Date.now()) => getPromoStatus(promo, nowMs) === 'active'

export const promoStatusMeta = (promo, nowMs = Date.now()) => {
  const status = getPromoStatus(promo, nowMs)
  if (status === 'active') {
    const endMs = parsePromoTimestampMs(promo?.endAt)
    const expiring = endMs != null && endMs - nowMs <= 7 * 86400_000
    return {
      status,
      label: expiring ? '即将到期' : '优惠生效中',
      tone: expiring
        ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300'
        : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300'
    }
  }
  if (status === 'pending') {
    return {
      status,
      label: '待生效',
      tone: 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300'
    }
  }
  if (status === 'expired') {
    return {
      status,
      label: '已过期',
      tone: 'bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-400'
    }
  }
  if (status === 'disabled') {
    return {
      status,
      label: '已停用',
      tone: 'bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-400'
    }
  }
  return { status: 'none', label: '无优惠', tone: '' }
}

export const formatPromoDiscount = (promo) => {
  if (!promo || typeof promo !== 'object') return ''
  const factor = parseNumber(promo.factor)
  if (factor == null || factor < MIN_PROMO_FACTOR || factor > 1) return ''
  if (factor === 1) return '原价'
  return `${formatCompactNumber(factor * 10, 5)}折`
}

export const formatPromoSummary = (promo) => {
  if (!promo || typeof promo !== 'object') return ''
  const parts = []
  const disc = formatPromoDiscount(promo)
  if (disc) parts.push(disc)
  if (promo.label) parts.push(promo.label)
  if (Array.isArray(promo.tiers) && promo.tiers.length) {
    parts.push(`仅 ${promo.tiers.join('/')}`)
  }
  parts.push(promo.applyTo === PROMO_APPLY_BASE ? '成本+用户同降' : '仅用户扣费打折')
  if (promo.endAt) {
    parts.push(`截止 ${formatBeijingDateTime(promo.endAt)} (北京时间)`)
  } else {
    parts.push('长期有效')
  }
  return parts.join(' · ')
}

export const promoMatchesTier = (promo, serviceTier = 'standard') => {
  if (!promo || typeof promo !== 'object') return false
  if (!Array.isArray(promo.tiers) || !promo.tiers.length) return true
  const norm = String(serviceTier || 'standard').toLowerCase()
  const mapped =
    norm === 'priority' || norm === 'fast'
      ? 'priority'
      : norm === 'ultrafast'
        ? 'ultrafast'
        : norm === 'flex'
          ? 'flex'
          : 'standard'
  return promo.tiers.includes(mapped)
}

export const computePromoPrice = (basePerM, promo, serviceTier = 'standard') => {
  if (basePerM == null || !Number.isFinite(basePerM)) {
    return { base: null, effective: null, changed: false }
  }
  if (!promo || basePerM <= 0 || !promoMatchesTier(promo, serviceTier)) {
    return { base: basePerM, effective: basePerM, changed: false }
  }
  const factor = parseNumber(promo.factor)
  if (factor == null || factor < MIN_PROMO_FACTOR || factor >= 1) {
    return { base: basePerM, effective: basePerM, changed: false }
  }
  const effective = Number((basePerM * factor).toPrecision(12))
  return { base: basePerM, effective, changed: effective !== basePerM }
}

export const buildPromoPayload = (draft) => {
  if (!draft || typeof draft !== 'object') return null
  if (typeof draft.enabled !== 'boolean') {
    throw new Error('enabled 必须为布尔值')
  }
  const enabled = draft.enabled
  const applyTo = draft.applyTo === PROMO_APPLY_BASE ? PROMO_APPLY_BASE : PROMO_APPLY_USER_ONLY
  if (
    draft.showToClient !== undefined &&
    draft.showToClient !== null &&
    typeof draft.showToClient !== 'boolean'
  ) {
    throw new Error('showToClient 必须为布尔值')
  }
  const showToClient = draft.showToClient !== false
  const label = typeof draft.label === 'string' ? draft.label.trim() : ''
  const startAt = draft.startAt || null
  const endAt = draft.endAt || null

  if (startAt && endAt) {
    const sMs = parsePromoTimestampMs(startAt)
    const eMs = parsePromoTimestampMs(endAt)
    if (sMs == null || eMs == null || eMs <= sMs) {
      throw new Error('结束时间必须晚于开始时间')
    }
  }

  const hasRawFactor = draft.factor !== undefined && draft.factor !== null && String(draft.factor).trim() !== ''
  const factorNum = parseNumber(draft.factor)
  const roundedFactor = factorNum != null ? Number(factorNum.toFixed(6)) : null
  if (
    (enabled || hasRawFactor) &&
    (factorNum == null ||
      factorNum < MIN_PROMO_FACTOR ||
      factorNum > 1 ||
      roundedFactor < MIN_PROMO_FACTOR ||
      roundedFactor > 1)
  ) {
    throw new Error('折扣倍率需在 0.0001 到 1 之间（例如 0.68 表示 6.8 折）')
  }

  const tiers = Array.isArray(draft.tiers)
    ? PROMO_TIER_OPTIONS.map((o) => o.value).filter((v) => draft.tiers.includes(v))
    : []

  const payload = {
    enabled,
    mode: PROMO_MODE_MULTIPLIER,
    applyTo,
    showToClient
  }
  if (roundedFactor != null && roundedFactor >= MIN_PROMO_FACTOR && roundedFactor <= 1) {
    payload.factor = formatCompactNumber(roundedFactor, 6)
  }
  if (tiers.length > 0 && tiers.length < PROMO_TIER_OPTIONS.length) {
    payload.tiers = tiers
  }
  if (startAt) payload.startAt = startAt
  if (endAt) payload.endAt = endAt
  if (label) payload.label = label
  return payload
}
