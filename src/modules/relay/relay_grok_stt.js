import axios from 'axios'
import { config } from '../../../config/config.js'
import {
  acceptWebSocketEndpoint,
  encodeWsClientText,
  encodeWsClientBinary,
  encodeWsClientPong,
  encodeWsClientClose,
} from '../../common/gateway_ws_endpoint.js'
import { createWsFrameSniffer, parseWsClientMessage } from '../../common/gateway_ws_frame_sniffer.js'
import { connectWebSocketUpstream } from '../../common/gateway_ws_upstream.js'
import { authenticateApiKeyForUpgrade } from '../../common/gateway_ws_api_key_auth.js'
import {
  buildClientError,
  buildWebSocketClientError,
  toClientWebSocketEvent,
  writeHttpUpgradeError,
  writeUpstreamHttpUpgradeError,
} from '../../common/client_error_builder.js'
import { onClientDisconnect } from '../../common/client_disconnect.js'
import { logger } from '../../common/logger.js'
import { proxyResolver } from '../proxy/proxy_resolver.js'
import { grokScheduler } from './relay_grok_scheduler.js'
import { getGrokGatewayMessage } from './relay_grok_protocol.js'
import { grokAccountService } from '../account/account_grok_service.js'
import { apiKeyService } from '../apikey/apikey_service.js'
import { assertModelAccess } from './relay_model_access.js'
import { requestDetailService } from './relay_request_detail_service.js'
import { updateRateLimitCounters } from './relay_rate_limit_helper.js'
import {
  buildTokenUsagePayload,
  createRequestDetailMeta,
  normalizeOpenAITokenUsage,
} from './relay_request_detail_helper.js'

export const recordGrokSpeechUsage = async (req, keyData, account, data, streaming, result) => {
  await grokAccountService.updateAccountUsage(account.id).catch((error) => {
    logger.warn('Failed to update Grok speech last-used time', { error, accountId: account.id })
  })
  const model = streaming ? 'grok-stt-streaming' : 'grok-stt'
  const duration = data?.duration
  const validDuration = typeof duration === 'number' && Number.isFinite(duration) && duration >= 0
  const usage = data?.usage
  const hasTokens =
    usage && ['input_tokens', 'output_tokens'].some((key) => Number.isSafeInteger(usage[key]) && usage[key] >= 0)
  const meta = createRequestDetailMeta(req, {
    ...result,
    stream: streaming,
    requestBody: { model, transport: streaming ? 'websocket' : 'http' },
    billingUsage: validDuration ? { audio_input_seconds: duration } : null,
  })
  // DEC_20261111_193038 Missing upstream metering is captured without estimated charges.
  if (!validDuration && !hasTokens) {
    return requestDetailService.captureUnmeteredRequest(req, {
      apiKeyId: keyData.id,
      accountId: account.id,
      accountType: 'grok',
      result: { ...meta, model, errorCode: meta.errorCode ?? 'upstream_usage_missing' },
    })
  }
  const normalized = normalizeOpenAITokenUsage(usage ?? {})
  const settlement = await apiKeyService.recordUsage(
    keyData.id,
    buildTokenUsagePayload({ ...normalized, rawUsage: usage }),
    model,
    account.id,
    'grok',
    null,
    meta,
  )
  if (settlement && !settlement.duplicate && req?.rateLimitInfo) {
    await updateRateLimitCounters(req.rateLimitInfo, normalized, model, keyData.id, 'grok', settlement).catch(
      (error) => {
        logger.error('Failed to update Grok speech rate limit counters', { error, accountId: account.id })
      },
    )
  }
  return settlement
}

export const isGrokSpeechWebSocketPath = (path) => ['/grok/stt', '/grok/v1/stt'].includes(path)

const selectSpeechAccount = async (keyData, model) => {
  assertModelAccess(keyData, model)
  return grokScheduler.selectAccount(keyData, model, null, { requiredAuthType: 'apikey' })
}

export const buildGrokSpeechUrl = (account, parameters) => {
  const base = grokAccountService.getUpstreamBaseUrl(account).replace(/\/+$/, '').replace(/\/v1$/, '')
  const url = new URL(`${base}/v1/stt`)
  for (const [name, value] of parameters) {
    if (!['api_key', 'key', 'access_token'].includes(name.toLowerCase())) {
      url.searchParams.append(name, value)
    }
  }
  return url.href
}

export const handleGrokSpeechWebSocket = async (req, socket, head) => {
  req.requestStartedAt ??= Date.now()
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`)
  const controller = new AbortController()
  socket.once('close', () => controller.abort())
  const auth = await authenticateApiKeyForUpgrade(req, url, {
    requiredPermission: 'grok',
    onLeaseExpired: () => socket.destroy(),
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
  req.requestId = auth.requestId ?? req.requestId
  let endpoint = null
  let upstream = null
  let resolution = null
  let closed = false
  let terminal = null
  let metering = null
  let audioDone = false
  const finish = async (error = null) => {
    if (closed) {
      return
    }
    closed = true
    controller.abort()
    upstream?.destroy()
    try {
      if (account && endpoint) {
        await recordGrokSpeechUsage(req, auth.keyData, account, metering, true, {
          statusCode: error || terminal !== 'transcript.done' ? 502 : 200,
          protocolTerminal: terminal,
          errorCode: error || terminal !== 'transcript.done' ? 'upstream_stt_incomplete' : null,
        })
      }
    } catch (billingError) {
      logger.error('Grok STT metering failed', billingError)
    } finally {
      if (resolution) {
        proxyResolver.report(resolution.proxyId, resolution.contextKey, error)
      }
      await auth.release()
    }
  }
  const fail = (error) => {
    if (closed) {
      return
    }
    endpoint?.sendText(JSON.stringify(buildWebSocketClientError(error)))
    void finish(error)
    endpoint?.close(1011, 'upstream speech stream failed')
  }
  try {
    account = await selectSpeechAccount(auth.keyData, 'grok-stt-streaming')
    resolution = proxyResolver.resolveAgent(account, 'grok')
    const connection = await connectWebSocketUpstream({
      targetUrl: buildGrokSpeechUrl(account, url.searchParams),
      headers: { Authorization: `Bearer ${account.apiKey}` },
      agent: resolution.agent,
      signal: controller.signal,
    })
    upstream = connection.socket
    if (controller.signal.aborted) {
      await finish()
      return
    }
    req._crsUpstreamHeaders = connection.headers
    const write = (frame) => {
      if (!upstream.write(frame)) {
        socket.pause()
      }
    }
    endpoint = acceptWebSocketEndpoint(req, socket, head, {
      label: 'grok-stt',
      onBinaryMessage: (data) => {
        if (closed) {
          return
        }
        if (audioDone) {
          fail(Object.assign(new Error('Audio already ended'), { statusCode: 400 }))
          return
        }
        write(encodeWsClientBinary(data))
      },
      onTextMessage: (text) => {
        try {
          const event = parseWsClientMessage(text)
          if (!['audio.done', 'transcript.done'].includes(event.type) || audioDone) {
            throw Object.assign(new Error('Expected audio.done after binary audio'), { statusCode: 400 })
          }
          audioDone = true
          write(encodeWsClientText(text))
        } catch (error) {
          fail(error)
        }
      },
      onClose: () => {
        void finish()
      },
    })
    if (!endpoint) {
      await finish()
      return
    }
    const sniffer = createWsFrameSniffer({
      label: 'grok-stt',
      onTextMessage: (text) => {
        const event = JSON.parse(text)
        if (event.type === 'transcript.done') {
          terminal = event.type
          metering = event
        }
        if (event.type === 'error' || event.error) {
          terminal = 'error'
          endpoint.sendText(JSON.stringify(toClientWebSocketEvent(event, req.requestId)))
          void finish()
          endpoint.close(1011, 'upstream speech stream failed')
          return
        }
        if (!endpoint.sendText(text)) {
          upstream.pause()
        }
      },
      onPing: (data) => write(encodeWsClientPong(data)),
      onCloseFrame: (data) => {
        upstream.end(encodeWsClientClose(data))
        if (terminal !== 'transcript.done') {
          fail(new Error('Missing transcript.done'))
        } else {
          endpoint.close(1000)
          void finish()
        }
      },
      onParseError: fail,
    })
    upstream.on('data', sniffer.push)
    upstream.on('error', fail)
    upstream.on('close', () => {
      if (!closed) {
        if (terminal !== 'transcript.done') {
          fail(new Error('Missing transcript.done'))
        } else {
          endpoint.close(1000)
          void finish()
        }
      }
    })
    upstream.on('drain', () => socket.resume())
    socket.on('drain', () => upstream.resume())
    upstream.setTimeout(config.requestTimeout ?? 600000, () => fail(new Error('Speech stream timeout')))
    if (connection.head.length) {
      sniffer.push(connection.head)
    }
  } catch (error) {
    if (!endpoint && !socket.destroyed) {
      if (error.upstream) {
        writeUpstreamHttpUpgradeError(socket, { req, statusCode: error.statusCode })
      } else {
        writeHttpUpgradeError(socket, {
          req,
          statusCode: error.statusCode ?? 502,
          code: error.code ?? 'upstream_error',
          message: getGrokGatewayMessage(error),
        })
      }
    }
    await finish(error)
  }
}

export const relayGrokSpeechHttp = async (req, res) => {
  const account = await selectSpeechAccount(req.apiKey, 'grok-stt')
  const resolution = proxyResolver.resolveAgent(account, 'grok')
  const controller = new AbortController()
  const detach = onClientDisconnect(res, () => controller.abort(), 'Grok STT')
  try {
    const url = new URL(req.originalUrl, 'http://localhost')
    const response = await axios({
      method: 'POST',
      url: buildGrokSpeechUrl(account, url.searchParams),
      headers: { Authorization: `Bearer ${account.apiKey}`, 'Content-Type': req.headers['content-type'] },
      data: req.rawBody ?? req.body,
      signal: controller.signal,
      timeout: config.requestTimeout ?? 600000,
      validateStatus: () => true,
      ...(resolution.agent ? { httpAgent: resolution.agent, httpsAgent: resolution.agent, proxy: false } : {}),
    })
    proxyResolver.report(resolution.proxyId, resolution.contextKey, null)
    if (response.status >= 400) {
      const error = buildClientError({ statusCode: response.status, upstreamBody: response.data })
      return res.status(error.statusCode).json(error.body)
    }
    await recordGrokSpeechUsage(req, req.apiKey, account, response.data, false, {
      statusCode: response.status,
      protocolTerminal: 'transcript.done',
    })
    return res.status(response.status).json(response.data)
  } catch (error) {
    proxyResolver.report(resolution.proxyId, resolution.contextKey, error)
    logger.error('Grok speech HTTP request failed', { error, accountId: account.id })
    const clientError = buildClientError({
      statusCode: error.statusCode ?? error.response?.status ?? 502,
      upstreamBody: error.response?.data,
    })
    throw Object.assign(new Error(clientError.body.error.message), { statusCode: clientError.statusCode })
  } finally {
    detach()
  }
}
