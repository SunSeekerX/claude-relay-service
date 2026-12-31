import Redis from 'ioredis'
import { config } from '../../config/config.js'
import { logger } from '../common/logger.js'
import { RedisKeys, TTL } from './redis_key.js'
import { RedisLua } from './redis_lua.js'
import * as _lockQueueStore from './redis_lock_queue_store.js'
import * as _concurrencyQueueStore from './redis_concurrency_queue_store.js'
import * as _accountTestStore from './redis_account_test_store.js'
import * as _scanBatchStore from './redis_scan_batch_store.js'
import * as _globalStatsStore from './redis_global_stats_store.js'
import * as _proxyStore from './redis_proxy_store.js'
import * as _accountStore from './redis_account_store.js'
import * as _accountUsageStore from './redis_account_usage_store.js'
import * as _sessionStore from './redis_session_store.js'
import * as _systemStatsStore from './redis_system_stats_store.js'
import * as _concurrencyStore from './redis_concurrency_store.js'
import * as _costStatsStore from './redis_cost_stats_store.js'
import * as _usageStatsStore from './redis_usage_stats_store.js'
import * as _apiKeyStore from './redis_api_key_store.js'
import * as _migrationStore from './redis_migration_store.js'
import * as _relayRoutesStore from './redis_relay_routes_store.js'
import * as _relayOpsStore from './redis_relay_ops_store.js'
import * as _accountModelStore from './redis_account_model_store.js'
import * as _tokenizerStore from './redis_tokenizer_store.js'
import * as _responsesStore from './redis_responses_store.js'
import * as _geminiInteractionsStore from './redis_gemini_interactions_store.js'
import * as _geminiCodeAssistStore from './redis_gemini_code_assist_store.js'
import * as timezone from '../common/timezone.js'

let _webhookAlertServicePromise = null
const notifyRedisSystemError = (err) => {
  if (!_webhookAlertServicePromise) {
    _webhookAlertServicePromise = import('../modules/webhook/webhook_alert_service.js').catch((loadError) => {
      _webhookAlertServicePromise = null
      logger.debug('Lazy load webhook_alert_service failed:', loadError)
      return null
    })
  }
  void _webhookAlertServicePromise
    .then((mod) => mod?.notifySystemError?.('redis', err, { reason: 'Redis 连接异常' }))
    .catch((alertError) => {
      logger.debug('Failed to dispatch Redis systemError alert:', alertError)
    })
}

const CUSTOM_REDIS_COMMANDS = [
  ['crsCostReserve', 6, RedisLua.cost.reserve],
  ['crsCostRelease', 2, RedisLua.cost.release],
  ['crsCostIncrementTotal', 4, RedisLua.cost.incrementTotal],
  ['crsCostIncrementStats', 6, RedisLua.cost.incrementStatistics],
  ['crsConcurrencyIncr', 1, RedisLua.concurrency.incr],
  ['crsConcurrencyRefresh', 1, RedisLua.concurrency.refreshLease],
  ['crsConcurrencyDecr', 1, RedisLua.concurrency.decr],
  ['crsConcurrencyGet', 1, RedisLua.concurrency.get],
  ['touchApiKeyLastUsed', 2, RedisLua.apiKey.touchLastUsed],
  ['crsRateLimitCheckAndIncr', 4, RedisLua.rateLimit.checkAndIncr],
  ['crsRateLimitIncrCounters', 3, RedisLua.rateLimit.incrementCounters],
]

const CUSTOM_REDIS_COMMAND_NAMES = CUSTOM_REDIS_COMMANDS.map(([name]) => name)

// 必须在首条业务命令创建 auto-pipeline 之前预注册全部自定义 Lua 命令，
// 否则 ioredis v6 enableAutoPipelining 在同 tick 懒注册会触发 pipeline[fn] is not a function 并错位回调
export const registerCustomRedisCommands = (client) => {
  if (!client || typeof client.defineCommand !== 'function') {
    return client
  }
  for (const [name, numberOfKeys, lua] of CUSTOM_REDIS_COMMANDS) {
    if (typeof client[name] !== 'function') {
      client.defineCommand(name, { numberOfKeys, lua })
    }
  }
  client._crsCostCmdsDefined = true
  client._crsConcurrencyCmdsDefined = true
  client._crsRateLimitCheckDefined = true
  return client
}

class RedisClient {
  constructor() {
    this.client = null
    this.isConnected = false
  }

  async connect() {
    try {
      this.client = new Redis({
        host: config.redis.host,
        port: config.redis.port,
        password: config.redis.password,
        db: config.redis.db,
        connectTimeout: config.redis.connectTimeout || 10000,
        // 自动管道合并同一事件循环 tick 内并发请求发出的 Redis 命令，显著降低 RTT
        enableAutoPipelining: true,
        autoPipeliningIgnoredCommands: CUSTOM_REDIS_COMMAND_NAMES,
        // ioredis v6 无 retryDelayOnFailover；用 retryStrategy 控制重连间隔
        retryStrategy: (times) => Math.min(times * (config.redis.retryDelayOnFailover || 100), 2000),
        maxRetriesPerRequest: config.redis.maxRetriesPerRequest,
        lazyConnect: config.redis.lazyConnect,
        tls: config.redis.enableTLS ? {} : false,
      })
      registerCustomRedisCommands(this.client)

      this.client.on('connect', () => {
        this.isConnected = true
        logger.info('Redis connected successfully')
      })

      this.client.on('error', (err) => {
        this.isConnected = false
        logger.error('Redis connection error:', err)
        notifyRedisSystemError(err)
      })

      this.client.on('close', () => {
        this.isConnected = false
        logger.warn('Redis connection closed')
      })

      // 只有在 lazyConnect 模式下才需要手动调用 connect()
      // 如果 Redis 已经连接或正在连接中，则跳过
      if (this.client.status !== 'connecting' && this.client.status !== 'connect' && this.client.status !== 'ready') {
        await this.client.connect()
      } else {
        // 等待 ready 状态
        await new Promise((resolve, reject) => {
          if (this.client.status === 'ready') {
            resolve()
          } else {
            this.client.once('ready', resolve)
            this.client.once('error', reject)
          }
        })
      }
      return this.client
    } catch (error) {
      logger.error('Failed to connect to Redis:', error)
      throw error
    }
  }

  async disconnect() {
    if (this.client) {
      await this.client.quit()
      this.isConnected = false
      logger.info('Redis disconnected')
    }
  }

  getClient() {
    if (!this.client || !this.isConnected) {
      logger.warn('Redis client is not connected')
      return null
    }
    return this.client
  }

  // 安全获取客户端（用于关键操作）
  getClientSafe() {
    if (!this.client || !this.isConnected) {
      throw new Error('Redis client is not connected')
    }
    return this.client
  }

  /**
   * 使用 SCAN 获取所有 API Key ID（避免 KEYS 命令阻塞）
   * @returns {Promise<string[]>} API Key ID 列表（已去重）
   */

  /**
   * 获取所有 API Key 的标签（去重排序）。
   * 不走 tags:all 快路径：tags:all 是派生缓存，若漂移成"缺真标签"会被静默当完整结果返回
   * （scard 只能滤掉多余的死标签、滤不出缺失的真标签，且非空就不再回退）。
   * 故索引就绪时按 idx:all 的 keyId 现算 live key 真实 tags（_extractTagsFromKeyIds 过滤 isDeleted），
   * 不依赖 tags:all 完整性（只信 idx:all 成员，由漂移检测维护）；未就绪 / 空则全量 SCAN（最权威）。
   * @returns {Promise<string[]>} 去重排序后的标签列表
   */

  /**
   * 检查索引是否就绪
   */

  /**
   * 批量获取 API Key 数据（使用 Pipeline 优化）
   * @param {string[]} keyIds - API Key ID 列表
   * @returns {Promise<Object[]>} API Key 数据列表
   */

  /**
   * 解析 API Key 数据，将字符串转换为正确的类型
   * @param {Object} data - 原始数据
   * @returns {Object} 解析后的数据
   */

  /**
   * 获取 API Keys 分页数据（不含费用，用于优化列表加载）
   * @param {Object} options - 分页和筛选选项
   * @returns {Promise<{items: Object[], pagination: Object, availableTags: string[]}>}
   */

  /**
   * 获取使用了指定模型的 Key IDs（OR 逻辑）
   * 使用 EXISTS + pipeline 批量检查 alltime 键，避免 KEYS 全量扫描
   * 支持分批处理和 fallback 到 SCAN 模式
   */

  /**
   * 获取所有被使用过的模型列表
   */

  // 账户 CRUD（Claude/Droid/OpenAI）— 已抽出至 ./redis/accountStore.js
  // attach 在单例创建后调用（见文件末尾装配区）

  // 账户余额缓存（API 查询结果）
  async setAccountBalance(platform, accountId, balanceData, ttl = TTL.accountBalance) {
    const key = RedisKeys.account.balance(platform, accountId)

    const payload = {
      balance:
        balanceData && balanceData.balance !== null && balanceData.balance !== undefined
          ? String(balanceData.balance)
          : '',
      currency: balanceData?.currency || 'USD',
      lastRefreshAt: balanceData?.lastRefreshAt || new Date().toISOString(),
      queryMethod: balanceData?.queryMethod || 'api',
      status: balanceData?.status || 'success',
      errorMessage: balanceData?.errorMessage || balanceData?.error || '',
      rawData: balanceData?.rawData ? JSON.stringify(balanceData.rawData) : '',
      quota: balanceData?.quota ? JSON.stringify(balanceData.quota) : '',
    }

    await this.client.hset(key, payload)
    await this.client.expire(key, ttl)
  }

  async getAccountBalance(platform, accountId) {
    const key = RedisKeys.account.balance(platform, accountId)
    const [data, ttlSeconds] = await Promise.all([this.client.hgetall(key), this.client.ttl(key)])

    if (!data || Object.keys(data).length === 0) {
      return null
    }

    let rawData = null
    if (data.rawData) {
      try {
        rawData = JSON.parse(data.rawData)
      } catch (error) {
        rawData = null
      }
    }

    let quota = null
    if (data.quota) {
      try {
        quota = JSON.parse(data.quota)
      } catch (error) {
        quota = null
      }
    }

    return {
      balance: data.balance ? parseFloat(data.balance) : null,
      currency: data.currency || 'USD',
      lastRefreshAt: data.lastRefreshAt || null,
      queryMethod: data.queryMethod || null,
      status: data.status || null,
      errorMessage: data.errorMessage || '',
      rawData,
      quota,
      ttlSeconds: Number.isFinite(ttlSeconds) ? ttlSeconds : null,
    }
  }

  // 账户余额缓存（本地统计）
  async setLocalBalance(platform, accountId, statisticsData, ttl = TTL.accountBalanceLocal) {
    const key = RedisKeys.account.balanceLocal(platform, accountId)

    await this.client.hset(key, {
      estimatedBalance: JSON.stringify(statisticsData || {}),
      lastCalculated: new Date().toISOString(),
    })
    await this.client.expire(key, ttl)
  }

  async getLocalBalance(platform, accountId) {
    const key = RedisKeys.account.balanceLocal(platform, accountId)
    const data = await this.client.hgetall(key)

    if (!data || !data.estimatedBalance) {
      return null
    }

    try {
      return JSON.parse(data.estimatedBalance)
    } catch (error) {
      return null
    }
  }

  async deleteAccountBalance(platform, accountId) {
    const key = RedisKeys.account.balance(platform, accountId)
    const localKey = RedisKeys.account.balanceLocal(platform, accountId)
    await this.client.del(key, localKey)
  }

  // 账户余额脚本配置
  async setBalanceScriptConfig(platform, accountId, scriptConfig) {
    const key = RedisKeys.account.balanceScript(platform, accountId)
    await this.client.set(key, JSON.stringify(scriptConfig || {}))
  }

  async getBalanceScriptConfig(platform, accountId) {
    const key = RedisKeys.account.balanceScript(platform, accountId)
    const raw = await this.client.get(key)
    if (!raw) {
      return null
    }
    try {
      return JSON.parse(raw)
    } catch (error) {
      return null
    }
  }

  async deleteBalanceScriptConfig(platform, accountId) {
    const key = RedisKeys.account.balanceScript(platform, accountId)
    return await this.client.del(key)
  }

  // 清理过期数据（使用 scanKeys 替代 keys）
  async cleanup() {
    try {
      const patterns = [
        RedisKeys.usage.dailyPattern,
        RedisKeys.rateLimit.pattern,
        RedisKeys.session.adminPattern,
        RedisKeys.session.stickyPattern,
        RedisKeys.session.oauthPattern,
      ]

      const TTL_BATCH_SIZE = 500
      for (const pattern of patterns) {
        const keys = await this.scanKeys(pattern)
        for (let i = 0; i < keys.length; i += TTL_BATCH_SIZE) {
          const batch = keys.slice(i, i + TTL_BATCH_SIZE)
          const ttlPipeline = this.client.pipeline()
          for (const key of batch) {
            ttlPipeline.ttl(key)
          }
          const ttlResults = await ttlPipeline.exec()

          const expirePipeline = this.client.pipeline()
          let needExpire = false
          for (let j = 0; j < batch.length; j++) {
            const [err, ttl] = ttlResults[j] || []
            if (!err && ttl === -1) {
              const key = batch[j]
              if (key.startsWith(RedisKeys.session.oauthPrefix)) {
                expirePipeline.expire(key, TTL.oauthSession) // OAuth会话设置10分钟过期
              } else {
                expirePipeline.expire(key, TTL.oauthCleanupOther) // 其他设置1天过期
              }
              needExpire = true
            }
          }
          if (needExpire) {
            await expirePipeline.exec()
          }
        }
      }

      logger.info('Redis cleanup completed')
    } catch (error) {
      logger.error('Redis cleanup failed:', error)
    }
  }

  // 并发管理方法（用于管理员手动清理）

  /**
   * 获取所有并发状态（使用 scanKeys 替代 keys）
   * @returns {Promise<Array>} 并发状态列表
   */

  /**
   * 获取特定 API Key 的并发状态详情
   * @param {string} apiKeyId - API Key ID
   * @returns {Promise<Object>} 并发状态详情
   */

  /**
   * 强制清理特定 API Key 的并发计数（忽略租约）
   * @param {string} apiKeyId - API Key ID
   * @returns {Promise<Object>} 清理结果
   */

  /**
   * 强制清理所有并发计数（使用 scanKeys 替代 keys）
   * @returns {Promise<Object>} 清理结果
   */

  /**
   * 清理过期的并发条目（不影响活跃请求，使用 scanKeys 替代 keys）
   * @param {string} apiKeyId - API Key ID（可选，不传则清理所有）
   * @returns {Promise<Object>} 清理结果
   */

  // Basic Redis operations wrapper methods for convenience
  async get(key) {
    const client = this.getClientSafe()
    return await client.get(key)
  }

  async set(key, value, ...args) {
    const client = this.getClientSafe()
    return await client.set(key, value, ...args)
  }

  async setex(key, ttl, value) {
    const client = this.getClientSafe()
    return await client.setex(key, ttl, value)
  }

  async del(...keys) {
    const client = this.getClientSafe()
    return await client.del(...keys)
  }

  async keys(pattern) {
    const client = this.getClientSafe()
    return await client.keys(pattern)
  }
}

export const redis = new RedisClient()

// 分布式锁 + 用户消息队列 — 已抽出至 ./redis/lockQueueStore.js（attach 挂同一单例）
_lockQueueStore.attach(redis)

// 导出时区辅助函数 — 注入系统配置时区偏移，避免各调用点漏传 offset 退回硬编码 +8
const tzOffset = config.system.timezoneOffset
redis.getDateInTimezone = (date) => timezone.getDateInTimezone(date, tzOffset)
redis.getDateStringInTimezone = (date) => timezone.getDateStringInTimezone(date, tzOffset)
redis.getHourInTimezone = (date) => timezone.getHourInTimezone(date, tzOffset)
redis.getWeekStringInTimezone = (date) => timezone.getWeekStringInTimezone(date, tzOffset)
redis.getPeriodString = (resetDay, resetHour, date) => timezone.getPeriodString(resetDay, resetHour, date, tzOffset)
redis.getNextResetTime = (resetDay, resetHour) => timezone.getNextResetTime(resetDay, resetHour, tzOffset)
redis.getPeriodStartDate = (resetDay, resetHour, date) =>
  timezone.getPeriodStartDate(resetDay, resetHour, date, tzOffset)

// ===
// API Key 并发请求排队 — 已抽出至 ./redis/concurrencyQueueStore.js（attach 挂同一单例）
// ===
_concurrencyQueueStore.attach(redis)

// ===
// 账户测试历史相关操作 — 已抽出至 ./redis/accountTestStore.js（attach 挂同一单例）
// ===
_accountTestStore.attach(redis)

// ===
// SCAN/批量/索引辅助 — 已抽出至 ./redis/scanBatchStore.js（attach 挂同一单例）
// ===
_scanBatchStore.attach(redis)

// ===
// 全局统计/数据迁移/系统指标 — 已抽出至 ./redis/globalStatsStore.js（attach 挂同一单例）
// ===
_globalStatsStore.attach(redis)

// === 代理池相关方法 ===
// 已按域抽出至 ./redis/proxyStore.js；attach 挂到同一单例（this 绑定不变）。
_proxyStore.attach(redis)

// ===
// 账户 CRUD（Claude/Droid/OpenAI）— 已抽出至 ./redis/accountStore.js（attach 挂同一单例）
// ===
_accountStore.attach(redis)
_accountUsageStore.attach(redis)

// 会话/OAuth/会话映射 — 已抽出至 ./redis/sessionStore.js
_sessionStore.attach(redis)

// 系统统计/实时指标 — 已抽出至 ./redis/systemStatsStore.js
_systemStatsStore.attach(redis)

// API Key/Console 并发控制 — 已抽出至 ./redis/concurrencyStore.js
_concurrencyStore.attach(redis)

// 成本统计 — 已抽出至 ./redis/costStatsStore.js
_costStatsStore.attach(redis)

// 用量统计 — 已抽出至 ./redis/usageStatsStore.js
_usageStatsStore.attach(redis)

// API Key CRUD/标签/分页 — 已抽出至 ./redis/apiKeyStore.js
_apiKeyStore.attach(redis)
_relayRoutesStore.attach(redis)
_relayOpsStore.attach(redis)
_accountModelStore.attach(redis)
_tokenizerStore.attach(redis)
_responsesStore.attach(redis)
_geminiInteractionsStore.attach(redis)
_geminiCodeAssistStore.attach(redis)

// 启动期数据迁移 — 已抽出至 ./redis/migrationStore.js
_migrationStore.attach(redis)
