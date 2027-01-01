import { startRequestTiming, finishRequestTiming } from '../common/request_timing.js'
import { config } from '../../config/config.js'
import { apiKeyService } from '../modules/apikey/apikey_service.js'
import { logger } from '../common/logger.js'
import * as httpAccessLog from '../common/http_access_log.js'
import { redis } from './redis.js'
import { ClientValidator } from '../common/validator_client_validator.js'
import { ClaudeCodeValidator } from '../common/validator_client_claude_code_validator.js'
import { claudeRelayConfigService } from '../modules/relay/relay_claude_relay_config_service.js'
import { calculateWaitTimeStats } from '../common/stats_helper.js'
import { isClaudeFamilyModel } from '../modules/relay/relay_model_helper.js'
import { assertModelAccess, getRequestModels, modelAccessErrorBody } from '../modules/relay/relay_model_access.js'
import { rejectResponsesBackground } from '../modules/relay/relay_responses_configuration.js'
import { checkRelayPricing } from '../modules/relay/relay_pricing_admission.js'
import { RedisKeys, TTL } from './redis_key.js'
import { RedisLua } from './redis_lua.js'
import { balanceLedger } from '../modules/payment/payment_balance_ledger.js'
import * as groupPolicy from '../modules/account/account_group_policy.js'
import crypto from 'node:crypto'
import { env } from '../../config/env.js'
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
import { stripQuery, isManagementJsonPath } from './middleware_error_handler.js'

// 向后兼容重导出：拆分后的独立中间件仍经本入口统一对外暴露
export {
  authenticateAdmin,
  authenticateUser,
  authenticateUserOrAdmin,
  requireAdmin,
} from '../modules/admin/admin_auth_middleware.js'
export { corsMiddleware } from './middleware_cors.js'
export { requestLogger } from './middleware_access_log.js'
export {
  isManagementJsonPath,
  securityMiddleware,
  errorHandler,
  requestSizeLimit,
} from './middleware_error_handler.js'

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
      groupCostInput: groupPolicy.groupCostInput(
        req.body,
        req._crsRequestBodyBytes ?? req.headers['content-length'],
        req._crsBillingModel,
        validation.keyData.serviceRates,
      ),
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

const PRE_BODY_RELAY_PATH_RE =
  /^\/(?:api\/v1|v1|v1beta|claude|openai|azure|gemini|droid|grok|responses|r\/[^/]+)(?:\/|$)/i

// 仅对大包（> 256KB）或未知长度 chunked 写请求在前置门控触发 Redis 全量校验；
// 占 99% 流量的常规小请求只做 O(1) 头部格式快拒，随后由正式 authenticateApiKey 实时校验 Redis，避免双重全量鉴权。
export const PRE_BODY_AUTH_REDIS_THRESHOLD_BYTES = 256 * 1024

// 正文解析与在途内存预占前的轻量快拒门控：
// 1. 对全部带体写请求执行零 Redis 的 API Key 存在性/长度格式快拒
// 2. 仅对大包（content-length > 256KB）或 transfer-encoding: chunked 提前查 Redis 拒绝无效/欠费大包，避免打爆 V8 堆
// 3. 严禁缓存或复用鉴权快照，放行后正式 authenticateApiKey 仍实时复验 Redis（防上传期间禁用/换 Key/超额）
export const preBodyRelayAuthGuard = async (req, res, next) => {
  try {
    if (!['POST', 'PUT', 'PATCH'].includes(req.method)) {
      return next()
    }
    const contentLength = Number(req.headers['content-length'])
    const hasChunked = req.headers['transfer-encoding'] !== undefined
    const hasBody = (Number.isFinite(contentLength) && contentLength > 0) || hasChunked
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
    const thresholdBytes =
      Number.isFinite(Number(config.security?.preBodyAuthMinBytes)) && Number(config.security.preBodyAuthMinBytes) >= 0
        ? Number(config.security.preBodyAuthMinBytes)
        : PRE_BODY_AUTH_REDIS_THRESHOLD_BYTES
    const needsPreBodyRedisCheck = hasChunked || (Number.isFinite(contentLength) && contentLength > thresholdBytes)
    if (!needsPreBodyRedisCheck) {
      return next()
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
