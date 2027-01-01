import * as openaiAccountService from '../account/account_openai_service.js'
import { getRouteAccount } from './relay_routing_service.js'
import { scopeRouteSession } from './relay_route_context.js'
import { assertModelAccess } from './relay_model_access.js'
import { openaiResponsesAccountService } from '../account/account_openai_responses_service.js'
import { accountGroupService } from '../account/account_group_service.js'
import * as groupPolicy from '../account/account_group_policy.js'
import { redis } from '../../infra/redis.js'
import { logger } from '../../common/logger.js'
import * as upstreamErrorHelper from './relay_upstream_error_helper.js'
import { RedisKeys, TTL } from '../../infra/redis_key.js'
import { config as appConfig } from '../../../config/config.js'
import {
  isSchedulable,
  isAutoProtectionDisabled,
  sortAccountsByPriority,
  getMappedModelName,
} from '../../common/common_helper.js'
import { collectOpenAIModelSelectCandidates } from './relay_openai_model_alias.js'
import { buildStickyScope, scopeStickySessionHash, StickyScopeTracker } from './relay_sticky_scope.js'
class UnifiedOpenAIScheduler {
  constructor() {
    this._stickyTracker = new StickyScopeTracker()
  }
  // 辅助方法：检查账户是否被限流（兼容字符串和对象格式）
  _isRateLimited(rateLimitStatus) {
    if (!rateLimitStatus) {
      return false
    }

    // 兼容字符串格式（Redis 原始数据）
    if (typeof rateLimitStatus === 'string') {
      return rateLimitStatus === 'limited'
    }

    // 兼容对象格式（getAllAccounts 返回的数据）
    if (typeof rateLimitStatus === 'object') {
      if (rateLimitStatus.isRateLimited === false) {
        return false
      }
      // 检查对象中的 status 字段
      return rateLimitStatus.status === 'limited' || rateLimitStatus.isRateLimited === true
    }

    return false
  }

  // 判断账号是否带有限流标记（即便已过期，用于自动恢复）
  _hasRateLimitFlag(rateLimitStatus) {
    if (!rateLimitStatus) {
      return false
    }

    if (typeof rateLimitStatus === 'string') {
      return rateLimitStatus === 'limited'
    }

    if (typeof rateLimitStatus === 'object') {
      return rateLimitStatus.status === 'limited' || rateLimitStatus.isRateLimited === true
    }

    return false
  }

  // 确保账号在调度前完成限流恢复与 schedulable 校正
  async _ensureAccountReadyForScheduling(account, accountId, { sanitized = true } = {}) {
    const hasRateLimitFlag = this._hasRateLimitFlag(account.rateLimitStatus)
    let rateLimitChecked = false
    let stillLimited = false

    const accountSchedulable = isSchedulable(account.schedulable)

    if (!accountSchedulable) {
      if (!hasRateLimitFlag) {
        return { canUse: false, reason: 'not_schedulable' }
      }

      stillLimited = await this.isAccountRateLimited(accountId, account)
      rateLimitChecked = true
      if (stillLimited) {
        return { canUse: false, reason: 'rate_limited' }
      }

      // 限流已恢复，矫正本地状态
      if (sanitized) {
        account.schedulable = true
      } else {
        account.schedulable = 'true'
      }
      logger.info(`OpenAI账号 ${account.name || accountId} 已解除限流，恢复调度权限`)
    }

    if (hasRateLimitFlag) {
      if (!rateLimitChecked) {
        stillLimited = await this.isAccountRateLimited(accountId, account)
        rateLimitChecked = true
      }
      if (stillLimited) {
        return { canUse: false, reason: 'rate_limited' }
      }

      // 更新本地限流状态，避免重复判定
      if (sanitized) {
        account.rateLimitStatus = {
          status: 'normal',
          isRateLimited: false,
          rateLimitedAt: null,
          rateLimitResetAt: null,
          minutesRemaining: 0,
        }
      } else {
        account.rateLimitStatus = 'normal'
        account.rateLimitedAt = null
        account.rateLimitResetAt = null
      }

      if (account.status === 'rateLimited') {
        account.status = 'active'
      }
    }

    if (!rateLimitChecked && this._isRateLimited(account.rateLimitStatus)) {
      stillLimited = await this.isAccountRateLimited(accountId, account)
      if (stillLimited) {
        return { canUse: false, reason: 'rate_limited' }
      }
    }

    return { canUse: true }
  }

  // OpenAI-Responses 订阅/预算硬门单一判定（开关不豁免，无自愈语义）：订阅过期 + 每日预算(方案甲)
  // 所有 openai-responses 选号/复检/分组路径统一调用此处，避免漏检漂移；
  // schedulable 含限流自愈语义，由各路径单独处理，不并入此处
  _openaiResponsesBudgetBlocked(account) {
    if (openaiResponsesAccountService.isSubscriptionExpired(account)) {
      return 'subscription_expired'
    }
    if (openaiResponsesAccountService.isAccountQuotaExceeded(account)) {
      return 'quota_exceeded'
    }
    return null
  }

  // 模型支持检查：
  // - openai-responses：allowedModels 白名单（空=全开）+ supportedModels 仅做改名不限制
  // - openai：supportedModels 数组白名单（未配置/空=全支持）
  _isOpenAIModelSupported(account, accountType, requestedModel, precomputedCandidates = null) {
    // 统一解析 Redis/JSON 字符串后再判空，避免 "[]".length===2 被当成有限制
    const parseMaybeJsonList = (raw) => {
      if (raw === undefined || raw === null) {
        return null
      }
      if (Array.isArray(raw)) {
        return raw
      }
      if (typeof raw === 'string') {
        const trimmed = raw.trim()
        if (!trimmed) {
          return []
        }
        try {
          return JSON.parse(trimmed)
        } catch {
          return [trimmed]
        }
      }
      if (typeof raw === 'object') {
        return raw
      }
      return null
    }

    // 无 requestedModel（如 WS 握手）：不能验证白名单，有限制的账户一律不选，
    // 避免事后才发现模型不支持。仅「未配置/空名单=全支持」的账户可入选。
    if (!requestedModel) {
      if (accountType === 'openai-responses') {
        const allowedRaw = parseMaybeJsonList(account.allowedModels)
        if (allowedRaw === null) {
          return true
        }
        const allowed = Array.isArray(allowedRaw)
          ? allowedRaw.filter((item) => typeof item === 'string' && item.trim())
          : Object.keys(allowedRaw || {})
        return allowed.length === 0
      }
      if (accountType === 'openai') {
        const supportedRaw = parseMaybeJsonList(account.supportedModels)
        if (supportedRaw === null) {
          return true
        }
        if (Array.isArray(supportedRaw)) {
          return supportedRaw.filter((item) => typeof item === 'string' && item.trim()).length === 0
        }
        if (typeof supportedRaw === 'object') {
          return Object.keys(supportedRaw).length === 0
        }
        return true
      }
      return true
    }

    if (accountType === 'openai-responses') {
      const allowedRaw = parseMaybeJsonList(account.allowedModels)
      const allowed = Array.isArray(allowedRaw)
        ? (allowedRaw || []).filter((item) => typeof item === 'string' && item.trim())
        : allowedRaw && typeof allowedRaw === 'object'
          ? Object.keys(allowedRaw)
          : []
      if (allowed.length === 0) {
        return true
      }
      // 候选：原始请求名 + 公开别名 + 账户映射目标
      const candidates = new Set(precomputedCandidates || collectOpenAIModelSelectCandidates(requestedModel))
      const mapped = getMappedModelName(account.supportedModels, requestedModel)
      if (mapped) {
        candidates.add(String(mapped))
      }
      for (const candidate of candidates) {
        const lower = String(candidate).toLowerCase()
        if (allowed.some((m) => String(m).toLowerCase() === lower)) {
          return true
        }
      }
      return false
    }

    if (accountType !== 'openai') {
      return true
    }
    // Redis 可能存 JSON 字符串；解析后再判白名单
    let supportedModels = parseMaybeJsonList(account.supportedModels)
    if (supportedModels === null) {
      return true
    }
    if (typeof supportedModels === 'string') {
      const trimmed = supportedModels.trim()
      if (!trimmed) {
        return true
      }
      try {
        supportedModels = JSON.parse(trimmed)
      } catch {
        supportedModels = [trimmed]
      }
    }
    if (!supportedModels || (Array.isArray(supportedModels) && supportedModels.length === 0)) {
      return true
    }
    if (
      supportedModels &&
      typeof supportedModels === 'object' &&
      !Array.isArray(supportedModels) &&
      Object.keys(supportedModels).length === 0
    ) {
      return true
    }
    const list = Array.isArray(supportedModels)
      ? supportedModels.filter((item) => typeof item === 'string' && item.trim())
      : Object.keys(supportedModels || {}).filter((item) => typeof item === 'string' && item.trim())
    if (list.length === 0) {
      return true
    }
    const candidates = precomputedCandidates || collectOpenAIModelSelectCandidates(requestedModel)
    for (const candidate of candidates) {
      const lower = String(candidate).toLowerCase()
      if (list.some((m) => String(m).toLowerCase() === lower)) {
        return true
      }
    }
    return false
  }

  // [人工决策-2026-06-03 14:51:27] OpenAI OAuth token 失效统一处理(单一实现：共享池/dedicated/_isAccountAvailable 都调它,
  // 避免两套实现漂移)。返回有效 token 的账户(过期可刷新者返回刷新后的最新账户);死号或刷新失败返回 null。
  async _ensureOpenAITokenValid(account, accountId) {
    if (!openaiAccountService.isTokenExpired(account)) {
      return account
    }
    if (!account.refreshToken) {
      logger.warn(`OpenAI account ${accountId} token expired and no refresh token available`)
      return null
    }
    try {
      await openaiAccountService.refreshAccountToken(accountId)
      return await openaiAccountService.getAccount(accountId)
    } catch (refreshError) {
      logger.error(`Failed to refresh token for OpenAI account ${accountId}:`, refreshError.message)
      return null
    }
  }

  // 统一调度OpenAI账号
  async selectAccountForApiKey(apiKeyData, sessionHash = null, requestedModel = null, options = {}) {
    assertModelAccess(apiKeyData, requestedModel)
    try {
      const route = apiKeyData._relayRoute
      if (route) {
        if (route.provider !== 'openai') {
          throw new Error('入口与 OpenAI 调度器不匹配')
        }
        if (route.binding.startsWith('group:')) {
          return await this.selectAccountFromGroup(
            route.binding.slice(6),
            sessionHash,
            requestedModel,
            apiKeyData,
            options,
          )
        }
        const target = await getRouteAccount(route.provider, route.binding)
        if (
          !target ||
          options.excludedAccountIds?.has(target.accountId) ||
          !(await this._isAccountAvailable(target.accountId, target.accountType, requestedModel))
        ) {
          const error = new Error('入口绑定账号当前不可用')
          error.statusCode = 503
          throw error
        }
        return { accountId: target.accountId, accountType: target.accountType }
      }
      // 如果API Key绑定了专属账户或分组，优先使用
      if (apiKeyData.openaiAccountId) {
        // 检查是否是分组
        if (apiKeyData.openaiAccountId.startsWith('group:')) {
          const groupId = apiKeyData.openaiAccountId.replace('group:', '')
          logger.debug(`API key ${apiKeyData.name} is bound to group ${groupId}, selecting from group`)
          return await this.selectAccountFromGroup(groupId, sessionHash, requestedModel, apiKeyData, options)
        }

        // 普通专属账户 - 根据前缀判断是 OpenAI 还是 OpenAI-Responses 类型
        let boundAccount = null
        let accountType = 'openai'

        // 检查是否有 responses: 前缀（用于区分 OpenAI-Responses 账户）
        if (apiKeyData.openaiAccountId.startsWith('responses:')) {
          const accountId = apiKeyData.openaiAccountId.replace('responses:', '')
          boundAccount = await openaiResponsesAccountService.getAccount(accountId)
          accountType = 'openai-responses'
        } else {
          // 普通 OpenAI 账户
          boundAccount = await openaiAccountService.getAccount(apiKeyData.openaiAccountId)
          accountType = 'openai'
        }

        const autoOff = isAutoProtectionDisabled(boundAccount)
        const isActiveBoundAccount =
          boundAccount &&
          !options.excludedAccountIds?.has(boundAccount.id) &&
          (boundAccount.isActive === true || boundAccount.isActive === 'true') &&
          (autoOff || (boundAccount.status !== 'error' && boundAccount.status !== 'unauthorized'))

        if (isActiveBoundAccount) {
          // [人工决策-2026-06-02 23:30:05] 专属绑定开关 ON：暴力打，跳过 temp/限流/schedulable 自动暂停；
          // 订阅过期/模型支持为硬约束仍校验
          // 检查是否临时不可用
          const isTempUnavailable = autoOff
            ? false
            : await upstreamErrorHelper.isTempUnavailable(boundAccount.id, accountType)
          if (isTempUnavailable) {
            logger.warn(
              `Bound ${accountType} account ${boundAccount.name} temporarily unavailable, falling back to pool`,
            )
            // 不 throw，让代码继续走到共享池选择
          } else {
            if (accountType === 'openai') {
              // schedulable 硬门：手动停用始终生效（开关不豁免）
              if (!isSchedulable(boundAccount.schedulable)) {
                const errorMsg = `Dedicated account ${boundAccount.name} is not schedulable`
                logger.warn(`${errorMsg}`)
                const error = new Error(errorMsg)
                error.statusCode = 403
                throw error
              }
              // [人工决策-2026-06-03 14:51:27] token 失效：统一走 _ensureOpenAITokenValid(单一实现);死号/刷新失败抛 401
              const freshBound = await this._ensureOpenAITokenValid(boundAccount, boundAccount.id)
              if (!freshBound) {
                const errorMsg = `Dedicated account ${boundAccount.name} token expired or refresh failed`
                logger.warn(`${errorMsg}`)
                const error = new Error(errorMsg)
                error.statusCode = 401
                throw error
              }
              boundAccount = freshBound
              if (!autoOff) {
                const readiness = await this._ensureAccountReadyForScheduling(boundAccount, boundAccount.id, {
                  sanitized: false,
                })

                if (!readiness.canUse) {
                  const isRateLimited = readiness.reason === 'rate_limited'
                  const errorMsg = isRateLimited
                    ? `Dedicated account ${boundAccount.name} is currently rate limited`
                    : `Dedicated account ${boundAccount.name} is not schedulable`
                  logger.warn(`${errorMsg}`)
                  const error = new Error(errorMsg)
                  error.statusCode = isRateLimited ? 429 : 403
                  throw error
                }
              }
            } else {
              if (!autoOff) {
                const hasRateLimitFlag = this._isRateLimited(boundAccount.rateLimitStatus)
                if (hasRateLimitFlag) {
                  const isRateLimitCleared = await openaiResponsesAccountService.checkAndClearRateLimit(boundAccount.id)
                  if (!isRateLimitCleared) {
                    const errorMsg = `Dedicated account ${boundAccount.name} is currently rate limited`
                    logger.warn(`${errorMsg}`)
                    const error = new Error(errorMsg)
                    error.statusCode = 429 // Too Many Requests - 限流
                    throw error
                  }
                  // 限流已解除，刷新账户最新状态，确保后续调度信息准确
                  boundAccount = await openaiResponsesAccountService.getAccount(boundAccount.id)
                  if (!boundAccount) {
                    const errorMsg = `Dedicated account ${apiKeyData.openaiAccountId} not found after rate limit reset`
                    logger.warn(`${errorMsg}`)
                    const error = new Error(errorMsg)
                    error.statusCode = 404
                    throw error
                  }
                }
              }

              // schedulable 硬门：手动停用始终生效（开关不豁免）
              if (!isSchedulable(boundAccount.schedulable)) {
                const errorMsg = `Dedicated account ${boundAccount.name} is not schedulable`
                logger.warn(`${errorMsg}`)
                const error = new Error(errorMsg)
                error.statusCode = 403 // Forbidden - 调度被禁止
                throw error
              }

              // 订阅/预算硬门走同一单一判定 _openaiResponsesBudgetBlocked；dedicated 仅附加专属错误码(403订阅/402预算)
              const budgetBlock = this._openaiResponsesBudgetBlocked(boundAccount)
              if (budgetBlock) {
                const isQuota = budgetBlock === 'quota_exceeded'
                const errorMsg = isQuota
                  ? `Dedicated account ${boundAccount.name} daily quota exceeded`
                  : `Dedicated account ${boundAccount.name} subscription has expired`
                logger.warn(`${errorMsg}`)
                const error = new Error(errorMsg)
                error.statusCode = isQuota ? 402 : 403
                throw error
              }
            }

            // 专属账户模型硬门：openai 与 openai-responses 统一走 _isOpenAIModelSupported
            if (requestedModel && !this._isOpenAIModelSupported(boundAccount, accountType, requestedModel)) {
              const errorMsg = `Dedicated account ${boundAccount.name} does not support model ${requestedModel}`
              logger.warn(`${errorMsg}`)
              const error = new Error(errorMsg)
              error.statusCode = 400
              throw error
            }

            logger.debug(
              `Using bound dedicated ${accountType} account: ${boundAccount.name} (${boundAccount.id}) for API key ${apiKeyData.name}`,
            )
            // 更新账户的最后使用时间
            if (apiKeyData._ops) {
              apiKeyData._ops.reason = 'Key 绑定专属账户'
            }
            await this.updateAccountLastUsed(boundAccount.id, accountType)
            return {
              accountId: boundAccount.id,
              accountType,
            }
          }
        } else {
          // 专属账户不可用时直接报错，不降级到共享池
          let errorMsg
          if (!boundAccount) {
            errorMsg = `Dedicated account ${apiKeyData.openaiAccountId} not found`
          } else if (!(boundAccount.isActive === true || boundAccount.isActive === 'true')) {
            errorMsg = `Dedicated account ${boundAccount.name} is not active`
          } else if (boundAccount.status === 'unauthorized') {
            errorMsg = `Dedicated account ${boundAccount.name} is unauthorized`
          } else if (boundAccount.status === 'error') {
            errorMsg = `Dedicated account ${boundAccount.name} is not available (error status)`
          } else {
            errorMsg = `Dedicated account ${boundAccount.name} is not available (inactive or forbidden)`
          }
          logger.warn(`${errorMsg}`)
          const error = new Error(errorMsg)
          error.statusCode = boundAccount ? 403 : 404 // Forbidden 或 Not Found
          throw error
        }
      }

      // 如果有会话哈希，检查是否有已映射的账户（按共享池+API Key命名空间严格隔离）
      const excluded = options.excludedAccountIds
      const sharedStickyScope = buildStickyScope({ kind: 'shared', apiKeyId: apiKeyData?.id || null })
      if (sessionHash) {
        const mappedAccount = await this._getSessionMapping(sessionHash, sharedStickyScope)
        if (mappedAccount && !excluded?.has(mappedAccount.accountId)) {
          // 粘性命中必须复验共享池准入（非独占分组成员、非 dedicated 专属号）+ 模型与可用性策略
          const isSharedEligible = await this._isAccountEligibleForSharedPool(
            mappedAccount.accountId,
            mappedAccount.accountType,
          )
          const isAvailable =
            isSharedEligible &&
            (await this._isAccountAvailable(mappedAccount.accountId, mappedAccount.accountType, requestedModel))
          if (isAvailable) {
            // 智能会话续期（续期 unified 映射键，按配置）
            await this._extendSessionMappingTTL(sessionHash, sharedStickyScope)
            logger.debug(
              `Using sticky session account: ${mappedAccount.accountId} (${mappedAccount.accountType}) for session ${sessionHash}`,
            )
            // 更新账户的最后使用时间
            await this.updateAccountLastUsed(mappedAccount.accountId, mappedAccount.accountType)
            if (apiKeyData._ops) {
              apiKeyData._ops.reason = '复用已验证的会话账户'
            }
            return mappedAccount
          } else {
            logger.warn(
              `Mapped account ${mappedAccount.accountId} is no longer eligible/available for shared pool, selecting new account`,
            )
            await this._deleteSessionMapping(sessionHash, sharedStickyScope)
          }
        }
      }

      // 获取所有可用账户
      const allAvailable = await this._getAllAvailableAccounts(apiKeyData, requestedModel)
      const availableAccounts = excluded?.size
        ? allAvailable.filter((item) => !excluded.has(item.accountId))
        : allAvailable

      if (availableAccounts.length === 0) {
        // 提供更详细的错误信息
        if (requestedModel) {
          const error = new Error(`No available OpenAI accounts support the requested model: ${requestedModel}`)
          error.statusCode = 400 // Bad Request - 模型不支持
          throw error
        } else {
          const error = new Error('No available OpenAI accounts')
          error.statusCode = 402 // Payment Required - 资源耗尽
          throw error
        }
      }

      // 按优先级和最后使用时间排序（与 Claude/Gemini 调度保持一致）
      const sortedAccounts = sortAccountsByPriority(availableAccounts)

      // 选择第一个账户
      const selectedAccount = sortedAccounts[0]
      if (apiKeyData?._ops) {
        apiKeyData._ops.reason = `候选 ${sortedAccounts.length} 个，按优先级与上次使用时间选择`
      }

      // 如果有会话哈希，建立新的隔离映射
      if (sessionHash) {
        await this._setSessionMapping(
          sessionHash,
          selectedAccount.accountId,
          selectedAccount.accountType,
          sharedStickyScope,
        )
        logger.info(
          `Created new sticky session mapping: ${selectedAccount.name} (${selectedAccount.accountId}, ${selectedAccount.accountType}) for session ${sessionHash}`,
        )
      }

      logger.debug(
        `Selected account: ${selectedAccount.name} (${selectedAccount.accountId}, ${selectedAccount.accountType}, priority: ${selectedAccount.priority || 50}) for API key ${apiKeyData.name}`,
      )

      // 更新账户的最后使用时间
      await this.updateAccountLastUsed(selectedAccount.accountId, selectedAccount.accountType)

      return {
        accountId: selectedAccount.accountId,
        accountType: selectedAccount.accountType,
      }
    } catch (error) {
      logger.error('Failed to select account for API key:', error)
      throw error
    }
  }

  // 获取所有可用账户（仅共享池）
  async _getAllAvailableAccounts(apiKeyData, requestedModel = null) {
    const availableAccounts = []

    // 注意：专属账户的处理已经在 selectAccountForApiKey 中完成
    // 这里只处理共享池账户
    const exclusiveMemberIds = await groupPolicy.collectExclusiveMemberIds(accountGroupService, 'openai')

    // 预计算一次请求模型候选集，避免在多账号循环内重复生成别名
    const precomputedCandidates = requestedModel ? collectOpenAIModelSelectCandidates(requestedModel) : null

    // 获取所有OpenAI账户（共享池）
    const openaiAccounts = await openaiAccountService.getAllAccounts()
    const openaiCandidates = []
    for (let account of openaiAccounts) {
      if (exclusiveMemberIds.has(account.id || account.accountId)) {
        continue
      }
      const autoOff = isAutoProtectionDisabled(account)
      if (
        account.isActive &&
        isSchedulable(account.schedulable) &&
        (account.accountType === 'shared' || !account.accountType) // 兼容旧数据
      ) {
        const accountId = account.id || account.accountId

        // token 自愈优先于旧状态过滤：避免历史 status=error 把可刷新账户挡在 helper 之前
        const freshAccount = await this._ensureOpenAITokenValid(account, accountId)
        if (!freshAccount) {
          continue
        }
        account = freshAccount

        if (!autoOff) {
          const readiness = await this._ensureAccountReadyForScheduling(account, accountId, {
            sanitized: true,
          })

          if (!readiness.canUse) {
            if (readiness.reason === 'rate_limited') {
              logger.debug(`跳过 OpenAI 账号 ${account.name} - 仍处于限流状态`)
            } else {
              logger.debug(`跳过 OpenAI 账号 ${account.name} - 已被管理员禁用调度`)
            }
            continue
          }
        }

        if (!autoOff && (account.status === 'error' || account.status === 'unauthorized')) {
          continue
        }

        if (requestedModel) {
          const modelSupported = this._isOpenAIModelSupported(account, 'openai', requestedModel, precomputedCandidates)
          if (!modelSupported) {
            logger.debug(`Skipping OpenAI account ${account.name} - doesn't support model ${requestedModel}`)
            continue
          }
        }

        openaiCandidates.push({ account, accountId, autoOff })
      }
    }

    const openaiTempMap =
      openaiCandidates.some(({ autoOff }) => !autoOff) &&
      typeof upstreamErrorHelper.batchIsTempUnavailable === 'function'
        ? await upstreamErrorHelper.batchIsTempUnavailable(
            openaiCandidates
              .filter(({ autoOff }) => !autoOff)
              .map(({ accountId }) => ({ accountId, accountType: 'openai' })),
          )
        : null

    for (const { account, accountId, autoOff } of openaiCandidates) {
      if (!autoOff) {
        const isTempUnavailable = openaiTempMap
          ? Boolean(openaiTempMap.get(`openai:${accountId}`))
          : await upstreamErrorHelper.isTempUnavailable(accountId, 'openai')
        if (isTempUnavailable) {
          logger.debug(`Skipping openai account ${account.name} - temporarily unavailable`)
          continue
        }
      }
      availableAccounts.push({
        ...account,
        accountId: account.id,
        accountType: 'openai',
        priority: parseInt(account.priority) || 50,
        lastUsedAt: account.lastUsedAt || '0',
      })
    }

    // 获取所有 OpenAI-Responses 账户（共享池）
    const openaiResponsesAccounts = await openaiResponsesAccountService.getAllAccounts()
    const responsesCandidates = []
    for (const account of openaiResponsesAccounts) {
      if (exclusiveMemberIds.has(account.id || account.accountId)) {
        continue
      }
      if (
        isAutoProtectionDisabled(account) &&
        (account.isActive === true || account.isActive === 'true') &&
        isSchedulable(account.schedulable) &&
        (account.accountType === 'shared' || !account.accountType)
      ) {
        const budgetBlock = this._openaiResponsesBudgetBlocked(account)
        if (budgetBlock) {
          logger.debug(`Skipping OpenAI-Responses account ${account.name} - ${budgetBlock}`)
          continue
        }
        if (!this._isOpenAIModelSupported(account, 'openai-responses', requestedModel, precomputedCandidates)) {
          logger.debug(`Skipping OpenAI-Responses account ${account.name} - model not allowed: ${requestedModel}`)
          continue
        }
        responsesCandidates.push({ account, autoOff: true })
        continue
      }
      if (
        (account.isActive === true || account.isActive === 'true') &&
        account.status !== 'error' &&
        (account.accountType === 'shared' || !account.accountType)
      ) {
        const hasRateLimitFlag = this._hasRateLimitFlag(account.rateLimitStatus) || account.status === 'rateLimited'
        const schedulable = isSchedulable(account.schedulable)

        if (!schedulable && !hasRateLimitFlag) {
          logger.debug(`Skipping OpenAI-Responses account ${account.name} - not schedulable`)
          continue
        }

        let isRateLimitCleared
        if (hasRateLimitFlag) {
          if (this._hasRateLimitFlag(account.rateLimitStatus)) {
            isRateLimitCleared = await openaiResponsesAccountService.checkAndClearRateLimit(account.id)
          } else {
            await openaiResponsesAccountService.updateAccount(account.id, {
              status: 'active',
              schedulable: 'true',
            })
            isRateLimitCleared = true
            logger.info(
              `OpenAI-Responses账号 ${account.name} 清除历史遗留限流状态（status=rateLimited 但无 rateLimitStatus）`,
            )
          }

          if (!isRateLimitCleared) {
            logger.debug(`Skipping OpenAI-Responses account ${account.name} - rate limited`)
            continue
          }

          if (!schedulable) {
            account.schedulable = 'true'
            account.status = 'active'
            logger.info(`OpenAI-Responses账号 ${account.name} 已解除限流，恢复调度权限`)
          }
        }

        const budgetBlock = this._openaiResponsesBudgetBlocked(account)
        if (budgetBlock) {
          logger.debug(`Skipping OpenAI-Responses account ${account.name} - ${budgetBlock}`)
          continue
        }

        if (!this._isOpenAIModelSupported(account, 'openai-responses', requestedModel, precomputedCandidates)) {
          logger.debug(`Skipping OpenAI-Responses account ${account.name} - model not allowed: ${requestedModel}`)
          continue
        }
        responsesCandidates.push({ account, autoOff: false })
      }
    }

    const responsesTempMap =
      responsesCandidates.some(({ autoOff }) => !autoOff) &&
      typeof upstreamErrorHelper.batchIsTempUnavailable === 'function'
        ? await upstreamErrorHelper.batchIsTempUnavailable(
            responsesCandidates
              .filter(({ autoOff }) => !autoOff)
              .map(({ account }) => ({ accountId: account.id, accountType: 'openai-responses' })),
          )
        : null

    const responsesConcTargets = responsesCandidates
      .filter(({ account }) => (Number(account.maxConcurrentTasks) || 0) > 0)
      .map(({ account }) => `openai_responses_account:${account.id}`)
    const responsesConcMap =
      responsesConcTargets.length > 0 && typeof redis.batchGetConcurrency === 'function'
        ? await redis.batchGetConcurrency(responsesConcTargets)
        : null

    for (const { account, autoOff } of responsesCandidates) {
      if (!autoOff) {
        const isTempUnavailable = responsesTempMap
          ? Boolean(responsesTempMap.get(`openai-responses:${account.id}`))
          : await upstreamErrorHelper.isTempUnavailable(account.id, 'openai-responses')
        if (isTempUnavailable) {
          logger.debug(`Skipping openai-responses account ${account.name} - temporarily unavailable`)
          continue
        }
      }
      const maxConcurrent = Number(account.maxConcurrentTasks) || 0
      if (maxConcurrent > 0) {
        const currentConcurrency = responsesConcMap
          ? (responsesConcMap.get(`openai_responses_account:${account.id}`) ?? 0)
          : await redis.getOpenaiResponsesAccountConcurrency(account.id)
        if (currentConcurrency >= maxConcurrent) {
          logger.debug(
            `Skipping OpenAI-Responses account ${account.name} - concurrency full ${currentConcurrency}/${maxConcurrent}`,
          )
          continue
        }
      }
      availableAccounts.push({
        ...account,
        accountId: account.id,
        accountType: 'openai-responses',
        priority: parseInt(account.priority) || 50,
        lastUsedAt: account.lastUsedAt || '0',
      })
    }

    return availableAccounts
  }

  // 检查账户是否可用
  async _isAccountAvailable(accountId, accountType, requestedModel = null) {
    try {
      if (accountType === 'openai') {
        const account = await openaiAccountService.getAccount(accountId)
        if (!account || !account.isActive) {
          return false
        }
        if (!this._isOpenAIModelSupported(account, accountType, requestedModel)) {
          return false
        }
        // [人工决策-2026-06-02 23:30:05] 开 disableAutoProtection = 暴力打上游：忽略上游错误类自动暂停
        // (status error/unauthorized、限流、temp_unavailable)；手动停用(isActive/schedulable)始终生效。
        if (!isSchedulable(account.schedulable)) {
          logger.info(`OpenAI account ${accountId} is not schedulable`)
          return false
        }
        // [人工决策-2026-06-03 14:51:27] token 失效：统一走 _ensureOpenAITokenValid(单一实现);死号/刷新失败=不可用
        const validatedAccount = await this._ensureOpenAITokenValid(account, accountId)
        if (!validatedAccount) {
          return false
        }
        const currentAccount = validatedAccount
        if (isAutoProtectionDisabled(currentAccount)) {
          return true
        }
        if (currentAccount.status === 'error' || currentAccount.status === 'unauthorized') {
          return false
        }
        const readiness = await this._ensureAccountReadyForScheduling(currentAccount, accountId, {
          sanitized: false,
        })

        if (!readiness.canUse) {
          if (readiness.reason === 'rate_limited') {
            logger.debug(`OpenAI account ${accountId} still rate limited when checking availability`)
          } else {
            logger.info(`OpenAI account ${accountId} is not schedulable`)
          }
          return false
        }

        const isTempUnavailable = await upstreamErrorHelper.isTempUnavailable(accountId, accountType)
        if (isTempUnavailable) {
          logger.info(`OpenAI account ${accountId} (${accountType}) is temporarily unavailable`)
          return false
        }

        return true
      } else if (accountType === 'openai-responses') {
        const account = await openaiResponsesAccountService.getAccount(accountId)
        if (!account || (account.isActive !== true && account.isActive !== 'true')) {
          return false
        }
        // [人工决策-2026-06-02 23:30:05] apikey 类开 disableAutoProtection = 暴力打：忽略上游错误类自动暂停
        // (status error/unauthorized、限流、temp_unavailable)；手动停用(isActive/schedulable)、订阅、预算(方案甲)始终生效。
        // 硬约束（始终校验，开关不豁免）
        if (!isSchedulable(account.schedulable)) {
          logger.info(`OpenAI-Responses account ${accountId} is not schedulable`)
          return false
        }
        const budgetBlock = this._openaiResponsesBudgetBlocked(account)
        if (budgetBlock) {
          logger.info(`OpenAI-Responses account ${accountId} ${budgetBlock}`)
          return false
        }
        if (!this._isOpenAIModelSupported(account, accountType, requestedModel)) {
          return false
        }
        // 本地硬约束：并发上限
        const maxConcurrent = Number(account.maxConcurrentTasks) || 0
        if (maxConcurrent > 0) {
          const current = await redis.getOpenaiResponsesAccountConcurrency(accountId)
          if (current >= maxConcurrent) {
            logger.debug(`OpenAI-Responses account ${accountId} concurrency full: ${current}/${maxConcurrent}`)
            return false
          }
        }
        // 开关 ON：忽略上游错误类
        if (isAutoProtectionDisabled(account)) {
          return true
        }
        if (account.status === 'error' || account.status === 'unauthorized') {
          return false
        }
        // 仅在账号带限流标记时检查并清除过期的限流状态，避免正常粘性命中多余 Redis 调用
        if (this._isRateLimited(account.rateLimitStatus) || account.status === 'rateLimited') {
          const isRateLimitCleared = await openaiResponsesAccountService.checkAndClearRateLimit(accountId)
          if (this._isRateLimited(account.rateLimitStatus) && !isRateLimitCleared) {
            return false
          }
        }

        const isTempUnavailable = await upstreamErrorHelper.isTempUnavailable(accountId, accountType)
        if (isTempUnavailable) {
          logger.info(`OpenAI account ${accountId} (${accountType}) is temporarily unavailable`)
          return false
        }

        return true
      }
      return false
    } catch (error) {
      logger.warn(`Failed to check account availability: ${accountId}`, error)
      return false
    }
  }

  // 校验账号是否允许被共享池粘性命中（严禁命中独占分组成员或 dedicated 专属账号）
  async _isAccountEligibleForSharedPool(accountId, accountType) {
    try {
      const exclusiveMemberIds =
        typeof groupPolicy.collectExclusiveMemberIds === 'function'
          ? await groupPolicy.collectExclusiveMemberIds(accountGroupService, 'openai')
          : new Set()
      if (exclusiveMemberIds.has(accountId)) {
        logger.warn(`Blocked shared-pool sticky hit on exclusive OpenAI group account ${accountId} (${accountType})`)
        return false
      }
      const account =
        accountType === 'openai-responses'
          ? await openaiResponsesAccountService.getAccount(accountId)
          : await openaiAccountService.getAccount(accountId)
      return Boolean(account && (account.accountType === 'shared' || !account.accountType))
    } catch (error) {
      logger.warn(`Failed to verify shared-pool eligibility for OpenAI account ${accountId}:`, error)
      return false
    }
  }

  _getSessionMappingKey(sessionHash, scope = null) {
    if (!sessionHash) {
      return null
    }
    const routeScoped = scopeRouteSession(sessionHash)
    return RedisKeys.session.unifiedOpenaiMapping(scopeStickySessionHash(routeScoped, scope))
  }

  // 获取会话映射
  async _getSessionMapping(sessionHash, scope = null) {
    const key = this._getSessionMappingKey(sessionHash, scope)
    if (!key) {
      return null
    }
    const client = redis.getClientSafe()
    const mappingData = await client.get(key)

    if (mappingData) {
      this._stickyTracker.track(sessionHash, key)
      try {
        return JSON.parse(mappingData)
      } catch (error) {
        logger.warn('Failed to parse session mapping:', error)
        return null
      }
    }

    return null
  }

  // 设置会话映射
  async _setSessionMapping(sessionHash, accountId, accountType, scope = null) {
    const key = this._getSessionMappingKey(sessionHash, scope)
    if (!key) {
      return
    }
    const client = redis.getClientSafe()
    const mappingData = JSON.stringify({ accountId, accountType })
    // 依据配置设置TTL（小时）
    const ttlSeconds = Math.max(1, Math.floor(TTL.stickySession()))
    await client.setex(key, ttlSeconds, mappingData)
    this._stickyTracker.track(sessionHash, key)
  }

  // 删除会话映射
  async _deleteSessionMapping(sessionHash, scope = null) {
    if (!sessionHash) {
      return
    }
    const client = redis.getClientSafe()
    if (scope) {
      const key = this._getSessionMappingKey(sessionHash, scope)
      if (key) {
        await client.del(key)
      }
      return
    }
    const keys = new Set([this._getSessionMappingKey(sessionHash), ...this._stickyTracker.consumeKeys(sessionHash)])
    const validKeys = [...keys].filter(Boolean)
    if (validKeys.length === 1) {
      await client.del(validKeys[0])
    } else if (validKeys.length > 1) {
      await client.del(...validKeys)
    }
  }

  // 续期统一调度会话映射TTL（针对 unified_openai_session_mapping:* 键），遵循会话配置
  async _extendSessionMappingTTL(sessionHash, scope = null) {
    try {
      const ttlHours = appConfig.session.stickyTtlHours
      const { renewalThresholdMinutes } = appConfig.session
      if (!renewalThresholdMinutes) {
        return true
      }

      const client = redis.getClientSafe()
      const key = this._getSessionMappingKey(sessionHash, scope)
      if (!key) {
        return false
      }
      const remainingTTL = await client.ttl(key)

      if (remainingTTL === -2) {
        return false
      }
      if (remainingTTL === -1) {
        return true
      }

      const fullTTL = Math.max(1, Math.floor(TTL.stickySession()))
      const threshold = Math.max(0, Math.floor(renewalThresholdMinutes * 60))

      if (remainingTTL < threshold) {
        await client.expire(key, fullTTL)
        logger.debug(
          `Renewed unified OpenAI session TTL: ${sessionHash} (was ${Math.round(remainingTTL / 60)}m, renewed to ${ttlHours}h)`,
        )
      } else {
        logger.debug(
          `Unified OpenAI session TTL sufficient: ${sessionHash} (remaining ${Math.round(remainingTTL / 60)}m)`,
        )
      }
      return true
    } catch (error) {
      logger.error('Failed to extend unified OpenAI session TTL:', error)
      return false
    }
  }

  // 标记账户为限流状态
  async markAccountRateLimited(accountId, accountType, sessionHash = null, resetsInSeconds = null) {
    try {
      if (accountType === 'openai') {
        await openaiAccountService.setAccountRateLimited(accountId, true, resetsInSeconds)
      } else if (accountType === 'openai-responses') {
        // 对于 OpenAI-Responses 账户，使用与普通 OpenAI 账户类似的处理方式
        const account = await openaiResponsesAccountService.getAccount(accountId)
        const duration = resetsInSeconds ? Math.ceil(resetsInSeconds / 60) : null
        await openaiResponsesAccountService.markAccountRateLimited(accountId, duration)

        // 同时更新调度状态，避免继续被调度
        if (account?.disableAutoProtection !== true && account?.disableAutoProtection !== 'true') {
          await openaiResponsesAccountService.updateAccount(accountId, {
            schedulable: 'false',
            rateLimitResetAt: resetsInSeconds
              ? new Date(Date.now() + resetsInSeconds * 1000).toISOString()
              : new Date(Date.now() + 3600000).toISOString(), // 默认1小时
          })
        }
      }

      // 删除会话映射
      if (sessionHash) {
        await this._deleteSessionMapping(sessionHash)
      }

      return { success: true }
    } catch (error) {
      logger.error(`Failed to mark account as rate limited: ${accountId} (${accountType})`, error)
      throw error
    }
  }

  // 标记账户为未授权状态
  async markAccountUnauthorized(accountId, accountType, sessionHash = null, reason = 'OpenAI账号认证失败（401错误）') {
    try {
      if (accountType === 'openai') {
        await openaiAccountService.markAccountUnauthorized(accountId, reason)
      } else if (accountType === 'openai-responses') {
        await openaiResponsesAccountService.markAccountUnauthorized(accountId, reason)
      } else {
        logger.warn(`Unsupported account type ${accountType} when marking unauthorized for account ${accountId}`)
        return { success: false }
      }

      if (sessionHash) {
        await this._deleteSessionMapping(sessionHash)
      }

      return { success: true }
    } catch (error) {
      logger.error(`Failed to mark account as unauthorized: ${accountId} (${accountType})`, error)
      throw error
    }
  }

  // 移除账户的限流状态
  async removeAccountRateLimit(accountId, accountType) {
    try {
      if (accountType === 'openai') {
        await openaiAccountService.setAccountRateLimited(accountId, false)
      } else if (accountType === 'openai-responses') {
        // 清除 OpenAI-Responses 账户的限流状态
        await openaiResponsesAccountService.updateAccount(accountId, {
          rateLimitedAt: '',
          rateLimitStatus: '',
          rateLimitResetAt: '',
          status: 'active',
          errorMessage: '',
          schedulable: 'true',
        })
        logger.info(`Rate limit cleared for OpenAI-Responses account ${accountId}`)
      }

      return { success: true }
    } catch (error) {
      logger.error(`Failed to remove rate limit for account: ${accountId} (${accountType})`, error)
      throw error
    }
  }

  // 检查账户是否处于限流状态（支持传入已加载账户避免重复 HGETALL+解密）
  async isAccountRateLimited(accountId, preloadedAccount = null) {
    try {
      const account = preloadedAccount || (await openaiAccountService.getAccount(accountId))
      if (!account) {
        return false
      }

      if (this._isRateLimited(account.rateLimitStatus)) {
        const rateLimitResetAt =
          account.rateLimitResetAt ||
          (typeof account.rateLimitStatus === 'object' ? account.rateLimitStatus.rateLimitResetAt : null)
        const rateLimitedAt =
          account.rateLimitedAt ||
          (typeof account.rateLimitStatus === 'object' ? account.rateLimitStatus.rateLimitedAt : null)

        // 如果有具体的重置时间，使用它
        if (rateLimitResetAt) {
          const resetTime = new Date(rateLimitResetAt).getTime()
          const now = Date.now()
          const isStillLimited = now < resetTime

          // 如果已经过了重置时间，自动清除限流状态
          if (!isStillLimited) {
            logger.info(`Auto-clearing rate limit for account ${accountId} (reset time reached)`)
            await openaiAccountService.setAccountRateLimited(accountId, false)
            return false
          }

          return isStillLimited
        }

        // 如果没有具体的重置时间，使用默认的1小时
        if (rateLimitedAt) {
          const limitedAt = new Date(rateLimitedAt).getTime()
          const now = Date.now()
          const limitDuration = 60 * 60 * 1000 // 1小时
          return now < limitedAt + limitDuration
        }
      }
      return false
    } catch (error) {
      logger.error(`Failed to check rate limit status: ${accountId}`, error)
      return false
    }
  }

  // 从分组中选择账户
  async selectAccountFromGroup(groupId, sessionHash = null, requestedModel = null, holdTarget = null, options = {}) {
    let releaseGroupCostHoldOnce = null
    try {
      // 获取分组信息
      const group = await accountGroupService.getGroup(groupId)
      if (!group) {
        const error = new Error(`Group ${groupId} not found`)
        error.statusCode = 404 // Not Found - 资源不存在
        throw error
      }

      if (group.platform !== 'openai') {
        const error = new Error(`Group ${group.name} is not an OpenAI group`)
        error.statusCode = 400 // Bad Request - 请求参数错误
        throw error
      }

      logger.debug(`Selecting account from OpenAI group: ${group.name}`)

      const holdGuard =
        typeof groupPolicy.createGroupHoldGuard === 'function'
          ? groupPolicy.createGroupHoldGuard(groupId, holdTarget)
          : { bindFromResult: () => {}, release: async () => {} }
      releaseGroupCostHoldOnce = holdGuard.release
      const admission = await groupPolicy.assertGroupRequestAllowed(group, {
        requestedModel,
        holdTarget,
        deferAdmission: options.deferGroupAdmission === true,
      })
      holdGuard.bindFromResult(admission)

      // 如果有会话哈希，检查是否有已映射的账户（按分组+API Key命名空间严格隔离）
      const excluded = options.excludedAccountIds
      const groupStickyScope = buildStickyScope({ kind: 'group', groupId, apiKeyId: holdTarget?.id || null })
      if (sessionHash) {
        const mappedAccount = await this._getSessionMapping(sessionHash, groupStickyScope)
        if (mappedAccount && !excluded?.has(mappedAccount.accountId)) {
          // 验证映射的账户是否仍然可用并且在分组中
          const isInGroup = await this._isAccountInGroup(mappedAccount.accountId, groupId)
          if (isInGroup) {
            const isAvailable = await this._isAccountAvailable(
              mappedAccount.accountId,
              mappedAccount.accountType,
              requestedModel,
            )
            if (isAvailable) {
              // 智能会话续期（续期 unified 映射键，按配置）
              await this._extendSessionMappingTTL(sessionHash, groupStickyScope)
              logger.debug(
                `Using sticky session account from group: ${mappedAccount.accountId} (${mappedAccount.accountType})`,
              )
              // 更新账户的最后使用时间
              await this.updateAccountLastUsed(mappedAccount.accountId, mappedAccount.accountType)
              if (holdTarget?._ops) {
                holdTarget._ops.reason = '复用分组会话账户'
              }
              return mappedAccount
            }
          }
          // 如果账户不可用或不在分组中，删除映射
          await this._deleteSessionMapping(sessionHash, groupStickyScope)
        }
      }

      // 获取分组成员
      const memberIds = await accountGroupService.getGroupMembers(groupId)
      if (memberIds.length === 0) {
        const error = new Error(`Group ${group.name} has no members`)
        error.statusCode = 402 // Payment Required - 资源耗尽
        throw error
      }

      // 获取可用的分组成员账户（支持 OpenAI 和 OpenAI-Responses 两种类型）
      const availableAccounts = []
      for (const memberId of memberIds) {
        if (excluded?.has(memberId)) {
          continue
        }
        // 首先尝试从 OpenAI 账户服务获取
        let account = await openaiAccountService.getAccount(memberId)
        let accountType = 'openai'

        // 如果 OpenAI 账户不存在，尝试从 OpenAI-Responses 账户服务获取
        if (!account) {
          account = await openaiResponsesAccountService.getAccount(memberId)
          accountType = 'openai-responses'
        }

        // [人工决策-2026-06-03 14:51:27] 分组成员统一委托 _isAccountAvailable(硬门+开关绕过上游错误,含 token/预算硬门) + 模型,
        // 与共享/复检同一判定,不再内联手抄
        const usable = !!account && (await this._isAccountAvailable(account.id, accountType, requestedModel))
        if (usable) {
          availableAccounts.push({
            ...account,
            accountId: account.id,
            accountType,
            priority: parseInt(account.priority) || 50,
            lastUsedAt: account.lastUsedAt || '0',
          })
        }
      }

      if (availableAccounts.length === 0) {
        const error = new Error(`No available accounts in group ${group.name}`)
        error.statusCode = 402 // Payment Required - 资源耗尽
        throw error
      }

      // 按优先级和最后使用时间排序（与 Claude/Gemini 调度保持一致）
      const sortedAccounts = sortAccountsByPriority(availableAccounts)

      // 选择第一个账户
      const selectedAccount = sortedAccounts[0]
      if (holdTarget?._ops) {
        holdTarget._ops.reason = `候选 ${sortedAccounts.length} 个，按优先级与上次使用时间选择`
      }

      // 如果有会话哈希，建立新的分组隔离映射
      if (sessionHash) {
        await this._setSessionMapping(
          sessionHash,
          selectedAccount.accountId,
          selectedAccount.accountType,
          groupStickyScope,
        )
        logger.info(
          `Created new sticky session mapping from group: ${selectedAccount.name} (${selectedAccount.accountId})`,
        )
      }

      logger.debug(
        `Selected account from group: ${selectedAccount.name} (${selectedAccount.accountId}, ${selectedAccount.accountType}, priority: ${selectedAccount.priority || 50})`,
      )

      // 更新账户的最后使用时间
      await this.updateAccountLastUsed(selectedAccount.accountId, selectedAccount.accountType)

      return {
        accountId: selectedAccount.accountId,
        accountType: selectedAccount.accountType,
      }
    } catch (error) {
      try {
        if (typeof releaseGroupCostHoldOnce === 'function') {
          await releaseGroupCostHoldOnce()
        }
      } catch (releaseError) {
        console.error(releaseError)
      }
      logger.error(`Failed to select account from group ${groupId}:`, error)
      throw error
    }
  }

  // 检查账户是否在分组中
  async assertAccountForWebSocket(apiKeyData, accountId, requestedModel, originalBinding = null, options = {}) {
    if (!(await this._isAccountAvailable(accountId, 'openai', requestedModel))) {
      throw Object.assign(new Error('OpenAI account is unavailable for this model'), {
        statusCode: 503,
      })
    }
    const binding = apiKeyData.openaiAccountId
    if (binding?.startsWith('group:')) {
      const groupId = binding.slice('group:'.length)
      const group = await accountGroupService.getGroup(groupId)
      if (
        !group ||
        (group.platform && group.platform !== 'openai') ||
        !(await this._isAccountInGroup(accountId, groupId))
      ) {
        throw Object.assign(new Error('Account is outside the bound OpenAI group'), {
          statusCode: 403,
        })
      }
      await groupPolicy.assertGroupRequestAllowed(group, {
        requestedModel,
        holdTarget: apiKeyData,
        deferAdmission: options.deferGroupAdmission === true,
      })
    } else if (binding && binding !== accountId && binding !== originalBinding) {
      throw Object.assign(new Error('OpenAI account binding changed; reconnect'), {
        statusCode: 403,
      })
    }
  }

  async _isAccountInGroup(accountId, groupId) {
    const members = await accountGroupService.getGroupMembers(groupId)
    return members.includes(accountId)
  }

  // 更新账户最后使用时间
  async updateAccountLastUsed(accountId, accountType) {
    try {
      if (accountType === 'openai') {
        await openaiAccountService.recordUsage(accountId, 0)
        return
      }

      if (accountType === 'openai-responses') {
        await openaiResponsesAccountService.recordUsage(accountId, 0)
      }
    } catch (error) {
      logger.warn(`Failed to update last used time for account ${accountId}:`, error)
    }
  }
}

export const unifiedOpenAIScheduler = new UnifiedOpenAIScheduler()
