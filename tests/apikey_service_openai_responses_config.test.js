import { jest } from '@jest/globals'
import { redis } from '../src/infra/redis.js'
import { serviceRatesService } from '../src/modules/payment/payment_service_rates_service.js'
import { requestDetailService } from '../src/modules/relay/relay_request_detail_service.js'
import { CostCalculator } from '../src/modules/pricing/pricing_cost_calculator.js'
import { apiKeyService } from '../src/modules/apikey/apikey_service.js'
import { apiKeyIndexService } from '../src/modules/apikey/apikey_index_service.js'
import { costRankService } from '../src/modules/pricing/pricing_cost_rank_service.js'
import { RedisLua } from '../src/infra/redis_lua.js'

// 捕获挂到 MULTI 上的 hset：generateApiKey/updateApiKey 现在用 getClientSafe().multi() 原子写 hash + 索引
const mockMultiHsetCalls = []
const mockMulti = {
  eval: jest.fn(),
  hset: (...args) => {
    mockMultiHsetCalls.push(args)
    return mockMulti
  },
  hdel: () => mockMulti,
  expire: () => mockMulti,
  zadd: () => mockMulti,
  zrem: () => mockMulti,
  sadd: () => mockMulti,
  srem: () => mockMulti,
  del: () => mockMulti,
  exec: () => Promise.resolve([])
}

for (const method of [
  'getApiKey',
  'incrementTokenUsage',
  'incrementDailyCost',
  'incrementAccountUsage',
  'addUsageRecord',
  'touchApiKeyLastUsed',
]) {
  jest.spyOn(redis, method).mockResolvedValue(true)
}
const watched = {
  connect: jest.fn(),
  watch: jest.fn(),
  disconnect: jest.fn(),
  hgetall: redis.getApiKey,
  multi: () => mockMulti,
}
jest.spyOn(redis, 'getClientSafe').mockReturnValue({ multi: watched.multi, duplicate: () => watched })
jest.spyOn(apiKeyIndexService, 'addToIndex').mockResolvedValue()
jest.spyOn(apiKeyIndexService, 'updateIndex').mockResolvedValue([])
jest.spyOn(costRankService, 'addKeyToIndexes').mockResolvedValue()
jest.spyOn(serviceRatesService, 'getService').mockReturnValue('claude')
jest.spyOn(serviceRatesService, 'getServiceRate').mockResolvedValue(1)
jest.spyOn(requestDetailService, 'captureRequestDetail').mockResolvedValue({ captured: true })
jest.spyOn(CostCalculator, 'calculateCost')
afterAll(() => jest.restoreAllMocks())

describe('apiKeyService openai responses config', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockMultiHsetCalls.length = 0
    redis.getApiKey.mockResolvedValue({
      id: 'key-1',
      name: 'Key',
      serviceRates: '{}'
    })
  })

  test('generateApiKey stores default toggle values', async () => {
    const result = await apiKeyService.generateApiKey({ name: 'Test Key' })
    // hash 写入走原子 MULTI：取 multi.hset(`apikey:{id}`, keyData) 的 keyData
    const storedKeyData = mockMultiHsetCalls.find(
      (c) => typeof c[0] === 'string' && c[0].startsWith('apikey:') && typeof c[1] === 'object'
    )[1]

    expect(storedKeyData.enableOpenAIResponsesCodexAdaptation).toBe('true')
    expect(storedKeyData.enableOpenAIResponsesPayloadRules).toBe('false')
    expect(storedKeyData.openaiResponsesPayloadRules).toBe('[]')

    expect(result.enableOpenAIResponsesCodexAdaptation).toBe(true)
    expect(result.enableOpenAIResponsesPayloadRules).toBe(false)
    expect(result.openaiResponsesPayloadRules).toEqual([])
  })

  test('updateApiKey serializes toggle and payload rule fields', async () => {
    redis.getApiKey.mockResolvedValue({
      id: 'key-1',
      apiKey: 'hashed-key',
      name: 'Old Key',
      isActive: 'true',
      tags: '[]'
    })

    await apiKeyService.updateApiKey('key-1', {
      enableOpenAIResponsesCodexAdaptation: false,
      enableOpenAIResponsesPayloadRules: true,
      openaiResponsesPayloadRules: [{ path: 'model', valueType: 'string', value: 'gpt-5' }]
    })

    const [script, size, ...args] = mockMulti.eval.mock.calls[0]
    expect(script).toBe(RedisLua.apiKey.updateWithHistory)
    const [, , ...fields] = JSON.parse(args[size]).find(([command]) => command === 'hset')
    const storedKeyData = {}
    for (let i = 0; i < fields.length; i += 2) {
      storedKeyData[fields[i]] = fields[i + 1]
    }
    expect(storedKeyData.enableOpenAIResponsesCodexAdaptation).toBe('false')
    expect(storedKeyData.enableOpenAIResponsesPayloadRules).toBe('true')
    expect(storedKeyData.openaiResponsesPayloadRules).toBe(
      JSON.stringify([{ path: 'model', valueType: 'string', value: 'gpt-5' }])
    )
  })

  test('getApiKeyById returns parsed toggle and rule values', async () => {
    redis.getApiKey.mockResolvedValue({
      id: 'key-1',
      name: 'Key',
      apiKey: 'hashed-key',
      tokenLimit: '0',
      isActive: 'true',
      createdAt: '2025-01-01T00:00:00.000Z',
      lastUsedAt: '',
      expiresAt: '',
      userId: '',
      userUsername: '',
      createdBy: 'admin',
      permissions: '[]',
      dailyCostLimit: '0',
      totalCostLimit: '0',
      claudeAccountId: '',
      claudeConsoleAccountId: '',
      geminiAccountId: '',
      openaiAccountId: '',
      bedrockAccountId: '',
      droidAccountId: '',
      azureOpenaiAccountId: '',
      ccrAccountId: '',
      enableOpenAIResponsesCodexAdaptation: 'false',
      enableOpenAIResponsesPayloadRules: 'true',
      openaiResponsesPayloadRules: JSON.stringify([
        { path: 'model', valueType: 'string', value: 'gpt-5' }
      ])
    })

    const result = await apiKeyService.getApiKeyById('key-1')

    expect(result.enableOpenAIResponsesCodexAdaptation).toBe(false)
    expect(result.enableOpenAIResponsesPayloadRules).toBe(true)
    expect(result.openaiResponsesPayloadRules).toEqual([
      { path: 'model', valueType: 'string', value: 'gpt-5' }
    ])
  })

  test('recordUsageWithDetails uses CostCalculator unknown fallback for missing model pricing', async () => {
    CostCalculator.calculateCost.mockReturnValue({
      costs: {
        input: 0.051618,
        output: 0.000765,
        cacheCreate: 0,
        cacheWrite: 0,
        cacheRead: 0.0006144,
        total: 0.0529974
      },
      debug: {
        usedFallbackPricing: true,
        pricingSource: 'unknown-fallback',
        isLongContextRequest: false
      },
      usingDynamicPricing: false
    })

    const result = await apiKeyService.recordUsageWithDetails(
      'key-1',
      {
        input_tokens: 17206,
        output_tokens: 51,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 2048
      },
      'mimo-v2.5-pro',
      'acct-1',
      'claude-console',
      {
        requestId: 'req-1',
        endpoint: '/api/v1/messages',
        method: 'POST',
        statusCode: 200
      }
    )

    expect(CostCalculator.calculateCost).toHaveBeenCalledWith(
      {
        input_tokens: 17206,
        output_tokens: 51,
        completion_tokens: 51,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 2048,
      },
      'mimo-v2.5-pro',
      null,
      expect.any(Number),
      undefined,
    )
    expect(result.realCost).toBeCloseTo(0.0529974, 10)
    expect(result.ratedCost).toBeCloseTo(0.0529974, 10)
    expect(redis.incrementDailyCost.mock.calls[0][0]).toBe('key-1')
    expect(redis.incrementDailyCost.mock.calls[0][1]).toBeCloseTo(0.0529974, 10)
    expect(redis.incrementDailyCost.mock.calls[0][2]).toBeCloseTo(0.0529974, 10)
    expect(redis.addUsageRecord).toHaveBeenCalledWith(
      'key-1',
      expect.objectContaining({
        model: 'mimo-v2.5-pro',
        cost: 0.052997,
        realCost: 0.052997,
        usedFallbackPricing: true,
        pricingSource: 'unknown-fallback',
        costBreakdown: expect.objectContaining({
          input: 0.051618,
          output: 0.000765,
          cacheRead: 0.0006144,
          total: 0.0529974
        })
      })
    )
    expect(requestDetailService.captureRequestDetail).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: 'req-1',
        model: 'mimo-v2.5-pro',
        cost: 0.052997,
        realCost: 0.052997,
        usedFallbackPricing: true,
        pricingSource: 'unknown-fallback'
      })
    )
  })
})
