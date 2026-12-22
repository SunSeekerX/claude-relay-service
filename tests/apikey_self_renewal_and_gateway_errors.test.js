import { beforeEach, describe, expect, jest, test } from '@jest/globals'
import { Readable } from 'node:stream'
import crypto from 'node:crypto'
import express from 'express'
import axios from 'axios'
import request from 'supertest'
import { RedisKeys, TTL } from '../src/infra/redis_key.js'
import { RedisLua } from '../src/infra/redis_lua.js'

const kv = new Map()
const hashes = new Map()
const lists = new Map()
const zsets = new Map()
const users = new Map()
const keyTtls = new Map()

const getHash = (key) => hashes.get(key) ?? null
const setHash = (key, fields) => {
  const current = hashes.get(key) ?? {}
  if (Array.isArray(fields)) {
    for (let i = 0; i < fields.length; i += 2) {
      current[fields[i]] = String(fields[i + 1] ?? '')
    }
  } else if (fields && typeof fields === 'object') {
    for (const [field, value] of Object.entries(fields)) {
      current[field] = String(value ?? '')
    }
  }
  hashes.set(key, current)
}

const fakeClient = {
  get: jest.fn(async (key) => (kv.has(key) ? kv.get(key).value : null)),
  set: jest.fn(async (key, value, mode, ttl) => {
    const expiresAt = mode === 'EX' && Number(ttl) > 0 ? Date.now() + Number(ttl) * 1000 : null
    kv.set(key, { value: String(value), expiresAt })
    return 'OK'
  }),
  pttl: jest.fn(async (key) => {
    const entry = kv.get(key)
    if (!entry) {
      return -2
    }
    if (!entry.expiresAt) {
      return -1
    }
    const diff = entry.expiresAt - Date.now()
    if (diff <= 0) {
      kv.delete(key)
      return -2
    }
    return diff
  }),
  hgetall: jest.fn(async (key) => ({ ...(hashes.get(key) ?? {}) })),
  hset: jest.fn(async (key, ...rest) => {
    if (rest.length === 1 && typeof rest[0] === 'object') {
      setHash(key, rest[0])
    } else {
      setHash(key, rest)
    }
    return 1
  }),
  hget: jest.fn(async (key, field) => getHash(key)?.[field] ?? null),
  lpush: jest.fn(async (key, value) => {
    const arr = lists.get(key) ?? []
    arr.unshift(value)
    lists.set(key, arr)
    return arr.length
  }),
  ltrim: jest.fn(async () => 'OK'),
  lrange: jest.fn(async (key) => [...(lists.get(key) ?? [])]),
  expire: jest.fn(async (key, seconds) => {
    keyTtls.set(key, Number(seconds))
    return 1
  }),
  eval: jest.fn(async (script, _numKeys, ...args) => {
    if (script === RedisLua.apiKeyRotationRate) {
      const [rateKey, ttl] = args
      const existing = kv.get(rateKey)
      const count = (existing ? Number(existing.value) : 0) + 1
      kv.set(rateKey, {
        value: String(count),
        expiresAt: existing?.expiresAt ?? Date.now() + Number(ttl) * 1000,
      })
      return count
    }
    if (script === RedisLua.apiKeySelfRenewal) {
      const [
        keyHashKey,
        cooldownKey,
        expectedHash,
        actorKind,
        actorId,
        expectedExpiresAt,
        nextExpiresAt,
        nowIso,
        keyTtlRaw,
        cooldownSecondsRaw,
        expectedLastSelfRenewalAt,
      ] = args
      const row = getHash(keyHashKey)
      if (!row || Object.keys(row).length === 0 || row.isDeleted === 'true') {
        return 'not_found'
      }
      if (expectedHash && row.apiKey !== expectedHash) {
        return 'changed'
      }
      if (row.isActive !== 'true') {
        return 'disabled'
      }
      const owner = row.userId || ''
      if (actorKind === 'key' && owner !== '') {
        return 'owner_required'
      }
      if (actorKind === 'user' && owner !== actorId) {
        return 'forbidden'
      }
      if ((row.expiresAt || '') !== expectedExpiresAt) {
        return 'conflict'
      }
      if ((row.lastSelfRenewalAt || '') !== expectedLastSelfRenewalAt) {
        return 'conflict'
      }
      row.expiresAt = nextExpiresAt
      row.lastSelfRenewalAt = nowIso
      row.updatedAt = nowIso
      const keyTtl = Number(keyTtlRaw) || 0
      if (keyTtl > 0) {
        keyTtls.set(keyHashKey, keyTtl)
      }
      const cooldownSeconds = Number(cooldownSecondsRaw) || 0
      if (cooldownSeconds > 0) {
        kv.set(cooldownKey, { value: nowIso, expiresAt: Date.now() + cooldownSeconds * 1000 })
      } else {
        kv.delete(cooldownKey)
      }
      return 'ok'
    }
    if (script === RedisLua.apiKey.appendChangeHistoryGlobal) {
      const [zkey, hkey, id, score, payload] = args
      const zmap = zsets.get(zkey) ?? new Map()
      zmap.set(id, Number(score))
      zsets.set(zkey, zmap)
      setHash(hkey, { [id]: payload })
      return 1
    }
    return 1
  }),
}

const mockRedis = {
  client: fakeClient,
  getClientSafe: () => fakeClient,
  getClient: () => fakeClient,
  getApiKey: async (id) => {
    const row = getHash(RedisKeys.apiKey.byId(id))
    return row ? { ...row } : {}
  },
  findApiKeyByHash: async (hash) => {
    const id = getHash(RedisKeys.apiKey.hashMap)?.[hash]
    if (!id) {
      return null
    }
    const row = getHash(RedisKeys.apiKey.byId(id))
    return row ? { ...row } : null
  },
  getDailyCost: async () => 0,
  getCostStats: async () => ({ total: 0, daily: 0, monthly: 0 }),
  getWeeklyOpusCost: async () => 0,
  getUsageStats: async () => ({
    total: { requests: 2, tokens: 100, allTokens: 100, inputTokens: 40, outputTokens: 60 },
    daily: { requests: 1, allTokens: 50 },
    monthly: { requests: 2, allTokens: 100 },
  }),
  getUsageRecords: async () => [],
  scanAndGetAllChunked: async () => [],
  getDateInTimezone: () => new Date(),
  getDateStringInTimezone: () => '2026-12-22',
  getNextResetTime: () => new Date(Date.now() + 86400000),
}

const upstreamErrors = {
  markTempUnavailable: jest.fn(),
  recordErrorHistory: jest.fn(),
  buildErrorContext: (context) => context,
}
const proxyWebSocketUpgrade = jest.fn()
await jest.unstable_mockModule('../src/common/gateway_websocket_upgrade_proxy.js', () => ({ proxyWebSocketUpgrade }))
const connectWebSocketUpstream = jest.fn()
await jest.unstable_mockModule('../src/common/gateway_ws_upstream.js', () => ({ connectWebSocketUpstream }))
const unifiedOpenAIScheduler = {
  selectAccountForApiKey: jest.fn().mockResolvedValue({ accountId: 'oauth', accountType: 'openai' }),
  markAccountRateLimited: jest.fn(),
  _deleteSessionMapping: jest.fn().mockResolvedValue(undefined),
}
await jest.unstable_mockModule('../src/modules/relay/relay_upstream_error_helper.js', () => upstreamErrors)
await jest.unstable_mockModule('../src/modules/relay/relay_unified_openai_scheduler.js', () => ({
  unifiedOpenAIScheduler,
}))
await jest.unstable_mockModule('../src/modules/account/account_openai_service.js', () => ({
  getAccount: async () => ({ id: 'oauth', accessToken: 'fixture' }),
  isTokenExpired: () => false,
  decrypt: () => 'fixture',
}))
await jest.unstable_mockModule('../src/infra/redis.js', () => ({ redis: mockRedis }))
await jest.unstable_mockModule('../src/common/logger.js', () => ({
  logger: new Proxy({}, { get: () => jest.fn() }),
}))
await jest.unstable_mockModule('../src/modules/user/user_service.js', () => ({
  userService: {
    getUserById: async (id) => users.get(id) ?? null,
    validateUserSession: async (token) => {
      const user = users.get(token)
      return user ? { session: { createdAt: new Date().toISOString() }, user } : null
    },
  },
}))
await jest.unstable_mockModule('../src/modules/relay/relay_routing_service.js', () => ({
  getRouteAccount: jest.fn(),
  getRouteTarget: jest.fn(),
  getRouteTargets: jest.fn(),
  getLegacyModelTarget: jest.fn(),
  getAccountSupportedModelDetails: jest.fn(),
  legacyRouteBindings: jest.fn(),
  readRouteCandidates: jest.fn(),
  routeModelSupport: jest.fn(),
  saveRoute: jest.fn(),
  resolveRequestRoute: async () => null,
  applyRouteBinding: (key) => key,
  resolveDefaultModelRoutes: async () => [],
  getRouteModels: async () => [],
  getLegacyProviderModels: async () => [],
  getPublicKeyRouting: async () => ({ routes: [], defaults: {} }),
  resolveKeyModelTestTarget: async () => ({ path: '/v1/messages' }),
  validateKeyRouting: async () => ({ allowedRoutes: [], defaults: {} }),
}))
await jest.unstable_mockModule('../src/modules/relay/relay_claude_relay_config_service.js', () => ({
  claudeRelayConfigService: { isClaudeCodeOnlyEnabled: async () => false },
}))
await jest.unstable_mockModule('../src/modules/payment/payment_balance_ledger.js', () => ({
  balanceLedger: { get: async () => 10 },
}))

const { config } = await import('../config/config.js')
const { pricingService } = await import('../src/modules/pricing/pricing_service.js')
pricingService.pricingData = {
  'gpt-5': { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 },
  'grok-test': { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 },
}
const { apiKeyService } = await import('../src/modules/apikey/apikey_service.js')
const { apiKeySelfRenewalSettingsService } =
  await import('../src/modules/apikey/apikey_self_renewal_settings_service.js')
const { authenticateApiKey, requestSizeLimit, errorHandler } = await import('../src/infra/middleware_auth.js')
const { asyncRoute } = await import('../src/common/route_handler.js')
const { env } = await import('../config/env.js')
const { grokRelayService } = await import('../src/modules/relay/relay_grok_relay_service.js')
const { router: grokRouter } = await import('../src/modules/relay/relay_grok_routes.js')
const { openaiRoutes } = await import('../src/modules/relay/relay_openai_routes.js')
const { router: apiStatsRouter } = await import('../src/modules/admin/admin_api_stats_routes.js')
const { router: userRouter } = await import('../src/modules/user/user_routes.js')

const createFixtureKey = async ({
  id,
  name = 'Fixture Key',
  isActive = 'true',
  expiresAt = '',
  userId = '',
  expirationMode = 'fixed',
  isActivated = 'true',
} = {}) => {
  const secret = `${config.security.apiKeyPrefix}${crypto.randomBytes(24).toString('hex')}`
  const hashed = crypto
    .createHash('sha256')
    .update(secret + config.security.encryptionKey)
    .digest('hex')
  await fakeClient.hset(RedisKeys.apiKey.byId(id), {
    id,
    name,
    apiKey: hashed,
    isActive,
    isDeleted: 'false',
    expiresAt,
    userId,
    expirationMode,
    isActivated,
    createdAt: '2026-12-01T00:00:00.000Z',
  })
  await fakeClient.hset(RedisKeys.apiKey.hashMap, hashed, id)
  return secret
}

const buildApp = () => {
  const app = express()
  app.use(express.json())
  app.post('/openai/responses', authenticateApiKey, (_req, res) => res.json({ ok: true }))
  app.post('/api/v1/messages', authenticateApiKey, (_req, res) => res.json({ ok: true }))
  app.post('/v1beta/models/gemini-2.5-pro:generateContent', authenticateApiKey, (_req, res) => res.json({ ok: true }))
  app.use('/openai', openaiRoutes)
  app.use('/grok', grokRouter)
  app.use('/apiStats', apiStatsRouter)
  app.use('/users', userRouter)
  app.use(errorHandler)
  return app
}

beforeEach(() => {
  kv.clear()
  hashes.clear()
  lists.clear()
  zsets.clear()
  users.clear()
  keyTtls.clear()
  mockRedis.scanAndGetAllChunked = async () => []
  users.set('user-1', { id: 'user-1', username: 'alice', role: 'user', isActive: true })
  users.set('user-2', { id: 'user-2', username: 'bob', role: 'user', isActive: true })
  users.set('u'.repeat(40), { id: 'user-1', username: 'alice', role: 'user', isActive: true })
  users.set('v'.repeat(40), { id: 'user-2', username: 'bob', role: 'user', isActive: true })
})

describe('bilingual gateway auth envelopes & self-service API Key renewal', () => {
  test.each(['/grok/v1/responses', '/grok/v1/messages'])('Grok 权限不足按入站协议返回双语拒绝 %s', async (url) => {
    const id = crypto.randomUUID()
    const key = await createFixtureKey({ id })
    await fakeClient.hset(RedisKeys.apiKey.byId(id), { permissions: '["openai"]' })
    const result = await request(buildApp())
      .post(url)
      .set('Authorization', `Bearer ${key}`)
      .send({ model: 'grok-test' })
    expect(result.status).toBe(403)
    expect(result.body.error.type).toBe('permission_error')
    expect(result.body.error.message).toContain('Grok 权限 / ')
    if (url.endsWith('messages')) {
      expect(result.body.type).toBe('error')
    } else {
      expect(result.body.error.code).toBe('permission_denied')
    }
  })

  test('Grok 路由参数错误保留错误码和参数名', async () => {
    const key = await createFixtureKey({ id: crypto.randomUUID() })
    const result = await request(buildApp())
      .post('/grok/responses')
      .set('Authorization', `Bearer ${key}`)
      .send({ background: true })
    expect(result.status).toBe(400)
    expect(result.body.error).toMatchObject({
      code: 'unsupported_parameter',
      param: 'background',
      message: expect.stringContaining(' / '),
    })
  })

  test.each(['/openai/responses?model=gpt-5', '/v1/realtime?model=gpt-realtime'])(
    'WebSocket %s 握手直接选号成功时进入上游代理',
    async (url) => {
      const { Application } = await import('../src/app.js')
      const apiKey = await createFixtureKey({ id: crypto.randomUUID() })
      const server = { on: jest.fn() }
      Application.prototype._setupRealtimeWebSocketProxy.call({ server })
      const [, upgrade] = server.on.mock.calls.find(([event]) => event === 'upgrade')
      const socket = { write: jest.fn(), destroy: jest.fn() }
      const req = { url, headers: { authorization: `Bearer ${apiKey}` } }
      proxyWebSocketUpgrade.mockClear()
      await upgrade(req, socket, Buffer.alloc(0))
      expect(socket.write).not.toHaveBeenCalled()
      expect(proxyWebSocketUpgrade).toHaveBeenCalledTimes(1)
      expect(proxyWebSocketUpgrade.mock.calls[0][3].headers.authorization).toBe('Bearer fixture')
    },
  )

  test.each([401, 403])('Grok 语音上游握手 %s 不会被误报为用户认证失败', async (statusCode) => {
    const { grokScheduler } = await import('../src/modules/relay/relay_grok_scheduler.js')
    const { handleGrokSpeechWebSocket } = await import('../src/modules/relay/relay_grok_stt.js')
    const apiKey = await createFixtureKey({ id: crypto.randomUUID() })
    const select = jest.spyOn(grokScheduler, 'selectAccount').mockResolvedValue({ id: 'speech', apiKey: 'fixture' })
    connectWebSocketUpstream.mockRejectedValueOnce(
      Object.assign(new Error('upstream denied'), { upstream: true, statusCode }),
    )
    const socket = { once: jest.fn(), write: jest.fn(), destroy: jest.fn() }
    try {
      await handleGrokSpeechWebSocket(
        { url: '/grok/stt', headers: { authorization: `Bearer ${apiKey}` } },
        socket,
        Buffer.alloc(0),
      )
      const [wire] = socket.write.mock.calls[0]
      expect(connectWebSocketUpstream).toHaveBeenCalled()
      expect(wire).toContain('HTTP/1.1 502')
      expect(wire).not.toContain('upstream denied')
      expect(JSON.parse(wire.split('\r\n\r\n')[1]).error.message).toContain(' / ')
    } finally {
      select.mockRestore()
    }
  })

  describe('Codex OAuth 在开流前拒绝请求', () => {
    const requestFailure = async (status, data, contentType = 'application/json') => {
      jest.clearAllMocks()
      const apiKey = await createFixtureKey({ id: crypto.randomUUID() })
      const post = jest
        .spyOn(axios, 'post')
        .mockResolvedValue({ status, data, headers: { 'content-type': contentType } })
      try {
        return await request(buildApp())
          .post('/openai/v1/responses')
          .set('Authorization', `Bearer ${apiKey}`)
          .send({ model: 'gpt-5', stream: true, prompt_cache_key: 'fixture' })
      } finally {
        post.mockRestore()
      }
    }

    test.each(['session_blocked_by_cyber_policy', 'content_policy_violation', 'cyber_policy'])(
      '策略错误 %s 仅留痕，不暂停账号或清除会话',
      async (code) => {
        const data = Readable.from([JSON.stringify({ error: { code, message: 'Request rejected' } })])
        const res = await requestFailure(403, data)
        expect(res.statusCode).toBe(403)
        expect(res.body.error.code).toBe(code)
        expect(res.body.error.message).toContain(' / ')
        expect(upstreamErrors.recordErrorHistory).toHaveBeenCalledTimes(1)
        expect(upstreamErrors.markTempUnavailable).not.toHaveBeenCalled()
        expect(unifiedOpenAIScheduler._deleteSessionMapping).not.toHaveBeenCalled()
      },
    )

    test('未知 403 仍按账号自动防护处理', async () => {
      const res = await requestFailure(403, { error: { message: 'access denied', code: 'unclassified' } })
      expect(res.statusCode).toBe(502)
      expect(res.body.error.message).not.toContain('access denied')
      expect(upstreamErrors.markTempUnavailable).toHaveBeenCalledTimes(1)
      expect(upstreamErrors.recordErrorHistory).not.toHaveBeenCalled()
    })

    test('非协议错误只标记一次，读取到上限后关闭未结束的上游流', async () => {
      const data = new Readable({ read() {} })
      data.push(Buffer.alloc(70000, 'a'))
      const res = await requestFailure(503, data, 'text/html')
      expect(res.statusCode).toBe(502)
      expect(data.destroyed).toBe(true)
      expect(upstreamErrors.markTempUnavailable).toHaveBeenCalledTimes(1)
      expect(upstreamErrors.markTempUnavailable.mock.calls[0][4].responseBody).toHaveLength(65536)
      expect(unifiedOpenAIScheduler._deleteSessionMapping).toHaveBeenCalledTimes(1)
    })

    test('流式请求的 HTTP 429 直接返回 JSON 和重置时间', async () => {
      const data = Readable.from(['data: {"error":{"resets_in_seconds":42}}\n\n'])
      const res = await requestFailure(429, data, 'text/event-stream')
      expect(res.statusCode).toBe(429)
      expect(res.type).toBe('application/json')
      expect(res.body.error).toMatchObject({ type: 'rate_limit_error', resets_in_seconds: 42 })
      expect(res.body.error.message).toContain(' / ')
      expect(upstreamErrors.markTempUnavailable).toHaveBeenCalledTimes(1)
    })
  })

  test('returns real 401 (never 502) in standard OpenAI / Anthropic / Gemini envelopes with accurate expiry guidance', async () => {
    const app = buildApp()
    const expiredKey = await createFixtureKey({
      id: 'exp-1',
      expiresAt: new Date(Date.now() - 3600_000).toISOString(),
    })

    // 默认关闭自助续期：提示时间卡或联系管理员，不提更换 Key 或充值余额
    const openai401 = await request(app)
      .post('/openai/responses')
      .set('Authorization', `Bearer ${expiredKey}`)
      .send({ model: 'gpt-5', input: 'hi' })
    expect(openai401.status).toBe(401)
    expect(typeof openai401.body.error).toBe('object')
    expect(openai401.body.error.code).toBe('api_key_expired')
    expect(openai401.body.error.message).toContain('时间卡')
    expect(openai401.body.error.message).toContain(' / API key has expired')
    expect(openai401.body.error.message).not.toContain('更换')
    expect(openai401.body.error.message).not.toContain('充值')

    const claude401 = await request(app)
      .post('/api/v1/messages')
      .set('x-api-key', expiredKey)
      .send({ model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }] })
    expect(claude401.status).toBe(401)
    expect(claude401.body).toMatchObject({
      type: 'error',
      error: { type: 'authentication_error' },
    })
    expect(claude401.body.error.message).toContain(' / API key has expired')

    const gemini401 = await request(app)
      .post('/v1beta/models/gemini-2.5-pro:generateContent')
      .set('x-goog-api-key', expiredKey)
      .send({ contents: [] })
    expect(gemini401.status).toBe(401)
    expect(gemini401.body.error).toMatchObject({
      code: 401,
      status: 'UNAUTHENTICATED',
    })
    expect(gemini401.body.error.message).toContain(' / API key has expired')

    // 管理员开启自助续期后：401 提示动态包含自助续期引导
    await apiKeySelfRenewalSettingsService.saveSettings(
      { enabled: true, renewalDays: 30, cooldownDays: 7, maxExpiryDays: 90 },
      'admin',
    )
    const openaiAfterEnable = await request(app)
      .post('/openai/responses')
      .set('Authorization', `Bearer ${expiredKey}`)
      .send({ model: 'gpt-5', input: 'hi' })
    expect(openaiAfterEnable.status).toBe(401)
    expect(openaiAfterEnable.body.error.message).toContain('自助续期')
    expect(openaiAfterEnable.body.error.message).toContain('stats page or user portal')
  })

  test('isolates expired-key stats read-only queries from payment/test validation', async () => {
    const app = buildApp()
    const keyId = '11111111-2222-4333-8444-555555555555'
    const expiredKey = await createFixtureKey({
      id: keyId,
      name: 'Expired ReadOnly Key',
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    })

    // 支付与连通测试共用的默认校验仍严格拦截已过期 Key
    expect((await apiKeyService.validateApiKeyForStats(expiredKey)).valid).toBe(false)
    expect((await apiKeyService.validateKeyActiveById(keyId)).valid).toBe(false)

    // 只读统计全链路（get-key-id -> user-stats(apiId) -> user-model-stats(apiId) -> user-usage-records）均放行
    const idRes = await request(app).post('/apiStats/api/get-key-id').send({ apiKey: expiredKey }).expect(200)
    expect(idRes.body.data.id).toBe(keyId)

    const statsRes = await request(app).post('/apiStats/api/user-stats').send({ apiId: keyId }).expect(200)
    expect(statsRes.body.data.isExpired).toBe(true)
    expect(statsRes.body.data.selfRenewal).toMatchObject({
      enabled: false,
      canRenew: false,
      disabledReason: 'disabled_by_admin',
    })

    await request(app).post('/apiStats/api/user-model-stats').send({ apiId: keyId, period: 'daily' }).expect(200)
    await request(app).get(`/apiStats/api/user-usage-records?apiId=${keyId}`).expect(200)
  })

  test('enforces ownership boundary, default-off switch, cooldown and maxExpiryDays ceiling on self-renewal', async () => {
    const app = buildApp()
    const unownedId = '22222222-2222-4333-8444-555555555555'
    const ownedId = '33333333-2222-4333-8444-555555555555'
    const pastIso = new Date(Date.now() - 86400_000).toISOString()

    const unownedKey = await createFixtureKey({ id: unownedId, expiresAt: pastIso })
    const ownedKey = await createFixtureKey({ id: ownedId, expiresAt: pastIso, userId: 'user-1' })

    // 1. 默认关闭时拒绝续期（双语提示）
    const offRes = await request(app).post('/apiStats/api/self-renew-key').send({ apiKey: unownedKey }).expect(403)
    expect(offRes.body.msg).toContain(' / ')

    // 2. 管理员开启自助续期（+30 天、冷却 7 天、上限 45 天）
    await apiKeySelfRenewalSettingsService.saveSettings(
      { enabled: true, renewalDays: 30, cooldownDays: 7, maxExpiryDays: 45 },
      'admin',
    )

    // 3. 无主裸 Key 可凭完整 Key 公开复活续期，之后立即可通过鉴权并进入冷却
    const renewUnowned = await request(app)
      .post('/apiStats/api/self-renew-key')
      .send({ apiKey: unownedKey })
      .expect(200)
    expect(renewUnowned.body.data.addedDays).toBe(30)
    expect(Date.parse(renewUnowned.body.data.expireAfter)).toBeGreaterThan(Date.now() + 29 * 86400_000)

    await request(app)
      .post('/openai/responses')
      .set('Authorization', `Bearer ${unownedKey}`)
      .send({ model: 'gpt-5', input: 'hi' })
      .expect(200)

    // 冷却期内再次续期返回 429
    const cooldownRes = await request(app).post('/apiStats/api/self-renew-key').send({ apiKey: unownedKey }).expect(429)
    expect(cooldownRes.body.msg).toContain('冷却')
    expect(cooldownRes.body.msg).toContain(' / ')

    // 4. 绑定了 userId 的 Key 禁止在公开接口凭裸 Key 续期（防泄露 Key 被第三方复活盗刷）
    const publicOwnedDenied = await request(app)
      .post('/apiStats/api/self-renew-key')
      .send({ apiKey: ownedKey })
      .expect(403)
    expect(publicOwnedDenied.body.msg).toContain('用户')

    // 其他登录用户（user-2）也无权续期 user-1 的 Key
    await request(app)
      .post(`/users/api-keys/${ownedId}/self-renew`)
      .set('x-user-token', 'v'.repeat(40))
      .send({})
      .expect(403)

    // 所属用户（user-1）登录后成功自助续期
    const ownerRenew = await request(app)
      .post(`/users/api-keys/${ownedId}/self-renew`)
      .set('x-user-token', 'u'.repeat(40))
      .send({})
      .expect(200)
    expect(ownerRenew.body.data.addedDays).toBe(30)

    // 5. 测试 maxExpiryDays 封顶与达上限拒绝（无冷却配置下）
    await apiKeySelfRenewalSettingsService.saveSettings(
      { enabled: true, renewalDays: 30, cooldownDays: 0, maxExpiryDays: 45 },
      'admin',
    )
    const capId = '44444444-2222-4333-8444-555555555555'
    const capKey = await createFixtureKey({
      id: capId,
      expiresAt: new Date(Date.now() + 35 * 86400_000).toISOString(),
    })
    const capped = await request(app).post('/apiStats/api/self-renew-key').send({ apiKey: capKey }).expect(200)
    expect(capped.body.data.truncated).toBe(true)
    expect(capped.body.data.addedDays).toBeGreaterThan(9)
    expect(capped.body.data.addedDays).toBeLessThanOrEqual(10.1)

    // 已达 45 天上限后再次续期被 400 拒绝
    await request(app).post('/apiStats/api/self-renew-key').send({ apiKey: capKey }).expect(400)
  })

  test('extends Redis main hash TTL beyond 365 days for >1-year renewals and respects dynamic cooldown reduction', async () => {
    const app = buildApp()
    await apiKeySelfRenewalSettingsService.saveSettings(
      { enabled: true, renewalDays: 400, cooldownDays: 7, maxExpiryDays: 1000 },
      'admin',
    )
    const longId = '55555555-2222-4333-8444-555555555555'
    const longKey = await createFixtureKey({
      id: longId,
      expiresAt: new Date(Date.now() + 350 * 86400_000).toISOString(),
    })

    const renewRes = await request(app).post('/apiStats/api/self-renew-key').send({ apiKey: longKey }).expect(200)
    expect(renewRes.body.data.addedDays).toBe(400)

    // Redis 主数据 TTL 应覆盖剩余 ~750 天 + 30 天缓冲（远大于旧固定 365 天）
    const recordedTtl = keyTtls.get(RedisKeys.apiKey.byId(longId))
    expect(recordedTtl).toBeGreaterThan(770 * 86400)
    expect(TTL.apiKeyDataForExpiry(renewRes.body.data.expireAfter)).toBeGreaterThan(770 * 86400)

    const redisKey = RedisKeys.apiKey.byId(longId)
    for (const totalCostLimit of [100, 50]) {
      const current = await fakeClient.hgetall(redisKey)
      apiKeyService.queueEntitlementUpdate(fakeClient, current, { totalCostLimit })
      expect(keyTtls.get(redisKey)).toBeGreaterThan(770 * 86400)
      expect(getHash(redisKey).expiresAt).toBe(renewRes.body.data.expireAfter)
    }

    // 刚续期完处于 7 天冷却期，但随后管理员把冷却时间缩短为 0 天（旧 Redis cooldown 锁仍在）
    expect(kv.has(RedisKeys.apiKey.selfRenewalCooldown(longId))).toBe(true)
    await apiKeySelfRenewalSettingsService.saveSettings(
      { enabled: true, renewalDays: 30, cooldownDays: 0, maxExpiryDays: 1000 },
      'admin',
    )

    // user-stats(apiKey) 同时验证：完整 apiKey 查询时 isActive=true 且 canRenew=true（不误报 key_disabled），并立即允许再次续期
    const statsByRawKey = await request(app).post('/apiStats/api/user-stats').send({ apiKey: longKey }).expect(200)
    expect(statsByRawKey.body.data.isActive).toBe(true)
    expect(statsByRawKey.body.data.selfRenewal).toMatchObject({
      enabled: true,
      canRenew: true,
      disabledReason: '',
    })

    const secondRenew = await request(app).post('/apiStats/api/self-renew-key').send({ apiKey: longKey }).expect(200)
    expect(secondRenew.body.data.addedDays).toBe(30)
  })

  test('prioritizes x-user-token over admin Authorization header on user self-renewal and aligns batch-stats with batch-model-stats', async () => {
    const app = buildApp()
    await apiKeySelfRenewalSettingsService.saveSettings(
      { enabled: true, renewalDays: 30, cooldownDays: 7, maxExpiryDays: 90 },
      'admin',
    )

    const ownedId = '66666666-2222-4333-8444-555555555555'
    await createFixtureKey({
      id: ownedId,
      userId: 'user-1',
      expiresAt: new Date(Date.now() - 3600_000).toISOString(),
    })

    // 同一浏览器同时携带管理员 Authorization Bearer 与普通用户 x-user-token 时，用户续期不被管理员 Bearer 污染
    const dualHeaderRenew = await request(app)
      .post(`/users/api-keys/${ownedId}/self-renew`)
      .set('Authorization', 'Bearer admin_jwt_token_that_is_not_a_user_session')
      .set('x-user-token', 'u'.repeat(40))
      .send({})
      .expect(200)
    expect(dualHeaderRenew.body.data.addedDays).toBe(30)

    // 批量查询：正常 Key + 自然过期 Key + 已禁用 Key 同时查询时，batch-stats 与 batch-model-stats 口径一致（均含正常+过期、排除禁用）
    const activeId = '77777777-2222-4333-8444-555555555555'
    const expiredId = '88888888-2222-4333-8444-555555555555'
    const disabledId = '99999999-2222-4333-8444-555555555555'
    await createFixtureKey({
      id: activeId,
      expiresAt: new Date(Date.now() + 86400_000).toISOString(),
    })
    await createFixtureKey({
      id: expiredId,
      expiresAt: new Date(Date.now() - 86400_000).toISOString(),
    })
    await createFixtureKey({
      id: disabledId,
      isActive: 'false',
      expiresAt: new Date(Date.now() + 86400_000).toISOString(),
    })

    const allModelRows = [
      {
        key: `usage:${activeId}:model:daily:gpt-5:2026-12-22`,
        data: { requests: '1', inputTokens: '20', outputTokens: '30' },
      },
      {
        key: `usage:${expiredId}:model:daily:gpt-5:2026-12-22`,
        data: { requests: '1', inputTokens: '20', outputTokens: '30' },
      },
      {
        key: `usage:${disabledId}:model:daily:gpt-5:2026-12-22`,
        data: { requests: '9', inputTokens: '90', outputTokens: '90' },
      },
    ]
    mockRedis.scanAndGetAllChunked = async (pattern) => {
      const prefix = String(pattern).split('*')[0]
      return allModelRows.filter((row) => row.key.startsWith(prefix))
    }

    const apiIds = [activeId, expiredId, disabledId]
    const batchStats = await request(app).post('/apiStats/api/batch-stats').send({ apiIds }).expect(200)
    const batchModels = await request(app)
      .post('/apiStats/api/batch-model-stats')
      .send({ apiIds, period: 'daily' })
      .expect(200)

    // active + expired 各 1 次今日请求，disabled 被共同排除；activeKeys 仅统计未过期的 1 个
    expect(batchStats.body.data.individual).toHaveLength(2)
    expect(batchStats.body.data.aggregated.activeKeys).toBe(1)
    expect(batchStats.body.data.aggregated.dailyUsage.requests).toBe(2)
    const gpt5Model = batchModels.body.data.find((item) => item.model === 'gpt-5')
    expect(gpt5Model.requests).toBe(2)
  })

  test('covers 413 Content-Length bilingual envelopes, production 500 bilingual preservation, and Grok Chat-to-Responses stream disconnect protocol', async () => {
    const testApp = express()
    testApp.use(express.json())
    testApp.get(
      '/apiStats/api/boom',
      asyncRoute(async () => {
        throw new Error('redis cluster password leaked')
      }),
    )
    testApp.get(
      '/admin/boom',
      asyncRoute(async () => {
        throw new Error('redis cluster password leaked')
      }),
    )

    // 1. 413 Content-Length 超限：按协议返回标准信封 + 中英双语
    const invokeSizeLimit = (originalUrl) => {
      let status = 200
      let payload = null
      const mockReq = {
        originalUrl,
        url: originalUrl,
        ip: '127.0.0.1',
        headers: { 'content-length': String(999 * 1024 * 1024) },
      }
      const mockRes = {
        headersSent: false,
        setHeader() {},
        status(code) {
          status = code
          return this
        },
        json(body) {
          payload = body
          this.headersSent = true
          return this
        },
      }
      requestSizeLimit(mockReq, mockRes, () => {})
      return { status, body: payload }
    }

    const openai413 = invokeSizeLimit('/openai/responses')
    expect(openai413.status).toBe(413)
    expect(openai413.body.error.code).toBe('payload_too_large')
    expect(openai413.body.error.message).toContain('请求体大小超出限制')
    expect(openai413.body.error.message).toContain(' / Request body size exceeds limit')

    const claude413 = invokeSizeLimit('/api/v1/messages')
    expect(claude413.status).toBe(413)
    expect(claude413.body).toMatchObject({
      type: 'error',
      error: { type: 'request_too_large' },
    })
    expect(claude413.body.error.message).toContain(' / Request body size exceeds limit')

    const publicMgmt413 = invokeSizeLimit('/apiStats/api/user-stats')
    expect(publicMgmt413.status).toBe(413)
    expect(publicMgmt413.body.msg).toContain(' / Request body size exceeds limit')

    // 2. 生产环境 5xx：公开 /apiStats 保持双语且不泄露内部堆栈，管理后台 /admin 保持中文
    const prevNodeEnv = env.NODE_ENV
    env.NODE_ENV = 'production'
    try {
      const public500 = await request(testApp).get('/apiStats/api/boom').expect(500)
      expect(public500.body.msg).toBe('服务器内部错误，请稍后重试 / Internal server error, please retry later.')
      expect(public500.body.msg).not.toContain('redis cluster')

      const admin500 = await request(testApp).get('/admin/boom').expect(500)
      expect(admin500.body.msg).toBe('服务器内部错误')
    } finally {
      env.NODE_ENV = prevNodeEnv
    }

    // 3. Grok Chat -> Responses 反向桥异常断流：返回 Chat error 信封而非 response.failed
    const chunks = []
    const fakeRes = {
      statusCode: 200,
      destroyed: false,
      writableEnded: false,
      status(code) {
        this.statusCode = code
        return this
      },
      setHeader() {},
      write(chunk) {
        chunks.push(String(chunk))
        return true
      },
      end() {
        this.writableEnded = true
      },
      on() {},
      off() {},
      removeListener() {},
    }
    const fakeReq = { headers: {}, body: { model: 'grok-4', stream: true } }
    const truncatedUpstream = {
      status: 200,
      headers: {},
      data: Readable.from([
        'data: {"type":"response.created","sequence_number":0,"response":{"id":"resp_g1","model":"grok-4"}}\n\n',
      ]),
    }
    await grokRelayService._handleStreamResponse(
      truncatedUpstream,
      fakeRes,
      { id: 'grok-acc-1', disableAutoProtection: true },
      null,
      'grok-4',
      fakeReq,
      {
        endpointKind: 'chat',
        effectiveEndpointKind: 'responses',
        reverseBridgeToChat: true,
        originalChatModel: 'grok-4',
      },
    )
    const joined = chunks.join('')
    expect(joined).not.toContain('response.failed')
    const dataLine = joined
      .split('\n')
      .find((line) => line.startsWith('data: '))
      ?.slice(6)
    const parsedChatErr = JSON.parse(dataLine)
    expect(parsedChatErr.error).toBeDefined()
    expect(parsedChatErr.error.message).toContain(' / ')
  })
})
