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
const { evaluateHealth } = await import('../src/modules/relay/relay_ops_service.js')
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
  const row = { model: 'health', success: 60, firstP95: 2000, total: 3 }
  for (const r of [{ ...row, total: 1 }, row, row, { ...row, success: 100, firstP95: 500 }]) {
    await evaluateHealth([r], setting)
  }
  expect(notify).toHaveBeenCalledTimes(2)
  expect(opsBuffer.drain().feeds.incidents.map((e) => e.recovered)).toEqual([false, true])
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
