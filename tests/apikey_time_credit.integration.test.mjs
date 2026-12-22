import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import Redis from 'ioredis'
import { before, after, describe, test } from 'node:test'
import { env } from '../config/env.js'
import { RedisKeys } from '../src/infra/redis_key.js'

const importedIntervals = []
const originalSetInterval = globalThis.setInterval
globalThis.setInterval = (...args) => {
  const timer = originalSetInterval(...args)
  timer.unref?.()
  importedIntervals.push(timer)
  return timer
}
let redis, apiKeyService, apiKeyIndexService, quotaCardService, config, logger, apiKeyRouter
try {
  ;({ redis } = await import('../src/infra/redis.js'))
  ;({ apiKeyService } = await import('../src/modules/apikey/apikey_service.js'))
  ;({ apiKeyIndexService } = await import('../src/modules/apikey/apikey_index_service.js'))
  ;({ quotaCardService } = await import('../src/modules/payment/payment_quota_card_service.js'))
  ;({ config } = await import('../config/config.js'))
  ;({ logger } = await import('../src/common/logger.js'))
  ;({ router: apiKeyRouter } = await import('../src/modules/apikey/apikey_routes.js'))
} finally {
  globalThis.setInterval = originalSetInterval
}
const { DAY_MS, HOUR_MS, getActivationDurationMs } = await import('../src/modules/apikey/apikey_expiry.js')
const port = Number(env.CRS_TIME_CREDIT_TEST_REDIS_PORT)

describe('时间卡累计、首次激活与撤销：隔离 Redis 事务', { skip: !port }, () => {
  let client, originalClient, originalConnected, originalIndexReady, originalSilent
  before(async () => {
    assert.ok(port > 1024 && port <= 65535)
    client = new Redis({
      host: '127.0.0.1', port, keyPrefix: `crs:test:time-credit:${crypto.randomUUID()}:`,
      lazyConnect: true, retryStrategy: null, connectTimeout: 3000, commandTimeout: 3000,
    })
    await client.connect()
    originalClient = redis.client
    originalConnected = redis.isConnected
    originalIndexReady = apiKeyIndexService.isIndexReady
    originalSilent = logger.silent
    redis.client = client
    redis.isConnected = true
    logger.silent = true
    apiKeyIndexService.init(redis)
    apiKeyIndexService.isIndexReady = async () => false
    await quotaCardService.saveLimitsConfig({ enabled: true, maxExpiryDays: 90, maxTotalCostLimit: 1000 })
  })
  after(async () => {
    if (originalIndexReady) apiKeyIndexService.isIndexReady = originalIndexReady
    if (originalClient !== undefined) redis.client = originalClient
    if (originalConnected !== undefined) redis.isConnected = originalConnected
    if (originalSilent !== undefined) logger.silent = originalSilent
    if (client) client.disconnect()
  })

  const seedKey = async (fields = {}) => {
    const id = crypto.randomUUID()
    const secret = config.security.apiKeyPrefix + crypto.randomBytes(32).toString('hex')
    const hash = crypto.createHash('sha256').update(secret + config.security.encryptionKey).digest('hex')
    await client.hset(RedisKeys.apiKey.byId(id), {
      id, name: 'time-credit-test', apiKey: hash, isActive: 'true', isDeleted: 'false',
      expirationMode: 'activation', isActivated: 'false', activationDays: '30', activationUnit: 'days',
      expiresAt: '', activatedAt: '', tags: '[]', totalCostLimit: '100', createdAt: new Date().toISOString(),
      ...fields,
    })
    await client.hset(RedisKeys.apiKey.hashMap, hash, id)
    return { id, secret }
  }
  const seedCard = async (fields = {}) => {
    const id = crypto.randomUUID(), code = `TEST_${crypto.randomBytes(8).toString('hex')}`
    await client.hset(RedisKeys.quotaCard.byId(id), {
      id, code, type: 'time', timeAmount: '7', timeUnit: 'days', quotaAmount: '0', status: 'unused', expiresAt: '', ...fields,
    })
    await client.set(RedisKeys.quotaCard.byCode(code), id)
    await client.sadd(RedisKeys.quotaCard.status('unused'), id)
    return { id, code }
  }
  const redeem = (card, key) => quotaCardService.redeemCard(card.code, key.id, null, 'fixture')

  test('过期 Key 并发自助续期只生效一次，额度卡核销、撤销和回收站恢复不截短长期有效期', async () => {
    const { selfRenewApiKey } = await import('../src/modules/apikey/apikey_self_renewal_service.js')
    const { apiKeySelfRenewalSettingsService: settings } =
      await import('../src/modules/apikey/apikey_self_renewal_settings_service.js')
    const key = await seedKey({
      expirationMode: 'fixed', isActivated: 'true', expiresAt: new Date(Date.now() - DAY_MS).toISOString(),
    })
    const renew = () => selfRenewApiKey({ apiKey: key.secret, actor: { kind: 'key', ip: '127.0.0.1' } })
    await assert.rejects(renew(), { statusCode: 403 })
    const policy = { enabled: true, renewalDays: 400, cooldownDays: 7, maxExpiryDays: 1000 }
    await settings.saveSettings(policy, 'fixture')
    const attempts = await Promise.allSettled(Array.from({ length: 6 }, renew))
    const wins = attempts.filter((item) => item.status === 'fulfilled')
    assert.equal(wins.length, 1)
    assert.equal(attempts.filter((item) => item.reason?.statusCode === 429).length, 5)
    const { expireAfter, lastSelfRenewalAt } = wins[0].value
    assert.equal(Date.parse(expireAfter) - Date.parse(lastSelfRenewalAt), 400 * DAY_MS)
    const checkExpiry = async () => {
      assert.equal((await redis.getApiKey(key.id)).expiresAt, expireAfter)
      const ttl = await client.ttl(RedisKeys.apiKey.byId(key.id))
      assert.ok(Math.abs(ttl - 430 * 86400) < 10, 'expected a 30-day retention period after expiry')
    }
    await checkExpiry()
    const card = await seedCard({ type: 'quota', quotaAmount: '10', timeAmount: '0' })
    const redemption = await redeem(card, key)
    await checkExpiry()
    await quotaCardService.revokeRedemption(redemption.redemptionId, 'admin')
    await checkExpiry()
    await apiKeyService.deleteApiKey(key.id)
    await apiKeyService.restoreApiKey(key.id)
    await checkExpiry()
    assert.equal((await apiKeyService.validateApiKey(key.secret)).valid, true)
    await assert.rejects(renew(), { statusCode: 429 })
    await settings.saveSettings({ ...policy, cooldownDays: 0, maxExpiryDays: 450 }, 'fixture')
    const second = await renew()
    assert.equal(second.truncated, true)
    assert.equal(Date.parse(second.expireAfter) - Date.parse(second.lastSelfRenewalAt), 450 * DAY_MS)
    assert.equal(await client.exists(RedisKeys.apiKey.selfRenewalCooldown(key.id)), 0)
  })

  test('30 天未激活 Key 加 7 天得到 37 天；撤销和重复撤销不损失原时长', async () => {
    const key = await seedKey(), card = await seedCard()
    const result = await redeem(card, key)
    let data = await redis.getApiKey(key.id)
    assert.equal(data.isActivated, 'false')
    assert.equal(data.expiresAt, '')
    assert.equal(getActivationDurationMs(data), 37 * DAY_MS)
    assert.equal(result.deferredActivation, true)
    assert.equal(result.timeAdded, 7)
    assert.equal(result.afterExpiry, '')
    const revoke = await quotaCardService.revokeRedemption(result.redemptionId, 'admin')
    assert.equal(revoke.actualTimeDeductedMs, 7 * DAY_MS)
    await quotaCardService.revokeRedemption(result.redemptionId, 'admin')
    data = await redis.getApiKey(key.id)
    assert.equal(getActivationDurationMs(data), 30 * DAY_MS)
    assert.equal(data.isActivated, 'false')
  })

  test('先激活再撤销会扣回完整时长，且保留手动禁用', async () => {
    const key = await seedKey(), card = await seedCard()
    const result = await redeem(card, key)
    assert.equal((await apiKeyService.validateApiKey(key.secret)).valid, true)
    const active = await redis.getApiKey(key.id)
    assert.equal(Date.parse(active.expiresAt) - Date.parse(active.activatedAt), 37 * DAY_MS)
    await client.hset(RedisKeys.apiKey.byId(key.id), 'isActive', 'false')
    await Promise.all([
      quotaCardService.revokeRedemption(result.redemptionId, 'admin'),
      quotaCardService.revokeRedemption(result.redemptionId, 'admin'),
    ])
    const revoked = await redis.getApiKey(key.id)
    assert.equal(Date.parse(active.expiresAt) - Date.parse(revoked.expiresAt), 7 * DAY_MS)
    assert.equal(revoked.isActive, 'false')
  })

  test('撤销可以使已激活 Key 立即过期，不将其改成手动禁用', async () => {
    const key = await seedKey(), card = await seedCard()
    const result = await redeem(card, key)
    await apiKeyService.validateApiKey(key.secret)
    await client.hset(RedisKeys.apiKey.byId(key.id), 'expiresAt', new Date(Date.now() + DAY_MS).toISOString())
    await quotaCardService.revokeRedemption(result.redemptionId, 'admin')
    const data = await redis.getApiKey(key.id)
    assert.ok(Date.parse(data.expiresAt) < Date.now())
    assert.equal(data.isActive, 'true')
    assert.equal((await apiKeyService.validateApiKey(key.secret)).error, 'API key has expired')
  })

  test('不同卡并发累计，以及同一卡并发重试均只入账一次', async () => {
    const key = await seedKey(), a = await seedCard(), b = await seedCard({ timeAmount: '3' })
    const results = await Promise.all([redeem(a, key), redeem(a, key), redeem(b, key)])
    assert.equal(results[0].redemptionId, results[1].redemptionId)
    assert.equal(getActivationDurationMs(await redis.getApiKey(key.id)), 40 * DAY_MS)
    assert.equal(await client.scard(RedisKeys.redemption.byApikey(key.id)), 2)
  })

  test('同一卡不能并发兑换到两个 Key', async () => {
    const a = await seedKey(), b = await seedKey(), card = await seedCard()
    const results = await Promise.allSettled([redeem(card, a), redeem(card, b)])
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
    const durations = await Promise.all([a, b].map(async (key) => getActivationDurationMs(await redis.getApiKey(key.id))))
    assert.deepEqual(durations.sort((x, y) => x - y), [30 * DAY_MS, 37 * DAY_MS])
  })

  test('首次认证与兑换并发时不丢失新增 7 天', async () => {
    const key = await seedKey(), card = await seedCard()
    const [validation] = await Promise.all([apiKeyService.validateApiKey(key.secret), redeem(card, key)])
    assert.equal(validation.valid, true)
    const data = await redis.getApiKey(key.id)
    assert.equal(data.isActivated, 'true')
    assert.equal(Date.parse(data.expiresAt) - Date.parse(data.activatedAt), 37 * DAY_MS)
  })

  test('管理员立即激活也使用累计后的时长', async () => {
    const key = await seedKey(), card = await seedCard()
    await redeem(card, key)
    await client.hset(RedisKeys.apiKey.byId(key.id), 'isActive', 'false')
    const result = await apiKeyService.activatePendingApiKey(key.id, { admin: true, operator: 'admin' })
    assert.equal(Date.parse(result.keyData.expiresAt) - Date.parse(result.keyData.activatedAt), 37 * DAY_MS)
    assert.equal(result.keyData.isActive, 'false')
  })

  test('88 天加 7 天按 90 天上限截断，撤销仅扣回实际到账 2 天', async () => {
    const key = await seedKey({ activationDays: '88' }), card = await seedCard()
    const result = await redeem(card, key)
    assert.equal(result.timeAdded, 2)
    assert.equal(result.timeUnit, 'days')
    assert.equal(result.warnings.length, 1)
    assert.equal(getActivationDurationMs(await redis.getApiKey(key.id)), 90 * DAY_MS)
    await quotaCardService.revokeRedemption(result.redemptionId, 'admin')
    assert.equal(getActivationDurationMs(await redis.getApiKey(key.id)), 88 * DAY_MS)
  })

  test('超过上限的原时长不被削减，纯时间卡零到账时保持未使用', async () => {
    const key = await seedKey({ activationDays: '365' }), card = await seedCard()
    await assert.rejects(redeem(card, key), /已达上限/)
    assert.equal(getActivationDurationMs(await redis.getApiKey(key.id)), 365 * DAY_MS)
    assert.equal((await client.hgetall(RedisKeys.quotaCard.byId(card.id))).status, 'unused')
  })

  test('小时与天混合累计不会被 parseInt 截断', async () => {
    const key = await seedKey(), card = await seedCard({ timeAmount: '0.5', timeUnit: 'hours' })
    const result = await redeem(card, key)
    const pending = await redis.getApiKey(key.id)
    assert.equal(getActivationDurationMs(pending), 30 * DAY_MS + HOUR_MS / 2)
    await apiKeyService.validateApiKey(key.secret)
    const active = await redis.getApiKey(key.id)
    assert.equal(Date.parse(active.expiresAt) - Date.parse(active.activatedAt), 30 * DAY_MS + HOUR_MS / 2)
    await quotaCardService.revokeRedemption(result.redemptionId, 'admin')
    assert.equal(Date.parse((await redis.getApiKey(key.id)).expiresAt) - Date.parse(active.activatedAt), 30 * DAY_MS)
  })

  test('禁用与删除的 Key 不能核销，组合卡不发生部分入账', async () => {
    for (const fields of [{ isActive: 'false' }, { isDeleted: 'true' }]) {
      const key = await seedKey(fields), card = await seedCard({ type: 'combo', quotaAmount: '10' })
      await assert.rejects(redeem(card, key))
      const data = await redis.getApiKey(key.id)
      assert.equal(data.totalCostLimit, '100')
      assert.equal(getActivationDurationMs(data), 30 * DAY_MS)
      assert.equal((await client.hgetall(RedisKeys.quotaCard.byId(card.id))).status, 'unused')
    }
  })

  test('旧核销记录不套用新增的时间扣回规则', async () => {
    const expiry = new Date(Date.now() + 20 * DAY_MS).toISOString()
    const key = await seedKey({ isActivated: 'true', expiresAt: expiry }), card = await seedCard()
    const id = crypto.randomUUID()
    await client.hset(RedisKeys.redemption.byId(id), {
      id, cardId: card.id, cardCode: card.code, apiKeyId: key.id, status: 'active', quotaAdded: '0', timeAdded: '7', timeUnit: 'days',
    })
    await quotaCardService.revokeRedemption(id, 'admin')
    assert.equal((await redis.getApiKey(key.id)).expiresAt, expiry)
  })

  test('组合卡截断时间后仍正确增加额度，撤销同时扣回两部分实际到账', async () => {
    const key = await seedKey({ activationDays: '88' })
    const card = await seedCard({ type: 'combo', quotaAmount: '10' })
    const result = await redeem(card, key)
    assert.equal(result.quotaAdded, 10)
    assert.equal(result.timeAdded, 2)
    assert.equal((await redis.getApiKey(key.id)).totalCostLimit, '110')
    const revoked = await quotaCardService.revokeRedemption(result.redemptionId, 'admin')
    assert.equal(revoked.actualDeducted, 10)
    assert.equal(revoked.actualTimeDeductedMs, 2 * DAY_MS)
    const restored = await redis.getApiKey(key.id)
    assert.equal(restored.totalCostLimit, '100')
    assert.equal(getActivationDurationMs(restored), 88 * DAY_MS)
  })

  test('组合卡时间校验失败时额度也不入账，纯额度卡不触发首次激活', async () => {
    const key = await seedKey()
    const invalid = await seedCard({ type: 'combo', quotaAmount: '10', timeUnit: 'invalid' })
    await assert.rejects(redeem(invalid, key), /单位无效/)
    assert.equal((await redis.getApiKey(key.id)).totalCostLimit, '100')
    assert.equal((await client.hgetall(RedisKeys.quotaCard.byId(invalid.id))).status, 'unused')
    const quota = await seedCard({ type: 'quota', quotaAmount: '10', timeAmount: '0' })
    await redeem(quota, key)
    const data = await redis.getApiKey(key.id)
    assert.equal(data.totalCostLimit, '110')
    assert.equal(data.isActivated, 'false')
    assert.equal(getActivationDurationMs(data), 30 * DAY_MS)
  })

  test('管理员明确勾选恢复启用时才可在首次激活中解除禁用', async () => {
    const key = await seedKey({ isActive: 'false' })
    const result = await apiKeyService.activatePendingApiKey(key.id, {
      admin: true, enableKey: true, operator: 'admin',
    })
    assert.equal(result.keyData.isActive, 'true')
    assert.equal((await apiKeyService.validateApiKey(key.secret)).valid, true)
  })

  test('已删除 Key 的手动激活保持业务冲突响应，不能复活', async () => {
    const key = await seedKey({ isActive: 'false', isDeleted: 'true' })
    const route = apiKeyRouter.stack.find(entry => entry.route?.path === '/api-keys/:keyId/expiration' && entry.route.methods.patch)
    const res = {
      status(code) { this.statusCode = code; return this },
      json(body) { this.body = body; return this },
    }
    await route.route.stack.at(-1).handle({
      params: { keyId: key.id }, body: { activateNow: true, enableKey: true }, admin: { username: 'admin' },
    }, res, error => { throw error })
    assert.equal(res.body.code, 409)
    const data = await redis.getApiKey(key.id)
    assert.equal(data.isDeleted, 'true')
    assert.equal(data.isActive, 'false')
    assert.equal(data.expiresAt, '')
  })
})

after(() => {
  for (const timer of importedIntervals) clearInterval(timer)
})
