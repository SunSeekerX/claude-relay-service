import { Readable } from 'node:stream'
import { readHttpErrorBody } from './relay_http_error_body.js'

const objectItem = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

export const isResponsesToolContextError = (status, error) => {
  const detail = error?.error ?? error?.response?.error ?? error
  const message = typeof detail === 'string' ? detail : detail?.message
  if (status !== 400 || typeof message !== 'string') {
    return false
  }
  const lower = message.toLowerCase()
  return (
    (lower.includes('function_call_output') &&
      lower.includes('call_id') &&
      (lower.includes('require') || lower.includes('missing'))) ||
    lower.includes('no tool call found for function call output')
  )
}

export const normalizeNamedToolNotifications = (body) => {
  if (!Array.isArray(body?.input)) {
    return { body, changed: false }
  }
  let changed = false
  const input = body.input.map((item) => {
    if (
      !objectItem(item) ||
      item.type !== 'function_call_output' ||
      (item.call_id !== undefined &&
        item.call_id !== null &&
        (typeof item.call_id !== 'string' || item.call_id.trim() !== '')) ||
      typeof item.name !== 'string' ||
      !item.name.trim() ||
      ('namespace' in item && typeof item.namespace !== 'string')
    ) {
      return item
    }
    if (typeof item.output !== 'string' && !Array.isArray(item.output)) {
      return item
    }
    if (
      Array.isArray(item.output) &&
      !item.output.every((part) => objectItem(part) && ['input_text', 'input_image', 'input_file'].includes(part.type))
    ) {
      return item
    }
    const origin = JSON.stringify({ name: item.name, ...(item.namespace ? { namespace: item.namespace } : {}) })
    changed = true
    return {
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: `[tool notification ${origin}]` },
        ...(Array.isArray(item.output) ? item.output : [{ type: 'input_text', text: item.output }]),
      ],
    }
  })
  return { body: changed ? { ...body, input } : body, changed }
}

export const requireResponsesCallId = (item) => {
  if (typeof item.call_id === 'string' && item.call_id.trim()) {
    return item.call_id
  }
  throw Object.assign(new Error(`${item.type} requires its original call_id on this provider bridge`), {
    statusCode: 400,
    code: 'invalid_tool_call',
  })
}
// Native request first; only a definitive HTTP rejection permits one semantic conversion.
export const sendResponsesWithToolRecovery = async ({ body, send, signal, timeoutMs, isClientGone }) => {
  const deadline = Date.now() + timeoutMs
  const response = await send(body, timeoutMs)
  if (
    response.status !== 400 ||
    signal?.aborted ||
    isClientGone?.() ||
    String(response.headers?.['x-should-retry'] ?? '').toLowerCase() === 'false'
  ) {
    return response
  }
  const normalized = normalizeNamedToolNotifications(body)
  if (!normalized.changed) {
    return response
  }
  const streamed = typeof response.data?.pipe === 'function'
  await readHttpErrorBody(response, { signal, timeoutMs: deadline - Date.now() })
  let error = response.data
  if (typeof error === 'string') {
    try {
      error = JSON.parse(error)
    } catch {
      /* Preserve the original rejection. */
    }
  }
  const remaining = deadline - Date.now()
  if (isResponsesToolContextError(response.status, error) && remaining > 0 && !isClientGone?.()) {
    signal?.throwIfAborted()
    return send(normalized.body, remaining)
  }
  if (streamed) {
    response.data = Readable.from([response.data])
  }
  return response
}
