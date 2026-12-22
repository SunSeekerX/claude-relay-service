import { afterEach, beforeEach, expect, jest, test } from '@jest/globals'
import { LIMITS } from '../src/infra/redis_key.js'
import { aggregateHealth, createOpsBuffer, opsBuffer, requestSample } from '../src/modules/relay/relay_ops_metrics.js'
import { billingFindings } from '../src/modules/relay/relay_ops_billing.js'
const price = { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 }
let account, check, pending, oldPrices
const inspect = jest.fn()
const save = jest.fn()
const notify = jest.fn()
const redis = {
  getAccountModelState: jest.fn(async () => account),
  getAccountModelObservation: jest.fn(async () => ({ concurrency: 1 })),
  getRelayRoute: jest.fn(async () => ({
    code: 'client',
    name: '入口',
    provider: 'openai',
    formats: ['openai-responses'],
    isActive: true,
    binding: 'responses:fixture',
    modelMode: 'mapped-only',
    modelMapping: { alias: 'gpt-6.3-astra' },
  })),
  getApiKey: jest.fn(async () => ({
    id: 'key',
    name: 'Example',
    permissions: '["openai"]',
    isActive: 'true',
    relayRouting: JSON.stringify({ allowedRoutes: ['client'], defaults: { 'openai-responses': 'client' } }),
  })),
  getRelayChecks: async () => (check ? [{ key: 'openai-responses:fixture', ...check }] : []),
  getRelayPending: async () => pending,
  setRelayCheck: async (k, value) => {
    check = value
    return 1
  },
  setRelayPending: async (k, value) => {
    pending = value
  },
  clearRelayPending: async () => {
    pending = null
  },
  finishRelayCheck: async (k, v, value) => {
    check = value
  },
  replaceRelayPrices: async (next) => {
    const old = oldPrices
    oldPrices = next
    return old
  },
  recordAccountModelCatalog: save,
}
const logger = new Proxy({}, { get: () => jest.fn() })
jest.unstable_mockModule('../src/common/logger.js', () => ({ logger }))
jest.unstable_mockModule('../src/infra/redis.js', () => ({ redis }))
jest.unstable_mockModule('../src/modules/webhook/webhook_alert_service.js', () => ({ notifySystemError: notify }))
jest.unstable_mockModule('../src/modules/relay/relay_unified_openai_scheduler.js', () => ({
  unifiedOpenAIScheduler: { _isOpenAIModelSupported: () => true },
}))
jest.unstable_mockModule('../src/modules/pricing/pricing_model_service.js', () => ({
  modelService: { getInternalBillingModel: () => null, getAllModels: () => [{ id: 'example' }, { id: 'unpriced' }] },
}))
jest.unstable_mockModule('../src/modules/account/account_openai_responses_service.js', () => ({
  openaiResponsesAccountService: { getAccount: async () => account },
}))
jest.unstable_mockModule('axios', () => ({ default: { get: inspect, create: () => ({}) } }))
jest.unstable_mockModule('../src/modules/proxy/proxy_resolver.js', () => ({
  proxyResolver: { resolveAgent: () => ({}), report: jest.fn() },
}))
const catalog = await import('../src/modules/relay/relay_ops_catalog.js')
const { pricingService } = await import('../src/modules/pricing/pricing_service.js')
const { simulateRelayRoute } = await import('../src/modules/relay/relay_ops_simulation.js')
const { evaluateHealth, loadOpsFeed } = await import('../src/modules/relay/relay_ops_service.js')
const args = { type: 'openai-responses', id: 'fixture' }
beforeEach(() => {
  account = {
    id: 'fixture',
    name: 'Provider A',
    baseApi: 'https://example.invalid/v1',
    apiKey: 'fixture-secret',
    maxConcurrentTasks: 2,
    isActive: 'true',
    schedulable: 'true',
    modelCatalog: JSON.stringify({
      models: ['old'],
      succeededAt: '2026-10-01T00:00:00Z',
      attemptedAt: '2026-10-01T00:00:00Z',
    }),
  }
  oldPrices = null
  check = null
  pending = null
  pricingService.pricingData = { example: { ...price } }
  jest.clearAllMocks()
  opsBuffer.drain()
})

test('separates post-output unmetered failures without duplicating incidents or polluting other models', async () => {
  const buf = createOpsBuffer()
  const base = {
    model: 'sol',
    platform: 'openai-responses',
    status: 200,
    relayStatus: 502,
    stream: true,
    terminal: 'response.failed',
    code: 'stream_timeout',
    firstTokenMs: 0,
    hasUsage: false,
  }
  buf.observe({ ...base, requestId: 'req-a', upstreamRequestId: 'http-a', upstreamResponseId: 'resp_a' })
  buf.observe({ ...base, firstTokenMs: null })
  buf.observe({ ...base, model: 'other', hasUsage: true })
  const { buckets, feeds } = buf.drain()
  expect(feeds.incidents).toHaveLength(3)
  const rows = [...buckets.values()].flatMap((row) => [...row])
  const health = aggregateHealth([{ slot: 0, rows }], 60000, { group: 'model' })
  expect(health.total).toMatchObject({ broken: 3, unmeteredFailures: 1 })
  expect(health.rows.find((row) => row.model === 'sol')).toMatchObject({ broken: 2, unmeteredFailures: 1 })
  redis.getRelayOpsFeed = async () => feeds.incidents
  redis.getRelayOpsDetailIds = async () => new Set(['req-a'])
  for (const search of ['resp_a', 'http-a']) {
    const feed = await loadOpsFeed({ category: 'unmetered', search })
    expect(feed.total).toBe(1)
    expect(feed.rows[0]).toMatchObject({ requestId: 'req-a', hasDetail: true, unmeteredFailure: true })
  }
})
afterEach(() => jest.restoreAllMocks())

test('separates HTTP, terminal failure, client abort, missing usage and latency buckets', () => {
  const buf = createOpsBuffer()
  const item = {
    model: 'm',
    account: 'a',
    platform: 'p',
    route: 'r',
    status: 200,
    hasUsage: true,
    terminal: 'response.completed',
    stream: true,
    outputTokens: 20,
    firstTokenMs: 100,
    durationMs: 1100,
    body: 'PRIVATE',
    prompt: 'PRIVATE',
  }
  buf.observe(item)
  buf.observe({ ...item, relayStatus: 502, firstTokenMs: 5000, terminal: 'response.failed' })
  buf.observe({ ...item, disconnected: true })
  buf.observe({ ...item, status: 429 })
  buf.observe({ ...item, transport: 'ws', terminal: null })
  expect(requestSample({ ...item, terminal: null, hasUsage: false }).outcome).toBe('unconfirmed')
  const { buckets, feeds } = buf.drain()
  const rows = [...buckets.values()].flatMap((m) => [...m])
  const result = aggregateHealth([{ slot: 0, rows }], 60000, { group: 'account' })
  expect(result.total).toMatchObject({
    total: 5,
    ok: 1,
    broken: 1,
    httpSuccess: 75,
    success: 20,
    limited: 1,
    cancelled: 1,
    unconfirmed: 1,
    tps: 20,
  })
  expect(result.total.firstP95).toBeGreaterThanOrEqual(5000)
  expect(result.total.firstP50).toBeLessThan(120)
  expect(JSON.stringify(feeds)).not.toContain('PRIVATE')
  expect(aggregateHealth([{ slot: 0, rows }], 60000, { model: 'else' }).total.total).toBe(0)
  expect(requestSample({ ...item, model: 'sk-secret' }).model).toBe('未识别')
})
test('limits series and sample memory without losing aggregate request counts', () => {
  const buf = createOpsBuffer()
  for (let i = 0; i < 600; i++) {
    buf.observe({ model: String(i), status: 400 })
  }
  const { buckets, feeds } = buf.drain()
  expect([...buckets.values()][0].size).toBeLessThanOrEqual(LIMITS.relayOps.minute + 1)
  expect(feeds.samples).toHaveLength(LIMITS.relayOps.pending)
  expect([...buckets.values()].flatMap((m) => [...m.values()]).reduce((n, r) => n + r.total, 0)).toBe(600)
})
test('snapshot audit separates upstream cost and avoids false positives on free credits', () => {
  const row = {
    totalTokens: 1000,
    inputTokens: 1000,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
    billingAudit: {
      pricingSource: 'dynamic',
      pricingSnapshot: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
      baseCost: 0.001,
      realCost: 0.001,
      ratedCost: 0,
    },
  }
  expect(billingFindings(row)).toEqual([])
  row.billingAudit.baseCost = 0
  row.billingAudit.pricingSource = 'unknown-fallback'
  expect(billingFindings(row)).toEqual(
    expect.arrayContaining([
      expect.stringContaining('兜底'),
      expect.stringContaining('为零'),
      expect.stringContaining('复算'),
    ]),
  )
  row.billingAudit.upstreamUsage = { input_tokens: 1, input_tokens_details: { cached_tokens: 3 } }
  expect(billingFindings(row).join()).toContain('缓存分桶')
})
test('length audit includes cache reads and does not flag unpriced or flat Claude thresholds', () => {
  const row = {
    model: 'grok-4.7',
    inputTokens: 199000,
    cacheReadTokens: 1001,
    cacheCreateTokens: 0,
    isLongContext: false,
    billingAudit: { baseCost: 1, ratedCost: 1 },
  }
  expect(billingFindings(row).join()).toContain('长上下文')
  expect(billingFindings({ ...row, cacheReadTokens: 1000 })).toEqual([])
  expect(billingFindings({ ...row, model: 'claude-sonnet-4-6' })).toEqual([])
})
test('health alerts require samples, merge repeated problems and emit one recovery', async () => {
  const setting = { webhook: true, minRequests: 3, minSuccess: 95, firstP95: 1500 }
  const row = { model: 'health', upstream: 3, upstreamOk: 2, total: 3 }
  for (const r of [{ ...row, upstream: 1 }, row, row, { ...row, upstreamOk: 3 }]) {
    await evaluateHealth([r], setting)
  }
  expect(notify).toHaveBeenCalledTimes(2)
  expect(opsBuffer.drain().feeds.incidents.map((e) => e.recovered)).toEqual([false, true])
})
const complete = {
  model: 'gpt-6.2-sol',
  stream: true,
  status: 200,
  relayStatus: 200,
  terminal: 'response.completed',
  hasUsage: true,
  timings: { upstreamAttempts: 1 },
}
test('waits for valid post-body samples before clearing a latency warning', async () => {
  const settings = { webhook: true, minRequests: 3, minSuccess: 95, firstP95: 1500 }
  const row = { model: 'latency-recovery', total: 6, upstream: 6, upstreamOk: 6, firstLimit: 1500 }
  await evaluateHealth([{ ...row, firstOver: 2, firstChecked: 4 }], settings)
  await evaluateHealth([{ ...row, firstOver: 0, firstChecked: 2 }], settings)
  expect(notify).toHaveBeenCalledTimes(1)
  await evaluateHealth([{ ...row, firstOver: 0, firstChecked: 3 }], settings)
  expect(opsBuffer.drain().feeds.incidents.map((event) => event.recovered)).toEqual([false, true])
})
const healthRows = (buf, settings) => {
  const { buckets } = buf.drain()
  return aggregateHealth(
    [...buckets].map(([slot, rows]) => ({ slot, rows })),
    60000,
    {},
    settings,
  )
}
const timedSample = (firstTokenMs, bodyReadMs = 0) => ({
  ...complete,
  firstTokenMs,
  timings: { upstreamAttempts: 1, bodyReadMs, afterBodyFirstTokenMs: firstTokenMs - bodyReadMs },
})
test('slow uploads remain diagnosable without raising a model alert or mixing historical timings', () => {
  const buf = createOpsBuffer()
  for (let i = 0; i < 10; i++) {
    buf.observe(timedSample(21657, 17077))
  }
  const values = healthRows(buf).total
  expect(values).toMatchObject({
    afterBodyP95: 4580,
    firstP95: 21657,
    firstChecked: 10,
    firstOver: 0,
    slowUpload: 10,
    health: 'ok',
  })
  expect(requestSample(timedSample(21657, 17077)).reason).toContain('接收与解压')
  const events = createOpsBuffer()
  events.observe({ ...complete, firstTokenMs: 99000 })
  expect(healthRows(events).total).toMatchObject({ firstChecked: 0, afterBodyP95: null })
  const ws = requestSample({ transport: 'ws', firstTokenMs: 27 })
  expect(ws.timings.afterBodyFirstTokenMs).toBe(27)
})
test('identifies a timing gap rather than blaming the longest known upstream segment', () => {
  const entry = requestSample({
    ...complete,
    firstTokenMs: 47039,
    timings: {
      authenticationMs: 4,
      schedulingMs: 3,
      localPreparationMs: 7,
      upstreamHeadersMs: 9307,
      firstContentWaitMs: 8375,
    },
  })
  expect(entry.timings.unattributedFirstMs).toBe(29343)
  expect(entry.reason).toContain('未记录')
})
test.each([
  [10, 14216],
  [11, 14913],
  [10, 15000],
])('does not alert on %i samples peaking at %i ms', async (n, max) => {
  const buf = createOpsBuffer()
  for (let i = 0; i < n; i++) {
    buf.observe(timedSample(i ? 6000 : max))
  }
  const { rows, total } = healthRows(buf)
  expect(total).toMatchObject({ firstP95: max, firstChecked: n, firstOver: 0, health: 'ok' })
  await evaluateHealth(rows, { minRequests: 10, firstP95: 15000, minSuccess: 95, webhook: true })
  expect(notify).not.toHaveBeenCalled()
})
test('exact threshold across batches uses nearest rank including ties and waits for a new limit', () => {
  const buf = createOpsBuffer()
  for (let i = 0; i < 20; i++) {
    buf.observe(timedSample(i ? 15000 : 15001))
  }
  const one = buf.drain()
  buf.observe(timedSample(15001))
  const two = buf.drain()
  const merged = [one, two].flatMap(({ buckets }) => [...buckets].map(([slot, rows]) => ({ slot, rows })))
  expect(aggregateHealth(merged.slice(0, 1), 60000).total).toMatchObject({ health: 'ok', firstOver: 1 })
  expect(aggregateHealth(merged, 60000).total).toMatchObject({ health: 'slow', firstChecked: 21, firstOver: 2 })
  const next = { minRequests: 10, minSuccess: 95, firstP95: 350 }
  expect(aggregateHealth(merged, 60000, {}, next).total).toMatchObject({ firstChecked: 0, firstOver: 0 })
  buf.setFirstLimit(350)
  for (let i = 0; i < 10; i++) {
    buf.observe(timedSample(351))
  }
  expect(healthRows(buf, next).rows[0]).toMatchObject({ firstOver: 10, health: 'slow' })
})
test('client outcome, admission, real upstream errors and disconnects are independent', () => {
  const buf = createOpsBuffer()
  for (let i = 0; i < 12; i++) {
    buf.observe(complete)
  }
  buf.observe({ stream: true, status: 499, disconnected: true, timings: { upstreamAttempts: 1 } })
  buf.observe({ status: 402, errorBody: { error: { code: 'total_cost_limit_exceeded' } } })
  const rejected = { status: 400, relayStatus: 400, stream: true, timings: { upstreamAttempts: 1 } }
  buf.observe({ ...rejected, errorBody: { error: { code: 'invalid_request_error', message: '当前版本低于最低要求' } } })
  buf.observe({ ...rejected, code: 'invalid_parameter' })
  const { total } = healthRows(buf)
  expect(total).toMatchObject({
    total: 16,
    upstream: 12,
    upstreamSuccess: 100,
    success: 75,
    cancelled: 1,
    rejected: 1,
    health: 'ok',
  })
  buf.observe({
    ...rejected,
    errorBody: { error: { code: 'invalid_request_error', message: '没有可用的渠道支持该模型 PRIVATE' } },
  })
  buf.observe({ ...rejected, status: 429, relayStatus: 429 })
  buf.observe({ ...complete, disconnected: true })
  for (const disconnected of [false, true]) {
    buf.observe({
      ...complete,
      relayStatus: 502,
      terminal: 'response.failed',
      disconnected,
      code: 'first_response_budget',
    })
  }
  const { buckets, feeds } = buf.drain()
  const combined = aggregateHealth(
    [...buckets].map(([slot, rows]) => ({ slot, rows })),
    60000,
  )
  expect(combined.total).toMatchObject({ upstream: 5, upstreamOk: 1, broken: 2, cancelled: 2, limited: 1, streams: 3 })
  expect(feeds.samples[0].code).toBe('no_available_channel')
  expect(feeds.samples.at(-1).reason).toContain('客户端也已断开')
  expect(JSON.stringify(feeds)).not.toContain('PRIVATE')
})
test('unpriced upstream Ultrafast usage gets a billing incident even when the billed amount is zero', () => {
  expect(
    billingFindings({ totalTokens: 100, billingAudit: { pricingSource: 'ultrafast-unpriced', baseCost: 0 } }),
  ).toEqual([expect.stringContaining('未扣款')])
})
test('route simulation uses read-only snapshots and rejects a disabled candidate', async () => {
  const input = { keyId: 'key', format: 'openai-responses', model: 'alias' }
  const preview = await simulateRelayRoute(input)
  expect(preview).toMatchObject({
    state: 'ready',
    mapped: 'gpt-6.3-astra',
    chosen: { id: 'fixture', availableSlots: 1 },
  })
  expect(JSON.stringify(preview)).not.toContain('fixture-secret')
  const unpriced = await simulateRelayRoute({ ...input, serviceTier: 'ultrafast' })
  expect(unpriced.state).toBe('blocked')
  expect(unpriced.steps.at(-1).detail).toContain('Ultrafast')
  account.schedulable = 'false'
  expect((await simulateRelayRoute(input)).candidates[0].reason).toContain('暂停')
  expect((await simulateRelayRoute({ ...input, model: 'bad' })).state).toBe('blocked')
  expect((await simulateRelayRoute({ ...input, routeCode: 'secret' })).state).toBe('blocked')
  expect(inspect).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
})
test('an incomplete discovery cannot remove models and price changes include old and new prices', async () => {
  expect(catalog.diffCatalog({ models: ['old'] }, { models: ['example'], complete: false }).removed).toEqual([])
  expect(await catalog.inspectPrices()).toMatchObject({ changed: 0, missing: 1 })
  pricingService.pricingData.example.input_cost_per_token = 2e-6
  expect(await catalog.inspectPrices()).toMatchObject({ changed: 1 })
  const events = opsBuffer.drain().feeds.changes
  expect(events[0]).toMatchObject({ before: { input: 1e-6 }, after: { input: 2e-6 } })
})
test('checking a model catalog is opt-in and requires confirmation before applying', async () => {
  inspect.mockResolvedValue({ data: { data: [{ id: 'example' }] } })
  await catalog.runDueChecks()
  expect(inspect).not.toHaveBeenCalled()
  await catalog.configureCheck({ ...args, interval: 6 })
  await catalog.runDueChecks()
  expect(check.error).toBe('')
  expect(pending.counts).toEqual([1, 1, 0])
  expect(save).not.toHaveBeenCalled()
  const changeId = pending.id
  await expect(catalog.decideChange({ ...args, action: 'accept', changeId: 'old' }, 'admin')).rejects.toMatchObject({
    statusCode: 409,
  })
  save.mockImplementationOnce(async (t, id, v) => v)
  await catalog.decideChange({ ...args, action: 'accept', changeId }, 'admin')
  expect(save.mock.calls[0][2].models).toEqual(['example'])
  expect(pending).toBe(null)
})
test('ignoring survives the next identical check and configuration changes invalidate snapshots', async () => {
  inspect.mockResolvedValue({ data: { data: [{ id: 'example' }] } })
  await catalog.configureCheck({ ...args, interval: 1 })
  await catalog.runDueChecks()
  await catalog.decideChange({ ...args, action: 'ignore', changeId: pending.id }, 'admin')
  await catalog.checkNow(args.type, args.id)
  expect(pending.ignored).toBe(true)
  expect((await catalog.listChecks())[0].pending).toBeNull()
  inspect.mockResolvedValue({ data: { data: [{ id: 'different' }] } })
  await catalog.checkNow(args.type, args.id)
  account.baseApi = 'https://new.invalid/v1'
  await expect(catalog.getPendingChange(args.type, args.id, pending.id)).rejects.toMatchObject({ statusCode: 409 })
  expect(save).not.toHaveBeenCalled()
})
