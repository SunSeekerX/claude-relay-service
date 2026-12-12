import { installFinancialLuaFake } from './helpers/financial_lua_fake.js'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { describe, test, beforeEach, afterEach, after } from 'node:test'

// 拦截模块顶层后台定时器，保证 node --test 执行后干净退出
const importedIntervals = new Set()
const origSetInterval = globalThis.setInterval
globalThis.setInterval = (...args) => {
  const timer = origSetInterval(...args)
  importedIntervals.add(timer)
  timer.unref?.()
  return timer
}

let redis
let RedisKeys
let TTL
let RedisLua
let apiKeyService
let apiKeyIndexService
let apiKeyRouter
let apiStatsRouter
let authenticateAdmin
let balanceLedger
let orderRepository
let paymentOrderService
let classifyChangeHistoryRecord
let appendChangeHistory
let getKeyChangeHistory
let queryGlobalChangeHistory
let backfillGlobalChangeHistory
let revokeQuickAddEntry
let queryCustomerQuotaHistory
let CHANGE_HISTORY_MIGRATION_ID

try {
  ;({ redis } = await import('../src/infra/redis.js'))
  ;({ RedisKeys, TTL } = await import('../src/infra/redis_key.js'))
  ;({ RedisLua } = await import('../src/infra/redis_lua.js'))
  ;({ apiKeyService } = await import('../src/modules/apikey/apikey_service.js'))
  ;({ apiKeyIndexService } = await import('../src/modules/apikey/apikey_index_service.js'))
  ;({ router: apiKeyRouter } = await import('../src/modules/apikey/apikey_routes.js'))
  ;({ router: apiStatsRouter } = await import('../src/modules/admin/admin_api_stats_routes.js'))
  ;({ authenticateAdmin } = await import('../src/infra/middleware_auth.js'))
  ;({ balanceLedger } = await import('../src/modules/payment/payment_balance_ledger.js'))
  ;({ orderRepository } = await import('../src/modules/payment/payment_order_repository.js'))
  ;({ paymentOrderService } = await import('../src/modules/payment/payment_order_service.js'))
  ;({
    classifyChangeHistoryRecord,
    appendChangeHistory,
    getKeyChangeHistory,
    queryGlobalChangeHistory,
    backfillGlobalChangeHistory,
    revokeQuickAddEntry,
    queryCustomerQuotaHistory,
    CHANGE_HISTORY_MIGRATION_ID,
  } = await import('../src/modules/apikey/apikey_change_history_service.js'))
} finally {
  globalThis.setInterval = origSetInterval
}

after(() => {
  for (const timer of importedIntervals) {
    globalThis.clearInterval(timer)
  }
  importedIntervals.clear()
})

// 轻量内存 Fake Redis（覆盖 Hash/List/Set/ZSet/String/Pipeline/Multi/SCAN 及全局流水 Lua 语义）
const createFakeRedisClient = () => {
  const strings = new Map()
  const hashes = new Map()
  const lists = new Map()
  const sets = new Map()
  const zsets = new Map()

  const ensureHash = (key) => {
    if (!hashes.has(key)) hashes.set(key, new Map())
    return hashes.get(key)
  }
  const ensureList = (key) => {
    if (!lists.has(key)) lists.set(key, [])
    return lists.get(key)
  }
  const ensureSet = (key) => {
    if (!sets.has(key)) sets.set(key, new Set())
    return sets.get(key)
  }
  const ensureZSet = (key) => {
    if (!zsets.has(key)) zsets.set(key, new Map())
    return zsets.get(key)
  }

  const allKeys = () => [
    ...new Set([...strings.keys(), ...hashes.keys(), ...lists.keys(), ...sets.keys(), ...zsets.keys()]),
  ]

  const matchPattern = (key, pattern) => {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
    return new RegExp(`^${escaped}$`).test(key)
  }

  const parseScoreBound = (bound) => {
    const raw = String(bound)
    if (raw === '-inf') return { value: -Infinity, exclusive: false }
    if (raw === '+inf') return { value: Infinity, exclusive: false }
    if (raw.startsWith('(')) {
      return { value: Number(raw.slice(1)), exclusive: true }
    }
    return { value: Number(raw), exclusive: false }
  }

  const scoreInRange = (score, minBound, maxBound) => {
    const passMin = minBound.exclusive ? score > minBound.value : score >= minBound.value
    const passMax = maxBound.exclusive ? score < maxBound.value : score <= maxBound.value
    return passMin && passMax
  }

  const setCalls = []

  const client = {
    _setCalls: setCalls,
    async get(key) {
      return strings.has(key) ? strings.get(key) : null
    },
    async mget(...keys) {
      return keys.map((key) => (strings.has(key) ? strings.get(key) : null))
    },
    async set(key, value, ...opts) {
      setCalls.push({ key, value: String(value), opts })
      const hasNx = opts.some((item) => String(item).toUpperCase() === 'NX')
      if (hasNx && strings.has(key)) {
        return null
      }
      strings.set(key, String(value))
      return 'OK'
    },
    async exists(key) {
      return strings.has(key) || hashes.has(key) || lists.has(key) || sets.has(key) || zsets.has(key) ? 1 : 0
    },
    async incr(key) {
      const next = (parseInt(strings.get(key) || '0', 10) || 0) + 1
      strings.set(key, String(next))
      return next
    },
    async expire() {
      return 1
    },
    async del(...keys) {
      let n = 0
      for (const k of keys) {
        if (strings.delete(k) || hashes.delete(k) || lists.delete(k) || sets.delete(k) || zsets.delete(k)) {
          n += 1
        }
      }
      return n
    },
    async hset(key, fieldOrObj, maybeVal) {
      const hash = ensureHash(key)
      if (typeof fieldOrObj === 'object' && fieldOrObj !== null) {
        for (const [f, v] of Object.entries(fieldOrObj)) {
          hash.set(f, String(v))
        }
        return Object.keys(fieldOrObj).length
      }
      hash.set(String(fieldOrObj), String(maybeVal))
      return 1
    },
    async hsetnx(key, field, value) {
      const hash = ensureHash(key)
      const fieldKey = String(field)
      if (hash.has(fieldKey)) {
        return 0
      }
      hash.set(fieldKey, String(value))
      return 1
    },
    async hget(key, field) {
      return hashes.get(key)?.get(field) ?? null
    },
    async hexists(key, field) {
      return hashes.get(key)?.has(field) ? 1 : 0
    },
    async hmget(key, ...fields) {
      const hash = hashes.get(key)
      return fields.map((f) => (hash?.has(f) ? hash.get(f) : null))
    },
    async hgetall(key) {
      const hash = hashes.get(key)
      return hash ? Object.fromEntries(hash.entries()) : {}
    },
    async hdel(key, ...fields) {
      const hash = hashes.get(key)
      if (!hash) return 0
      let n = 0
      for (const f of fields) {
        if (hash.delete(f)) n += 1
      }
      return n
    },
    async lpush(key, ...values) {
      const list = ensureList(key)
      for (const v of values) list.unshift(String(v))
      return list.length
    },
    async rpush(key, ...values) {
      const list = ensureList(key)
      for (const v of values) list.push(String(v))
      return list.length
    },
    async ltrim(key, start, stop) {
      const list = ensureList(key)
      const len = list.length
      const s = start < 0 ? Math.max(0, len + start) : start
      const e = stop < 0 ? len + stop : Math.min(len - 1, stop)
      lists.set(key, s <= e ? list.slice(s, e + 1) : [])
      return 'OK'
    },
    async llen(key) {
      return lists.get(key)?.length || 0
    },
    async lrange(key, start, stop) {
      const list = lists.get(key) || []
      const len = list.length
      if (len === 0) return []
      const s = start < 0 ? Math.max(0, len + start) : start
      const e = stop < 0 ? len + stop : Math.min(len - 1, stop)
      return s <= e ? list.slice(s, e + 1) : []
    },
    async sadd(key, ...members) {
      const s = ensureSet(key)
      let added = 0
      for (const m of members) {
        if (!s.has(String(m))) {
          s.add(String(m))
          added += 1
        }
      }
      return added
    },
    async srem(key, ...members) {
      const s = sets.get(key)
      if (!s) return 0
      let removed = 0
      for (const m of members) {
        if (s.delete(String(m))) removed += 1
      }
      return removed
    },
    async smembers(key) {
      return [...(sets.get(key) || [])]
    },
    async scard(key) {
      return sets.get(key)?.size || 0
    },
    async zadd(key, score, member) {
      const z = ensureZSet(key)
      z.set(String(member), Number(score))
      return 1
    },
    async zrem(key, ...members) {
      const z = zsets.get(key)
      if (!z) return 0
      let removed = 0
      for (const m of members) {
        if (z.delete(String(m))) removed += 1
      }
      return removed
    },
    async zcard(key) {
      return zsets.get(key)?.size || 0
    },
    async zrange(key, start, stop) {
      const z = zsets.get(key)
      if (!z) return []
      const sorted = [...z.entries()].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])).map(([m]) => m)
      const len = sorted.length
      const s = start < 0 ? Math.max(0, len + start) : start
      const e = stop < 0 ? len + stop : Math.min(len - 1, stop)
      return s <= e ? sorted.slice(s, e + 1) : []
    },
    async zrangebyscore(key, min, max, ...rest) {
      const z = zsets.get(key)
      if (!z) return []
      const minBound = parseScoreBound(min)
      const maxBound = parseScoreBound(max)
      let items = [...z.entries()]
        .filter(([, score]) => scoreInRange(score, minBound, maxBound))
        .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
        .map(([m]) => m)
      if (rest[0] === 'LIMIT') {
        const offset = Number(rest[1]) || 0
        const count = Number(rest[2]) || items.length
        items = items.slice(offset, offset + count)
      }
      return items
    },
    async zrevrangebyscore(key, max, min, ...rest) {
      const z = zsets.get(key)
      if (!z) return []
      const minBound = parseScoreBound(min)
      const maxBound = parseScoreBound(max)
      let items = [...z.entries()]
        .filter(([, score]) => scoreInRange(score, minBound, maxBound))
        .sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]))
        .map(([m]) => m)
      if (rest[0] === 'LIMIT') {
        const offset = Number(rest[1]) || 0
        const count = Number(rest[2]) || items.length
        items = items.slice(offset, offset + count)
      }
      return items
    },
    async scan(cursor, ...args) {
      let pattern = '*'
      for (let i = 0; i < args.length; i++) {
        if (String(args[i]).toUpperCase() === 'MATCH') {
          pattern = String(args[i + 1] || '*')
        }
      }
      if (cursor !== '0') return ['0', []]
      const matched = allKeys().filter((k) => matchPattern(k, pattern))
      return ['0', matched]
    },
    async eval(script, numKeys, ...args) {
      const round6 = (n) => Math.round(n * 1e6) / 1e6
      if (script === RedisLua.apiKeyRotationRate) {
        const [rateKey] = args
        return client.incr(rateKey)
      }
      if (script === RedisLua.apiKey.addTotalCostLimit) {
        assert.equal(numKeys, 1)
        const [apiKeyRedisKey, amountRaw, rejectUnlimited] = args
        const hash = hashes.get(apiKeyRedisKey)
        if (!hash || hash.size === 0) {
          return ['NOT_FOUND']
        }
        if (hash.get('isDeleted') === 'true') {
          return ['DELETED']
        }
        const amount = Number(amountRaw)
        if (!Number.isFinite(amount) || amount <= 0) {
          return ['INVALID_AMOUNT']
        }
        const currentLimit = parseFloat(hash.get('totalCostLimit') || '0') || 0
        if (rejectUnlimited === '1' && currentLimit <= 0) {
          return ['UNLIMITED', String(currentLimit)]
        }
        const newLimit = Math.floor((currentLimit + amount) * 1e6 + 0.5) / 1e6
        hash.set('totalCostLimit', String(newLimit))
        return ['OK', String(currentLimit), String(newLimit)]
      }
      if (script === RedisLua.apiKey.deductTotalCostLimit) {
        assert.equal(numKeys, 2)
        const [apiKeyRedisKey, costTotalKey, amountRaw, rejectDeleted] = args
        const hash = hashes.get(apiKeyRedisKey)
        if (!hash || hash.size === 0) {
          return ['NOT_FOUND']
        }
        if (rejectDeleted === '1' && hash.get('isDeleted') === 'true') {
          return ['DELETED']
        }
        const amount = Number(amountRaw)
        if (!Number.isFinite(amount) || amount <= 0) {
          return ['INVALID_AMOUNT']
        }
        const currentLimit = parseFloat(hash.get('totalCostLimit') || '0') || 0
        if (currentLimit <= 0) {
          return ['UNLIMITED', String(currentLimit)]
        }
        const currentUsed = parseFloat(strings.get(costTotalKey) || '0') || 0
        if (currentUsed > 0) {
          const maxDeduct = Math.max(0, currentLimit - currentUsed)
          const actualDeducted = round6(Math.min(amount, maxDeduct))
          if (actualDeducted <= 0) {
            return ['EXHAUSTED', String(currentLimit)]
          }
          const newLimit = round6(currentLimit - actualDeducted)
          if (newLimit <= 0) {
            return ['WOULD_BECOME_UNLIMITED', String(currentLimit)]
          }
          hash.set('totalCostLimit', String(newLimit))
          return ['OK', String(currentLimit), String(newLimit), String(actualDeducted)]
        }
        const actualDeducted = round6(amount)
        const newLimit = round6(currentLimit - actualDeducted)
        if (newLimit <= 0) {
          return ['WOULD_BECOME_UNLIMITED', String(currentLimit)]
        }
        hash.set('totalCostLimit', String(newLimit))
        return ['OK', String(currentLimit), String(newLimit), String(actualDeducted)]
      }
      if (script === RedisLua.payment.casStatus) {
        const [orderKey, expectedIdxKey, nextIdxKey, pendingIdxKey, versionKey, dailyKey] = args.slice(0, numKeys)
        const [expected, next, updatedAt, createdScore, orderId, apiKeyId, ttl, ...extra] = args.slice(numKeys)
        const hash = hashes.get(orderKey)
        if (!hash || hash.size === 0) {
          return -1
        }
        if (hash.get('status') !== expected) {
          return 0
        }
        assert.equal(versionKey, RedisKeys.payment.orderSummaryVersion)
        if (next === 'paid') {
          assert.equal(apiKeyId, hash.get('apiKeyId'))
          assert.equal(Number(ttl), TTL.dailyRecharge)
          strings.set(dailyKey, String(Number(strings.get(dailyKey) ?? 0) + Number(hash.get('payAmount'))))
        }
        strings.set(versionKey, String(Number(strings.get(versionKey) ?? 0) + 1))
        hash.set('status', String(next))
        hash.set('updatedAt', String(updatedAt))
        for (let i = 0; i < extra.length; i += 2) {
          hash.set(String(extra[i]), String(extra[i + 1]))
        }
        zsets.get(expectedIdxKey)?.delete(String(orderId))
        ensureZSet(nextIdxKey).set(String(orderId), Number(createdScore))
        if (expected === 'pending') {
          zsets.get(pendingIdxKey)?.delete(String(orderId))
        }
        return 1
      }
      if (script === RedisLua.payment.reverse) {
        const [
          creditKey,
          refundedKey,
          baselineKey,
          costTotalKey,
          appliedKey,
          txKey,
          reversedKey,
          amountRaw,
          refId,
          txJson,
          txMaxRaw,
        ] = args
        const applied = ensureSet(appliedKey)
        if (applied.has(refId)) {
          return '-1'
        }
        const credit = parseFloat(strings.get(creditKey) || '0') || 0
        const refunded = parseFloat(strings.get(refundedKey) || '0') || 0
        const baseline = parseFloat(strings.get(baselineKey) || '0') || 0
        const consumed = parseFloat(strings.get(costTotalKey) || '0') || 0
        const avail = Math.max(0, credit - refunded - Math.max(0, consumed - baseline))
        const actual = Math.min(parseFloat(amountRaw), avail)
        if (!(actual > 0)) {
          return '0'
        }
        applied.add(refId)
        strings.set(refundedKey, String(refunded + actual))
        ensureHash(reversedKey).set(String(refId), String(actual))
        const list = ensureList(txKey)
        list.push(String(txJson))
        const maxLen = Number(txMaxRaw)
        if (maxLen > 0 && list.length > maxLen) {
          lists.set(txKey, list.slice(-maxLen))
        }
        return String(actual)
      }
      if (script === RedisLua.adminAudit.append) {
        assert.equal(numKeys, 2)
        const [indexKey, itemsKey, id, scoreRaw, payload, maxEntriesRaw, , minScoreRaw] = args
        const z = ensureZSet(indexKey)
        const itemsHash = ensureHash(itemsKey)
        const minScoreMs = Number(minScoreRaw)
        if (Number.isFinite(minScoreMs) && minScoreMs > 0) {
          for (const [oldId, s] of [...z.entries()]) {
            if (s < minScoreMs) {
              z.delete(oldId)
              itemsHash.delete(oldId)
            }
          }
        }
        z.set(String(id), Number(scoreRaw))
        itemsHash.set(String(id), String(payload))
        const maxEntries = Number(maxEntriesRaw)
        if (maxEntries > 0 && z.size > maxEntries) {
          const excess = z.size - maxEntries
          const oldIds = [...z.entries()]
            .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
            .slice(0, excess)
            .map(([m]) => m)
          for (const oldId of oldIds) {
            z.delete(oldId)
            itemsHash.delete(oldId)
          }
        }
        return 1
      }
      assert.equal(script, RedisLua.apiKey.appendChangeHistoryGlobal)
      assert.equal(numKeys, 2)
      const [indexKey, itemsKey, id, scoreRaw, payload, maxEntriesRaw, , onlyIfAbsent, minScoreRaw] = args
      const z = ensureZSet(indexKey)
      const itemsHash = ensureHash(itemsKey)
      const score = Number(scoreRaw)
      const minScoreMs = Number(minScoreRaw)
      if (Number.isFinite(minScoreMs) && minScoreMs > 0) {
        for (const [oldId, s] of [...z.entries()]) {
          if (s < minScoreMs) {
            z.delete(oldId)
            itemsHash.delete(oldId)
          }
        }
        if (Number.isFinite(score) && score < minScoreMs) {
          return 0
        }
      }
      if (onlyIfAbsent === '1' && itemsHash.has(id)) {
        return 0
      }
      z.set(String(id), score)
      itemsHash.set(String(id), String(payload))
      const maxEntries = Number(maxEntriesRaw)
      if (maxEntries > 0 && z.size > maxEntries) {
        const excess = z.size - maxEntries
        const oldIds = [...z.entries()]
          .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
          .slice(0, excess)
          .map(([m]) => m)
        for (const oldId of oldIds) {
          z.delete(oldId)
          itemsHash.delete(oldId)
        }
      }
      return 1
    },
    pipeline() {
      const ops = []
      const chain = new Proxy(
        {},
        {
          get(_target, prop) {
            if (prop === 'exec') {
              return async () => {
                const results = []
                for (const [name, opArgs] of ops) {
                  try {
                    const value = await client[name](...opArgs)
                    results.push([null, value])
                  } catch (error) {
                    results.push([error, null])
                  }
                }
                return results
              }
            }
            return (...opArgs) => {
              ops.push([prop, opArgs])
              return chain
            }
          },
        },
      )
      return chain
    },
    multi() {
      return client.pipeline()
    },
  }
  client.type ??= async (key) =>
    strings.has(key)
      ? 'string'
      : hashes.has(key)
        ? 'hash'
        : sets.has(key)
          ? 'set'
          : lists.has(key)
            ? 'list'
            : zsets.has(key)
              ? 'zset'
              : 'none'
  client.multi ??= () => client.pipeline()
  client.ping ??= async () => 'PONG'
  client.watch ??= async () => 'OK'
  client.connect ??= async () => undefined
  client.disconnect ??= () => undefined
  client.duplicate ??= () => client
  client.pttl ??= async (key) => ((await client.exists(key)) ? -1 : -2)
  client.pexpireat ??= async () => 1
  return installFinancialLuaFake(client)
}

const invokeRouter = async (router, { method, url, headers = {}, query = {}, body = {} }) =>
  new Promise((resolve, reject) => {
    const normalizedHeaders = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
    const req = {
      method: method.toUpperCase(),
      url,
      originalUrl: url,
      headers: normalizedHeaders,
      query,
      body,
      ip: '127.0.0.1',
      admin: { username: 'admin' },
      session: { admin: { username: 'admin' } },
      get(name) {
        return normalizedHeaders[name.toLowerCase()]
      },
    }
    const res = {
      statusCode: 200,
      headersSent: false,
      body: null,
      status(code) {
        this.statusCode = code
        return this
      },
      json(payload) {
        this.body = payload
        this.headersSent = true
        resolve({ status: this.statusCode, body: payload })
        return this
      },
      send(payload) {
        this.body = payload
        this.headersSent = true
        resolve({ status: this.statusCode, body: payload })
        return this
      },
    }
    router.handle(req, res, (err) => {
      if (err) {
        reject(err)
      } else if (!res.headersSent) {
        resolve({ status: 404, body: null })
      }
    })
  })

describe('API Key 统一额度变化记录与路由回归', () => {
  let fakeClient
  let origClient
  let origConnected
  let origIndexUpdate

  beforeEach(() => {
    fakeClient = createFakeRedisClient()
    origClient = redis.client
    origConnected = redis.isConnected
    redis.client = fakeClient
    redis.isConnected = true
    origIndexUpdate = apiKeyIndexService.updateIndex
    apiKeyIndexService.updateIndex = async () => []
  })

  afterEach(() => {
    redis.client = origClient
    redis.isConnected = origConnected
    apiKeyIndexService.updateIndex = origIndexUpdate
  })

  test('classifyChangeHistoryRecord 准确区分增额、扣减、0=无限制策略切换与非额度事件', () => {
    assert.deepEqual(classifyChangeHistoryRecord({ action: 'add_cost_limit', delta: { amount: 50 } }), {
      isQuotaChange: true,
      direction: 'increase',
      netAmount: 50,
    })
    assert.deepEqual(classifyChangeHistoryRecord({ action: 'quota_card_revoke', delta: { amount: -25 } }), {
      isQuotaChange: true,
      direction: 'decrease',
      netAmount: -25,
    })
    assert.deepEqual(
      classifyChangeHistoryRecord({
        action: 'update_cost_limit',
        before: { totalCostLimit: 100 },
        after: { totalCostLimit: 180 },
      }),
      { isQuotaChange: true, direction: 'increase', netAmount: 80 },
    )
    assert.deepEqual(
      classifyChangeHistoryRecord({
        action: 'update_cost_limit',
        before: { totalCostLimit: 100 },
        after: { totalCostLimit: 0 },
      }),
      { isQuotaChange: true, direction: 'change', netAmount: null },
    )
    assert.deepEqual(
      classifyChangeHistoryRecord({
        action: 'update_cost_limit',
        before: { totalCostLimit: 0 },
        after: { totalCostLimit: 100 },
      }),
      { isQuotaChange: true, direction: 'change', netAmount: null },
    )
    assert.deepEqual(
      classifyChangeHistoryRecord({
        action: 'update_cost_limit',
        before: { dailyCostLimit: 20 },
        after: { dailyCostLimit: 50 },
      }),
      { isQuotaChange: true, direction: 'increase', netAmount: null },
    )
    assert.deepEqual(
      classifyChangeHistoryRecord({ action: 'disable', before: { isActive: true }, after: { isActive: false } }),
      { isQuotaChange: false, direction: 'neutral', netAmount: null },
    )
  })

  test('updateApiKey 修改额度时精准落盘历史快照，无变化不产生冗余记录', async () => {
    await fakeClient.hset(RedisKeys.apiKey.byId('key-a'), {
      id: 'key-a',
      name: '客户甲',
      apiKey: 'hash-a',
      isActive: 'true',
      totalCostLimit: '100',
      dailyCostLimit: '20',
      weeklyOpusCostLimit: '0',
      createdBy: 'admin',
    })

    // 1. 仅改名称不改额度，不产生 update_cost_limit 记录
    await apiKeyService.updateApiKey(
      'key-a',
      { name: '客户甲-新名', totalCostLimit: 100 },
      { operator: 'ssx', operatorType: 'admin', source: 'edit_key' },
    )
    const afterNoQuota = await getKeyChangeHistory('key-a', { scope: 'quota' })
    assert.equal(afterNoQuota.pagination.total, 0)

    // 2. 修改总额度与日额度，记录历史快照与准确差值
    await apiKeyService.updateApiKey(
      'key-a',
      { totalCostLimit: 250, dailyCostLimit: 50 },
      { operator: 'ssx', operatorType: 'admin', source: 'edit_key' },
    )
    const afterQuota = await getKeyChangeHistory('key-a', { scope: 'quota' })
    assert.equal(afterQuota.pagination.total, 1)
    const [entry] = afterQuota.items
    assert.equal(entry.action, 'update_cost_limit')
    assert.equal(entry.source, 'edit_key')
    assert.equal(entry.keyName, '客户甲-新名')
    assert.equal(entry.operator, 'ssx')
    assert.deepEqual(entry.before, { totalCostLimit: 100, dailyCostLimit: 20 })
    assert.deepEqual(entry.after, { totalCostLimit: 250, dailyCostLimit: 50 })
    assert.equal(entry.netAmount, 150)
    assert.equal(entry.direction, 'increase')

    // 3. 快捷增额与扣减额度均正确写入历史快照（且规避浮点尾数）
    const addRes = await apiKeyService.addTotalCostLimit('key-a', 0.1, {
      recordHistory: true,
      operator: 'ssx',
      operatorType: 'admin',
      source: 'quick_adjust',
    })
    assert.equal(addRes.newTotalCostLimit, 250.1)

    const deductRes = await apiKeyService.deductTotalCostLimit('key-a', 50.1, {
      recordHistory: true,
      operator: 'admin',
      operatorType: 'admin',
      source: 'system',
    })
    assert.equal(deductRes.newTotalCostLimit, 200)
    assert.equal(deductRes.actualDeducted, 50.1)

    const allQuota = await getKeyChangeHistory('key-a', { scope: 'quota' })
    assert.equal(allQuota.pagination.total, 3)
    assert.equal(allQuota.items[0].action, 'deduct_cost_limit')
    assert.equal(allQuota.items[0].netAmount, -50.1)
    assert.equal(allQuota.items[1].action, 'add_cost_limit')
    assert.equal(allQuota.items[1].netAmount, 0.1)
  })

  test('统一全局查询支持按范围、类型、方向、关键词（含改名后新名）、完整 Key 反查与时间窗口筛选，并批量补全当前状态', async () => {
    const rawSecret = `cr_${crypto.randomBytes(24).toString('hex')}`
    const secretHash = crypto.createHash('sha256').update(rawSecret).digest('hex')

    await fakeClient.hset(RedisKeys.apiKey.byId('key-1'), {
      id: 'key-1',
      name: '改名后Key1',
      apiKey: secretHash,
      isActive: 'true',
      totalCostLimit: '150',
      createdBy: 'admin',
    })
    await fakeClient.hset(RedisKeys.apiKey.hashMap, secretHash, 'key-1')
    await fakeClient.hset(RedisKeys.apiKey.byId('key-2'), {
      id: 'key-2',
      name: '误操作Key2',
      apiKey: 'hash-2',
      isActive: 'true',
      isDeleted: 'true',
      totalCostLimit: '500',
      createdBy: 'admin',
    })

    // 跳过空库迁移检查，直接写入三条记录
    await fakeClient.hset(RedisKeys.system.migrationsApplied, CHANGE_HISTORY_MIGRATION_ID, String(Date.now()))

    await appendChangeHistory('key-1', {
      id: 'ev-1',
      time: '2026-12-05T01:00:00.000Z',
      action: 'add_cost_limit',
      source: 'quick_adjust',
      operator: 'ssx',
      operatorType: 'admin',
      keyName: '原始名称Key1',
      before: { totalCostLimit: 100 },
      after: { totalCostLimit: 150 },
      delta: { amount: 50 },
    })
    await appendChangeHistory('key-2', {
      id: 'ev-2',
      time: '2026-12-05T02:00:00.000Z',
      action: 'quota_card_revoke',
      source: 'quota_card',
      operator: 'admin',
      operatorType: 'admin',
      keyName: '误操作Key2',
      before: { totalCostLimit: 520 },
      after: { totalCostLimit: 500 },
      delta: { amount: -20 },
      meta: { cardCode: 'CC-ABCD-9999', reason: '加错撤销' },
    })
    await appendChangeHistory('key-1', {
      id: 'ev-3',
      time: '2026-12-05T03:00:00.000Z',
      action: 'disable',
      source: 'edit_key',
      operator: 'admin',
      operatorType: 'admin',
      keyName: '改名后Key1',
      before: { isActive: true },
      after: { isActive: false },
    })

    // 默认 scope=quota 仅返回额度变化，且按时间降序
    const quotaOnly = await queryGlobalChangeHistory({})
    assert.equal(quotaOnly.pagination.total, 2)
    assert.deepEqual(
      quotaOnly.items.map((item) => item.id),
      ['ev-2', 'ev-1'],
    )
    assert.equal(quotaOnly.summary.increaseCount, 1)
    assert.equal(quotaOnly.summary.decreaseCount, 1)
    assert.equal(quotaOnly.summary.totalIncreased, 50)
    assert.equal(quotaOnly.summary.totalDecreased, 20)
    assert.equal(quotaOnly.summary.affectedKeyCount, 2)
    // 验证历史快照优先 + 当前资料补全
    assert.equal(quotaOnly.items[1].keyName, '原始名称Key1')
    assert.equal(quotaOnly.items[1].currentKey.name, '改名后Key1')
    assert.equal(quotaOnly.items[0].currentKey.isDeleted, true)

    // scope=all 包含禁用事件
    const allEvents = await queryGlobalChangeHistory({ scope: 'all', sortOrder: 'asc' })
    assert.equal(allEvents.pagination.total, 3)
    assert.deepEqual(
      allEvents.items.map((item) => item.id),
      ['ev-1', 'ev-2', 'ev-3'],
    )

    // 搜改名后的现名仍能命中历史记录
    const byRenamed = await queryGlobalChangeHistory({ search: '改名后Key1' })
    assert.equal(byRenamed.pagination.total, 1)
    assert.equal(byRenamed.items[0].id, 'ev-1')

    // 搜关联卡号能命中
    const byCard = await queryGlobalChangeHistory({ search: 'CC-ABCD-9999' })
    assert.equal(byCard.pagination.total, 1)
    assert.equal(byCard.items[0].id, 'ev-2')

    // 粘贴完整 API Key 秘钥精确反查
    const bySecret = await queryGlobalChangeHistory({ search: rawSecret })
    assert.equal(bySecret.matchedKey?.found, true)
    assert.equal(bySecret.matchedKey?.keyId, 'key-1')
    assert.equal(bySecret.pagination.total, 1)
    assert.equal(bySecret.items[0].id, 'ev-1')

    // 时间范围筛选
    const byTime = await queryGlobalChangeHistory({
      startTime: '2026-12-05T01:30:00.000Z',
      endTime: '2026-12-05T02:30:00.000Z',
    })
    assert.equal(byTime.pagination.total, 1)
    assert.equal(byTime.items[0].id, 'ev-2')
  })

  test('一次性存量迁移能幂等回填已有单 Key 流水、额度卡核销/撤销与已完成/退款预付费订单', async () => {
    const nowIso = new Date().toISOString()
    const earlierIso = new Date(Date.now() - 60_000).toISOString()

    // 1. 存量单 Key 历史（老格式不含 keyName）
    await fakeClient.hset(RedisKeys.apiKey.byId('legacy-key'), {
      id: 'legacy-key',
      name: '误加额度的旧Key',
      isActive: 'true',
      totalCostLimit: '300',
      createdBy: 'admin',
    })
    await fakeClient.lpush(
      RedisKeys.apiKey.changeHistory('legacy-key'),
      JSON.stringify({
        id: 'legacy-ev-1',
        time: nowIso,
        action: 'add_cost_limit',
        operator: 'ssx',
        operatorType: 'admin',
        before: { totalCostLimit: 200 },
        after: { totalCostLimit: 300 },
        delta: { amount: 100 },
      }),
    )

    // 2. 存量额度卡核销 + 撤销
    await fakeClient.sadd(RedisKeys.redemption.all, 'rd-1')
    await fakeClient.hset(RedisKeys.redemption.byId('rd-1'), {
      id: 'rd-1',
      cardId: 'card-1',
      cardCode: 'CC-HIST-1',
      cardType: 'quota',
      userId: 'u1',
      username: 'alice',
      apiKeyId: 'legacy-key',
      apiKeyName: '误加额度的旧Key',
      quotaAdded: '50',
      beforeLimit: '150',
      afterLimit: '200',
      timestamp: earlierIso,
      status: 'revoked',
      revokedAt: nowIso,
      revokedBy: 'admin',
      revokeReason: '测试撤销',
      actualDeducted: '30',
    })

    // 3. 存量已完成且已退款预付费订单
    await fakeClient.zadd(RedisKeys.payment.orderIdxStatus('refunded'), Date.now(), 'ord-1')
    await fakeClient.hset(RedisKeys.payment.order('ord-1'), {
      id: 'ord-1',
      outTradeNo: 'P20261205TEST',
      apiKeyId: 'legacy-key',
      apiKeyName: '误加额度的旧Key',
      userId: 'u1',
      quotaAmount: '80',
      payAmount: '560',
      paymentType: 'alipay',
      status: 'refunded',
      completedAt: earlierIso,
      refundedAt: nowIso,
      reversedQuota: '40',
      refundedAmount: '280',
    })

    // 首次查询自动触发迁移回填
    const firstQuery = await queryGlobalChangeHistory({ pageSize: 50 })
    assert.equal(firstQuery.pagination.total, 5)
    assert.equal(
      firstQuery.items.some((item) => item.id === 'legacy-ev-1' && item.keyName === '误加额度的旧Key'),
      true,
    )
    assert.equal(
      firstQuery.items.some((item) => item.id === 'redemption:rd-1:redeem' && item.netAmount === 50),
      true,
    )
    assert.equal(
      firstQuery.items.some((item) => item.id === 'redemption:rd-1:revoke' && item.netAmount === -30),
      true,
    )
    assert.equal(
      firstQuery.items.some((item) => item.id === 'payment:ord-1:credit' && item.netAmount === 80),
      true,
    )
    assert.equal(
      firstQuery.items.some((item) => item.id === 'payment:ord-1:refund' && item.netAmount === -40),
      true,
    )

    // 再次直接调用 backfillGlobalChangeHistory，必须完全幂等不重复写入
    const secondRun = await backfillGlobalChangeHistory(redis)
    assert.equal(secondRun.imported, 0)
    const afterSecond = await queryGlobalChangeHistory({ pageSize: 50 })
    assert.equal(afterSecond.pagination.total, 5)
  })

  test('Express 路由顺序安全：/api-keys/change-history、/api-keys/deleted 与 /api-keys/:keyId 互不拦截', async () => {
    assert.equal(typeof authenticateAdmin, 'function')
    await fakeClient.hset(RedisKeys.system.migrationsApplied, CHANGE_HISTORY_MIGRATION_ID, String(Date.now()))
    await fakeClient.hset(RedisKeys.apiKey.byId('key-route'), {
      id: 'key-route',
      name: '路由测试Key',
      isActive: 'true',
      totalCostLimit: '88',
      createdBy: 'admin',
    })
    await appendChangeHistory('key-route', {
      id: 'ev-route-1',
      time: '2026-12-05T05:00:00.000Z',
      action: 'add_cost_limit',
      source: 'quick_adjust',
      operator: 'ssx',
      operatorType: 'admin',
      keyName: '路由测试Key',
      before: { totalCostLimit: 38 },
      after: { totalCostLimit: 88 },
      delta: { amount: 50 },
    })

    // 认证头复用合法长度管理员会话
    const adminToken = crypto.randomBytes(32).toString('hex')
    await fakeClient.hset(RedisKeys.session.admin(adminToken), {
      username: 'admin',
      role: 'admin',
      loginTime: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      lastActivity: new Date().toISOString(),
    })
    const authHeaders = { authorization: `Bearer ${adminToken}` }

    // 1. 统一额度变化接口
    const historyResp = await invokeRouter(apiKeyRouter, {
      method: 'GET',
      url: '/api-keys/change-history',
      headers: { ...authHeaders, 'x-api-key-search': encodeURIComponent('路由测试Key') },
      query: { page: '1', pageSize: '20', scope: 'quota' },
    })
    assert.equal(historyResp.status, 200)
    assert.equal(historyResp.body.code, 200)
    assert.equal(historyResp.body.data.items.length, 1)
    assert.equal(historyResp.body.data.items[0].id, 'ev-route-1')

    // 2. 非法参数返回 400 信封
    const badResp = await invokeRouter(apiKeyRouter, {
      method: 'GET',
      url: '/api-keys/change-history',
      headers: authHeaders,
      query: { scope: 'invalid_scope' },
    })
    assert.equal(badResp.body.code, 400)

    // 3. 静态路由 /api-keys/deleted 必须仍命中已删除列表（不被 /api-keys/:keyId 拦截）
    const deletedResp = await invokeRouter(apiKeyRouter, {
      method: 'GET',
      url: '/api-keys/deleted',
      headers: authHeaders,
      query: { page: '1', pageSize: '20' },
    })
    assert.equal(deletedResp.status, 200)
    assert.equal(deletedResp.body.code, 200)
    assert.equal(Array.isArray(deletedResp.body.data.apiKeys), true)

    // 4. 新增的 /api-keys/:keyId 正确返回详情，不存在返回 404
    const detailResp = await invokeRouter(apiKeyRouter, {
      method: 'GET',
      url: '/api-keys/key-route',
      headers: authHeaders,
    })
    assert.equal(detailResp.status, 200)
    assert.equal(detailResp.body.code, 200)
    assert.equal(detailResp.body.data.id, 'key-route')
    assert.equal(detailResp.body.data.totalCostLimit, 88)

    const missingResp = await invokeRouter(apiKeyRouter, {
      method: 'GET',
      url: '/api-keys/not-exists-key',
      headers: authHeaders,
    })
    assert.equal(missingResp.body.code, 404)

    // 5. 端到端链路：quick-adjust 增额 -> PUT 编辑改回原额 -> 批量编辑 -> 统一界面全部可见
    const quickResp = await invokeRouter(apiKeyRouter, {
      method: 'POST',
      url: '/api-keys/key-route/quick-adjust',
      headers: authHeaders,
      body: { addCostLimit: 20 },
    })
    assert.equal(quickResp.status, 200)
    assert.equal(quickResp.body.data.newTotalCostLimit, 108)

    const editBackResp = await invokeRouter(apiKeyRouter, {
      method: 'PUT',
      url: '/api-keys/key-route',
      headers: authHeaders,
      body: { totalCostLimit: 88 },
    })
    assert.equal(editBackResp.status, 200)

    const batchResp = await invokeRouter(apiKeyRouter, {
      method: 'PUT',
      url: '/api-keys/batch',
      headers: authHeaders,
      body: { keyIds: ['key-route'], updates: { dailyCostLimit: 15 } },
    })
    assert.equal(batchResp.status, 200)

    const finalHistory = await invokeRouter(apiKeyRouter, {
      method: 'GET',
      url: '/api-keys/change-history',
      headers: authHeaders,
      query: { keyId: 'key-route', scope: 'quota', pageSize: '20' },
    })
    assert.equal(finalHistory.status, 200)
    assert.equal(finalHistory.body.data.pagination.total, 4)
    const actions = finalHistory.body.data.items.map((item) => `${item.action}:${item.source}`)
    assert.equal(actions.includes('add_cost_limit:quick_adjust'), true)
    assert.equal(actions.includes('update_cost_limit:edit_key'), true)
    assert.equal(actions.includes('update_cost_limit:batch_edit'), true)
    assert.equal(finalHistory.body.data.items[0].currentKey.totalCostLimit, 88)
    assert.equal(finalHistory.body.data.items[0].currentKey.dailyCostLimit, 15)
  })

  test('快捷调整支持负数扣减、备注与一键撤回正向增额（含防重复撤回）', async () => {
    await fakeClient.hset(RedisKeys.system.migrationsApplied, CHANGE_HISTORY_MIGRATION_ID, String(Date.now()))
    await fakeClient.hset(RedisKeys.apiKey.byId('key-neg'), {
      id: 'key-neg',
      name: '扣减与撤回测试Key',
      isActive: 'true',
      billingMode: 'postpaid',
      totalCostLimit: '100',
      createdBy: 'admin',
    })
    await fakeClient.hset(RedisKeys.apiKey.byId('key-unlim'), {
      id: 'key-unlim',
      name: '无限制Key',
      isActive: 'true',
      billingMode: 'postpaid',
      totalCostLimit: '0',
      createdBy: 'admin',
    })

    const adminToken = crypto.randomBytes(32).toString('hex')
    await fakeClient.hset(RedisKeys.session.admin(adminToken), {
      username: 'ssx',
      role: 'admin',
      loginTime: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      lastActivity: new Date().toISOString(),
    })
    const authHeaders = { authorization: `Bearer ${adminToken}` }

    // 1. 负数扣减 + 原因
    const deductResp = await invokeRouter(apiKeyRouter, {
      method: 'POST',
      url: '/api-keys/key-neg/quick-adjust',
      headers: authHeaders,
      body: { addCostLimit: -30, reason: '之前加多了，扣回 30' },
    })
    assert.equal(deductResp.status, 200)
    assert.equal(deductResp.body.code, 200)
    assert.equal(deductResp.body.data.newTotalCostLimit, 70)
    assert.equal(deductResp.body.data.actualDeducted, 30)

    // 2. 无限制 Key 拒绝负数扣减
    const unlimDeduct = await invokeRouter(apiKeyRouter, {
      method: 'POST',
      url: '/api-keys/key-unlim/quick-adjust',
      headers: authHeaders,
      body: { addCostLimit: -10 },
    })
    assert.equal(unlimDeduct.body.code, 400)

    // 3. 正向加错 -> 一键撤回 -> 再次撤回被 409 拦截
    const addResp = await invokeRouter(apiKeyRouter, {
      method: 'POST',
      url: '/api-keys/key-neg/quick-adjust',
      headers: authHeaders,
      body: { addCostLimit: 45, reason: '加错目标' },
    })
    assert.equal(addResp.status, 200)
    assert.equal(addResp.body.data.newTotalCostLimit, 115)

    const historyBefore = await queryGlobalChangeHistory({ keyId: 'key-neg' })
    const addEntry = historyBefore.items.find((item) => item.action === 'add_cost_limit')
    assert.ok(addEntry)
    assert.equal(addEntry.isRevoked, false)

    const revokeResp = await invokeRouter(apiKeyRouter, {
      method: 'POST',
      url: `/api-keys/change-history/${addEntry.id}/revoke`,
      headers: authHeaders,
      body: { reason: '误加撤回' },
    })
    assert.equal(revokeResp.status, 200)
    assert.equal(revokeResp.body.code, 200)
    assert.equal(revokeResp.body.data.actualDeducted, 45)
    assert.equal(revokeResp.body.data.newTotalCostLimit, 70)

    const historyAfter = await queryGlobalChangeHistory({ keyId: 'key-neg' })
    const refreshedAdd = historyAfter.items.find((item) => item.id === addEntry.id)
    assert.equal(refreshedAdd.isRevoked, true)
    assert.equal(refreshedAdd.revokedByEntryId, revokeResp.body.data.revokeEntryId)

    const dupRevoke = await invokeRouter(apiKeyRouter, {
      method: 'POST',
      url: `/api-keys/change-history/${addEntry.id}/revoke`,
      headers: authHeaders,
      body: {},
    })
    assert.equal(dupRevoke.body.code, 200)
    assert.equal(dupRevoke.body.data.alreadyApplied, true)
    assert.equal(typeof revokeQuickAddEntry, 'function')
  })

  test('预付费手工加减余额、批量增减/延期与备注编辑及搜索', async () => {
    await fakeClient.hset(RedisKeys.system.migrationsApplied, CHANGE_HISTORY_MIGRATION_ID, String(Date.now()))
    await fakeClient.hset(RedisKeys.apiKey.byId('key-prepaid'), {
      id: 'key-prepaid',
      name: '预付费客户',
      description: '大客户VIP-华东区',
      isActive: 'true',
      billingMode: 'prepaid',
      totalCostLimit: '0',
      createdBy: 'admin',
    })
    await fakeClient.hset(RedisKeys.apiKey.byId('key-post'), {
      id: 'key-post',
      name: '后付费客户',
      description: '旧备注',
      isActive: 'true',
      billingMode: 'postpaid',
      totalCostLimit: '50',
      expiresAt: '2026-12-10T00:00:00.000Z',
      createdBy: 'admin',
    })
    await fakeClient.zadd(RedisKeys.apiKey.idx.createdAt, 1000, 'key-prepaid')
    await fakeClient.zadd(RedisKeys.apiKey.idx.createdAt, 2000, 'key-post')
    await fakeClient.sadd(RedisKeys.apiKey.idx.all, 'key-prepaid', 'key-post')
    await fakeClient.sadd(RedisKeys.apiKey.set.active, 'key-prepaid', 'key-post')

    const adminToken = crypto.randomBytes(32).toString('hex')
    await fakeClient.hset(RedisKeys.session.admin(adminToken), {
      username: 'ssx',
      role: 'admin',
      loginTime: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      lastActivity: new Date().toISOString(),
    })
    const authHeaders = { authorization: `Bearer ${adminToken}` }

    // 1. 预付费缺少原因必须拒绝
    const noReasonResp = await invokeRouter(apiKeyRouter, {
      method: 'POST',
      url: '/api-keys/key-prepaid/quick-adjust',
      headers: authHeaders,
      body: { adjustBalance: 20, requestId: 'fixture-43511' },
    })
    assert.equal(noReasonResp.body.code, 400)

    // 2. 预付费加余额 + 扣减超额裁剪到 0
    const creditResp = await invokeRouter(apiKeyRouter, {
      method: 'POST',
      url: '/api-keys/key-prepaid/quick-adjust',
      headers: authHeaders,
      body: { adjustBalance: 25, reason: '线下转账补录', requestId: 'fixture-43786' },
    })
    assert.equal(creditResp.status, 200)
    assert.equal(creditResp.body.data.newBalance, 25)

    const debitResp = await invokeRouter(apiKeyRouter, {
      method: 'POST',
      url: '/api-keys/key-prepaid/quick-adjust',
      headers: authHeaders,
      body: { adjustBalance: -40, reason: '冲正多充部分', requestId: 'fixture-44098' },
    })
    assert.equal(debitResp.status, 200)
    assert.equal(debitResp.body.data.newBalance, 0)
    assert.equal(debitResp.body.data.actualDeducted, 25)

    const prepaidHistory = await queryGlobalChangeHistory({ keyId: 'key-prepaid' })
    assert.equal(prepaidHistory.pagination.total, 2)
    const prepaidActions = new Set(prepaidHistory.items.map((item) => item.action))
    assert.equal(prepaidActions.has('prepaid_manual_debit'), true)
    assert.equal(prepaidActions.has('prepaid_manual_credit'), true)

    // 3. 批量增减额度 + 批量延期：后付费成功，预付费给出失败明细但不中断整批
    const batchDeltaResp = await invokeRouter(apiKeyRouter, {
      method: 'PUT',
      url: '/api-keys/batch',
      headers: authHeaders,
      body: {
        keyIds: ['key-post', 'key-prepaid'],
        updates: { totalCostLimitDelta: 20, extendAmount: 5, extendUnit: 'days', reason: '活动统一赠送' },
      },
    })
    assert.equal(batchDeltaResp.status, 200)
    assert.equal(batchDeltaResp.body.data.successCount, 1)
    assert.equal(batchDeltaResp.body.data.failedCount, 1)
    const updatedPost = await redis.getApiKey('key-post')
    assert.equal(Number(updatedPost.totalCostLimit), 70)
    assert.equal(updatedPost.expiresAt, '2026-12-15T00:00:00.000Z')

    // 4. 编辑 description 并通过关键词搜索命中备注
    const descResp = await invokeRouter(apiKeyRouter, {
      method: 'PUT',
      url: '/api-keys/key-post',
      headers: authHeaders,
      body: { description: '专属测试备注-XYZ999' },
    })
    assert.equal(descResp.status, 200)
    const updatedDescKey = await redis.getApiKey('key-post')
    assert.equal(updatedDescKey.description, '专属测试备注-XYZ999')

    const tooLongDesc = await invokeRouter(apiKeyRouter, {
      method: 'PUT',
      url: '/api-keys/key-post',
      headers: authHeaders,
      body: { description: 'a'.repeat(501) },
    })
    assert.equal(tooLongDesc.body.code, 400)

    const searchResp = await invokeRouter(apiKeyRouter, {
      method: 'GET',
      url: '/api-keys',
      headers: authHeaders,
      query: { search: 'XYZ999', searchMode: 'apiKey', page: '1', pageSize: '20' },
    })
    assert.equal(searchResp.status, 200)
    assert.equal(searchResp.body.data.items.length, 1)
    assert.equal(searchResp.body.data.items[0].id, 'key-post')
  })

  test('客户自助额度变动记录仅返回白名单脱敏字段，严禁泄露管理员名/内部来源/备注/KeyID', async () => {
    const rawSecret = `cr_${crypto.randomBytes(24).toString('hex')}`
    const secretHash = crypto.createHash('sha256').update(rawSecret).digest('hex')

    await fakeClient.hset(RedisKeys.system.migrationsApplied, CHANGE_HISTORY_MIGRATION_ID, String(Date.now()))
    await fakeClient.hset(RedisKeys.apiKey.byId('key-cust'), {
      id: 'key-cust',
      name: '客户自查Key',
      apiKey: secretHash,
      isActive: 'true',
      totalCostLimit: '150',
      createdBy: 'admin',
    })
    await fakeClient.hset(RedisKeys.apiKey.hashMap, secretHash, 'key-cust')

    await appendChangeHistory('key-cust', {
      id: 'cust-ev-1',
      time: '2026-12-05T06:00:00.000Z',
      action: 'add_cost_limit',
      source: 'quick_adjust',
      operator: 'secret-admin-ssx',
      operatorType: 'admin',
      keyName: '客户自查Key',
      before: { totalCostLimit: 100 },
      after: { totalCostLimit: 150 },
      delta: { amount: 50 },
      meta: { reason: '内部私密备注不应泄露' },
    })
    await appendChangeHistory('key-cust', {
      id: 'cust-ev-2',
      time: '2026-12-05T07:00:00.000Z',
      action: 'quota_card_redeem',
      source: 'quota_card',
      operator: 'alice',
      operatorType: 'user',
      keyName: '客户自查Key',
      before: { totalCostLimit: 150 },
      after: { totalCostLimit: 200 },
      delta: { amount: 50 },
      meta: { cardCode: 'CARD-SECRET-9876' },
    })
    await appendChangeHistory('key-cust', {
      id: 'cust-ev-3',
      time: '2026-12-05T08:00:00.000Z',
      action: 'disable',
      source: 'edit_key',
      operator: 'secret-admin-ssx',
      operatorType: 'admin',
      before: { isActive: true },
      after: { isActive: false },
    })

    const custResp = await invokeRouter(apiStatsRouter, {
      method: 'POST',
      url: '/api/key-quota-history',
      body: { apiKey: rawSecret, page: 1, pageSize: 20 },
    })
    assert.equal(custResp.status, 200)
    assert.equal(custResp.body.code, 200)
    assert.equal(custResp.body.data.total, 2) // 不含非额度事件 disable
    const serialized = JSON.stringify(custResp.body.data)
    assert.equal(serialized.includes('secret-admin-ssx'), false)
    assert.equal(serialized.includes('quick_adjust'), false)
    assert.equal(serialized.includes('内部私密备注不应泄露'), false)
    assert.equal(serialized.includes('key-cust'), false)
    assert.equal(serialized.includes('CARD-SECRET-9876'), false)
    assert.equal(custResp.body.data.rows[0].category, 'card_redeem')
    assert.equal(custResp.body.data.rows[0].cardCodeMasked, 'CARD****9876')
    assert.equal(custResp.body.data.rows[1].category, 'adjust')
    assert.equal(custResp.body.data.rows[1].deltaAmount, 50)

    // 禁用后立即拒绝查询
    await fakeClient.hset(RedisKeys.apiKey.byId('key-cust'), 'isActive', 'false')
    const deniedResp = await invokeRouter(apiStatsRouter, {
      method: 'POST',
      url: '/api/key-quota-history',
      body: { apiKey: rawSecret },
    })
    assert.equal(deniedResp.body.code, 403)
    assert.equal(typeof queryCustomerQuotaHistory, 'function')
  })

  test('#1 未消费 Key 严禁扣减至 $0（避免变成无限制）；已消费 Key 安全扣至已用额度', async () => {
    await fakeClient.hset(RedisKeys.system.migrationsApplied, CHANGE_HISTORY_MIGRATION_ID, String(Date.now()))
    await fakeClient.hset(RedisKeys.apiKey.byId('key-zero-used'), {
      id: 'key-zero-used',
      name: '未消费限额Key',
      isActive: 'true',
      billingMode: 'postpaid',
      totalCostLimit: '10',
      createdBy: 'admin',
    })
    await fakeClient.hset(RedisKeys.apiKey.byId('key-partial-used'), {
      id: 'key-partial-used',
      name: '已消费限额Key',
      isActive: 'true',
      billingMode: 'postpaid',
      totalCostLimit: '10',
      createdBy: 'admin',
    })
    await fakeClient.set(RedisKeys.usage.costTotal('key-partial-used'), '3')

    const adminToken = crypto.randomBytes(32).toString('hex')
    await fakeClient.hset(RedisKeys.session.admin(adminToken), {
      username: 'ssx',
      role: 'admin',
      loginTime: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      lastActivity: new Date().toISOString(),
    })
    const authHeaders = { authorization: `Bearer ${adminToken}` }

    // 未消费 Key 扣减等于总额度（$10）必须被拒且原限额不变
    const exactZeroResp = await invokeRouter(apiKeyRouter, {
      method: 'POST',
      url: '/api-keys/key-zero-used/quick-adjust',
      headers: authHeaders,
      body: { addCostLimit: -10 },
    })
    assert.equal(exactZeroResp.body.code, 400)
    assert.match(exactZeroResp.body.msg || exactZeroResp.body.message || '', /不能扣减至 \$0/)
    assert.equal(Number((await redis.getApiKey('key-zero-used')).totalCostLimit), 10)

    // 未消费 Key 扣减超过总额度（$15）也必须被拒且原限额不变
    await assert.rejects(
      () => apiKeyService.deductTotalCostLimit('key-zero-used', 15, { rejectZeroDeduct: true }),
      /不能扣减至 \$0/,
    )
    assert.equal(Number((await redis.getApiKey('key-zero-used')).totalCostLimit), 10)

    // 未消费 Key 保留 >$0 的限额允许正常扣减
    const partialOk = await apiKeyService.deductTotalCostLimit('key-zero-used', 4, { rejectZeroDeduct: true })
    assert.equal(partialOk.newTotalCostLimit, 6)
    assert.equal(partialOk.actualDeducted, 4)

    // 已消费 $3 的 Key 扣减 $20 只能安全扣到 $3（actualDeducted=7），绝不会变成 0
    const usedDeduct = await apiKeyService.deductTotalCostLimit('key-partial-used', 20, { rejectZeroDeduct: true })
    assert.equal(usedDeduct.newTotalCostLimit, 3)
    assert.equal(usedDeduct.actualDeducted, 7)
    // 已扣到已用下限时再次扣减报无可扣减空间
    await assert.rejects(
      () => apiKeyService.deductTotalCostLimit('key-partial-used', 1, { rejectZeroDeduct: true }),
      /无可扣减空间/,
    )
  })

  test('#2 并发扣减与并发增额通过 Lua 原子执行，不发生 read-modify-write 丢账', async () => {
    await fakeClient.hset(RedisKeys.apiKey.byId('key-concurrent'), {
      id: 'key-concurrent',
      name: '并发额度Key',
      isActive: 'true',
      billingMode: 'postpaid',
      totalCostLimit: '100',
      createdBy: 'admin',
    })

    const [d1, d2] = await Promise.all([
      apiKeyService.deductTotalCostLimit('key-concurrent', 20),
      apiKeyService.deductTotalCostLimit('key-concurrent', 30),
    ])
    assert.equal(d1.actualDeducted + d2.actualDeducted, 50)
    assert.equal(Number((await redis.getApiKey('key-concurrent')).totalCostLimit), 50)

    await Promise.all([
      apiKeyService.addTotalCostLimit('key-concurrent', 15),
      apiKeyService.addTotalCostLimit('key-concurrent', 25),
    ])
    assert.equal(Number((await redis.getApiKey('key-concurrent')).totalCostLimit), 90)
  })

  test('#3 撤回扣款、流水和回执同事务；响应丢失后重试不会重复扣款', async () => {
    await fakeClient.hset(RedisKeys.apiKey.byId('key-revoke-safe'), {
      id: 'key-revoke-safe',
      name: '撤回测试',
      isActive: 'true',
      totalCostLimit: '150',
    })
    await appendChangeHistory('key-revoke-safe', { id: 'ev-add-safe', action: 'add_cost_limit', delta: { amount: 50 } })
    const originalEval = fakeClient.eval.bind(fakeClient)
    let loseReply = true
    fakeClient.eval = async (...args) => {
      const result = await originalEval(...args)
      if (args[0] === RedisLua.apiKey.deductTotalCostLimit && loseReply) {
        loseReply = false
        throw new Error('lost EVAL reply after commit')
      }
      return result
    }
    await assert.rejects(revokeQuickAddEntry('ev-add-safe'), /lost EVAL reply/)
    const retried = await revokeQuickAddEntry('ev-add-safe')
    assert.equal(retried.alreadyApplied, true)
    assert.equal(retried.actualDeducted, 50)
    assert.equal(Number((await redis.getApiKey('key-revoke-safe')).totalCostLimit), 100)
    const history = await getKeyChangeHistory('key-revoke-safe')
    assert.equal(history.items.filter((item) => item.action === 'deduct_cost_limit').length, 1)
  })

  test('#4 预付费手工调账带相同 requestId / Idempotency-Key 重试不重复入账、扣款或写流水', async () => {
    await fakeClient.hset(RedisKeys.system.migrationsApplied, CHANGE_HISTORY_MIGRATION_ID, String(Date.now()))
    await fakeClient.hset(RedisKeys.apiKey.byId('key-prepaid-idem'), {
      id: 'key-prepaid-idem',
      name: '预付费幂等Key',
      isActive: 'true',
      billingMode: 'prepaid',
      totalCostLimit: '0',
      createdBy: 'admin',
    })

    const adminToken = crypto.randomBytes(32).toString('hex')
    await fakeClient.hset(RedisKeys.session.admin(adminToken), {
      username: 'ssx',
      role: 'admin',
      loginTime: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      lastActivity: new Date().toISOString(),
    })
    const authHeaders = { authorization: `Bearer ${adminToken}` }

    // 1. 正向加余额：相同 body.requestId 重试不重复加钱、不重复记流水
    const credit1 = await invokeRouter(apiKeyRouter, {
      method: 'POST',
      url: '/api-keys/key-prepaid-idem/quick-adjust',
      headers: authHeaders,
      body: { adjustBalance: 30, reason: '首笔充值补录', requestId: 'req-credit-001' },
    })
    assert.equal(credit1.status, 200)
    assert.equal(credit1.body.data.newBalance, 30)
    assert.equal(credit1.body.data.alreadyApplied, false)

    const credit2 = await invokeRouter(apiKeyRouter, {
      method: 'POST',
      url: '/api-keys/key-prepaid-idem/quick-adjust',
      headers: authHeaders,
      body: { adjustBalance: 30, reason: '首笔充值补录', requestId: 'req-credit-001' },
    })
    assert.equal(credit2.status, 200)
    assert.equal(credit2.body.data.newBalance, 30)
    assert.equal(credit2.body.data.alreadyApplied, true)
    assert.equal(await balanceLedger.get('key-prepaid-idem'), 30)

    // 2. 负向扣减（走 Idempotency-Key 头，且余额被裁剪至 0）：相同 key 重试返回原已扣金额，不报错不双扣
    const debit1 = await invokeRouter(apiKeyRouter, {
      method: 'POST',
      url: '/api-keys/key-prepaid-idem/quick-adjust',
      headers: { ...authHeaders, 'Idempotency-Key': 'req-debit-001' },
      body: { adjustBalance: -50, reason: '冲正全部余额' },
    })
    assert.equal(debit1.status, 200)
    assert.equal(debit1.body.data.newBalance, 0)
    assert.equal(debit1.body.data.actualDeducted, 30)
    assert.equal(debit1.body.data.alreadyApplied, false)

    const debit2 = await invokeRouter(apiKeyRouter, {
      method: 'POST',
      url: '/api-keys/key-prepaid-idem/quick-adjust',
      headers: { ...authHeaders, 'Idempotency-Key': 'req-debit-001' },
      body: { adjustBalance: -50, reason: '冲正全部余额' },
    })
    assert.equal(debit2.status, 200)
    assert.equal(debit2.body.data.newBalance, 0)
    assert.equal(debit2.body.data.actualDeducted, 30)
    assert.equal(debit2.body.data.alreadyApplied, true)
    assert.equal(await balanceLedger.get('key-prepaid-idem'), 0)

    // 变更历史只记 2 条（1 笔入账 + 1 笔扣减），无重复流水
    const history = await queryGlobalChangeHistory({ keyId: 'key-prepaid-idem' })
    assert.equal(history.pagination.total, 2)

    // 3. 超长 requestId 必须拒绝（400）
    const tooLongReq = await invokeRouter(apiKeyRouter, {
      method: 'POST',
      url: '/api-keys/key-prepaid-idem/quick-adjust',
      headers: authHeaders,
      body: { adjustBalance: 10, reason: '测试超长id', requestId: 'x'.repeat(129) },
    })
    assert.equal(tooLongReq.body.code, 400)
  })

  test('#10 后付费历史消费 $40 后首次转预付费充值 $50，前后余额正确记录为 $0 -> $50', async () => {
    await fakeClient.hset(RedisKeys.system.migrationsApplied, CHANGE_HISTORY_MIGRATION_ID, String(Date.now()))
    await fakeClient.hset(RedisKeys.apiKey.byId('key-first-prepaid'), {
      id: 'key-first-prepaid',
      name: '首充转预付费Key',
      isActive: 'true',
      billingMode: 'postpaid',
      totalCostLimit: '100',
      createdBy: 'admin',
    })
    // 后付费阶段历史已消费 $40，尚未写入 prepaid baseline
    await fakeClient.set(RedisKeys.usage.costTotal('key-first-prepaid'), '40')

    const createdAt = new Date().toISOString()
    await orderRepository.save({
      id: 'ord-first-prepaid',
      outTradeNo: 'P20261205FIRST',
      apiKeyId: 'key-first-prepaid',
      apiKeyName: '首充转预付费Key',
      userId: 'u-first',
      quotaAmount: 50,
      price: 350,
      payAmount: 350,
      paidAmount: 350,
      refundedAmount: 0,
      feeRate: 0,
      currency: 'CNY',
      paymentType: 'mock',
      providerKey: 'mock',
      providerInstanceId: '',
      status: 'paid',
      createdAt,
      updatedAt: createdAt,
      paidAt: createdAt,
    })

    const res = await paymentOrderService.fulfillOrder('ord-first-prepaid')
    assert.equal(res.fulfilled, true)
    assert.equal(res.balance, 50)
    assert.equal(await fakeClient.get(RedisKeys.payment.balanceBaseline('key-first-prepaid')), '40')
    assert.equal((await redis.getApiKey('key-first-prepaid')).billingMode, 'prepaid')

    const history = await queryGlobalChangeHistory({ keyId: 'key-first-prepaid' })
    assert.equal(history.pagination.total, 1)
    assert.equal(history.items[0].action, 'prepaid_credit')
    assert.deepEqual(history.items[0].before, { balance: 0 })
    assert.deepEqual(history.items[0].after, { balance: 50 })
    assert.deepEqual(history.items[0].delta, { amount: 50 })
  })

  test('#12 批量增额跳过无限制 Key（绝不把 0 改为有限额），同批有限额 Key 正常增额', async () => {
    await fakeClient.hset(RedisKeys.system.migrationsApplied, CHANGE_HISTORY_MIGRATION_ID, String(Date.now()))
    await fakeClient.hset(RedisKeys.apiKey.byId('key-batch-limited'), {
      id: 'key-batch-limited',
      name: '有限额Key',
      isActive: 'true',
      billingMode: 'postpaid',
      totalCostLimit: '50',
      createdBy: 'admin',
    })
    await fakeClient.hset(RedisKeys.apiKey.byId('key-batch-unlimited'), {
      id: 'key-batch-unlimited',
      name: '无限制Key',
      isActive: 'true',
      billingMode: 'postpaid',
      totalCostLimit: '0',
      createdBy: 'admin',
    })

    const adminToken = crypto.randomBytes(32).toString('hex')
    await fakeClient.hset(RedisKeys.session.admin(adminToken), {
      username: 'ssx',
      role: 'admin',
      loginTime: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      lastActivity: new Date().toISOString(),
    })
    const authHeaders = { authorization: `Bearer ${adminToken}` }

    const batchResp = await invokeRouter(apiKeyRouter, {
      method: 'PUT',
      url: '/api-keys/batch',
      headers: authHeaders,
      body: {
        keyIds: ['key-batch-limited', 'key-batch-unlimited'],
        updates: { totalCostLimitDelta: 20, reason: '批量赠送 20' },
      },
    })
    assert.equal(batchResp.status, 200)
    assert.equal(batchResp.body.data.successCount, 1)
    assert.equal(batchResp.body.data.failedCount, 1)
    assert.equal(Number((await redis.getApiKey('key-batch-limited')).totalCostLimit), 70)
    assert.equal(Number((await redis.getApiKey('key-batch-unlimited')).totalCostLimit), 0)

    // 服务层原子 rejectUnlimited 同样拦截无限制 Key
    await assert.rejects(
      () => apiKeyService.addTotalCostLimit('key-batch-unlimited', 20, { rejectUnlimited: true }),
      /无限制/,
    )
    assert.equal(Number((await redis.getApiKey('key-batch-unlimited')).totalCostLimit), 0)
  })

  test('#13 回填阶段 pipeline 读出错必须抛异常且绝不写入迁移完成标记，恢复后可完整重试', async () => {
    const nowIso = new Date().toISOString()
    await fakeClient.hset(RedisKeys.apiKey.byId('key-bf-err'), {
      id: 'key-bf-err',
      name: '回填错误测试Key',
      isActive: 'true',
      totalCostLimit: '100',
      createdBy: 'admin',
    })
    await fakeClient.lpush(
      RedisKeys.apiKey.changeHistory('key-bf-err'),
      JSON.stringify({
        id: 'bf-err-ev-1',
        time: nowIso,
        action: 'add_cost_limit',
        operator: 'ssx',
        operatorType: 'admin',
        before: { totalCostLimit: 50 },
        after: { totalCostLimit: 100 },
        delta: { amount: 50 },
      }),
    )

    // 模拟 LRANGE pipeline 命令级错误
    const origLrange = fakeClient.lrange.bind(fakeClient)
    let failLrangeOnce = true
    fakeClient.lrange = async (key, start, stop) => {
      if (failLrangeOnce && key === RedisKeys.apiKey.changeHistory('key-bf-err')) {
        failLrangeOnce = false
        throw new Error('ECONNRESET during lrange')
      }
      return origLrange(key, start, stop)
    }

    await assert.rejects(() => queryGlobalChangeHistory({ pageSize: 20 }), /ECONNRESET during lrange/)
    // 绝不能标记迁移完成
    const markerAfterFail = await fakeClient.hget(RedisKeys.system.migrationsApplied, CHANGE_HISTORY_MIGRATION_ID)
    assert.equal(markerAfterFail, null)

    // 恢复后再次查询完整回填并写入完成标记
    const retried = await queryGlobalChangeHistory({ pageSize: 20 })
    assert.equal(retried.pagination.total, 1)
    assert.equal(retried.items[0].id, 'bf-err-ev-1')
    const markerAfterOk = await fakeClient.hget(RedisKeys.system.migrationsApplied, CHANGE_HISTORY_MIGRATION_ID)
    assert.ok(markerAfterOk)
  })

  test('#14 支付订单回填分页扫完 180 天内超过 1000 笔全部订单，不截断且过滤超期订单', async () => {
    const nowMs = Date.now()
    const totalCompleted = 1120
    const totalRefunded = 30
    const totalExpiredOld = 5

    for (let i = 0; i < totalCompleted; i++) {
      const id = `ord-c-${i}`
      const ts = nowMs - (i + 1) * 1000
      const iso = new Date(ts).toISOString()
      await fakeClient.zadd(RedisKeys.payment.orderIdxStatus('completed'), ts, id)
      await fakeClient.hset(RedisKeys.payment.order(id), {
        id,
        outTradeNo: `PC${i}`,
        apiKeyId: 'key-many-orders',
        apiKeyName: '大单量Key',
        userId: 'u-many',
        quotaAmount: '10',
        payAmount: '70',
        paymentType: 'alipay',
        status: 'completed',
        completedAt: iso,
      })
    }

    for (let i = 0; i < totalRefunded; i++) {
      const id = `ord-r-${i}`
      const ts = nowMs - (i + 1) * 2000
      const iso = new Date(ts).toISOString()
      await fakeClient.zadd(RedisKeys.payment.orderIdxStatus('refunded'), ts, id)
      await fakeClient.hset(RedisKeys.payment.order(id), {
        id,
        outTradeNo: `PR${i}`,
        apiKeyId: 'key-many-orders',
        apiKeyName: '大单量Key',
        userId: 'u-many',
        quotaAmount: '20',
        payAmount: '140',
        paymentType: 'wxpay',
        status: 'refunded',
        completedAt: new Date(ts - 1000).toISOString(),
        refundedAt: iso,
        reversedQuota: '20',
        refundedAmount: '140',
      })
    }

    // 超过 180 天的旧订单不应被回填
    const oldMs = nowMs - (TTL.apiKeyChangeHistory + 10 * 86400) * 1000
    for (let i = 0; i < totalExpiredOld; i++) {
      const id = `ord-old-${i}`
      const ts = oldMs - i * 1000
      const iso = new Date(ts).toISOString()
      await fakeClient.zadd(RedisKeys.payment.orderIdxStatus('completed'), ts, id)
      await fakeClient.hset(RedisKeys.payment.order(id), {
        id,
        outTradeNo: `POLD${i}`,
        apiKeyId: 'key-many-orders',
        quotaAmount: '10',
        payAmount: '70',
        status: 'completed',
        completedAt: iso,
      })
    }

    const res = await backfillGlobalChangeHistory(redis)
    // 1120 笔 completed（各 1 条 credit）+ 30 笔 refunded（各 1 条 credit + 1 条 refund = 60 条）= 1180 条
    assert.equal(res.imported, totalCompleted + totalRefunded * 2)
    assert.equal(await fakeClient.zcard(RedisKeys.apiKey.changeHistoryIndex), totalCompleted + totalRefunded * 2)
    assert.equal(
      (await fakeClient.hget(RedisKeys.apiKey.changeHistoryItems, 'payment:ord-c-1119:credit')) !== null,
      true,
    )
    assert.equal(await fakeClient.hget(RedisKeys.apiKey.changeHistoryItems, 'payment:ord-old-0:credit'), null)
  })

  test('#18 180 天保留策略按记录年龄清理并阻止超期记录返回（含 adminAudit.append 同步清理）', async () => {
    await fakeClient.hset(RedisKeys.system.migrationsApplied, CHANGE_HISTORY_MIGRATION_ID, String(Date.now()))
    const nowMs = Date.now()
    const expiredMs = nowMs - (TTL.apiKeyChangeHistory + 5 * 86400) * 1000
    const recentMs = nowMs - 3600_000

    // 直接在全局 ZSet+Hash 预埋一条 185 天前超龄记录和一条 1 小时前记录
    const oldRecord = {
      id: 'ev-expired-185d',
      time: new Date(expiredMs).toISOString(),
      keyId: 'key-ret',
      keyName: '保留期测试Key',
      action: 'add_cost_limit',
      source: 'quick_adjust',
      operator: 'ssx',
      operatorType: 'admin',
      before: { totalCostLimit: 10 },
      after: { totalCostLimit: 20 },
      delta: { amount: 10 },
    }
    const recentRecord = {
      id: 'ev-recent-1h',
      time: new Date(recentMs).toISOString(),
      keyId: 'key-ret',
      keyName: '保留期测试Key',
      action: 'add_cost_limit',
      source: 'quick_adjust',
      operator: 'ssx',
      operatorType: 'admin',
      before: { totalCostLimit: 20 },
      after: { totalCostLimit: 40 },
      delta: { amount: 20 },
    }
    await fakeClient.zadd(RedisKeys.apiKey.changeHistoryIndex, expiredMs, oldRecord.id)
    await fakeClient.hset(RedisKeys.apiKey.changeHistoryItems, oldRecord.id, JSON.stringify(oldRecord))
    await fakeClient.zadd(RedisKeys.apiKey.changeHistoryIndex, recentMs, recentRecord.id)
    await fakeClient.hset(RedisKeys.apiKey.changeHistoryItems, recentRecord.id, JSON.stringify(recentRecord))

    // 1. 查询即使显式传入 300 天前的 startTime，也必须钳位在 180 天内，绝不返回 185 天前的记录
    const queried = await queryGlobalChangeHistory({
      startTime: new Date(nowMs - 300 * 86400 * 1000).toISOString(),
      pageSize: 20,
    })
    assert.deepEqual(
      queried.items.map((item) => item.id),
      ['ev-recent-1h'],
    )

    // 2. 写入一条新记录时，Lua 按 ARGV[7]=minScoreMs 自动清除超龄记录（ZREM + HDEL）
    await appendChangeHistory('key-ret', {
      id: 'ev-fresh-now',
      time: new Date(nowMs).toISOString(),
      action: 'add_cost_limit',
      source: 'quick_adjust',
      operator: 'ssx',
      operatorType: 'admin',
      before: { totalCostLimit: 40 },
      after: { totalCostLimit: 60 },
      delta: { amount: 20 },
    })
    assert.equal(await fakeClient.hget(RedisKeys.apiKey.changeHistoryItems, 'ev-expired-185d'), null)
    assert.equal(await fakeClient.zcard(RedisKeys.apiKey.changeHistoryIndex), 2)

    // 3. 验证 adminAudit.append 可选 ARGV[6]=minScoreMs 同样清理超龄记录
    await fakeClient.zadd(RedisKeys.adminAudit.index, expiredMs, 'audit-old')
    await fakeClient.hset(RedisKeys.adminAudit.items, 'audit-old', JSON.stringify({ id: 'audit-old' }))
    const minScoreMs = nowMs - TTL.adminAudit * 1000
    await fakeClient.eval(
      RedisLua.adminAudit.append,
      2,
      RedisKeys.adminAudit.index,
      RedisKeys.adminAudit.items,
      'audit-new',
      String(nowMs),
      JSON.stringify({ id: 'audit-new' }),
      '10000',
      String(TTL.adminAudit),
      String(minScoreMs),
    )
    assert.equal(await fakeClient.hget(RedisKeys.adminAudit.items, 'audit-old'), null)
    assert.equal(await fakeClient.zcard(RedisKeys.adminAudit.index), 1)
  })
})
