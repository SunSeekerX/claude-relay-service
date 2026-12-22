import { buildTokenUsagePayload } from '../src/modules/relay/relay_request_detail_helper.js'
import { afterAll, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { runWithRelayRoute } from '../src/modules/relay/relay_route_context.js'

const groups = { legacy: 10, a: 2, b: 3, free: 0 }
const recordGroupUsageCost = jest.fn()
const getGroup = jest.fn(async (id) => ({ id, rateMultiplier: groups[id] }))
await jest.unstable_mockModule('../src/modules/relay/relay_request_detail_service.js', () => ({
  requestDetailService: {},
}))
await jest.unstable_mockModule('../src/modules/pricing/pricing_model_service.js', () => ({
  modelService: { getAllModels: () => [] },
}))
await jest.unstable_mockModule('../src/modules/pricing/pricing_cost_calculator.js', () => ({
  CostCalculator: class {
    static calculateCost() {
      return {
        costs: { input: 2, output: 1, total: 3 },
        pricing: { input: 2, output: 8 },
        debug: { pricingSource: 'fixture' },
      }
    }
  },
}))
await jest.unstable_mockModule('../src/modules/pricing/pricing_cost_rank_service.js', () => ({ costRankService: {} }))
await jest.unstable_mockModule('../src/modules/pricing/pricing_grok_media_overlay_service.js', () => ({
  grokMediaPricingOverlayService: {},
}))
await jest.unstable_mockModule('../src/infra/redis.js', () => ({
  redis: { getApiKey: async () => ({ claudeAccountId: 'group:legacy', serviceRates: '{"claude":4}' }) },
}))
await jest.unstable_mockModule('../src/modules/payment/payment_service_rates_service.js', () => ({
  serviceRatesService: { getServiceRate: async () => 5, getService: () => 'claude' },
}))
await jest.unstable_mockModule('../src/modules/account/account_group_service.js', () => ({
  accountGroupService: { getGroup },
}))
await jest.unstable_mockModule('../src/modules/account/account_group_policy.js', () => ({
  collectExclusiveMemberIds: async () => new Set(),
  getGroupSchedulingSnapshot: async () => null,
  extractBoundGroupIdForAccountType: () => 'legacy',
  extractBoundGroupIdForService: () => 'legacy',
  recordGroupUsageCost,
}))
await jest.unstable_mockModule('../src/common/logger.js', () => ({
  logger: Object.fromEntries(
    ['warn', 'error', 'debug', 'info', 'api', 'success', 'security', 'database'].map((name) => [name, jest.fn()]),
  ),
}))
jest.useFakeTimers()
const { apiKeyService } = await import('../src/modules/apikey/apikey_service.js')
afterAll(() => {
  jest.clearAllTimers()
  jest.useRealTimers()
})
beforeEach(() => {
  getGroup.mockClear()
  recordGroupUsageCost.mockClear()
})
const key = (binding) => ({ id: 'key1', _relayRoute: { code: binding, provider: 'claude', binding } })

describe('actual selected entry owns group multiplier and usage', () => {
  test('different named groups use their own multiplier, same original Key rate', async () => {
    const [a, b] = await Promise.all([
      runWithRelayRoute(key('group:a'), () => apiKeyService.calculateRatedCost('key1', 'claude', 1, 'claude-official')),
      runWithRelayRoute(key('group:b'), () => apiKeyService.calculateRatedCost('key1', 'claude', 1, 'claude-official')),
    ])
    expect(a).toBe(40)
    expect(b).toBe(60)
  })

  test('single-account entries do not inherit an old bound group and zero group rates survive', async () => {
    expect(
      await runWithRelayRoute(key('account1'), () =>
        apiKeyService.calculateRatedCost('key1', 'claude', 1, 'claude-official'),
      ),
    ).toBe(20)
    expect(
      await runWithRelayRoute(key('group:free'), () =>
        apiKeyService.calculateRatedCost('key1', 'claude', 1, 'claude-official'),
      ),
    ).toBe(0)
    expect(await apiKeyService.calculateRatedCost('key1', 'claude', 1, 'claude-official')).toBe(200)
  })

  test('usage records retain bounded financial evidence independently of request-detail capture', async () => {
    const { redis } = await import('../src/infra/redis.js')
    for (const name of [
      'incrementDailyCost',
      'incrementTokenUsage',
      'setApiKeyWithLastUsedIndex',
      'touchApiKeyLastUsed',
      'addUsageRecord',
    ]) {
      redis[name] = jest.fn().mockResolvedValue(true)
    }
    const capture = jest.spyOn(apiKeyService, '_captureRequestDetail').mockResolvedValue({ captured: false })
    await apiKeyService.recordUsage(
      'key1',
      {
        input_tokens: 20,
        output_tokens: 5,
        cache_read_input_tokens: 80,
        _upstreamUsage: { input_tokens: 100, output_tokens: 5, input_tokens_details: { cached_tokens: 80 } },
      },
      'gpt-fixture',
      null,
      'openai',
      'flex',
      { requestId: 'audited-request', protocolTerminal: 'response.completed' },
    )
    expect(redis.addUsageRecord).toHaveBeenCalledTimes(1)
    expect(redis.addUsageRecord.mock.calls[0][1].billingAudit).toMatchObject({
      upstreamUsage: { input_tokens: 100, output_tokens: 5 },
      pricingSnapshot: { input: 2, output: 8 },
      protocolTerminal: 'response.completed',
    })
    expect(JSON.stringify(redis.addUsageRecord.mock.calls[0][1].billingAudit)).not.toContain('requestBody')
    await apiKeyService.recordUsage(
      'key1',
      buildTokenUsagePayload({ inputTokens: 8, outputTokens: 4 }),
      'gpt-fixture',
      null,
      'openai-responses',
      null,
      { requestId: 'estimated', tokenCountEstimate: true, tokenCountEstimateMethod: 'char-heuristic' },
    )
    expect(redis.addUsageRecord.mock.calls[1][1]).toMatchObject({
      tokenCountEstimate: true,
      billingAudit: {
        upstreamUsage: null,
        estimatedUsage: { method: 'char-heuristic', input_tokens: 8, output_tokens: 4 },
      },
    })
    capture.mockRestore()
  })

  test('explicit request metadata preserves the group across deferred billing', async () => {
    expect(await apiKeyService.calculateRatedCost('key1', 'claude', 1, 'claude-official', { groupId: 'b' })).toBe(60)
    await apiKeyService._recordBoundGroupCost('key1', 7, 'claude-official', null, { groupId: 'b' })
    expect(recordGroupUsageCost).toHaveBeenCalledWith('b', 7)
    recordGroupUsageCost.mockClear()
    await apiKeyService._recordBoundGroupCost('key1', 7, 'claude-official', null, { groupId: null })
    expect(recordGroupUsageCost).not.toHaveBeenCalled()
  })
})

test('Claude thinking subset reaches actual billing as eight output tokens rather than fourteen', async () => {
  const { redis } = await import('../src/infra/redis.js')
  for (const name of [
    'incrementDailyCost',
    'incrementTokenUsage',
    'setApiKeyWithLastUsedIndex',
    'touchApiKeyLastUsed',
    'addUsageRecord',
  ]) {
    redis[name] = jest.fn().mockResolvedValue(true)
  }
  const { CostCalculator } = await import('../src/modules/pricing/pricing_cost_calculator.js')
  const calculate = jest.spyOn(CostCalculator, 'calculateCost')
  const capture = jest.spyOn(apiKeyService, '_captureRequestDetail').mockResolvedValue({ captured: false })
  try {
    const rawUsage = { input_tokens: 13, output_tokens: 8, output_tokens_details: { thinking_tokens: 6 } }
    await apiKeyService.recordUsage(
      'key1',
      buildTokenUsagePayload({ inputTokens: 13, outputTokens: 8, rawUsage }),
      'claude-fixture',
      null,
      'claude-official',
    )
    expect(calculate).toHaveBeenCalled()
    expect(calculate.mock.calls[0][0].output_tokens).toBe(8)
    expect(redis.addUsageRecord).toHaveBeenCalledTimes(1)
    expect(redis.addUsageRecord.mock.calls[0][1].billingAudit.upstreamUsage.output_tokens_details).toEqual({
      thinking_tokens: 6,
    })
  } finally {
    calculate.mockRestore()
    capture.mockRestore()
  }
})
