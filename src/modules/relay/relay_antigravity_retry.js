import { parseRetryAfterMilliseconds } from '../../common/retry_after.js'
import { IncrementalSSEParser } from './relay_sse_parser.js'
import { readHttpErrorBody } from './relay_http_error_body.js'

const DURATION_TOKEN_RE = /(\d+(?:\.\d+)?)(h|ms|us|\u00b5s|ns|m|s)/g

const QUOTA_EXHAUSTED_REASONS = new Set([
  'QUOTA_EXHAUSTED',
  'QUOTA_ENDPOINT_EXHAUSTED',
  'QUOTA_PRODUCT_EXHAUSTED',
  'QUOTA_RECIPE_EXHAUSTED',
])

const parseDurationMs = (raw) => {
  if (typeof raw !== 'string') {
    return null
  }
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) {
    return null
  }
  DURATION_TOKEN_RE.lastIndex = 0
  let totalMs = 0
  let consumed = 0
  let match
  while ((match = DURATION_TOKEN_RE.exec(trimmed)) !== null) {
    if (match.index !== consumed) {
      return null
    }
    consumed = DURATION_TOKEN_RE.lastIndex
    const amount = Number(match[1])
    if (!Number.isFinite(amount)) {
      return null
    }
    const unit = match[2]
    if (unit === 'h') {
      totalMs += amount * 3600000
    } else if (unit === 'm') {
      totalMs += amount * 60000
    } else if (unit === 's') {
      totalMs += amount * 1000
    } else if (unit === 'ms') {
      totalMs += amount
    } else if (unit === 'us' || unit === '\u00b5s') {
      totalMs += amount / 1000
    } else if (unit === 'ns') {
      totalMs += amount / 1000000
    }
  }
  if (consumed !== trimmed.length || consumed === 0) {
    return null
  }
  const ms = Math.ceil(totalMs)
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : null
}

const unwrapErrorObject = (body) => {
  if (!body || typeof body !== 'object') {
    return null
  }
  if (Array.isArray(body)) {
    const entry = body.find((item) => item && typeof item === 'object' && (item.error || item.response?.error))
    return entry?.error || entry?.response?.error || null
  }
  return body.error || body.response?.error || null
}

export const parseAntigravityErrorBody = (value) => {
  const text = Buffer.isBuffer(value) ? value.toString('utf8') : value
  if (typeof text !== 'string') {
    return text
  }
  try {
    return JSON.parse(text)
  } catch {
    const parser = new IncrementalSSEParser()
    const events = [...parser.feed(text), ...parser.finish()]
    return events.find((event) => event.type === 'data' && event.data?.error)?.data ?? text
  }
}

export const parseAntigravityRetryDelayMs = (response) => {
  const body = parseAntigravityErrorBody(response?.data)
  const errorObj = unwrapErrorObject(body)
  const details = errorObj?.details
  let quotaResetDelayMs = null
  if (Array.isArray(details)) {
    for (const detail of details) {
      if (!detail || typeof detail !== 'object') {
        continue
      }
      const type = detail['@type']
      if (type === 'type.googleapis.com/google.rpc.RetryInfo') {
        const ms = parseDurationMs(detail.retryDelay ?? detail.retry_delay)
        if (ms !== null) {
          return ms
        }
      }
      if (type === 'type.googleapis.com/google.rpc.ErrorInfo' && quotaResetDelayMs === null) {
        const { metadata } = detail
        if (metadata && typeof metadata === 'object') {
          const ms = parseDurationMs(metadata.quotaResetDelay ?? metadata.quota_reset_delay)
          if (ms !== null) {
            quotaResetDelayMs = ms
          }
        }
      }
    }
  }
  if (quotaResetDelayMs !== null) {
    return quotaResetDelayMs
  }
  return parseRetryAfterMilliseconds(response?.headers?.['retry-after'])
}

export const classifyAntigravityError = (status, body) => {
  const parsed = parseAntigravityErrorBody(body)
  const errorObj = unwrapErrorObject(parsed)
  const details = Array.isArray(errorObj?.details) ? errorObj.details : []
  const reasons = []
  let hasQuotaResetDelay = false

  for (const detail of details) {
    if (!detail || typeof detail !== 'object') {
      continue
    }
    const type = detail['@type']
    if (type === 'type.googleapis.com/google.rpc.ErrorInfo' || (!type && typeof detail.reason === 'string')) {
      const reason = typeof detail.reason === 'string' ? detail.reason.trim().toUpperCase() : ''
      if (reason) {
        reasons.push(reason)
      }
      const { metadata } = detail
      if (metadata && typeof metadata === 'object') {
        if (parseDurationMs(metadata.quotaResetDelay ?? metadata.quota_reset_delay) !== null) {
          hasQuotaResetDelay = true
        }
      }
    }
  }

  const message = typeof errorObj?.message === 'string' ? errorObj.message : typeof parsed === 'string' ? parsed : ''
  const resetDelayMs = parseAntigravityRetryDelayMs({ data: parsed })

  if (reasons.includes('VALIDATION_REQUIRED') || (status === 403 && /validation_required/i.test(message))) {
    return {
      kind: 'VALIDATION_REQUIRED',
      retryable: false,
      cooldownAccount: false,
      resetDelayMs: null,
      reason: 'VALIDATION_REQUIRED',
    }
  }

  const quotaReason = reasons.find((reason) => QUOTA_EXHAUSTED_REASONS.has(reason))
  if (
    quotaReason ||
    (status === 429 &&
      !reasons.includes('MODEL_CAPACITY_EXHAUSTED') &&
      (hasQuotaResetDelay || /\b(quota\s+exhausted|quota\s+reached|daily\s+limit)\b/i.test(message)))
  ) {
    return {
      kind: 'QUOTA_EXHAUSTED',
      retryable: false,
      cooldownAccount: true,
      resetDelayMs,
      reason: quotaReason || 'QUOTA_EXHAUSTED',
    }
  }

  if (
    reasons.includes('MODEL_CAPACITY_EXHAUSTED') ||
    ((status === 429 || status === 503) && /model_capacity_exhausted|no capacity|overloaded/i.test(message))
  ) {
    return {
      kind: 'MODEL_CAPACITY_EXHAUSTED',
      retryable: true,
      cooldownAccount: false,
      resetDelayMs,
      reason: 'MODEL_CAPACITY_EXHAUSTED',
    }
  }

  return {
    kind: status === 429 ? 'RATE_LIMITED' : 'UNKNOWN',
    retryable: status === 429,
    cooldownAccount: false,
    resetDelayMs,
    reason: reasons[0] || '',
  }
}

// Axios 的错误响应也可能是流；只读取诊断所需的有界正文，释放失败连接后才能重试。
export const readAntigravityErrorBody = async (response, { signal, timeoutMs }) => {
  await readHttpErrorBody(response, { signal, timeoutMs })
  if (response) {
    response.data = parseAntigravityErrorBody(response.data)
  }
}
