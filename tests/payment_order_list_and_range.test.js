import { jest } from '@jest/globals'
import express from 'express'
import { createServer } from 'node:http'
import { RedisKeys, TTL } from '../src/infra/redis_key.js'
import { RedisLua } from '../src/infra/redis_lua.js'

const createOrderFakeRedis = () => {
  const strings = new Map()
  const hashes = new Map()
  const zsets = new Map() // key -> Array<{ id, score }> sorted asc by score, id
  const zsetMap = new Map() // key -> Map<id, score>

  const stats = {
    hmgetRowsRead: 0,
    hmgetPipelines: 0,
    hgetallRowsRead: 0,
  }

  const resetStats = () => {
    stats.hmgetRowsRead = 0
    stats.hmgetPipelines = 0
    stats.hgetallRowsRead = 0
  }

  const resetAll = () => {
    strings.clear()
    hashes.clear()
    zsets.clear()
    zsetMap.clear()
    resetStats()
  }

  const ensureZSet = (key) => {
    let map = zsetMap.get(key)
    if (!map) {
      map = new Map()
      zsetMap.set(key, map)
    }
    return map
  }

  const getSortedDesc = (key) => {
    const cached = zsets.get(key)
    if (cached) {
      return cached
    }
    const map = zsetMap.get(key)
    if (!map || map.size === 0) {
      return []
    }
    const arr = Array.from(map.entries()).map(([id, score]) => ({ id, score }))
    arr.sort((a, b) => b.score - a.score || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    zsets.set(key, arr)
    return arr
  }

  const invalidateZSetCache = (key) => {
    zsets.delete(key)
  }

  // 高速批量造单（支持 10 万条快速灌入）
  const bulkSeedOrders = (count, buildOrder) => {
    const createdMap = ensureZSet(RedisKeys.payment.orderIdxCreated)
    const statusMaps = new Map()
    const descArr = new Array(count)
    for (let i = 0; i < count; i++) {
      const order = buildOrder(i)
      const score = Date.parse(order.createdAt)
      const hash = {}
      for (const [k, v] of Object.entries(order)) {
        hash[k] = v === null || v === undefined ? '' : String(v)
      }
      hashes.set(RedisKeys.payment.order(order.id), hash)
      createdMap.set(order.id, score)
      descArr[count - 1 - i] = { id: order.id, score }
      if (order.status) {
        const sKey = RedisKeys.payment.orderIdxStatus(order.status)
        let sMap = statusMaps.get(sKey)
        if (!sMap) {
          sMap = ensureZSet(sKey)
          statusMaps.set(sKey, sMap)
        }
        sMap.set(order.id, score)
      }
    }
    // 当 buildOrder 按递增时间戳构造时，倒序数组已严格有序
    zsets.set(RedisKeys.payment.orderIdxCreated, descArr)
  }

  const client = {
    async get(key) {
      return strings.has(key) ? strings.get(key) : null
    },
    async mget(...keys) {
      return keys.map((key) => (strings.has(key) ? strings.get(key) : null))
    },
    async set(key, value) {
      strings.set(key, String(value))
      return 'OK'
    },
    async incr(key) {
      const next = Number(strings.get(key) || 0) + 1
      strings.set(key, String(next))
      return next
    },
    async del(key) {
      strings.delete(key)
      hashes.delete(key)
      zsetMap.delete(key)
      zsets.delete(key)
      return 1
    },
    async hget(key, field) {
      return hashes.get(key)?.[field] ?? null
    },
    async hmget(key, ...fields) {
      return fields.map((field) => hashes.get(key)?.[field] ?? null)
    },
    async hset(key, fields) {
      const current = hashes.get(key) || {}
      Object.assign(current, fields)
      hashes.set(key, current)
      return 1
    },
    async hgetall(key) {
      stats.hgetallRowsRead += 1
      const hash = hashes.get(key)
      return hash ? { ...hash } : {}
    },
    async zadd(key, score, member) {
      ensureZSet(key).set(String(member), Number(score))
      invalidateZSetCache(key)
      return 1
    },
    async zrem(key, member) {
      const map = zsetMap.get(key)
      if (map) {
        map.delete(String(member))
        invalidateZSetCache(key)
      }
      return 1
    },
    async zcard(key) {
      return zsetMap.get(key)?.size || 0
    },
    async zrevrange(key, start, stop) {
      const arr = getSortedDesc(key)
      const end = stop < 0 ? arr.length + stop : stop
      return arr.slice(start, end + 1).map((item) => item.id)
    },
    async zrevrangebyscore(key, max, min, _limitKw, offset = 0, count = Infinity) {
      const arr = getSortedDesc(key)
      const maxNum = max === '+inf' ? Infinity : Number(max)
      const minNum = min === '-inf' ? -Infinity : Number(min)
      const matched = []
      for (const item of arr) {
        if (item.score <= maxNum && item.score >= minNum) {
          matched.push(item.id)
        }
      }
      return matched.slice(offset, offset + count)
    },
    async eval(script, numKeys, ...args) {
      if (script === RedisLua.payment.casStatus) {
        expect(script).toContain("redis.call('INCR', KEYS[5])")
        const [orderKey, expectedIdxKey, nextIdxKey, pendingIdxKey, versionKey, dailyKey] = args.slice(0, numKeys)
        const [expected, next, updatedAt, createdScore, orderId, apiKeyId, ttl, ...extra] = args.slice(numKeys)
        const hash = hashes.get(orderKey)
        if (!hash) {
          return -1
        }
        if (hash.status !== expected) {
          return 0
        }
        expect(versionKey).toBe(RedisKeys.payment.orderSummaryVersion)
        if (next === 'paid') {
          expect(numKeys).toBe(6)
          expect(script).toContain("redis.call('INCRBYFLOAT', KEYS[6], charge)")
          expect(apiKeyId).toBe(hash.apiKeyId)
          expect(Number(ttl)).toBe(TTL.dailyRecharge)
          strings.set(dailyKey, String(Number(strings.get(dailyKey) ?? 0) + Number(hash.payAmount)))
        }
        strings.set(versionKey, String(Number(strings.get(versionKey) ?? 0) + 1))
        hash.status = String(next)
        hash.updatedAt = String(updatedAt)
        for (let i = 0; i < extra.length; i += 2) {
          hash[String(extra[i])] = String(extra[i + 1])
        }
        zsetMap.get(expectedIdxKey)?.delete(String(orderId))
        invalidateZSetCache(expectedIdxKey)
        ensureZSet(nextIdxKey).set(String(orderId), Number(createdScore))
        invalidateZSetCache(nextIdxKey)
        if (expected === 'pending') {
          zsetMap.get(pendingIdxKey)?.delete(String(orderId))
          invalidateZSetCache(pendingIdxKey)
        }
        return 1
      }
      throw new Error('Unexpected Lua script')
    },
    pipeline() {
      const ops = []
      const api = {
        hset(key, fields) {
          ops.push(['hset', key, fields])
          return api
        },
        zadd(key, score, member) {
          ops.push(['zadd', key, score, member])
          return api
        },
        set(key, value) {
          ops.push(['set', key, value])
          return api
        },
        incr(key) {
          ops.push(['incr', key])
          return api
        },
        hgetall(key) {
          ops.push(['hgetall', key])
          return api
        },
        hmget(key, ...fields) {
          ops.push(['hmget', key, fields])
          return api
        },
        async exec() {
          const isHmgetBatch = ops.length > 0 && ops[0][0] === 'hmget'
          if (isHmgetBatch) {
            stats.hmgetPipelines += 1
          }
          const results = new Array(ops.length)
          for (let i = 0; i < ops.length; i++) {
            const [op, key, arg1, arg2] = ops[i]
            if (op === 'hmget') {
              stats.hmgetRowsRead += 1
              const hash = hashes.get(key)
              results[i] = [null, hash ? arg1.map((field) => hash[field] ?? null) : null]
            } else if (op === 'hgetall') {
              stats.hgetallRowsRead += 1
              const hash = hashes.get(key)
              results[i] = [null, hash ? { ...hash } : {}]
            } else if (op === 'hset') {
              const current = hashes.get(key) || {}
              Object.assign(current, arg1)
              hashes.set(key, current)
              results[i] = [null, 1]
            } else if (op === 'zadd') {
              ensureZSet(key).set(String(arg2), Number(arg1))
              invalidateZSetCache(key)
              results[i] = [null, 1]
            } else if (op === 'set') {
              strings.set(key, String(arg1))
              results[i] = [null, 'OK']
            } else if (op === 'incr') {
              const next = Number(strings.get(key) || 0) + 1
              strings.set(key, String(next))
              results[i] = [null, next]
            } else {
              results[i] = [null, null]
            }
          }
          return results
        },
      }
      return api
    },
  }

  return {
    redisMock: {
      client,
      getDateStringInTimezone: (d = new Date()) => d.toISOString().slice(0, 10),
    },
    stats,
    resetStats,
    resetAll,
    bulkSeedOrders,
  }
}

const fake = createOrderFakeRedis()

const mocks = {
  '../src/infra/redis.js': { redis: fake.redisMock },
  '../src/infra/middleware_auth.js': { authenticateAdmin: (_req, _res, next) => next() },
  '../src/common/logger.js': { logger: new Proxy({}, { get: () => jest.fn() }) },
  '../src/modules/payment/payment_config.js': { paymentConfig: {} },
  '../src/modules/payment/payment_plan_repository.js': { planRepository: {} },
  '../src/modules/payment/payment_provider_repository.js': { providerRepository: {} },
  '../src/modules/payment/payment_order_service.js': { paymentOrderService: {} },
}

for (const [name, exportsObj] of Object.entries(mocks)) {
  jest.unstable_mockModule(name, () => exportsObj)
}

const { orderRepository } = await import('../src/modules/payment/payment_order_repository.js')
const { router: paymentAdminRouter } = await import('../src/modules/payment/payment_admin_routes.js')

const app = express()
app.use('/admin', paymentAdminRouter)

const requestOrders = async (query = {}) => {
  const server = createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = `http://127.0.0.1:${server.address().port}/admin/payment/orders?${new URLSearchParams(query)}`
    const response = await fetch(url)
    return { status: response.status, body: await response.json() }
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

beforeEach(() => {
  fake.resetAll()
})

it('CAS 提交后连接中断，另一实例不复用旧汇总，失败重试不重复递增版本', async () => {
  const reader = new orderRepository.constructor()
  await orderRepository.save({
    id: 'cas-order',
    apiKeyId: 'k1',
    status: 'pending',
    payAmount: 8,
    createdAt: '2026-12-10T10:00:00Z',
  })
  expect((await reader.listAll()).summary.totalPaidAmount).toBe(0)
  const { client } = fake.redisMock
  const version = () => client.get(RedisKeys.payment.orderSummaryVersion)
  const before = Number(await version())
  const evaluate = client.eval.bind(client)
  const spy = jest.spyOn(client, 'eval').mockImplementationOnce(async (...args) => {
    expect(await evaluate(...args)).toBe(1)
    throw new Error('reply lost')
  })
  try {
    const paid = { paidAt: '2026-12-11T08:10:00Z' }
    const dailyKey = RedisKeys.payment.dailyRecharge('k1', '2026-12-11')
    await expect(orderRepository.casStatus('cas-order', 'pending', 'paid', paid)).rejects.toThrow('reply lost')
    expect(await client.get(dailyKey)).toBe('8')
    expect((await reader.listAll()).summary.totalPaidAmount).toBe(8)
    expect(await orderRepository.casStatus('cas-order', 'pending', 'paid', paid)).toBe(0)
    expect(await client.get(dailyKey)).toBe('8')
    expect(await orderRepository.casStatus('missing', 'pending', 'paid')).toBe(-1)
    expect(Number(await version())).toBe(before + 1)
  } finally {
    spy.mockRestore()
  }
})

describe('P1-3: 订单日期包含式结束分钟上界覆盖 23:59:59.999 且排除次日 00:00:00', () => {
  const seedBoundaryOrders = async () => {
    // 系统时区 +08:00：昨日为 2026-12-10，今日为 2026-12-11
    const samples = [
      { id: 'ord-1', createdAt: '2026-12-10T15:59:00.000Z', payAmount: 10, paidAmount: 10, quotaAmount: 5 }, // 23:59:00
      { id: 'ord-2', createdAt: '2026-12-10T15:59:30.000Z', payAmount: 20, paidAmount: 20, quotaAmount: 10 }, // 23:59:30
      { id: 'ord-3', createdAt: '2026-12-10T15:59:59.999Z', payAmount: 30, paidAmount: 30, quotaAmount: 15 }, // 23:59:59.999
      { id: 'ord-4', createdAt: '2026-12-10T16:00:00.000Z', payAmount: 40, paidAmount: 40, quotaAmount: 20 }, // 次日 00:00:00
    ]
    for (const sample of samples) {
      await orderRepository.save({
        ...sample,
        apiKeyId: 'k1',
        outTradeNo: `OUT-${sample.id}`,
        status: 'completed',
        refundedAmount: 0,
        paymentType: 'mock',
        currency: 'CNY',
      })
    }
  }

  it('包含式末分钟毫秒上界、无毫秒 :59 上界与纯分钟上界均只包含前三笔且汇总一致', async () => {
    await seedBoundaryOrders()

    const queries = [
      // 完整结束分钟最后一毫秒（前端 buildPaymentOrderQueryParams 统一输出）
      { startTime: '2026-12-09T16:00:00.000Z', endTime: '2026-12-10T15:59:59.999Z' },
      // 无小数毫秒的 :59 整秒上界
      { startTime: '2026-12-10T00:00:00+08:00', endTime: '2026-12-10T23:59:59+08:00' },
      // 纯分钟精度上界
      { startTime: '2026-12-10T00:00+08:00', endTime: '2026-12-10T23:59+08:00' },
    ]

    for (const query of queries) {
      const res = await requestOrders({ offset: '0', limit: '20', ...query })
      expect(res.status).toBe(200)
      expect(res.body.data.total).toBe(3)
      expect(res.body.data.orders.map((o) => o.id)).toEqual(['ord-3', 'ord-2', 'ord-1'])
      expect(res.body.data.summary).toEqual({
        totalCount: 3,
        totalPayAmount: 60,
        totalPaidAmount: 60,
        totalRefundedAmount: 0,
        netPayAmount: 60,
        totalQuotaAmount: 30,
      })

      const exported = await orderRepository.listForExport(query)
      expect(exported.orders.map((o) => o.id)).toEqual(['ord-3', 'ord-2', 'ord-1'])
    }
  })
})

describe('P2-4: 无筛选订单列表按数据版本复用精确汇总，翻页不重扫历史', () => {
  it.each([10000, 100000])(
    '%i 条模拟订单连续翻三页：第 2、3 页不再遍历历史，变更汇总字段后立即与全量计算一致',
    async (orderCount) => {
      const baseMs = Date.parse('2026-01-01T00:00:00.000Z')
      const statuses = ['completed', 'pending', 'refunded', 'paid']
      let expectedPay = 0
      let expectedPaid = 0
      let expectedRefunded = 0
      let expectedQuota = 0

      fake.bulkSeedOrders(orderCount, (i) => {
        const status = statuses[i % statuses.length]
        const payAmount = (i % 5) + 10 // 10..14
        const paidAmount = status === 'pending' ? 0 : payAmount
        const refundedAmount = status === 'refunded' ? 4 : 0
        const quotaAmount = 5
        expectedPay += payAmount
        if (status !== 'pending') {
          expectedPaid += paidAmount
        }
        expectedRefunded += refundedAmount
        expectedQuota += quotaAmount
        return {
          id: `o-${String(i).padStart(6, '0')}`,
          apiKeyId: 'k1',
          outTradeNo: `T${i}`,
          status,
          payAmount,
          paidAmount,
          refundedAmount,
          quotaAmount,
          createdAt: new Date(baseMs + i * 1000).toISOString(),
        }
      })

      const round2 = (n) => Math.round(n * 100) / 100
      const expectedInitialSummary = {
        totalCount: orderCount,
        totalPayAmount: round2(expectedPay),
        totalPaidAmount: round2(expectedPaid),
        totalRefundedAmount: round2(expectedRefunded),
        netPayAmount: round2(round2(expectedPaid) - round2(expectedRefunded)),
        totalQuotaAmount: round2(expectedQuota),
      }

      // 第 1 页：冷缓存触发一次精确全量汇总
      fake.resetStats()
      const page1 = await orderRepository.listAll({ offset: 0, limit: 20 })
      expect(page1.orders).toHaveLength(20)
      expect(page1.total).toBe(orderCount)
      expect(page1.summary).toEqual(expectedInitialSummary)
      expect(fake.stats.hmgetRowsRead).toBe(orderCount)
      expect(fake.stats.hgetallRowsRead).toBe(20)

      // 第 2 页：数据版本未变，只取本页 20 条，历史汇总读取行数为 0
      fake.resetStats()
      const page2 = await orderRepository.listAll({ offset: 20, limit: 20 })
      expect(page2.orders).toHaveLength(20)
      expect(page2.summary).toEqual(expectedInitialSummary)
      expect(fake.stats.hmgetRowsRead).toBe(0)
      expect(fake.stats.hgetallRowsRead).toBe(20)

      // 第 3 页：继续零历史扫描
      fake.resetStats()
      const page3 = await orderRepository.listAll({ offset: 40, limit: 20 })
      expect(page3.orders).toHaveLength(20)
      expect(page3.summary).toEqual(expectedInitialSummary)
      expect(fake.stats.hmgetRowsRead).toBe(0)
      expect(fake.stats.hgetallRowsRead).toBe(20)

      // 非汇总字段变更（如 tradeNo）不触发无效重扫
      await orderRepository.setFields('o-000001', { tradeNo: 'CHANNEL-TX-1' })
      fake.resetStats()
      const pageAfterMetaOnly = await orderRepository.listAll({ offset: 60, limit: 20 })
      expect(pageAfterMetaOnly.summary).toEqual(expectedInitialSummary)
      expect(fake.stats.hmgetRowsRead).toBe(0)

      // 修改一条 pending 订单为 paid（改变 status 与 paidAmount），版本递增，下一次查询必须与全量计算一致
      const casResult = await orderRepository.casStatus('o-000001', 'pending', 'paid', {
        paidAmount: 11,
      })
      expect(casResult).toBe(1)

      fake.resetStats()
      const afterCas = await orderRepository.listAll({ offset: 0, limit: 20 })
      expect(fake.stats.hmgetRowsRead).toBe(orderCount)
      const fullVerified = await orderRepository.verifyAllOrdersSummary()
      expect(afterCas.summary).toEqual(fullVerified)
      expect(afterCas.summary.totalPaidAmount).toBe(round2(expectedInitialSummary.totalPaidAmount + 11))
      expect(afterCas.summary.netPayAmount).toBe(round2(expectedInitialSummary.netPayAmount + 11))

      // 再次翻页：新版本缓存已建立，不再重扫历史
      fake.resetStats()
      const pageAfterCas = await orderRepository.listAll({ offset: 20, limit: 20 })
      expect(pageAfterCas.summary).toEqual(fullVerified)
      expect(fake.stats.hmgetRowsRead).toBe(0)

      // 通过 setFields 修改退款金额，也必须触发版本变化并与全量校验一致
      await orderRepository.setFields('o-000000', { refundedAmount: 3.5 })
      fake.resetStats()
      const afterRefundField = await orderRepository.listAll({ offset: 0, limit: 20 })
      expect(fake.stats.hmgetRowsRead).toBe(orderCount)
      const fullVerified2 = await orderRepository.verifyAllOrdersSummary()
      expect(afterRefundField.summary).toEqual(fullVerified2)
      expect(afterRefundField.summary.totalRefundedAmount).toBe(
        round2(expectedInitialSummary.totalRefundedAmount + 3.5),
      )
    },
    30000,
  )
})
