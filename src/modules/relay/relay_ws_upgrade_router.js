import crypto from 'node:crypto'
import { env } from '../../../config/env.js'
import { logger } from '../../common/logger.js'
import { writeHttpUpgradeError } from '../../common/client_error_builder.js'
import { proxyWebSocketUpgrade } from '../../common/gateway_websocket_upgrade_proxy.js'
import { authenticateApiKeyForUpgrade } from '../../common/gateway_ws_api_key_auth.js'
import { modelPromoService, PROMO_SNAPSHOT } from '../pricing/pricing_model_promo_service.js'
import * as openaiAccountService from '../account/account_openai_service.js'
import { apiKeyService } from '../apikey/apikey_service.js'
import { proxyResolver } from '../proxy/proxy_resolver.js'
import { isAzureResponsesWebSocketPath, handleAzureResponsesWebSocket } from './relay_azure_openai_ws.js'
import { isGrokSpeechWebSocketPath, handleGrokSpeechWebSocket } from './relay_grok_stt.js'
import { isGrokResponsesWebSocketPath, handleGrokResponsesWebSocket } from './relay_grok_responses_ws.js'
import { getResponsesBridgeProvider } from './relay_responses_contract.js'
import { createResponsesWsBilling } from './relay_responses_ws_billing.js'
import { unifiedOpenAIScheduler } from './relay_unified_openai_scheduler.js'
import { createRequestDetailMeta } from './relay_request_detail_helper.js'
import { updateRateLimitCounters } from './relay_rate_limit_helper.js'
import * as codexRealtime from './relay_codex_realtime.js'
import * as codexResponsesWs from './relay_codex_responses_ws.js'
import * as codexResponsesWsBridge from './relay_codex_responses_ws_bridge.js'
import { assertModelAccess, createWsModelAccessGuard } from './relay_model_access.js'

const writeSocketError = (socket, req, status, message, code = null) => {
  writeHttpUpgradeError(socket, { req, statusCode: status, code, message })
}

// Codex Realtime / Responses WS 升级路由：
// 鉴权硬门 + 并发续租 + 上游 usage 嗅探计费 + 握手超时主动释放
export const handleWebSocketUpgrade = async (req, socket, head) => {
  req.requestStartedAt ??= Date.now()
  req[PROMO_SNAPSHOT] = modelPromoService.capture(req.requestStartedAt)
  let releaseAuth = async () => {}
  try {
    const host = req.headers.host || 'localhost'
    const url = new URL(req.url || '/', `http://${host}`)
    const pathname = url.pathname || ''
    if (isGrokSpeechWebSocketPath(pathname)) {
      await handleGrokSpeechWebSocket(req, socket, head)
      return
    }
    if (isAzureResponsesWebSocketPath(pathname)) {
      await handleAzureResponsesWebSocket(req, socket, head)
      return
    }
    if (isGrokResponsesWebSocketPath(pathname)) {
      await handleGrokResponsesWebSocket(req, socket, head)
      return
    }
    const isResponsesWs = codexResponsesWs.isResponsesWebSocketPath(pathname)
    const isRealtimeWs = codexRealtime.isRealtimeWebSocketPath(pathname)

    if (!isRealtimeWs && !isResponsesWs) {
      writeSocketError(
        socket,
        req,
        404,
        `WebSocket 路径不存在 (${pathname}) / WebSocket route ${pathname} not found.`,
        'route_not_found',
      )
      return
    }

    const wsKind = isResponsesWs ? 'ResponsesWS' : 'RealtimeWS'

    // 租约到期强制断连：避免停续租后槽位蒸发、在线 WS 突破并发上限
    let forceCloseSocket = null
    const auth = await authenticateApiKeyForUpgrade(req, url, {
      requiredPermission: 'openai',
      acquireConcurrency: !isResponsesWs,
      skipRateLimit: isResponsesWs,
      // 与 codexRealtimeCall TTL(2h) 对齐，避免 5 分钟后槽位蒸发
      maxLifetimeMinutes: parseInt(env.CONCURRENCY_WS_MAX_LIFETIME_MINUTES, 10) || 120,
      onLeaseExpired: () => {
        logger.warn(`[${wsKind}] concurrency lease lifetime exceeded, force close`)
        try {
          if (typeof forceCloseSocket === 'function') {
            forceCloseSocket()
          } else {
            socket.destroy()
          }
        } catch (e) {
          console.error(e)
        }
      },
    })
    releaseAuth = auth.release || releaseAuth
    if (!auth.ok) {
      await releaseAuth()
      writeSocketError(socket, req, auth.status || 401, auth.message || '认证失败 / Unauthorized.', auth.code)
      return
    }
    const apiKeyData = auth.keyData
    if (isResponsesWs && (apiKeyData._relayRoute || getResponsesBridgeProvider(pathname))) {
      const { handleNamedResponsesWebSocket } = await import('./relay_routing_websocket.js')
      await handleNamedResponsesWebSocket(req, socket, head, { releaseAuth, keyData: apiKeyData })
      return
    }

    const callId = isRealtimeWs ? codexRealtime.extractCallIdFromWsRequest(pathname, url.searchParams) : null
    const sessionId =
      req.headers['session-id'] || req.headers['session_id'] || url.searchParams.get('session_id') || null
    // query/header 可能已带 model（握手阶段尽早用于选号）
    const handshakeModel =
      url.searchParams.get('model') || req.headers['x-model'] || req.headers['openai-model'] || null
    try {
      assertModelAccess(apiKeyData, handshakeModel)
    } catch (error) {
      await releaseAuth()
      writeSocketError(socket, req, error.statusCode || 403, error.message, error.code || 'model_not_allowed')
      return
    }
    const validateWsModel = createWsModelAccessGuard(apiKeyData, handshakeModel)

    // Responses WS：env 强制 http_bridge 时可先于选号进入（bridge 内按首包 model 懒选号）
    if (isResponsesWs) {
      const envOnlyMode = codexResponsesWsBridge.resolveResponsesWsMode({})
      if (envOnlyMode === 'http_bridge') {
        logger.info(`[ResponsesWS] mode=http_bridge(env) key=${apiKeyData.id}`)
        await codexResponsesWsBridge.handleResponsesWebSocketHttpBridge(req, socket, head, {
          apiKeyData,
          releaseAuth,
          initialModel: handshakeModel,
        })
        return
      }
      // 默认 passthrough 且握手无 model：延迟选号，等首帧 response.create
      if (!handshakeModel && !callId && envOnlyMode !== 'http_bridge') {
        logger.info(`[ResponsesWS] mode=lazy-passthrough(no handshake model) key=${apiKeyData.id}`)
        const wsBilling = createResponsesWsBilling({
          req,
          apiKeyData,
          onLeaseExpired: () => socket.destroy(),
        })
        const usageAcc = wsBilling
        const finalizeBilling = async (outcome) => {
          await wsBilling.close(outcome)
          const snap = usageAcc.snapshot()
          const event = snap.cyberPolicyEvent ?? snap.lastErrorEvent
          if (event && codexResponsesWsBridge.isSessionCyberPolicyBlock(event)) {
            req._crsCyberPolicyBlocked = true
          }
        }
        await codexResponsesWsBridge.handleResponsesWebSocketLazyPassthrough(req, socket, head, {
          apiKeyData,
          releaseAuth: async (outcome) => {
            try {
              await finalizeBilling(outcome)
            } catch (e) {
              console.error(e)
            }
            await releaseAuth()
          },
          sessionId,
          beforeClientText: wsBilling.beforeClientText,
          onUpstreamTextMessage: (text) => {
            try {
              // 仅上游帧可入账 usage
              if (typeof usageAcc.ingestUpstreamText === 'function') {
                usageAcc.ingestUpstreamText(text)
              } else {
                usageAcc.ingestText(text)
              }
            } catch (e) {
              console.error(e)
            }
          },
          onClientTextMessage: (text) => {
            try {
              // 客户端只采 response.create 档位，禁止伪造 usage
              // DEC_20260906_011816
              if (typeof usageAcc.ingestClientText === 'function') {
                usageAcc.ingestClientText(text)
              }
            } catch (e) {
              console.error(e)
            }
          },
          hasActiveTurns: wsBilling.hasActiveTurns,
          onUpgrade: ({ accountId, selfBilled = false } = {}) => {
            wsBilling.setAccount(accountId, selfBilled, (model, keyData, options) =>
              unifiedOpenAIScheduler.assertAccountForWebSocket(
                keyData,
                accountId,
                model,
                apiKeyData.openaiAccountId,
                options,
              ),
            )
            // http_bridge 内 runOneTurn 已 recordUsage；外层不可再兜底记 request_count
          },
        })
        return
      }
    }

    let accessToken
    let accountId
    let account
    let boundModel = handshakeModel
    try {
      if (callId) {
        const binding = await codexRealtime.getRealtimeCallBinding(callId)
        if (!binding || !binding.accountId) {
          await releaseAuth()
          writeSocketError(
            socket,
            req,
            404,
            'Realtime 会话不存在或已过期 / Realtime call not found or expired.',
            'realtime_call_not_found',
          )
          return
        }
        if (!binding.apiKeyId || binding.apiKeyId !== apiKeyData.id) {
          logger.security(
            `[${wsKind}] call_id hijack blocked callId=${callId} key=${apiKeyData.id} owner=${binding.apiKeyId || '-'}`,
          )
          await releaseAuth()
          writeSocketError(
            socket,
            req,
            403,
            '该 Realtime 会话不属于当前 API Key / Realtime call does not belong to this API key.',
            'realtime_call_forbidden',
          )
          return
        }
        ;({ accountId } = binding)
        boundModel = binding.model || boundModel
        account = await openaiAccountService.getAccount(accountId)
        if (!account) {
          throw new Error(`Bound realtime account ${accountId} not found`)
        }
        if (openaiAccountService.isTokenExpired(account) && account.refreshToken) {
          await openaiAccountService.refreshAccountToken(accountId)
          account = await openaiAccountService.getAccount(accountId)
        }
        accessToken = openaiAccountService.decrypt(account.accessToken)
      } else {
        const selected = await unifiedOpenAIScheduler.selectAccountForApiKey(
          apiKeyData,
          sessionId ? crypto.createHash('sha256').update(String(sessionId)).digest('hex') : null,
          // Responses/Realtime 握手尽量带 model，避免共享池选到不支持模型的账户
          boundModel,
          { deferGroupAdmission: isResponsesWs },
        )
        ;({ accountId } = selected)
        if (selected.accountType && selected.accountType !== 'openai') {
          throw new Error(`${wsKind} requires OpenAI OAuth account`)
        }
        account = await openaiAccountService.getAccount(accountId)
        if (!account) {
          throw new Error('OpenAI account not found')
        }
        if (openaiAccountService.isTokenExpired(account) && account.refreshToken) {
          await openaiAccountService.refreshAccountToken(accountId)
          account = await openaiAccountService.getAccount(accountId)
        }
        accessToken = selected.accessToken || openaiAccountService.decrypt(account.accessToken)
      }

      if (!accessToken) {
        throw new Error(`Failed to resolve OpenAI accessToken for ${wsKind}`)
      }
    } catch (selectError) {
      console.error(selectError)
      await releaseAuth()
      writeSocketError(
        socket,
        req,
        503,
        '当前无可用上游账户，请稍后重试 / No available upstream accounts, please retry later.',
        'service_unavailable',
      )
      return
    }

    // 选号后才能读账户级 responsesWsMode（此前空对象导致账户配置永远无效）
    if (isResponsesWs) {
      const wsMode = codexResponsesWsBridge.resolveResponsesWsMode({ account })
      if (wsMode === 'http_bridge') {
        logger.info(`[ResponsesWS] mode=http_bridge(account) key=${apiKeyData.id} account=${accountId}`)
        await codexResponsesWsBridge.handleResponsesWebSocketHttpBridge(req, socket, head, {
          apiKeyData,
          releaseAuth,
          preselectedAccount: account,
          preselectedAccountId: accountId,
        })
        return
      }
    }

    const proxyResolution = proxyResolver.resolveAgent(account, 'codex')
    const isChatGptOAuth = Boolean(
      account?.accountId || account?.chatgptUserId || pathname.includes('/backend-api/'),
    )
    const targetUrl = isResponsesWs
      ? codexResponsesWs.resolveResponsesUpstreamWebSocketUrl({
          pathname,
          search: url.search || '',
          isChatGptOAuth,
        })
      : codexRealtime.resolveUpstreamWebSocketUrl({
          pathname,
          search: url.search || '',
          callId,
          isChatGptOAuth,
        })

    const headers = isResponsesWs
      ? codexResponsesWs.buildResponsesWebsocketUpstreamHeaders({
          accessToken,
          account,
          accountId,
          clientHeaders: req.headers,
        })
      : {
          authorization: `Bearer ${accessToken}`,
          'chatgpt-account-id': account?.accountId || account?.chatgptUserId || accountId,
          originator: req.headers.originator || codexResponsesWs.CODEX_ORIGINATOR,
          'session-id': req.headers['session-id'] || sessionId,
          'thread-id': req.headers['thread-id'],
          'user-agent': req.headers['user-agent'] || codexResponsesWs.CODEX_USER_AGENT,
          'openai-alpha': req.headers['openai-alpha'] || 'quicksilver=v2',
        }

    // usage 嗅探 + 时长兜底计费（仅 101 升级成功后的会话可计费）
    // Responses WS 同样嗅探；无 token 事件时按时长兜底（与 Realtime 一致）
    const wsBilling = isResponsesWs
      ? createResponsesWsBilling({
          req,
          apiKeyData,
          initialModel: boundModel,
          onLeaseExpired: () => socket.destroy(),
        })
      : null
    wsBilling?.setAccount(accountId, false, (model, keyData, options) =>
      unifiedOpenAIScheduler.assertAccountForWebSocket(
        keyData,
        accountId,
        model,
        apiKeyData.openaiAccountId,
        options,
      ),
    )
    const usageAcc = wsBilling ?? codexRealtime.createRealtimeUsageAccumulator()
    const startedAt = Date.now()
    let billed = false
    let upgradedOk = false

    const finalizeBilling = async (clientDisconnected) => {
      if (billed) {
        return
      }
      billed = true
      // 握手失败/超时/拒绝：不计费
      if (!upgradedOk) {
        logger.info(
          `[${wsKind}] skip billing (upgrade not established) key=${apiKeyData.id} callId=${callId || '-'}`,
        )
        return
      }
      try {
        if (wsBilling) {
          await wsBilling.close({ clientDisconnected })
          return
        }
        const snap = usageAcc.snapshot()
        const durationMs = Math.max(0, Date.now() - startedAt)
        const durationSec = durationMs / 1000
        const model =
          snap.lastModel ||
          boundModel ||
          url.searchParams.get('model') ||
          (isResponsesWs ? 'gpt-5' : 'gpt-realtime')

        const cyberEvent = snap.cyberPolicyEvent || snap.lastErrorEvent
        if (
          isResponsesWs &&
          cyberEvent &&
          typeof codexResponsesWsBridge.isSessionCyberPolicyBlock === 'function' &&
          codexResponsesWsBridge.isSessionCyberPolicyBlock(cyberEvent)
        ) {
          logger.warn(`[${wsKind}] cyber policy hit on passthrough key=${apiKeyData.id} account=${accountId}`)
          req._crsCyberPolicyBlocked = true
        }

        const tierUsages = Array.isArray(snap.tierUsages) && snap.tierUsages.length > 0 ? snap.tierUsages : null
        let billedInputTokens = 0
        let billedOutputTokens = 0
        let billedCacheReadTokens = 0
        let billedEvents = 0
        if (tierUsages) {
          for (const tierUsage of tierUsages) {
            const cacheRead = Math.max(0, Number(tierUsage.cache_read_input_tokens) || 0)
            const cacheCreate = Math.max(0, Number(tierUsage.cache_creation_input_tokens) || 0)
            const totalInput = Math.max(0, Number(tierUsage.input_tokens) || 0)
            const usagePayload = {
              input_tokens: Math.max(0, totalInput - cacheRead),
              output_tokens: Math.max(0, Number(tierUsage.output_tokens) || 0),
              cache_read_input_tokens: cacheRead,
              cache_creation_input_tokens: cacheCreate,
            }
            if (
              usagePayload.input_tokens <= 0 &&
              usagePayload.output_tokens <= 0 &&
              usagePayload.cache_read_input_tokens <= 0 &&
              usagePayload.cache_creation_input_tokens <= 0
            ) {
              continue
            }
            billedInputTokens += usagePayload.input_tokens
            billedOutputTokens += usagePayload.output_tokens
            billedCacheReadTokens += usagePayload.cache_read_input_tokens
            billedEvents += Number(tierUsage.eventCount) || 0
            const tierModel = tierUsage.lastModel || model
            const settlement = await apiKeyService.recordUsage(
              apiKeyData.id,
              usagePayload,
              tierModel,
              accountId,
              'openai',
              tierUsage.serviceTier || null,
              createRequestDetailMeta(req, {
                stream: true,
                statusCode: 101,
                billingUsage: usagePayload,
                requestBody: {
                  callId: callId || null,
                  path: pathname,
                  durationMs,
                  usageEvents: tierUsage.eventCount || snap.eventCount,
                  wsKind,
                  serviceTier: tierUsage.serviceTier || null,
                },
              }),
            )
            if (settlement && !settlement.duplicate && req.rateLimitInfo) {
              await updateRateLimitCounters(
                req.rateLimitInfo,
                {
                  inputTokens: usagePayload.input_tokens,
                  outputTokens: usagePayload.output_tokens,
                  cacheCreateTokens: usagePayload.cache_creation_input_tokens,
                  cacheReadTokens: usagePayload.cache_read_input_tokens,
                },
                tierModel,
                apiKeyData.id,
                'openai',
                settlement,
              ).catch((error) => logger.error(`[${wsKind}] rate limit update failed`, { error, accountId }))
            }
          }
        } else if (durationSec >= 1) {
          // 无 token usage 时按时长兜底（仅已成功升级的会话）
          const usagePayload = {
            input_tokens: 0,
            output_tokens: 0,
            audio_input_seconds: isResponsesWs ? 0 : durationSec,
            ...(isResponsesWs ? { request_count: 1 } : {}),
          }
          const settlement = await apiKeyService.recordUsage(
            apiKeyData.id,
            usagePayload,
            model,
            accountId,
            'openai',
            null,
            createRequestDetailMeta(req, {
              stream: true,
              statusCode: 101,
              billingUsage: usagePayload,
              requestBody: {
                callId: callId || null,
                path: pathname,
                durationMs,
                usageEvents: snap.eventCount,
                wsKind,
              },
            }),
          )
          if (settlement && !settlement.duplicate && req.rateLimitInfo) {
            await updateRateLimitCounters(
              req.rateLimitInfo,
              { inputTokens: 0, outputTokens: 0 },
              model,
              apiKeyData.id,
              'openai',
              settlement,
            ).catch((error) => logger.error(`[${wsKind}] rate limit update failed`, { error, accountId }))
          }
        } else {
          logger.info(
            `[${wsKind}] skip billing (no usage, short session) key=${apiKeyData.id} callId=${callId || '-'} durationMs=${durationMs}`,
          )
          return
        }

        try {
          if (typeof openaiAccountService.updateAccountUsage === 'function') {
            const tokenTotal = billedInputTokens + billedOutputTokens
            if (tokenTotal > 0) {
              await openaiAccountService.updateAccountUsage(accountId, tokenTotal)
            }
          }
        } catch (accountUsageError) {
          console.error(accountUsageError)
        }

        logger.info(
          `[${wsKind}] billed key=${apiKeyData.id} account=${accountId} model=${model} events=${billedEvents || snap.eventCount} durationMs=${durationMs} tokensIn=${billedInputTokens} tokensOut=${billedOutputTokens} cacheRead=${billedCacheReadTokens}`,
        )
      } catch (billError) {
        console.error(billError)
        logger.error(`[${wsKind}] billing failed: ${billError.message}`)
      }
    }

    const releaseOnce = (() => {
      let done = false
      return async (err = null, clientDisconnected = false) => {
        if (done) {
          return
        }
        done = true
        try {
          await finalizeBilling(clientDisconnected)
        } catch (e) {
          console.error(e)
        }
        try {
          proxyResolver.report(proxyResolution.proxyId, proxyResolution.contextKey, err)
        } catch (reportError) {
          console.error(reportError)
        }
        await releaseAuth()
      }
    })()

    logger.info(
      `[${wsKind}] proxy upgrade ${pathname} callId=${callId || '-'} key=${apiKeyData.id} -> ${targetUrl}`,
    )

    forceCloseSocket = () => {
      try {
        socket.destroy()
      } catch (_) {
        /* ignore */
      }
    }

    proxyWebSocketUpgrade(req, socket, head, {
      targetUrl,
      headers,
      agent: proxyResolution.agent || null,
      handshakeTimeoutMs: 30000,
      // 禁止协商压缩扩展：压缩帧 RSV1 会导致 usage 嗅探失败并误按时长计费
      stripExtensions: true,
      validateClientFrames: isResponsesWs,
      beforeClientText: wsBilling?.beforeClientText ?? null,
      onUpgrade: (upRes) => {
        upgradedOk = true
        // 原生 WS 101 响应头挂 req，供 request detail 上游 ID
        if (req && typeof req === 'object' && upRes && upRes.headers) {
          req._crsUpstreamHeaders = upRes.headers
          req._crsUpstreamRequestIdHeader =
            account?.upstreamRequestIdHeader || account?.extra?.upstreamRequestIdHeader || null
        }
      },
      onUpstreamTextMessage: (text) => {
        try {
          if (typeof usageAcc.ingestUpstreamText === 'function') {
            usageAcc.ingestUpstreamText(text)
          } else {
            usageAcc.ingestText(text)
          }
        } catch (e) {
          console.error(e)
        }
      },
      onClientToUpstreamText: (text) => {
        if (isResponsesWs) {
          validateWsModel(text)
        }
        try {
          // 客户端只采 response.create 档位，禁止伪造 usage
          // DEC_20260906_011816
          if (typeof usageAcc.ingestClientText === 'function') {
            usageAcc.ingestClientText(text)
          }
        } catch (e) {
          console.error(e)
        }
        try {
          if (typeof codexResponsesWsBridge.rewriteClientWsTextForUpstream === 'function') {
            return codexResponsesWsBridge.rewriteClientWsTextForUpstream(text, wsBilling?.modelForStream)
          }
        } catch (e) {
          console.error(e)
        }
        return text
      },
      onClose: (err, clientDisconnected) => {
        // DEC_20260905_194420 passthrough 路径补记会话级 cyber policy
        try {
          const snap = usageAcc.snapshot()
          const cyberEvent = snap.cyberPolicyEvent || snap.lastErrorEvent
          if (
            cyberEvent &&
            typeof codexResponsesWsBridge.isSessionCyberPolicyBlock === 'function' &&
            codexResponsesWsBridge.isSessionCyberPolicyBlock(cyberEvent)
          ) {
            logger.warn(`[${wsKind}] cyber policy hit on passthrough key=${apiKeyData.id} account=${accountId}`)
            req._crsCyberPolicyBlocked = true
          }
        } catch (e) {
          console.error(e)
        }
        releaseOnce(err, clientDisconnected).catch((e) => console.error(e))
      },
    })
  } catch (error) {
    console.error(error)
    logger.error('[CodexWS] upgrade failed:', error.message)
    try {
      await releaseAuth()
    } catch (releaseError) {
      console.error(releaseError)
    }
    writeSocketError(
      socket,
      req,
      500,
      'WebSocket 服务内部异常，请稍后重试 / Internal server error during WebSocket setup.',
      'internal_server_error',
    )
  }
}

export const attachRealtimeWebSocketProxy = (server) => {
  if (!server) {
    return
  }
  server.on('upgrade', handleWebSocketUpgrade)
}
