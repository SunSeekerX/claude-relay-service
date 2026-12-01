import { IncrementalSSEParser } from './relay_sse_parser.js'

const MAX_ERROR_BODY_BYTES = 64 * 1024
const JSON_START_RE = /^\s*[{[]/
const SSE_LINE_START_RE = /^\s*(?:event:|data:|id:|retry:|:)/
const SSE_DATA_LINE_RE = /(?:^|\r\n|\n|\r)data:/

const tryParseJsonObject = (text) => {
  try {
    const parsed = JSON.parse(text)
    if (parsed !== null && typeof parsed === 'object') {
      return { ok: true, value: parsed }
    }
    return { ok: false, error: new Error('Upstream error JSON is not an object') }
  } catch (error) {
    return { ok: false, error }
  }
}

const tryParseSseJson = (text) => {
  try {
    const parser = new IncrementalSSEParser()
    const events = [...parser.feed(text), ...parser.finish()]
    const payload = events.find(
      (event) => event.type === 'data' && event.data !== null && typeof event.data === 'object',
    )
    if (!payload) {
      return { ok: false, error: new Error('Upstream error stream contains no JSON event') }
    }
    return { ok: true, value: payload.data }
  } catch (error) {
    return { ok: false, error }
  }
}

// DEC_20261201_172327 按正文形态优先解析并支持 SSE/JSON 互为回退，避免响应头不匹配丢失错误码
export const parseHttpErrorBody = (rawBody, contentType = '') => {
  if (typeof rawBody !== 'string') {
    return { data: rawBody, parseError: null }
  }
  const trimmed = rawBody.trim()
  if (!trimmed) {
    return { data: rawBody, parseError: null }
  }

  const isSseHeader = String(contentType || '')
    .toLowerCase()
    .includes('text/event-stream')
  const looksJson = JSON_START_RE.test(trimmed)
  const looksSse = SSE_LINE_START_RE.test(trimmed) || SSE_DATA_LINE_RE.test(rawBody)

  const attempts =
    looksJson && !looksSse
      ? [tryParseJsonObject, tryParseSseJson]
      : looksSse || isSseHeader
        ? [tryParseSseJson, tryParseJsonObject]
        : [tryParseJsonObject, tryParseSseJson]

  let firstError = null
  for (const attempt of attempts) {
    const result = attempt(rawBody)
    if (result.ok) {
      return { data: result.value, parseError: null }
    }
    if (!firstError) {
      firstError = result.error
    }
  }
  return { data: rawBody, parseError: firstError }
}

// Axios error bodies may be streams; bound collection and release the failed connection.
export const readHttpErrorBody = async (response, { signal, timeoutMs }) => {
  const stream = response?.data
  if (!stream || typeof stream.on !== 'function' || typeof stream.pipe !== 'function') {
    return
  }
  if (signal?.aborted) {
    stream.destroy()
    signal.throwIfAborted()
  }
  const chunks = []
  let bytes = 0
  await new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      stream.off('data', onData)
      stream.off('end', finish)
      stream.off('close', finish)
      stream.off('error', finish)
      stream.destroy()
      resolve()
    }
    const onData = (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      const remaining = MAX_ERROR_BODY_BYTES - bytes
      chunks.push(buffer.subarray(0, remaining))
      bytes += Math.min(buffer.length, remaining)
      if (bytes === MAX_ERROR_BODY_BYTES) {
        finish()
      }
    }
    const timer = setTimeout(finish, Math.max(1, Math.min(timeoutMs, 5000)))
    signal?.addEventListener('abort', finish, { once: true })
    stream.on('data', onData)
    stream.once('end', finish)
    stream.once('close', finish)
    stream.once('error', finish)
    if (stream.destroyed || stream.readableEnded) {
      finish()
    }
  })
  signal?.throwIfAborted()
  response.data = Buffer.concat(chunks).toString('utf8')
}
