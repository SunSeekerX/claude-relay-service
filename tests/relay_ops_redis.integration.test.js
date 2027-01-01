import { expect, describe, test, beforeAll, afterAll } from '@jest/globals'
import Redis from 'ioredis'
import express from 'express'
import request from 'supertest'
import { randomBytes } from 'node:crypto'
import { RedisKeys, TTL, LIMITS } from '../src/infra/redis_key.js'
import { createOpsBuffer, aggregateHealth } from '../src/modules/relay/relay_ops_metrics.js'
import { attach } from '../src/infra/redis_relay_ops_store.js'

const port = Number(process.env.CRS_OPS_TEST_PORT)
const suite = port ? describe : describe.skip
const keys = RedisKeys.relayOps
suite('isolated local Redis operations', () => {
  let client
  const store = { getClientSafe: () => client }
  beforeAll(async () => {
    if (!Number.isInteger(port) || port < 1024 || port === 6379 || port > 65535) {
      throw new Error('Use an isolated ephemeral port')
    }
    client = new Redis({ host: '127.0.0.1', port, connectTimeout: 3000, retryStrategy: null, enableReadyCheck: true })
    expect(await client.dbsize()).toBe(1)
    if (!process.env.CRS_OPS_TEST_MARKER) {
      throw new Error('missing disposable database marker')
    }
    expect(await client.get('ops-temporary-instance')).toBe(process.env.CRS_OPS_TEST_MARKER)
    attach(store)
  })
  afterAll(async () => {
    const { pricingService } = await import('../src/modules/pricing/pricing_service.js')
    pricingService.cleanup()
    client?.disconnect()
  })
  test('overlapping flushes combine in minute and hour buckets with separate expiry', async () => {
    const buf = createOpsBuffer()
    buf.observe({
      model: 'example',
      account: 'x',
      platform: 'claude',
      route: 'main',
      status: 200,
      hasUsage: true,
      stream: true,
      terminal: 'response.completed',
      firstTokenMs: 200,
      timings: { afterBodyFirstTokenMs: 140, bodyReadMs: 60 },
      outputTokens: 100,
      durationMs: 2200,
    })
    const { buckets, feeds } = buf.drain()
    const min = [...buckets.keys()][0]
    const hour = Math.floor(min / 60)
    await Promise.all(Array.from({ length: 12 }, () => store.writeRelayOps(buckets, feeds)))
    for (const [name, slot, ttl, step] of [
      ['minute', min, TTL.relayOpsMinute, 60000],
      ['hour', hour, TTL.relayOpsHour, 3600000],
    ]) {
      const loaded = await store.getRelayOpsBuckets(name, slot - 1, slot)
      const summary = aggregateHealth(loaded, step)
      expect(summary.total).toMatchObject({
        total: 12,
        ok: 12,
        success: 100,
        upstream: 12,
        firstP95: 200,
        afterBodyP95: 140,
        firstChecked: 12,
        output: 1200,
        tps: 50,
      })
      const remaining = await client.ttl(keys.bucket(name, slot))
      expect(remaining).toBeGreaterThan(ttl - 10)
      expect(remaining).toBeLessThanOrEqual(ttl + step / 1000 + 1)
    }
  })
  test('persists post-output unmetered failures and trace IDs without duplicating incident records', async () => {
    const buf = createOpsBuffer()
    const requestId = randomUUID()
    const upstreamResponseId = `resp_${randomUUID()}`
    const model = 'sol-unmetered'
    buf.observe({
      model,
      requestId,
      upstreamRequestId: 'upstream-http',
      upstreamResponseId,
      stream: true,
      status: 200,
      relayStatus: 502,
      terminal: 'response.failed',
      code: 'stream_timeout',
      firstTokenMs: 4,
      hasUsage: false,
    })
    const { buckets, feeds } = buf.drain()
    await store.writeRelayOps(buckets, feeds)
    for (const [grain, step] of [
      ['minute', 60000],
      ['hour', 3600000],
    ]) {
      const slot = Math.floor(Date.now() / step)
      const values = await store.getRelayOpsBuckets(grain, slot - 1, slot)
      expect(aggregateHealth(values, step, { model }).total).toMatchObject({
        total: 1,
        broken: 1,
        unmeteredFailures: 1,
        failed: 1,
      })
    }
    const { redis } = await import('../src/infra/redis.js')
    const { loadOpsFeed } = await import('../src/modules/relay/relay_ops_service.js')
    redis.client = client
    redis.isConnected = true
    try {
      const result = await loadOpsFeed({ model, category: 'unmetered', search: upstreamResponseId })
      expect(result.total).toBe(1)
      expect(result.rows[0]).toMatchObject({ requestId, upstreamRequestId: 'upstream-http', unmeteredFailure: true })
    } finally {
      redis.client = null
      redis.isConnected = false
    }
  })

  test('threshold changes reset only latency counters and detail links follow actual retention', async () => {
    const buf = createOpsBuffer()
    const record = { model: 'threshold', status: 200, terminal: 'response.completed', stream: true, hasUsage: true }
    const flush = async (limit, ms) => {
      buf.setFirstLimit(limit)
      buf.observe({ ...record, firstTokenMs: ms, timings: { afterBodyFirstTokenMs: ms } })
      const { buckets, feeds } = buf.drain()
      await store.writeRelayOps(buckets, feeds)
    }
    await flush(15000, 20000)
    await flush(14000, 13500)
    await flush(14000, 14001)
    for (const [grain, step] of [
      ['minute', 60000],
      ['hour', 3600000],
    ]) {
      const slot = Math.floor(Date.now() / step)
      const values = await store.getRelayOpsBuckets(grain, slot - 1, slot)
      const options = { minRequests: 2, minSuccess: 95, firstP95: 14000 }
      expect(aggregateHealth(values, step, { model: 'threshold' }, options).total).toMatchObject({
        total: 3,
        firstP95: 20000,
        firstChecked: 2,
        firstOver: 1,
        health: 'slow',
      })
    }
    const id = randomUUID()
    await client.set(RedisKeys.requestDetail.item(id), 'no payload reads', 'EX', 60)
    expect(await store.getRelayOpsDetailIds([id, 'absent'])).toEqual(new Set([id]))
    await client.del(RedisKeys.requestDetail.item(id))
    expect(await store.getRelayOpsDetailIds([id])).toEqual(new Set())
  })
  test('pre-upgrade counters contribute to end-to-end latency only in a mixed bucket', async () => {
    const buf = createOpsBuffer()
    buf.observe({
      model: 'mixed',
      status: 200,
      terminal: 'response.completed',
      stream: true,
      hasUsage: true,
      firstTokenMs: 20500,
      timings: { afterBodyFirstTokenMs: 500, bodyReadMs: 20000 },
    })
    const { buckets, feeds } = buf.drain()
    const [[minute, rows]] = buckets
    const [field] = rows.keys()
    const prior = {
      total: 15,
      ok: 15,
      upstream: 15,
      upstreamOk: 15,
      firstObserved: 15,
      firstMax: 30000,
      firstChecked: 15,
      firstOver: 15,
      firstLimit: 15000,
      F109: 15,
    }
    for (const [grain, slot] of [
      ['minute', minute],
      ['hour', Math.floor(minute / 60)],
    ]) {
      await client.hset(keys.bucket(grain, slot), field, JSON.stringify(prior))
    }
    await store.writeRelayOps(buckets, feeds)
    for (const [grain, slot, step] of [
      ['minute', minute, 60000],
      ['hour', Math.floor(minute / 60), 3600000],
    ]) {
      const result = aggregateHealth(await store.getRelayOpsBuckets(grain, slot, slot), step, { model: 'mixed' })
      expect(result.total).toMatchObject({
        total: 16,
        firstP95: 30000,
        firstChecked: 1,
        firstOver: 0,
        afterBodyP95: 500,
        health: 'ok',
      })
    }
  })
  test('bounded feeds remove expired events and retain newest', async () => {
    const n = LIMITS.relayOps.changes
    const now = Date.now()
    const feed = [{ at: now - 31 * 86400000 }]
    await store.writeRelayOps(new Map(), { changes: feed })
    expect(await client.zcard(keys.feed('changes'))).toBe(0)
    await store.writeRelayOps(new Map(), { changes: Array.from({ length: n + 5 }, (_, i) => ({ at: now + i, i })) })
    const recent = await store.getRelayOpsFeed('changes', 0, 0, n + 1)
    expect(recent).toHaveLength(n)
    expect(recent[0].i).toBe(n + 4)
    expect(await client.ttl(keys.feed('changes'))).toBeGreaterThan(TTL.relayOpsFeed - 10)
  })
  test('pending Ultrafast tokens never enter account cost estimates, even beside settled or historical usage', async () => {
    const { redis } = await import('../src/infra/redis.js')
    const { getDateStringInTimezone, getDateInTimezone, getHourInTimezone } = await import('../src/common/timezone.js')
    const model = 'gpt-6.3-astra'
    const id = 'pending-fixture'
    const day = getDateStringInTimezone()
    const tz = getDateInTimezone(new Date())
    const month = `${tz.getUTCFullYear()}-${String(tz.getUTCMonth() + 1).padStart(2, '0')}`
    const hour = `${day}:${String(getHourInTimezone(new Date())).padStart(2, '0')}`
    const daily = RedisKeys.accountUsage.modelDaily(id, model, day)
    redis.client = client
    redis.isConnected = true
    try {
      await redis.incrementAccountUsage(id, 100, 40, 10, 20, 30, 0, 0, model, false, 0, 'pending', {
        ttl_30m_tokens: 12,
        ttl_12h_tokens: 8,
      })
      expect(await redis.getAccountDailyCost(id)).toBe(0)
      // 无模型索引时滚动统计退回账户桶，缺价用量仍不参与残量反推。
      const dailyIndex = RedisKeys.accountUsage.modelDailyIndex(day)
      expect(await client.srem(dailyIndex, `${id}:${model}`)).toBe(1)
      const accountHour = RedisKeys.accountUsage.hourly(id, hour)
      expect(await client.hdel(accountHour, `model:${model}:requests`)).toBe(1)
      const unindexed = (await redis.batchGetAccountRollingUsage([id], { fallbackModel: model })).get(id)
      expect(unindexed.oneDay.cost).toBe(0)
      expect(unindexed.thirtyDay.cost).toBe(0)
      await client.hset(accountHour, `model:${model}:requests`, '1')
      await redis.incrementAccountUsage(id, 50, 40, 10, 0, 0, 0, 0, model, false, 0.2, true)
      await redis.incrementAccountUsage(id, 50, 40, 10, 0, 0, 0, 0, model, false, 0, true)
      for (const key of [
        daily,
        RedisKeys.accountUsage.modelMonthly(id, model, month),
        RedisKeys.accountUsage.modelHourly(id, model, hour),
      ]) {
        const hash = await client.hgetall(key)
        expect(hash).toMatchObject({
          requests: '3',
          allTokens: '200',
          costedInputTokens: '80',
          pendingInputTokens: '40',
          pendingRequests: '1',
          pendingOutputTokens: '10',
          pendingCacheCreateTokens: '20',
          pendingCacheReadTokens: '30',
          pendingCacheWrite30mTokens: '12',
          pendingCacheWrite12hTokens: '8',
        })
        expect(redis._resolveAccountModelCost(hash, model)).toBeCloseTo(0.2, 10)
      }
      expect((await redis.batchGetAccountDailyCost([id])).get(id)).toBeCloseTo(0.2, 10)
      expect(await redis.getAccountDailyCostFallback(id, day)).toBeCloseTo(0.2, 10)
      const rolling = (await redis.batchGetAccountRollingUsage([id])).get(id)
      expect(rolling.oneDay.cost).toBeCloseTo(0.2, 10)
      expect(rolling.thirtyDay.cost).toBeCloseTo(0.2, 10)
      await client.hincrby(daily, 'inputTokens', 1000)
      expect(await redis.getAccountDailyCost(id)).toBeCloseTo(0.208, 9)
    } finally {
      redis.client = null
      redis.isConnected = false
    }
  })
  test('stale jobs do not recreate disabled schedules and previous versions cannot clear new changes', async () => {
    const k = 'test:fixture',
      cfg = { type: 'test', id: 'fixture', interval: 1, next: 0 }
    await store.setRelayCheck(k, cfg)
    expect(await store.getRelayChecks()).toEqual([{ key: k, ...cfg }])
    await store.finishRelayCheck(k, cfg, { ...cfg, next: 100 })
    expect((await store.getRelayChecks())[0].next).toBe(100)
    await store.setRelayCheck(k, null)
    expect(await store.finishRelayCheck(k, cfg, cfg)).toBe(-2)
    await store.setRelayPending(k, { id: 'a' })
    await store.setRelayPending(k, { id: 'b' })
    expect(await store.clearRelayPending(k, 'a')).toBe(0)
    expect(await store.getRelayPending(k)).toEqual({ id: 'b' })
    expect(await store.clearRelayPending(k, 'b')).toBe(1)
    expect(await store.replaceRelayPrices({ a: 1 })).toBeNull()
    expect(await store.replaceRelayPrices({ a: 2 })).toEqual({ a: 1 })
  })
  test('a real model and key snapshot can be simulated without modifying Redis', async () => {
    const { redis } = await import('../src/infra/redis.js')
    const { simulateRelayRoute } = await import('../src/modules/relay/relay_ops_simulation.js')
    const { accountInventory } = await import('../src/modules/relay/relay_ops_service.js')
    redis.client = client
    redis.isConnected = true
    const keyId = 'ops-test-key'
    const acct = 'ops-fixture'
    const model = 'gpt-6.3-astra'
    await client.hset(RedisKeys.apiKey.byId(keyId), {
      id: keyId,
      name: 'fixture',
      isActive: 'true',
      permissions: '["openai"]',
      openaiAccountId: `responses:${acct}`,
    })
    await client.hset(RedisKeys.accounts.openaiResponses(acct), {
      name: 'Test',
      id: acct,
      isActive: 'true',
      schedulable: 'true',
      maxConcurrentTasks: '2',
      apiKey: 'NEVER_RETURN',
      supportedModels: JSON.stringify({ [model]: 'upstream-alias' }),
    })
    const before = await client.dbsize()
    const snapshot = await client.dump(RedisKeys.accounts.openaiResponses(acct))
    const result = await simulateRelayRoute({ keyId, format: 'openai-responses', model })
    expect(result.state).toBe('ready')
    expect(result.chosen.id).toBe(acct)
    expect(result.chosen.availableSlots).toBe(2)
    expect(JSON.stringify(result)).not.toContain('NEVER_RETURN')
    const capacity = await accountInventory()
    expect(capacity.accounts).toEqual(expect.arrayContaining([expect.objectContaining({ id: acct, slots: 2 })]))
    expect(JSON.stringify(capacity)).not.toContain('NEVER_RETURN')
    expect(await client.dbsize()).toBe(before)
    expect(await client.dump(RedisKeys.accounts.openaiResponses(acct))).toEqual(snapshot)
    redis.client = null
    redis.isConnected = false
  })
  test('admin HTTP contracts read health, limit records and validate settings', async () => {
    const { redis } = await import('../src/infra/redis.js')
    const { router } = await import('../src/modules/relay/relay_ops_routes.js')
    const app = express()
    app.use(express.json())
    app.use('/admin/relay-ops', router)
    redis.client = client
    redis.isConnected = true
    try {
      const session = randomBytes(32).toString('hex')
      await redis.setSession(session, { username: 'fixture', loginTime: new Date().toISOString() }, 3600)
      const auth = { authorization: `Bearer ${session}` }
      const endpoint = '/admin/relay-ops'
      expect((await request(app).get(`${endpoint}/health`)).status).toBe(401)
      const health = await request(app).get(`${endpoint}/health`).set(auth).query({ range: '1h', group: 'model' })
      expect(health.body).toMatchObject({ code: 200, data: { range: '1h', group: 'model', rows: expect.any(Array) } })
      const settings = { webhook: false, minRequests: 40, minSuccess: 96, firstP95: 14000 }
      const saved = await request(app).put(`${endpoint}/settings`).set(auth).send(settings)
      expect(saved.body.data).toEqual(settings)
      const invalid = await request(app)
        .put(`${endpoint}/settings`)
        .set(auth)
        .send({ ...settings, minSuccess: 200 })
      expect(invalid.body.code).toBe(400)
      const read = await request(app).get(`${endpoint}/settings`).set(auth)
      expect(read.body.data).toEqual(settings)
      const records = await request(app).get(`${endpoint}/records`).set(auth).query({ kind: 'changes' })
      expect(records.body.code).toBe(200)
      expect(records.body.data.rows.length).toBeLessThanOrEqual(LIMITS.relayOps.eventsPerPage)
      const checks = await request(app).get(`${endpoint}/checks`).set(auth)
      expect(checks.body).toMatchObject({ code: 200, data: { checks: [] } })
    } finally {
      redis.client = null
      redis.isConnected = false
    }
  })
})
