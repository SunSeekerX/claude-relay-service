import crypto from 'node:crypto'
import { hasStreamContent } from './relay_sse_parser.js'
import { logger } from '../../common/logger.js'
import { parseWsClientMessage } from '../../common/gateway_ws_frame_sniffer.js'
import * as wsAuth from '../../common/gateway_ws_api_key_auth.js'
import { updateRateLimitCounters } from './relay_rate_limit_helper.js'
import { apiKeyService } from '../apikey/apikey_service.js'
import { groupCostInput } from '../account/account_group_policy.js'
import { hasGrokChargeDetails } from '../pricing/pricing_grok_tool_pricing.js'
import * as openaiAccountService from '../account/account_openai_service.js'
import { createRealtimeUsageAccumulator } from './relay_codex_realtime.js'
import { assertModelAccess } from './relay_model_access.js'
import { lastResponsesEffortUpdate, rejectResponsesBackground } from './relay_responses_configuration.js'
import { modelPromoService, PROMO_SNAPSHOT } from '../pricing/pricing_model_promo_service.js'
import { requireBillingModel } from './relay_pricing_admission.js'
import { opsBuffer } from './relay_ops_metrics.js'
import {
  ResponsesStreamState,
  hasReportedTokenUsage,
  isResponsesTerminalEvent,
} from './relay_responses_stream_state.js'
import {
  normalizeOpenAITokenUsage,
  resolveOpenAIServiceTier,
  buildTokenUsagePayload,
  createRequestDetailMeta,
} from './relay_request_detail_helper.js'
import { requestDetailService } from './relay_request_detail_service.js'

export const createResponsesWsBilling = ({
  req,
  apiKeyData,
  accountType = 'openai',
  requiredPermission = 'openai',
  initialModel = null,
  onLeaseExpired = null,
  validateAccount = null,
  onTerminal = null,
  maxActiveTurns = 64,
}) => {
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`)
  let accountId = null
  let accountValidator = validateAccount
  let selfBilled = false
  let pending = Promise.resolve()
  let billingError = null
  let closing = false
  const turnsByStream = new Map()
  const modelsByStream = new Map()
  const acceptedModelsByStream = new Map()
  const responseContexts = new Map()

  const acceptedSteers = new Map()
  const reserveSteeringSuccessor = (parent, reuseLease) => {
    const turns = turnsByStream.get(parent.streamId) ?? []
    if (turns.some((turn) => !turn.responseId)) {
      return
    }
    const startedAt = Date.now()
    const successor = {
      ...parent,
      responseId: null,
      firstTokenMs: null,
      reportedTier: null,
      startedAt,
      [PROMO_SNAPSHOT]: modelPromoService.capture(startedAt),
      transferred: false,
      terminal: false,
      steeringParentId: parent.responseId,
    }
    if (reuseLease) {
      let released = false
      const { release } = parent
      parent.release = async () => {
        if (!released) {
          released = true
          await release()
        }
      }
      successor.release = parent.release
      parent.transferred = true
    } else {
      successor.release = async () => {}
      pending = pending
        .then(async () => {
          const auth = await wsAuth.validateWsApiKey(req, url, requiredPermission)
          if (!auth.ok) {
            throw Object.assign(new Error(auth.message), { statusCode: auth.status })
          }
          const lease = await wsAuth.acquireWsTurnConcurrency(auth.keyData, { onLeaseExpired })
          if (!lease.ok) {
            throw Object.assign(new Error(lease.message), { statusCode: lease.status })
          }
          successor.release = lease.release
          successor.keyData = auth.keyData
          auth.keyData.groupCostInput = parent.keyData.groupCostInput
          try {
            await accountValidator?.(parent.model, auth.keyData)
          } catch (error) {
            await lease.release()
            throw error
          }
        })
        .catch((error) => {
          billingError = error
          onLeaseExpired?.()
        })
    }
    turns.push(successor)
    turnsByStream.set(parent.streamId, turns)
  }

  const recordTurn = async (entry, event) => {
    if (selfBilled || !accountId) {
      return
    }
    const turns = turnsByStream.get(entry.streamId) ?? []
    let index = turns.findIndex((turn) => (entry.responseId ? turn.responseId === entry.responseId : !turn.responseId))
    if (index === -1 && entry.responseId) {
      index = turns.findIndex((turn) => !turn.responseId)
    }
    const turn = index >= 0 ? turns.splice(index, 1)[0] : null
    if (turns.length === 0) {
      turnsByStream.delete(entry.streamId)
    }
    const inheritedModel = turns.at(-1)?.model ?? acceptedModelsByStream.get(entry.streamId) ?? initialModel
    if (inheritedModel) {
      modelsByStream.set(entry.streamId, inheritedModel)
    }
    const state = new ResponsesStreamState({ model: entry.model })
    state.observe(event)
    const result = state.finish()
    const upstreamServiceTier = state.serviceTier ?? event?.service_tier ?? turn?.reportedTier
    const serviceTier = resolveOpenAIServiceTier(upstreamServiceTier, entry.serviceTier ?? turn?.serviceTier)
    const requestId = entry.responseId ?? crypto.randomUUID()
    const started = turn?.startedAt ?? Date.now()
    let charged
    const meta = createRequestDetailMeta(req, {
      ...result,
      requestId,
      upstreamResponseId: entry.responseId,
      protocolTerminal: state.terminalType,
      clientInterrupted: state.incompleteReason === 'interrupted',
      requestStartedAt: started,
      [PROMO_SNAPSHOT]: turn?.[PROMO_SNAPSHOT],
      firstTokenMs: turn?.firstTokenMs,
      timings: { afterBodyFirstTokenMs: turn?.firstTokenMs },
      groupCostHoldGroupId: turn?.keyData?.groupCostHoldGroupId ?? null,
      groupCostHoldMeta: turn?.keyData?.groupCostHoldMeta ?? null,
      stream: true,
      billingDedupId: crypto.createHash('sha256').update([apiKeyData.id, accountId, requestId].join(':')).digest('hex'),
      throwOnBillingFailure: true,
      billingModel: turn?.billingModel,
      requestedServiceTier: turn?.serviceTier,
      upstreamServiceTier,
      requestBody: {
        model: entry.model,
        stream_id: entry.streamId,
        transport: 'websocket',
        ...(turn?.configEffort
          ? { input: [{ type: 'configuration_update', reasoning: { effort: turn.configEffort } }] }
          : turn?.effort
            ? { reasoning: { effort: turn.effort } }
            : {}),
      },
    })
    try {
      try {
        await onTerminal?.(event, entry)
      } catch (error) {
        logger.error('Failed to update WebSocket upstream account state', { error, accountId })
      }
      if (entry.warmup) {
        return
      }
      const reportedTokens = hasReportedTokenUsage(entry.rawUsage)
      const reportedGrokCost = accountType === 'grok' && hasGrokChargeDetails(entry.rawUsage)
      if (!reportedTokens && !reportedGrokCost) {
        await requestDetailService.captureUnmeteredRequest(req, {
          apiKeyId: apiKeyData.id,
          accountId,
          accountType,
          result: { ...meta, model: entry.model },
        })
        return
      }
      if (!reportedTokens) {
        meta.errorCode = meta.errorCode ?? 'token_usage_missing'
        meta.errorMessage = meta.errorMessage ?? 'Upstream reported charges without token usage'
      }
      const usage = normalizeOpenAITokenUsage(entry.rawUsage)
      const costs = await apiKeyService.recordUsage(
        apiKeyData.id,
        buildTokenUsagePayload({ ...usage, rawUsage: entry.rawUsage }),
        entry.model,
        accountId,
        accountType,
        serviceTier,
        meta,
      )
      charged = costs?.ratedCost
      if (turn?.keyData) {
        turn.keyData.groupCostHoldGroupId = null
        turn.keyData.groupCostHoldMeta = null
      }
      if (!costs?.duplicate) {
        if (turn?.rateLimitInfo) {
          await updateRateLimitCounters(
            turn.rateLimitInfo,
            usage,
            entry.model,
            apiKeyData.id,
            accountType,
            costs,
          ).catch((error) => logger.error('Failed to update WebSocket rate limit counters', { error, accountId }))
        }
        if (accountType === 'openai') {
          await openaiAccountService
            .updateAccountUsage(accountId, usage.totalInputTokens + usage.outputTokens)
            .catch((error) => {
              logger.error('Failed to update WebSocket account usage', { error, accountId })
            })
        }
      }
      if (turn?.transferred && !closing) {
        const auth = await wsAuth.validateWsApiKey(req, url, requiredPermission)
        if (!auth.ok) {
          onLeaseExpired?.()
          throw Object.assign(new Error(auth.message), { statusCode: auth.status, code: auth.code })
        }
        Object.assign(turn.keyData, auth.keyData, {
          groupRpmGroupId: null,
          groupCostHoldGroupId: null,
          groupCostHoldMeta: null,
        })
        try {
          await accountValidator?.(entry.model, turn.keyData)
        } catch (error) {
          onLeaseExpired?.()
          throw error
        }
      }
    } finally {
      if (!entry.warmup) {
        opsBuffer.observe({
          transport: 'ws',
          stream: true,
          model: entry.model,
          platform: accountType,
          account: accountId,
          requestId,
          upstreamRequestId: meta.upstreamRequestId,
          upstreamResponseId: meta.upstreamResponseId,
          interrupted: meta.clientInterrupted,
          keyId: apiKeyData.id,
          route: apiKeyData._relayRoute?.code ?? '默认',
          status: result.statusCode,
          requestedServiceTier: turn?.serviceTier,
          upstreamServiceTier,
          serviceTier: charged === undefined ? null : serviceTier,
          errorMessage: result.errorMessage,
          code: result.errorCode,
          terminal: state.terminalType,
          hasUsage: hasReportedTokenUsage(entry.rawUsage),
          durationMs: Date.now() - started,
          firstTokenMs: turn?.firstTokenMs,
          inputTokens: entry.rawUsage?.input_tokens,
          outputTokens: entry.rawUsage?.output_tokens,
          cost: charged,
        })
      }
      if (turn && !turn.transferred) {
        await turn.release()
      }
    }
  }

  const accumulator = createRealtimeUsageAccumulator({
    terminalOnly: true,
    retainUsage: false,
    onUsage: (entry, event) => {
      pending = pending
        .then(() => recordTurn(entry, event))
        .catch((error) => {
          billingError = error
          logger.error('Responses WebSocket turn billing failed', {
            error,
            accountId,
            responseId: entry.responseId,
          })
        })
    },
  })

  const flush = async () => {
    await pending
    if (billingError) {
      throw Object.assign(new Error('WebSocket billing unavailable'), {
        statusCode: 503,
        code: 'billing_unavailable',
      })
    }
  }

  const beforeClientText = async (text) => {
    if (closing) {
      throw Object.assign(new Error('WebSocket closed'), { statusCode: 503 })
    }
    const message = parseWsClientMessage(text)
    const startedAt = Date.now()
    const promoSnapshot = modelPromoService.capture(startedAt)
    if (!['response.create', 'response.append', 'response.steer'].includes(message.type)) {
      return
    }
    rejectResponsesBackground(message)
    rejectResponsesBackground(message.response)
    await flush()
    if (accumulator.snapshot().cyberPolicyEvent) {
      throw Object.assign(new Error('Session blocked by cyber policy; start a new session'), {
        statusCode: 403,
        code: 'session_blocked_by_cyber_policy',
      })
    }
    const auth = await wsAuth.validateWsApiKey(req, url, requiredPermission)
    if (!auth.ok) {
      throw Object.assign(new Error(auth.message), { statusCode: auth.status, code: auth.code })
    }
    const steering = message.type === 'response.steer'
    const parent = steering ? responseContexts.get(message.previous_response_id) : null
    if (steering && !parent) {
      throw Object.assign(new Error('Response not found on this connection'), {
        statusCode: 400,
        code: 'response_not_found',
      })
    }
    const streamId = steering ? parent.streamId : (message.stream_id ?? message.response?.stream_id ?? null)
    if (streamId !== null && (typeof streamId !== 'string' || !/^[A-Za-z0-9_.-]{1,256}$/.test(streamId))) {
      throw Object.assign(new Error('Invalid stream_id'), {
        statusCode: 400,
        code: 'invalid_stream_id',
      })
    }
    if (['grok', 'azure-openai'].includes(accountType) && (streamId !== null || steering)) {
      throw Object.assign(new Error('Unsupported Grok WebSocket event'), {
        statusCode: 400,
        code: 'invalid_request_error',
      })
    }
    if (
      streamId !== null &&
      !modelsByStream.has(streamId) &&
      [...modelsByStream.keys()].filter((key) => key !== null).length >= 32
    ) {
      throw Object.assign(new Error('WebSocket stream limit reached'), {
        statusCode: 400,
        code: 'websocket_stream_limit_reached',
      })
    }
    const model = steering
      ? parent.model
      : (message.response?.model ?? message.model ?? modelsByStream.get(streamId) ?? initialModel)
    let upstreamModel = model
    assertModelAccess(auth.keyData, model)
    const cachedModel = acceptedModelsByStream.get(streamId) ?? initialModel
    const inheritsModel = !steering && message.model === undefined && message.response?.model === undefined
    if (inheritsModel && !cachedModel) {
      throw Object.assign(new Error('Specify model until the first response.created event'), {
        statusCode: 400,
        code: 'invalid_request_error',
      })
    }
    const possibleInheritedModels = inheritsModel
      ? new Set([
          cachedModel,
          ...(turnsByStream.get(streamId) ?? []).filter((turn) => !turn.terminal).map((turn) => turn.model),
        ])
      : new Set()
    for (const candidate of possibleInheritedModels) {
      assertModelAccess(auth.keyData, candidate)
    }
    if (steering) {
      requireBillingModel(parent.billingModel ?? model, { serviceTier: parent.serviceTier })
      await accountValidator?.(model, auth.keyData, { deferGroupAdmission: true })
    }
    if (!steering) {
      if ([...turnsByStream.values()].reduce((count, turns) => count + turns.length, 0) >= maxActiveTurns) {
        throw Object.assign(new Error('Too many pending WebSocket turns'), {
          statusCode: 429,
          code: 'rate_limit_exceeded',
        })
      }
      const warmup = message.generate === false || message.response?.generate === false
      // 预热请求（generate=false）不计入正式请求次数限流（对齐 http_bridge 与官方 Codex 握手行为）
      const rateLimit =
        !warmup && typeof wsAuth.checkWsRateLimit === 'function'
          ? await wsAuth.checkWsRateLimit(auth.keyData, model)
          : { ok: true, rateLimitInfo: null }
      if (!rateLimit.ok) {
        throw Object.assign(new Error(rateLimit.message), { statusCode: rateLimit.status, code: rateLimit.code })
      }
      const source = message.response ?? message
      const serviceTier = source.service_tier ?? message.service_tier
      auth.keyData.groupCostInput = groupCostInput(source, text.length, model, auth.keyData.serviceRates)
      let billingModel
      const lease = await wsAuth.acquireWsTurnConcurrency(auth.keyData, {
        onLeaseExpired,
        acquireConcurrency: !warmup,
      })
      if (!lease.ok) {
        throw Object.assign(new Error(lease.message), {
          statusCode: lease.status,
          code: lease.code,
        })
      }
      try {
        for (const candidate of possibleInheritedModels) {
          if (candidate !== model) {
            await accountValidator?.(candidate, auth.keyData, { deferGroupAdmission: true })
          }
        }
        upstreamModel = (await accountValidator?.(model, auth.keyData, { deferGroupAdmission: warmup })) ?? model
        if (!warmup) {
          billingModel = requireBillingModel(upstreamModel, { serviceTier, aliases: [model] })
        }
        if (closing) {
          throw Object.assign(new Error('WebSocket closed'), { statusCode: 503 })
        }
      } catch (error) {
        await lease.release()
        throw error
      }
      const turns = turnsByStream.get(streamId) ?? []
      const previous = responseContexts.get(source.previous_response_id)
      const configEffort =
        lastResponsesEffortUpdate(source.input) ??
        (previous && previous.model === model && previous.streamId === streamId ? previous.configEffort : undefined)
      turns.push({
        startedAt,
        [PROMO_SNAPSHOT]: promoSnapshot,
        configEffort,
        effort: source.reasoning?.effort,
        release: lease.release,
        responseId: null,
        model,
        streamId,
        transferred: false,
        terminal: false,
        warmup,
        billingModel,
        serviceTier,
        rateLimitInfo: rateLimit.rateLimitInfo,
        keyData: auth.keyData,
      })
      turnsByStream.set(streamId, turns)
    }
    modelsByStream.set(streamId, model)
    return { model, upstreamModel }
  }

  const ingestUpstreamText = (text) => {
    const parsed = JSON.parse(text)
    for (const event of Array.isArray(parsed) ? parsed : [parsed]) {
      const streamId = event.stream_id ?? null
      const turns = turnsByStream.get(streamId) ?? []
      const parentId = event.steer?.previous_response_id
      const parent = responseContexts.get(parentId)
      if (event.type === 'response.steer.accepted' && parent && event.steer?.id) {
        acceptedSteers.set(event.steer.id, parentId)
        while (acceptedSteers.size > 128) {
          acceptedSteers.delete(acceptedSteers.keys().next().value)
        }
        if (parent.terminal && !parent.requiresInput) {
          reserveSteeringSuccessor(parent, turns.includes(parent))
        }
      }
      if (['response.steer.pending', 'response.steer.failed'].includes(event.type) && parentId) {
        acceptedSteers.delete(event.steer.id)
        if (event.type === 'response.steer.pending' || ![...acceptedSteers.values()].includes(parentId)) {
          const index = turns.findIndex((turn) => !turn.responseId && turn.steeringParentId === parentId)
          if (index >= 0) {
            const [successor] = turns.splice(index, 1)
            if (parent) {
              parent.transferred = false
            }
            pending = pending
              .then(() => successor.release())
              .catch((error) => {
                billingError = error
              })
          }
        }
      }
      if (event.type === 'response.created') {
        const turn = turns.find((item) => !item.responseId)
        if (turn) {
          turn.responseId = event.response.id
          turn.reportedTier = event.response.service_tier ?? event.service_tier
          acceptedModelsByStream.set(streamId, turn.model)
          responseContexts.set(turn.responseId, turn)
          while (responseContexts.size > 128) {
            responseContexts.delete(responseContexts.keys().next().value)
          }
        }
      }
      if (hasStreamContent(event)) {
        const turn = responseContexts.get(event.response_id) ?? turns.find((item) => !item.terminal)
        if (turn && !Number.isFinite(turn.firstTokenMs)) {
          turn.firstTokenMs = Date.now() - turn.startedAt
        }
      }
      if (isResponsesTerminalEvent(event.type)) {
        const turn = event.response?.id
          ? responseContexts.get(event.response.id)
          : turns.find((item) => !item.responseId)
        if (turn) {
          turn.terminal = true
          turn.requiresInput = event.response?.output?.some((item) =>
            ['function_call', 'custom_tool_call', 'mcp_approval_request'].includes(item.type),
          )
        }
      }
      const turn = responseContexts.get(event.response?.id)
      const steered = event.type === 'response.incomplete' && event.response?.incomplete_details?.reason === 'steered'
      const queued =
        event.type === 'response.completed' &&
        !turn?.requiresInput &&
        [...acceptedSteers.values()].includes(event.response?.id)
      if ((steered || queued) && turn && turns.includes(turn) && !turn.transferred) {
        reserveSteeringSuccessor(turn, true)
      }
    }
    accumulator.ingestUpstreamText(text)
  }

  const close = async ({ clientDisconnected = false } = {}) => {
    closing = true
    try {
      await flush()
    } finally {
      for (const turns of turnsByStream.values()) {
        for (const turn of turns) {
          try {
            if (!turn.warmup) {
              const requestId = turn.responseId ?? crypto.randomUUID()
              const statusCode = clientDisconnected ? 499 : 502
              const errorCode = clientDisconnected ? 'client_disconnected' : 'upstream_stream_incomplete'
              opsBuffer.observe({
                transport: 'ws',
                stream: true,
                platform: accountType,
                account: accountId,
                model: turn.model,
                keyId: apiKeyData.id,
                requestId,
                upstreamResponseId: turn.responseId,
                route: apiKeyData._relayRoute?.code ?? '默认',
                durationMs: Date.now() - turn.startedAt,
                firstTokenMs: turn.firstTokenMs,
                status: statusCode,
                code: errorCode,
                disconnected: clientDisconnected,
                terminal: clientDisconnected ? null : 'response.failed',
                requestedServiceTier: turn.serviceTier,
                upstreamServiceTier: turn.reportedTier,
              })
              await requestDetailService.captureUnmeteredRequest(req, {
                apiKeyId: apiKeyData.id,
                accountId,
                accountType,
                result: {
                  requestId,
                  upstreamResponseId: turn.responseId,
                  requestStartedAt: turn.startedAt,
                  firstTokenMs: turn.firstTokenMs,
                  timings: { afterBodyFirstTokenMs: turn.firstTokenMs },
                  requestedServiceTier: turn.serviceTier,
                  upstreamServiceTier: turn.reportedTier,
                  model: turn.model,
                  statusCode,
                  stream: true,
                  errorCode,
                  errorMessage: clientDisconnected
                    ? 'Client disconnected'
                    : 'WebSocket closed before a terminal response event',
                },
              })
            }
          } catch (error) {
            logger.error('Failed to capture unfinished WebSocket turn', { error, accountId })
          } finally {
            if (!turn.transferred) {
              await turn.release().catch((error) => logger.error('Failed to release WebSocket turn', error))
            }
          }
        }
      }
      turnsByStream.clear()
    }
  }

  return {
    beforeClientText,
    modelForStream: (streamId) => modelsByStream.get(streamId) ?? initialModel,
    ingestClientText: (text) => {
      const message = parseWsClientMessage(text)
      const source = message.response ?? message
      const streamId = message.stream_id ?? source.stream_id ?? null
      accumulator.ingestClientText(
        JSON.stringify({
          ...message,
          ...source,
          model: modelsByStream.get(streamId) ?? initialModel,
          stream_id: streamId,
        }),
      )
    },
    ingestUpstreamText,
    snapshot: accumulator.snapshot,
    flush,
    close,
    hasActiveTurns: () => [...turnsByStream.values()].some((turns) => turns.some((turn) => !turn.terminal)),
    setAccount: (id, billed = false, validator = accountValidator) => {
      accountId = id
      selfBilled = billed
      accountValidator = validator
    },
  }
}
