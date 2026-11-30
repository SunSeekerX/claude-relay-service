import { parseRetryAfterMilliseconds } from '../../common/retry_after.js'
import { IncrementalSSEParser } from './relay_sse_parser.js'
import { readHttpErrorBody } from './relay_http_error_body.js'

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
  const details = body?.error?.details
  if (Array.isArray(details)) {
    for (const detail of details) {
      if (detail?.['@type'] !== 'type.googleapis.com/google.rpc.RetryInfo') {
        continue
      }
      const duration = /^(\d+)(?:\.(\d{1,9}))?s$/.exec(detail.retryDelay)
      if (duration) {
        const milliseconds = Math.ceil(Number(duration[1]) * 1000 + Number(`0.${duration[2] ?? '0'}`) * 1000)
        if (Number.isSafeInteger(milliseconds)) {
          return milliseconds
        }
      }
    }
  }
  return parseRetryAfterMilliseconds(response?.headers?.['retry-after'])
}

// Axios 的错误响应也可能是流；只读取诊断所需的有界正文，释放失败连接后才能重试。
export const readAntigravityErrorBody = async (response, { signal, timeoutMs }) => {
  await readHttpErrorBody(response, { signal, timeoutMs })
  if (response) {
    response.data = parseAntigravityErrorBody(response.data)
  }
}
