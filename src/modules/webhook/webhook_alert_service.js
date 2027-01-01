import { redis } from '../../infra/redis.js'
import { RedisKeys, TTL } from '../../infra/redis_key.js'
import { logger } from '../../common/logger.js'
import { formatDateWithTimezone, getISOStringWithTimezone } from '../../common/date_helper.js'
import * as timezone from '../../common/timezone.js'
import { config as appConfig } from '../../../config/config.js'
import { isApiKeyActiveFlag, isApiKeyDeleted } from '../apikey/apikey_status.js'
import { webhookConfigService } from './webhook_config_service.js'
import { webhookService } from './webhook_service.js'

// DEC_20261205_163301 Webhook 全部打通 quotaWarning（Key 额度 80%/95% 可配阈值 + 到期前 3 天提醒，周期去重）、securityAlert 与 systemError（冷却去重）
const CONFIG_CACHE_TTL_MS = 15_000
const { DAY_MS } = timezone
const EXPIRY_SCAN_BATCH_SIZE = 200
const MAX_EXPIRY_NOTIFICATIONS_PER_SCAN = 20
const LOCAL_COOLDOWN_MAX_ENTRIES = 500
const INFLIGHT_LOCK_TTL_SECONDS = 30
const DEFAULT_QUOTA_SETTINGS = {
  thresholds: [80, 95],
  expiryDays: 3,
  prepaidLowBalance: 5,
}
const SECURITY_EVENT_TITLES = {
  admin_login_rate_limited: '管理员登录触发频率限制',
  redeem_card_ip_locked: '兑换码防爆破触发 IP 锁定',
  admin_credentials_changed: '管理员账户凭据已修改',
}

let cachedWebhookConfig = null
let cachedWebhookConfigExpiresAt = 0
let cachedWebhookConfigVersion = -1
let lastKnownWebhookConfig = null
let balanceLedgerPromise = null

const localCooldownMap = new Map()
const localInflightMap = new Map()

const getBalanceLedger = async () => {
  if (!balanceLedgerPromise) {
    balanceLedgerPromise = import('../payment/payment_balance_ledger.js')
      .then((mod) => mod.balanceLedger)
      .catch((error) => {
        balanceLedgerPromise = null
        throw error
      })
  }
  return balanceLedgerPromise
}

const getRedisClient = () => {
  if (redis.isConnected === false) {
    return null
  }
  if (redis.client) {
    return redis.client
  }
  if (typeof redis.getClient === 'function') {
    return redis.getClient()
  }
  if (typeof redis.getClientSafe === 'function') {
    try {
      return redis.getClientSafe()
    } catch {
      return null
    }
  }
  return null
}

const getDateString = (date = new Date()) =>
  typeof redis.getDateStringInTimezone === 'function'
    ? redis.getDateStringInTimezone(date)
    : timezone.getDateStringInTimezone(date, appConfig.system.timezoneOffset)

const formatMoney = (value) => {
  const num = Number(value)
  if (!Number.isFinite(num)) {
    return '0.00'
  }
  if (num !== 0 && Math.abs(num) < 0.01) {
    return num.toFixed(4)
  }
  return num.toFixed(2)
}

const formatRemainingDuration = (remainingMs) => {
  const totalMinutes = Math.max(1, Math.ceil(remainingMs / 60_000))
  const days = Math.floor(totalMinutes / (24 * 60))
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) {
    return hours > 0 ? `约 ${days} 天 ${hours} 小时` : `约 ${days} 天`
  }
  if (hours > 0) {
    return `约 ${hours} 小时`
  }
  return `约 ${minutes} 分钟`
}

const extractErrorMessage = (error) => {
  if (!error) {
    return '未知系统错误'
  }
  if (typeof error === 'string') {
    return error
  }
  if (error instanceof Error) {
    return error.message || error.name || '未知系统错误'
  }
  if (typeof error === 'object' && typeof error.message === 'string' && error.message) {
    return error.message
  }
  return String(error)
}

const normalizeQuotaSettings = (raw) => {
  if (!raw || typeof raw !== 'object') {
    return {
      thresholds: [...DEFAULT_QUOTA_SETTINGS.thresholds],
      expiryDays: DEFAULT_QUOTA_SETTINGS.expiryDays,
      prepaidLowBalance: DEFAULT_QUOTA_SETTINGS.prepaidLowBalance,
    }
  }

  let thresholds = [...DEFAULT_QUOTA_SETTINGS.thresholds]
  if (Array.isArray(raw.thresholds)) {
    const valid = raw.thresholds
      .map((item) => Number(item))
      .filter((num) => Number.isInteger(num) && num >= 1 && num <= 100)
    thresholds = [...new Set(valid)].sort((a, b) => a - b).slice(0, 5)
  }

  const hasValidExpiryDays =
    raw.expiryDays !== undefined &&
    raw.expiryDays !== null &&
    raw.expiryDays !== '' &&
    typeof raw.expiryDays !== 'boolean'
  const parsedExpiryDays = hasValidExpiryDays ? Number(raw.expiryDays) : Number.NaN
  const expiryDays =
    Number.isInteger(parsedExpiryDays) && parsedExpiryDays >= 0 && parsedExpiryDays <= 90
      ? parsedExpiryDays
      : DEFAULT_QUOTA_SETTINGS.expiryDays

  const hasValidPrepaidLowBalance =
    raw.prepaidLowBalance !== undefined &&
    raw.prepaidLowBalance !== null &&
    raw.prepaidLowBalance !== '' &&
    typeof raw.prepaidLowBalance !== 'boolean'
  const parsedPrepaidLowBalance = hasValidPrepaidLowBalance ? Number(raw.prepaidLowBalance) : Number.NaN
  const prepaidLowBalance =
    Number.isFinite(parsedPrepaidLowBalance) && parsedPrepaidLowBalance >= 0
      ? parsedPrepaidLowBalance
      : DEFAULT_QUOTA_SETTINGS.prepaidLowBalance

  return {
    thresholds,
    expiryDays,
    prepaidLowBalance,
  }
}

const getConfigVersion = () =>
  typeof webhookConfigService.getConfigVersion === 'function' ? webhookConfigService.getConfigVersion() : 0

const getCachedWebhookConfig = async () => {
  const now = Date.now()
  const version = getConfigVersion()
  if (cachedWebhookConfig && now < cachedWebhookConfigExpiresAt && cachedWebhookConfigVersion === version) {
    return cachedWebhookConfig
  }

  if (redis.isConnected === false) {
    if (lastKnownWebhookConfig) {
      return lastKnownWebhookConfig
    }
    try {
      return await webhookConfigService.getConfig()
    } catch (error) {
      logger.debug('读取离线 Webhook 配置失败:', error)
      return null
    }
  }

  try {
    const loadedConfig = await webhookConfigService.getConfig()
    if (loadedConfig && typeof loadedConfig === 'object') {
      cachedWebhookConfig = loadedConfig
      cachedWebhookConfigExpiresAt = now + CONFIG_CACHE_TTL_MS
      cachedWebhookConfigVersion = getConfigVersion()
      lastKnownWebhookConfig = loadedConfig
      return loadedConfig
    }
    return lastKnownWebhookConfig
  } catch (error) {
    logger.warn('读取 Webhook 配置失败，跳过本次告警检查:', error)
    return lastKnownWebhookConfig
  }
}

const pruneLocalMap = (targetMap, now) => {
  if (targetMap.size <= LOCAL_COOLDOWN_MAX_ENTRIES) {
    return
  }
  for (const [entryKey, expiresAt] of targetMap.entries()) {
    if (expiresAt <= now) {
      targetMap.delete(entryKey)
    }
  }
}

const isLocalMapActive = (targetMap, key) => {
  const now = Date.now()
  const expiresAt = targetMap.get(key)
  if (expiresAt && expiresAt > now) {
    return true
  }
  if (expiresAt !== undefined) {
    targetMap.delete(key)
  }
  return false
}

const markLocalMap = (targetMap, key, ttlSeconds) => {
  const now = Date.now()
  pruneLocalMap(targetMap, now)
  targetMap.set(key, now + ttlSeconds * 1000)
}

const buildInflightKey = (dedupKey) => `${dedupKey}:inflight`

const isNotificationDelivered = (result) => {
  if (result === true) {
    return true
  }
  if (!result || typeof result !== 'object') {
    return false
  }
  if (result.succeeded !== undefined) {
    return Number(result.succeeded) > 0
  }
  return result.success === true
}

const isRedisKeyPresent = async (redisKey) => {
  const client = getRedisClient()
  if (!client || typeof client.get !== 'function') {
    return true
  }
  try {
    const value = await client.get(redisKey)
    return value !== null && value !== undefined
  } catch (error) {
    logger.warn(`Webhook 去重标记读取失败 (${redisKey}):`, error)
    return true
  }
}

const acquireInflightLock = async (dedupKey) => {
  const client = getRedisClient()
  if (!client || typeof client.set !== 'function') {
    return false
  }
  const inflightKey = buildInflightKey(dedupKey)
  try {
    const acquired = await client.set(inflightKey, '1', 'EX', INFLIGHT_LOCK_TTL_SECONDS, 'NX')
    return acquired === 'OK'
  } catch (error) {
    logger.warn(`Webhook 并发锁写入失败 (${inflightKey}):`, error)
    return false
  }
}

const releaseInflightLock = async (dedupKey) => {
  const client = getRedisClient()
  if (!client || typeof client.del !== 'function') {
    return
  }
  const inflightKey = buildInflightKey(dedupKey)
  try {
    await client.del(inflightKey)
  } catch (error) {
    logger.warn(`Webhook 并发锁释放失败 (${inflightKey}):`, error)
  }
}

const markRedisDedupeSent = async (redisKey, ttlSeconds) => {
  const client = getRedisClient()
  if (!client || typeof client.set !== 'function') {
    return false
  }
  try {
    await client.set(redisKey, '1', 'EX', ttlSeconds)
    return true
  } catch (error) {
    logger.warn(`Webhook 去重标记写入失败 (${redisKey}):`, error)
    return false
  }
}

const sendWithRedisDedupe = async ({ dedupKey, extraDedupKeys = [], ttlSeconds, notificationType, payload }) => {
  if (await isRedisKeyPresent(dedupKey)) {
    return { notified: false, skipped: true, reason: 'deduped' }
  }

  const lockAcquired = await acquireInflightLock(dedupKey)
  if (!lockAcquired) {
    return { notified: false, skipped: true, reason: 'inflight' }
  }

  try {
    if (await isRedisKeyPresent(dedupKey)) {
      return { notified: false, skipped: true, reason: 'deduped' }
    }

    const result = await webhookService.sendNotification(notificationType, payload)
    if (!isNotificationDelivered(result)) {
      logger.warn(`Webhook 告警未成功送达任何渠道 (${notificationType})，保留重试能力`)
      return { notified: false, failed: true, reason: 'delivery_failed', result }
    }

    await markRedisDedupeSent(dedupKey, ttlSeconds)
    if (extraDedupKeys.length > 0) {
      await Promise.allSettled(extraDedupKeys.map((extraKey) => markRedisDedupeSent(extraKey, ttlSeconds)))
    }
    return { notified: true, result }
  } catch (sendError) {
    logger.warn(`Webhook 告警发送失败 (${notificationType}):`, sendError)
    return { notified: false, failed: true, reason: 'error', error: extractErrorMessage(sendError) }
  } finally {
    await releaseInflightLock(dedupKey)
  }
}

const isCooldownActive = async (redisKey, localKey) => {
  if (isLocalMapActive(localCooldownMap, localKey)) {
    return true
  }
  const client = getRedisClient()
  if (!client || typeof client.get !== 'function') {
    return false
  }
  try {
    const value = await client.get(redisKey)
    return value !== null && value !== undefined
  } catch (error) {
    logger.warn(`Webhook 冷却标记读取 Redis 失败，降级本地冷却检查 (${localKey}):`, error)
    return false
  }
}

const acquireCooldownInflight = async (redisKey, localKey) => {
  if (isLocalMapActive(localInflightMap, localKey)) {
    return false
  }
  const client = getRedisClient()
  if (client && typeof client.set === 'function') {
    const inflightKey = buildInflightKey(redisKey)
    try {
      const acquired = await client.set(inflightKey, '1', 'EX', INFLIGHT_LOCK_TTL_SECONDS, 'NX')
      if (acquired !== 'OK') {
        return false
      }
    } catch (error) {
      logger.warn(`Webhook 冷却并发锁写入 Redis 失败，降级本地并发锁 (${localKey}):`, error)
    }
  }
  markLocalMap(localInflightMap, localKey, INFLIGHT_LOCK_TTL_SECONDS)
  return true
}

const releaseCooldownInflight = async (redisKey, localKey) => {
  localInflightMap.delete(localKey)
  const client = getRedisClient()
  if (!client || typeof client.del !== 'function') {
    return
  }
  const inflightKey = buildInflightKey(redisKey)
  try {
    await client.del(inflightKey)
  } catch (error) {
    logger.warn(`Webhook 冷却并发锁释放失败 (${inflightKey}):`, error)
  }
}

const markCooldownSent = async (redisKey, ttlSeconds, localKey) => {
  markLocalMap(localCooldownMap, localKey, ttlSeconds)
  const client = getRedisClient()
  if (!client || typeof client.set !== 'function') {
    return
  }
  try {
    await client.set(redisKey, '1', 'EX', ttlSeconds)
  } catch (error) {
    logger.warn(`Webhook 冷却标记写入 Redis 失败，已保留本地冷却 (${localKey}):`, error)
  }
}

const sendWithCooldown = async ({ redisKey, localKey, ttlSeconds, notificationType, payload }) => {
  if (await isCooldownActive(redisKey, localKey)) {
    return { notified: false, skipped: true, reason: 'cooldown' }
  }

  const lockAcquired = await acquireCooldownInflight(redisKey, localKey)
  if (!lockAcquired) {
    return { notified: false, skipped: true, reason: 'inflight' }
  }

  try {
    if (await isCooldownActive(redisKey, localKey)) {
      return { notified: false, skipped: true, reason: 'cooldown' }
    }

    const result = await webhookService.sendNotification(notificationType, payload)
    if (!isNotificationDelivered(result)) {
      logger.warn(`Webhook 告警未成功送达任何渠道 (${notificationType})，不进入冷却`)
      return { notified: false, failed: true, reason: 'delivery_failed', result }
    }

    await markCooldownSent(redisKey, ttlSeconds, localKey)
    return { notified: true }
  } catch (sendError) {
    logger.warn(`Webhook 告警发送失败 (${notificationType}):`, sendError)
    return { notified: false, failed: true, reason: 'error', error: extractErrorMessage(sendError) }
  } finally {
    await releaseCooldownInflight(redisKey, localKey)
  }
}

const checkAndNotifyCostThreshold = async ({
  keyId,
  keyName,
  cost,
  limit,
  thresholds,
  period,
  ttlSeconds,
  eventType,
  reasonBuilder,
}) => {
  if (!(limit > 0) || !Number.isFinite(cost) || cost <= 0 || thresholds.length === 0) {
    return { notified: false }
  }

  const pct = (cost / limit) * 100
  let highestThreshold = null
  for (let i = thresholds.length - 1; i >= 0; i -= 1) {
    if (pct >= thresholds[i]) {
      highestThreshold = thresholds[i]
      break
    }
  }
  if (highestThreshold === null) {
    return { notified: false }
  }

  const dedupKey = RedisKeys.webhook.quotaWarningSent(keyId, period, highestThreshold)
  // 仅在本次发送真正成功后同步给更低档位打标，避免发送失败时误压制低档告警
  const lowerDedupKeys = thresholds
    .filter((item) => item < highestThreshold)
    .map((lower) => RedisKeys.webhook.quotaWarningSent(keyId, period, lower))

  const pctRounded = Math.round(pct * 10) / 10
  const remaining = Math.max(0, limit - cost)
  return sendWithRedisDedupe({
    dedupKey,
    extraDedupKeys: lowerDedupKeys,
    ttlSeconds,
    notificationType: 'quotaWarning',
    payload: {
      eventType,
      keyId,
      keyName,
      status: 'warning',
      usage: pctRounded,
      threshold: highestThreshold,
      usageText: `$${formatMoney(cost)} / $${formatMoney(limit)} (${pctRounded}%)`,
      remainingText: `$${formatMoney(remaining)}`,
      reason: reasonBuilder(highestThreshold),
      timestamp: getISOStringWithTimezone(new Date()),
    },
  })
}

export const clearConfigCache = () => {
  cachedWebhookConfig = null
  cachedWebhookConfigExpiresAt = 0
  cachedWebhookConfigVersion = -1
  lastKnownWebhookConfig = null
}

export const clearAlertCooldownCache = () => {
  localCooldownMap.clear()
  localInflightMap.clear()
}

export const checkAndNotifyKeyQuota = async (keyId) => {
  try {
    if (!keyId || typeof keyId !== 'string') {
      return { notified: false, sent: 0 }
    }

    const webhookConfig = await getCachedWebhookConfig()
    if (!webhookConfig?.enabled || !webhookConfig.notificationTypes?.quotaWarning) {
      return { notified: false, sent: 0 }
    }

    if (!getRedisClient()) {
      return { notified: false, sent: 0 }
    }

    const keyData = await redis.getApiKey(keyId)
    if (!keyData || Object.keys(keyData).length === 0) {
      return { notified: false, sent: 0 }
    }
    if (isApiKeyDeleted(keyData) || !isApiKeyActiveFlag(keyData)) {
      return { notified: false, sent: 0 }
    }

    const keyName = keyData.name || keyId
    const billingMode = keyData.billingMode || 'postpaid'
    const { thresholds, prepaidLowBalance } = normalizeQuotaSettings(webhookConfig.quotaWarningSettings)
    let sent = 0

    if (billingMode === 'prepaid') {
      if (prepaidLowBalance > 0) {
        const ledger = await getBalanceLedger()
        const balance = await ledger.get(keyId)
        if (Number.isFinite(balance) && balance <= prepaidLowBalance) {
          const today = getDateString()
          const dedupKey = RedisKeys.webhook.quotaWarningSent(keyId, `daily:${today}`, `low_${prepaidLowBalance}`)
          const outcome = await sendWithRedisDedupe({
            dedupKey,
            ttlSeconds: TTL.webhookQuotaWarnDaily,
            notificationType: 'quotaWarning',
            payload: {
              eventType: 'prepaid_low_balance',
              keyId,
              keyName,
              status: 'warning',
              balance: Math.round(balance * 10_000) / 10_000,
              threshold: prepaidLowBalance,
              usageText: `当前余额 $${formatMoney(balance)}`,
              remainingText: `$${formatMoney(Math.max(0, balance))}`,
              reason: `预付费余额不足（当前 $${formatMoney(balance)}，预警线 $${formatMoney(prepaidLowBalance)}）`,
              timestamp: getISOStringWithTimezone(new Date()),
            },
          })
          if (outcome.notified) {
            return { notified: true, sent: 1 }
          }
          if (outcome.failed) {
            return { notified: false, sent: 0, failed: true, reason: outcome.reason }
          }
          if (outcome.skipped) {
            return { notified: false, sent: 0, skipped: true, reason: outcome.reason }
          }
        }
      }
      return { notified: false, sent: 0 }
    }

    const totalCostLimit = Number(keyData.totalCostLimit || 0)
    const dailyCostLimit = Number(keyData.dailyCostLimit || 0)
    if (thresholds.length === 0 || (totalCostLimit <= 0 && dailyCostLimit <= 0)) {
      return { notified: false, sent: 0 }
    }

    let skippedCount = 0
    let failedCount = 0
    let lastFailureReason = ''

    const collectOutcome = (outcome) => {
      if (outcome.notified) {
        sent += 1
      } else if (outcome.failed) {
        failedCount += 1
        lastFailureReason = outcome.reason || 'delivery_failed'
      } else if (outcome.skipped) {
        skippedCount += 1
      }
    }

    if (totalCostLimit > 0) {
      const costStats = await redis.getCostStats(keyId)
      const totalCost = Number(costStats?.total || 0)
      const totalOutcome = await checkAndNotifyCostThreshold({
        keyId,
        keyName,
        cost: totalCost,
        limit: totalCostLimit,
        thresholds,
        period: 'total',
        ttlSeconds: TTL.webhookQuotaWarnTotal,
        eventType: 'key_total_quota_warning',
        reasonBuilder: (threshold) => `API Key 总额度使用率已达到 ${threshold}% 预警阈值`,
      })
      collectOutcome(totalOutcome)
    }

    if (dailyCostLimit > 0) {
      const dailyCost = Number((await redis.getDailyCost(keyId)) || 0)
      const today = getDateString()
      const dailyOutcome = await checkAndNotifyCostThreshold({
        keyId,
        keyName,
        cost: dailyCost,
        limit: dailyCostLimit,
        thresholds,
        period: `daily:${today}`,
        ttlSeconds: TTL.webhookQuotaWarnDaily,
        eventType: 'key_daily_quota_warning',
        reasonBuilder: (threshold) => `API Key 当日额度使用率已达到 ${threshold}% 预警阈值（${today}）`,
      })
      collectOutcome(dailyOutcome)
    }

    if (sent > 0) {
      return failedCount > 0 ? { notified: true, sent, failed: failedCount } : { notified: true, sent }
    }
    if (failedCount > 0) {
      return { notified: false, sent: 0, failed: true, reason: lastFailureReason }
    }
    if (skippedCount > 0) {
      return { notified: false, sent: 0, skipped: true }
    }
    return { notified: false, sent: 0 }
  } catch (error) {
    logger.warn(`Webhook 配额告警检查失败 (${keyId}):`, error)
    return { notified: false, sent: 0, failed: true, reason: 'error' }
  }
}

export const scanExpiringApiKeys = async () => {
  try {
    const webhookConfig = await getCachedWebhookConfig()
    if (!webhookConfig?.enabled || !webhookConfig.notificationTypes?.quotaWarning) {
      return { scanned: 0, matched: 0, notified: 0 }
    }

    const { expiryDays } = normalizeQuotaSettings(webhookConfig.quotaWarningSettings)
    if (!(expiryDays > 0)) {
      return { scanned: 0, matched: 0, notified: 0 }
    }

    if (!getRedisClient()) {
      return { scanned: 0, matched: 0, notified: 0 }
    }

    const keyIds = await redis.scanApiKeyIds()
    if (!Array.isArray(keyIds) || keyIds.length === 0) {
      return { scanned: 0, matched: 0, notified: 0 }
    }

    const nowMs = Date.now()
    const windowMs = expiryDays * DAY_MS
    const expiringKeys = []

    for (let offset = 0; offset < keyIds.length; offset += EXPIRY_SCAN_BATCH_SIZE) {
      const batchIds = keyIds.slice(offset, offset + EXPIRY_SCAN_BATCH_SIZE)
      const batchKeys = await redis.batchGetApiKeys(batchIds)
      for (const apiKey of batchKeys || []) {
        if (!apiKey || !apiKey.id || isApiKeyDeleted(apiKey) || !isApiKeyActiveFlag(apiKey) || !apiKey.expiresAt) {
          continue
        }
        const expiresAtMs = Date.parse(apiKey.expiresAt)
        if (!Number.isFinite(expiresAtMs)) {
          continue
        }
        const remainingMs = expiresAtMs - nowMs
        if (remainingMs > 0 && remainingMs <= windowMs) {
          expiringKeys.push({
            id: apiKey.id,
            name: apiKey.name || apiKey.id,
            expiresAtMs,
            expireDateString: getDateString(new Date(expiresAtMs)),
            remainingMs,
          })
        }
      }
    }

    if (expiringKeys.length === 0) {
      return { scanned: keyIds.length, matched: 0, notified: 0 }
    }

    expiringKeys.sort((a, b) => a.remainingMs - b.remainingMs)

    const pendingKeys = []
    for (const item of expiringKeys) {
      const dedupKey = RedisKeys.webhook.expiryWarningSent(item.id, item.expireDateString)
      const alreadySent = await isRedisKeyPresent(dedupKey)
      if (!alreadySent) {
        pendingKeys.push({ ...item, dedupKey })
      }
    }

    if (pendingKeys.length === 0) {
      return { scanned: keyIds.length, matched: expiringKeys.length, notified: 0 }
    }

    let notified = 0
    const directBatch = pendingKeys.slice(0, MAX_EXPIRY_NOTIFICATIONS_PER_SCAN)
    for (const item of directBatch) {
      const expiresAtText = formatDateWithTimezone(item.expiresAtMs)
      const outcome = await sendWithRedisDedupe({
        dedupKey: item.dedupKey,
        ttlSeconds: TTL.webhookExpiryWarn,
        notificationType: 'quotaWarning',
        payload: {
          eventType: 'key_expiring_soon',
          keyId: item.id,
          keyName: item.name,
          status: 'warning',
          remainingText: formatRemainingDuration(item.remainingMs),
          expiresAt: expiresAtText,
          reason: `API Key 将于 ${expiresAtText} 到期（提前 ${expiryDays} 天预警）`,
          timestamp: getISOStringWithTimezone(new Date()),
        },
      })
      if (outcome.notified) {
        notified += 1
      }
    }

    if (pendingKeys.length > MAX_EXPIRY_NOTIFICATIONS_PER_SCAN) {
      const overflowKeys = pendingKeys.slice(MAX_EXPIRY_NOTIFICATIONS_PER_SCAN)
      const lockedOverflowKeys = []
      for (const item of overflowKeys) {
        const locked = await acquireInflightLock(item.dedupKey)
        if (locked) {
          lockedOverflowKeys.push(item)
        }
      }

      if (lockedOverflowKeys.length > 0) {
        try {
          const sampleNames = lockedOverflowKeys
            .slice(0, 5)
            .map((item) => item.name)
            .join('、')
          const suffix = lockedOverflowKeys.length > 5 ? ' 等' : ''
          const summaryReason = [
            `本次扫描共 ${directBatch.length + lockedOverflowKeys.length} 个 API Key 即将到期，`,
            `已推送前 ${MAX_EXPIRY_NOTIFICATIONS_PER_SCAN} 个，`,
            `其余 ${lockedOverflowKeys.length} 个汇总提醒`,
          ].join('')

          const result = await webhookService.sendNotification('quotaWarning', {
            eventType: 'key_expiring_summary',
            status: 'warning',
            remainingText: `另有 ${lockedOverflowKeys.length} 个 API Key 将在 ${expiryDays} 天内到期`,
            reason: summaryReason,
            message: `其余即将到期 Key：${sampleNames}${suffix}`,
            overflowCount: lockedOverflowKeys.length,
            totalCount: directBatch.length + lockedOverflowKeys.length,
            timestamp: getISOStringWithTimezone(new Date()),
          })
          if (isNotificationDelivered(result)) {
            notified += 1
            await Promise.allSettled(
              lockedOverflowKeys.map((item) => markRedisDedupeSent(item.dedupKey, TTL.webhookExpiryWarn)),
            )
          } else {
            logger.warn('发送 API Key 到期汇总预警未送达任何渠道，保留重试能力')
          }
        } catch (sendError) {
          logger.warn('发送 API Key 到期汇总预警失败:', sendError)
        } finally {
          await Promise.allSettled(lockedOverflowKeys.map((item) => releaseInflightLock(item.dedupKey)))
        }
      }
    }

    return { scanned: keyIds.length, matched: expiringKeys.length, notified }
  } catch (error) {
    logger.warn('Webhook 到期 API Key 扫描失败:', error)
    return { scanned: 0, matched: 0, notified: 0 }
  }
}

export const notifySecurityAlert = async (eventType, detail = {}) => {
  try {
    if (!eventType || typeof eventType !== 'string') {
      return { notified: false, reason: 'invalid_event' }
    }

    const webhookConfig = await getCachedWebhookConfig()
    if (!webhookConfig?.enabled || !webhookConfig.notificationTypes?.securityAlert) {
      return { notified: false, reason: 'disabled' }
    }

    const safeDetail = detail && typeof detail === 'object' ? detail : {}
    const { cooldownKey: customCooldownKey, ...restDetail } = safeDetail
    const cooldownKey = customCooldownKey || `${eventType}:${restDetail.ip || restDetail.actor || 'global'}`
    const localKey = `sec:${cooldownKey}`

    const defaultTitle = SECURITY_EVENT_TITLES[eventType] || `安全警报 (${eventType})`
    const payload = {
      ...restDetail,
      eventType,
      title: restDetail.title || defaultTitle,
      reason: restDetail.reason || defaultTitle,
      status: restDetail.status || 'warning',
      timestamp: restDetail.timestamp || getISOStringWithTimezone(new Date()),
    }
    if (restDetail.ip !== undefined) {
      payload.ip = restDetail.ip
    }
    if (restDetail.actor !== undefined) {
      payload.actor = restDetail.actor
    }

    return sendWithCooldown({
      redisKey: RedisKeys.webhook.alertCooldown(localKey),
      localKey,
      ttlSeconds: TTL.webhookCooldown,
      notificationType: 'securityAlert',
      payload,
    })
  } catch (error) {
    logger.warn(`Webhook 安全警报发送失败 (${eventType}):`, error)
    return { notified: false, failed: true, reason: 'error' }
  }
}

export const notifySystemError = async (component, error, context = {}) => {
  try {
    const safeComponent = typeof component === 'string' && component.trim() ? component.trim() : 'system'

    const webhookConfig = await getCachedWebhookConfig()
    if (!webhookConfig?.enabled || !webhookConfig.notificationTypes?.systemError) {
      return { notified: false, reason: 'disabled' }
    }

    const localKey = `sys:${safeComponent}`
    const safeContext = context && typeof context === 'object' ? context : {}
    const errorMessage = extractErrorMessage(error)
    const payload = {
      ...safeContext,
      component: safeComponent,
      errorMessage,
      reason: safeContext.reason || `组件 ${safeComponent} 发生运行错误`,
      status: safeContext.status || 'error',
      timestamp: safeContext.timestamp || getISOStringWithTimezone(new Date()),
    }

    return sendWithCooldown({
      redisKey: RedisKeys.webhook.alertCooldown(localKey),
      localKey,
      ttlSeconds: TTL.webhookCooldown,
      notificationType: 'systemError',
      payload,
    })
  } catch (sendError) {
    logger.warn(`Webhook 系统错误告警发送失败 (${component}):`, sendError)
    return { notified: false, failed: true, reason: 'error' }
  }
}

export const webhookAlertService = {
  checkAndNotifyKeyQuota,
  scanExpiringApiKeys,
  notifySecurityAlert,
  notifySystemError,
  clearConfigCache,
  clearAlertCooldownCache,
}
