import { resolveSchedulableTarget } from './account_schedulable.js'
import { normalizeAccountApiKeyUpdate } from './account_api_key_update.js'
import { redis as redisClient } from '../../infra/redis.js'
import crypto from 'node:crypto'
import { config } from '../../../config/config.js'
import { logger } from '../../common/logger.js'
import * as upstreamErrorHelper from '../relay/relay_upstream_error_helper.js'
import { RedisKeys } from '../../infra/redis_key.js'
import { accountGroupService } from './account_group_service.js'
import { webhookNotifier } from '../webhook/webhook_notifier.js'
import { LRUCache } from '../../common/lru_cache.js'
// 加密相关常量
const ALGORITHM = 'aes-256-cbc'
const IV_LENGTH = 16

// 安全的加密密钥生成，支持动态salt
const ENCRYPTION_SALT = config.security?.azureOpenaiSalt || 'azure-openai-account-default-salt'

class EncryptionKeyManager {
  constructor() {
    this.keyCache = new Map()
  }

  getKey(version = 'current') {
    const cached = this.keyCache.get(version)
    if (cached) {
      return cached
    }

    // 密钥与 salt 固定，派生一次后常驻缓存，避免定期同步 scryptSync 阻塞事件循环
    const key = crypto.scryptSync(config.security.encryptionKey, ENCRYPTION_SALT, 32)
    this.keyCache.set(version, key)

    logger.debug('Azure OpenAI encryption key generated and cached')
    return key
  }

  cleanup() {}
}

const encryptionKeyManager = new EncryptionKeyManager()
const decryptCache = new LRUCache(4096)

setInterval(
  () => {
    decryptCache.cleanup()
  },
  10 * 60 * 1000,
).unref?.()

// 生成加密密钥 - 使用安全的密钥管理器
const generateEncryptionKey = () => encryptionKeyManager.getKey()

// 加密函数
export const encrypt = (text) => {
  if (!text) {
    return ''
  }
  const key = generateEncryptionKey()
  const iv = crypto.randomBytes(IV_LENGTH)
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv)
  let encrypted = cipher.update(text)
  encrypted = Buffer.concat([encrypted, cipher.final()])
  return `${iv.toString('hex')}:${encrypted.toString('hex')}`
}

// 解密函数（带 5 分钟 TTL 的 LRU 缓存）
export const decrypt = (text) => {
  if (!text) {
    return ''
  }

  const cached = decryptCache.get(text)
  if (cached !== undefined) {
    return cached
  }

  try {
    const key = generateEncryptionKey()
    // IV 是固定长度的 32 个十六进制字符（16 字节）
    const ivHex = text.substring(0, 32)
    const encryptedHex = text.substring(33) // 跳过冒号

    if (ivHex.length !== 32 || !encryptedHex) {
      throw new Error('Invalid encrypted text format')
    }

    const iv = Buffer.from(ivHex, 'hex')
    const encryptedText = Buffer.from(encryptedHex, 'hex')
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv)
    let decrypted = decipher.update(encryptedText)
    decrypted = Buffer.concat([decrypted, decipher.final()])
    const result = decrypted.toString()
    decryptCache.set(text, result, 5 * 60 * 1000)

    return result
  } catch (error) {
    logger.error('Azure OpenAI decryption error:', error.message)
    return ''
  }
}

// 创建账户
export const createAccount = async (accountData) => {
  const accountId = crypto.randomUUID()
  const now = new Date().toISOString()

  const account = {
    id: accountId,
    name: accountData.name,
    description: accountData.description || '',
    accountType: accountData.accountType || 'shared',
    groupId: accountData.groupId || null,
    priority: accountData.priority || 50,
    // Azure OpenAI 特有字段
    azureEndpoint: accountData.azureEndpoint || '',
    apiMode: accountData.apiMode ?? 'deployment',
    authType: accountData.authType ?? 'api_key',
    tokenExpiresAt: accountData.tokenExpiresAt ?? '',
    apiVersion: accountData.apiVersion || '2024-02-01', // 使用稳定版本
    deploymentName: accountData.deploymentName || 'gpt-4', // 使用默认部署名称
    apiKey: encrypt(accountData.apiKey || ''),
    // 支持的模型
    supportedModels: JSON.stringify(
      accountData.supportedModels || ['gpt-4', 'gpt-4-turbo', 'gpt-35-turbo', 'gpt-35-turbo-16k'],
    ),

    // 新增：账户订阅到期时间（业务字段，手动管理）
    // 注意：Azure OpenAI 使用 API Key 认证，没有 OAuth token，因此没有 expiresAt
    subscriptionExpiresAt: accountData.subscriptionExpiresAt || null,

    // 状态字段
    isActive: accountData.isActive !== false ? 'true' : 'false',
    status: 'active',
    schedulable: accountData.schedulable !== false ? 'true' : 'false',
    disableAutoProtection:
      accountData.disableAutoProtection === true || accountData.disableAutoProtection === 'true' ? 'true' : 'false', // 关闭自动防护
    createdAt: now,
    updatedAt: now,
  }

  // 代理配置
  if (accountData.proxy) {
    account.proxy = typeof accountData.proxy === 'string' ? accountData.proxy : JSON.stringify(accountData.proxy)
  }

  const client = redisClient.getClientSafe()
  await client.hset(RedisKeys.accounts.azureOpenai(accountId), account)
  await redisClient.addToIndex(RedisKeys.accounts.azureOpenaiIndex, accountId)

  // 如果是共享账户，添加到共享账户集合
  if (account.accountType === 'shared') {
    await client.sadd(RedisKeys.accounts.sharedAzureOpenai, accountId)
  }

  logger.info(`Created Azure OpenAI account: ${accountId}`)
  return account
}

// 获取账户
export const getAccount = async (accountId) => {
  const client = redisClient.getClientSafe()
  const accountData = await client.hgetall(RedisKeys.accounts.azureOpenai(accountId))

  if (!accountData || Object.keys(accountData).length === 0) {
    return null
  }

  // 解密敏感数据（仅用于内部处理，不返回给前端）
  if (accountData.apiKey) {
    accountData.apiKey = decrypt(accountData.apiKey)
  }

  // 解析代理配置
  if (accountData.proxy && typeof accountData.proxy === 'string') {
    try {
      accountData.proxy = JSON.parse(accountData.proxy)
    } catch (e) {
      accountData.proxy = null
    }
  }

  // 解析支持的模型
  if (accountData.supportedModels && typeof accountData.supportedModels === 'string') {
    try {
      accountData.supportedModels = JSON.parse(accountData.supportedModels)
    } catch (e) {
      accountData.supportedModels = ['gpt-4', 'gpt-35-turbo']
    }
  }

  return accountData
}

// 更新账户
export const updateAccount = async (accountId, updates) => {
  normalizeAccountApiKeyUpdate(updates)
  const existingAccount = await getAccount(accountId)
  if (!existingAccount) {
    throw new Error('Account not found')
  }

  updates.updatedAt = new Date().toISOString()

  // 加密敏感数据
  if (updates.apiKey) {
    updates.apiKey = encrypt(updates.apiKey)
  }

  // 处理代理配置
  if (updates.proxy) {
    updates.proxy = typeof updates.proxy === 'string' ? updates.proxy : JSON.stringify(updates.proxy)
  }

  // 处理支持的模型
  if (updates.supportedModels) {
    updates.supportedModels =
      typeof updates.supportedModels === 'string' ? updates.supportedModels : JSON.stringify(updates.supportedModels)
  }

  // 直接保存 subscriptionExpiresAt（如果提供）
  // Azure OpenAI 使用 API Key，没有 token 刷新逻辑，不会覆盖此字段
  if (updates.subscriptionExpiresAt !== undefined) {
    // 直接保存，不做任何调整
  }

  // 自动防护开关
  if (updates.disableAutoProtection !== undefined) {
    updates.disableAutoProtection =
      updates.disableAutoProtection === true || updates.disableAutoProtection === 'true' ? 'true' : 'false'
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
      await client.sadd(RedisKeys.accounts.sharedAzureOpenai, accountId)
    } else {
      await client.srem(RedisKeys.accounts.sharedAzureOpenai, accountId)
    }
  }

  await client.hset(RedisKeys.accounts.azureOpenai(accountId), updates)

  if (enablingAutoProtection) {
    await upstreamErrorHelper.clearAutoProtectionCooldowns(accountId, 'azure-openai')
  }

  logger.info(`Updated Azure OpenAI account: ${accountId}`)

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
  // 首先从所有分组中移除此账户
  await accountGroupService.removeAccountFromAllGroups(accountId)

  const client = redisClient.getClientSafe()
  const accountKey = RedisKeys.accounts.azureOpenai(accountId)

  // 从Redis中删除账户数据
  await client.del(accountKey)

  // 从索引中移除
  await redisClient.removeFromIndex(RedisKeys.accounts.azureOpenaiIndex, accountId)

  // 从共享账户集合中移除
  await client.srem(RedisKeys.accounts.sharedAzureOpenai, accountId)

  logger.info(`Deleted Azure OpenAI account: ${accountId}`)
  return true
}

// 获取所有账户
export const getAllAccounts = async () => {
  const accountIds = await redisClient.getAllIdsByIndex(
    RedisKeys.accounts.azureOpenaiIndex,
    RedisKeys.accounts.azureOpenaiPattern,
    /^azure_openai:account:(.+)$/,
  )

  if (!accountIds || accountIds.length === 0) {
    return []
  }

  const keys = accountIds.map((id) => RedisKeys.accounts.azureOpenai(id))
  const accounts = []
  const dataList = await redisClient.batchHgetallChunked(keys)

  for (let i = 0; i < keys.length; i++) {
    const accountData = dataList[i]
    if (accountData && Object.keys(accountData).length > 0) {
      // 不返回敏感数据给前端
      delete accountData.apiKey

      // 解析代理配置
      if (accountData.proxy && typeof accountData.proxy === 'string') {
        try {
          accountData.proxy = JSON.parse(accountData.proxy)
        } catch (e) {
          accountData.proxy = null
        }
      }

      // 解析支持的模型
      if (accountData.supportedModels && typeof accountData.supportedModels === 'string') {
        try {
          accountData.supportedModels = JSON.parse(accountData.supportedModels)
        } catch (e) {
          accountData.supportedModels = ['gpt-4', 'gpt-35-turbo']
        }
      }

      accounts.push({
        ...accountData,
        isActive: accountData.isActive === 'true',
        schedulable: accountData.schedulable !== 'false',

        // 前端显示订阅过期时间（业务字段）
        expiresAt: accountData.subscriptionExpiresAt || null,
        platform: 'azure-openai',
      })
    }
  }

  return accounts
}

// 获取共享账户
export const getSharedAccounts = async () => {
  const client = redisClient.getClientSafe()
  const accountIds = await client.smembers(RedisKeys.accounts.sharedAzureOpenai)

  if (!accountIds || accountIds.length === 0) {
    return []
  }

  const accounts = []
  for (const accountId of accountIds) {
    const account = await getAccount(accountId)
    if (account && account.isActive === 'true') {
      accounts.push(account)
    }
  }

  return accounts
}

/**
 * 检查账户订阅是否过期
 * @param {Object} account - 账户对象
 * @returns {boolean} - true: 已过期, false: 未过期
 */
const isSubscriptionExpired = (account) => {
  if (!account.subscriptionExpiresAt) {
    return false // 未设置视为永不过期
  }
  const expiryDate = new Date(account.subscriptionExpiresAt)
  return expiryDate <= new Date()
}

// All bound, session and shared selections use the same hard gates.
export const _isAccountAvailable = async (accountId, accountType, requestedModel = null) => {
  if (accountType !== 'azure-openai') {
    return false
  }
  const account = await getAccount(accountId)
  if (
    !account ||
    String(account.isActive) !== 'true' ||
    String(account.schedulable) !== 'true' ||
    isSubscriptionExpired(account) ||
    (account.authType === 'entra' && account.tokenExpiresAt && Date.parse(account.tokenExpiresAt) <= Date.now())
  ) {
    return false
  }
  const model = requestedModel?.replace(/^azure\//, '')
  if (model && account.supportedModels?.length && !account.supportedModels.includes(model)) {
    return false
  }
  const protectionDisabled = String(account.disableAutoProtection) === 'true'
  return protectionDisabled || !(await upstreamErrorHelper.isTempUnavailable(accountId, 'azure-openai'))
}

export const selectAvailableAccount = async (sessionId = null, boundAccountId = null, requestedModel = null) => {
  if (boundAccountId && (await _isAccountAvailable(boundAccountId, 'azure-openai', requestedModel))) {
    return getAccount(boundAccountId)
  }
  if (sessionId) {
    const client = redisClient.getClientSafe()
    const accountId = await client.get(RedisKeys.session.azureOpenaiMapping(sessionId))
    if (accountId && (await _isAccountAvailable(accountId, 'azure-openai', requestedModel))) {
      return getAccount(accountId)
    }
  }

  // 获取所有共享账户
  const sharedAccounts = await getSharedAccounts()

  // 过滤出可用的账户（异步过滤，包含临时不可用检查）
  const availableAccounts = []
  for (const acc of sharedAccounts) {
    if (await _isAccountAvailable(acc.id, 'azure-openai', requestedModel)) {
      availableAccounts.push(acc)
    }
  }

  if (availableAccounts.length === 0) {
    throw Object.assign(new Error('No available Azure OpenAI accounts'), { statusCode: 503 })
  }

  // 按优先级排序并选择
  availableAccounts.sort((a, b) => (b.priority || 50) - (a.priority || 50))
  const selectedAccount = availableAccounts[0]

  // 如果有会话ID，保存映射关系
  if (sessionId && selectedAccount) {
    const client = redisClient.getClientSafe()
    const mappingKey = RedisKeys.session.azureOpenaiMapping(sessionId)
    await client.setex(mappingKey, 3600, selectedAccount.id) // 1小时过期
  }

  logger.debug(`Selected Azure OpenAI account: ${selectedAccount.id}`)
  return selectedAccount
}

// 更新账户使用量
export const updateAccountUsage = async (accountId, tokens) => {
  const client = redisClient.getClientSafe()
  const now = new Date().toISOString()

  // 使用 HINCRBY 原子操作更新使用量
  await client.hincrby(RedisKeys.accounts.azureOpenai(accountId), 'totalTokensUsed', tokens)
  await client.hset(RedisKeys.accounts.azureOpenai(accountId), 'lastUsedAt', now)

  logger.debug(`Updated Azure OpenAI account ${accountId} usage: ${tokens} tokens`)
}

// 健康检查单个账户
export const healthCheckAccount = async (accountId) => {
  try {
    const account = await getAccount(accountId)
    if (!account) {
      return { id: accountId, status: 'error', message: 'Account not found' }
    }

    // 简单检查配置是否完整
    if (!account.azureEndpoint || !account.apiKey || !account.deploymentName) {
      return {
        id: accountId,
        status: 'error',
        message: 'Incomplete configuration',
      }
    }

    // 可以在这里添加实际的API调用测试
    // 暂时返回成功状态
    return {
      id: accountId,
      status: 'healthy',
      message: 'Account is configured correctly',
    }
  } catch (error) {
    logger.error(`Health check failed for Azure OpenAI account ${accountId}:`, error)
    return {
      id: accountId,
      status: 'error',
      message: error.message,
    }
  }
}

// 批量健康检查
export const performHealthChecks = async () => {
  const accounts = await getAllAccounts()
  const results = []

  for (const account of accounts) {
    const result = await healthCheckAccount(account.id)
    results.push(result)
  }

  return results
}

// 切换账户的可调度状态
export const toggleSchedulable = async (accountId, requested) => {
  const account = await getAccount(accountId)
  if (!account) {
    throw new Error('Account not found')
  }

  const currentSchedulable = account.schedulable === 'true'
  const target = resolveSchedulableTarget(currentSchedulable, requested)
  if (target === currentSchedulable) {
    return { success: true, id: accountId, schedulable: target, changed: false }
  }
  const newSchedulable = String(target)
  await updateAccount(accountId, { schedulable: newSchedulable })

  return {
    id: accountId,
    schedulable: newSchedulable === 'true',
  }
}

// 迁移 API Keys 以支持 Azure OpenAI
export const migrateApiKeysForAzureSupport = async () => {
  const client = redisClient.getClientSafe()
  const apiKeyIds = await client.smembers(RedisKeys.apiKey.legacyAll)

  let migratedCount = 0
  for (const keyId of apiKeyIds) {
    const keyData = await client.hgetall(RedisKeys.apiKey.legacyData(keyId))
    if (keyData && !keyData.azureOpenaiAccountId) {
      // 添加 Azure OpenAI 账户ID字段（初始为空）
      await client.hset(RedisKeys.apiKey.legacyData(keyId), 'azureOpenaiAccountId', '')
      migratedCount++
    }
  }

  logger.info(`Migrated ${migratedCount} API keys for Azure OpenAI support`)
  return migratedCount
}

// 重置Azure OpenAI账户所有异常状态
export const resetAccountStatus = async (accountId) => {
  try {
    const accountData = await getAccount(accountId)
    if (!accountData) {
      throw new Error('Account not found')
    }

    const client = redisClient.getClientSafe()
    const accountKey = RedisKeys.accounts.azureOpenai(accountId)

    const updates = {
      status: 'active',
      errorMessage: '',
      schedulable: 'true',
      isActive: 'true',
    }

    const fieldsToDelete = [
      'rateLimitedAt',
      'rateLimitStatus',
      'unauthorizedAt',
      'unauthorizedCount',
      'overloadedAt',
      'overloadStatus',
      'blockedAt',
      'quotaStoppedAt',
    ]

    await client.hset(accountKey, updates)
    await client.hdel(accountKey, ...fieldsToDelete)

    logger.success(`Reset all error status for Azure OpenAI account ${accountId}`)

    // 清除临时不可用状态
    await upstreamErrorHelper.clearTempUnavailable(accountId, 'azure-openai').catch(() => {})

    // 异步发送 Webhook 通知（忽略错误）
    try {
      await webhookNotifier.sendAccountAnomalyNotification({
        accountId,
        accountName: accountData.name || accountId,
        platform: 'azure-openai',
        status: 'recovered',
        errorCode: 'STATUS_RESET',
        reason: 'Account status manually reset',
        timestamp: new Date().toISOString(),
      })
    } catch (webhookError) {
      logger.warn('Failed to send webhook notification for Azure OpenAI status reset:', webhookError)
    }

    return { success: true, accountId }
  } catch (error) {
    logger.error(`Failed to reset Azure OpenAI account status: ${accountId}`, error)
    throw error
  }
}
