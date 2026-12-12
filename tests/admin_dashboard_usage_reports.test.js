import { jest } from '@jest/globals'
import express from 'express'
import { createServer } from 'node:http'
import { getDateStringInTimezone, getDateInTimezone } from '../src/common/timezone.js'
import { RedisKeys } from '../src/infra/redis_key.js'

const createInstrumentedRedis = () => {
  const strings = new Map()
  const hashes = new Map()
  const sets = new Map()

  const stats = {
    smembersPipelineCalls: 0,
    smembersIndividualCalls: 0,
    emptyMarkerPipelineCalls: 0,
    hgetallChunks: [],
    hgetallRowsRead: 0,
    scanCalls: 0,
    activeHgetallChunks: 0,
    maxConcurrentHgetallChunks: 0,
  }

  const resetStats = () => {
    stats.smembersPipelineCalls = 0
    stats.smembersIndividualCalls = 0
    stats.emptyMarkerPipelineCalls = 0
    stats.hgetallChunks = []
    stats.hgetallRowsRead = 0
    stats.scanCalls = 0
    stats.activeHgetallChunks = 0
    stats.maxConcurrentHgetallChunks = 0
  }

  const resetData = () => {
    strings.clear()
    hashes.clear()
    sets.clear()
    resetStats()
  }

  const seedModelDaily = (dateStr, model, data, { indexed = true } = {}) => {
    const key = RedisKeys.usage.modelDaily(model, dateStr)
    hashes.set(key, { ...data })
    if (indexed) {
      const idxKey = RedisKeys.usage.modelDailyIndex(dateStr)
      if (!sets.has(idxKey)) {
        sets.set(idxKey, new Set())
      }
      sets.get(idxKey).add(model)
    }
  }

  const seedModelHourly = (hourKey, model, data, { indexed = true } = {}) => {
    const key = RedisKeys.usage.modelHourly(model, hourKey)
    hashes.set(key, { ...data })
    if (indexed) {
      const idxKey = RedisKeys.usage.modelHourlyIndex(hourKey)
      if (!sets.has(idxKey)) {
        sets.set(idxKey, new Set())
      }
      sets.get(idxKey).add(model)
    }
  }

  const seedKeyHourly = (hourKey, keyId, data, { indexed = true } = {}) => {
    const key = RedisKeys.usage.hourly(keyId, hourKey)
    hashes.set(key, { ...data })
    if (indexed) {
      const idxKey = RedisKeys.usage.hourlyIndex(hourKey)
      if (!sets.has(idxKey)) {
        sets.set(idxKey, new Set())
      }
      sets.get(idxKey).add(keyId)
    }
  }

  const markEmpty = (indexKey) => {
    strings.set(RedisKeys.emptyMarker(indexKey), '1')
  }

  const client = {
    async smembers(key) {
      stats.smembersIndividualCalls += 1
      return sets.has(key) ? [...sets.get(key)] : []
    },
    async get(key) {
      return strings.has(key) ? strings.get(key) : null
    },
    async setex(key, _ttl, value) {
      strings.set(key, String(value))
      return 'OK'
    },
    async del(key) {
      strings.delete(key)
      sets.delete(key)
      hashes.delete(key)
      return 1
    },
    pipeline() {
      const ops = []
      const api = {
        smembers(key) {
          ops.push(['smembers', key])
          return api
        },
        get(key) {
          ops.push(['get', key])
          return api
        },
        async exec() {
          if (ops.every(([op]) => op === 'smembers')) {
            stats.smembersPipelineCalls += 1
          } else if (ops.every(([op]) => op === 'get')) {
            stats.emptyMarkerPipelineCalls += 1
          }
          return ops.map(([op, key]) => {
            if (op === 'smembers') {
              return [null, sets.has(key) ? [...sets.get(key)] : []]
            }
            if (op === 'get') {
              return [null, strings.has(key) ? strings.get(key) : null]
            }
            return [null, null]
          })
        },
      }
      return api
    },
    multi() {
      const ops = []
      const tx = {
        sadd(key, ...members) {
          ops.push(['sadd', key, members])
          return tx
        },
        expire() {
          return tx
        },
        async exec() {
          for (const [op, key, members] of ops) {
            if (op === 'sadd') {
              if (!sets.has(key)) {
                sets.set(key, new Set())
              }
              for (const m of members) {
                sets.get(key).add(m)
              }
            }
          }
          return ops.map(() => [null, 1])
        },
      }
      return tx
    },
  }

  const redisMock = {
    getClientSafe: () => client,
    getDateInTimezone: (date) => getDateInTimezone(date, 8),
    getDateStringInTimezone: (date) => getDateStringInTimezone(date, 8),
    async scanKeys(pattern) {
      stats.scanCalls += 1
      const regex = new RegExp(
        `^${pattern
          .split('*')
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
          .join('.*')}$`,
      )
      return [...hashes.keys()].filter((key) => regex.test(key))
    },
    async batchHgetallChunked(keys) {
      stats.activeHgetallChunks += 1
      stats.maxConcurrentHgetallChunks = Math.max(stats.maxConcurrentHgetallChunks, stats.activeHgetallChunks)
      stats.hgetallChunks.push(keys.length)
      stats.hgetallRowsRead += keys.length
      // 微异步让并发 chunk 重叠，从而验证并发上限确实生效
      await new Promise((resolve) => setTimeout(resolve, 2))
      try {
        return keys.map((key) => (hashes.has(key) ? { ...hashes.get(key) } : {}))
      } finally {
        stats.activeHgetallChunks -= 1
      }
    },
  }

  return {
    redisMock,
    stats,
    strings,
    sets,
    hashes,
    resetStats,
    resetData,
    seedModelDaily,
    seedModelHourly,
    seedKeyHourly,
    markEmpty,
  }
}

const fake = createInstrumentedRedis()

const calculateCost = jest.fn((usage) => {
  const tokens =
    (usage.input_tokens || 0) +
    (usage.output_tokens || 0) +
    (usage.cache_creation_input_tokens || 0) +
    (usage.cache_read_input_tokens || 0)
  const total = tokens * 0.00001
  return {
    costs: { total },
    formatted: { total: `$${total.toFixed(6)}` },
    pricing: {},
  }
})

const resolveModelStatsCost = jest.fn((stats, model) => {
  if (Number(stats.costedRequests) > 0 || Number(stats.realCostMicro) > 0) {
    return { costs: { total: Number(stats.realCostMicro) / 1000000 }, source: 'recorded' }
  }
  const calc = calculateCost(
    {
      input_tokens: Number(stats.inputTokens),
      output_tokens: Number(stats.outputTokens),
      cache_creation_input_tokens: Number(stats.cacheCreateTokens),
      cache_read_input_tokens: Number(stats.cacheReadTokens),
    },
    model,
  )
  return {
    ...calc,
    source: 'recalculated',
  }
})

const mocks = {
  '../src/infra/redis.js': { redis: fake.redisMock },
  '../src/infra/middleware_auth.js': { authenticateAdmin: (_req, _res, next) => next() },
  '../src/common/logger.js': { logger: new Proxy({}, { get: () => jest.fn() }) },
  '../src/modules/apikey/apikey_service.js': { apiKeyService: {} },
  '../src/modules/pricing/pricing_cost_calculator.js': {
    CostCalculator: {
      calculateCost,
      resolveModelStatsCost,
      formatCost: (value) => `$${Number(value || 0).toFixed(6)}`,
    },
  },
  '../src/modules/pricing/pricing_usage_record_cost.js': { createUsageRecordCostResolver: jest.fn() },
  '../src/modules/pricing/pricing_service.js': { pricingService: {} },
  '../src/modules/account/account_claude_service.js': { claudeAccountService: {} },
  '../src/modules/account/account_claude_console_service.js': { claudeConsoleAccountService: {} },
  '../src/modules/account/account_bedrock_service.js': { bedrockAccountService: {} },
  '../src/modules/account/account_ccr_service.js': { ccrAccountService: {} },
  '../src/modules/account/account_gemini_service.js': {},
  '../src/modules/account/account_gemini_api_service.js': { geminiApiAccountService: {} },
  '../src/modules/account/account_openai_service.js': {},
  '../src/modules/account/account_openai_responses_service.js': { openaiResponsesAccountService: {} },
  '../src/modules/account/account_azure_openai_service.js': {},
  '../src/modules/account/account_droid_service.js': { droidAccountService: {} },
  '../src/modules/account/account_grok_service.js': { grokAccountService: {} },
  '../src/modules/relay/relay_upstream_error_helper.js': {},
}

for (const [name, exportsObj] of Object.entries(mocks)) {
  jest.unstable_mockModule(name, () => exportsObj)
}

const { router: dashboardRouter } = await import('../src/modules/admin/admin_dashboard_routes.js')
const { router: usageStatsRouter } = await import('../src/modules/admin/admin_usage_stats_routes.js')
const { clearUsageIndexScopeCache } = await import('../src/modules/admin/admin_usage_index_service.js')
const { resolveUsageHourRange } = await import('../src/modules/admin/admin_usage_range.js')

const app = express()
app.use('/admin', dashboardRouter)
app.use('/admin', usageStatsRouter)

const requestAdmin = async (path, query = {}) => {
  const server = createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = `http://127.0.0.1:${server.address().port}${path}?${new URLSearchParams(query)}`
    const response = await fetch(url)
    return { status: response.status, body: await response.json(), headers: response.headers }
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

const makeUsage = (requests, inputTokens = requests * 100, outputTokens = requests * 50) => ({
  requests: String(requests),
  inputTokens: String(inputTokens),
  outputTokens: String(outputTokens),
  cacheCreateTokens: '0',
  cacheReadTokens: '0',
  allTokens: String(inputTokens + outputTokens),
})

// 固定系统时间：2026-12-11 16:00:00+08:00 (2026-12-11T08:00:00.000Z)
const FIXED_NOW_MS = Date.parse('2026-12-11T08:00:00.000Z')
let realDate

beforeEach(() => {
  fake.resetData()
  clearUsageIndexScopeCache()
  jest.clearAllMocks()
  realDate = globalThis.Date
  // 使用可控系统时钟（保留 setTimeout 真实异步）
  const MockDate = class extends realDate {
    constructor(...args) {
      if (args.length === 0) {
        super(FIXED_NOW_MS)
      } else {
        super(...args)
      }
    }

    static now() {
      return FIXED_NOW_MS
    }
  }
  globalThis.Date = MockDate
})

afterEach(() => {
  globalThis.Date = realDate
})

describe('P1-1: 按天自定义历史区间与趋势图/模型表一致性', () => {
  beforeEach(() => {
    fake.seedModelDaily('2026-11-29', 'claude-sonnet', makeUsage(2))
    fake.seedModelDaily('2026-11-30', 'claude-sonnet', makeUsage(3))
    fake.seedModelDaily('2026-12-01', 'claude-sonnet', makeUsage(5))
    fake.seedModelDaily('2026-12-02', 'claude-opus', makeUsage(7))
    fake.seedModelDaily('2026-12-03', 'claude-sonnet', makeUsage(11))
    // 最近两天布置明显不同的用量，防止误返回截至今天的数据
    fake.seedModelDaily('2026-12-10', 'gpt-5', makeUsage(100))
    fake.seedModelDaily('2026-12-11', 'gpt-5', makeUsage(200))
  })

  it('历史单日、三日和跨月自定义区间：趋势点数、日期与请求数合计均与同范围模型表一致', async () => {
    const cases = [
      {
        name: '历史单日 12-01',
        startDate: '2026-11-30T16:00:00.000Z', // 2026-12-01 00:00:00+08:00
        endDate: '2026-12-01T15:59:59.999Z', // 2026-12-01 23:59:59.999+08:00
        expectedDates: ['2026-12-01'],
        expectedRequests: 5,
      },
      {
        name: '历史三日 12-01 至 12-03',
        startDate: '2026-11-30T16:00:00.000Z',
        endDate: '2026-12-03T15:59:59.999Z',
        expectedDates: ['2026-12-01', '2026-12-02', '2026-12-03'],
        expectedRequests: 23,
      },
      {
        name: '跨月四日 11-29 至 12-02',
        startDate: '2026-11-28T16:00:00.000Z',
        endDate: '2026-12-02T15:59:59.999Z',
        expectedDates: ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02'],
        expectedRequests: 17,
      },
    ]

    for (const item of cases) {
      const [trendRes, modelRes] = await Promise.all([
        requestAdmin('/admin/usage-trend', {
          granularity: 'day',
          startDate: item.startDate,
          endDate: item.endDate,
        }),
        requestAdmin('/admin/model-stats', {
          period: 'daily',
          granularity: 'day',
          startDate: item.startDate,
          endDate: item.endDate,
          includeMeta: '1',
        }),
      ])

      expect(trendRes.status).toBe(200)
      expect(modelRes.status).toBe(200)

      const trendPoints = trendRes.body.data
      const modelItems = modelRes.body.data.items
      expect(trendPoints.map((p) => p.date)).toEqual(item.expectedDates)
      expect(trendPoints).toHaveLength(item.expectedDates.length)

      const trendTotalRequests = trendPoints.reduce((sum, p) => sum + p.requests, 0)
      const modelTotalRequests = modelItems.reduce((sum, m) => sum + m.requests, 0)
      expect(trendTotalRequests).toBe(item.expectedRequests)
      expect(modelTotalRequests).toBe(item.expectedRequests)
      expect(modelItems.some((m) => m.model === 'gpt-5')).toBe(false)
    }
  })

  it('无起止范围的 7 天和 30 天预设仍以系统时区当天（2026-12-11）结束', async () => {
    const [res7, res30] = await Promise.all([
      requestAdmin('/admin/usage-trend', { granularity: 'day', days: '7' }),
      requestAdmin('/admin/usage-trend', { granularity: 'day', days: '30' }),
    ])

    expect(res7.status).toBe(200)
    expect(res7.body.data).toHaveLength(7)
    expect(res7.body.data[0].date).toBe('2026-12-05')
    expect(res7.body.data[6].date).toBe('2026-12-11')
    expect(res7.body.data.reduce((sum, p) => sum + p.requests, 0)).toBe(300)

    expect(res30.status).toBe(200)
    expect(res30.body.data).toHaveLength(30)
    expect(res30.body.data[0].date).toBe('2026-11-12')
    expect(res30.body.data[29].date).toBe('2026-12-11')
    expect(res30.body.data.reduce((sum, p) => sum + p.requests, 0)).toBe(328)
  })
})

it('历史仅有费用的小时桶不得覆盖另一小时的未结算用量', async () => {
  fake.seedModelHourly('2026-12-11:14', 'fixture', { ...makeUsage(1), realCostMicro: '725000' })
  fake.seedModelHourly('2026-12-11:15', 'fixture', makeUsage(2))
  const range = { granularity: 'hour', startDate: '2026-12-11T06:00:00Z', endDate: '2026-12-11T07:59:59Z' }
  const [trend, model] = await Promise.all([
    requestAdmin('/admin/usage-trend', range),
    requestAdmin('/admin/model-stats', { ...range, includeMeta: '1' }),
  ])
  const sum = trend.body.data.reduce((total, hour) => total + hour.cost, 0)
  expect(sum).toBeGreaterThan(0.725)
  expect(model.body.data.items[0].costs.total).toBeCloseTo(sum, 8)
  expect(model.body.data.items[0].costSource).toBe('hybrid')
})

it('同一已结算样本的小时、日趋势和模型费用一致', async () => {
  const usage = {
    ...makeUsage(1),
    costedRequests: '1',
    costedInputTokens: '100',
    costedOutputTokens: '50',
    realCostMicro: '725000',
  }
  fake.seedModelDaily('2026-12-11', 'fixture', usage)
  fake.seedModelHourly('2026-12-11:15', 'fixture', usage)
  for (const granularity of ['hour', 'day']) {
    const range = { granularity, startDate: '2026-12-11T07:00:00Z', endDate: '2026-12-11T07:59:59Z' }
    const [trend, model] = await Promise.all([
      requestAdmin('/admin/usage-trend', range),
      requestAdmin('/admin/model-stats', { ...range, includeMeta: '1' }),
    ])
    expect(trend.body.data[0].cost).toBe(0.725)
    expect(model.body.data.items[0].costs.total).toBe(0.725)
  }
})

describe('P1-2: 按小时缩小范围与跨夜区间的模型分布及小时覆盖标注', () => {
  beforeEach(() => {
    // 2026-12-10 与 2026-12-11（均在 7 天小时保留期内）
    // 1) 范围内模型：10:00 (3次) 与 23:00 (4次)
    fake.seedModelHourly('2026-12-10:10', 'model-in-range', makeUsage(3))
    fake.seedModelHourly('2026-12-10:23', 'model-in-range', makeUsage(4))
    // 2) 范围外模型：仅在 18:00 出现 (9次)
    fake.seedModelHourly('2026-12-10:18', 'model-outside', makeUsage(9))
    // 3) 次日凌晨模型：仅在次日 01:00 出现 (5次)
    fake.seedModelHourly('2026-12-11:01', 'model-next-day', makeUsage(5))

    // 同时写入整日桶，确保模型分布在小时粒度下绝不会误读整日桶
    fake.seedModelDaily('2026-12-10', 'model-in-range', makeUsage(7))
    fake.seedModelDaily('2026-12-10', 'model-outside', makeUsage(9))
    fake.seedModelDaily('2026-12-11', 'model-next-day', makeUsage(5))
  })

  it('历史日 10:00-11:59 仅含范围内模型，不计入 18:00 整日模型，与趋势请求数一致', async () => {
    const startDate = '2026-12-10T02:00:00.000Z' // 10:00+08
    const endDate = '2026-12-10T03:59:00.000Z' // 11:59+08

    const [modelRes, trendRes] = await Promise.all([
      requestAdmin('/admin/model-stats', {
        period: 'daily',
        granularity: 'hour',
        startDate,
        endDate,
        includeMeta: '1',
      }),
      requestAdmin('/admin/usage-trend', {
        granularity: 'hour',
        startDate,
        endDate,
      }),
    ])

    expect(modelRes.status).toBe(200)
    expect(trendRes.status).toBe(200)
    expect(modelRes.body.data.granularity).toBe('hour')
    expect(modelRes.body.data.coverage.incomplete).toBe(false)
    expect(modelRes.body.data.items.map((m) => [m.model, m.requests])).toEqual([['model-in-range', 3]])

    const trendRequests = trendRes.body.data.reduce((sum, p) => sum + p.requests, 0)
    expect(trendRes.body.data).toHaveLength(2)
    expect(trendRequests).toBe(3)
  })

  it('跨夜 22:00-次日 01:59 完整覆盖两日四小时，含次日凌晨模型且与趋势一致', async () => {
    const startDate = '2026-12-10T14:00:00.000Z' // 2026-12-10 22:00+08
    const endDate = '2026-12-10T17:59:00.000Z' // 2026-12-11 01:59+08

    const [modelRes, trendRes] = await Promise.all([
      requestAdmin('/admin/model-stats', {
        period: 'daily',
        granularity: 'hour',
        startDate,
        endDate,
        includeMeta: '1',
      }),
      requestAdmin('/admin/usage-trend', {
        granularity: 'hour',
        startDate,
        endDate,
      }),
    ])

    expect(modelRes.status).toBe(200)
    expect(trendRes.status).toBe(200)
    expect(modelRes.body.data.coverage.incomplete).toBe(false)

    const byModel = Object.fromEntries(modelRes.body.data.items.map((m) => [m.model, m.requests]))
    expect(byModel).toEqual({
      'model-in-range': 4,
      'model-next-day': 5,
    })
    expect(byModel['model-outside']).toBeUndefined()

    expect(trendRes.body.data).toHaveLength(4)
    expect(trendRes.body.data.map((p) => p.label)).toEqual(['12/10 22:00', '12/10 23:00', '12/11 00:00', '12/11 01:00'])
    const trendRequests = trendRes.body.data.reduce((sum, p) => sum + p.requests, 0)
    expect(trendRequests).toBe(9)
  })

  it('近24小时：模型明细与小时趋势共用边界且请求数合计相等', async () => {
    const now = new Date(FIXED_NOW_MS + 30 * 60 * 1000)
    const range = resolveUsageHourRange({ now })
    expect(range.hours).toHaveLength(24)
    expect(range.hours[0].hourKey).toBe('2026-12-10:17')
    expect(range.hours.at(-1).hourKey).toBe('2026-12-11:16')
    const startDate = '2026-12-10T09:00:00.000Z'
    const endDate = now.toISOString()
    expect(range.startTime.toISOString()).toBe(startDate)
    expect(range.endTime.toISOString()).toBe(endDate)
    expect(() => resolveUsageHourRange({ startDate: '2026-12-10T08:30:00Z', endDate })).toThrow()
    fake.seedModelHourly('2026-12-10:16', 'too-early', makeUsage(100))
    fake.seedModelHourly('2026-12-10:17', 'first', makeUsage(1))
    fake.seedModelHourly('2026-12-11:16', 'current', makeUsage(2))
    fake.seedModelHourly('2026-12-11:17', 'future', makeUsage(200))

    const [modelRes, trendRes] = await Promise.all([
      requestAdmin('/admin/model-stats', {
        period: 'daily',
        granularity: 'hour',
        startDate,
        endDate,
        includeMeta: '1',
      }),
      requestAdmin('/admin/usage-trend', {
        granularity: 'hour',
        startDate,
        endDate,
      }),
    ])

    const byModel = Object.fromEntries(modelRes.body.data.items.map((m) => [m.model, m.requests]))
    expect(byModel).toEqual({
      'model-outside': 9,
      'model-in-range': 4,
      'model-next-day': 5,
      first: 1,
      current: 2,
    })
    const modelTotal = modelRes.body.data.items.reduce((sum, m) => sum + m.requests, 0)
    const trendTotal = trendRes.body.data.reduce((sum, p) => sum + p.requests, 0)
    expect(trendRes.body.data).toHaveLength(24)
    expect(modelTotal).toBe(21)
    expect(trendTotal).toBe(21)
  })

  it('小时数据超出 7 天保留期或缺少模型小时明细时明确标注覆盖不足，绝不以整日数据代替', async () => {
    // 超过 7 天前的历史日（2026-12-01）只有整日数据，没有小时数据
    fake.seedModelDaily('2026-12-01', 'legacy-daily-model', makeUsage(50))

    const expiredRes = await requestAdmin('/admin/model-stats', {
      period: 'daily',
      granularity: 'hour',
      startDate: '2026-12-01T02:00:00.000Z', // 10:00+08
      endDate: '2026-12-01T03:59:00.000Z', // 11:59+08
      includeMeta: '1',
    })

    expect(expiredRes.status).toBe(200)
    expect(expiredRes.body.data.items).toEqual([])
    expect(expiredRes.body.data.coverage).toMatchObject({
      complete: false,
      incomplete: true,
      reason: 'hourly_retention_exceeded',
      totalHours: 2,
      expiredHours: 2,
    })

    // 7 天内某小时仅有 key 级别小时用量而缺少模型小时明细
    fake.seedKeyHourly('2026-12-10:15', 'key-1', makeUsage(6))
    const missingModelRes = await requestAdmin('/admin/model-stats', {
      period: 'daily',
      granularity: 'hour',
      startDate: '2026-12-10T07:00:00.000Z', // 15:00+08
      endDate: '2026-12-10T07:59:00.000Z', // 15:59+08
      includeMeta: '1',
    })

    expect(missingModelRes.status).toBe(200)
    expect(missingModelRes.body.data.items).toEqual([])
    expect(missingModelRes.body.data.coverage).toMatchObject({
      complete: false,
      incomplete: true,
      reason: 'hourly_model_data_missing',
      totalHours: 1,
      missingModelHours: 1,
    })
  })
})

describe('P2-5: 7 天/30 天批量索引读取、有界并发、同范围复用与边界场景', () => {
  it('7 天预设并发刷新：模型分布与趋势图复用同批日数据，1 批次完成索引读取且零重复读取', async () => {
    const startUtc = Date.UTC(2026, 11, 5) // 2026-12-05 .. 2026-12-11
    let expectedTotalRows = 0
    let expectedTotalRequests = 0

    for (let i = 0; i < 7; i++) {
      const dateStr = new Date(startUtc + i * 86400000).toISOString().slice(0, 10)
      fake.seedModelDaily(dateStr, 'claude-sonnet', makeUsage(i + 1))
      fake.seedModelDaily(dateStr, 'gpt-5', makeUsage(2))
      expectedTotalRows += 2
      expectedTotalRequests += i + 3
    }

    fake.resetStats()
    const refreshId = 'refresh-7d-test'
    const [modelRes, trendRes] = await Promise.all([
      requestAdmin('/admin/model-stats', {
        period: 'monthly',
        granularity: 'day',
        startDate: '2026-12-04T16:00:00.000Z',
        endDate: '2026-12-11T15:59:59.999Z',
        includeMeta: '1',
        refreshId,
      }),
      requestAdmin('/admin/usage-trend', {
        granularity: 'day',
        days: '7',
        refreshId,
      }),
    ])

    expect(modelRes.status).toBe(200)
    expect(trendRes.status).toBe(200)
    expect(modelRes.body.data.items.reduce((sum, m) => sum + m.requests, 0)).toBe(expectedTotalRequests)
    expect(trendRes.body.data.reduce((sum, p) => sum + p.requests, 0)).toBe(expectedTotalRequests)

    // 7 天仅需 1 次批量索引流水线（原实现需 7 次串行 + 7 次重复）
    expect(fake.stats.smembersPipelineCalls).toBe(1)
    expect(fake.stats.smembersIndividualCalls).toBe(0)
    expect(fake.stats.hgetallRowsRead).toBe(expectedTotalRows)
  })

  it('30 天预设覆盖空日标记、缺索引回退与单日超过 500 个模型：批次受控、并发有上限、结果与完整汇总一致且无重复读取', async () => {
    const startUtc = Date.UTC(2026, 10, 12) // 2026-11-12 .. 2026-12-11 (30 days)
    const groundTruthByModel = new Map()
    let expectedTotalModelRows = 0
    let expectedTotalRequests = 0

    for (let i = 0; i < 30; i++) {
      const dateStr = new Date(startUtc + i * 86400000).toISOString().slice(0, 10)
      if (i === 2 || i === 15) {
        // 已标记为空日的日期：跳过 SCAN
        fake.markEmpty(RedisKeys.usage.modelDailyIndex(dateStr))
        fake.markEmpty(RedisKeys.usage.dailyIndex(dateStr))
        continue
      }
      if (i === 5) {
        // 缺索引日：数据存在但无索引 Set，触发 SCAN 回退并重建索引
        fake.seedModelDaily(dateStr, 'recovered-model', makeUsage(9), { indexed: false })
        groundTruthByModel.set('recovered-model', (groundTruthByModel.get('recovered-model') || 0) + 9)
        expectedTotalModelRows += 1
        expectedTotalRequests += 9
        continue
      }
      if (i === 20) {
        // 单日超过 500 个模型（650 个），验证分块大小 <= 500 且并发有上限
        for (let m = 0; m < 650; m++) {
          const modelName = `bulk-model-${m}`
          fake.seedModelDaily(dateStr, modelName, makeUsage(1, 10, 5))
          groundTruthByModel.set(modelName, (groundTruthByModel.get(modelName) || 0) + 1)
          expectedTotalModelRows += 1
          expectedTotalRequests += 1
        }
        continue
      }
      fake.seedModelDaily(dateStr, 'claude-sonnet', makeUsage(3))
      groundTruthByModel.set('claude-sonnet', (groundTruthByModel.get('claude-sonnet') || 0) + 3)
      expectedTotalModelRows += 1
      expectedTotalRequests += 3
    }

    fake.resetStats()
    const refreshId = 'refresh-30d-test'
    const [modelRes, trendRes] = await Promise.all([
      requestAdmin('/admin/model-stats', {
        period: 'monthly',
        granularity: 'day',
        startDate: '2026-11-11T16:00:00.000Z',
        endDate: '2026-12-11T15:59:59.999Z',
        includeMeta: '1',
        refreshId,
      }),
      requestAdmin('/admin/usage-trend', {
        granularity: 'day',
        days: '30',
        refreshId,
      }),
    ])

    expect(modelRes.status).toBe(200)
    expect(trendRes.status).toBe(200)

    const { items } = modelRes.body.data
    expect(items).toHaveLength(groundTruthByModel.size)
    for (const item of items) {
      expect(item.requests).toBe(groundTruthByModel.get(item.model))
    }
    expect(trendRes.body.data).toHaveLength(30)
    expect(trendRes.body.data.reduce((sum, p) => sum + p.requests, 0)).toBe(expectedTotalRequests)

    // 30 天按每批 10 天处理：模型索引仅需 3 次批量 smembers 流水线（加上空日回退查询 usage:daily 的 1 次）
    expect(fake.stats.smembersPipelineCalls).toBeLessThanOrEqual(4)
    expect(fake.stats.smembersIndividualCalls).toBe(0)
    // 缺索引日仅触发 1 次共享 namespace SCAN，已标记空日不触发重复 SCAN，且重建了索引
    expect(fake.stats.scanCalls).toBe(1)
    expect(fake.sets.get(RedisKeys.usage.modelDailyIndex('2026-11-17'))?.has('recovered-model')).toBe(true)
    // 每个 HGETALL 分块不超过 500，且并发不超过上限 4
    expect(Math.max(...fake.stats.hgetallChunks)).toBeLessThanOrEqual(500)
    expect(fake.stats.maxConcurrentHgetallChunks).toBeLessThanOrEqual(4)
    // 模型分布与趋势图共享同批日数据，无重复行读取
    expect(fake.stats.hgetallRowsRead).toBe(expectedTotalModelRows)

    // 模拟同一次刷新中第二个请求略晚到达（串行复用同一 refreshId），零额外读取
    const rowsBeforeStaggered = fake.stats.hgetallRowsRead
    const secondModelRes = await requestAdmin('/admin/model-stats', {
      period: 'monthly',
      granularity: 'day',
      startDate: '2026-11-11T16:00:00.000Z',
      endDate: '2026-12-11T15:59:59.999Z',
      includeMeta: '1',
      refreshId,
    })
    expect(secondModelRes.status).toBe(200)
    expect(secondModelRes.body.data.items).toHaveLength(groundTruthByModel.size)
    expect(fake.stats.hgetallRowsRead).toBe(rowsBeforeStaggered)
  })
})
