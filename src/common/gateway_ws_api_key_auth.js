import { apiKeyService } from '../modules/apikey/apikey_service.js'
import { redis } from '../infra/redis.js'
import { RedisKeys } from '../infra/redis_key.js'
import { RedisLua } from '../infra/redis_lua.js'
import { logger } from './logger.js'
import { ClientValidator } from './validator_client_validator.js'
import { balanceLedger } from '../modules/payment/payment_balance_ledger.js'
import * as groupPolicy from '../modules/account/account_group_policy.js'
import crypto from 'node:crypto'
import { env } from '../../config/env.js'
import { getDefaultRouteFormat, ROUTE_PROVIDERS } from '../modules/relay/relay_routing_contract.js'
import { resolveRequestRoute, applyRouteBinding } from '../modules/relay/relay_routing_service.js'
import { getResponsesBridgeProvider } from '../modules/relay/relay_responses_contract.js'
import { formatApiKeyAuthError, ensureBilingualMessage } from './client_error_builder.js'
import { apiKeySelfRenewalSettingsService } from '../modules/apikey/apikey_self_renewal_settings_service.js'
// WebSocket / HTTP Upgrade 鉴权：对齐 authenticateApiKey 的硬门（无 Express 排队）
// - validateApiKey.valid
// - 客户端限制
// - 服务权限
// - 预付费余额 / 日总额度
// - 并发槽 + 租约续期（长连接必须续租，否则 300s 后槽位过期可被突破）

export const extractBearerOrQueryKey = (req, url) => {
  const authHeader = req.headers.authorization || req.headers.Authorization || ''
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim()
    if (token) {
      return token
    }
  }
  if (url && url.searchParams) {
    return url.searchParams.get('api_key') || url.searchParams.get('key') || url.searchParams.get('access_token') || ''
  }
  return ''
}

const fail = (status, message, code = null) => ({
  ok: false,
  status,
  message,
  code,
  keyData: null,
  requestId: null,
  leaseSeconds: null,
  release: async () => {},
})

const resolveLeaseSeconds = () => {
  if (typeof redis._getConcurrencyConfig === 'function') {
    const cfg = redis._getConcurrencyConfig()
    return Math.max(Number(cfg?.leaseSeconds) || 300, 30)
  }
  return 300
}

const resolveRenewIntervalSeconds = (leaseSeconds) => {
  if (typeof redis._getConcurrencyConfig === 'function') {
    const cfg = redis._getConcurrencyConfig()
    let renew = Number(cfg?.renewIntervalSeconds)
    if (!Number.isFinite(renew)) {
      renew = 30
    }
    if (renew <= 0) {
      return 0
    }
    const maxSafe = Math.max(leaseSeconds - 5, 15)
    return Math.min(Math.max(renew, 15), maxSafe)
  }
  return Math.min(30, Math.max(leaseSeconds - 5, 15))
}

/**
 * 为已占用的并发槽启动续租；返回 stop() 在连接结束时调用
 * Realtime 默认最长 2 小时（与 call 绑定 TTL 对齐），可用 env 覆盖
 */
export const startConcurrencyLeaseRenewal = ({
  apiKeyId,
  requestId,
  leaseSeconds,
  maxLifetimeMinutes = null,
  label = 'ws',
  onLeaseExpired = null,
} = {}) => {
  if (!apiKeyId || !requestId || !leaseSeconds) {
    return () => {}
  }

  const renewIntervalSeconds = resolveRenewIntervalSeconds(leaseSeconds)
  if (renewIntervalSeconds <= 0) {
    return () => {}
  }

  const renewIntervalMs = Math.max(renewIntervalSeconds * 1000, 15000)
  const lifetimeMinutes =
    maxLifetimeMinutes !== null ? maxLifetimeMinutes : parseInt(env.CONCURRENCY_WS_MAX_LIFETIME_MINUTES, 10) || 120
  const maxRefreshCount = Math.max(1, Math.ceil((lifetimeMinutes * 60 * 1000) / renewIntervalMs))
  let refreshCount = 0
  let stopped = false

  const timer = setInterval(() => {
    if (stopped) {
      return
    }
    refreshCount += 1
    if (refreshCount > maxRefreshCount) {
      logger.warn(`[${label}] concurrency lease refresh exceeded max=${maxRefreshCount} key=${apiKeyId}, force expire`)
      stopped = true
      clearInterval(timer)
      // 必须断连+释放槽：仅停续租会导致 Redis 槽蒸发后在线连接突破并发上限
      if (typeof onLeaseExpired === 'function') {
        try {
          onLeaseExpired()
        } catch (error) {
          console.error(error)
        }
      }
      return
    }
    redis.refreshConcurrencyLease(apiKeyId, requestId, leaseSeconds).catch((error) => {
      console.error(error)
      logger.error(`[${label}] refreshConcurrencyLease failed key=${apiKeyId}:`, error)
    })
  }, renewIntervalMs)

  if (typeof timer.unref === 'function') {
    timer.unref()
  }

  return () => {
    if (stopped) {
      return
    }
    stopped = true
    clearInterval(timer)
  }
}

/**
 * @param {import('http').IncomingMessage} req
 * @param {URL} url
 * @param {{ requiredPermission?: string, maxLifetimeMinutes?: number }} [opts]
 */
const isClaudeFamilyModel = (model) => typeof model === 'string' && model.toLowerCase().includes('claude')

// WebSocket 窗口限流与周 Claude 费用校验（对齐 HTTP authenticateApiKey）
export const checkWsRateLimit = async (keyData, model = '') => {
  if (!keyData?.id) {
    return { ok: true, rateLimitInfo: null }
  }
  const isPrepaid = keyData.billingMode === 'prepaid'
  const weeklyOpusCostLimit = Number(keyData.weeklyOpusCostLimit) || 0
  if (!isPrepaid && weeklyOpusCostLimit > 0 && isClaudeFamilyModel(model)) {
    const weeklyOpusCost = Number(keyData.weeklyOpusCost) || 0
    if (weeklyOpusCost >= weeklyOpusCostLimit) {
      return fail(
        402,
        `已达到 Claude 每周费用限制 ($${weeklyOpusCostLimit}) / Weekly Claude cost limit ($${weeklyOpusCostLimit}) exceeded.`,
        'weekly_opus_cost_limit_exceeded',
      )
    }
  }

  const rateLimitWindow = Number(keyData.rateLimitWindow) || 0
  const rateLimitRequests = Number(keyData.rateLimitRequests) || 0
  const tokenLimit = Number(keyData.tokenLimit) || 0
  const rateLimitCost = Number(keyData.rateLimitCost) || 0
  if (rateLimitWindow <= 0 || (rateLimitRequests <= 0 && tokenLimit <= 0 && rateLimitCost <= 0)) {
    return { ok: true, rateLimitInfo: null }
  }

  const client = redis.getClient()
  if (!client) {
    return { ok: true, rateLimitInfo: null }
  }
  const windowDuration = rateLimitWindow * 60 * 1000
  const windowStartKey = RedisKeys.rateLimit.windowStart(keyData.id)
  const requestCountKey = RedisKeys.rateLimit.requests(keyData.id)
  const tokenCountKey = RedisKeys.rateLimit.tokens(keyData.id)
  const costCountKey = RedisKeys.rateLimit.cost(keyData.id)
  const now = Date.now()

  const args = [
    windowStartKey,
    requestCountKey,
    tokenCountKey,
    costCountKey,
    String(now),
    String(windowDuration),
    String(rateLimitRequests),
    String(tokenLimit),
    String(rateLimitCost),
  ]
  const raw =
    typeof client.crsRateLimitCheckAndIncr === 'function'
      ? await client.crsRateLimitCheckAndIncr(...args)
      : await client.eval(RedisLua.rateLimit.checkAndIncr, 4, ...args)
  const status = Number(raw?.[0] ?? 0)
  const windowStart = Number(raw?.[1] ?? now)
  const currentRequests = Number(raw?.[2] ?? 0)
  const currentTokens = Number(raw?.[3] ?? 0)
  const currentCost = Number(raw?.[4] ?? 0)

  if (status === 1) {
    return fail(
      429,
      `已超出请求频率限制 (${rateLimitRequests}/${rateLimitWindow}分钟) / Rate limit exceeded (${rateLimitRequests} requests per ${rateLimitWindow} minutes).`,
      'rate_limit_exceeded',
    )
  }
  if (status === 2) {
    return fail(
      429,
      `已超出 Token 频率限制 (${tokenLimit}/${rateLimitWindow}分钟) / Token rate limit exceeded.`,
      'token_rate_limit_exceeded',
    )
  }
  if (status === 3) {
    return fail(
      429,
      `已超出费用频率限制 ($${rateLimitCost}/${rateLimitWindow}分钟) / Cost rate limit exceeded.`,
      'cost_rate_limit_exceeded',
    )
  }

  return {
    ok: true,
    rateLimitInfo: {
      windowStartKey,
      windowStart,
      windowDuration,
      requestCountKey,
      tokenCountKey,
      costCountKey,
      currentRequests: currentRequests + 1,
      currentTokens,
      currentCost,
      rateLimitRequests,
      tokenLimit,
      rateLimitCost,
    },
  }
}

export const authenticateApiKeyForUpgrade = async (req, url, opts = {}) => {
  const auth = await validateWsApiKey(req, url, opts.requiredPermission ?? 'openai')
  if (!auth.ok) {
    return auth
  }
  const { keyData } = auth
  if (opts.skipRateLimit !== true) {
    const rateLimit = await checkWsRateLimit(keyData, url?.searchParams?.get('model') || '')
    if (!rateLimit.ok) {
      return rateLimit
    }
    if (req && typeof req === 'object') {
      req.rateLimitInfo = rateLimit.rateLimitInfo
    }
  }
  return acquireWsTurnConcurrency(keyData, opts)
}

export const validateWsApiKey = async (req, url, requiredPermission = 'openai') => {
  const apiKey = extractBearerOrQueryKey(req, url)
  if (!apiKey) {
    const authError = formatApiKeyAuthError('Missing API key')
    return fail(authError.statusCode, authError.message, authError.code)
  }

  const validation = await apiKeyService.validateApiKey(apiKey)
  if (!validation || validation.valid !== true || !validation.keyData) {
    const reason = (validation && validation.error) || 'Invalid API key'
    const selfRenewalEnabled =
      reason === 'API key has expired' ? await apiKeySelfRenewalSettingsService.isEnabledSafe() : false
    const authError = formatApiKeyAuthError(reason, { selfRenewalEnabled })
    return fail(authError.statusCode, authError.message, authError.code)
  }

  let { keyData } = validation
  const path = url?.pathname ?? req.url?.split('?')[0] ?? ''
  requiredPermission = getResponsesBridgeProvider(path) ?? requiredPermission
  if (/\/responses$/.test(path)) {
    const explicitCode = path.match(/^\/r\/([^/]+)\//)?.[1] ?? null
    try {
      const route = await resolveRequestRoute(
        keyData,
        explicitCode ? 'openai-responses' : getDefaultRouteFormat(req, 'openai-responses'),
        explicitCode,
      )
      if (route) {
        keyData = applyRouteBinding(keyData, route)
        requiredPermission = ROUTE_PROVIDERS[route.provider].permission
      }
    } catch (error) {
      logger.warn('WebSocket relay route admission rejected', { error, keyId: keyData.id })
      const status = error.statusCode ?? 500
      const rawMessage = error.statusCode
        ? error.message
        : '调用入口配置不可用 / Entry route configuration is unavailable.'
      return fail(
        status,
        ensureBilingualMessage(rawMessage, { statusCode: status, code: 'relay_route_error' }),
        'relay_route_error',
      )
    }
  }

  if (keyData.enableClientRestriction && keyData.allowedClients?.length > 0) {
    const clientResult = ClientValidator.validateRequest(keyData.allowedClients, req)
    if (!clientResult.allowed) {
      logger.security(`WS client restriction failed for key: ${keyData.id} (${keyData.name})`)
      return fail(
        403,
        '当前客户端无权使用此 API Key / Your client is not authorized to use this API key.',
        'client_not_allowed',
      )
    }
  }

  // Explicit provider endpoints retain their own permission even with a default named route.
  if (path.startsWith('/azure/')) {
    requiredPermission = 'openai'
  }
  if (path.startsWith('/grok/')) {
    requiredPermission = 'grok'
  }

  if (!apiKeyService.hasPermission(keyData.permissions, requiredPermission)) {
    return fail(
      403,
      `当前 API Key 无权访问 ${requiredPermission} 服务 / API key does not have permission for ${requiredPermission} service.`,
      'permission_denied',
    )
  }

  const isPrepaid = keyData.billingMode === 'prepaid'
  if (isPrepaid) {
    const prepaidBalance = await balanceLedger.get(keyData.id)
    if (prepaidBalance <= 0) {
      return fail(
        402,
        '预付费余额已用尽，请先充值 / Prepaid balance exhausted. Please recharge.',
        'prepaid_balance_exhausted',
      )
    }
  }

  const dailyCostLimit = keyData.dailyCostLimit || 0
  if (!isPrepaid && dailyCostLimit > 0) {
    const dailyCost = keyData.dailyCost || 0
    if (dailyCost >= dailyCostLimit) {
      return fail(
        402,
        `已达到每日费用限制 ($${dailyCostLimit}) / Daily cost limit ($${dailyCostLimit}) exceeded.`,
        'daily_cost_limit_exceeded',
      )
    }
  }

  const totalCostLimit = keyData.totalCostLimit || 0
  if (!isPrepaid && totalCostLimit > 0) {
    const totalCost = keyData.totalCost || 0
    if (totalCost >= totalCostLimit) {
      return fail(
        402,
        `已达到总费用限制 ($${totalCostLimit}) / Total cost limit ($${totalCostLimit}) exceeded.`,
        'total_cost_limit_exceeded',
      )
    }
  }

  return { ok: true, keyData }
}

export const acquireWsTurnConcurrency = async (keyData, opts = {}) => {
  const concurrencyLimit = opts.acquireConcurrency === false ? 0 : keyData.concurrencyLimit || 0
  let requestId = null
  let hasSlot = false
  let leaseSeconds = null
  let stopRenew = () => {}

  if (concurrencyLimit > 0) {
    leaseSeconds = resolveLeaseSeconds()
    requestId = crypto.randomUUID()
    const current = await redis.incrConcurrency(keyData.id, requestId, leaseSeconds)
    hasSlot = true
    if (current > concurrencyLimit) {
      try {
        await redis.decrConcurrency(keyData.id, requestId)
      } catch (error) {
        console.error(error)
      }
      hasSlot = false
      return fail(
        429,
        `并发请求数已达上限（上限 ${concurrencyLimit}），请稍后重试 / Too many concurrent requests (limit: ${concurrencyLimit}). Please retry later.`,
        'concurrency_limit_exceeded',
      )
    }

    stopRenew = startConcurrencyLeaseRenewal({
      apiKeyId: keyData.id,
      requestId,
      leaseSeconds,
      maxLifetimeMinutes: opts.maxLifetimeMinutes,
      label: 'RealtimeWS',
      onLeaseExpired: opts.onLeaseExpired,
    })
  }

  // 供调度器挂分组 USD hold（与 HTTP req.apiKey.groupCostHoldGroupId 同语义）
  keyData.groupCostHoldGroupId = keyData.groupCostHoldGroupId || null
  keyData.groupCostHoldMeta = keyData.groupCostHoldMeta || null

  let released = false
  const release = async () => {
    if (released) {
      return
    }
    released = true
    try {
      stopRenew()
    } catch (error) {
      console.error(error)
    }
    // 连接结束兜底释放分组 hold（选号成功但未/零计费时）
    const holdGroupId = keyData.groupCostHoldGroupId
    const holdId = keyData.groupCostHoldMeta?.holdId || null
    if (holdGroupId) {
      keyData.groupCostHoldGroupId = null
      keyData.groupCostHoldMeta = null
      try {
        await groupPolicy.releaseGroupCostHolds(holdGroupId, holdId)
      } catch (error) {
        console.error(error)
      }
    }
    if (!hasSlot || !requestId) {
      return
    }
    hasSlot = false
    try {
      await redis.decrConcurrency(keyData.id, requestId)
    } catch (error) {
      console.error(error)
      logger.error(`WS concurrency release failed key=${keyData.id}:`, error)
    }
  }

  return {
    ok: true,
    status: 200,
    message: 'ok',
    code: null,
    keyData,
    requestId,
    leaseSeconds,
    release,
  }
}
