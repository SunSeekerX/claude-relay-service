import * as geminiAccountService from '../account/account_gemini_service.js'
import { getRouteAccount } from './relay_routing_service.js'
import { assertModelAccess } from './relay_model_access.js'
import { geminiApiAccountService } from '../account/account_gemini_api_service.js'
import { accountGroupService } from '../account/account_group_service.js'
import * as groupPolicy from '../account/account_group_policy.js'
import { redis } from '../../infra/redis.js'
import { logger } from '../../common/logger.js'
import * as upstreamErrorHelper from './relay_upstream_error_helper.js'
import { RedisKeys, TTL } from '../../infra/redis_key.js'
import { config as appConfig } from '../../../config/config.js'
import * as commonHelper from '../../common/common_helper.js'
import { parseStoredAccountModels } from '../../common/compat_account_models.js'
import { OAUTH_PROVIDER_GEMINI_CLI, OAUTH_PROVIDER_ANTIGRAVITY } from '../account/account_platform_registry.js'
import { buildStickyScope, scopeStickySessionHash, StickyScopeTracker } from './relay_sticky_scope.js'
const KNOWN_OAUTH_PROVIDERS = [OAUTH_PROVIDER_GEMINI_CLI, OAUTH_PROVIDER_ANTIGRAVITY]

const normalizeOauthProvider = (oauthProvider) => geminiAccountService.normalizeOauthProvider(oauthProvider)

class UnifiedGeminiScheduler {
  constructor() {
    this._stickyTracker = new StickyScopeTracker()
  }

  _getSessionMappingKey(sessionHash, oauthProvider = null, scope = null) {
    if (!sessionHash) {
      return null
    }
    const effectiveHash = scopeStickySessionHash(sessionHash, scope)
    if (!oauthProvider) {
      return RedisKeys.session.unifiedGeminiMapping(effectiveHash)
    }
    const normalized = normalizeOauthProvider(oauthProvider)
    return RedisKeys.session.unifiedGeminiMappingByProvider(normalized, effectiveHash)
  }

  // 辅助方法：检查账户是否可调度（兼容字符串和布尔值）
  _isSchedulable(schedulable) {
    // 如果是 undefined 或 null，默认为可调度
    if (schedulable === undefined || schedulable === null) {
      return true
    }
    // 明确设置为 false（布尔值）或 'false'（字符串）时不可调度
    return schedulable !== false && schedulable !== 'false'
  }

  // 辅助方法：检查账户是否激活（兼容字符串和布尔值）
  _isActive(activeValue) {
    // 兼容布尔值 true 和字符串 'true'
    return activeValue === true || activeValue === 'true'
  }

  // 模型支持检查（无 requestedModel 或未配置 supportedModels 时视为支持）
  _isGeminiModelSupported(account, requestedModel) {
    if (!requestedModel || !account?.supportedModels) {
      return true
    }
    const models = Array.isArray(account.supportedModels)
      ? account.supportedModels
      : typeof account.supportedModels === 'string'
        ? parseStoredAccountModels(account.supportedModels)
        : []
    if (models.length === 0) {
      return true
    }
    const normalizedModel = requestedModel.replace('models/', '')
    return models.some((model) => typeof model === 'string' && model.replace('models/', '') === normalizedModel)
  }

  // [人工决策-2026-06-03 14:51:27] Gemini OAuth token 失效统一处理(单一实现：共享池与 _isAccountAvailable 都调它,
  // dedicated/group 经 _isAccountAvailable 间接复用,避免两套实现漂移)。
  // 返回有效 token 的账户(过期可刷新者返回刷新后的最新账户);死号或刷新失败返回 null。
  async _ensureGeminiTokenValid(account, accountId) {
    if (!geminiAccountService.isTokenExpired(account)) {
      return account
    }
    if (!account.refreshToken) {
      logger.warn(`Gemini account ${accountId} token expired and no refresh token available`)
      return null
    }
    try {
      await geminiAccountService.refreshAccountToken(accountId)
      return await geminiAccountService.getAccount(accountId)
    } catch (refreshError) {
      logger.warn(`Gemini account ${accountId} token refresh failed: ${refreshError.message}`)
      return null
    }
  }

  // 统一调度Gemini账号
  async selectAccountForApiKey(apiKeyData, sessionHash = null, requestedModel = null, options = {}) {
    assertModelAccess(apiKeyData, requestedModel)
    const {
      allowApiAccounts = false,
      oauthProvider = null,
      preferApiAccounts = false,
      pinnedAccountId = null,
      excludedAccountIds = null,
    } = options
    const assertPinned = (id) => {
      if (pinnedAccountId && id !== pinnedAccountId) throw Object.assign(new Error('The original interaction account is outside the current binding'), { statusCode: 503, code: 'interaction_account_unavailable' })
    }
    const normalizedOauthProvider = oauthProvider ? normalizeOauthProvider(oauthProvider) : null

    try {
      const route = apiKeyData._relayRoute
      if (route) {
        if (!['gemini', 'antigravity'].includes(route.provider)) {
          throw new Error('入口与 Gemini 调度器不匹配')
        }
        if (route.binding.startsWith('group:')) {
          return await this.selectAccountFromGroup(route.binding.slice(6), sessionHash, requestedModel, apiKeyData, {
            allowApiAccounts,
            preferApiAccounts,
            pinnedAccountId,
            excludedAccountIds,
            oauthProvider: normalizedOauthProvider ?? normalizeOauthProvider(route.provider),
          })
        }
        const target = await getRouteAccount(route.provider, route.binding)
        if (target) assertPinned(target.accountId)
        if (
          !target ||
          excludedAccountIds?.has(target.accountId) ||
          (target.accountType === 'gemini-api' && !allowApiAccounts) ||
          !(await this._isAccountAvailable(target.accountId, target.accountType)) ||
          !this._isGeminiModelSupported(target.account, requestedModel)
        ) {
          const error = new Error('入口绑定账号当前不可用或不支持此接口')
          error.statusCode = 503
          throw error
        }
        if (target.accountType === 'gemini-api') {
          await geminiApiAccountService.markAccountUsed(target.accountId)
        } else {
          await geminiAccountService.markAccountUsed(target.accountId)
        }
        return { accountId: target.accountId, accountType: target.accountType }
      }
      // 如果API Key绑定了专属账户或分组，优先使用
      if (apiKeyData.geminiAccountId) {
        // 检查是否是 Gemini API 账户（api: 前缀）
        if (apiKeyData.geminiAccountId.startsWith('api:')) {
          const accountId = apiKeyData.geminiAccountId.replace('api:', '')
          const boundAccount = await geminiApiAccountService.getAccount(accountId)
          // [人工决策-2026-06-02 23:30:05] 专属绑定走与共享池一致的校验：
          // _isAccountAvailable(硬门 commonHelper.isActive/schedulable + 开关绕过 status/temp/限流) + 模型支持
          const usable =
            !!boundAccount &&
            (await this._isAccountAvailable(accountId, 'gemini-api')) &&
            this._isGeminiModelSupported(boundAccount, requestedModel)
          if (usable) {
            assertPinned(accountId)
            logger.debug(
              `Using bound Gemini-API account: ${boundAccount.name} (${accountId}) for API key ${apiKeyData.name}`,
            )
            // 更新账户的最后使用时间
            await geminiApiAccountService.markAccountUsed(accountId)
            return {
              accountId,
              accountType: 'gemini-api',
            }
          } else {
            logger.warn(
              `Bound Gemini-API account ${accountId} is not available (schedulable/status/temp/rate/model), falling back to pool`,
            )
          }
        }
        // 检查是否是分组
        else if (apiKeyData.geminiAccountId.startsWith('group:')) {
          const groupId = apiKeyData.geminiAccountId.replace('group:', '')
          logger.debug(`API key ${apiKeyData.name} is bound to group ${groupId}, selecting from group`)
          return await this.selectAccountFromGroup(groupId, sessionHash, requestedModel, apiKeyData, {
            allowApiAccounts,
            preferApiAccounts,
            pinnedAccountId,
            excludedAccountIds,
            oauthProvider: normalizedOauthProvider,
          })
        }
        // 普通 Gemini OAuth 专属账户
        else {
          const boundAccount = await geminiAccountService.getAccount(apiKeyData.geminiAccountId)
          const providerMismatch =
            !!boundAccount &&
            !!normalizedOauthProvider &&
            normalizeOauthProvider(boundAccount.oauthProvider) !== normalizedOauthProvider
          // [人工决策-2026-06-02 23:30:05] 专属绑定走 _isAccountAvailable(硬门 + 开关绕过上游错误) + 模型 + oauthProvider 校验
          const usable =
            !!boundAccount &&
            !excludedAccountIds?.has(boundAccount.id) &&
            !providerMismatch &&
            (await this._isAccountAvailable(apiKeyData.geminiAccountId, 'gemini')) &&
            this._isGeminiModelSupported(boundAccount, requestedModel)
          if (usable) {
            assertPinned(apiKeyData.geminiAccountId)
            logger.debug(
              `Using bound dedicated Gemini account: ${boundAccount.name} (${apiKeyData.geminiAccountId}) for API key ${apiKeyData.name}`,
            )
            // 更新账户的最后使用时间
            await geminiAccountService.markAccountUsed(apiKeyData.geminiAccountId)
            return {
              accountId: apiKeyData.geminiAccountId,
              accountType: 'gemini',
            }
          } else if (providerMismatch) {
            logger.warn(
              `Bound Gemini OAuth account ${boundAccount.name} oauthProvider=${normalizeOauthProvider(boundAccount.oauthProvider)} does not match requested oauthProvider=${normalizedOauthProvider}, falling back to pool`,
            )
          } else {
            logger.warn(`Bound Gemini account ${apiKeyData.geminiAccountId} is not available, falling back to pool`)
          }
        }
      }

      // 如果有会话哈希，检查是否有已映射的账户（按共享池+API Key命名空间严格隔离，并复验全部策略）
      const sharedStickyScope = buildStickyScope({ kind: 'shared', apiKeyId: apiKeyData?.id || null })
      if (sessionHash) {
        const mappedAccount = await this._getSessionMapping(sessionHash, normalizedOauthProvider, sharedStickyScope)
        if (
          mappedAccount &&
          !excludedAccountIds?.has(mappedAccount.accountId) &&
          (!pinnedAccountId || mappedAccount.accountId === pinnedAccountId)
        ) {
          // 粘性命中必须复验：allowApiAccounts / 非独占分组成员 / 共享账号类型 / 模型支持 / oauthProvider / 可用性
          let policyEligible = true
          if (mappedAccount.accountType === 'gemini-api' && !allowApiAccounts) {
            policyEligible = false
          }
          if (policyEligible) {
            const exclusiveMemberIds =
              typeof groupPolicy.collectExclusiveMemberIds === 'function'
                ? await groupPolicy.collectExclusiveMemberIds(accountGroupService, ['gemini', 'antigravity'])
                : new Set()
            if (exclusiveMemberIds.has(mappedAccount.accountId)) {
              logger.warn(
                `Blocked shared-pool Gemini sticky hit on exclusive group account ${mappedAccount.accountId} (${mappedAccount.accountType})`,
              )
              policyEligible = false
            }
          }
          if (policyEligible) {
            const mappedRecord =
              mappedAccount.accountType === 'gemini-api'
                ? await geminiApiAccountService.getAccount(mappedAccount.accountId)
                : await geminiAccountService.getAccount(mappedAccount.accountId)
            const isSharedType = Boolean(
              mappedRecord && (mappedRecord.accountType === 'shared' || !mappedRecord.accountType),
            )
            const providerMatches =
              mappedAccount.accountType === 'gemini-api' ||
              !normalizedOauthProvider ||
              normalizeOauthProvider(mappedRecord?.oauthProvider) === normalizedOauthProvider
            const modelSupported = Boolean(mappedRecord && this._isGeminiModelSupported(mappedRecord, requestedModel))
            policyEligible = isSharedType && providerMatches && modelSupported
          }

          const isAvailable =
            policyEligible && (await this._isAccountAvailable(mappedAccount.accountId, mappedAccount.accountType))
          if (isAvailable) {
            // 智能会话续期（续期 unified 映射键，按配置）
            await this._extendSessionMappingTTL(sessionHash, normalizedOauthProvider, sharedStickyScope)
            logger.debug(
              `Using sticky session account: ${mappedAccount.accountId} (${mappedAccount.accountType}) for session ${sessionHash}`,
            )
            // 更新账户的最后使用时间（根据账户类型调用正确的服务）
            if (mappedAccount.accountType === 'gemini-api') {
              await geminiApiAccountService.markAccountUsed(mappedAccount.accountId)
            } else {
              await geminiAccountService.markAccountUsed(mappedAccount.accountId)
            }
            return mappedAccount
          } else {
            logger.warn(
              `Mapped account ${mappedAccount.accountId} failed sticky policy/availability check, selecting new account`,
            )
            await this._deleteSessionMapping(sessionHash, sharedStickyScope)
          }
        }
      }

      // 获取所有可用账户
      const availableAccounts = await this._getAllAvailableAccounts(apiKeyData, requestedModel, {
        excludedAccountIds,
        allowApiAccounts,
        oauthProvider: normalizedOauthProvider,
      })

      const eligible = availableAccounts.filter(
        (account) =>
          (!pinnedAccountId || account.accountId === pinnedAccountId) && !excludedAccountIds?.has(account.accountId),
      )
      if (eligible.length === 0) {
        // 提供更详细的错误信息
        if (requestedModel) {
          throw new Error(`No available Gemini accounts support the requested model: ${requestedModel}`)
        } else {
          throw new Error('No available Gemini accounts')
        }
      }

      // 按优先级和最后使用时间排序
      const sortedAccounts = commonHelper.sortAccountsByPriority(eligible)
      if (preferApiAccounts) sortedAccounts.sort((a, b) => Number(b.accountType === 'gemini-api') - Number(a.accountType === 'gemini-api'))

      // 选择第一个账户
      const selectedAccount = sortedAccounts[0]

      // 如果有会话哈希，建立新的隔离映射
      if (sessionHash) {
        await this._setSessionMapping(
          sessionHash,
          selectedAccount.accountId,
          selectedAccount.accountType,
          normalizedOauthProvider,
          sharedStickyScope,
        )
        logger.info(
          `Created new sticky session mapping: ${selectedAccount.name} (${selectedAccount.accountId}, ${selectedAccount.accountType}) for session ${sessionHash}`,
        )
      }

      logger.debug(
        `Selected account: ${selectedAccount.name} (${selectedAccount.accountId}, ${selectedAccount.accountType}) with priority ${selectedAccount.priority} for API key ${apiKeyData.name}`,
      )

      // 更新账户的最后使用时间（根据账户类型调用正确的服务）
      if (selectedAccount.accountType === 'gemini-api') {
        await geminiApiAccountService.markAccountUsed(selectedAccount.accountId)
      } else {
        await geminiAccountService.markAccountUsed(selectedAccount.accountId)
      }

      return {
        accountId: selectedAccount.accountId,
        accountType: selectedAccount.accountType,
      }
    } catch (error) {
      logger.error('Failed to select account for API key:', error)
      throw error
    }
  }

  // 获取所有可用账户
  async _getAllAvailableAccounts(apiKeyData, requestedModel = null, allowApiAccountsOrOptions = false) {
    const options =
      allowApiAccountsOrOptions && typeof allowApiAccountsOrOptions === 'object'
        ? allowApiAccountsOrOptions
        : { allowApiAccounts: allowApiAccountsOrOptions }
    const { allowApiAccounts = false, oauthProvider = null } = options
    const normalizedOauthProvider = oauthProvider ? normalizeOauthProvider(oauthProvider) : null

    const availableAccounts = []

    // 如果API Key绑定了专属账户，优先返回
    if (apiKeyData.geminiAccountId) {
      // 检查是否是 Gemini API 账户（api: 前缀）
      if (apiKeyData.geminiAccountId.startsWith('api:')) {
        const accountId = apiKeyData.geminiAccountId.replace('api:', '')
        const boundAccount = await geminiApiAccountService.getAccount(accountId)
        // [人工决策-2026-06-02 23:30:05] 专属绑定统一委托 _isAccountAvailable（硬门 + 开关绕过上游错误）+ 模型，避免重抄漂移
        const usable =
          !!boundAccount &&
          (await this._isAccountAvailable(accountId, 'gemini-api')) &&
          this._isGeminiModelSupported(boundAccount, requestedModel)
        if (usable) {
          logger.debug(`Using bound Gemini-API account: ${boundAccount.name} (${accountId})`)
          return [
            {
              ...boundAccount,
              accountId,
              accountType: 'gemini-api',
              priority: parseInt(boundAccount.priority) || 50,
              lastUsedAt: boundAccount.lastUsedAt || '0',
            },
          ]
        }
        logger.warn(
          `Bound Gemini-API account ${accountId} is not available in _getAllAvailableAccounts, falling back to pool`,
        )
      }
      // 普通 Gemini OAuth 账户
      else if (
        !apiKeyData.geminiAccountId.startsWith('group:') &&
        !options.excludedAccountIds?.has(apiKeyData.geminiAccountId)
      ) {
        const boundAccount = await geminiAccountService.getAccount(apiKeyData.geminiAccountId)
        const providerMismatch =
          !!boundAccount &&
          !!normalizedOauthProvider &&
          normalizeOauthProvider(boundAccount.oauthProvider) !== normalizedOauthProvider
        if (providerMismatch) {
          return availableAccounts
        }
        // [人工决策-2026-06-02 23:30:05] 专属绑定统一委托 _isAccountAvailable（硬门 + 开关绕过上游错误）+ 模型，避免重抄漂移
        const usable =
          !!boundAccount &&
          (await this._isAccountAvailable(apiKeyData.geminiAccountId, 'gemini')) &&
          this._isGeminiModelSupported(boundAccount, requestedModel)
        if (usable) {
          logger.debug(`Using bound dedicated Gemini account: ${boundAccount.name} (${apiKeyData.geminiAccountId})`)
          return [
            {
              ...boundAccount,
              accountId: boundAccount.id,
              accountType: 'gemini',
              priority: parseInt(boundAccount.priority) || 50,
              lastUsedAt: boundAccount.lastUsedAt || '0',
            },
          ]
        }
        logger.warn(`Bound Gemini account ${apiKeyData.geminiAccountId} is not available`)
      }
    }

    // 独占分组成员不得进共享池（gemini + antigravity 分组）
    const exclusiveMemberIds = await groupPolicy.collectExclusiveMemberIds(accountGroupService, [
      'gemini',
      'antigravity',
    ])

    // 获取所有Gemini OAuth账户（共享池）
    const geminiAccounts = await geminiAccountService.getAllAccounts()
    const geminiCandidates = []
    for (let account of geminiAccounts) {
      if (exclusiveMemberIds.has(account.id)) {
        continue
      }
      const autoOff = commonHelper.isAutoProtectionDisabled(account)
      if (
        commonHelper.isActive(account.isActive) &&
        (account.accountType === 'shared' || !account.accountType) && // 兼容旧数据
        commonHelper.isSchedulable(account.schedulable)
      ) {
        if (normalizedOauthProvider && normalizeOauthProvider(account.oauthProvider) !== normalizedOauthProvider) {
          continue
        }

        // token 失效：统一走 _ensureGeminiTokenValid(单一实现)；过期可刷新者刷新后用最新账户
        const freshAccount = await this._ensureGeminiTokenValid(account, account.id)
        if (!freshAccount) {
          continue
        }
        account = freshAccount

        if (!autoOff && account.status === 'error') {
          continue
        }

        // 检查模型支持
        if (!this._isGeminiModelSupported(account, requestedModel)) {
          logger.debug(`Skipping Gemini account ${account.name} - doesn't support model ${requestedModel}`)
          continue
        }

        geminiCandidates.push({ account, autoOff })
      }
    }

    const geminiTempMap =
      geminiCandidates.some(({ autoOff }) => !autoOff) &&
      typeof upstreamErrorHelper.batchIsTempUnavailable === 'function'
        ? await upstreamErrorHelper.batchIsTempUnavailable(
            geminiCandidates
              .filter(({ autoOff }) => !autoOff)
              .map(({ account }) => ({ accountId: account.id, accountType: 'gemini' })),
          )
        : null

    for (const { account, autoOff } of geminiCandidates) {
      if (!autoOff) {
        const isTempUnavailable = geminiTempMap
          ? Boolean(geminiTempMap.get(`gemini:${account.id}`))
          : await upstreamErrorHelper.isTempUnavailable(account.id, 'gemini')
        if (isTempUnavailable) {
          logger.debug(`Skipping Gemini account ${account.name} - temporarily unavailable`)
          continue
        }
      }

      const isRateLimited = autoOff ? false : await this.isAccountRateLimited(account.id, 'gemini', account)
      if (!isRateLimited) {
        availableAccounts.push({
          ...account,
          accountId: account.id,
          accountType: 'gemini',
          priority: parseInt(account.priority) || 50,
          lastUsedAt: account.lastUsedAt || '0',
        })
      }
    }

    // 如果允许调度 Gemini API 账户，则添加到可用列表
    if (allowApiAccounts) {
      const geminiApiAccounts = await geminiApiAccountService.getAllAccounts()
      const geminiApiCandidates = []
      for (const account of geminiApiAccounts) {
        if (exclusiveMemberIds.has(account.id)) {
          continue
        }
        const autoOff = commonHelper.isAutoProtectionDisabled(account)
        if (
          commonHelper.isActive(account.isActive) &&
          (account.accountType === 'shared' || !account.accountType) &&
          commonHelper.isSchedulable(account.schedulable) &&
          (autoOff || account.status !== 'error')
        ) {
          if (!this._isGeminiModelSupported(account, requestedModel)) {
            logger.debug(`Skipping Gemini-API account ${account.name} - doesn't support model ${requestedModel}`)
            continue
          }
          geminiApiCandidates.push({ account, autoOff })
        }
      }

      const geminiApiTempMap =
        geminiApiCandidates.some(({ autoOff }) => !autoOff) &&
        typeof upstreamErrorHelper.batchIsTempUnavailable === 'function'
          ? await upstreamErrorHelper.batchIsTempUnavailable(
              geminiApiCandidates
                .filter(({ autoOff }) => !autoOff)
                .map(({ account }) => ({ accountId: account.id, accountType: 'gemini-api' })),
            )
          : null

      for (const { account, autoOff } of geminiApiCandidates) {
        if (!autoOff) {
          const isTempUnavailable = geminiApiTempMap
            ? Boolean(geminiApiTempMap.get(`gemini-api:${account.id}`))
            : await upstreamErrorHelper.isTempUnavailable(account.id, 'gemini-api')
          if (isTempUnavailable) {
            logger.debug(`Skipping Gemini-API account ${account.name} - temporarily unavailable`)
            continue
          }
        }

        // 传入明确类型 'gemini-api' 与已加载账户，修复多余 miss 查 gemini 表 + 省去重复读取
        const isRateLimited = autoOff ? false : await this.isAccountRateLimited(account.id, 'gemini-api', account)
        if (!isRateLimited) {
          availableAccounts.push({
            ...account,
            accountId: account.id,
            accountType: 'gemini-api',
            priority: parseInt(account.priority) || 50,
            lastUsedAt: account.lastUsedAt || '0',
          })
        }
      }
    }

    logger.info(
      `Total available accounts: ${availableAccounts.length} (Gemini OAuth + ${allowApiAccounts ? 'Gemini API' : 'no API accounts'})`,
    )
    return availableAccounts
  }

  // 检查账户是否可用
  async _isAccountAvailable(accountId, accountType) {
    try {
      if (accountType === 'gemini') {
        const account = await geminiAccountService.getAccount(accountId)
        if (!account || !commonHelper.isActive(account.isActive)) {
          return false
        }
        // [人工决策-2026-06-02 23:30:05] 开 disableAutoProtection = 暴力打：忽略上游错误类自动暂停
        // (status error、temp_unavailable、限流)；手动停用(commonHelper.isActive/schedulable)始终生效。
        if (!commonHelper.isSchedulable(account.schedulable)) {
          logger.info(`Gemini account ${accountId} is not schedulable`)
          return false
        }
        // [人工决策-2026-06-03 14:51:27] token 失效：统一走 _ensureGeminiTokenValid(单一实现);死号/刷新失败=不可用
        const validatedAccount = await this._ensureGeminiTokenValid(account, accountId)
        if (!validatedAccount) {
          return false
        }
        const currentAccount = validatedAccount
        if (commonHelper.isAutoProtectionDisabled(currentAccount)) {
          return true
        }
        if (currentAccount.status === 'error') {
          return false
        }
        const isTempUnavailable = await upstreamErrorHelper.isTempUnavailable(accountId, accountType)
        if (isTempUnavailable) {
          logger.info(`Gemini account ${accountId} is temporarily unavailable`)
          return false
        }
        return !(await this.isAccountRateLimited(accountId, 'gemini', currentAccount))
      } else if (accountType === 'gemini-api') {
        const account = await geminiApiAccountService.getAccount(accountId)
        if (!account || !commonHelper.isActive(account.isActive)) {
          return false
        }
        // [人工决策-2026-06-02 23:30:05] apikey 类开 disableAutoProtection = 暴力打：忽略上游错误类自动暂停
        // (status error、temp_unavailable、限流)；手动停用(commonHelper.isActive/schedulable)始终生效。
        if (!commonHelper.isSchedulable(account.schedulable)) {
          logger.info(`Gemini-API account ${accountId} is not schedulable`)
          return false
        }
        if (commonHelper.isAutoProtectionDisabled(account)) {
          return true
        }
        if (account.status === 'error') {
          return false
        }
        const isTempUnavailable = await upstreamErrorHelper.isTempUnavailable(accountId, accountType)
        if (isTempUnavailable) {
          logger.info(`Gemini account ${accountId} is temporarily unavailable`)
          return false
        }
        return !(await this.isAccountRateLimited(accountId, 'gemini-api', account))
      }
      return false
    } catch (error) {
      logger.warn(`Failed to check account availability: ${accountId}`, error)
      return false
    }
  }

  // 获取会话映射
  async _getSessionMapping(sessionHash, oauthProvider = null, scope = null) {
    const client = redis.getClientSafe()
    const key = this._getSessionMappingKey(sessionHash, oauthProvider, scope)
    const mappingData = key ? await client.get(key) : null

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
  async _setSessionMapping(sessionHash, accountId, accountType, oauthProvider = null, scope = null) {
    const client = redis.getClientSafe()
    const mappingData = JSON.stringify({ accountId, accountType })
    // 依据配置设置TTL（小时）
    const ttlSeconds = Math.max(1, Math.floor(TTL.stickySession()))
    const key = this._getSessionMappingKey(sessionHash, oauthProvider, scope)
    if (!key) {
      return
    }
    await client.setex(key, ttlSeconds, mappingData)
    this._stickyTracker.track(sessionHash, key)
  }

  // 删除会话映射
  async _deleteSessionMapping(sessionHash, scope = null) {
    const client = redis.getClientSafe()
    if (!sessionHash) {
      return
    }

    const keys = new Set()
    if (scope) {
      keys.add(this._getSessionMappingKey(sessionHash, null, scope))
      for (const provider of KNOWN_OAUTH_PROVIDERS) {
        keys.add(this._getSessionMappingKey(sessionHash, provider, scope))
      }
    } else {
      keys.add(this._getSessionMappingKey(sessionHash))
      for (const provider of KNOWN_OAUTH_PROVIDERS) {
        keys.add(this._getSessionMappingKey(sessionHash, provider))
      }
      for (const trackedKey of this._stickyTracker.consumeKeys(sessionHash)) {
        keys.add(trackedKey)
      }
    }
    const validKeys = [...keys].filter(Boolean)
    if (validKeys.length > 0) {
      await client.del(validKeys)
    }
  }

  // 续期统一调度会话映射TTL（针对 unified_gemini_session_mapping:* 键），遵循会话配置
  async _extendSessionMappingTTL(sessionHash, oauthProvider = null, scope = null) {
    try {
      const ttlHours = appConfig.session.stickyTtlHours
      const { renewalThresholdMinutes } = appConfig.session
      if (!renewalThresholdMinutes) {
        return true
      }

      const client = redis.getClientSafe()
      const key = this._getSessionMappingKey(sessionHash, oauthProvider, scope)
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
          `Renewed unified Gemini session TTL: ${sessionHash} (was ${Math.round(remainingTTL / 60)}m, renewed to ${ttlHours}h)`,
        )
      } else {
        logger.debug(
          `Unified Gemini session TTL sufficient: ${sessionHash} (remaining ${Math.round(remainingTTL / 60)}m)`,
        )
      }
      return true
    } catch (error) {
      logger.error('Failed to extend unified Gemini session TTL:', error)
      return false
    }
  }

  // 标记账户为限流状态
  async markAccountRateLimited(accountId, accountType, sessionHash = null) {
    try {
      if (accountType === 'gemini') {
        await geminiAccountService.setAccountRateLimited(accountId, true)
      } else if (accountType === 'gemini-api') {
        await geminiApiAccountService.setAccountRateLimited(accountId, true)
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

  // 移除账户的限流状态
  async removeAccountRateLimit(accountId, accountType) {
    try {
      if (accountType === 'gemini') {
        await geminiAccountService.setAccountRateLimited(accountId, false)
      } else if (accountType === 'gemini-api') {
        await geminiApiAccountService.setAccountRateLimited(accountId, false)
      }

      return { success: true }
    } catch (error) {
      logger.error(`Failed to remove rate limit for account: ${accountId} (${accountType})`, error)
      throw error
    }
  }

  // 检查账户是否处于限流状态（支持传入已加载账户避免重复查 Redis）
  async isAccountRateLimited(accountId, accountType = null, preloadedAccount = null) {
    try {
      let account = preloadedAccount

      if (!account) {
        // 如果指定了账户类型，直接使用对应服务
        if (accountType === 'gemini-api') {
          account = await geminiApiAccountService.getAccount(accountId)
        } else if (accountType === 'gemini') {
          account = await geminiAccountService.getAccount(accountId)
        } else {
          // 未指定类型，先尝试 gemini，再尝试 gemini-api
          account = await geminiAccountService.getAccount(accountId)
          if (!account) {
            account = await geminiApiAccountService.getAccount(accountId)
          }
        }
      }

      if (!account) {
        return false
      }

      if (account.rateLimitStatus && typeof account.rateLimitStatus === 'object') {
        if (!account.rateLimitStatus.isRateLimited) {
          return false
        }
        const limitedAt = account.rateLimitStatus.rateLimitedAt
          ? new Date(account.rateLimitStatus.rateLimitedAt).getTime()
          : 0
        if (!limitedAt) {
          return true
        }
        const rateLimitDuration = parseInt(account.rateLimitDuration) || 60
        return Date.now() < limitedAt + rateLimitDuration * 60 * 1000
      }

      if (account.rateLimitStatus === 'limited' && account.rateLimitedAt) {
        const limitedAt = new Date(account.rateLimitedAt).getTime()
        const now = Date.now()
        // 使用账户配置的限流时长，默认1小时
        const rateLimitDuration = parseInt(account.rateLimitDuration) || 60
        const limitDuration = rateLimitDuration * 60 * 1000

        return now < limitedAt + limitDuration
      }
      return false
    } catch (error) {
      logger.error(`Failed to check rate limit status: ${accountId}`, error)
      return false
    }
  }

  // 从分组中选择账户（支持 Gemini OAuth 和 Gemini API 两种账户类型）
  async selectAccountFromGroup(groupId, sessionHash = null, requestedModel = null, holdTarget = null, routeOptions = {}) {
    const restrictProvider = holdTarget?._relayRoute || routeOptions.excludedAccountIds
    const routeMemberAllowed = (account, accountType) => {
      if (!account) {
        return false
      }
      if (accountType === 'gemini-api') {
        return routeOptions.allowApiAccounts === true && routeOptions.oauthProvider !== OAUTH_PROVIDER_ANTIGRAVITY
      }
      return normalizeOauthProvider(account.oauthProvider) === routeOptions.oauthProvider
    }
    let releaseGroupCostHoldOnce = null
    try {
      // 获取分组信息
      const group = await accountGroupService.getGroup(groupId)
      if (!group) {
        throw new Error(`Group ${groupId} not found`)
      }

      if (group.platform !== 'gemini' && group.platform !== 'antigravity') {
        throw new Error(`Group ${group.name} is not a Gemini/Antigravity group`)
      }

      logger.debug(`Selecting account from Gemini group: ${group.name} (${group.platform})`)

      const holdGuard =
        typeof groupPolicy.createGroupHoldGuard === 'function'
          ? groupPolicy.createGroupHoldGuard(groupId, holdTarget)
          : { bindFromResult: () => {}, release: async () => {} }
      releaseGroupCostHoldOnce = holdGuard.release
      const admission = await groupPolicy.assertGroupRequestAllowed(group, { requestedModel, holdTarget })
      holdGuard.bindFromResult(admission)

      // 如果有会话哈希，检查是否有已映射的账户（按分组+API Key命名空间隔离，并复验全部策略）
      const groupStickyScope = buildStickyScope({ kind: 'group', groupId, apiKeyId: holdTarget?.id || null })
      const stickyProvider = routeOptions.oauthProvider || null
      if (sessionHash) {
        const mappedAccount = await this._getSessionMapping(sessionHash, stickyProvider, groupStickyScope)
        if (
          mappedAccount &&
          !routeOptions.excludedAccountIds?.has(mappedAccount.accountId) &&
          (!routeOptions.pinnedAccountId || mappedAccount.accountId === routeOptions.pinnedAccountId)
        ) {
          // 验证映射的账户是否属于这个分组
          const memberIds = await accountGroupService.getGroupMembers(groupId)
          if (memberIds.includes(mappedAccount.accountId)) {
            const mapped =
              mappedAccount.accountType === 'gemini-api'
                ? await geminiApiAccountService.getAccount(mappedAccount.accountId)
                : await geminiAccountService.getAccount(mappedAccount.accountId)
            const providerEligible = restrictProvider
              ? routeMemberAllowed(mapped, mappedAccount.accountType)
              : (mappedAccount.accountType !== 'gemini-api' || routeOptions.allowApiAccounts !== false) &&
                (!stickyProvider ||
                  mappedAccount.accountType === 'gemini-api' ||
                  normalizeOauthProvider(mapped?.oauthProvider) === normalizeOauthProvider(stickyProvider))
            const routeEligible = Boolean(
              mapped && providerEligible && this._isGeminiModelSupported(mapped, requestedModel),
            )
            const isAvailable =
              routeEligible && (await this._isAccountAvailable(mappedAccount.accountId, mappedAccount.accountType))
            if (isAvailable) {
              // 智能会话续期（续期 unified 映射键，按配置）
              await this._extendSessionMappingTTL(sessionHash, stickyProvider, groupStickyScope)
              logger.debug(
                `Using sticky session account from group: ${mappedAccount.accountId} (${mappedAccount.accountType}) for session ${sessionHash}`,
              )
              // 更新账户的最后使用时间（根据账户类型调用正确的服务）
              if (mappedAccount.accountType === 'gemini-api') {
                await geminiApiAccountService.markAccountUsed(mappedAccount.accountId)
              } else {
                await geminiAccountService.markAccountUsed(mappedAccount.accountId)
              }
              return mappedAccount
            }
          }
          // 如果映射的账户不可用或不在分组中，删除映射
          await this._deleteSessionMapping(sessionHash, groupStickyScope)
        }
      }

      // 获取分组内的所有账户
      const memberIds = await accountGroupService.getGroupMembers(groupId)
      if (memberIds.length === 0) {
        throw new Error(`Group ${group.name} has no members`)
      }

      const availableAccounts = []

      // 获取所有成员账户的详细信息（支持 Gemini OAuth 和 Gemini API 两种类型）
      const excluded = routeOptions.excludedAccountIds
      for (const memberId of memberIds) {
        if (excluded?.has(memberId)) {
          continue
        }
        // 首先尝试从 Gemini OAuth 账户服务获取
        let account = await geminiAccountService.getAccount(memberId)
        let accountType = 'gemini'

        // 如果 Gemini OAuth 账户不存在，尝试从 Gemini API 账户服务获取
        if (!account) {
          account = await geminiApiAccountService.getAccount(memberId)
          accountType = 'gemini-api'
        }

        if (!account) {
          logger.warn(`Gemini account ${memberId} not found in group ${group.name}`)
          continue
        }
        if (routeOptions.pinnedAccountId && account.id !== routeOptions.pinnedAccountId) continue
        if (restrictProvider && !routeMemberAllowed(account, accountType)) {
          continue
        }

        // [人工决策-2026-06-03 14:51:27] 分组成员统一委托 _isAccountAvailable(硬门+开关绕过上游错误,含 token 失效硬门) + 模型,
        // 与共享/复检同一判定,不再内联手抄
        const usable =
          (await this._isAccountAvailable(account.id, accountType)) &&
          this._isGeminiModelSupported(account, requestedModel)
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
        throw new Error(`No available accounts in Gemini group ${group.name}`)
      }

      // 使用现有的优先级排序逻辑
      const sortedAccounts = commonHelper.sortAccountsByPriority(availableAccounts)
      if (routeOptions.preferApiAccounts) sortedAccounts.sort((a, b) => Number(b.accountType === 'gemini-api') - Number(a.accountType === 'gemini-api'))

      // 选择第一个账户
      const selectedAccount = sortedAccounts[0]

      // 如果有会话哈希，建立新的分组隔离映射
      if (sessionHash) {
        await this._setSessionMapping(
          sessionHash,
          selectedAccount.accountId,
          selectedAccount.accountType,
          stickyProvider,
          groupStickyScope,
        )
        logger.info(
          `Created new sticky session mapping in group: ${selectedAccount.name} (${selectedAccount.accountId}, ${selectedAccount.accountType}) for session ${sessionHash}`,
        )
      }

      logger.debug(
        `Selected account from Gemini group ${group.name}: ${selectedAccount.name} (${selectedAccount.accountId}, ${selectedAccount.accountType}) with priority ${selectedAccount.priority}`,
      )

      // 更新账户的最后使用时间（根据账户类型调用正确的服务）
      if (selectedAccount.accountType === 'gemini-api') {
        await geminiApiAccountService.markAccountUsed(selectedAccount.accountId)
      } else {
        await geminiAccountService.markAccountUsed(selectedAccount.accountId)
      }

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
      logger.error(`Failed to select account from Gemini group ${groupId}:`, error)
      throw error
    }
  }
}

export const unifiedGeminiScheduler = new UnifiedGeminiScheduler()
