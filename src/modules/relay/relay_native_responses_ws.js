import {
  acceptWebSocketEndpoint,
  encodeWsClientText,
  encodeWsClientPong,
  encodeWsClientClose,
} from '../../common/gateway_ws_endpoint.js'
import { createWsFrameSniffer, parseWsClientMessage } from '../../common/gateway_ws_frame_sniffer.js'
import { connectWebSocketUpstream } from '../../common/gateway_ws_upstream.js'
import { authenticateApiKeyForUpgrade } from '../../common/gateway_ws_api_key_auth.js'
import {
  buildWebSocketClientError,
  rewriteUpstreamWebSocketText,
  summarizeErrorForLog,
  writeHttpUpgradeError,
} from '../../common/client_error_builder.js'
import { logger } from '../../common/logger.js'
import { proxyResolver } from '../proxy/proxy_resolver.js'
import { createResponsesWsBilling } from './relay_responses_ws_billing.js'
import { assertModelAccess } from './relay_model_access.js'

export const handleNativeResponsesWebSocket = async (
  req,
  socket,
  head,
  {
    accountType,
    permission,
    label,
    selectAccount,
    validateAccount,
    buildConnection,
    gatewayMessage,
    onTerminal = null,
    mapMessage = (message) => message,
    maxActiveTurns = 64,
  },
) => {
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`)
  const auth = await authenticateApiKeyForUpgrade(req, url, {
    requiredPermission: permission,
    acquireConcurrency: false,
    skipRateLimit: true,
  })
  if (!auth.ok) {
    writeHttpUpgradeError(socket, {
      req,
      statusCode: auth.status,
      code: auth.code,
      message: auth.message,
    })
    return
  }
  let account = null
  let currentModel = null
  let upstream = null
  let resolution = null
  let closed = false
  let queue = Promise.resolve()
  let queuedBytes = 0
  let queuedCount = 0
  let endpoint = null
  const connectionAbort = new AbortController()
  const billing = createResponsesWsBilling({
    req,
    apiKeyData: auth.keyData,
    accountType,
    requiredPermission: permission,
    onLeaseExpired: () => endpoint.close(1011, 'concurrency lease expired'),
    maxActiveTurns,
    validateAccount: (model, keyData, options) => validateAccount(account, model, keyData, options),
    onTerminal: (event) => onTerminal?.(event, account),
  })
  const sendError = (error) => {
    endpoint.sendText(JSON.stringify(buildWebSocketClientError(error, gatewayMessage?.(error))))
  }
  const close = async (error = null, clientDisconnected = false) => {
    if (closed) {
      return
    }
    closed = true
    connectionAbort.abort()
    upstream?.destroy()
    try {
      await queue
      await billing.close({ clientDisconnected })
    } catch (closeError) {
      logger.error(`${label} WebSocket billing close failed`, closeError)
    } finally {
      if (resolution) {
        proxyResolver.report(resolution.proxyId, resolution.contextKey, error)
      }
      await auth.release()
    }
  }
  const closeUpstream = (error = null) => {
    if (closed) {
      return
    }
    const incomplete = billing.hasActiveTurns()
    if (error || incomplete) {
      sendError(
        error ??
          Object.assign(
            new Error(
              '上游连接在收到终止响应事件前提前关闭，请重试 / Upstream closed before a terminal response event.',
            ),
            {
              code: 'upstream_stream_incomplete',
            },
          ),
      )
    }
    close(error).catch((closeError) => logger.error(`${label} WebSocket close failed`, closeError))
    endpoint.close(error || incomplete ? 1011 : 1000, 'upstream closed')
  }
  const connect = async (model) => {
    account = await selectAccount(auth.keyData, model)
    const request = await buildConnection(account, req)
    resolution = proxyResolver.resolveAgent(account, accountType)
    const connection = await connectWebSocketUpstream({
      targetUrl: request.targetUrl,
      headers: request.headers,
      agent: resolution.agent,
      signal: connectionAbort.signal,
    })
    if (closed) {
      connection.socket.destroy()
      return
    }
    upstream = connection.socket
    billing.setAccount(account.id)
    req._crsUpstreamHeaders = connection.headers
    req._crsUpstreamRequestIdHeader = account.upstreamRequestIdHeader ?? account.extra?.upstreamRequestIdHeader ?? null
    const seqByStream = new Map()
    const filterPrivateAndRenumber = (rawText) => {
      let parsed
      try {
        parsed = JSON.parse(rawText)
      } catch {
        return rawText
      }
      const isArray = Array.isArray(parsed)
      const list = isArray ? parsed : [parsed]
      let changed = false
      const kept = []
      for (const item of list) {
        if (typeof item?.type === 'string' && item.type.startsWith('codex.')) {
          const streamKey = item.stream_id ?? null
          const state = seqByStream.get(streamKey) ?? { nextSeq: 0, dropped: 0 }
          state.dropped += 1
          seqByStream.set(streamKey, state)
          changed = true
          continue
        }
        const streamKey = item?.stream_id ?? null
        let state = seqByStream.get(streamKey)
        if (!state || item?.type === 'response.created') {
          state = { nextSeq: 0, dropped: 0 }
          seqByStream.set(streamKey, state)
        }
        if (state.dropped > 0 && Number.isInteger(item?.sequence_number)) {
          item.sequence_number = state.nextSeq
          changed = true
        }
        if (Number.isInteger(item?.sequence_number)) {
          state.nextSeq = item.sequence_number + 1
        }
        kept.push(item)
      }
      if (!changed) {
        return rawText
      }
      if (kept.length === 0) {
        return null
      }
      return JSON.stringify(isArray ? kept : kept[0])
    }
    const sniffer = createWsFrameSniffer({
      onTextMessage: (text) => {
        billing.ingestUpstreamText(text)
        const filteredText = filterPrivateAndRenumber(text)
        if (filteredText === null) {
          return
        }
        const clientText = rewriteUpstreamWebSocketText(
          filteredText,
          req.requestId ?? connection.headers['x-request-id'],
        )
        if (!endpoint.sendText(clientText)) {
          upstream.pause()
        }
      },
      onPing: (payload) => upstream.write(encodeWsClientPong(payload)),
      onParseError: (error) => closeUpstream(error),
      onCloseFrame: (payload) => {
        upstream.end(encodeWsClientClose(payload))
        closeUpstream()
      },
    })
    upstream.on('data', sniffer.push)
    upstream.on('error', closeUpstream)
    upstream.on('close', () => closeUpstream())
    upstream.on('drain', () => {
      if (!closed && queuedCount === 0) {
        socket.resume()
      }
    })
    socket.on('drain', () => upstream?.resume())
    if (connection.head.length) {
      sniffer.push(connection.head)
    }
  }
  endpoint = acceptWebSocketEndpoint(req, socket, head, {
    label,
    onTextMessage: (text) => {
      const bytes = Buffer.byteLength(text)
      if (queuedCount >= 64 || queuedBytes + bytes > 16 * 1024 * 1024) {
        sendError(
          Object.assign(new Error('Too many queued WebSocket requests'), {
            statusCode: 429,
            code: 'rate_limit_exceeded',
          }),
        )
        return
      }
      queuedBytes += bytes
      queuedCount += 1
      socket.pause()
      queue = queue
        .then(async () => {
          if (closed) {
            return
          }
          const message = parseWsClientMessage(text)
          const model = message.model ?? currentModel
          if (message.type !== 'response.create' || !model) {
            throw Object.assign(new Error('This endpoint requires response.create with model'), {
              statusCode: 400,
              code: 'invalid_request_error',
            })
          }
          assertModelAccess(auth.keyData, model)
          if (!upstream) {
            await connect(model)
          }
          if (closed) {
            return
          }
          const admission = await billing.beforeClientText(text)
          if (closed) {
            return
          }
          billing.ingestClientText(text)
          currentModel = model
          upstream.write(
            encodeWsClientText(JSON.stringify(mapMessage({ ...message, model: admission.upstreamModel }, account))),
          )
        })
        .catch((error) => {
          logger.error(`${label} WebSocket request failed`, {
            error: summarizeErrorForLog(error),
            accountId: account?.id,
          })
          if (!closed) {
            sendError(error)
          }
        })
        .finally(() => {
          queuedBytes -= bytes
          queuedCount -= 1
          if (!closed && queuedCount === 0 && !upstream?.writableNeedDrain) {
            socket.resume()
          }
        })
    },
    onClose: (_error, clientDisconnected) => {
      close(null, clientDisconnected).catch((error) => logger.error(`${label} WebSocket close failed`, error))
    },
  })
  if (!endpoint) {
    await auth.release()
  }
}
