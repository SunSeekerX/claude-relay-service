import { redis } from '../../infra/redis.js'
import { logger } from '../../common/logger.js'
import { RedisKeys } from '../../infra/redis_key.js'
import { RedisLua } from '../../infra/redis_lua.js'
import crypto from 'node:crypto'

/**
 * Token 刷新锁服务
 * 提供分布式锁机制，避免并发刷新问题
 */
class TokenRefreshService {
  constructor() {
    this.lockTTL = 60 // 锁的TTL: 60秒（token刷新通常在30秒内完成）
  }

  /**
   * 获取分布式锁
   * 返回本次加锁独占的 lockId（真值字符串），未获取到时返回 null。
   * 调用方必须把该 lockId 透传给 releaseLock，避免多协程共享 Map 覆盖导致误删他人活锁。
   */
  async acquireLock(lockKey) {
    try {
      const client = redis.getClientSafe()
      const lockId = crypto.randomUUID()
      const result = await client.set(lockKey, lockId, 'NX', 'EX', this.lockTTL)

      if (result === 'OK') {
        logger.debug(`Acquired lock ${lockKey} with ID ${lockId}, TTL: ${this.lockTTL}s`)
        return lockId
      }
      return null
    } catch (error) {
      logger.error(`Failed to acquire lock ${lockKey}:`, error)
      return null
    }
  }

  /**
   * 释放分布式锁
   * 使用 Lua Owner-CAS 脚本，仅当 Redis 中的锁值与本次持有的 lockId 精确匹配时才删除
   */
  async releaseLock(lockKey, lockId) {
    try {
      if (typeof lockId !== 'string' || !lockId) {
        logger.warn(`No valid lock ID provided for ${lockKey}, skipping release`)
        return false
      }

      const client = redis.getClientSafe()
      const result = await client.eval(RedisLua.lock.compareAndDel, 1, lockKey, lockId)

      if (result === 1) {
        logger.debug(`Released lock ${lockKey} with ID ${lockId}`)
        return true
      }

      logger.warn(`Lock ${lockKey} was not released - value mismatch or already expired`)
      return false
    } catch (error) {
      logger.error(`Failed to release lock ${lockKey}:`, error)
      return false
    }
  }

  /**
   * 获取刷新锁
   * @param {string} accountId - 账户ID
   * @param {string} platform - 平台类型 (claude/gemini/openai/grok)
   * @returns {Promise<string|null>} 成功返回唯一 lockId（真值），失败返回 null
   */
  async acquireRefreshLock(accountId, platform = 'claude') {
    const lockKey = RedisKeys.lock.tokenRefresh(platform, accountId)
    return await this.acquireLock(lockKey)
  }

  /**
   * 释放刷新锁
   * @param {string} accountId - 账户ID
   * @param {string} platform - 平台类型 (claude/gemini/openai/grok)
   * @param {string} lockId - acquireRefreshLock 返回的唯一锁标识
   */
  async releaseRefreshLock(accountId, platform = 'claude', lockId = null) {
    const lockKey = RedisKeys.lock.tokenRefresh(platform, accountId)
    return await this.releaseLock(lockKey, lockId)
  }

  /**
   * 检查刷新锁状态
   * @param {string} accountId - 账户ID
   * @param {string} platform - 平台类型 (claude/gemini)
   * @returns {Promise<boolean>} 锁是否存在
   */
  async isRefreshLocked(accountId, platform = 'claude') {
    const lockKey = RedisKeys.lock.tokenRefresh(platform, accountId)
    try {
      const client = redis.getClientSafe()
      const exists = await client.exists(lockKey)
      return exists === 1
    } catch (error) {
      logger.error(`Failed to check lock status ${lockKey}:`, error)
      return false
    }
  }

  /**
   * 获取锁的剩余TTL
   * @param {string} accountId - 账户ID
   * @param {string} platform - 平台类型 (claude/gemini)
   * @returns {Promise<number>} 剩余秒数，-1表示锁不存在
   */
  async getLockTTL(accountId, platform = 'claude') {
    const lockKey = RedisKeys.lock.tokenRefresh(platform, accountId)
    try {
      const client = redis.getClientSafe()
      const ttl = await client.ttl(lockKey)
      return ttl
    } catch (error) {
      logger.error(`Failed to get lock TTL ${lockKey}:`, error)
      return -1
    }
  }

  /**
   * 兼容旧进程退出钩子（当前锁 ID 由调用方按次持有，无全局可变 Map 状态）
   */
  cleanup() {
    logger.info('TokenRefreshService cleanup completed (stateless owner-CAS locks)')
  }
}

// 创建单例实例
export const tokenRefreshService = new TokenRefreshService()
