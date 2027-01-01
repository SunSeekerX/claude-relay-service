import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'

// 1) 内存 Redis（支持 SET NX EX + Owner-CAS compareAndDel + 幂等 incrementDailyCost）
const locks = new Map()
const claudeAccounts = new Map()
const billedDedupSet = new Set()
let totalBilledRated = 0
let totalBilledReal = 0

const mockRedisClient = {
  set: jest.fn(async (key, value, ...args) => {
    if (args.includes('NX') && locks.has(key)) {
      return null
    }
    locks.set(key, value)
    return 'OK'
  }),
  eval: jest.fn(async (_script, _numKeys, key, expectedValue) => {
    if (locks.get(key) === expectedValue) {
      locks.delete(key)
      return 1
    }
    return 0
  }),
  exists: jest.fn(async (key) => (locks.has(key) ? 1 : 0)),
  ttl: jest.fn(async (key) => (locks.has(key) ? 60 : -2)),
  hdel: jest.fn(async () => 1),
}

const axiosPost = jest.fn()

await jest.unstable_mockModule('../src/infra/redis.js', () => ({
  redis: {
    getClientSafe: () => mockRedisClient,
    getClient: () => mockRedisClient,
    getClaudeAccount: jest.fn(async (id) => (claudeAccounts.has(id) ? { ...claudeAccounts.get(id) } : {})),
    setClaudeAccount: jest.fn(async (id, data) => {
      claudeAccounts.set(id, { ...data })
    }),
    incrementDailyCost: jest.fn(async (_keyId, rated, real, opts = {}) => {
      if (opts?.dedupId) {
        if (billedDedupSet.has(opts.dedupId)) {
          return false
        }
        billedDedupSet.add(opts.dedupId)
      }
      totalBilledRated += Number(rated) || 0
      totalBilledReal += Number(real) || 0
      return true
    }),
    incrementTokenUsage: jest.fn(async () => {}),
    getApiKey: jest.fn(async (id) => ({ id, name: 'TestKey', weeklyResetDay: '1', weeklyResetHour: '0' })),
    incrementWeeklyOpusCost: jest.fn(async () => {}),
    touchApiKeyLastUsed: jest.fn(async () => {}),
    incrementAccountUsage: jest.fn(async () => {}),
    addUsageRecord: jest.fn(async () => {}),
  },
}))

await jest.unstable_mockModule('../src/common/logger.js', () => ({
  logger: Object.fromEntries(
    ['debug', 'info', 'warn', 'error', 'success', 'database', 'authDetail'].map((m) => [m, jest.fn()]),
  ),
}))

await jest.unstable_mockModule('../src/common/token_refresh_logger.js', () => ({
  logRefreshSkipped: jest.fn(),
  logRefreshStart: jest.fn(),
  logRefreshSuccess: jest.fn(),
  logRefreshError: jest.fn(),
  logTokenUsage: jest.fn(),
}))

await jest.unstable_mockModule('../src/modules/webhook/webhook_notifier.js', () => ({
  webhookNotifier: { sendAccountAnomalyNotification: jest.fn(async () => {}) },
}))

await jest.unstable_mockModule('../src/modules/relay/relay_upstream_error_helper.js', () => ({
  recordErrorHistory: jest.fn(() => ({ catch: jest.fn() })),
  markTempUnavailable: jest.fn(() => ({ catch: jest.fn() })),
  buildErrorContext: jest.fn((x) => x),
  parseRetryAfter: jest.fn(() => null),
}))

await jest.unstable_mockModule('../src/modules/proxy/proxy_helper.js', () => ({
  ProxyHelper: class ProxyHelper {
    static createProxyAgent() {
      return null
    }
  },
}))

await jest.unstable_mockModule('../src/modules/account/account_group_service.js', () => ({
  accountGroupService: { getAccountGroup: jest.fn(), getGroupMembers: jest.fn(async () => []) },
}))

await jest.unstable_mockModule('axios', () => ({ default: { post: axiosPost } }))

const { config } = await import('../config/config.js')
const { tokenRefreshService } = await import('../src/modules/account/account_token_refresh_service.js')
const { claudeAccountService } = await import('../src/modules/account/account_claude_service.js')
const { apiKeyService } = await import('../src/modules/apikey/apikey_service.js')
const {
  createEncryptor,
  createJsonCredentialVault,
  getVaultMetrics,
} = await import('../src/common/account_crypto_vault.js')
const { preBodyRelayAuthGuard, PRE_BODY_AUTH_REDIS_THRESHOLD_BYTES } = await import('../src/infra/middleware_auth.js')
const { balanceLedger } = await import('../src/modules/payment/payment_balance_ledger.js')

const mulberry32 = (seed) => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

beforeEach(() => {
  locks.clear()
  claudeAccounts.clear()
  billedDedupSet.clear()
  totalBilledRated = 0
  totalBilledReal = 0
  axiosPost.mockReset()
  jest.clearAllMocks()
})

afterEach(() => {
  jest.restoreAllMocks()
})

describe('OAuth TokenRefreshService Owner-CAS lock & double-check invariants', () => {
  test('property: expired coroutine C1 releasing lock NEVER deletes coroutine C2 live lock across 150 trials', async () => {
    const rand = mulberry32(990011)
    for (let i = 0; i < 150; i++) {
      const accountId = `acc_${Math.floor(rand() * 10000)}`
      const lockKey = `token_refresh_lock:claude:${accountId}`

      // C1 acquires lock
      const c1LockId = await tokenRefreshService.acquireRefreshLock(accountId, 'claude')
      expect(typeof c1LockId).toBe('string')
      expect(c1LockId.length).toBeGreaterThan(10)

      // Concurrent C2 fails while C1 holds lock
      const blocked = await tokenRefreshService.acquireRefreshLock(accountId, 'claude')
      expect(blocked).toBeNull()

      // Simulate Redis TTL expiry while C1 is still slow
      locks.delete(lockKey)

      // C2 acquires a new lock with distinct ID
      const c2LockId = await tokenRefreshService.acquireRefreshLock(accountId, 'claude')
      expect(typeof c2LockId).toBe('string')
      expect(c2LockId).not.toBe(c1LockId)

      // C1 finishes and tries to release with its own c1LockId -> MUST NOT delete C2's live lock!
      const c1Released = await tokenRefreshService.releaseRefreshLock(accountId, 'claude', c1LockId)
      expect(c1Released).toBe(false)
      expect(locks.get(lockKey)).toBe(c2LockId)

      // Calling release without lockId also MUST NOT delete C2's live lock!
      const noIdReleased = await tokenRefreshService.releaseRefreshLock(accountId, 'claude')
      expect(noIdReleased).toBe(false)
      expect(locks.get(lockKey)).toBe(c2LockId)

      // C2 releases with its own c2LockId -> succeeds cleanly
      const c2Released = await tokenRefreshService.releaseRefreshLock(accountId, 'claude', c2LockId)
      expect(c2Released).toBe(true)
      expect(locks.has(lockKey)).toBe(false)
    }
  })

  test('Claude refreshAccountToken double-checks fresh token inside lock and never double-spends rotated refresh_token', async () => {
    const expiredAt = String(Date.now() - 5000)
    const freshAt = String(Date.now() + 3600 * 1000)
    const oldRtEnc = claudeAccountService._encryptSensitiveData('RT_old_single_use')
    const newRtEnc = claudeAccountService._encryptSensitiveData('RT_new_rotated')
    const newAtEnc = claudeAccountService._encryptSensitiveData('AT_fresh_from_c1')

    claudeAccounts.set('acc_race', {
      id: 'acc_race',
      name: 'Race Account',
      accessToken: claudeAccountService._encryptSensitiveData('AT_old'),
      refreshToken: oldRtEnc,
      expiresAt: expiredAt,
      status: 'active',
    })

    // Simulate C1 completing its refresh right between C2's pre-lock read and C2 acquiring the lock
    const origAcquire = tokenRefreshService.acquireRefreshLock.bind(tokenRefreshService)
    jest.spyOn(tokenRefreshService, 'acquireRefreshLock').mockImplementation(async (id, platform) => {
      const token = await origAcquire(id, platform)
      claudeAccounts.set('acc_race', {
        ...claudeAccounts.get('acc_race'),
        accessToken: newAtEnc,
        refreshToken: newRtEnc,
        expiresAt: freshAt,
        status: 'active',
      })
      return token
    })

    const result = await claudeAccountService.refreshAccountToken('acc_race')
    expect(result).toMatchObject({
      success: true,
      skipped: true,
      reason: 'already_refreshed',
      accessToken: 'AT_fresh_from_c1',
      expiresAt: freshAt,
    })
    // Upstream OAuth endpoint MUST NOT be called with stale RT_old_single_use!
    expect(axiosPost).not.toHaveBeenCalled()
    expect(claudeAccounts.get('acc_race').status).toBe('active')
  })
})

describe('recordUsageWithDetails billingDedupId idempotency', () => {
  test('property: replaying recordUsageWithDetails k times with identical billingDedupId bills strictly once', async () => {
    const rand = mulberry32(778899)
    let expectedCumulative = 0

    for (let trial = 0; trial < 20; trial++) {
      const dedupId = `dedup_${trial}_${Math.floor(rand() * 1e6)}`
      const usage = {
        input_tokens: 1000 + Math.floor(rand() * 5000),
        output_tokens: 200 + Math.floor(rand() * 1000),
        cache_creation_input_tokens: 100,
        cache_read_input_tokens: 500,
      }

      const first = await apiKeyService.recordUsageWithDetails(
        'key_dedup',
        usage,
        'claude-sonnet-4-5',
        'acc_1',
        'claude-official',
        { billingDedupId: dedupId, billingDedupTtl: 3600 },
      )
      expect(first.duplicate).not.toBe(true)
      expect(first.realCost).toBeGreaterThan(0)
      expectedCumulative += first.realCost

      const replays = 2 + Math.floor(rand() * 3)
      for (let r = 0; r < replays; r++) {
        const dup = await apiKeyService.recordUsageWithDetails(
          'key_dedup',
          usage,
          'claude-sonnet-4-5',
          'acc_1',
          'claude-official',
          { billingDedupId: dedupId, billingDedupTtl: 3600 },
        )
        expect(dup.duplicate).toBe(true)
      }
    }

    expect(Math.abs(totalBilledReal - expectedCumulative)).toBeLessThan(1e-9)
    expect(Math.abs(totalBilledRated - expectedCumulative)).toBeLessThan(1e-9)
  })
})

describe('Shared account_crypto_vault byte-level compatibility & single timer', () => {
  test('property: 100 random secrets across platform salts are 100% compatible with legacy scryptSync/sha256 AES-256-CBC', () => {
    const salts = ['salt', 'claude-console-salt', 'openai-account-salt', 'gemini-account-salt', 'grok-account-salt']
    const rand = mulberry32(13579)

    for (let i = 0; i < 100; i++) {
      const salt = salts[i % salts.length]
      const enc = createEncryptor(salt)
      const secret = `sk-ant-${i}-${Math.floor(rand() * 1e9)}-中文密钥🔐`

      // Encrypt via vault -> decrypt via raw legacy scryptSync + aes-256-cbc
      const cipherText = enc.encrypt(secret)
      const [ivHex, hexBody] = cipherText.split(':')
      const rawKey = crypto.scryptSync(config.security.encryptionKey, salt, 32)
      const decipher = crypto.createDecipheriv('aes-256-cbc', rawKey, Buffer.from(ivHex, 'hex'))
      const rawPlain = decipher.update(hexBody, 'hex', 'utf8') + decipher.final('utf8')
      expect(rawPlain).toBe(secret)

      // Encrypt via raw legacy -> decrypt via vault
      const legacyIv = crypto.randomBytes(16)
      const legacyCipher = crypto.createCipheriv('aes-256-cbc', rawKey, legacyIv)
      const legacyEnc = `${legacyIv.toString('hex')}:${legacyCipher.update(secret, 'utf8', 'hex') + legacyCipher.final('hex')}`
      expect(enc.decrypt(legacyEnc, false)).toBe(secret)
    }

    // Bedrock JSON credential vault compatibility with sha256(encryptionKey)
    const jsonVault = createJsonCredentialVault()
    const creds = { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'secret/value+123' }
    const encryptedObj = jsonVault.encryptObject(creds)
    const rawShaKey = crypto.createHash('sha256').update(config.security.encryptionKey).digest()
    const rawDec = crypto.createDecipheriv('aes-256-cbc', rawShaKey, Buffer.from(encryptedObj.iv, 'hex'))
    expect(JSON.parse(rawDec.update(encryptedObj.encrypted, 'hex', 'utf8') + rawDec.final('utf8'))).toEqual(creds)
    expect(jsonVault.decryptObject(encryptedObj)).toEqual(creds)

    // Strictly ONE shared cleanup timer across all vaults
    expect(getVaultMetrics().activeTimers).toBe(1)
  })
})

describe('preBodyRelayAuthGuard hot-path threshold optimization', () => {
  const makeReqRes = ({ method = 'POST', url = '/api/v1/messages', headers = {} } = {}) => {
    const req = new EventEmitter()
    req.method = method
    req.originalUrl = url
    req.url = url
    req.headers = headers
    req.query = {}
    req.aborted = false
    req.destroyed = false

    const res = new EventEmitter()
    res.destroyed = false
    res.writableEnded = false
    res.closed = false
    res.statusCode = 200
    res.headers = {}
    res.setHeader = jest.fn((k, v) => {
      res.headers[k] = v
    })
    res.status = jest.fn((code) => {
      res.statusCode = code
      return res
    })
    res.json = jest.fn((body) => {
      res.body = body
      return res
    })
    return { req, res }
  }

  test('small POST request skips redundant pre-body Redis validation while still rejecting malformed keys', async () => {
    const validateSpy = jest.spyOn(apiKeyService, 'validateApiKey').mockResolvedValue({
      valid: true,
      keyData: { id: 'k1', billingMode: 'postpaid', dailyCostLimit: 0, totalCostLimit: 0 },
    })
    const ledgerSpy = jest.spyOn(balanceLedger, 'get').mockResolvedValue(10)

    // 1. Small body with valid key format -> 0 Redis calls pre-body!
    const { req: smallReq, res: smallRes } = makeReqRes({
      headers: { 'content-length': '4096', 'x-api-key': 'cr_valid_format_key_123456' },
    })
    const next1 = jest.fn()
    await preBodyRelayAuthGuard(smallReq, smallRes, next1)
    expect(next1).toHaveBeenCalledTimes(1)
    expect(validateSpy).not.toHaveBeenCalled()
    expect(ledgerSpy).not.toHaveBeenCalled()

    // 2. Small body with missing key -> fast 401 with 0 Redis calls
    const { req: noKeyReq, res: noKeyRes } = makeReqRes({
      headers: { 'content-length': '4096' },
    })
    const next2 = jest.fn()
    await preBodyRelayAuthGuard(noKeyReq, noKeyRes, next2)
    expect(next2).not.toHaveBeenCalled()
    expect(noKeyRes.statusCode).toBe(401)
    expect(validateSpy).not.toHaveBeenCalled()

    // 3. Large body (> 256KB) -> runs pre-body Redis validation to protect V8 heap
    validateSpy.mockResolvedValueOnce({ valid: false, error: 'Invalid API key' })
    const { req: bigReq, res: bigRes } = makeReqRes({
      headers: {
        'content-length': String(PRE_BODY_AUTH_REDIS_THRESHOLD_BYTES + 1024),
        'x-api-key': 'cr_invalid_large_key_123456',
      },
    })
    const next3 = jest.fn()
    await preBodyRelayAuthGuard(bigReq, bigRes, next3)
    expect(next3).not.toHaveBeenCalled()
    expect(validateSpy).toHaveBeenCalledTimes(1)
    expect(bigRes.statusCode).toBe(401)

    // 4. Chunked transfer-encoding -> runs pre-body Redis validation
    validateSpy.mockResolvedValueOnce({ valid: true, keyData: { id: 'k_prepaid', billingMode: 'prepaid' } })
    ledgerSpy.mockResolvedValueOnce(0)
    const { req: chunkReq, res: chunkRes } = makeReqRes({
      headers: {
        'transfer-encoding': 'chunked',
        'x-api-key': 'cr_exhausted_prepaid_123456',
      },
    })
    const next4 = jest.fn()
    await preBodyRelayAuthGuard(chunkReq, chunkRes, next4)
    expect(next4).not.toHaveBeenCalled()
    expect(validateSpy).toHaveBeenCalledTimes(2)
    expect(chunkRes.statusCode).toBe(402)
  })
})
