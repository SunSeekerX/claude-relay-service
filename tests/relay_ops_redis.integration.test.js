import { expect, describe, test, beforeAll, afterAll } from '@jest/globals'
import Redis from 'ioredis'
import express from 'express'
import request from 'supertest'
import { randomUUID } from 'node:crypto'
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
  afterAll(() => client?.disconnect())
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
        firstChecked: 12,
        output: 1200,
        tps: 50,
      })
      const remaining = await client.ttl(keys.bucket(name, slot))
      expect(remaining).toBeGreaterThan(ttl - 10)
      expect(remaining).toBeLessThanOrEqual(ttl + step / 1000 + 1)
    }
  })
  test('threshold changes reset only latency counters and detail links follow actual retention', async () => {
    const buf = createOpsBuffer()
    const record = { model: 'threshold', status: 200, terminal: 'response.completed', stream: true, hasUsage: true }
    const flush = async (limit, ms) => {
      buf.setFirstLimit(limit)
      buf.observe({ ...record, firstTokenMs: ms })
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
      const session = randomUUID()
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
