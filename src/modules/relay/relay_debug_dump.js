import path from 'node:path'
import { config } from '../../../config/config.js'
import { logger } from '../../common/logger.js'
import { getProjectRoot } from '../../common/project_paths.js'
import { safeRotatingAppend } from '../../common/safe_rotating_append.js'
import { maskSecret } from '../../common/token_mask.js'

export const REQUEST_DUMP_ENV = 'ANTHROPIC_DEBUG_REQUEST_DUMP'
export const REQUEST_DUMP_MAX_BYTES_ENV = 'ANTHROPIC_DEBUG_REQUEST_DUMP_MAX_BYTES'
export const REQUEST_DUMP_FILENAME = 'anthropic-requests-dump.jsonl'

export const RESPONSE_DUMP_ENV = 'ANTHROPIC_DEBUG_RESPONSE_DUMP'
export const RESPONSE_DUMP_MAX_BYTES_ENV = 'ANTHROPIC_DEBUG_RESPONSE_DUMP_MAX_BYTES'
export const RESPONSE_DUMP_FILENAME = 'anthropic-responses-dump.jsonl'

export const UPSTREAM_REQUEST_DUMP_ENV = 'ANTIGRAVITY_DEBUG_UPSTREAM_REQUEST_DUMP'
export const UPSTREAM_REQUEST_DUMP_MAX_BYTES_ENV = 'ANTIGRAVITY_DEBUG_UPSTREAM_REQUEST_DUMP_MAX_BYTES'
export const UPSTREAM_REQUEST_DUMP_FILENAME = 'antigravity-upstream-requests-dump.jsonl'

export const UPSTREAM_RESPONSE_DUMP_ENV = 'ANTIGRAVITY_DEBUG_UPSTREAM_RESPONSE_DUMP'
export const UPSTREAM_RESPONSE_DUMP_MAX_BYTES_ENV = 'ANTIGRAVITY_DEBUG_UPSTREAM_RESPONSE_DUMP_MAX_BYTES'
export const UPSTREAM_RESPONSE_DUMP_FILENAME = 'antigravity-upstream-responses-dump.jsonl'

const SENSITIVE_REQUEST_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'cookie',
  'set-cookie',
  'x-forwarded-for',
  'x-real-ip',
])

const createJsonlDumper = ({ getSetting, filename, errorPrefix, warnMessage, silentError = false }) => {
  const safeJsonStringify = (payload, maxBytes) => {
    let json
    try {
      json = JSON.stringify(payload)
    } catch (e) {
      return JSON.stringify({
        type: `${errorPrefix}_error`,
        error: 'JSON.stringify_failed',
        message: e?.message || String(e),
      })
    }

    const totalBytes = Buffer.byteLength(json, 'utf8')
    if (totalBytes <= maxBytes) {
      return json
    }

    const truncated = Buffer.from(json, 'utf8').subarray(0, maxBytes).toString('utf8')
    return JSON.stringify({
      type: `${errorPrefix}_truncated`,
      maxBytes,
      originalBytes: totalBytes,
      partialJson: truncated,
    })
  }

  return async (record, requestId = null, overrideSilent = silentError) => {
    const setting = getSetting()
    if (!setting?.enabled) {
      return
    }
    const maxBytes = setting.maxBytes || 2 * 1024 * 1024
    const targetFile = path.join(getProjectRoot(), filename)
    const line = `${safeJsonStringify(record, maxBytes)}\n`
    try {
      await safeRotatingAppend(targetFile, line)
    } catch (e) {
      if (!overrideSilent) {
        logger.warn(warnMessage, {
          filename: targetFile,
          requestId: requestId || null,
          error: e?.message || String(e),
        })
      }
    }
  }
}

const sanitizeRequestHeaders = (headers) => {
  const out = {}
  for (const [k, v] of Object.entries(headers || {})) {
    const key = k.toLowerCase()
    out[key] = SENSITIVE_REQUEST_HEADERS.has(key)
      ? maskSecret(v, { minLength: 8, head: 4, tail: 4, ellipsis: '...', preserveNullish: true })
      : v
  }
  return out
}

const summarizeAnthropicResponseBody = (body) => {
  const content = Array.isArray(body?.content) ? body.content : []
  const toolUses = content.filter((b) => b && b.type === 'tool_use')
  const texts = content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')

  return {
    id: body?.id || null,
    model: body?.model || null,
    stop_reason: body?.stop_reason || null,
    usage: body?.usage || null,
    content_blocks: content.map((b) => (b ? b.type : null)).filter(Boolean),
    tool_use_names: toolUses.map((b) => b.name).filter(Boolean),
    text_preview: texts ? texts.slice(0, 800) : '',
  }
}

const appendAnthropicRequest = createJsonlDumper({
  getSetting: () => config.debugDump?.anthropicRequest,
  filename: REQUEST_DUMP_FILENAME,
  errorPrefix: 'anthropic_request_dump',
  warnMessage: 'Failed to dump Anthropic request',
})

const appendAnthropicResponse = createJsonlDumper({
  getSetting: () => config.debugDump?.anthropicResponse,
  filename: RESPONSE_DUMP_FILENAME,
  errorPrefix: 'anthropic_response_dump',
  warnMessage: 'Failed to dump Anthropic response',
})

const appendAntigravityUpstreamRequest = createJsonlDumper({
  getSetting: () => config.debugDump?.antigravityUpstreamRequest,
  filename: UPSTREAM_REQUEST_DUMP_FILENAME,
  errorPrefix: 'antigravity_upstream_dump',
  warnMessage: 'Failed to dump Antigravity upstream request',
})

const appendAntigravityUpstreamResponse = createJsonlDumper({
  getSetting: () => config.debugDump?.antigravityUpstreamResponse,
  filename: UPSTREAM_RESPONSE_DUMP_FILENAME,
  errorPrefix: 'antigravity_upstream_response_dump',
  warnMessage: 'Failed to dump Antigravity stream summary',
})

export const dumpAnthropicMessagesRequest = async (req, meta = {}) => {
  await appendAnthropicRequest(
    {
      ts: new Date().toISOString(),
      requestId: req?.requestId || null,
      method: req?.method || null,
      url: req?.originalUrl || req?.url || null,
      ip: req?.ip || null,
      meta,
      headers: sanitizeRequestHeaders(req?.headers || {}),
      body: req?.body || null,
    },
    req?.requestId,
  )
}

const dumpAnthropicResponse = async (req, responseInfo, meta = {}) => {
  await appendAnthropicResponse(
    {
      ts: new Date().toISOString(),
      requestId: req?.requestId || null,
      url: req?.originalUrl || req?.url || null,
      meta,
      response: responseInfo,
    },
    req?.requestId,
  )
}

export const dumpAnthropicNonStreamResponse = async (req, statusCode, body, meta = {}) =>
  dumpAnthropicResponse(
    req,
    { kind: 'non-stream', statusCode, summary: summarizeAnthropicResponseBody(body), body },
    meta,
  )

export const dumpAnthropicStreamSummary = async (req, summary, meta = {}) =>
  dumpAnthropicResponse(req, { kind: 'stream', summary }, meta)

export const dumpAntigravityUpstreamRequest = async (requestInfo) => {
  const rawAuth = requestInfo?.headers?.Authorization || requestInfo?.headers?.authorization
  const authorization = (() => {
    if (!rawAuth) {
      return null
    }
    const value = String(rawAuth)
    const match = value.match(/^Bearer\s+(.+)$/i)
    const token = match ? match[1] : value
    return `Bearer ${maskSecret(token, { minLength: 10, head: 3, tail: 4, ellipsis: '...' })}`
  })()

  await appendAntigravityUpstreamRequest(
    {
      ts: new Date().toISOString(),
      type: 'antigravity_upstream_request',
      requestId: requestInfo?.requestId || null,
      model: requestInfo?.model || null,
      stream: Boolean(requestInfo?.stream),
      url: requestInfo?.url || null,
      baseUrl: requestInfo?.baseUrl || null,
      params: requestInfo?.params || null,
      headers: requestInfo?.headers
        ? {
            Host: requestInfo.headers.Host || requestInfo.headers.host || null,
            'User-Agent': requestInfo.headers['User-Agent'] || requestInfo.headers['user-agent'] || null,
            Authorization: authorization,
          }
        : null,
      envelope: requestInfo?.envelope || null,
    },
    requestInfo?.requestId,
  )
}

export const dumpAntigravityStreamEvent = async (eventInfo) => {
  await appendAntigravityUpstreamResponse(
    {
      ts: new Date().toISOString(),
      type: 'antigravity_stream_event',
      requestId: eventInfo?.requestId || null,
      eventIndex: eventInfo?.eventIndex || null,
      eventType: eventInfo?.eventType || null,
      data: eventInfo?.data || null,
    },
    eventInfo?.requestId,
    true,
  )
}

export const dumpAntigravityStreamSummary = async (summaryInfo) => {
  await appendAntigravityUpstreamResponse(
    {
      ts: new Date().toISOString(),
      type: 'antigravity_stream_summary',
      requestId: summaryInfo?.requestId || null,
      model: summaryInfo?.model || null,
      totalEvents: summaryInfo?.totalEvents || 0,
      finishReason: summaryInfo?.finishReason || null,
      hasThinking: summaryInfo?.hasThinking || false,
      hasToolCalls: summaryInfo?.hasToolCalls || false,
      toolCallNames: summaryInfo?.toolCallNames || [],
      usage: summaryInfo?.usage || null,
      error: summaryInfo?.error || null,
      textPreview: summaryInfo?.textPreview || null,
    },
    summaryInfo?.requestId,
    false,
  )
}
