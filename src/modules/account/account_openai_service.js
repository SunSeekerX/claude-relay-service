import { resolveSchedulableTarget } from './account_schedulable.js'
import { isSubscriptionExpired, isRateLimited } from './account_status_helper.js'
import { normalizeAccountModelRange } from './account_model_policy.js'
import { redis as redisClient } from '../../infra/redis.js'
import axios from 'axios'
import { ProxyHelper } from '../proxy/proxy_helper.js'
import { config } from '../../../config/config.js'
import { logger } from '../../common/logger.js'
import * as upstreamErrorHelper from '../relay/relay_upstream_error_helper.js'
import { tokenRefreshService } from './account_token_refresh_service.js'
import { createEncryptor, registerVaultCleanupTask } from '../../common/account_crypto_vault.js'
import { RedisKeys } from '../../infra/redis_key.js'
import { webhookNotifier } from '../webhook/webhook_notifier.js'
import * as tokenRefreshLogger from '../../common/token_refresh_logger.js'
import crypto from 'node:crypto'
// // 使用 commonHelper 的加密器
export const encryptor = createEncryptor('openai-account-salt')
const { encrypt, decrypt } = encryptor

// 刷新后 expiresAt 未明显延长（如 30 天会话尾部 96 小时封顶期）的内存退避冷却表
const proactiveRefreshCooldowns = new Map()
const REFRESH_MIN_EXTENSION_MS = 5 * 60 * 1000
const PROACTIVE_REFRESH_COOLDOWN_MAX_MS = 6 * 60 * 60 * 1000

const computeProactiveRefreshCooldownMs = (prevExpiryMs, nextExpiryMs, nowMs = Date.now()) => {
  if (!Number.isFinite(prevExpiryMs) || !Number.isFinite(nextExpiryMs)) {
    return 0
  }
  const remainingMs = nextExpiryMs - nowMs
  if (remainingMs <= 0) {
    return 0
  }
  if (nextExpiryMs - prevExpiryMs >= REFRESH_MIN_EXTENSION_MS) {
    return 0
  }
  return Math.min(PROACTIVE_REFRESH_COOLDOWN_MAX_MS, Math.floor(remainingMs / 2))
}

export const getProactiveRefreshCooldownUntil = (accountId, nowMs = Date.now()) => {
  if (!accountId) {
    return null
  }
  const until = proactiveRefreshCooldowns.get(accountId)
  if (!until) {
    return null
  }
  if (until <= nowMs) {
    proactiveRefreshCooldowns.delete(accountId)
    return null
  }
  return until
}

export const isProactiveRefreshInCooldown = (accountId, nowMs = Date.now()) =>
  getProactiveRefreshCooldownUntil(accountId, nowMs) !== null

export const shouldProactivelyRefreshToken = (account, refreshAheadMs = 24 * 60 * 60 * 1000, nowMs = Date.now()) => {
  if (!account) {
    return false
  }
  if (account.hasRefreshToken === false) {
    return false
  }
  const hasRefreshToken =
    typeof account.refreshToken === 'string' ? account.refreshToken.trim().length > 0 : Boolean(account.hasRefreshToken)
  if (!hasRefreshToken) {
    return false
  }
  if (isProactiveRefreshInCooldown(account.id, nowMs)) {
    return false
  }
  const tokenExpiry = Object.hasOwn(account, 'tokenExpiresAt') ? account.tokenExpiresAt : account.expiresAt
  if (!tokenExpiry) {
    return false
  }
  const expiryMs = Date.parse(tokenExpiry)
  if (Number.isNaN(expiryMs)) {
    return false
  }
  return expiryMs - nowMs <= refreshAheadMs
}

// 复用共享保险库定时器清理过期退避记录
registerVaultCleanupTask(() => {
  const now = Date.now()
  for (const [id, until] of proactiveRefreshCooldowns.entries()) {
    if (until <= now) {
      proactiveRefreshCooldowns.delete(id)
    }
  }
})

const toNumberOrNull = (value) => {
  if (value === undefined || value === null || value === '') {
    return null
  }

  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

// 上游请求标识头名：仅 token 字符，最长 64；空=自动探测
const normalizeUpstreamRequestIdHeader = (value) => {
  if (value === undefined || value === null) {
    return ''
  }
  const trimmed = String(value).trim()
  if (!trimmed) {
    return ''
  }
  if (trimmed.length > 64 || !/^[A-Za-z0-9-]+$/.test(trimmed)) {
    throw new Error('upstreamRequestIdHeader must be 1-64 chars of letters, digits or hyphen')
  }
  return trimmed
}

const computeResetMeta = (updatedAt, resetAfterSeconds) => {
  if (!updatedAt || resetAfterSeconds === null || resetAfterSeconds === undefined) {
    return {
      resetAt: null,
      remainingSeconds: null,
    }
  }

  const updatedMs = Date.parse(updatedAt)
  if (Number.isNaN(updatedMs)) {
    return {
      resetAt: null,
      remainingSeconds: null,
    }
  }

  const resetMs = updatedMs + resetAfterSeconds * 1000
  return {
    resetAt: new Date(resetMs).toISOString(),
    remainingSeconds: Math.max(0, Math.round((resetMs - Date.now()) / 1000)),
  }
}

const buildCodexUsageSnapshot = (accountData) => {
  const updatedAt = accountData.codexUsageUpdatedAt

  const primaryUsedPercent = toNumberOrNull(accountData.codexPrimaryUsedPercent)
  const primaryResetAfterSeconds = toNumberOrNull(accountData.codexPrimaryResetAfterSeconds)
  const primaryWindowMinutes = toNumberOrNull(accountData.codexPrimaryWindowMinutes)
  const secondaryUsedPercent = toNumberOrNull(accountData.codexSecondaryUsedPercent)
  const secondaryResetAfterSeconds = toNumberOrNull(accountData.codexSecondaryResetAfterSeconds)
  const secondaryWindowMinutes = toNumberOrNull(accountData.codexSecondaryWindowMinutes)
  const overSecondaryPercent = toNumberOrNull(accountData.codexPrimaryOverSecondaryLimitPercent)

  const hasPrimaryData =
    primaryUsedPercent !== null || primaryResetAfterSeconds !== null || primaryWindowMinutes !== null
  const hasSecondaryData =
    secondaryUsedPercent !== null || secondaryResetAfterSeconds !== null || secondaryWindowMinutes !== null

  if (!updatedAt && !hasPrimaryData && !hasSecondaryData) {
    return null
  }

  const primaryMeta = computeResetMeta(updatedAt, primaryResetAfterSeconds)
  const secondaryMeta = computeResetMeta(updatedAt, secondaryResetAfterSeconds)

  return {
    updatedAt,
    primary: {
      usedPercent: primaryUsedPercent,
      resetAfterSeconds: primaryResetAfterSeconds,
      windowMinutes: primaryWindowMinutes,
      resetAt: primaryMeta.resetAt,
      remainingSeconds: primaryMeta.remainingSeconds,
    },
    secondary: {
      usedPercent: secondaryUsedPercent,
      resetAfterSeconds: secondaryResetAfterSeconds,
      windowMinutes: secondaryWindowMinutes,
      resetAt: secondaryMeta.resetAt,
      remainingSeconds: secondaryMeta.remainingSeconds,
    },
    primaryOverSecondaryPercent: overSecondaryPercent,
  }
}

// 刷新访问令牌
const refreshAccessToken = async (refreshToken, proxy = null) => {
  try {
    // Codex CLI 的官方 CLIENT_ID
    const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'

    // 准备请求数据
    const requestData = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      refresh_token: refreshToken,
      scope: 'openid profile email',
    }).toString()

    // 配置请求选项
    const requestOptions = {
      method: 'POST',
      url: 'https://auth.openai.com/oauth/token',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': requestData.length,
      },
      data: requestData,
      timeout: config.requestTimeout || 600000, // 使用统一的请求超时配置
    }

    // 配置代理（如果有）
    const proxyAgent = ProxyHelper.createProxyAgent(proxy)
    if (proxyAgent) {
      requestOptions.httpAgent = proxyAgent
      requestOptions.httpsAgent = proxyAgent
      requestOptions.proxy = false
      logger.info(`Using proxy for OpenAI token refresh: ${ProxyHelper.getProxyDescription(proxy)}`)
    } else {
      logger.debug('No proxy configured for OpenAI token refresh')
    }

    // 发送请求
    logger.info('发送 token 刷新请求，使用代理:', !!requestOptions.httpsAgent)
    const response = await axios(requestOptions)

    if (response.status === 200 && response.data) {
      const result = response.data

      logger.info('Successfully refreshed OpenAI token')

      // 返回新的 token 信息
      return {
        access_token: result.access_token,
        id_token: result.id_token,
        refresh_token: result.refresh_token || refreshToken, // 如果没有返回新的，保留原来的
        expires_in: result.expires_in || 3600,
        expiry_date: Date.now() + (result.expires_in || 3600) * 1000, // 计算过期时间
      }
    } else {
      throw new Error(`Failed to refresh token: ${response.status} ${response.statusText}`)
    }
  } catch (error) {
    if (error.response) {
      // 服务器响应了错误状态码
      const errorData = error.response.data || {}
      logger.error('OpenAI token refresh failed:', {
        status: error.response.status,
        data: errorData,
        headers: error.response.headers,
      })

      // 构建详细的错误信息
      let errorMessage = `OpenAI 服务器返回错误 (${error.response.status})`

      if (error.response.status === 400) {
        if (errorData.error === 'invalid_grant') {
          errorMessage = 'Refresh Token 无效或已过期，请重新授权'
        } else if (errorData.error === 'invalid_request') {
          errorMessage = `请求参数错误：${errorData.error_description || errorData.error}`
        } else {
          errorMessage = `请求错误：${errorData.error_description || errorData.error || '未知错误'}`
        }
      } else if (error.response.status === 401) {
        errorMessage = '认证失败：Refresh Token 无效'
      } else if (error.response.status === 403) {
        errorMessage = '访问被拒绝：可能是 IP 被封或账户被禁用'
      } else if (error.response.status === 429) {
        errorMessage = '请求过于频繁，请稍后重试'
      } else if (error.response.status >= 500) {
        errorMessage = 'OpenAI 服务器内部错误，请稍后重试'
      } else if (errorData.error_description) {
        errorMessage = errorData.error_description
      } else if (errorData.error) {
        errorMessage = errorData.error
      } else if (errorData.message) {
        errorMessage = errorData.message
      }

      const fullError = new Error(errorMessage)
      fullError.status = error.response.status
      fullError.details = errorData
      throw fullError
    } else if (error.request) {
      // 请求已发出但没有收到响应
      logger.error('OpenAI token refresh no response:', error.message)

      let errorMessage = '无法连接到 OpenAI 服务器'
      if (proxy) {
        errorMessage += `（代理: ${ProxyHelper.getProxyDescription(proxy)}）`
      }
      if (error.code === 'ECONNREFUSED') {
        errorMessage += ' - 连接被拒绝'
      } else if (error.code === 'ETIMEDOUT') {
        errorMessage += ' - 连接超时'
      } else if (error.code === 'ENOTFOUND') {
        errorMessage += ' - 无法解析域名'
      } else if (error.code === 'EPROTO') {
        errorMessage += ' - 协议错误（可能是代理配置问题）'
      } else if (error.message) {
        errorMessage += ` - ${error.message}`
      }

      const fullError = new Error(errorMessage)
      fullError.code = error.code
      throw fullError
    } else {
      // 设置请求时发生错误
      logger.error('OpenAI token refresh error:', error.message)
      const fullError = new Error(`请求设置错误: ${error.message}`)
      fullError.originalError = error
      throw fullError
    }
  }
}

// 检查 token 是否过期（兼容 getAllAccounts 返回的 tokenExpiresAt 字段）
export const isTokenExpired = (account) => {
  const tokenExpiry = Object.hasOwn(account, 'tokenExpiresAt') ? account.tokenExpiresAt : account.expiresAt
  if (!tokenExpiry) {
    return false
  }
  return new Date(tokenExpiry) <= new Date()
}

// 刷新账户的 access token（带分布式锁）
export const refreshAccountToken = async (accountId, options = {}) => {
  const proactive = options?.proactive === true
  let lockAcquired = false
  let account = null
  let accountName = accountId

  try {
    account = await getAccount(accountId)
    if (!account) {
      throw new Error('Account not found')
    }

    accountName = account.name || accountId

    // 检查是否有 refresh token
    // account.refreshToken 在 getAccount 中已经被解密了，直接使用即可
    const refreshToken =
      typeof account.refreshToken === 'string' && account.refreshToken.trim() ? account.refreshToken.trim() : null

    if (!refreshToken) {
      tokenRefreshLogger.logRefreshSkipped(accountId, accountName, 'openai', 'No refresh token available')
      if (proactive) {
        return null
      }
      throw new Error('No refresh token available')
    }

    if (proactive && !isTokenExpired(account) && isProactiveRefreshInCooldown(accountId)) {
      tokenRefreshLogger.logRefreshSkipped(accountId, accountName, 'openai', 'proactive_refresh_cooldown')
      return null
    }

    const prevExpiryMs = account.expiresAt ? Date.parse(account.expiresAt) : Number.NaN

    // 尝试获取分布式锁（返回本次独占 lockId）
    lockAcquired = await tokenRefreshService.acquireRefreshLock(accountId, 'openai')

    if (!lockAcquired) {
      // 如果无法获取锁，说明另一个进程正在刷新
      logger.info(`Token refresh already in progress for OpenAI account: ${accountName} (${accountId})`)
      tokenRefreshLogger.logRefreshSkipped(accountId, accountName, 'openai', 'already_locked')

      // 等待一段时间后返回，期望其他进程已完成刷新
      await new Promise((resolve) => setTimeout(resolve, 2000))

      // 重新获取账户数据（可能已被其他进程刷新）
      const updatedAccount = await getAccount(accountId)
      if (updatedAccount && !isTokenExpired(updatedAccount)) {
        return {
          access_token: decrypt(updatedAccount.accessToken),
          id_token: updatedAccount.idToken,
          refresh_token: updatedAccount.refreshToken,
          expires_in: 3600,
          expiry_date: new Date(updatedAccount.expiresAt).getTime(),
        }
      }

      throw new Error('Token refresh in progress by another process')
    }

    // 锁内 Double-Check：重读最新账户数据，避免并发协程重复消费已轮换的单次 refresh_token
    const freshAccount = await getAccount(accountId)
    if (!freshAccount) {
      throw new Error('Account not found')
    }
    account = freshAccount
    accountName = account.name || accountId
    const freshRefreshToken =
      typeof account.refreshToken === 'string' && account.refreshToken.trim() ? account.refreshToken.trim() : null
    const freshExpiryMs = account.expiresAt ? Date.parse(account.expiresAt) : Number.NaN
    const alreadyRefreshed =
      options?.force !== true &&
      !isTokenExpired(account) &&
      Boolean(account.accessToken) &&
      ((Number.isFinite(freshExpiryMs) && (!Number.isFinite(prevExpiryMs) || freshExpiryMs > prevExpiryMs)) ||
        (freshRefreshToken && freshRefreshToken !== refreshToken))

    if (alreadyRefreshed) {
      logger.info(
        `Skip token refresh for OpenAI account ${accountName} (${accountId}): already refreshed by another worker`,
      )
      tokenRefreshLogger.logRefreshSkipped(accountId, accountName, 'openai', 'already_refreshed')
      return {
        access_token: decrypt(account.accessToken),
        id_token: account.idToken,
        refresh_token: account.refreshToken,
        expires_in: Math.max(1, Math.floor((freshExpiryMs - Date.now()) / 1000)),
        expiry_date: freshExpiryMs,
      }
    }

    if (!freshRefreshToken) {
      throw new Error('No refresh token available')
    }

    // 获取锁成功，开始刷新
    tokenRefreshLogger.logRefreshStart(accountId, accountName, 'openai')
    logger.info(`Starting token refresh for OpenAI account: ${accountName} (${accountId})`)

    // 获取代理配置
    let proxy = null
    if (account.proxy) {
      try {
        proxy = typeof account.proxy === 'string' ? JSON.parse(account.proxy) : account.proxy
      } catch (e) {
        logger.warn(`Failed to parse proxy config for account ${accountId}:`, e)
      }
    }

    const newTokens = await refreshAccessToken(freshRefreshToken, proxy)
    if (!newTokens) {
      throw new Error('Failed to refresh token')
    }

    // 准备更新数据 - 不要在这里加密，让 updateAccount 统一处理
    const updates = {
      accessToken: newTokens.access_token, // 不加密，让 updateAccount 处理
      expiresAt: new Date(newTokens.expiry_date).toISOString(),
    }

    // 如果有新的 ID token，也更新它（这对于首次未提供 ID Token 的账户特别重要）
    if (newTokens.id_token) {
      updates.idToken = newTokens.id_token // 不加密，让 updateAccount 处理

      // 如果之前没有 ID Token，尝试解析并更新用户信息
      if (!account.idToken || account.idToken === '') {
        try {
          const idTokenParts = newTokens.id_token.split('.')
          if (idTokenParts.length === 3) {
            const payload = JSON.parse(Buffer.from(idTokenParts[1], 'base64').toString())
            const authClaims = payload['https://api.openai.com/auth'] || {}

            // 更新账户信息 - 使用正确的字段名
            // OpenAI ID Token中用户ID在chatgpt_account_id、chatgpt_user_id和user_id字段
            if (authClaims.chatgpt_account_id) {
              updates.accountId = authClaims.chatgpt_account_id
            }
            if (authClaims.chatgpt_user_id) {
              updates.chatgptUserId = authClaims.chatgpt_user_id
            } else if (authClaims.user_id) {
              // 有些情况下可能只有user_id字段
              updates.chatgptUserId = authClaims.user_id
            }
            if (authClaims.organizations?.[0]?.id) {
              updates.organizationId = authClaims.organizations[0].id
            }
            if (authClaims.organizations?.[0]?.role) {
              updates.organizationRole = authClaims.organizations[0].role
            }
            if (authClaims.organizations?.[0]?.title) {
              updates.organizationTitle = authClaims.organizations[0].title
            }
            if (payload.email) {
              updates.email = payload.email // 不加密，让 updateAccount 处理
            }
            if (payload.email_verified !== undefined) {
              updates.emailVerified = payload.email_verified
            }

            logger.info(`Updated user info from ID Token for account ${accountId}`)
          }
        } catch (e) {
          logger.warn(`Failed to parse ID Token for account ${accountId}:`, e)
        }
      }
    }

    // 如果返回了新的 refresh token，更新它
    if (newTokens.refresh_token && newTokens.refresh_token !== refreshToken) {
      updates.refreshToken = newTokens.refresh_token // 不加密，让 updateAccount 处理
      logger.info(`Updated refresh token for account ${accountId}`)
    }

    // 更新账户信息
    await updateAccount(accountId, updates)

    const nowMs = Date.now()
    const nextExpiryMs = Number(newTokens.expiry_date)
    const cooldownMs = computeProactiveRefreshCooldownMs(prevExpiryMs, nextExpiryMs, nowMs)
    if (cooldownMs > 0) {
      proactiveRefreshCooldowns.set(accountId, nowMs + cooldownMs)
      logger.warn(
        `OpenAI token refresh did not noticeably extend expiresAt for account ${accountName} (${accountId}); cooling down proactive refresh for ${Math.round(cooldownMs / 1000)}s`,
      )
    } else {
      proactiveRefreshCooldowns.delete(accountId)
    }

    tokenRefreshLogger.logRefreshSuccess(accountId, accountName, 'openai', newTokens) // 传入完整的 newTokens 对象
    return newTokens
  } catch (error) {
    tokenRefreshLogger.logRefreshError(accountId, account?.name || accountName, 'openai', error.message)

    // 发送 Webhook 通知（如果启用）
    try {
      await webhookNotifier.sendAccountAnomalyNotification({
        accountId,
        accountName: account?.name || accountName,
        platform: 'openai',
        status: 'error',
        errorCode: 'OPENAI_TOKEN_REFRESH_FAILED',
        reason: `Token refresh failed: ${error.message}`,
        timestamp: new Date().toISOString(),
      })
      logger.info(`Webhook notification sent for OpenAI account ${account?.name || accountName} refresh failure`)
    } catch (webhookError) {
      logger.error('Failed to send webhook notification:', webhookError)
    }

    throw error
  } finally {
    // 确保 Owner-CAS 释放本次持有的锁
    if (lockAcquired) {
      await tokenRefreshService.releaseRefreshLock(accountId, 'openai', lockAcquired)
      logger.debug(`Released refresh lock for OpenAI account ${accountId}`)
    }
  }
}

// 创建账户
export const createAccount = async (accountData) => {
  const accountId = crypto.randomUUID()
  const now = new Date().toISOString()

  // 处理OAuth数据
  let oauthData = {}
  if (accountData.openaiOauth) {
    oauthData =
      typeof accountData.openaiOauth === 'string' ? JSON.parse(accountData.openaiOauth) : accountData.openaiOauth
  }

  // 处理账户信息
  const accountInfo = accountData.accountInfo || {}

  // 检查邮箱是否已经是加密格式（包含冒号分隔的32位十六进制字符）
  const isEmailEncrypted = accountInfo.email && accountInfo.email.length >= 33 && accountInfo.email.charAt(32) === ':'

  const account = {
    id: accountId,
    name: accountData.name,
    description: accountData.description || '',
    accountType: accountData.accountType || 'shared',
    groupId: accountData.groupId || null,
    priority: accountData.priority || 50,
    rateLimitDuration:
      accountData.rateLimitDuration !== undefined && accountData.rateLimitDuration !== null
        ? accountData.rateLimitDuration
        : 60,
    // OAuth相关字段（加密存储）
    // ID Token 现在是可选的，如果没有提供会在首次刷新时自动获取
    idToken: oauthData.idToken && oauthData.idToken.trim() ? encrypt(oauthData.idToken) : '',
    accessToken: oauthData.accessToken && oauthData.accessToken.trim() ? encrypt(oauthData.accessToken) : '',
    refreshToken: oauthData.refreshToken && oauthData.refreshToken.trim() ? encrypt(oauthData.refreshToken) : '',
    openaiOauth: encrypt(JSON.stringify(oauthData)),
    // 账户信息字段 - 确保所有字段都被保存，即使是空字符串
    accountId: accountInfo.accountId || '',
    chatgptUserId: accountInfo.chatgptUserId || '',
    organizationId: accountInfo.organizationId || '',
    organizationRole: accountInfo.organizationRole || '',
    organizationTitle: accountInfo.organizationTitle || '',
    planType: accountInfo.planType || '',
    // 邮箱字段：检查是否已经加密，避免双重加密
    email: isEmailEncrypted ? accountInfo.email : encrypt(accountInfo.email || ''),
    emailVerified: accountInfo.emailVerified === true ? 'true' : 'false',
    // 过期时间
    expiresAt: oauthData.expires_in
      ? new Date(Date.now() + oauthData.expires_in * 1000).toISOString()
      : new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(), // OAuth Token 过期时间（技术字段）

    // 新增：账户订阅到期时间（业务字段，手动管理）
    subscriptionExpiresAt: accountData.subscriptionExpiresAt || null,

    // 状态字段
    isActive: accountData.isActive !== false ? 'true' : 'false',
    status: 'active',
    schedulable: accountData.schedulable !== false ? 'true' : 'false',
    // 自动防护开关
    disableAutoProtection:
      accountData.disableAutoProtection === true || accountData.disableAutoProtection === 'true' ? 'true' : 'false',
    // DEC_20260905_194420 账户可配上游请求标识响应头名
    upstreamRequestIdHeader: normalizeUpstreamRequestIdHeader(accountData.upstreamRequestIdHeader),
    lastRefresh: now,
    createdAt: now,
    updatedAt: now,
  }

  // 代理配置
  if (accountData.proxy) {
    account.proxy = typeof accountData.proxy === 'string' ? accountData.proxy : JSON.stringify(accountData.proxy)
  }

  const client = redisClient.getClientSafe()
  await client.hset(RedisKeys.accounts.openai(accountId), account)
  await redisClient.addToIndex(RedisKeys.accounts.openaiIndex, accountId)

  // 如果是共享账户，添加到共享账户集合
  if (account.accountType === 'shared') {
    await client.sadd(RedisKeys.accounts.sharedOpenai, accountId)
  }

  logger.info(`Created OpenAI account: ${accountId}`)
  return account
}

// 获取账户
export const getAccount = async (accountId) => {
  const client = redisClient.getClientSafe()
  const accountData = await client.hgetall(RedisKeys.accounts.openai(accountId))

  if (!accountData || Object.keys(accountData).length === 0) {
    return null
  }

  // 解密敏感数据（仅用于内部处理，不返回给前端）
  if (accountData.idToken) {
    accountData.idToken = decrypt(accountData.idToken)
  }
  // 注意：accessToken 在 openaiRoutes.js 中会被单独解密，这里不解密
  // if (accountData.accessToken) {
  // accountData.accessToken = decrypt(accountData.accessToken)
  // }
  if (accountData.refreshToken) {
    accountData.refreshToken = decrypt(accountData.refreshToken)
  }
  if (accountData.email) {
    accountData.email = decrypt(accountData.email)
  }
  if (accountData.openaiOauth) {
    try {
      accountData.openaiOauth = JSON.parse(decrypt(accountData.openaiOauth))
    } catch (e) {
      accountData.openaiOauth = null
    }
  }

  // 解析代理配置
  if (accountData.proxy && typeof accountData.proxy === 'string') {
    try {
      accountData.proxy = JSON.parse(accountData.proxy)
    } catch (e) {
      accountData.proxy = null
    }
  }

  return accountData
}

// 更新账户
export const updateAccount = async (accountId, updates) => {
  const existingAccount = await getAccount(accountId)
  if (!existingAccount) {
    throw new Error('Account not found')
  }

  updates.updatedAt = new Date().toISOString()

  // 加密敏感数据
  if (updates.openaiOauth) {
    const oauthData =
      typeof updates.openaiOauth === 'string' ? updates.openaiOauth : JSON.stringify(updates.openaiOauth)
    updates.openaiOauth = encrypt(oauthData)
  }
  if (updates.idToken) {
    updates.idToken = encrypt(updates.idToken)
  }
  if (updates.accessToken) {
    updates.accessToken = encrypt(updates.accessToken)
  }
  if (updates.refreshToken && updates.refreshToken.trim()) {
    updates.refreshToken = encrypt(updates.refreshToken)
    proactiveRefreshCooldowns.delete(accountId)
  }
  if (updates.email) {
    updates.email = encrypt(updates.email)
  }

  // 处理代理配置
  if (updates.proxy) {
    updates.proxy = typeof updates.proxy === 'string' ? updates.proxy : JSON.stringify(updates.proxy)
  }

  // 如果通过路由映射更新了 subscriptionExpiresAt，直接保存
  // subscriptionExpiresAt 是业务字段，与 token 刷新独立
  if (updates.subscriptionExpiresAt !== undefined) {
    // 直接保存，不做任何调整
  }

  // 处理 disableAutoProtection 布尔值转字符串
  if (updates.disableAutoProtection !== undefined) {
    updates.disableAutoProtection =
      updates.disableAutoProtection === true || updates.disableAutoProtection === 'true' ? 'true' : 'false'
  }

  if (updates.upstreamRequestIdHeader !== undefined) {
    updates.upstreamRequestIdHeader = normalizeUpstreamRequestIdHeader(updates.upstreamRequestIdHeader)
  }

  // 开启 disableAutoProtection 时立即清理已有自动停用状态并恢复调度（手动停用不受影响）
  const enablingAutoProtection = updates.disableAutoProtection === 'true'
  if (enablingAutoProtection) {
    const recoveryPatch = upstreamErrorHelper.buildAutoProtectionRecoveryPatch(existingAccount)
    if (recoveryPatch) {
      Object.assign(updates, recoveryPatch)
    }
  }

  // 更新账户类型时处理共享账户集合
  const client = redisClient.getClientSafe()
  if (updates.accountType && updates.accountType !== existingAccount.accountType) {
    if (updates.accountType === 'shared') {
      await client.sadd(RedisKeys.accounts.sharedOpenai, accountId)
    } else {
      await client.srem(RedisKeys.accounts.sharedOpenai, accountId)
    }
  }

  if (updates.supportedModels !== undefined) {
    updates.supportedModels = JSON.stringify(normalizeAccountModelRange(updates.supportedModels, true))
  }
  await client.hset(RedisKeys.accounts.openai(accountId), updates)

  if (enablingAutoProtection) {
    await upstreamErrorHelper.clearAutoProtectionCooldowns(accountId, 'openai')
  }

  logger.info(`Updated OpenAI account: ${accountId}`)

  // 合并更新后的账户数据
  const updatedAccount = { ...existingAccount, ...updates }

  // 返回时解析代理配置
  if (updatedAccount.proxy && typeof updatedAccount.proxy === 'string') {
    try {
      updatedAccount.proxy = JSON.parse(updatedAccount.proxy)
    } catch (e) {
      updatedAccount.proxy = null
    }
  }

  return updatedAccount
}

// 删除账户
export const deleteAccount = async (accountId) => {
  const account = await getAccount(accountId)
  if (!account) {
    throw new Error('Account not found')
  }

  // 从 Redis 删除
  const client = redisClient.getClientSafe()
  await client.del(RedisKeys.accounts.openai(accountId))
  await redisClient.removeFromIndex(RedisKeys.accounts.openaiIndex, accountId)

  // 从共享账户集合中移除
  if (account.accountType === 'shared') {
    await client.srem(RedisKeys.accounts.sharedOpenai, accountId)
  }

  // 清理会话映射（使用反向索引）
  const sessionHashes = await client.smembers(RedisKeys.session.openaiAccountSessions(accountId))
  if (sessionHashes.length > 0) {
    const pipeline = client.pipeline()
    sessionHashes.forEach((hash) => pipeline.del(RedisKeys.session.openaiMapping(hash)))
    pipeline.del(RedisKeys.session.openaiAccountSessions(accountId))
    await pipeline.exec()
  }

  proactiveRefreshCooldowns.delete(accountId)
  logger.info(`Deleted OpenAI account: ${accountId}`)
  return true
}

const buildRateLimitInfoFromAccount = (account) => {
  if (!account) {
    return null
  }
  const status = account.rateLimitStatus || 'normal'
  const rateLimitedAt = account.rateLimitedAt || null
  const rateLimitResetAt = account.rateLimitResetAt || null
  if (status === 'limited') {
    const now = Date.now()
    let remainingTime = 0
    if (rateLimitResetAt) {
      remainingTime = Math.max(0, new Date(rateLimitResetAt).getTime() - now)
    } else if (rateLimitedAt) {
      remainingTime = Math.max(0, new Date(rateLimitedAt).getTime() + 60 * 60 * 1000 - now)
    }
    const minutesRemaining = remainingTime > 0 ? Math.ceil(remainingTime / (60 * 1000)) : 0
    return {
      status,
      isRateLimited: minutesRemaining > 0,
      rateLimitedAt,
      rateLimitResetAt,
      minutesRemaining,
    }
  }
  return {
    status,
    isRateLimited: false,
    rateLimitedAt,
    rateLimitResetAt,
    minutesRemaining: 0,
  }
}

// 获取所有账户
export const getAllAccounts = async () => {
  const _client = redisClient.getClientSafe()
  const accountIds = await redisClient.getAllIdsByIndex(
    RedisKeys.accounts.openaiIndex,
    RedisKeys.accounts.openaiPattern,
    /^openai:account:(.+)$/,
  )
  const keys = accountIds.map((id) => RedisKeys.accounts.openai(id))
  const accounts = []
  const dataList = await redisClient.batchHgetallChunked(keys)

  for (let i = 0; i < keys.length; i++) {
    const accountData = dataList[i]
    if (accountData && Object.keys(accountData).length > 0) {
      const codexUsage = buildCodexUsageSnapshot(accountData)

      // 解密敏感数据（但不返回给前端）
      if (accountData.email) {
        accountData.email = decrypt(accountData.email)
      }

      // 先保存 refreshToken 是否存在的标记
      const hasRefreshTokenFlag = !!accountData.refreshToken
      const maskedAccessToken = accountData.accessToken ? '[ENCRYPTED]' : ''
      const maskedRefreshToken = accountData.refreshToken ? '[ENCRYPTED]' : ''
      const maskedOauth = accountData.openaiOauth ? '[ENCRYPTED]' : ''

      // 屏蔽敏感信息（token等不应该返回给前端）
      delete accountData.idToken
      delete accountData.accessToken
      delete accountData.refreshToken
      delete accountData.openaiOauth
      delete accountData.codexPrimaryUsedPercent
      delete accountData.codexPrimaryResetAfterSeconds
      delete accountData.codexPrimaryWindowMinutes
      delete accountData.codexSecondaryUsedPercent
      delete accountData.codexSecondaryResetAfterSeconds
      delete accountData.codexSecondaryWindowMinutes
      delete accountData.codexPrimaryOverSecondaryLimitPercent
      // 时间戳改由 codexUsage.updatedAt 暴露
      delete accountData.codexUsageUpdatedAt

      const rateLimitInfo = buildRateLimitInfoFromAccount(accountData)

      // 解析代理配置
      if (accountData.proxy) {
        try {
          accountData.proxy = JSON.parse(accountData.proxy)
        } catch (e) {
          // 如果解析失败，设置为null
          accountData.proxy = null
        }
      }

      const tokenExpiresAt = accountData.expiresAt || null
      const subscriptionExpiresAt =
        accountData.subscriptionExpiresAt && accountData.subscriptionExpiresAt !== ''
          ? accountData.subscriptionExpiresAt
          : null

      // 不解密敏感字段，只返回基本信息
      accounts.push({
        ...accountData,
        isActive: accountData.isActive === 'true',
        schedulable: accountData.schedulable !== 'false',
        openaiOauth: maskedOauth,
        accessToken: maskedAccessToken,
        refreshToken: maskedRefreshToken,

        // 前端显示订阅过期时间（业务字段）
        tokenExpiresAt,
        subscriptionExpiresAt,
        expiresAt: subscriptionExpiresAt,

        // 添加 scopes 字段用于判断认证方式
        // 处理空字符串的情况
        scopes: accountData.scopes && accountData.scopes.trim() ? accountData.scopes.split(' ') : [],
        // 添加 hasRefreshToken 标记
        hasRefreshToken: hasRefreshTokenFlag,
        // 添加限流状态信息（统一格式）
        rateLimitStatus: rateLimitInfo
          ? {
              status: rateLimitInfo.status,
              isRateLimited: rateLimitInfo.isRateLimited,
              rateLimitedAt: rateLimitInfo.rateLimitedAt,
              rateLimitResetAt: rateLimitInfo.rateLimitResetAt,
              minutesRemaining: rateLimitInfo.minutesRemaining,
            }
          : {
              status: 'normal',
              isRateLimited: false,
              rateLimitedAt: null,
              rateLimitResetAt: null,
              minutesRemaining: 0,
            },
        codexUsage,
      })
    }
  }

  return accounts
}

// 获取单个账户的概要信息（用于外部展示基本状态）
export const getAccountOverview = async (accountId) => {
  const client = redisClient.getClientSafe()
  const accountData = await client.hgetall(RedisKeys.accounts.openai(accountId))

  if (!accountData || Object.keys(accountData).length === 0) {
    return null
  }

  const codexUsage = buildCodexUsageSnapshot(accountData)
  const rateLimitInfo = await getAccountRateLimitInfo(accountId)

  if (accountData.proxy) {
    try {
      accountData.proxy = JSON.parse(accountData.proxy)
    } catch (error) {
      accountData.proxy = null
    }
  }

  const scopes = accountData.scopes && accountData.scopes.trim() ? accountData.scopes.split(' ') : []

  return {
    id: accountData.id,
    accountType: accountData.accountType || 'shared',
    platform: accountData.platform || 'openai',
    isActive: accountData.isActive === 'true',
    schedulable: accountData.schedulable !== 'false',
    rateLimitStatus: rateLimitInfo || {
      status: 'normal',
      isRateLimited: false,
      rateLimitedAt: null,
      rateLimitResetAt: null,
      minutesRemaining: 0,
    },
    codexUsage,
    scopes,
  }
}

// 选择可用账户（支持专属和共享账户）
export const selectAvailableAccount = async (apiKeyId, sessionHash = null) => {
  // 首先检查是否有粘性会话
  const client = redisClient.getClientSafe()
  if (sessionHash) {
    const mappedAccountId = await client.get(RedisKeys.session.openaiMapping(sessionHash))

    if (mappedAccountId) {
      const account = await getAccount(mappedAccountId)
      if (account && account.isActive === 'true' && !isTokenExpired(account)) {
        logger.debug(`Using sticky session account: ${mappedAccountId}`)
        return account
      }
    }
  }

  // 获取 API Key 信息
  const apiKeyData = await client.hgetall(RedisKeys.apiKey.legacyData(apiKeyId))

  // 检查是否绑定了 OpenAI 账户
  if (apiKeyData.openaiAccountId) {
    const account = await getAccount(apiKeyData.openaiAccountId)
    if (account && account.isActive === 'true') {
      // 检查 token 是否过期
      const isExpired = isTokenExpired(account)

      // 记录token使用情况
      tokenRefreshLogger.logTokenUsage(account.id, account.name, 'openai', account.expiresAt, isExpired)

      if (isExpired) {
        await refreshAccountToken(account.id)
        return await getAccount(account.id)
      }

      // 创建粘性会话映射
      if (sessionHash) {
        await client.setex(
          RedisKeys.session.openaiMapping(sessionHash),
          3600, // 1小时过期
          account.id,
        )
        // 反向索引：accountId -> sessionHash（用于删除账户时快速清理）
        await client.sadd(RedisKeys.session.openaiAccountSessions(account.id), sessionHash)
        await client.expire(RedisKeys.session.openaiAccountSessions(account.id), 3600)
      }

      return account
    }
  }

  // 从共享账户池选择
  const sharedAccountIds = await client.smembers(RedisKeys.accounts.sharedOpenai)
  const availableAccounts = []

  for (const accountId of sharedAccountIds) {
    const account = await getAccount(accountId)
    if (account && account.isActive === 'true' && !isRateLimited(account) && !isSubscriptionExpired(account)) {
      availableAccounts.push(account)
    } else if (account && isSubscriptionExpired(account)) {
      logger.debug(`Skipping expired OpenAI account: ${account.name}, expired at ${account.subscriptionExpiresAt}`)
    }
  }

  if (availableAccounts.length === 0) {
    throw new Error('No available OpenAI accounts')
  }

  // 选择使用最少的账户
  const selectedAccount = availableAccounts.reduce((prev, curr) => {
    const prevUsage = parseInt(prev.totalUsage || 0)
    const currUsage = parseInt(curr.totalUsage || 0)
    return prevUsage <= currUsage ? prev : curr
  })

  // 检查 token 是否过期
  if (isTokenExpired(selectedAccount)) {
    await refreshAccountToken(selectedAccount.id)
    return await getAccount(selectedAccount.id)
  }

  // 创建粘性会话映射
  if (sessionHash) {
    await client.setex(
      RedisKeys.session.openaiMapping(sessionHash),
      3600, // 1小时过期
      selectedAccount.id,
    )
    await client.sadd(RedisKeys.session.openaiAccountSessions(selectedAccount.id), sessionHash)
    await client.expire(RedisKeys.session.openaiAccountSessions(selectedAccount.id), 3600)
  }

  return selectedAccount
}

// 设置账户限流状态
export const setAccountRateLimited = async (accountId, isLimited, resetsInSeconds = null) => {
  // disableAutoProtection 检查（仅在设置限流时）
  if (isLimited) {
    const account = await getAccount(accountId)
    if (account && (account.disableAutoProtection === true || account.disableAutoProtection === 'true')) {
      logger.info(`Account ${accountId} has auto-protection disabled, skipping setAccountRateLimited`)
      // 详细错误历史由 relay 层 markTempUnavailable 写入，此处只跳过自动暂停
      return
    }
  }

  const updates = {
    rateLimitStatus: isLimited ? 'limited' : 'normal',
    rateLimitedAt: isLimited ? new Date().toISOString() : null,
    // 限流时停止调度，解除限流时恢复调度
    schedulable: isLimited ? 'false' : 'true',
  }

  // 如果提供了重置时间（秒数），计算重置时间戳
  if (isLimited && resetsInSeconds !== null && resetsInSeconds > 0) {
    const resetTime = new Date(Date.now() + resetsInSeconds * 1000).toISOString()
    updates.rateLimitResetAt = resetTime
    logger.info(
      ` Account ${accountId} will be reset at ${resetTime} (in ${resetsInSeconds} seconds / ${Math.ceil(resetsInSeconds / 60)} minutes)`,
    )
  } else if (isLimited) {
    // 如果没有提供重置时间，使用默认的60分钟
    const defaultResetSeconds = 60 * 60 // 1小时
    const resetTime = new Date(Date.now() + defaultResetSeconds * 1000).toISOString()
    updates.rateLimitResetAt = resetTime
    logger.warn(`No reset time provided for account ${accountId}, using default 60 minutes. Reset at ${resetTime}`)
  } else if (!isLimited) {
    updates.rateLimitResetAt = null
  }

  await updateAccount(accountId, updates)
  logger.info(
    `Set rate limit status for OpenAI account ${accountId}: ${updates.rateLimitStatus}, schedulable: ${updates.schedulable}`,
  )

  // 如果被限流，发送 Webhook 通知
  if (isLimited) {
    try {
      const account = await getAccount(accountId)
      await webhookNotifier.sendAccountAnomalyNotification({
        accountId,
        accountName: account.name || accountId,
        platform: 'openai',
        status: 'blocked',
        errorCode: 'OPENAI_RATE_LIMITED',
        reason: resetsInSeconds
          ? `Account rate limited (429 error). Reset in ${Math.ceil(resetsInSeconds / 60)} minutes`
          : 'Account rate limited (429 error). Estimated reset in 1 hour',
        timestamp: new Date().toISOString(),
      })
      logger.info(`Webhook notification sent for OpenAI account ${account.name} rate limit`)
    } catch (webhookError) {
      logger.error('Failed to send rate limit webhook notification:', webhookError)
    }
  }
}

// 标记账户为未授权状态（401错误）
export const markAccountUnauthorized = async (accountId, reason = 'OpenAI账号认证失败（401错误）') => {
  const account = await getAccount(accountId)
  if (!account) {
    throw new Error('Account not found')
  }

  // disableAutoProtection 检查
  if (account.disableAutoProtection === true || account.disableAutoProtection === 'true') {
    logger.info(`Account ${accountId} has auto-protection disabled, skipping markAccountUnauthorized`)
    // 详细错误历史由 relay 层 markTempUnavailable 写入，此处只跳过自动暂停
    return
  }

  const now = new Date().toISOString()
  const currentCount = parseInt(account.unauthorizedCount || '0', 10)
  const unauthorizedCount = Number.isFinite(currentCount) ? currentCount + 1 : 1

  const updates = {
    status: 'unauthorized',
    schedulable: 'false',
    errorMessage: reason,
    unauthorizedAt: now,
    unauthorizedCount: unauthorizedCount.toString(),
  }

  await updateAccount(accountId, updates)
  logger.warn(`Marked OpenAI account ${account.name || accountId} as unauthorized due to 401 error`)

  try {
    await webhookNotifier.sendAccountAnomalyNotification({
      accountId,
      accountName: account.name || accountId,
      platform: 'openai',
      status: 'unauthorized',
      errorCode: 'OPENAI_UNAUTHORIZED',
      reason,
      timestamp: now,
    })
    logger.info(`Webhook notification sent for OpenAI account ${account.name} unauthorized state`)
  } catch (webhookError) {
    logger.error('Failed to send unauthorized webhook notification:', webhookError)
  }
}

// 重置账户所有异常状态
export const resetAccountStatus = async (accountId) => {
  const account = await getAccount(accountId)
  if (!account) {
    throw new Error('Account not found')
  }

  const updates = {
    // 根据是否有有效的 accessToken 来设置 status
    status: account.accessToken ? 'active' : 'created',
    // 恢复可调度状态
    schedulable: 'true',
    // 清除错误相关字段
    errorMessage: null,
    rateLimitedAt: null,
    rateLimitStatus: 'normal',
    rateLimitResetAt: null,
  }

  await updateAccount(accountId, updates)
  logger.info(`Reset all error status for OpenAI account ${accountId}`)

  // 清除临时不可用状态
  await upstreamErrorHelper.clearTempUnavailable(accountId, 'openai').catch(() => {})

  // 发送 Webhook 通知
  try {
    await webhookNotifier.sendAccountAnomalyNotification({
      accountId,
      accountName: account.name || accountId,
      platform: 'openai',
      status: 'recovered',
      errorCode: 'STATUS_RESET',
      reason: 'Account status manually reset',
      timestamp: new Date().toISOString(),
    })
    logger.info(`Webhook notification sent for OpenAI account ${account.name} status reset`)
  } catch (webhookError) {
    logger.error('Failed to send status reset webhook notification:', webhookError)
  }

  return { success: true, message: 'Account status reset successfully' }
}

// 切换账户调度状态
export const toggleSchedulable = async (accountId, requested) => {
  const account = await getAccount(accountId)
  if (!account) {
    throw new Error('Account not found')
  }

  // 切换调度状态
  const currentSchedulable = account.schedulable !== 'false'
  const target = resolveSchedulableTarget(currentSchedulable, requested)
  if (target === currentSchedulable) {
    return { success: true, id: accountId, schedulable: target, changed: false }
  }
  const newSchedulable = String(target)

  await updateAccount(accountId, {
    schedulable: newSchedulable,
  })

  logger.info(`Toggled schedulable status for OpenAI account ${accountId}: ${newSchedulable}`)

  return {
    success: true,
    schedulable: newSchedulable === 'true',
  }
}

// 获取账户限流信息
export const getAccountRateLimitInfo = async (accountId) => {
  const account = await getAccount(accountId)
  return buildRateLimitInfoFromAccount(account)
}

// 更新账户使用统计（tokens参数可选，默认为0，仅更新最后使用时间；直写避免全量解密回写且保持同优先级轮转）
export const updateAccountUsage = async (accountId, tokens = 0) => {
  const key = RedisKeys.accounts.openai(accountId)
  const client = redisClient.getClientSafe()
  const exists = await client.exists(key)
  if (!exists) {
    return
  }

  const nowIso = new Date(Date.now()).toISOString()
  if (!tokens || tokens <= 0) {
    await client.hset(key, 'lastUsedAt', nowIso)
    return
  }

  if (typeof client.pipeline === 'function') {
    const pipeline = client.pipeline()
    pipeline.hset(key, 'lastUsedAt', nowIso)
    pipeline.hincrby(key, 'totalUsage', Math.trunc(tokens))
    const results = await pipeline.exec()
    if (!Array.isArray(results)) {
      throw new Error('Redis pipeline 未执行（EXEC 返回空）')
    }
    for (const [err] of results) {
      if (err) {
        throw err
      }
    }
  } else {
    await client.hset(key, 'lastUsedAt', nowIso)
    await client.hincrby(key, 'totalUsage', Math.trunc(tokens))
  }
}

// 兼容保留 recordUsage 作为 updateAccountUsage 别名
export const recordUsage = updateAccountUsage

export const updateCodexUsageSnapshot = async (accountId, usageSnapshot) => {
  if (!usageSnapshot || typeof usageSnapshot !== 'object') {
    return
  }

  const fieldMap = {
    primaryUsedPercent: 'codexPrimaryUsedPercent',
    primaryResetAfterSeconds: 'codexPrimaryResetAfterSeconds',
    primaryWindowMinutes: 'codexPrimaryWindowMinutes',
    secondaryUsedPercent: 'codexSecondaryUsedPercent',
    secondaryResetAfterSeconds: 'codexSecondaryResetAfterSeconds',
    secondaryWindowMinutes: 'codexSecondaryWindowMinutes',
    primaryOverSecondaryPercent: 'codexPrimaryOverSecondaryLimitPercent',
  }

  const updates = {}
  let hasPayload = false

  for (const [key, field] of Object.entries(fieldMap)) {
    if (usageSnapshot[key] !== undefined && usageSnapshot[key] !== null) {
      updates[field] = String(usageSnapshot[key])
      hasPayload = true
    }
  }

  if (!hasPayload) {
    return
  }

  updates.codexUsageUpdatedAt = new Date().toISOString()

  const client = redisClient.getClientSafe()
  await client.hset(RedisKeys.accounts.openai(accountId), updates)
}
