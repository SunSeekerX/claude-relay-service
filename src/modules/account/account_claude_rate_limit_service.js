import { redis } from '../../infra/redis.js'
import { RedisKeys } from '../../infra/redis_key.js'
import { logger } from '../../common/logger.js'

// 按模型家族存储的限流字段名（沿用既有 opus/fable 字段名，向后兼容旧数据）
export const modelRateLimitFields = (family) => ({
  atField: `${family}RateLimitedAt`,
  endField: `${family}RateLimitEndAt`,
})

// 标记账号在某个模型家族上的限流（仅影响该模型路由，不停用整个账号）
export const markAccountModelRateLimited = async (accountId, family, rateLimitResetTimestamp = null) => {
  try {
    const accountData = await redis.getClaudeAccount(accountId)
    if (!accountData || Object.keys(accountData).length === 0) {
      throw new Error('Account not found')
    }

    if (accountData.disableAutoProtection === true || accountData.disableAutoProtection === 'true') {
      logger.info(
        ` Account ${accountData.name} (${accountId}) has auto-protection disabled, skipping ${family} rate limit marking`,
      )
      return { success: true, skipped: true }
    }

    const { atField, endField } = modelRateLimitFields(family)
    const updatedAccountData = { ...accountData }
    updatedAccountData[atField] = new Date().toISOString()

    if (rateLimitResetTimestamp) {
      const resetTime = new Date(rateLimitResetTimestamp * 1000)
      updatedAccountData[endField] = resetTime.toISOString()
      logger.warn(
        ` Account ${accountData.name} (${accountId}) reached ${family} model cap, resets at ${resetTime.toISOString()}`,
      )
    } else {
      logger.warn(`Account ${accountData.name} (${accountId}) reported ${family} limit without reset timestamp`)
    }

    await redis.setClaudeAccount(accountId, updatedAccountData)
    return { success: true }
  } catch (error) {
    logger.error(`Failed to mark ${family} rate limit for account: ${accountId}`, error)
    throw error
  }
}

// 清除账号在某个模型家族上的限流状态
export const clearAccountModelRateLimit = async (accountId, family) => {
  try {
    const accountData = await redis.getClaudeAccount(accountId)
    if (!accountData || Object.keys(accountData).length === 0) {
      return { success: true }
    }

    const { atField, endField } = modelRateLimitFields(family)
    const updatedAccountData = { ...accountData }
    delete updatedAccountData[atField]
    delete updatedAccountData[endField]

    await redis.setClaudeAccount(accountId, updatedAccountData)

    const redisKey = RedisKeys.accounts.claude(accountId)
    if (redis.client && typeof redis.client.hdel === 'function') {
      await redis.client.hdel(redisKey, atField, endField)
    }

    logger.info(`Cleared ${family} rate limit state for account ${accountId}`)
    return { success: true }
  } catch (error) {
    logger.error(`Failed to clear ${family} rate limit for account: ${accountId}`, error)
    throw error
  }
}

// 获取账号在某个模型家族上的限流信息（自动清理过期状态）
export const getAccountModelRateLimitInfo = async (accountId, family, accountData = null) => {
  try {
    const { atField, endField } = modelRateLimitFields(family)
    const data = accountData || (await redis.getClaudeAccount(accountId))
    if (!data || Object.keys(data).length === 0 || !data[endField]) {
      return { isRateLimited: false, rateLimitedAt: null, resetAt: null, minutesRemaining: 0 }
    }

    const resetAtMs = Date.parse(data[endField])
    if (Number.isNaN(resetAtMs)) {
      return {
        isRateLimited: false,
        rateLimitedAt: data[atField] || null,
        resetAt: null,
        minutesRemaining: 0,
      }
    }

    const nowMs = Date.now()
    if (nowMs >= resetAtMs) {
      await clearAccountModelRateLimit(accountId, family).catch(() => {})
      return {
        isRateLimited: false,
        rateLimitedAt: data[atField] || null,
        resetAt: data[endField],
        minutesRemaining: 0,
      }
    }

    return {
      isRateLimited: true,
      rateLimitedAt: data[atField] || null,
      resetAt: data[endField],
      minutesRemaining: Math.max(0, Math.ceil((resetAtMs - nowMs) / (1000 * 60))),
    }
  } catch (error) {
    logger.error(`Failed to get ${family} rate limit info for account: ${accountId}`, error)
    return { isRateLimited: false, rateLimitedAt: null, resetAt: null, minutesRemaining: 0 }
  }
}

// 检查账号在某个模型家族上是否处于限流状态（自动清理过期标记）
export const isAccountModelRateLimited = async (accountId, family, preloadedAccount = null) => {
  try {
    const { endField } = modelRateLimitFields(family)
    const accountData = preloadedAccount || (await redis.getClaudeAccount(accountId))
    if (!accountData || Object.keys(accountData).length === 0 || !accountData[endField]) {
      return false
    }

    const resetTime = new Date(accountData[endField])
    if (Number.isNaN(resetTime.getTime()) || new Date() >= resetTime) {
      await clearAccountModelRateLimit(accountId, family)
      return false
    }

    return true
  } catch (error) {
    logger.error(`Failed to check ${family} rate limit status for account: ${accountId}`, error)
    return false
  }
}

// 检查并清理已过期的模型家族限流标记
export const clearExpiredModelRateLimit = async (accountId, family) => {
  try {
    const { endField } = modelRateLimitFields(family)
    const accountData = await redis.getClaudeAccount(accountId)
    if (!accountData || Object.keys(accountData).length === 0 || !accountData[endField]) {
      return { success: true }
    }

    const resetTime = new Date(accountData[endField])
    if (Number.isNaN(resetTime.getTime()) || new Date() >= resetTime) {
      await clearAccountModelRateLimit(accountId, family)
    }

    return { success: true }
  } catch (error) {
    logger.error(`Failed to clear expired ${family} rate limit for account: ${accountId}`, error)
    throw error
  }
}
