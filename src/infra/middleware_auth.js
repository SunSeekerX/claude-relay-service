import { startRequestTiming, finishRequestTiming, getRequestTimings } from '../common/request_timing.js'
import { config } from '../../config/config.js'
import { apiKeyService } from '../modules/apikey/apikey_service.js'
import { userService } from '../modules/user/user_service.js'
import { adminSessionActivitySeconds, assertAdminSessionActive } from '../modules/admin/admin_login_settings_service.js'
import { logger } from '../common/logger.js'
import * as httpAccessLog from '../common/http_access_log.js'
import { httpRequestStats } from '../common/http_request_stats.js'
import { redis } from './redis.js'
import { ClientValidator } from '../common/validator_client_validator.js'
import { ClaudeCodeValidator } from '../common/validator_client_claude_code_validator.js'
import { claudeRelayConfigService } from '../modules/relay/relay_claude_relay_config_service.js'
import { calculateWaitTimeStats } from '../common/stats_helper.js'
import { isClaudeFamilyModel } from '../modules/relay/relay_model_helper.js'
import { assertModelAccess, getRequestModels, modelAccessErrorBody } from '../modules/relay/relay_model_access.js'
import { rejectResponsesBackground } from '../modules/relay/relay_responses_configuration.js'
import { modelPromoService, PROMO_SNAPSHOT } from '../modules/pricing/pricing_model_promo_service.js'
import { checkRelayPricing } from '../modules/relay/relay_pricing_admission.js'
import { opsBuffer } from '../modules/relay/relay_ops_metrics.js'
import {
  buildFailedRequestDetailPayload,
  shouldCaptureFailedRequestDetail,
  upstreamTrace,
} from '../modules/relay/relay_request_detail_helper.js'
import { hasStreamContent, IncrementalSSEParser } from '../modules/relay/relay_sse_parser.js'
import { RedisKeys, TTL } from './redis_key.js'
import { RedisLua } from './redis_lua.js'
import { balanceLedger } from '../modules/payment/payment_balance_ledger.js'
import * as groupPolicy from '../modules/account/account_group_policy.js'
import crypto from 'node:crypto'
import { env } from '../../config/env.js'
import { sendAuthFail, sendError, resolveStatusCode } from '../common/http_result.js'
import { requestResourcesConfig } from '../../config/request_resources.js'
import { getRequestRouteFormat, getDefaultRouteFormat } from '../modules/relay/relay_routing_contract.js'
import {
  resolveRequestRoute,
  applyRouteBinding,
  resolveDefaultModelRoutes,
  getRouteModels,
  getLegacyProviderModels,
} from '../modules/relay/relay_routing_service.js'
import { sendModelDiscovery } from '../modules/relay/relay_model_discovery.js'
import { runWithRelayRoute } from '../modules/relay/relay_route_context.js'
import { applyRouteModel } from '../modules/relay/relay_route_model.js'
import { routeErrorBody } from '../modules/relay/relay_routing_errors.js'
import { buildGatewayClientError, formatApiKeyAuthError } from '../common/client_error_builder.js'
import { apiKeySelfRenewalSettingsService } from '../modules/apikey/apikey_self_renewal_settings_service.js'

// 管理 JSON 面 vs 中转/运维面划分
// 用 originalUrl（去 query）匹配前缀，避免子路由 req.path 变成相对路径导致误判
const stripQuery = (url) => {
  if (!url || typeof url !== 'string') {
    return ''
  }
  const q = url.indexOf('?')
  return q === -1 ? url : url.slice(0, q)
}

// 管理端 SPA / 用户门户 / 支付用户 JSON 等套 { code, msg, data } 的路径
export const isManagementJsonPath = (req) => {
  const path = stripQuery(req?.originalUrl || req?.url || '')
  if (path.startsWith('/admin')) {
    return true
  }
  if (path.startsWith('/users')) {
    return true
  }
  if (path.startsWith('/web')) {
    return true
  }
  if (path.startsWith('/apiStats')) {
    return true
  }
  // /payment/* 管理/用户 JSON；webhook 渠道纯文本除外
  if (path.startsWith('/payment') && !path.startsWith('/payment/webhook')) {
    return true
  }
  return false
}

// 工具函数
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 缓存动态路由分发模块 Promise，避免每次路由请求重复 await import
let _routingDispatchPromise = null
const getRoutingDispatch = () => {
  if (!_routingDispatchPromise) {
    _routingDispatchPromise = import('../modules/relay/relay_routing_dispatch.js')
  }
  return _routingDispatchPromise
}

const rateLimitCmdClients = new WeakSet()
const ensureRateLimitLuaCommand = (client) => {
  if (!client || typeof client.defineCommand !== 'function') {
    return false
  }
  if (typeof client.crsRateLimitCheckAndIncr === 'function') {
    return true
  }
  if (!rateLimitCmdClients.has(client)) {
    client.defineCommand('crsRateLimitCheckAndIncr', {
      numberOfKeys: 4,
      lua: RedisLua.rateLimit.checkAndIncr,
    })
    rateLimitCmdClients.add(client)
  }
  return true
}

/**
 * 检查排队是否过载，决定是否应该快速失败
 * 详见 design.md Decision 7: 排队健康检查与快速失败
 *
 * @param {string} apiKeyId - API Key ID
 * @param {number} timeoutMs - 排队超时时间（毫秒）
 * @param {Object} queueConfig - 队列配置
 * @param {number} maxQueueSize - 最大排队数
 * @returns {Promise<Object>} { reject: boolean, reason?: string, estimatedWaitMs?: number, timeoutMs?: number }
 */
const shouldRejectDueToOverload = async (apiKeyId, timeoutMs, queueConfig, maxQueueSize) => {
  try {
    // 如果健康检查被禁用，直接返回不拒绝
    if (!queueConfig.concurrentRequestQueueHealthCheckEnabled) {
      return { reject: false, reason: 'health_check_disabled' }
    }

    // 先检查当前队列长度
    const currentQueueCount = await redis.getConcurrencyQueueCount(apiKeyId).catch(() => 0)

    // 队列为空，说明系统已恢复，跳过健康检查
    if (currentQueueCount === 0) {
      return { reject: false, reason: 'queue_empty', currentQueueCount: 0 }
    }

    // 关键改进：只有当队列接近满载时才进行健康检查
    // 队列长度 <= maxQueueSize * 0.5 时，认为系统有足够余量，跳过健康检查
    // 这避免了在队列较短时过于保守地拒绝请求
    // 使用 ceil 确保小队列（如 maxQueueSize=3）时阈值为 2，即队列 <=1 时跳过
    const queueLoadThreshold = Math.ceil(maxQueueSize * 0.5)
    if (currentQueueCount <= queueLoadThreshold) {
      return {
        reject: false,
        reason: 'queue_not_loaded',
        currentQueueCount,
        queueLoadThreshold,
        maxQueueSize,
      }
    }

    // 获取该 API Key 的等待时间样本
    const waitTimes = await redis.getQueueWaitTimes(apiKeyId)
    const stats = calculateWaitTimeStats(waitTimes)

    // 样本不足（< 10），跳过健康检查，避免冷启动误判
    if (!stats || stats.sampleCount < 10) {
      return { reject: false, reason: 'insufficient_samples', sampleCount: stats?.sampleCount || 0 }
    }

    // P90 不可靠时也跳过（虽然 sampleCount >= 10 时 p90Unreliable 应该是 false）
    if (stats.p90Unreliable) {
      return { reject: false, reason: 'p90_unreliable', sampleCount: stats.sampleCount }
    }

    // 计算健康阈值：P90 >= 超时时间 × 阈值 时拒绝
    const threshold = queueConfig.concurrentRequestQueueHealthThreshold || 0.8
    const maxAllowedP90 = timeoutMs * threshold

    if (stats.p90 >= maxAllowedP90) {
      return {
        reject: true,
        reason: 'queue_overloaded',
        estimatedWaitMs: stats.p90,
        timeoutMs,
        threshold,
        sampleCount: stats.sampleCount,
        currentQueueCount,
        maxQueueSize,
      }
    }

    return { reject: false, p90: stats.p90, sampleCount: stats.sampleCount, currentQueueCount }
  } catch (error) {
    // 健康检查出错时不阻塞请求，记录警告并继续
    logger.warn(`Health check failed for ${apiKeyId}:`, error.message)
    return { reject: false, reason: 'health_check_error', error: error.message }
  }
}

// 排队轮询配置常量（可通过配置文件覆盖）
// 性能权衡：初始间隔越短响应越快，但 Redis QPS 越高
// 当前配置：100 个等待者时约 250-300 QPS（指数退避后）
const QUEUE_POLLING_CONFIG = {
  pollIntervalMs: 200, //初始轮询间隔（毫秒）- 平衡响应速度和 Redis 压力
  maxPollIntervalMs: 2000, //最大轮询间隔（毫秒）- 长时间等待时降低 Redis 压力
  backoffFactor: 1.5, //指数退避系数
  jitterRatio: 0.2, //抖动比例（±20%）- 防止惊群效应
  maxRedisFailCount: 5, //连续 Redis 失败阈值（从 3 提高到 5，提高网络抖动容忍度）
}

const FALLBACK_CONCURRENCY_CONFIG = {
  leaseSeconds: 300,
  renewIntervalSeconds: 30,
  cleanupGraceSeconds: 30,
}

const resolveConcurrencyConfig = () => {
  if (typeof redis._getConcurrencyConfig === 'function') {
    return redis._getConcurrencyConfig()
  }

  const raw = {
    ...FALLBACK_CONCURRENCY_CONFIG,
    ...(config.concurrency || {}),
  }

  const toNumber = (value, fallback) => {
    const parsed = Number(value)
    if (!Number.isFinite(parsed)) {
      return fallback
    }
    return parsed
  }

  const leaseSeconds = Math.max(toNumber(raw.leaseSeconds, FALLBACK_CONCURRENCY_CONFIG.leaseSeconds), 30)

  let renewIntervalSeconds
  if (raw.renewIntervalSeconds === 0 || raw.renewIntervalSeconds === '0') {
    renewIntervalSeconds = 0
  } else {
    renewIntervalSeconds = Math.max(
      toNumber(raw.renewIntervalSeconds, FALLBACK_CONCURRENCY_CONFIG.renewIntervalSeconds),
      0,
    )
  }

  const cleanupGraceSeconds = Math.max(
    toNumber(raw.cleanupGraceSeconds, FALLBACK_CONCURRENCY_CONFIG.cleanupGraceSeconds),
    0,
  )

  return {
    leaseSeconds,
    renewIntervalSeconds,
    cleanupGraceSeconds,
  }
}

const TOKEN_COUNT_PATHS = new Set([
  '/v1/messages/count_tokens',
  '/api/v1/messages/count_tokens',
  '/claude/v1/messages/count_tokens',
])

const extractApiKey = (req) => {
  const candidates = [
    req.headers['x-api-key'],
    req.headers['x-goog-api-key'],
    req.headers['authorization'],
    req.headers['api-key'],
    req.query?.key,
  ]

  for (const candidate of candidates) {
    let value = candidate

    if (Array.isArray(value)) {
      value = value.find((item) => typeof item === 'string' && item.trim())
    }

    if (typeof value !== 'string') {
      continue
    }

    let trimmed = value.trim()
    if (!trimmed) {
      continue
    }

    if (/^Bearer\s+/i.test(trimmed)) {
      trimmed = trimmed.replace(/^Bearer\s+/i, '').trim()
      if (!trimmed) {
        continue
      }
    }

    return trimmed
  }

  return ''
}

const normalizeRequestPath = (value) => {
  if (!value) {
    return '/'
  }
  const lower = value.split('?')[0].toLowerCase()
  const collapsed = lower.replace(/\/{2,}/g, '/')
  if (collapsed.length > 1 && collapsed.endsWith('/')) {
    return collapsed.slice(0, -1)
  }
  return collapsed || '/'
}

const isTokenCountRequest = (req) => {
  const combined = normalizeRequestPath(`${req.baseUrl || ''}${req.path || ''}`)
  if (TOKEN_COUNT_PATHS.has(combined)) {
    return true
  }
  const original = normalizeRequestPath(req.originalUrl || '')
  if (TOKEN_COUNT_PATHS.has(original)) {
    return true
  }
  return /\/responses\/input_tokens$/.test(combined) || /\/responses\/input_tokens$/.test(original)
}

/**
 * 等待并发槽位（排队机制核心）
 *
 * 采用「先占后检查」模式避免竞态条件：
 * - 每次轮询时尝试 incrConcurrency 占位
 * - 如果超限则 decrConcurrency 释放并继续等待
 * - 成功获取槽位后返回，调用方无需再次 incrConcurrency
 *
 * 重要清理责任说明：
 * - 排队计数：此函数的 finally 块负责调用 decrConcurrencyQueue 清理
 * - 并发槽位：当返回 acquired=true 时，槽位已被占用（通过 incrConcurrency）
 * 调用方必须在请求结束时调用 decrConcurrency 释放槽位
 * （已在 authenticateApiKey 的 finally 块中处理）
 *
 * @param {Object} req - Express 请求对象
 * @param {Object} res - Express 响应对象
 * @param {string} apiKeyId - API Key ID
 * @param {Object} queueOptions - 配置参数
 * @returns {Promise<Object>} { acquired: boolean, reason?: string, waitTimeMs: number }
 */
const waitForConcurrencySlot = async (req, res, apiKeyId, queueOptions) => {
  const {
    concurrencyLimit,
    requestId,
    leaseSeconds,
    timeoutMs,
    pollIntervalMs,
    maxPollIntervalMs,
    backoffFactor,
    jitterRatio,
    maxRedisFailCount: configMaxRedisFailCount,
  } = queueOptions

  let clientDisconnected = false
  // 追踪轮询过程中是否临时占用了槽位（用于异常时清理）
  // 工作流程：
  // 1. incrConcurrency 成功且 count <= limit 时，设置 internalSlotAcquired = true
  // 2. 统计记录完成后，设置 internalSlotAcquired = false 并返回（所有权转移给调用方）
  // 3. 如果在步骤 1-2 之间发生异常，finally 块会检测到 internalSlotAcquired = true 并释放槽位
  let internalSlotAcquired = false

  // 监听客户端断开事件
  // 必须监听 socket 事件，不要监听 req 事件
  // POST 经 body-parser 读完 body 后，req 的 'close' 会立刻触发，不代表客户端断开
  // 客户端仍在等待响应；真正的连接关闭信号是 socket 的 'close'
  const { socket } = req
  const onSocketClose = () => {
    clientDisconnected = true
    logger.debug(`[Queue] Socket closed during queue wait for API key ${apiKeyId}, requestId: ${requestId}`)
  }

  if (socket) {
    socket.once('close', onSocketClose)
  }

  // 检查 socket 是否在监听器注册前已被销毁（边界情况）
  if (socket?.destroyed) {
    clientDisconnected = true
  }

  const startTime = Date.now()
  let pollInterval = pollIntervalMs
  let redisFailCount = 0
  // 优先使用配置中的值，否则使用默认值
  const maxRedisFailCount = configMaxRedisFailCount || QUEUE_POLLING_CONFIG.maxRedisFailCount

  try {
    while (Date.now() - startTime < timeoutMs) {
      // 检测客户端是否断开（双重检查：事件标记 + socket 状态）
      // socket.destroyed 是同步检查，确保即使事件处理有延迟也能及时检测
      if (clientDisconnected || socket?.destroyed) {
        redis
          .incrConcurrencyQueueStats(apiKeyId, 'cancelled')
          .catch((e) => logger.warn('Failed to record cancelled stat:', e))
        return {
          acquired: false,
          reason: 'client_disconnected',
          waitTimeMs: Date.now() - startTime,
        }
      }

      // 尝试获取槽位（先占后检查）
      try {
        const count = await redis.incrConcurrency(apiKeyId, requestId, leaseSeconds)
        redisFailCount = 0 //重置失败计数

        if (count <= concurrencyLimit) {
          // 成功获取槽位！
          const waitTimeMs = Date.now() - startTime

          // 槽位所有权转移说明：
          // 1. 此时槽位已通过 incrConcurrency 获取
          // 2. 先标记 internalSlotAcquired = true，确保异常时 finally 块能清理
          // 3. 统计操作完成后，清除标记并返回，所有权转移给调用方
          // 4. 调用方（authenticateApiKey）负责在请求结束时释放槽位

          // 标记槽位已获取（用于异常时 finally 块清理）
          internalSlotAcquired = true

          // 统计记录 fire-and-forget：不 await；各 Promise 独立 .catch()；外层兜底 Promise.all
          // 统计失败仅影响日志，丢失可接受
          Promise.all([
            redis
              .recordQueueWaitTime(apiKeyId, waitTimeMs)
              .catch((e) => logger.warn('Failed to record queue wait time:', e)),
            redis
              .recordGlobalQueueWaitTime(waitTimeMs)
              .catch((e) => logger.warn('Failed to record global wait time:', e)),
            redis
              .incrConcurrencyQueueStats(apiKeyId, 'success')
              .catch((e) => logger.warn('Failed to increment success stats:', e)),
          ]).catch((e) => logger.warn('Failed to record queue stats batch:', e))

          // 成功返回前清除标记（所有权转移给调用方，由其负责释放）
          internalSlotAcquired = false
          return { acquired: true, waitTimeMs }
        }

        // 超限，释放槽位继续等待
        try {
          await redis.decrConcurrency(apiKeyId, requestId)
        } catch (decrError) {
          // 释放失败时记录警告但继续轮询
          // 下次 incrConcurrency 会自然覆盖同一 requestId 的条目
          logger.warn(`Failed to release slot during polling for ${apiKeyId}, will retry:`, decrError)
        }
      } catch (redisError) {
        redisFailCount++
        logger.error(`Redis error in queue polling (${redisFailCount}/${maxRedisFailCount}):`, redisError)

        if (redisFailCount >= maxRedisFailCount) {
          // 连续 Redis 失败，放弃排队
          return {
            acquired: false,
            reason: 'redis_error',
            waitTimeMs: Date.now() - startTime,
          }
        }
      }

      // 指数退避等待
      await sleep(pollInterval)

      // 计算下一次轮询间隔（指数退避 + 抖动）
      // 1. 先应用指数退避
      let nextInterval = pollInterval * backoffFactor
      // 2. 添加抖动防止惊群效应（±jitterRatio 范围内的随机偏移）
      // 抖动范围：[-jitterRatio, +jitterRatio]，例如 jitterRatio=0.2 时为 ±20%
      // 这是预期行为：负抖动可使间隔略微缩短，正抖动可使间隔略微延长
      // 错开多个等待者的 Redis 轮询时间点
      const jitter = nextInterval * jitterRatio * (Math.random() * 2 - 1)
      nextInterval = nextInterval + jitter
      // 3. 确保在合理范围内：最小 1ms，最大 maxPollIntervalMs
      // Math.max(1, ...) 保证即使负抖动也不会产生 ≤0 的间隔
      pollInterval = Math.max(1, Math.min(nextInterval, maxPollIntervalMs))
    }

    // 超时
    redis.incrConcurrencyQueueStats(apiKeyId, 'timeout').catch((e) => logger.warn('Failed to record timeout stat:', e))
    return { acquired: false, reason: 'timeout', waitTimeMs: Date.now() - startTime }
  } finally {
    // 确保清理：
    // 1. 减少排队计数（排队计数在调用方已增加，这里负责减少）
    try {
      await redis.decrConcurrencyQueue(apiKeyId)
    } catch (cleanupError) {
      // 清理失败记录错误（可能导致计数泄漏，但有 TTL 保护）
      logger.error(`Failed to decrement queue count in finally block for ${apiKeyId}:`, cleanupError)
    }

    // 2. 如果内部获取了槽位但未正常返回（异常路径），释放槽位
    if (internalSlotAcquired) {
      try {
        await redis.decrConcurrency(apiKeyId, requestId)
        logger.warn(`Released orphaned concurrency slot in finally block for ${apiKeyId}, requestId: ${requestId}`)
      } catch (slotCleanupError) {
        logger.error(`Failed to release orphaned concurrency slot for ${apiKeyId}:`, slotCleanupError)
      }
    }

    // 清理 socket 事件监听器
    if (socket) {
      socket.removeListener('close', onSocketClose)
    }
  }
}

// API Key验证中间件（优化版）
export const authenticateApiKey = async (req, res, next) => {
  const startTime = Date.now()
  startRequestTiming(req, 'authentication')
  let authErrored = false
  let concurrencyCleanup = null
  let hasConcurrencySlot = false

  try {
    // 安全提取API Key，支持多种格式（包括Gemini CLI支持）
    const apiKey = extractApiKey(req)

    if (apiKey) {
      req.headers['x-api-key'] = apiKey
    }

    if (!apiKey) {
      logger.security(`Missing API key attempt from ${req.ip || 'unknown'}`)
      const authError = formatApiKeyAuthError('Missing API key')
      return res.status(authError.statusCode).json(
        buildGatewayClientError({
          req,
          statusCode: authError.statusCode,
          code: authError.code,
          message: authError.message,
        }).body,
      )
    }

    // 基本API Key格式验证
    if (typeof apiKey !== 'string' || apiKey.length < 10 || apiKey.length > 512) {
      logger.security(`Invalid API key format from ${req.ip || 'unknown'}`)
      const authError = formatApiKeyAuthError('Invalid API key format')
      return res.status(authError.statusCode).json(
        buildGatewayClientError({
          req,
          statusCode: authError.statusCode,
          code: authError.code,
          message: authError.message,
        }).body,
      )
    }

    // 验证API Key（带缓存优化）
    const validation = await apiKeyService.validateApiKey(apiKey)

    if (!validation.valid) {
      const clientIP = req.ip || req.connection?.remoteAddress || 'unknown'
      logger.security(`Invalid API key attempt: ${validation.error} from ${clientIP}`)
      const selfRenewalEnabled =
        validation.error === 'API key has expired' ? await apiKeySelfRenewalSettingsService.isEnabledSafe() : false
      const authError = formatApiKeyAuthError(validation.error, { selfRenewalEnabled })
      return res.status(authError.statusCode).json(
        buildGatewayClientError({
          req,
          statusCode: authError.statusCode,
          code: authError.code,
          message: authError.message,
        }).body,
      )
    }

    const routeFormat = getRequestRouteFormat(req)
    if (
      req.method === 'POST' &&
      (routeFormat || /\/(?:embeddings|images\/generations|audio\/speech)$/.test(req.path)) &&
      !/count_tokens|countTokens|input_tokens/.test(req.path)
    ) {
      req._relayOpsKey = validation.keyData.id
      req._relayOpsFormat = routeFormat
      req._relayOpsRequested = req.body?.model ?? req.params?.modelName
      req._relayOpsRequestedTier = req.body?.service_tier ?? ''
    }
    let relayRoute
    let discoveryRoutes = []
    try {
      relayRoute = await resolveRequestRoute(
        validation.keyData,
        req.params?.routeCode ? routeFormat : getDefaultRouteFormat(req, routeFormat),
        req.params?.routeCode ?? null,
      )
      if (!relayRoute) {
        discoveryRoutes = await resolveDefaultModelRoutes(validation.keyData, req)
      }
      if (relayRoute && req.method === 'POST') {
        const pathModel = req.path.match(
          /\/models\/([^/]+):(?:generateContent|streamGenerateContent|countTokens)$/,
        )?.[1]
        applyRouteModel(req, res, relayRoute, pathModel ? decodeURIComponent(pathModel) : null, validation.keyData)
      }
    } catch (error) {
      logger.warn('Relay route admission rejected', { error, keyId: validation.keyData.id })
      const status = error.statusCode ?? 500
      return res
        .status(status)
        .json(
          routeErrorBody(
            req,
            status,
            error.statusCode ? error.message : '调用入口配置不可用 / Entry route configuration is unavailable.',
          ),
        )
    }

    const tokenCountRequest = isTokenCountRequest(req)
    if (req.method === 'POST' && routeFormat === 'openai-responses' && !tokenCountRequest) {
      try {
        rejectResponsesBackground(req.body)
      } catch (error) {
        req._relayOpsCode = 'background'
        return res.status(400).json(
          buildGatewayClientError({
            req,
            statusCode: 400,
            type: 'invalid_request_error',
            code: error.code,
            param: error.param,
            message: error.message,
          }).body,
        )
      }
    }
    const responsesTokenCount = /\/responses\/input_tokens\/?(?:\?.*)?$/.test(req.originalUrl ?? req.path ?? '')
    const skipKeyRestrictions = tokenCountRequest && !responsesTokenCount
    if (!skipKeyRestrictions) {
      try {
        for (const model of getRequestModels(req)) {
          assertModelAccess(validation.keyData, model)
        }
      } catch (error) {
        return res.status(403).json(modelAccessErrorBody(req, error))
      }
    }

    // 检查客户端限制（使用新的验证器）
    let alreadyValidatedClaudeCode = false
    if (
      !skipKeyRestrictions &&
      validation.keyData.enableClientRestriction &&
      validation.keyData.allowedClients?.length > 0
    ) {
      // 使用新的 ClientValidator 进行验证
      const validationResult = ClientValidator.validateRequest(validation.keyData.allowedClients, req)

      if (!validationResult.allowed) {
        const clientIP = req.ip || req.connection?.remoteAddress || 'unknown'
        logger.security(
          `Client restriction failed for key: ${validation.keyData.id} (${validation.keyData.name}) from ${clientIP}`,
        )
        return res.status(403).json(
          buildGatewayClientError({
            req,
            statusCode: 403,
            type: 'permission_error',
            code: 'client_not_allowed',
            message: '当前客户端无权使用此 API Key / Your client is not authorized to use this API key.',
            extra: {
              allowedClients: validation.keyData.allowedClients,
              userAgent: validationResult.userAgent,
            },
          }).body,
        )
      }

      if (validationResult.matchedClient === 'claude_code') {
        alreadyValidatedClaudeCode = true
      }

      // 验证通过
      logger.debug(
        `Client validated: ${validationResult.clientName} (${validationResult.matchedClient}) for key: ${validation.keyData.id} (${validation.keyData.name})`,
      )
    }

    // 检查全局 Claude Code 限制（与 API Key 级别是 OR 逻辑）
    // 仅对 Claude 服务端点生效 (/api/v1/messages 和 /claude/v1/messages)
    if (!skipKeyRestrictions) {
      const normalizedPath = (req.originalUrl || req.path || '').toLowerCase()
      const isClaudeMessagesEndpoint =
        (relayRoute && routeFormat === 'claude-messages') ||
        (normalizedPath.includes('/v1/messages') &&
          (normalizedPath.startsWith('/api') || normalizedPath.startsWith('/claude')))

      if (isClaudeMessagesEndpoint) {
        try {
          const globalClaudeCodeOnly = await claudeRelayConfigService.isClaudeCodeOnlyEnabled()

          // API Key 级别的 Claude Code 限制
          const keyClaudeCodeOnly =
            validation.keyData.enableClientRestriction &&
            Array.isArray(validation.keyData.allowedClients) &&
            validation.keyData.allowedClients.length === 1 &&
            validation.keyData.allowedClients.includes('claude_code')

          // OR 逻辑：全局开启 或 API Key 级别限制为仅 claude_code
          if (globalClaudeCodeOnly || keyClaudeCodeOnly) {
            const isClaudeCode = alreadyValidatedClaudeCode || ClaudeCodeValidator.validate(req)

            if (!isClaudeCode) {
              const clientIP = req.ip || req.connection?.remoteAddress || 'unknown'
              logger.api(
                `Claude Code client validation failed (global: ${globalClaudeCodeOnly}, key: ${keyClaudeCodeOnly}) from ${clientIP}`,
              )
              return res.status(403).json(
                buildGatewayClientError({
                  req,
                  statusCode: 403,
                  type: 'permission_error',
                  code: 'client_validation_error',
                  message:
                    '该端点仅接受 Claude Code CLI 客户端请求 / This endpoint only accepts requests from Claude Code CLI.',
                }).body,
              )
            }

            logger.debug(`Claude Code client validated (global: ${globalClaudeCodeOnly}, key: ${keyClaudeCodeOnly})`)
          }
        } catch (error) {
          logger.error('Error checking Claude Code restriction:', error)
          // 配置服务出错时不阻断请求
        }
      }
    }

    if (!tokenCountRequest) {
      try {
        checkRelayPricing(req, routeFormat)
      } catch (error) {
        if (error.code !== 'model_pricing_unavailable') {
          throw error
        }
        req._relayOpsCode = error.code
        const payload = routeErrorBody(req, error.statusCode, error.message, error.code)
        return res.status(error.statusCode).json(payload)
      }
    }

    // 检查并发限制
    const concurrencyLimit = validation.keyData.concurrencyLimit || 0
    if (!tokenCountRequest && concurrencyLimit > 0) {
      const { leaseSeconds: configLeaseSeconds, renewIntervalSeconds: configRenewIntervalSeconds } =
        resolveConcurrencyConfig()
      const leaseSeconds = Math.max(Number(configLeaseSeconds) || 300, 30)
      let renewIntervalSeconds = configRenewIntervalSeconds
      if (renewIntervalSeconds > 0) {
        const maxSafeRenew = Math.max(leaseSeconds - 5, 15)
        renewIntervalSeconds = Math.min(Math.max(renewIntervalSeconds, 15), maxSafeRenew)
      } else {
        renewIntervalSeconds = 0
      }
      const requestId = crypto.randomUUID()

      // 优化后的 Connection: close 设置策略
      // 问题背景：HTTP Keep-Alive 使多个请求共用同一个 TCP 连接
      // 当第一个请求正在处理，第二个请求进入排队时，它们共用同一个 socket
      // 如果客户端超时关闭连接，两个请求都会受影响
      // 优化方案：只有在请求实际进入排队时才设置 Connection: close
      // 未排队的请求保持 Keep-Alive，避免不必要的 TCP 握手开销
      // 详见 design.md Decision 2: Connection: close 设置时机
      // 注意：Connection: close 将在下方代码实际进入排队时设置（第 637 行左右）

      // ===
      // 并发槽位状态管理说明
      // ===
      // 此函数中有两个关键状态变量：
      // - hasConcurrencySlot: 当前是否持有并发槽位
      // - concurrencyCleanup: 错误时调用的清理函数
      //
      // 状态转换流程：
      // 1. incrConcurrency 成功 → hasConcurrencySlot=true, 设置临时清理函数
      // 2. 若超限 → 释放槽位，hasConcurrencySlot=false, concurrencyCleanup=null
      // 3. 若排队成功 → hasConcurrencySlot=true, 升级为完整清理函数（含 interval 清理）
      // 4. 请求结束（res.close/req.close）→ 调用 decrementConcurrency 释放
      // 5. 认证错误 → finally 块调用 concurrencyCleanup 释放
      //
      // 两种清理函数：
      // - 临时清理：排队/认证出错，只释放槽位
      // - 完整清理：请求已开始，还需清 leaseRenewInterval
      // ===
      const setTemporaryConcurrencyCleanup = () => {
        concurrencyCleanup = async () => {
          if (!hasConcurrencySlot) {
            return
          }
          hasConcurrencySlot = false
          try {
            await redis.decrConcurrency(validation.keyData.id, requestId)
          } catch (cleanupError) {
            logger.error(
              `Failed to decrement concurrency after auth error for key ${validation.keyData.id}:`,
              cleanupError,
            )
          }
        }
      }

      const currentConcurrency = await redis.incrConcurrency(validation.keyData.id, requestId, leaseSeconds)
      hasConcurrencySlot = true
      setTemporaryConcurrencyCleanup()
      logger.debug(
        `Incremented concurrency for key: ${validation.keyData.id} (${validation.keyData.name}), current: ${currentConcurrency}, limit: ${concurrencyLimit}`,
      )

      if (currentConcurrency > concurrencyLimit) {
        // 1. 先释放刚占用的槽位
        try {
          await redis.decrConcurrency(validation.keyData.id, requestId)
        } catch (error) {
          logger.error(`Failed to decrement concurrency after limit exceeded for key ${validation.keyData.id}:`, error)
        }
        hasConcurrencySlot = false
        concurrencyCleanup = null

        // 2. 获取排队配置
        const queueConfig = await claudeRelayConfigService.getConfig()

        // 3. 排队功能未启用，直接返回 429（保持现有行为）
        if (!queueConfig.concurrentRequestQueueEnabled) {
          logger.security(
            `Concurrency limit exceeded for key: ${validation.keyData.id} (${
              validation.keyData.name
            }), current: ${currentConcurrency - 1}, limit: ${concurrencyLimit}`,
          )
          // 建议客户端在短暂延迟后重试（并发场景下通常很快会有槽位释放）
          res.set('Retry-After', '1')
          return res.status(429).json(
            buildGatewayClientError({
              req,
              statusCode: 429,
              type: 'rate_limit_error',
              code: 'concurrency_limit_exceeded',
              retryAfterSeconds: 1,
              message: `并发请求数已达上限（上限 ${concurrencyLimit}），请稍后重试 / Too many concurrent requests (limit: ${concurrencyLimit}). Please retry later.`,
              extra: {
                currentConcurrency: currentConcurrency - 1,
                concurrencyLimit,
              },
            }).body,
          )
        }

        // 4. 计算最大排队数
        const maxQueueSize = Math.max(
          concurrencyLimit * queueConfig.concurrentRequestQueueMaxSizeMultiplier,
          queueConfig.concurrentRequestQueueMaxSize,
        )

        // 4.5 排队健康检查：过载时快速失败
        // 详见 design.md Decision 7: 排队健康检查与快速失败
        const overloadCheck = await shouldRejectDueToOverload(
          validation.keyData.id,
          queueConfig.concurrentRequestQueueTimeoutMs,
          queueConfig,
          maxQueueSize,
        )
        if (overloadCheck.reject) {
          // 使用健康检查返回的当前排队数，避免重复调用 Redis
          const currentQueueCount = overloadCheck.currentQueueCount || 0
          logger.api(
            `Queue overloaded for key: ${validation.keyData.id} (${validation.keyData.name}), ` +
              `P90=${overloadCheck.estimatedWaitMs}ms, timeout=${overloadCheck.timeoutMs}ms, ` +
              `threshold=${overloadCheck.threshold}, samples=${overloadCheck.sampleCount}, ` +
              `concurrency=${concurrencyLimit}, queue=${currentQueueCount}/${maxQueueSize}`,
          )
          // 记录被拒绝的过载统计
          redis
            .incrConcurrencyQueueStats(validation.keyData.id, 'rejected_overload')
            .catch((e) => logger.warn('Failed to record rejected_overload stat:', e))
          // 返回 429 + Retry-After，让客户端稍后重试
          const retryAfterSeconds = 30
          res.set('Retry-After', String(retryAfterSeconds))
          return res.status(429).json(
            buildGatewayClientError({
              req,
              statusCode: 429,
              type: 'rate_limit_error',
              code: 'queue_overloaded',
              retryAfterSeconds,
              message: `并发等待队列繁忙（预计等待 ${overloadCheck.estimatedWaitMs}ms，并发上限 ${concurrencyLimit}，队列 ${currentQueueCount}/${maxQueueSize}），请稍后重试 / Request queue is overloaded (estimated wait ${overloadCheck.estimatedWaitMs}ms, limit: ${concurrencyLimit}, queue: ${currentQueueCount}/${maxQueueSize}). Please retry later.`,
              extra: {
                currentConcurrency: concurrencyLimit,
                concurrencyLimit,
                queueCount: currentQueueCount,
                maxQueueSize,
                estimatedWaitMs: overloadCheck.estimatedWaitMs,
                timeoutMs: overloadCheck.timeoutMs,
                queueTimeoutMs: queueConfig.concurrentRequestQueueTimeoutMs,
                retryAfterSeconds,
              },
            }).body,
          )
        }

        // 5. 尝试进入排队（原子操作：先增加再检查，避免竞态条件）
        let queueIncremented = false
        try {
          const newQueueCount = await redis.incrConcurrencyQueue(
            validation.keyData.id,
            queueConfig.concurrentRequestQueueTimeoutMs,
          )
          queueIncremented = true

          if (newQueueCount > maxQueueSize) {
            // 超过最大排队数，立即释放并返回 429
            await redis.decrConcurrencyQueue(validation.keyData.id)
            queueIncremented = false
            logger.api(
              `Concurrency queue full for key: ${validation.keyData.id} (${validation.keyData.name}), ` +
                `queue: ${newQueueCount - 1}, maxQueue: ${maxQueueSize}`,
            )
            // 队列已满，建议客户端在排队超时时间后重试
            const retryAfterSeconds = Math.ceil(queueConfig.concurrentRequestQueueTimeoutMs / 1000)
            res.set('Retry-After', String(retryAfterSeconds))
            return res.status(429).json(
              buildGatewayClientError({
                req,
                statusCode: 429,
                type: 'rate_limit_error',
                code: 'concurrency_queue_full',
                retryAfterSeconds,
                message: `并发排队人数已满（并发上限 ${concurrencyLimit}，队列 ${newQueueCount - 1}/${maxQueueSize}），请稍后重试 / Concurrency wait queue is full (limit: ${concurrencyLimit}, queue: ${newQueueCount - 1}/${maxQueueSize}). Please retry later.`,
                extra: {
                  currentConcurrency: concurrencyLimit,
                  concurrencyLimit,
                  queueCount: newQueueCount - 1,
                  maxQueueSize,
                  queueTimeoutMs: queueConfig.concurrentRequestQueueTimeoutMs,
                  retryAfterSeconds,
                },
              }).body,
            )
          }

          // 6. 已成功进入排队，记录统计并开始等待槽位
          logger.api(
            `Request entering queue for key: ${validation.keyData.id} (${validation.keyData.name}), ` +
              `queue position: ${newQueueCount}`,
          )
          redis
            .incrConcurrencyQueueStats(validation.keyData.id, 'entered')
            .catch((e) => logger.warn('Failed to record entered stat:', e))

          // 仅在请求实际进入排队时设置 Connection: close
          // 详见 design.md Decision 2: Connection: close 设置时机
          // 未排队的请求保持 Keep-Alive，避免不必要的 TCP 握手开销
          if (!res.headersSent) {
            res.setHeader('Connection', 'close')
            logger.api(`[Queue] Set Connection: close for queued request, key: ${validation.keyData.id}`)
          }

          // 记录排队开始时的 socket 标识，用于排队完成后验证
          // 问题背景：HTTP Keep-Alive 连接复用时，长时间排队可能导致 socket 被其他请求使用
          // 验证方法：使用 UUID token + socket 对象引用双重验证
          // 详见 design.md Decision 1: Socket 身份验证机制
          req._crService = req._crService || {}
          req._crService.queueToken = crypto.randomUUID()
          req._crService.originalSocket = req.socket
          req._crService.startTime = Date.now()
          const savedToken = req._crService.queueToken
          const savedSocket = req._crService.originalSocket

          // 调用 waitForConcurrencySlot 前将 queueIncremented 设为 false
          // 排队计数由 waitForConcurrencySlot 的 finally 清理；调用后再设会导致外层 catch 重复递减
          queueIncremented = false

          const slot = await waitForConcurrencySlot(req, res, validation.keyData.id, {
            concurrencyLimit,
            requestId,
            leaseSeconds,
            timeoutMs: queueConfig.concurrentRequestQueueTimeoutMs,
            pollIntervalMs: QUEUE_POLLING_CONFIG.pollIntervalMs,
            maxPollIntervalMs: QUEUE_POLLING_CONFIG.maxPollIntervalMs,
            backoffFactor: QUEUE_POLLING_CONFIG.backoffFactor,
            jitterRatio: QUEUE_POLLING_CONFIG.jitterRatio,
            maxRedisFailCount: queueConfig.concurrentRequestQueueMaxRedisFailCount,
          })

          // 7. 处理排队结果
          if (!slot.acquired) {
            if (slot.reason === 'client_disconnected') {
              // 客户端已断开，不返回响应（连接已关闭）
              logger.api(
                `Client disconnected while queuing for key: ${validation.keyData.id} (${validation.keyData.name})`,
              )
              return
            }

            if (slot.reason === 'redis_error') {
              // Redis 连续失败，返回 503
              logger.error(
                `Redis error during queue wait for key: ${validation.keyData.id} (${validation.keyData.name})`,
              )
              return res.status(503).json(
                buildGatewayClientError({
                  req,
                  statusCode: 503,
                  type: 'server_error',
                  code: 'service_unavailable',
                  message:
                    '服务暂时不可用（并发槽位获取异常），请稍后重试 / Service temporarily unavailable while acquiring concurrency slot. Please retry later.',
                }).body,
              )
            }
            // 排队超时（使用 api 级别，与其他排队日志保持一致）
            logger.api(
              `Queue timeout for key: ${validation.keyData.id} (${validation.keyData.name}), waited: ${slot.waitTimeMs}ms`,
            )
            // 已等待超时，建议客户端稍后重试
            // Retry-After 策略优化：
            // - 请求已经等了完整的 timeout 时间，说明系统负载较高
            // - 过早重试（如固定 5 秒）会加剧拥塞，导致更多超时
            // - 合理策略：使用 timeout 时间的一半作为重试间隔
            // - 最小值 5 秒，最大值 30 秒，避免极端情况
            const timeoutSeconds = Math.ceil(queueConfig.concurrentRequestQueueTimeoutMs / 1000)
            const retryAfterSeconds = Math.max(5, Math.min(30, Math.ceil(timeoutSeconds / 2)))
            res.set('Retry-After', String(retryAfterSeconds))
            return res.status(429).json(
              buildGatewayClientError({
                req,
                statusCode: 429,
                type: 'rate_limit_error',
                code: 'queue_timeout',
                retryAfterSeconds,
                message: `等待并发槽位超时（已等待 ${slot.waitTimeMs}ms，并发上限 ${concurrencyLimit}），请稍后重试 / Timed out waiting for concurrency slot (waited ${slot.waitTimeMs}ms, limit: ${concurrencyLimit}). Please retry later.`,
                extra: {
                  currentConcurrency: concurrencyLimit,
                  concurrencyLimit,
                  maxQueueSize,
                  queueTimeoutMs: queueConfig.concurrentRequestQueueTimeoutMs,
                  waitTimeMs: slot.waitTimeMs,
                  retryAfterSeconds,
                },
              }).body,
            )
          }

          // 8. 排队成功，slot.acquired 表示已在 waitForConcurrencySlot 中获取到槽位
          logger.api(
            `Queue wait completed for key: ${validation.keyData.id} (${validation.keyData.name}), ` +
              `waited: ${slot.waitTimeMs}ms`,
          )
          hasConcurrencySlot = true
          setTemporaryConcurrencyCleanup()

          // 9. 关键检查：排队等待结束后，验证客户端是否还在等待响应
          // 长时间排队后，客户端可能在应用层已放弃（如 Claude Code 的超时机制），
          // 但 TCP 连接仍然存活。此时继续处理请求是浪费资源。
          // 注意：如果发送了心跳，headersSent 会是 true，但这是正常的
          const postQueueSocket = req.socket
          // 只检查连接是否真正断开（destroyed/writableEnded/socketDestroyed）
          // headersSent 在心跳场景下是正常的，不应该作为放弃的依据
          if (res.destroyed || res.writableEnded || postQueueSocket?.destroyed) {
            logger.warn(
              `Client no longer waiting after queue for key: ${validation.keyData.id} (${validation.keyData.name}), ` +
                `waited: ${slot.waitTimeMs}ms | destroyed: ${res.destroyed}, ` +
                `writableEnded: ${res.writableEnded}, socketDestroyed: ${postQueueSocket?.destroyed}`,
            )
            // 释放刚获取的槽位
            hasConcurrencySlot = false
            await redis
              .decrConcurrency(validation.keyData.id, requestId)
              .catch((e) => logger.error('Failed to release slot after client abandoned:', e))
            // 不返回响应（客户端已不在等待）
            return
          }

          // 10. 关键检查：验证 socket 身份是否改变
          // HTTP Keep-Alive 连接复用可能导致排队期间 socket 被其他请求使用
          // 验证方法：UUID token + socket 对象引用双重验证
          // 详见 design.md Decision 1: Socket 身份验证机制
          const queueData = req._crService
          const socketIdentityChanged =
            !queueData || queueData.queueToken !== savedToken || queueData.originalSocket !== savedSocket

          if (socketIdentityChanged) {
            logger.error(
              `[Queue] Socket identity changed during queue wait! ` +
                `key: ${validation.keyData.id} (${validation.keyData.name}), ` +
                `waited: ${slot.waitTimeMs}ms | ` +
                `tokenMatch: ${queueData?.queueToken === savedToken}, ` +
                `socketMatch: ${queueData?.originalSocket === savedSocket}`,
            )
            // 释放刚获取的槽位
            hasConcurrencySlot = false
            await redis
              .decrConcurrency(validation.keyData.id, requestId)
              .catch((e) => logger.error('Failed to release slot after socket identity change:', e))
            // 记录 socket_changed 统计
            redis
              .incrConcurrencyQueueStats(validation.keyData.id, 'socket_changed')
              .catch((e) => logger.warn('Failed to record socket_changed stat:', e))
            // 不返回响应（socket 已被其他请求使用）
            return
          }
        } catch (queueError) {
          // 异常时清理资源，防止泄漏
          // 1. 清理排队计数（如果还没被 waitForConcurrencySlot 的 finally 清理）
          if (queueIncremented) {
            await redis
              .decrConcurrencyQueue(validation.keyData.id)
              .catch((e) => logger.error('Failed to cleanup queue count after error:', e))
          }

          // 2. 防御性清理：如果 waitForConcurrencySlot 内部获取了槽位但在返回前异常
          // 虽然这种情况极少发生（统计记录的异常会被内部捕获），但为了安全起见
          // 尝试释放可能已获取的槽位。decrConcurrency 使用 ZREM，即使成员不存在也安全
          if (hasConcurrencySlot) {
            hasConcurrencySlot = false
            await redis
              .decrConcurrency(validation.keyData.id, requestId)
              .catch((e) => logger.error('Failed to cleanup concurrency slot after queue error:', e))
          }

          throw queueError
        }
      }

      const renewIntervalMs = renewIntervalSeconds > 0 ? Math.max(renewIntervalSeconds * 1000, 15000) : 0

      // 使用标志位确保只减少一次
      let concurrencyDecremented = false
      let leaseRenewInterval = null

      if (renewIntervalMs > 0) {
        // 关键修复：添加最大刷新次数限制，防止租约永不过期
        // 默认最大生存时间为 10 分钟，可通过环境变量配置
        const maxLifetimeMinutes = parseInt(env.CONCURRENCY_MAX_LIFETIME_MINUTES) || 10
        const maxRefreshCount = Math.ceil((maxLifetimeMinutes * 60 * 1000) / renewIntervalMs)
        let refreshCount = 0

        leaseRenewInterval = setInterval(() => {
          refreshCount++

          // 超过最大刷新次数，强制停止并清理
          if (refreshCount > maxRefreshCount) {
            logger.warn(
              `Lease refresh exceeded max count (${maxRefreshCount}) for key ${validation.keyData.id} (${validation.keyData.name}), forcing cleanup after ${maxLifetimeMinutes} minutes`,
            )
            // 清理定时器
            if (leaseRenewInterval) {
              clearInterval(leaseRenewInterval)
              leaseRenewInterval = null
            }
            // 强制减少并发计数（如果还没减少）
            if (!concurrencyDecremented) {
              concurrencyDecremented = true
              redis.decrConcurrency(validation.keyData.id, requestId).catch((error) => {
                logger.error(
                  `Failed to decrement concurrency after max refresh for key ${validation.keyData.id}:`,
                  error,
                )
              })
            }
            return
          }

          redis.refreshConcurrencyLease(validation.keyData.id, requestId, leaseSeconds).catch((error) => {
            logger.error(`Failed to refresh concurrency lease for key ${validation.keyData.id}:`, error)
          })
        }, renewIntervalMs)

        if (typeof leaseRenewInterval.unref === 'function') {
          leaseRenewInterval.unref()
        }
      }

      const decrementConcurrency = async () => {
        if (!concurrencyDecremented) {
          concurrencyDecremented = true
          hasConcurrencySlot = false
          if (leaseRenewInterval) {
            clearInterval(leaseRenewInterval)
            leaseRenewInterval = null
          }
          try {
            const newCount = await redis.decrConcurrency(validation.keyData.id, requestId)
            logger.debug(
              `Decremented concurrency for key: ${validation.keyData.id} (${validation.keyData.name}), new count: ${newCount}`,
            )
          } catch (error) {
            logger.error(`Failed to decrement concurrency for key ${validation.keyData.id}:`, error)
          }
        }
      }
      // 升级为完整清理函数（包含 leaseRenewInterval 清理逻辑）
      // 此时请求已通过认证，后续由 res.close/req.close 事件触发清理
      if (hasConcurrencySlot) {
        concurrencyCleanup = decrementConcurrency
      }

      // 监听最可靠的事件（避免重复监听）
      // res.on('close') 是最可靠的，会在连接关闭时触发；不监听 req.once('close')（Node 16+ 读完 body 即触发）
      res.once('close', () => {
        logger.debug(`Response closed for key: ${validation.keyData.id} (${validation.keyData.name})`)
        decrementConcurrency()
      })

      req.once('aborted', () => {
        logger.warn(`Request aborted for key: ${validation.keyData.id} (${validation.keyData.name})`)
        decrementConcurrency()
      })

      req.once('error', (error) => {
        logger.error(`Request error for key ${validation.keyData.id} (${validation.keyData.name}):`, error)
        decrementConcurrency()
      })

      res.once('error', (error) => {
        logger.error(`Response error for key ${validation.keyData.id} (${validation.keyData.name}):`, error)
        decrementConcurrency()
      })

      // res.on('finish') 处理正常完成的情况
      res.once('finish', () => {
        logger.debug(`Response finished for key: ${validation.keyData.id} (${validation.keyData.name})`)
        decrementConcurrency()
      })

      // 存储并发信息到请求对象，便于后续处理
      req.concurrencyInfo = {
        apiKeyId: validation.keyData.id,
        apiKeyName: validation.keyData.name,
        requestId,
        decrementConcurrency,
      }
    }

    // 检查时间窗口限流
    const rateLimitWindow = validation.keyData.rateLimitWindow || 0
    const rateLimitRequests = validation.keyData.rateLimitRequests || 0
    const rateLimitCost = validation.keyData.rateLimitCost || 0 //新增：费用限制

    // 兼容性检查：如果tokenLimit仍有值，使用tokenLimit；否则使用rateLimitCost
    const hasRateLimits =
      rateLimitWindow > 0 && (rateLimitRequests > 0 || validation.keyData.tokenLimit > 0 || rateLimitCost > 0)

    if (hasRateLimits) {
      const windowStartKey = RedisKeys.rateLimit.windowStart(validation.keyData.id)
      const requestCountKey = RedisKeys.rateLimit.requests(validation.keyData.id)
      const tokenCountKey = RedisKeys.rateLimit.tokens(validation.keyData.id)
      const costCountKey = RedisKeys.rateLimit.cost(validation.keyData.id) //新增：费用计数器

      const now = Date.now()
      const windowDuration = TTL.rateLimitWindowMs(rateLimitWindow) //转换为毫秒
      const tokenLimit = parseInt(validation.keyData.tokenLimit)
      const effectiveTokenLimit = Number.isFinite(tokenLimit) && tokenLimit > 0 ? tokenLimit : 0

      const rlClient = redis.getClient()
      let windowStart
      let currentRequests
      let currentTokens
      let currentCost
      let limitStatus = 0 // 0=ok, 1=requests, 2=tokens, 3=cost
      let incrementedByLua = false

      if (ensureRateLimitLuaCommand(rlClient)) {
        const luaRes = await rlClient.crsRateLimitCheckAndIncr(
          windowStartKey,
          requestCountKey,
          tokenCountKey,
          costCountKey,
          String(now),
          String(windowDuration),
          String(rateLimitRequests),
          String(effectiveTokenLimit),
          String(rateLimitCost),
        )
        limitStatus = Number(luaRes[0])
        windowStart = parseInt(luaRes[1], 10)
        currentRequests = parseInt(luaRes[2], 10)
        currentTokens = parseInt(luaRes[3], 10)
        currentCost = parseFloat(luaRes[4])
        incrementedByLua = limitStatus === 0
      } else if (typeof rlClient.eval === 'function') {
        const luaRes = await rlClient.eval(
          RedisLua.rateLimit.checkAndIncr,
          4,
          windowStartKey,
          requestCountKey,
          tokenCountKey,
          costCountKey,
          String(now),
          String(windowDuration),
          String(rateLimitRequests),
          String(effectiveTokenLimit),
          String(rateLimitCost),
        )
        limitStatus = Number(luaRes[0])
        windowStart = parseInt(luaRes[1], 10)
        currentRequests = parseInt(luaRes[2], 10)
        currentTokens = parseInt(luaRes[3], 10)
        currentCost = parseFloat(luaRes[4])
        incrementedByLua = limitStatus === 0
      } else {
        // 兼容仅实现 get/set/incr 的测试桩
        windowStart = await rlClient.get(windowStartKey)
        if (!windowStart) {
          await rlClient.set(windowStartKey, now, 'PX', windowDuration)
          await rlClient.set(requestCountKey, 0, 'PX', windowDuration)
          await rlClient.set(tokenCountKey, 0, 'PX', windowDuration)
          await rlClient.set(costCountKey, 0, 'PX', windowDuration)
          windowStart = now
        } else {
          windowStart = parseInt(windowStart)
          if (now - windowStart >= windowDuration) {
            await rlClient.set(windowStartKey, now, 'PX', windowDuration)
            await rlClient.set(requestCountKey, 0, 'PX', windowDuration)
            await rlClient.set(tokenCountKey, 0, 'PX', windowDuration)
            await rlClient.set(costCountKey, 0, 'PX', windowDuration)
            windowStart = now
          }
        }
        currentRequests = parseInt((await rlClient.get(requestCountKey)) || '0')
        currentTokens = parseInt((await rlClient.get(tokenCountKey)) || '0')
        currentCost = parseFloat((await rlClient.get(costCountKey)) || '0')
        if (rateLimitRequests > 0 && currentRequests >= rateLimitRequests) {
          limitStatus = 1
        } else if (effectiveTokenLimit > 0) {
          if (currentTokens >= effectiveTokenLimit) {
            limitStatus = 2
          }
        } else if (rateLimitCost > 0 && currentCost >= rateLimitCost) {
          limitStatus = 3
        }
      }

      if (limitStatus === 1) {
        const resetTime = new Date(windowStart + windowDuration)
        const remainingMinutes = Math.ceil((resetTime - now) / 60000)

        logger.security(
          `Rate limit exceeded (requests) for key: ${validation.keyData.id} (${validation.keyData.name}), requests: ${currentRequests}/${rateLimitRequests}`,
        )

        return res.status(429).json(
          buildGatewayClientError({
            req,
            statusCode: 429,
            type: 'rate_limit_error',
            code: 'rate_limit_exceeded',
            message: `已达到请求次数限制 (${rateLimitRequests} 次)，将在约 ${remainingMinutes} 分钟后重置 / Request rate limit (${rateLimitRequests} requests) reached, resets in ~${remainingMinutes} min.`,
            extra: {
              currentRequests,
              requestLimit: rateLimitRequests,
              resetAt: resetTime.toISOString(),
              remainingMinutes,
            },
          }).body,
        )
      }

      if (limitStatus === 2) {
        const resetTime = new Date(windowStart + windowDuration)
        const remainingMinutes = Math.ceil((resetTime - now) / 60000)

        logger.security(
          `Rate limit exceeded (tokens) for key: ${validation.keyData.id} (${validation.keyData.name}), tokens: ${currentTokens}/${tokenLimit}`,
        )

        return res.status(429).json(
          buildGatewayClientError({
            req,
            statusCode: 429,
            type: 'rate_limit_error',
            code: 'rate_limit_exceeded',
            message: `已达到 Token 使用限制 (${tokenLimit} tokens)，将在约 ${remainingMinutes} 分钟后重置 / Token usage limit (${tokenLimit} tokens) reached, resets in ~${remainingMinutes} min.`,
            extra: {
              currentTokens,
              tokenLimit,
              resetAt: resetTime.toISOString(),
              remainingMinutes,
            },
          }).body,
        )
      }

      if (limitStatus === 3) {
        const resetTime = new Date(windowStart + windowDuration)
        const remainingMinutes = Math.ceil((resetTime - now) / 60000)

        logger.security(
          `Rate limit exceeded (cost) for key: ${validation.keyData.id} (${
            validation.keyData.name
          }), cost: $${currentCost.toFixed(2)}/$${rateLimitCost}`,
        )

        return res.status(429).json(
          buildGatewayClientError({
            req,
            statusCode: 429,
            type: 'rate_limit_error',
            code: 'rate_limit_exceeded',
            message: `已达到窗口费用限制 ($${rateLimitCost})，将在约 ${remainingMinutes} 分钟后重置 / Window cost limit ($${rateLimitCost}) reached, resets in ~${remainingMinutes} min.`,
            extra: {
              currentCost,
              costLimit: rateLimitCost,
              resetAt: resetTime.toISOString(),
              remainingMinutes,
            },
          }).body,
        )
      }

      // 增加请求计数（Lua 路径已原子 INCR）
      if (!incrementedByLua) {
        await rlClient.incr(requestCountKey)
      }

      // 存储限流信息到请求对象
      req.rateLimitInfo = {
        windowStartKey,
        windowStart,
        windowDuration,
        requestCountKey,
        tokenCountKey,
        costCountKey, //新增：费用计数器
        currentRequests: currentRequests + 1,
        currentTokens,
        currentCost, //新增：当前费用
        rateLimitRequests,
        tokenLimit,
        rateLimitCost, //新增：费用限制
      }
    }

    // 预付费 key：只看余额、余额耗尽即停，跳过所有后付费限额（daily/total/weeklyOpus）
    // [人工决策-2026-06-02 21:32:07] prepaid key 计费只看余额、不看 totalCostLimit；被充值即转 prepaid。
    const isPrepaid = validation.keyData.billingMode === 'prepaid'
    if (isPrepaid) {
      const prepaidBalance = await balanceLedger.get(validation.keyData.id)
      if (prepaidBalance <= 0) {
        logger.security(`Prepaid balance exhausted for key: ${validation.keyData.id}`)
        return res.status(402).json(
          buildGatewayClientError({
            req,
            statusCode: 402,
            type: 'insufficient_quota',
            code: 'prepaid_balance_exhausted',
            message: '预付费余额已用尽，请先充值 / Prepaid balance exhausted. Please recharge.',
            extra: { balance: prepaidBalance },
          }).body,
        )
      }
    }

    // 检查每日费用限制
    const dailyCostLimit = validation.keyData.dailyCostLimit || 0
    if (!isPrepaid && dailyCostLimit > 0) {
      const dailyCost = validation.keyData.dailyCost || 0

      if (dailyCost >= dailyCostLimit) {
        logger.security(
          `Daily cost limit exceeded for key: ${validation.keyData.id} (${
            validation.keyData.name
          }), cost: $${dailyCost.toFixed(2)}/$${dailyCostLimit}`,
        )

        // 使用 402 Payment Required 而非 429，避免客户端自动重试
        return res.status(402).json(
          buildGatewayClientError({
            req,
            statusCode: 402,
            type: 'insufficient_quota',
            code: 'daily_cost_limit_exceeded',
            message: `已达到每日费用限制 ($${dailyCostLimit}) / Daily cost limit ($${dailyCostLimit}) exceeded.`,
            extra: {
              currentCost: dailyCost,
              costLimit: dailyCostLimit,
              resetAt: new Date(new Date().setHours(24, 0, 0, 0)).toISOString(),
            },
          }).body,
        )
      }

      // 记录当前费用使用情况
      logger.debug(
        `Cost usage for key: ${validation.keyData.id} (${
          validation.keyData.name
        }), current: $${dailyCost.toFixed(2)}/$${dailyCostLimit}`,
      )
    }

    // 检查总费用限制
    const totalCostLimit = validation.keyData.totalCostLimit || 0
    if (!isPrepaid && totalCostLimit > 0) {
      const totalCost = validation.keyData.totalCost || 0

      if (totalCost >= totalCostLimit) {
        logger.security(
          `Total cost limit exceeded for key: ${validation.keyData.id} (${
            validation.keyData.name
          }), cost: $${totalCost.toFixed(2)}/$${totalCostLimit}`,
        )

        // 使用 402 Payment Required 而非 429，避免客户端自动重试
        return res.status(402).json(
          buildGatewayClientError({
            req,
            statusCode: 402,
            type: 'insufficient_quota',
            code: 'total_cost_limit_exceeded',
            message: `已达到总费用限制 ($${totalCostLimit}) / Total cost limit ($${totalCostLimit}) exceeded.`,
            extra: {
              currentCost: totalCost,
              costLimit: totalCostLimit,
            },
          }).body,
        )
      }

      logger.debug(
        `Total cost usage for key: ${validation.keyData.id} (${
          validation.keyData.name
        }), current: $${totalCost.toFixed(2)}/$${totalCostLimit}`,
      )
    }

    // 检查 Claude 周费用限制
    const weeklyOpusCostLimit = validation.keyData.weeklyOpusCostLimit || 0
    if (!isPrepaid && weeklyOpusCostLimit > 0) {
      // 从请求中获取模型信息
      const requestBody = req.body || {}
      const model = req._relayRouteModel?.mappedModel ?? requestBody.model ?? ''

      // 判断是否为 Claude 模型
      if (isClaudeFamilyModel(model)) {
        const weeklyOpusCost = validation.keyData.weeklyOpusCost || 0

        if (weeklyOpusCost >= weeklyOpusCostLimit) {
          logger.security(
            `Weekly Claude cost limit exceeded for key: ${validation.keyData.id} (${
              validation.keyData.name
            }), cost: $${weeklyOpusCost.toFixed(2)}/$${weeklyOpusCostLimit}`,
          )

          // 计算下次重置时间（基于 API Key 配置的重置日/时）
          const resetDay = validation.keyData.weeklyResetDay || 1
          const resetHour = validation.keyData.weeklyResetHour || 0
          const resetDate = redis.getNextResetTime(resetDay, resetHour)

          // 使用 402 Payment Required 而非 429，避免客户端自动重试
          return res.status(402).json(
            buildGatewayClientError({
              req,
              statusCode: 402,
              type: 'insufficient_quota',
              code: 'weekly_opus_cost_limit_exceeded',
              message: `已达到 Claude 模型周费用限制 ($${weeklyOpusCostLimit}) / Weekly Claude model cost limit ($${weeklyOpusCostLimit}) exceeded.`,
              extra: {
                currentCost: weeklyOpusCost,
                costLimit: weeklyOpusCostLimit,
                resetAt: resetDate.toISOString(),
              },
            }).body,
          )
        }

        // 记录当前 Claude 费用使用情况
        logger.debug(
          `Claude weekly cost usage for key: ${validation.keyData.id} (${
            validation.keyData.name
          }), current: $${weeklyOpusCost.toFixed(2)}/$${weeklyOpusCostLimit}`,
        )
      }
    }

    // 将验证信息添加到请求对象（只包含必要信息）
    req.apiKey = {
      _ops: {},
      id: validation.keyData.id,
      billingMode: validation.keyData.billingMode,
      name: validation.keyData.name,
      tokenLimit: validation.keyData.tokenLimit,
      claudeAccountId: validation.keyData.claudeAccountId,
      claudeConsoleAccountId: validation.keyData.claudeConsoleAccountId, //添加 Claude Console 账号ID
      geminiAccountId: validation.keyData.geminiAccountId,
      openaiAccountId: validation.keyData.openaiAccountId, //添加 OpenAI 账号ID
      bedrockAccountId: validation.keyData.bedrockAccountId, //添加 Bedrock 账号ID
      droidAccountId: validation.keyData.droidAccountId,
      grokAccountId: validation.keyData.grokAccountId,
      permissions: validation.keyData.permissions,
      concurrencyLimit: validation.keyData.concurrencyLimit,
      rateLimitWindow: validation.keyData.rateLimitWindow,
      rateLimitRequests: validation.keyData.rateLimitRequests,
      rateLimitCost: validation.keyData.rateLimitCost, //新增：费用限制
      enableModelRestriction: validation.keyData.enableModelRestriction,
      restrictedModels: validation.keyData.restrictedModels,
      enableClientRestriction: validation.keyData.enableClientRestriction,
      allowedClients: validation.keyData.allowedClients,
      dailyCostLimit: validation.keyData.dailyCostLimit,
      dailyCost: validation.keyData.dailyCost,
      totalCostLimit: validation.keyData.totalCostLimit,
      totalCost: validation.keyData.totalCost,
      enableOpenAIResponsesCodexAdaptation: validation.keyData.enableOpenAIResponsesCodexAdaptation,
      enableOpenAIResponsesPayloadRules: validation.keyData.enableOpenAIResponsesPayloadRules,
      openaiResponsesPayloadRules: validation.keyData.openaiResponsesPayloadRules,
      // 运行时字段：分组 USD hold 占用中的 groupId，由调度器 assert 写入，close/计费释放
      groupCostHoldGroupId: null,
      groupCostHoldMeta: null,
    }
    if (relayRoute) {
      req.apiKey = applyRouteBinding(req.apiKey, relayRoute)
      req._relayOpsSelection = relayRoute.binding.startsWith('group:') ? '命名入口分组' : '命名入口指定账户'
    }

    // 分组额度 hold 请求结束兜底：选号成功但未计费/中途失败时按归属 holdId DEL hold，防单在途卡死
    const releaseGroupCostHoldOnClose = () => {
      if (req._crsDrainForUsage === true) {
        req._crsGroupHoldReleaseDeferred = true
        return
      }
      const holdGroupId = req.apiKey?.groupCostHoldGroupId
      const holdId = req.apiKey?.groupCostHoldMeta?.holdId || null
      if (!holdGroupId) {
        return
      }
      req.apiKey.groupCostHoldGroupId = null
      req.apiKey.groupCostHoldMeta = null
      groupPolicy.releaseGroupCostHolds(holdGroupId, holdId).catch((error) => console.error(error))
    }
    req.releaseGroupCostHold = releaseGroupCostHoldOnClose
    res.once('close', releaseGroupCostHoldOnClose)
    res.once('finish', releaseGroupCostHoldOnClose)

    const authDuration = Date.now() - startTime
    const userAgent = req.headers['user-agent'] || 'No User-Agent'
    logger.debug(
      `Authenticated request from key: ${validation.keyData.name} (${validation.keyData.id}) in ${authDuration}ms`,
    )
    logger.debug(`User-Agent: "${userAgent}"`)

    finishRequestTiming(req, 'authentication')
    if (discoveryRoutes.length > 0) {
      const models = new Map()
      const modelCache = new Map()
      for (const route of discoveryRoutes) {
        const scopedModels = route.legacyProvider
          ? await getLegacyProviderModels(req.apiKey, route.legacyProvider, route.discoveryFormat, modelCache)
          : await getRouteModels(route, req.apiKey, null, modelCache, route.discoveryFormat)
        for (const model of scopedModels) {
          models.set(model.id, model)
        }
      }
      return sendModelDiscovery(req, res, [...models.values()], req.path.includes('v1beta'))
    }
    if (relayRoute) {
      const { dispatchRoutedRequest } = await getRoutingDispatch()
      return await runWithRelayRoute(req.apiKey, () => dispatchRoutedRequest(req, res, routeFormat))
    }
    return next()
  } catch (error) {
    authErrored = true
    const authDuration = Date.now() - startTime
    logger.error(`Authentication middleware error (${authDuration}ms):`, {
      error: error.message,
      stack: error.stack,
      ip: req.ip,
      userAgent: req.get('User-Agent'),
      url: httpAccessLog.sanitizeUrlForLog(req.originalUrl),
    })

    return res.status(500).json(
      buildGatewayClientError({
        req,
        statusCode: 500,
        type: 'server_error',
        code: 'authentication_internal_error',
        message: '认证过程发生内部错误，请稍后重试 / Internal server error during authentication. Please retry later.',
      }).body,
    )
  } finally {
    finishRequestTiming(req, 'authentication')
    if (authErrored && typeof concurrencyCleanup === 'function') {
      try {
        await concurrencyCleanup()
      } catch (cleanupError) {
        logger.error('Failed to cleanup concurrency after auth error:', cleanupError)
      }
    }
  }
}

// 管理员验证中间件（优化版）
export const authenticateAdmin = async (req, res, next) => {
  const startTime = Date.now()

  try {
    // 安全提取token，支持多种方式
    const token =
      req.headers['authorization']?.replace(/^Bearer\s+/i, '') ||
      req.cookies?.adminToken ||
      req.headers['x-admin-token']

    if (!token) {
      logger.security(`Missing admin token attempt from ${req.ip || 'unknown'}`)
      return sendAuthFail(res, 401, 'Please provide an admin token')
    }

    // 基本token格式验证
    if (typeof token !== 'string' || token.length < 32 || token.length > 512) {
      logger.security(`Invalid admin token format from ${req.ip || 'unknown'}`)
      return sendAuthFail(res, 401, 'Admin token format is invalid')
    }

    // 获取管理员会话（带超时处理）
    let lookupTimer
    const adminSession = await Promise.race([
      redis.getSession(token),
      new Promise((_, reject) => {
        lookupTimer = setTimeout(() => reject(new Error('Session lookup timeout')), 5000)
      }),
    ]).finally(() => clearTimeout(lookupTimer))

    await assertAdminSessionActive(token, adminSession, true)
    const now = new Date()

    // 更新最后活动时间（异步，不阻塞请求）
    redis
      .setSession(
        token,
        {
          ...adminSession,
          lastActivity: now.toISOString(),
        },
        adminSessionActivitySeconds(adminSession),
      )
      .catch((error) => {
        logger.error('Failed to update admin session activity:', error)
      })

    // 设置管理员信息（只包含必要信息）
    req.admin = {
      username: adminSession.username,
      sessionId: token,
      loginTime: adminSession.loginTime,
    }

    const authDuration = Date.now() - startTime
    req._authInfo = `${adminSession.username} ${authDuration}ms`
    logger.debug(`Admin authenticated: ${adminSession.username} in ${authDuration}ms`)

    return next()
  } catch (error) {
    if (error.statusCode === 401) {
      logger.security(`Rejected admin session from ${req.ip ?? 'unknown'}: ${error.message}`)
      return sendAuthFail(res, 401, error.message)
    }
    const authDuration = Date.now() - startTime
    logger.error(`Admin authentication error (${authDuration}ms):`, {
      error: error.message,
      ip: req.ip,
      userAgent: req.get('User-Agent'),
      url: httpAccessLog.sanitizeUrlForLog(req.originalUrl),
    })

    return sendAuthFail(res, 500, 'Internal server error during admin authentication')
  }
}

// 用户验证中间件
export const authenticateUser = async (req, res, next) => {
  const startTime = Date.now()

  try {
    // 优先读取显式用户令牌 x-user-token / userToken cookie，避免同浏览器登录管理后台时被管理员 Authorization 头覆盖
    const sessionToken =
      req.headers['x-user-token'] || req.cookies?.userToken || req.headers['authorization']?.replace(/^Bearer\s+/i, '')

    if (!sessionToken) {
      logger.security(`Missing user session token attempt from ${req.ip || 'unknown'}`)
      return sendAuthFail(res, 401, '请先登录用户账号 / Please sign in to access this resource.')
    }

    // 基本token格式验证
    if (typeof sessionToken !== 'string' || sessionToken.length < 32 || sessionToken.length > 128) {
      logger.security(`Invalid user session token format from ${req.ip || 'unknown'}`)
      return sendAuthFail(res, 401, '登录会话凭证格式无效 / Session token format is invalid.')
    }

    // 验证用户会话
    const sessionValidation = await userService.validateUserSession(sessionToken)

    if (!sessionValidation) {
      logger.security(`Invalid user session token attempt from ${req.ip || 'unknown'}`)
      return sendAuthFail(res, 401, '登录会话无效或已过期，请重新登录 / Invalid or expired user session.')
    }

    const { session, user } = sessionValidation

    // 检查用户是否被禁用
    if (!user.isActive) {
      logger.security(`Disabled user login attempt: ${user.username} from ${req.ip || 'unknown'}`)
      return sendAuthFail(
        res,
        403,
        '您的用户账号已被停用，请联系管理员 / Your account has been disabled. Please contact administrator.',
      )
    }

    // 设置用户信息（只包含必要信息）
    req.user = {
      id: user.id,
      username: user.username,
      email: user.email,
      displayName: user.displayName,
      firstName: user.firstName,
      lastName: user.lastName,
      role: user.role,
      sessionToken,
      sessionCreatedAt: session.createdAt,
    }

    const authDuration = Date.now() - startTime
    logger.info(`User authenticated: ${user.username} (${user.id}) in ${authDuration}ms`)

    return next()
  } catch (error) {
    const authDuration = Date.now() - startTime
    logger.error(`User authentication error (${authDuration}ms):`, {
      error: error.message,
      ip: req.ip,
      userAgent: req.get('User-Agent'),
      url: httpAccessLog.sanitizeUrlForLog(req.originalUrl),
    })

    return sendAuthFail(
      res,
      500,
      '用户认证服务内部错误，请稍后重试 / Internal server error during user authentication.',
    )
  }
}

// 用户或管理员验证中间件（支持两种身份）
export const authenticateUserOrAdmin = async (req, res, next) => {
  const startTime = Date.now()

  try {
    // 检查是否有管理员token
    const adminToken =
      req.headers['authorization']?.replace(/^Bearer\s+/i, '') ||
      req.cookies?.adminToken ||
      req.headers['x-admin-token']

    // 检查是否有用户session token
    const userToken =
      req.headers['x-user-token'] ||
      req.cookies?.userToken ||
      (!adminToken ? req.headers['authorization']?.replace(/^Bearer\s+/i, '') : null)

    // 优先尝试管理员认证
    if (adminToken) {
      try {
        const adminSession = await redis.getSession(adminToken)
        await assertAdminSessionActive(adminToken, adminSession)
        if (adminSession.sessionTimeoutSeconds !== undefined) {
          await redis.setSession(
            adminToken,
            { ...adminSession, lastActivity: new Date().toISOString() },
            adminSessionActivitySeconds(adminSession),
          )
        }
        req.admin = {
          username: adminSession.username,
          sessionId: adminToken,
          loginTime: adminSession.loginTime,
        }
        req.userType = 'admin'

        const authDuration = Date.now() - startTime
        req._authInfo = `${adminSession.username} ${authDuration}ms`
        logger.debug(`Admin authenticated: ${adminSession.username} in ${authDuration}ms`)
        return next()
      } catch (error) {
        logger.debug('Admin authentication failed, trying user authentication:', error.message)
      }
    }

    // 尝试用户认证
    if (userToken) {
      try {
        const sessionValidation = await userService.validateUserSession(userToken)
        if (sessionValidation) {
          const { session, user } = sessionValidation

          if (user.isActive) {
            req.user = {
              id: user.id,
              username: user.username,
              email: user.email,
              displayName: user.displayName,
              firstName: user.firstName,
              lastName: user.lastName,
              role: user.role,
              sessionToken: userToken,
              sessionCreatedAt: session.createdAt,
            }
            req.userType = 'user'

            const authDuration = Date.now() - startTime
            logger.info(`User authenticated: ${user.username} (${user.id}) in ${authDuration}ms`)
            return next()
          }
        }
      } catch (error) {
        logger.debug('User authentication failed:', error.message)
      }
    }

    // 如果都失败了，返回未授权
    logger.security(`Authentication failed from ${req.ip || 'unknown'}`)
    return sendAuthFail(res, 401, 'Please login as user or admin to access this resource')
  } catch (error) {
    const authDuration = Date.now() - startTime
    logger.error(`User/Admin authentication error (${authDuration}ms):`, {
      error: error.message,
      ip: req.ip,
      userAgent: req.get('User-Agent'),
      url: httpAccessLog.sanitizeUrlForLog(req.originalUrl),
    })

    return sendAuthFail(res, 500, 'Internal server error during authentication')
  }
}

// 权限检查中间件
export const requireRole = (allowedRoles) => (req, res, next) => {
  // 管理员始终有权限
  if (req.admin) {
    return next()
  }

  // 检查用户角色
  if (req.user) {
    const userRole = req.user.role
    const allowed = Array.isArray(allowedRoles) ? allowedRoles : [allowedRoles]

    if (allowed.includes(userRole)) {
      return next()
    } else {
      logger.security(
        `Access denied for user ${req.user.username} (role: ${userRole}) to ${httpAccessLog.sanitizeUrlForLog(req.originalUrl)}`,
      )
      return sendAuthFail(res, 403, `This resource requires one of the following roles: ${allowed.join(', ')}`)
    }
  }

  return sendAuthFail(res, 401, 'Please login to access this resource')
}

// 管理员权限检查中间件
export const requireAdmin = (req, res, next) => {
  if (req.admin) {
    return next()
  }

  // 检查是否是admin角色的用户
  if (req.user && req.user.role === 'admin') {
    return next()
  }

  logger.security(`Admin access denied for ${req.user?.username || 'unknown'} from ${req.ip || 'unknown'}`)
  return sendAuthFail(res, 403, 'This resource requires administrator privileges')
}

// 注意：使用统计现在直接在/api/v1/messages路由中处理，
// 以便从Claude API响应中提取真实的usage数据

// CORS中间件（优化版，支持Chrome插件）
export const corsMiddleware = (req, res, next) => {
  const { origin } = req.headers

  // 允许的源（可以从配置文件读取）
  const allowedOrigins = [
    'http://localhost:3000',
    'https://localhost:3000',
    'http://127.0.0.1:3000',
    'https://127.0.0.1:3000',
  ]

  // 检查是否为Chrome插件请求
  const isChromeExtension = origin && origin.startsWith('chrome-extension://')

  // 设置CORS头
  if (allowedOrigins.includes(origin) || !origin || isChromeExtension) {
    res.header('Access-Control-Allow-Origin', origin || '*')
  }

  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
  res.header(
    'Access-Control-Allow-Headers',
    [
      'Origin',
      'X-Requested-With',
      'Content-Type',
      'Accept',
      'Authorization',
      'x-api-key',
      'x-api-key-search',
      'x-goog-api-key',
      'api-key',
      'x-admin-token',
      'anthropic-version',
      'anthropic-dangerous-direct-browser-access',
    ].join(', '),
  )

  res.header('Access-Control-Expose-Headers', ['X-Request-ID', 'Content-Type'].join(', '))

  res.header('Access-Control-Max-Age', '86400') //24小时预检缓存
  res.header('Access-Control-Allow-Credentials', 'true')

  if (req.method === 'OPTIONS') {
    res.status(204).end()
  } else {
    next()
  }
}

// 请求日志中间件（优化版）
export const requestLogger = (req, res, next) => {
  const start = Date.now()
  const requestId = Math.random().toString(36).substring(2, 15)
  httpRequestStats.observe(req, res)

  req.requestId = requestId
  req.requestStartedAt = start
  if (req.method === 'POST') {
    req[PROMO_SNAPSHOT] = modelPromoService.capture(start)
  }
  // 首包耗时（TTFT）：第一次向客户端写出「像模型内容」的 body 的时刻 - 请求开始
  // 对齐 new-api FirstResponseTime / sub2api first_token_ms
  // 跳过纯 SSE 控制帧（message_start / ping / 空 data），避免把协议开场误记为首字
  req.firstTokenMs = null
  req.firstTokenAt = null
  if (!res._firstTokenTimerAttached) {
    res._firstTokenTimerAttached = true
    const originalWrite = res.write.bind(res)
    let firstParser
    const writesContent = (chunk) => {
      if (res.statusCode >= 400 || !chunk?.length) {
        return false
      }
      if (req._crsParsedFrame?.frame === chunk) {
        return hasStreamContent(req._crsParsedFrame.event.data)
      }
      if (!String(res.get('Content-Type') ?? '').includes('text/event-stream') && req.body?.stream !== true) {
        return typeof chunk !== 'string' || Boolean(chunk.trim())
      }
      firstParser ??= new IncrementalSSEParser()
      try {
        return firstParser.feed(chunk).some((event) => event.type === 'data' && hasStreamContent(event.data))
      } catch (error) {
        // 监控解析不能影响转发，超大帧沿用中转解析器自己的错误处理。
        firstParser = null
        logger.warn('First content observation failed', { error, requestId })
        return false
      }
    }
    res.write = (chunk, encoding, callback) => {
      if (req.firstTokenAt === null && writesContent(chunk)) {
        req.firstTokenAt = Date.now()
        req.firstTokenMs = Math.max(0, req.firstTokenAt - start)
        firstParser = null
      }

      return originalWrite(chunk, encoding, callback)
    }
  }
  res.setHeader('X-Request-ID', requestId)

  const clientIP = req.ip || req.connection?.remoteAddress || req.socket?.remoteAddress || 'unknown'
  const userAgent = req.get('User-Agent') || 'unknown'
  const referer = req.get('Referer') || 'none'

  const isDebugRoute = req.originalUrl.includes('event_logging')
  const logBody = isManagementJsonPath(req)
  if (req.originalUrl !== '/health' && logger.isDebugEnabled?.()) {
    logger.debug(`> [${requestId}] ${req.method} ${httpAccessLog.sanitizeUrlForLog(req.originalUrl)}`, {
      ip: clientIP,
      // 入口 debug 也摘要，避免 body 刷屏
      body:
        logBody && req.body && Object.keys(req.body).length > 0
          ? httpAccessLog.summarizeForLog(req.body, 'console')
          : undefined,
    })
  }

  // 请求明细与错误分类共用 JSON 快照。转发访问日志仅写协议终态和追踪标识。
  const originalJson = res.json.bind(res)
  res.json = (body) => {
    req._crsResponseBody = body
    return originalJson(body)
  }

  let logged = false
  let responseEndedAt = null
  let clientDisconnected = false
  const logRequest = () => {
    if (logged || responseEndedAt === null) {
      return
    }
    logged = true
    if (req.originalUrl === '/health') {
      return
    }
    const duration = responseEndedAt - start
    finishRequestTiming(req, 'authentication')
    const contentLength = res.get('Content-Length') || '0'
    const status = clientDisconnected && !res.headersSent ? 499 : res.statusCode

    const queryIdx = req.originalUrl.indexOf('?')
    const pathOnly = queryIdx > -1 ? req.originalUrl.substring(0, queryIdx) : req.originalUrl
    const query = queryIdx > -1 ? req.originalUrl.substring(queryIdx + 1) : undefined

    const responseBody = req._crsResponseBody
    const payload = httpAccessLog.buildAccessLogPayload({
      statusCode: status,
      method: req.method,
      url: pathOnly,
      durationMs: duration,
      contentLength,
      requestId,
      apiKey: req.apiKey ? { id: req.apiKey.id, name: req.apiKey.name } : undefined,
      authInfo: req._authInfo,
      ip: clientIP,
      userAgent,
      referer,
      requestBody: logBody && req.method !== 'GET' ? req.body : undefined,
      responseBody: logBody ? responseBody : undefined,
      query,
      includeConsoleDetails: (logger.consoleLogFormat ?? 'compact') !== 'compact' || status >= 400,
    })
    const usage = req._crsUsageSummary
    const result = req._crsRelayResult
    const trace = upstreamTrace(req)
    const relayMeta = {
      ...trace,
      model: usage?.model ?? req._crsRequestedModel ?? req.body?.model,
      accountId: usage?.accountId ?? req._crsAccountId,
      accountType: usage?.accountType ?? req._crsAccountType,
      accountName: req._crsAccountName,
      protocolTerminal: usage?.protocolTerminal ?? req._crsProtocolTerminal,
      ...(usage ? { usage } : {}),
      ...(result ? { relayStatusCode: result.statusCode, errorCode: result.errorCode, hasUsage: result.hasUsage } : {}),
      ...(result?.unmeteredFailure && { unmeteredFailure: true }),
      ...(clientDisconnected ? { clientDisconnected: true, drainDurationMs: Date.now() - responseEndedAt } : {}),
    }
    Object.assign(payload.consoleMeta, relayMeta)
    Object.assign(payload.fileMeta, relayMeta)
    if ((clientDisconnected || result?.statusCode >= 400) && status < 400) {
      payload.level = 'warn'
    }

    // consoleMeta 给控制台树；file 侧 winston 同一 meta 用摘要后的 fileMeta 合并
    // logger 约定：第二参 meta 同时进 console/file；用摘要后的 console 友好结构，避免不可读 dump
    const meta = {
      ...payload.consoleMeta,
      timings: getRequestTimings(req),
      // 文件诊断字段（logger console 会跳过过长/低价值的，见 CONSOLE_SKIP）
      _file: payload.fileMeta,
      // 控制台主行彩色（文件仍用 payload.message 纯文本）
      _coloredMessage: payload.coloredMessage,
      _accessMetaLines: () => httpAccessLog.formatAccessConsoleLines(payload),
    }

    if (isDebugRoute) {
      logger.debug(payload.message, meta)
    } else {
      logger[payload.level](payload.message, meta)
    }

    const streaming = req.body?.stream === true || String(res.get('Content-Type') ?? '').includes('text/event-stream')
    if (req._relayOpsKey && (relayMeta.model || req._crsBillingModel || req._relayOpsCode || result || usage)) {
      opsBuffer.observe({
        ...trace,
        requestId,
        keyId: req._relayOpsKey,
        model: relayMeta.model ?? req._crsBillingModel,
        platform: relayMeta.accountType ?? req.apiKey?._relayRoute?.provider,
        account: relayMeta.accountId,
        route: req.apiKey?._relayRoute?.code ?? req.params?.routeCode ?? '默认',
        requested: req._relayRouteModel?.requestedModel ?? req._relayOpsRequested ?? req.body?.model,
        mapped: req._relayRouteModel?.mappedModel ?? req._crsRequestedModel,
        selection: req.apiKey?._ops?.reason ?? req._relayOpsSelection,
        format: req._relayOpsFormat,
        requestedServiceTier: req._relayOpsRequestedTier ?? usage?.requestedServiceTier ?? req.body?.service_tier,
        upstreamServiceTier: usage?.upstreamServiceTier ?? req._crsUpstreamServiceTier,
        serviceTier: usage?.serviceTier,
        status,
        relayStatus: result?.statusCode,
        terminal: relayMeta.protocolTerminal,
        code: req._relayOpsCode ?? result?.errorCode,
        errorBody: status >= 400 ? responseBody : null,
        errorMessage: result?.errorMessage,
        upstreamHeaders: Boolean(req._crsUpstreamHeaders),
        disconnected: clientDisconnected,
        stream: streaming,
        hasUsage: Boolean(usage || result?.hasUsage || req._opsReportedUsage),
        tokenCountEstimate: usage?.tokenCountEstimate,
        durationMs: duration,
        firstTokenMs: req.firstTokenMs,
        timings: meta.timings,
        inputTokens: usage?.inputTokens ?? req._opsReportedUsage?.promptTokenCount,
        outputTokens: usage?.outputTokens ?? req._opsReportedUsage?.candidatesTokenCount,
        cost: usage?.cost,
      })
    }
    const waitMs = streaming ? req.firstTokenMs : duration
    if (waitMs > 5000) {
      const kind = streaming ? 'Slow first token' : 'Slow request'
      logger.warn(`${kind}: ${waitMs}ms ${req.method} ${pathOnly}`, { requestId, durationMs: duration })
    }

    // 失败转发请求写入请求明细（成功路径仍由 recordUsage 采集，这里只补 4xx/5xx）
    // DEC_20260904_162520 失败也要可见 status/error，避免列表只见成功
    if (
      !req._crsUsageDetailHandled &&
      shouldCaptureFailedRequestDetail({ statusCode: status, path: pathOnly, apiKeyId: req.apiKey?.id })
    ) {
      import('../modules/relay/relay_request_detail_service.js')
        .then(({ requestDetailService }) =>
          requestDetailService.captureRequestDetail(
            buildFailedRequestDetailPayload({
              req,
              statusCode: status,
              durationMs: duration,
              responseBody,
              path: pathOnly,
            }),
          ),
        )
        .catch((error) => logger.error('Failed to capture request error', { error, requestId }))
    }
  }
  req._crsFinalizeRequestLog = logRequest
  let finished = false
  res.once('finish', () => {
    finished = true
    responseEndedAt ??= Date.now()
    if (!req._crsRequestResourcesActive) {
      logRequest()
    }
  })
  res.once('close', () => {
    if (finished) {
      return
    }
    clientDisconnected = true
    responseEndedAt ??= Date.now()
    if (!req._crsRequestResourcesActive) {
      logRequest()
    }
  })

  res.on('error', (error) => {
    const duration = Date.now() - start
    logger.error(`[${requestId}] Response error after ${duration}ms:`, error)
  })

  next()
}

// 安全中间件（增强版）
export const securityMiddleware = (req, res, next) => {
  // 设置基础安全头
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('X-XSS-Protection', '1; mode=block')
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')

  // 添加更多安全头
  res.setHeader('X-DNS-Prefetch-Control', 'off')
  res.setHeader('X-Download-Options', 'noopen')
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none')

  // Cross-Origin-Opener-Policy (仅对可信来源设置)
  const host = req.get('host') || ''
  const isLocalhost = host.includes('localhost') || host.includes('127.0.0.1') || host.includes('0.0.0.0')
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https'

  if (isLocalhost || isHttps) {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Origin-Agent-Cluster', '?1')
  }

  // Content Security Policy (适用于web界面)
  if (req.path.startsWith('/web') || req.path === '/') {
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://unpkg.com https://cdn.tailwindcss.com https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://cdn.bootcdn.net",
        "style-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com https://cdnjs.cloudflare.com https://cdn.bootcdn.net",
        "font-src 'self' https://cdnjs.cloudflare.com https://cdn.bootcdn.net",
        "img-src 'self' data:",
        "connect-src 'self'",
        "frame-ancestors 'none'",
        "base-uri 'self'",
        "form-action 'self'",
      ].join('; '),
    )
  }

  // Strict Transport Security (HTTPS)
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains')
  }

  // 移除泄露服务器信息的头
  res.removeHeader('X-Powered-By')
  res.removeHeader('Server')

  // 防止信息泄露
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
  res.setHeader('Pragma', 'no-cache')
  res.setHeader('Expires', '0')

  next()
}

// 错误处理中间件（增强版）
export const errorHandler = (error, req, res, _next) => {
  // 流已开始后禁止二次写头/体（SSE/下载后段异常只记日志）
  if (res.headersSent) {
    logger.error('Unhandled error after headers sent:', error)
    return
  }

  const requestId = req.requestId || 'unknown'
  const isDevelopment = env.NODE_ENV === 'development'
  const management = isManagementJsonPath(req)

  // 解析 HTTP status：statusCode 优先于 status（服务层惯例）
  let statusCode = resolveStatusCode(error, 500)
  if (error?.name === 'ValidationError' || error?.name === 'CastError') {
    statusCode = 400
  } else if (error?.name === 'MongoError' || error?.name === 'RedisError') {
    statusCode = 503
  } else if (error?.name === 'TimeoutError') {
    statusCode = 408
  } else if (error?.name === 'SyntaxError' || error?.type === 'entity.parse.failed') {
    // body-parser / express.json 非法 JSON
    statusCode = 400
  } else if (error?.statusCode === 413 || error?.status === 413 || error?.name === 'PayloadTooLargeError') {
    statusCode = 413
  }

  const logPayload = {
    error: error?.message,
    stack: error?.stack,
    url: httpAccessLog.sanitizeUrlForLog(req.originalUrl),
    method: req.method,
    ip: req.ip || 'unknown',
    userAgent: req.get('User-Agent') || 'unknown',
    apiKey: req.apiKey ? req.apiKey.id : 'none',
    admin: req.admin ? req.admin.username : 'none',
    surface: management ? 'management' : 'other',
  }
  if (statusCode >= 500) {
    logger.error(`[${requestId}] Unhandled error:`, logPayload)
    console.error(error)
  } else {
    logger.warn(`[${requestId}] Request error ${statusCode}: ${error?.message || error}`)
  }

  res.setHeader('X-Request-ID', requestId)

  // 管理 JSON 面：统一 { code, msg, requestId }；/admin 与 /web 保持中文，公开与用户面使用中英双语
  if (management) {
    const requestPath = stripQuery(req?.originalUrl || req?.url || '')
    const adminSurface = requestPath.startsWith('/admin') || requestPath.startsWith('/web')
    let msg
    if (statusCode === 400 && (error?.name === 'SyntaxError' || error?.type === 'entity.parse.failed')) {
      msg = adminSurface ? '请求格式错误' : '请求体 JSON 格式错误 / Invalid JSON request body.'
    } else if (statusCode < 500) {
      const raw = error?.message || (adminSurface ? '请求失败' : '请求失败 / Request failed.')
      msg = adminSurface
        ? raw
        : buildGatewayClientError({ statusCode, protocol: 'openai', message: raw }).body.error.message
    } else if (isDevelopment && error?.message) {
      msg = error.message
    } else {
      msg = adminSurface ? '服务器内部错误' : '服务器内部错误，请稍后重试 / Internal server error, please retry later.'
    }
    return sendError(res, error, {
      msg,
      requestId,
      fallbackStatus: statusCode,
      ...(!adminSurface
        ? { serverMsg: '服务器内部错误，请稍后重试 / Internal server error, please retry later.' }
        : {}),
    })
  }

  // 非管理面（中转协议等）：按入站协议输出标准嵌套 error 信封 + 中英双语文案
  let code = 'internal_server_error'
  let userMessage = '服务器内部错误，请稍后重试 / Something went wrong. Please retry later.'
  if (statusCode === 400) {
    const isJsonSyntax = error?.name === 'SyntaxError' || error?.type === 'entity.parse.failed'
    code = isJsonSyntax ? 'invalid_json' : error?.code || 'invalid_request_error'
    userMessage = isJsonSyntax
      ? '请求体 JSON 格式无效 / Invalid JSON body.'
      : error?.message || '请求参数无效 / Invalid request.'
  } else if (statusCode === 413) {
    code = 'payload_too_large'
    userMessage = '请求体大小超出限制 / Request body size exceeds limit.'
  } else if (statusCode === 408) {
    code = 'request_timeout'
    userMessage = '请求处理超时，请稍后重试 / Request took too long to process.'
  } else if (statusCode === 503) {
    code = 'service_unavailable'
    userMessage = '服务暂时不可用，请稍后重试 / Service temporarily unavailable, please retry later.'
  } else if (isDevelopment && error?.message) {
    userMessage = error.message
  }

  const extra = {
    requestId,
    timestamp: new Date().toISOString(),
  }
  if (isDevelopment) {
    extra.stack = error?.stack
    extra.url = httpAccessLog.sanitizeUrlForLog(req.originalUrl)
    extra.method = req.method
  }
  const gatewayError = buildGatewayClientError({
    req,
    statusCode,
    code,
    message: isDevelopment && error?.message ? error.message : userMessage,
    extra,
  })
  return res.status(gatewayError.statusCode).json(gatewayError.body)
}

// 请求大小限制中间件
export const requestSizeLimit = (req, res, next) => {
  const maxSize = requestResourcesConfig.maxBodyBytes
  const MAX_SIZE_MB = maxSize / 1024 / 1024
  const contentLength = parseInt(req.headers['content-length'] || '0')

  if (contentLength > maxSize) {
    logger.security(`Request too large: ${contentLength} bytes from ${req.ip}`)
    if (isManagementJsonPath(req)) {
      const requestPath = stripQuery(req?.originalUrl || req?.url || '')
      const adminSurface = requestPath.startsWith('/admin') || requestPath.startsWith('/web')
      return sendAuthFail(
        res,
        413,
        adminSurface
          ? `请求体大小超出限制（上限 ${MAX_SIZE_MB}MB）`
          : `请求体大小超出限制（上限 ${MAX_SIZE_MB}MB） / Request body size exceeds limit (${MAX_SIZE_MB}MB).`,
      )
    }
    return res.status(413).json(
      buildGatewayClientError({
        req,
        statusCode: 413,
        code: 'payload_too_large',
        message: `请求体大小超出限制（上限 ${MAX_SIZE_MB}MB） / Request body size exceeds limit (${MAX_SIZE_MB}MB).`,
        extra: { limit: `${MAX_SIZE_MB}MB` },
      }).body,
    )
  }

  return next()
}

const PRE_BODY_RELAY_PATH_RE =
  /^\/(?:api\/v1|v1|v1beta|claude|openai|azure|gemini|droid|grok|responses|r\/[^/]+)(?:\/|$)/i

// 正文解析与在途内存预占前的轻量快拒门控：
// 1. 仅拒绝已明确无效/禁用/过期/额度耗尽的带体写请求，避免数百 MB 无效大包进入 V8 堆后再 401/402
// 2. 严禁缓存或复用鉴权快照，放行后正式 authenticateApiKey 仍实时复验 Redis（防上传期间禁用/换 Key/超额）
export const preBodyRelayAuthGuard = async (req, res, next) => {
  try {
    if (!['POST', 'PUT', 'PATCH'].includes(req.method)) {
      return next()
    }
    const hasBody = Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'] !== undefined
    if (!hasBody) {
      return next()
    }
    const requestPath = stripQuery(req.originalUrl || req.url || '')
    if (
      isManagementJsonPath(req) ||
      requestPath.startsWith('/payment/') ||
      requestPath.startsWith('/admin-next') ||
      !PRE_BODY_RELAY_PATH_RE.test(requestPath)
    ) {
      return next()
    }
    const apiKey = extractApiKey(req)
    const isDisconnected = () =>
      Boolean(res.destroyed || res.writableEnded || res.closed || req.aborted || req.destroyed)
    const fastReject = (statusCode, payload) => {
      if (isDisconnected()) {
        return undefined
      }
      res.setHeader('Connection', 'close')
      return res.status(statusCode).json(payload)
    }
    if (!apiKey) {
      const authError = formatApiKeyAuthError('Missing API key')
      return fastReject(
        authError.statusCode,
        buildGatewayClientError({
          req,
          statusCode: authError.statusCode,
          code: authError.code,
          message: authError.message,
        }).body,
      )
    }
    if (apiKey.length < 10 || apiKey.length > 512) {
      const authError = formatApiKeyAuthError('Invalid API key format')
      return fastReject(
        authError.statusCode,
        buildGatewayClientError({
          req,
          statusCode: authError.statusCode,
          code: authError.code,
          message: authError.message,
        }).body,
      )
    }
    // 仅只读校验，禁止提前激活首次使用型（first_use）Key
    const validation = await apiKeyService.validateApiKey(apiKey, { skipActivation: true })
    if (isDisconnected()) {
      return undefined
    }
    if (!validation.valid) {
      const selfRenewalEnabled =
        validation.error === 'API key has expired' ? await apiKeySelfRenewalSettingsService.isEnabledSafe() : false
      if (isDisconnected()) {
        return undefined
      }
      const authError = formatApiKeyAuthError(validation.error, { selfRenewalEnabled })
      return fastReject(
        authError.statusCode,
        buildGatewayClientError({
          req,
          statusCode: authError.statusCode,
          code: authError.code,
          message: authError.message,
        }).body,
      )
    }
    const { keyData } = validation
    const isPrepaid = keyData.billingMode === 'prepaid'
    if (isPrepaid) {
      const prepaidBalance = await balanceLedger.get(keyData.id)
      if (isDisconnected()) {
        return undefined
      }
      if (prepaidBalance <= 0) {
        return fastReject(
          402,
          buildGatewayClientError({
            req,
            statusCode: 402,
            type: 'insufficient_quota',
            code: 'prepaid_balance_exhausted',
            message: '预付费余额已用尽，请先充值 / Prepaid balance exhausted. Please recharge.',
            extra: { balance: prepaidBalance },
          }).body,
        )
      }
    } else {
      const dailyCostLimit = keyData.dailyCostLimit || 0
      const dailyCost = keyData.dailyCost || 0
      if (dailyCostLimit > 0 && dailyCost >= dailyCostLimit) {
        return fastReject(
          402,
          buildGatewayClientError({
            req,
            statusCode: 402,
            type: 'insufficient_quota',
            code: 'daily_cost_limit_exceeded',
            message: `已达到每日费用限制 ($${dailyCostLimit}) / Daily cost limit ($${dailyCostLimit}) exceeded.`,
            extra: { currentCost: dailyCost, costLimit: dailyCostLimit },
          }).body,
        )
      }
      const totalCostLimit = keyData.totalCostLimit || 0
      const totalCost = keyData.totalCost || 0
      if (totalCostLimit > 0 && totalCost >= totalCostLimit) {
        return fastReject(
          402,
          buildGatewayClientError({
            req,
            statusCode: 402,
            type: 'insufficient_quota',
            code: 'total_cost_limit_exceeded',
            message: `已达到总费用限制 ($${totalCostLimit}) / Total cost limit ($${totalCostLimit}) exceeded.`,
            extra: { currentCost: totalCost, costLimit: totalCostLimit },
          }).body,
        )
      }
    }
    if (isDisconnected()) {
      return undefined
    }
    return next()
  } catch (error) {
    logger.warn('preBodyRelayAuthGuard failed, falling back to formal auth:', error)
    if (res.destroyed || res.writableEnded || res.closed || req.aborted || req.destroyed) {
      return undefined
    }
    return next()
  }
}
