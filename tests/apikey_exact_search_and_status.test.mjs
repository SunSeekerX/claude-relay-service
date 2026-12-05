import { installFinancialLuaFake } from './helpers/financial_lua_fake.js'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { describe, test, beforeEach, afterEach, after } from 'node:test'

// 服务端路由/账号单例模块在顶层初始化时会启动后台 setInterval；
// 必须在首次动态加载前拦截并在测试结束时清理，确保 node --test 自行正常退出。
const importedIntervals = new Set()
const origSetInterval = globalThis.setInterval
globalThis.setInterval = (...args) => {
  const timer = origSetInterval(...args)
  importedIntervals.add(timer)
  timer.unref?.()
  return timer
}

let config
let logger
let redis
let authenticateAdmin
let RedisKeys
let apiKeyService
let apiKeyIndexService
let costRankService
let userService
let apiKeyRouter
let queryCredentialHistory
let queryCustomerCredentialHistory
let rotateCredential
let API_KEY_STATUS_RANK
let getApiKeyStatus
let isApiKeyExpired
let matchesApiKeyStatusFilter
let computeSaltedApiKeyHash
let computeUnsaltedApiKeyHash
let looksLikeApiKeySecret
let resolveApiKeyBySecret
let buildAccessLogPayload
let sanitizeQueryForLog
let sanitizeUrlForLog

try {
  ;({ config } = await import('../config/config.js'))
  ;({ logger } = await import('../src/common/logger.js'))
  ;({ redis } = await import('../src/infra/redis.js'))
  ;({ authenticateAdmin } = await import('../src/infra/middleware_auth.js'))
  ;({ RedisKeys } = await import('../src/infra/redis_key.js'))
  ;({ apiKeyService } = await import('../src/modules/apikey/apikey_service.js'))
  ;({ apiKeyIndexService } = await import('../src/modules/apikey/apikey_index_service.js'))
  ;({ costRankService } = await import('../src/modules/pricing/pricing_cost_rank_service.js'))
  ;({ userService } = await import('../src/modules/user/user_service.js'))
  ;({ router: apiKeyRouter } = await import('../src/modules/apikey/apikey_routes.js'))
  ;({ queryCredentialHistory, queryCustomerCredentialHistory, rotateCredential } =
    await import('../src/modules/apikey/apikey_credential_history.js'))
  ;({ API_KEY_STATUS_RANK, getApiKeyStatus, isApiKeyExpired, matchesApiKeyStatusFilter } =
    await import('../src/modules/apikey/apikey_status.js'))
  ;({ computeSaltedApiKeyHash, computeUnsaltedApiKeyHash, looksLikeApiKeySecret, resolveApiKeyBySecret } =
    await import('../src/modules/apikey/apikey_lookup.js'))
  ;({ buildAccessLogPayload, sanitizeQueryForLog, sanitizeUrlForLog } =
    await import('../src/common/http_access_log.js'))
} finally {
  globalThis.setInterval = origSetInterval
}

const prefix = config.security.apiKeyPrefix || 'cr_'
const makeSecret = (tag) => `${prefix}${crypto.createHash('sha256').update(tag).digest('hex')}`

// 内存 Redis 夹具，隔离测试且不触碰真实 Redis
const createInMemoryRedisFixture = () => {
  const hashes = new Map()
  const strings = new Map()
  const sets = new Map()
  const zsets = new Map()
  const lists = new Map()

  const getSet = (key) => {
    if (!sets.has(key)) sets.set(key, new Set())
    return sets.get(key)
  }

  const client = {
    hget: async (key, field) => hashes.get(key)?.[field] ?? null,
    hgetall: async (key) => (hashes.has(key) ? { ...hashes.get(key) } : {}),
    hset: async (key, ...args) => {
      if (!hashes.has(key)) hashes.set(key, {})
      const target = hashes.get(key)
      if (args.length === 1 && typeof args[0] === 'object') {
        Object.assign(target, args[0])
      } else {
        for (let i = 0; i < args.length; i += 2) {
          target[args[i]] = String(args[i + 1])
        }
      }
      return 1
    },
    hdel: async (key, ...fields) => {
      const target = hashes.get(key)
      if (!target) return 0
      let count = 0
      for (const f of fields) {
        if (f in target) {
          delete target[f]
          count++
        }
      }
      return count
    },
    get: async (key) => strings.get(key) ?? null,
    mget: async (...keys) => {
      const list = Array.isArray(keys[0]) ? keys[0] : keys
      return list.map((k) => strings.get(k) ?? null)
    },
    set: async (key, val) => {
      strings.set(key, String(val))
      return 'OK'
    },
    del: async (...keys) => {
      for (const k of keys) {
        hashes.delete(k)
        strings.delete(k)
        sets.delete(k)
        zsets.delete(k)
        lists.delete(k)
      }
      return keys.length
    },
    expire: async () => 1,
    smembers: async (key) => [...getSet(key)],
    sadd: async (key, ...members) => {
      const s = getSet(key)
      members.forEach((m) => s.add(String(m)))
      return members.length
    },
    srem: async (key, ...members) => {
      const s = getSet(key)
      members.forEach((m) => s.delete(String(m)))
      return members.length
    },
    scard: async (key) => getSet(key).size,
    zadd: async (key, score, member) => {
      if (!zsets.has(key)) zsets.set(key, new Map())
      zsets.get(key).set(String(member), Number(score))
      return 1
    },
    zrem: async (key, member) => {
      zsets.get(key)?.delete(String(member))
      return 1
    },
    zcard: async (key) => zsets.get(key)?.size ?? 0,
    zrange: async (key, start, end) => {
      const entries = [...(zsets.get(key)?.entries() || [])].sort((a, b) => a[1] - b[1]).map(([m]) => m)
      return end === -1 ? entries.slice(start) : entries.slice(start, end + 1)
    },
    zrevrange: async (key, start, end) => {
      const entries = [...(zsets.get(key)?.entries() || [])].sort((a, b) => b[1] - a[1]).map(([m]) => m)
      return end === -1 ? entries.slice(start) : entries.slice(start, end + 1)
    },
    eval: async () => 1,
    lrange: async (key, start, end) => (lists.get(key) ?? []).slice(start, end < 0 ? undefined : end + 1),
    rpush: async (key, ...items) => {
      const list = lists.get(key) ?? []
      list.push(...items)
      lists.set(key, list)
      return list.length
    },
    zrangebyscore: async (key, min, max) =>
      [...(zsets.get(key)?.entries() ?? [])]
        .filter(
          ([, score]) =>
            score >= Number(min === '-inf' ? -Infinity : min) && score < Number(String(max).replace(/^\(/, '')),
        )
        .map(([id]) => id),
    incr: async () => 1,
    lpush: async () => 1,
    ltrim: async () => 'OK',
    scan: async (_cursor, _matchFlag, pattern) => {
      const regex = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`)
      const matched = [...hashes.keys(), ...strings.keys(), ...sets.keys()].filter((k) => regex.test(k))
      return ['0', [...new Set(matched)]]
    },
    pipeline: () => {
      const ops = []
      const pipe = {
        eval: (...args) => {
          ops.push(() => client.eval(...args))
          return pipe
        },
        get: (k) => {
          ops.push(() => client.get(k))
          return pipe
        },
        hget: (k, f) => {
          ops.push(() => client.hget(k, f))
          return pipe
        },
        hmget: (k, ...fs) => {
          ops.push(async () => {
            const h = hashes.get(k) || {}
            return fs.map((f) => h[f] ?? null)
          })
          return pipe
        },
        hgetall: (k) => {
          ops.push(() => client.hgetall(k))
          return pipe
        },
        hset: (k, ...a) => {
          ops.push(() => client.hset(k, ...a))
          return pipe
        },
        del: (...ks) => {
          ops.push(() => client.del(...ks))
          return pipe
        },
        sadd: (k, ...m) => {
          ops.push(() => client.sadd(k, ...m))
          return pipe
        },
        srem: (k, ...m) => {
          ops.push(() => client.srem(k, ...m))
          return pipe
        },
        scard: (k) => {
          ops.push(() => client.scard(k))
          return pipe
        },
        zadd: (k, s, m) => {
          ops.push(() => client.zadd(k, s, m))
          return pipe
        },
        zcard: (k) => {
          ops.push(() => client.zcard(k))
          return pipe
        },
        zrem: (k, m) => {
          ops.push(() => client.zrem(k, m))
          return pipe
        },
        expire: (k, t) => {
          ops.push(() => client.expire(k, t))
          return pipe
        },
        incr: (k) => {
          ops.push(() => client.incr(k))
          return pipe
        },
        lpush: (k, v) => {
          ops.push(() => client.lpush(k, v))
          return pipe
        },
        ltrim: (k, s, e) => {
          ops.push(() => client.ltrim(k, s, e))
          return pipe
        },
        exec: async () => {
          const out = []
          for (const fn of ops) {
            out.push([null, await fn()])
          }
          return out
        },
      }
      return pipe
    },
    multi: () => client.pipeline(),
    duplicate: () => client,
    connect: async () => {},
    disconnect: () => {},
    watch: async () => {},
  }

  return { client: installFinancialLuaFake(client), hashes, strings, sets, zsets }
}

const findRouteHandler = (method, routePath) => {
  const layer = apiKeyRouter.stack.find(
    (entry) => entry.route && entry.route.path === routePath && entry.route.methods[method],
  )
  assert.ok(layer, `Route ${method.toUpperCase()} ${routePath} not found`)
  return layer.route.stack[layer.route.stack.length - 1].handle
}

const invokeRoute = async (method, routePath, { query = {}, params = {}, body = {}, headers = {} } = {}) => {
  const handler = findRouteHandler(method, routePath)
  const req = {
    query,
    params,
    body,
    headers,
    admin: { username: 'admin' },
    session: { admin: { username: 'admin' } },
    ip: '127.0.0.1',
  }
  const res = {
    statusCode: 200,
    payload: null,
    status(code) {
      this.statusCode = code
      return this
    },
    json(data) {
      this.payload = data
      return this
    },
  }
  await handler(req, res, (err) => {
    if (err) throw err
  })
  return res
}

describe('API Key 状态区分（直接禁用 vs 自然过期）纯函数逻辑', () => {
  const now = Date.parse('2026-12-04T04:00:00.000Z')
  const past = '2026-12-01T00:00:00.000Z'
  const future = '2026-12-30T00:00:00.000Z'

  test('严格区分活跃、已过期、已禁用（含禁用且过期）、已删除与待激活', () => {
    assert.equal(getApiKeyStatus({ isActive: true, expiresAt: future }, now), 'active')
    assert.equal(getApiKeyStatus({ isActive: 'true', expiresAt: '' }, now), 'active')
    assert.equal(
      getApiKeyStatus({ isActive: true, expirationMode: 'activation', isActivated: false, expiresAt: '' }, now),
      'active',
    )
    assert.equal(isApiKeyExpired({ expirationMode: 'activation', isActivated: false, expiresAt: '' }, now), false)
    // 即使 activation 未激活标志为 false，只要已有显式过去 expiresAt 也按过期处理
    assert.equal(
      getApiKeyStatus({ isActive: true, expirationMode: 'activation', isActivated: false, expiresAt: past }, now),
      'expired',
    )
    assert.equal(isApiKeyExpired({ expirationMode: 'activation', isActivated: false, expiresAt: past }, now), true)

    // 自然过期：isActive 仍为 true，仅 expiresAt 已过
    assert.equal(getApiKeyStatus({ isActive: true, expiresAt: past }, now), 'expired')
    assert.equal(isApiKeyExpired({ isActive: true, expiresAt: past }, now), true)

    // 直接禁用（如退款）：优先级高于自然过期
    assert.equal(getApiKeyStatus({ isActive: false, expiresAt: future }, now), 'disabled')
    assert.equal(getApiKeyStatus({ isActive: false, expiresAt: past }, now), 'disabled')
    assert.equal(isApiKeyExpired({ isActive: false, expiresAt: past }, now), true)

    // 已删除优先级最高
    assert.equal(getApiKeyStatus({ isDeleted: true, isActive: true, expiresAt: future }, now), 'deleted')

    // 排序权重：活跃 > 已过期 > 已禁用 > 已删除
    assert.ok(API_KEY_STATUS_RANK.active > API_KEY_STATUS_RANK.expired)
    assert.ok(API_KEY_STATUS_RANK.expired > API_KEY_STATUS_RANK.disabled)
    assert.ok(API_KEY_STATUS_RANK.disabled > API_KEY_STATUS_RANK.deleted)
  })

  test('matchesApiKeyStatusFilter 支持 active/expired/disabled 与旧 isActive 参数', () => {
    const activeKey = { isActive: true, expiresAt: future }
    const expiredKey = { isActive: true, expiresAt: past }
    const disabledKey = { isActive: false, expiresAt: future }
    const disabledExpiredKey = { isActive: false, expiresAt: past }

    assert.equal(matchesApiKeyStatusFilter(activeKey, 'active', '', now), true)
    assert.equal(matchesApiKeyStatusFilter(expiredKey, 'active', '', now), false)
    assert.equal(matchesApiKeyStatusFilter(expiredKey, 'expired', '', now), true)
    assert.equal(matchesApiKeyStatusFilter(disabledExpiredKey, 'expired', '', now), false)
    assert.equal(matchesApiKeyStatusFilter(disabledKey, 'disabled', '', now), true)
    assert.equal(matchesApiKeyStatusFilter(disabledExpiredKey, 'disabled', '', now), true)

    // 兼容旧 isActive 筛选
    assert.equal(matchesApiKeyStatusFilter(expiredKey, '', 'true', now), true)
    assert.equal(matchesApiKeyStatusFilter(disabledKey, '', 'false', now), true)
  })
})

describe('精确 API Key 检索、状态筛选与禁用/过期解耦集成测试', () => {
  let fixture
  let origClient
  let origConnected
  let origIndexReady
  let origGetSortedKeyIds
  let origGetBatchKeyCosts
  let origGetRankStatus
  let origCalcCustomCosts
  let origGetUserById

  const seedKey = async ({
    id,
    name,
    secret,
    isActive = 'true',
    expiresAt = '',
    isDeleted = 'false',
    tags = [],
    expirationMode = 'fixed',
    isActivated = 'true',
    useUnsaltedHash = false,
    oldSecret = null,
    omitFromHashMap = false,
  }) => {
    const hashed = useUnsaltedHash ? computeUnsaltedApiKeyHash(secret) : computeSaltedApiKeyHash(secret)
    const data = {
      id,
      name,
      apiKey: hashed,
      isActive: String(isActive),
      expiresAt,
      isDeleted: String(isDeleted),
      tags: JSON.stringify(tags),
      expirationMode,
      isActivated: String(isActivated),
      createdAt: '2026-12-01T00:00:00.000Z',
      createdBy: 'admin',
      totalCostLimit: '10',
      dailyCostLimit: '0',
      weeklyOpusCostLimit: '0',
    }
    await fixture.client.hset(RedisKeys.apiKey.byId(id), data)
    if (isDeleted === 'true' || isDeleted === true) {
      await fixture.client.sadd(RedisKeys.apiKey.set.deleted, id)
    } else if (!omitFromHashMap) {
      await fixture.client.hset(RedisKeys.apiKey.hashMap, hashed, id)
    }
    if (oldSecret) {
      await fixture.client.set(RedisKeys.apiKeyHistory.byHash(computeSaltedApiKeyHash(oldSecret)), id)
    }
    return data
  }

  beforeEach(() => {
    fixture = createInMemoryRedisFixture()
    origClient = redis.client
    origConnected = redis.isConnected
    origIndexReady = apiKeyIndexService.isIndexReady
    origGetSortedKeyIds = costRankService.getSortedKeyIds
    origGetBatchKeyCosts = costRankService.getBatchKeyCosts
    origGetRankStatus = costRankService.getRankStatus
    origCalcCustomCosts = costRankService.calculateCustomRangeCosts
    origGetUserById = userService.getUserById

    redis.client = fixture.client
    redis.isConnected = true
    apiKeyIndexService.init(redis)
    apiKeyIndexService.isIndexReady = async () => false
    userService.getUserById = async () => null
  })

  afterEach(() => {
    redis.client = origClient
    redis.isConnected = origConnected
    apiKeyIndexService.isIndexReady = origIndexReady
    costRankService.getSortedKeyIds = origGetSortedKeyIds
    costRankService.getBatchKeyCosts = origGetBatchKeyCosts
    costRankService.getRankStatus = origGetRankStatus
    costRankService.calculateCustomRangeCosts = origCalcCustomCosts
    userService.getUserById = origGetUserById
  })

  test('resolveApiKeyBySecret 支持当前加盐哈希、无盐哈希、历史旧 Key 与旧软删 Key', async () => {
    const activeSecret = makeSecret('active-1')
    const unsaltedSecret = makeSecret('unsalted-1')
    const currentAfterRotate = makeSecret('rotated-new')
    const oldBeforeRotate = makeSecret('rotated-old')
    const legacyDeletedSecret = makeSecret('legacy-deleted')

    await seedKey({ id: 'k-active', name: 'Active Key', secret: activeSecret })
    await seedKey({ id: 'k-unsalted', name: 'Unsalted Key', secret: unsaltedSecret, useUnsaltedHash: true })
    await seedKey({ id: 'k-rotated', name: 'Rotated Key', secret: currentAfterRotate, oldSecret: oldBeforeRotate })
    await seedKey({
      id: 'k-deleted',
      name: 'Legacy Deleted Key',
      secret: legacyDeletedSecret,
      isDeleted: 'true',
      isActive: 'false',
    })

    assert.equal(looksLikeApiKeySecret(activeSecret), true)
    assert.equal(looksLikeApiKeySecret('normal-key-name'), false)

    assert.deepEqual(await resolveApiKeyBySecret(activeSecret), { keyId: 'k-active', matchedBy: 'current' })
    assert.deepEqual(await resolveApiKeyBySecret(unsaltedSecret), { keyId: 'k-unsalted', matchedBy: 'current' })
    assert.deepEqual(await resolveApiKeyBySecret(oldBeforeRotate), { keyId: 'k-rotated', matchedBy: 'history' })
    assert.equal(await resolveApiKeyBySecret(legacyDeletedSecret), null)
    assert.deepEqual(await resolveApiKeyBySecret(legacyDeletedSecret, { scanDeletedFallback: true }), {
      keyId: 'k-deleted',
      matchedBy: 'current',
    })
    assert.equal(await resolveApiKeyBySecret(makeSecret('nonexistent')), null)
  })

  test('cleanupExpiredKeys 不再将自然过期 Key 的 isActive 置为 false，且认证明确区分禁用与过期', async () => {
    const expiredSecret = makeSecret('expired-auth')
    const disabledSecret = makeSecret('disabled-auth')
    const disabledExpiredSecret = makeSecret('disabled-expired-auth')
    const pastIso = new Date(Date.now() - 86400 * 1000).toISOString()
    const futureIso = new Date(Date.now() + 86400 * 1000).toISOString()

    await seedKey({ id: 'k-exp', name: 'Expired Only', secret: expiredSecret, isActive: 'true', expiresAt: pastIso })
    await seedKey({
      id: 'k-dis',
      name: 'Refund Disabled',
      secret: disabledSecret,
      isActive: 'false',
      expiresAt: futureIso,
    })
    await seedKey({
      id: 'k-dis-exp',
      name: 'Refund Disabled And Expired',
      secret: disabledExpiredSecret,
      isActive: 'false',
      expiresAt: pastIso,
    })

    const cleaned = await apiKeyService.cleanupExpiredKeys()
    assert.equal(cleaned, 0)
    assert.equal((await redis.getApiKey('k-exp')).isActive, 'true')

    const expRes = await apiKeyService.validateApiKey(expiredSecret)
    assert.equal(expRes.valid, false)
    assert.equal(expRes.error, 'API key has expired')

    const disRes = await apiKeyService.validateApiKey(disabledSecret)
    assert.equal(disRes.valid, false)
    assert.equal(disRes.error, 'API key is disabled')

    const disExpRes = await apiKeyService.validateApiKey(disabledExpiredSecret)
    assert.equal(disExpRes.valid, false)
    assert.equal(disExpRes.error, 'API key is disabled')

    // _validateKeyUsableStatus 也严格区分禁用与过期（含旧数据无 isActivated 字段时）
    const legacyExpiredStatus = await apiKeyService._validateKeyUsableStatus({
      id: 'k-legacy-exp',
      name: 'Legacy Exp',
      isActive: 'true',
      expiresAt: pastIso,
    })
    assert.equal(legacyExpiredStatus.valid, false)
    assert.match(legacyExpiredStatus.error, /已过期/)

    const disabledStatus = await apiKeyService._validateKeyUsableStatus({
      id: 'k-dis',
      name: 'Refund Disabled',
      isActive: 'false',
      expiresAt: pastIso,
    })
    assert.equal(disabledStatus.valid, false)
    assert.match(disabledStatus.error, /已被禁用/)
  })

  test('GET /admin/api-keys 支持精确 Key 搜索（含历史旧 Key、已删除提示、被筛选提示及费用排序绕过）', async () => {
    const activeSecret = makeSecret('route-active')
    const expiredSecret = makeSecret('route-expired')
    const disabledSecret = makeSecret('route-disabled')
    const rotatedOldSecret = makeSecret('route-rotated-old')
    const deletedSecret = makeSecret('route-deleted')
    const pastIso = new Date(Date.now() - 3600 * 1000).toISOString()
    const futureIso = new Date(Date.now() + 86400 * 1000).toISOString()

    await seedKey({
      id: 'k-act',
      name: 'Alpha Active',
      secret: activeSecret,
      isActive: 'true',
      expiresAt: futureIso,
      oldSecret: rotatedOldSecret,
      tags: ['vip'],
    })
    await seedKey({
      id: 'k-exp',
      name: 'Beta Expired',
      secret: expiredSecret,
      isActive: 'true',
      expiresAt: pastIso,
    })
    await seedKey({
      id: 'k-dis',
      name: 'Gamma Refunded',
      secret: disabledSecret,
      isActive: 'false',
      expiresAt: futureIso,
    })
    await seedKey({
      id: 'k-del',
      name: 'Delta Deleted',
      secret: deletedSecret,
      isActive: 'false',
      isDeleted: 'true',
    })

    // 1) exactKey 精确查当前 Key（即使 sortBy=cost 且未就绪也直接返回）
    const exactRes = await invokeRoute('get', '/api-keys', {
      query: { searchMode: 'exactKey', search: disabledSecret, sortBy: 'cost' },
    })
    assert.equal(exactRes.statusCode, 200)
    assert.equal(exactRes.payload.data.items.length, 1)
    assert.equal(exactRes.payload.data.items[0].id, 'k-dis')
    assert.equal(exactRes.payload.data.items[0].status, 'disabled')
    assert.deepEqual(exactRes.payload.data.exactKeyMatch, {
      found: true,
      keyId: 'k-dis',
      keyName: 'Gamma Refunded',
      matchedBy: 'current',
      isDeleted: false,
      status: 'disabled',
      filteredOut: false,
    })

    // 2) exactKey 查历史旧 Key：定位到当前 Key 并标记 matchedBy=history
    const historyRes = await invokeRoute('get', '/api-keys', {
      query: { searchMode: 'exactKey', search: rotatedOldSecret },
    })
    assert.equal(historyRes.payload.data.items.length, 1)
    assert.equal(historyRes.payload.data.items[0].id, 'k-act')
    assert.equal(historyRes.payload.data.exactKeyMatch.matchedBy, 'history')

    // 3) exactKey 查已删除 Key：items 为空但返回 isDeleted=true 供前端一键跳转
    const deletedRes = await invokeRoute('get', '/api-keys', {
      query: { searchMode: 'exactKey', search: deletedSecret },
    })
    assert.equal(deletedRes.payload.data.items.length, 0)
    assert.equal(deletedRes.payload.data.exactKeyMatch.found, true)
    assert.equal(deletedRes.payload.data.exactKeyMatch.isDeleted, true)

    // 4) exactKey 命中但被 status 筛选过滤：返回 filteredOut=true
    const filteredOutRes = await invokeRoute('get', '/api-keys', {
      query: { searchMode: 'exactKey', search: disabledSecret, status: 'active' },
    })
    assert.equal(filteredOutRes.payload.data.items.length, 0)
    assert.equal(filteredOutRes.payload.data.exactKeyMatch.filteredOut, true)
    assert.equal(filteredOutRes.payload.data.exactKeyMatch.status, 'disabled')

    // 5) 默认 searchMode=apiKey 下直接粘贴完整 Key 也能精确命中
    const defaultModePaste = await invokeRoute('get', '/api-keys', {
      query: { searchMode: 'apiKey', search: expiredSecret },
    })
    assert.equal(defaultModePaste.payload.data.items.length, 1)
    assert.equal(defaultModePaste.payload.data.items[0].id, 'k-exp')
    assert.equal(defaultModePaste.payload.data.items[0].status, 'expired')

    // 6) status 筛选严格区分 active / expired / disabled，以及 status 排序
    const activeOnly = await invokeRoute('get', '/api-keys', { query: { status: 'active' } })
    assert.deepEqual(
      activeOnly.payload.data.items.map((i) => i.id),
      ['k-act'],
    )
    const expiredOnly = await invokeRoute('get', '/api-keys', { query: { status: 'expired' } })
    assert.deepEqual(
      expiredOnly.payload.data.items.map((i) => i.id),
      ['k-exp'],
    )
    const disabledOnly = await invokeRoute('get', '/api-keys', { query: { status: 'disabled' } })
    assert.deepEqual(
      disabledOnly.payload.data.items.map((i) => i.id),
      ['k-dis'],
    )
    const sortedByStatus = await invokeRoute('get', '/api-keys', {
      query: { sortBy: 'status', sortOrder: 'desc' },
    })
    assert.deepEqual(
      sortedByStatus.payload.data.items.map((i) => i.id),
      ['k-act', 'k-exp', 'k-dis'],
    )

    // 7) 费用排序路径也同步支持 status 筛选
    costRankService.getRankStatus = async () => ({ '7days': { status: 'ready' } })
    costRankService.getSortedKeyIds = async () => ['k-dis', 'k-exp', 'k-act']
    costRankService.getBatchKeyCosts = async () =>
      new Map([
        ['k-dis', 5],
        ['k-exp', 3],
        ['k-act', 1],
      ])
    const costExpiredOnly = await invokeRoute('get', '/api-keys', {
      query: { sortBy: 'cost', costTimeRange: '7days', status: 'expired' },
    })
    assert.deepEqual(
      costExpiredOnly.payload.data.items.map((i) => i.id),
      ['k-exp'],
    )

    // 8) 已删除列表也支持按完整 Key 精确搜索
    const origEnrich = apiKeyService._enrichApiKeysWithStats
    apiKeyService._enrichApiKeysWithStats = async (items) => items
    try {
      const deletedListSearch = await apiKeyService.getDeletedApiKeysPaginated({
        page: 1,
        pageSize: 20,
        search: deletedSecret,
      })
      assert.equal(deletedListSearch.items.length, 1)
      assert.equal(deletedListSearch.items[0].id, 'k-del')
    } finally {
      apiKeyService._enrichApiKeysWithStats = origEnrich
    }
  })

  test('改过期时间/续期/快捷调整与手动禁用解耦：默认不隐式改写 isActive，显式要求才恢复启用', async () => {
    const pastIso = new Date(Date.now() - 3600 * 1000).toISOString()
    const futureIso = new Date(Date.now() + 7 * 86400 * 1000).toISOString()

    await seedKey({ id: 'k-active', name: 'Normal Active', secret: makeSecret('edit-active'), isActive: 'true' })
    await seedKey({
      id: 'k-refund',
      name: 'Refund Disabled',
      secret: makeSecret('edit-refund'),
      isActive: 'false',
      expiresAt: pastIso,
    })

    // 1) PUT 设为过去时间：只改 expiresAt，不把 isActive 翻成 false（状态变为 expired 而非 disabled）
    const putPast = await invokeRoute('put', '/api-keys/:keyId', {
      params: { keyId: 'k-active' },
      body: { expiresAt: pastIso },
    })
    assert.equal(putPast.statusCode, 200)
    assert.equal((await redis.getApiKey('k-active')).isActive, 'true')
    assert.equal(getApiKeyStatus(await redis.getApiKey('k-active')), 'expired')

    // 2) PUT 续期手动禁用的退款 Key（未传 isActive）：保持 isActive=false，避免误解封
    const putRenewDisabled = await invokeRoute('put', '/api-keys/:keyId', {
      params: { keyId: 'k-refund' },
      body: { expiresAt: futureIso },
    })
    assert.equal(putRenewDisabled.statusCode, 200)
    assert.equal((await redis.getApiKey('k-refund')).isActive, 'false')

    // 3) PATCH /expiration 设为过去时间也不翻 isActive，设为未来也不自动解封禁用 Key
    const patchPast = await invokeRoute('patch', '/api-keys/:keyId/expiration', {
      params: { keyId: 'k-active' },
      body: { expiresAt: pastIso },
    })
    assert.equal(patchPast.statusCode, 200)
    assert.equal((await redis.getApiKey('k-active')).isActive, 'true')

    const patchFutureDisabled = await invokeRoute('patch', '/api-keys/:keyId/expiration', {
      params: { keyId: 'k-refund' },
      body: { expiresAt: futureIso },
    })
    assert.equal(patchFutureDisabled.statusCode, 200)
    assert.equal((await redis.getApiKey('k-refund')).isActive, 'false')

    // 4) POST /quick-adjust 默认不解封手动禁用 Key
    const quickDefault = await invokeRoute('post', '/api-keys/:keyId/quick-adjust', {
      params: { keyId: 'k-refund' },
      body: { extendAmount: 7, extendUnit: 'days' },
    })
    assert.equal(quickDefault.statusCode, 200)
    assert.equal((await redis.getApiKey('k-refund')).isActive, 'false')
    assert.equal(quickDefault.payload.data.isActive, false)

    // 5) 显式传 enableKey=true 时才解除手动禁用
    const quickEnable = await invokeRoute('post', '/api-keys/:keyId/quick-adjust', {
      params: { keyId: 'k-refund' },
      body: { extendAmount: 7, extendUnit: 'days', enableKey: true },
    })
    assert.equal(quickEnable.statusCode, 200)
    assert.equal((await redis.getApiKey('k-refund')).isActive, 'true')
    assert.equal(quickEnable.payload.data.isActive, true)

    // 6) PATCH /expiration 传 enableKey=true 与 PUT 显式传 isActive=true 均正确解除禁用
    await seedKey({
      id: 'k-refund-2',
      name: 'Refund 2',
      secret: makeSecret('edit-refund-2'),
      isActive: 'false',
      expiresAt: pastIso,
    })
    const patchEnable = await invokeRoute('patch', '/api-keys/:keyId/expiration', {
      params: { keyId: 'k-refund-2' },
      body: { expiresAt: futureIso, enableKey: true },
    })
    assert.equal(patchEnable.statusCode, 200)
    assert.equal((await redis.getApiKey('k-refund-2')).isActive, 'true')

    // 7) quick-adjust 仅调整额度 + enableKey=true 也能同步解除禁用
    await seedKey({
      id: 'k-refund-3',
      name: 'Refund 3',
      secret: makeSecret('edit-refund-3'),
      isActive: 'false',
    })
    const quickCostEnable = await invokeRoute('post', '/api-keys/:keyId/quick-adjust', {
      params: { keyId: 'k-refund-3' },
      body: { addCostLimit: 5, enableKey: true },
    })
    assert.equal(quickCostEnable.statusCode, 200)
    assert.equal((await redis.getApiKey('k-refund-3')).isActive, 'true')
    assert.equal(quickCostEnable.payload.data.isActive, true)
  })

  test('仪表盘 getApiKeyCount 活跃计数排除已过期、手动禁用与已删除 Key', async () => {
    const pastIso = new Date(Date.now() - 3600 * 1000).toISOString()
    const futureIso = new Date(Date.now() + 86400 * 1000).toISOString()

    await seedKey({
      id: 'c-active',
      name: 'Active',
      secret: makeSecret('c-active'),
      isActive: 'true',
      expiresAt: futureIso,
    })
    await seedKey({
      id: 'c-unactivated',
      name: 'Pending Activation',
      secret: makeSecret('c-unact'),
      isActive: 'true',
      expirationMode: 'activation',
      isActivated: 'false',
    })
    await seedKey({
      id: 'c-expired',
      name: 'Expired',
      secret: makeSecret('c-exp'),
      isActive: 'true',
      expiresAt: pastIso,
    })
    await seedKey({
      id: 'c-disabled',
      name: 'Disabled',
      secret: makeSecret('c-dis'),
      isActive: 'false',
      expiresAt: futureIso,
    })
    await seedKey({
      id: 'c-deleted',
      name: 'Deleted',
      secret: makeSecret('c-del'),
      isActive: 'false',
      isDeleted: 'true',
    })

    const count = await redis.getApiKeyCount()
    assert.equal(count.total, 4)
    assert.equal(count.active, 2)
  })

  test('Key 轨迹查询兼容加盐哈希 Key，且自助换 Key/查轨迹拒绝自然过期 Key', async () => {
    const saltedSecret = makeSecret('history-salted')
    const expiredSecret = makeSecret('history-expired')
    const pastIso = new Date(Date.now() - 3600 * 1000).toISOString()

    await seedKey({ id: 'h-salted', name: 'Salted Normal', secret: saltedSecret, isActive: 'true' })
    await seedKey({
      id: 'h-expired',
      name: 'Expired Self',
      secret: expiredSecret,
      isActive: 'true',
      expiresAt: pastIso,
      useUnsaltedHash: true,
    })

    const historyLookup = await queryCredentialHistory({ apiKey: saltedSecret })
    assert.equal(historyLookup.target?.keyId, 'h-salted')
    assert.equal(historyLookup.target?.keyName, 'Salted Normal')

    await assert.rejects(
      rotateCredential({
        apiKey: expiredSecret,
        requestId: crypto.randomUUID(),
        actor: { kind: 'key', ip: '127.0.0.1' },
      }),
      /已过期/,
    )

    await assert.rejects(
      queryCustomerCredentialHistory({
        apiKey: expiredSecret,
        ip: '127.0.0.1',
      }),
      /不存在或无权查看/,
    )
  })

  test('费用排序 custom 模式与索引模式 status=disabled 筛选均一致', async () => {
    const pastIso = new Date(Date.now() - 3600 * 1000).toISOString()
    const futureIso = new Date(Date.now() + 86400 * 1000).toISOString()

    await seedKey({ id: 'f-act', name: 'Act', secret: makeSecret('f-act'), isActive: 'true', expiresAt: futureIso })
    await seedKey({ id: 'f-exp', name: 'Exp', secret: makeSecret('f-exp'), isActive: 'true', expiresAt: pastIso })
    await seedKey({ id: 'f-dis', name: 'Dis', secret: makeSecret('f-dis'), isActive: 'false', expiresAt: futureIso })

    costRankService.calculateCustomRangeCosts = async () =>
      new Map([
        ['f-dis', 20],
        ['f-exp', 10],
        ['f-act', 5],
      ])
    const customDisabled = await invokeRoute('get', '/api-keys', {
      query: {
        sortBy: 'cost',
        costTimeRange: 'custom',
        costStartDate: '2026-12-01',
        costEndDate: '2026-12-04',
        status: 'disabled',
      },
    })
    assert.deepEqual(
      customDisabled.payload.data.items.map((i) => i.id),
      ['f-dis'],
    )

    // 索引就绪时 status=disabled 走 queryWithIndex({ isActive: false })
    const origQueryWithIndex = apiKeyIndexService.queryWithIndex
    let capturedIndexOpts = null
    apiKeyIndexService.isIndexReady = async () => true
    apiKeyIndexService.queryWithIndex = async (opts) => {
      capturedIndexOpts = opts
      return {
        items: [{ id: 'f-dis', name: 'Dis', isActive: false, expiresAt: futureIso }],
        pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        availableTags: [],
      }
    }
    try {
      const idxRes = await invokeRoute('get', '/api-keys', { query: { status: 'disabled' } })
      assert.equal(capturedIndexOpts?.isActive, false)
      assert.deepEqual(
        idxRes.payload.data.items.map((i) => i.id),
        ['f-dis'],
      )
    } finally {
      apiKeyIndexService.queryWithIndex = origQueryWithIndex
    }
  })

  test('未激活 activation Key 经 PUT 设置过去过期时间后立即失效且首次认证不会延期', async () => {
    const secret = makeSecret('unactivated-put-past')
    const pastIso = new Date(Date.now() - 2 * 3600 * 1000).toISOString()

    await seedKey({
      id: 'k-unact',
      name: 'Unactivated Key',
      secret,
      isActive: 'true',
      expirationMode: 'activation',
      isActivated: 'false',
      activationDays: '30',
      expiresAt: '',
    })

    // 未激活且无 expiresAt 时为活跃态
    assert.equal(getApiKeyStatus(await redis.getApiKey('k-unact')), 'active')

    // 通过 PUT 显式设置过去的过期时间
    const putRes = await invokeRoute('put', '/api-keys/:keyId', {
      params: { keyId: 'k-unact' },
      body: { expiresAt: pastIso },
    })
    assert.equal(putRes.payload.code, 200)

    const afterPut = await redis.getApiKey('k-unact')
    assert.equal(afterPut.isActivated, 'true')
    assert.equal(afterPut.expiresAt, pastIso)
    assert.equal(getApiKeyStatus(afterPut), 'expired')

    // 首次认证必须因过期被拒绝，且不会按 activationDays 把 expiresAt 改到未来
    const authRes = await apiKeyService.validateApiKey(secret)
    assert.equal(authRes.valid, false)
    assert.equal(authRes.error, 'API key has expired')
    assert.equal((await redis.getApiKey('k-unact')).expiresAt, pastIso)

    // 兜底：若库中已有未激活但含显式过去 expiresAt 的记录，同样不可通过首次认证延期
    const legacySecret = makeSecret('unactivated-legacy-past')
    await seedKey({
      id: 'k-unact-legacy',
      name: 'Legacy Unact With Past Expiry',
      secret: legacySecret,
      isActive: 'true',
      expirationMode: 'activation',
      isActivated: 'false',
      activationDays: '30',
      expiresAt: pastIso,
    })
    const legacyAuth = await apiKeyService.validateApiKey(legacySecret)
    assert.equal(legacyAuth.valid, false)
    assert.equal(legacyAuth.error, 'API key has expired')
    assert.equal((await redis.getApiKey('k-unact-legacy')).expiresAt, pastIso)
  })

  test('支持通过 X-Api-Key-Search 请求头执行精确搜索（不将完整 Key 放入 URL 查询串）', async () => {
    const activeSecret = makeSecret('hdr-active')
    const deletedSecret = makeSecret('hdr-deleted')
    const futureIso = new Date(Date.now() + 86400 * 1000).toISOString()

    await seedKey({
      id: 'k-hdr-active',
      name: 'Header Active',
      secret: activeSecret,
      isActive: 'true',
      expiresAt: futureIso,
    })
    await seedKey({
      id: 'k-hdr-deleted',
      name: 'Header Deleted',
      secret: deletedSecret,
      isActive: 'false',
      isDeleted: 'true',
      deletedAt: new Date().toISOString(),
    })

    const res = await invokeRoute('get', '/api-keys', {
      query: { searchMode: 'exactKey' },
      headers: { 'x-api-key-search': encodeURIComponent(activeSecret) },
    })
    assert.equal(res.payload.data.items.length, 1)
    assert.equal(res.payload.data.items[0].id, 'k-hdr-active')

    const delRes = await invokeRoute('get', '/api-keys/deleted', {
      query: { page: '1', pageSize: '20' },
      headers: { 'x-api-key-search': encodeURIComponent(deletedSecret) },
    })
    assert.equal(delRes.payload.data.apiKeys.length, 1)
    assert.equal(delRes.payload.data.apiKeys[0].id, 'k-hdr-deleted')
  })
})

describe('访问日志与认证错误日志脱敏（防止精确 Key 搜索泄露明文）', () => {
  test('exactKey 模式、默认前缀与自定义 apiKeyPrefix 均在 query/URL 日志中被脱敏，普通名称保留原文', () => {
    const secret = makeSecret('log-mask-check')
    const exactQuery = `searchMode=exactKey&search=${encodeURIComponent(secret)}&page=1`
    const maskedExact = sanitizeQueryForLog(exactQuery)
    assert.equal(maskedExact.includes(secret), false)
    assert.match(maskedExact, /searchMode=exactKey/)

    const defaultModeSecretQuery = `searchMode=apiKey&search=${encodeURIComponent(secret)}`
    assert.equal(sanitizeQueryForLog(defaultModeSecretQuery).includes(secret), false)

    const historyQuery = `apiKey=${encodeURIComponent(secret)}&page=1`
    assert.equal(sanitizeQueryForLog(historyQuery).includes(secret), false)

    const normalNameQuery = 'searchMode=apiKey&search=alice&page=1'
    assert.equal(sanitizeQueryForLog(normalNameQuery), normalNameQuery)

    const payload = buildAccessLogPayload({
      statusCode: 200,
      method: 'GET',
      url: '/admin/api-keys',
      durationMs: 12,
      contentLength: 100,
      requestId: 'req-1',
      query: exactQuery,
    })
    assert.equal(String(payload.fileMeta.query).includes(secret), false)

    // 自定义 apiKeyPrefix（如 company_）在默认 apiKey 模式与已删除搜索下同样被脱敏
    const origPrefix = config.security.apiKeyPrefix
    config.security.apiKeyPrefix = 'company_'
    try {
      const customSecret = `company_${crypto.createHash('sha256').update('custom-prefix-secret').digest('hex')}`
      const customDefaultQuery = `searchMode=apiKey&search=${encodeURIComponent(customSecret)}&page=1`
      const customDeletedUrl = `/admin/api-keys/deleted?page=1&search=${encodeURIComponent(customSecret)}`

      assert.equal(sanitizeQueryForLog(customDefaultQuery).includes(customSecret), false)
      assert.equal(sanitizeUrlForLog(customDeletedUrl).includes(customSecret), false)

      const customPayload = buildAccessLogPayload({
        statusCode: 200,
        method: 'GET',
        url: '/admin/api-keys',
        durationMs: 8,
        contentLength: 120,
        requestId: 'req-2',
        query: customDefaultQuery,
      })
      assert.equal(String(customPayload.fileMeta.query).includes(customSecret), false)
    } finally {
      config.security.apiKeyPrefix = origPrefix
    }
  })

  test('authenticateAdmin 遇到 Redis 异常时，错误日志中的 url 字段已脱敏且不泄露完整 Key', async () => {
    const origGetSession = redis.getSession
    const origLoggerError = logger.error
    const origPrefix = config.security.apiKeyPrefix
    const loggedEntries = []

    redis.getSession = async () => {
      throw new Error('Redis connection timeout')
    }
    logger.error = (...args) => {
      loggedEntries.push(args)
    }

    try {
      const validAdminToken = 'a'.repeat(64)
      const defaultSecret = makeSecret('admin-auth-err-default')
      const req1 = {
        headers: { authorization: `Bearer ${validAdminToken}` },
        cookies: {},
        ip: '127.0.0.1',
        originalUrl: `/admin/api-keys?searchMode=exactKey&search=${encodeURIComponent(defaultSecret)}`,
        get: () => 'TestAgent/1.0',
      }
      const res1 = {
        statusCode: 200,
        status(code) {
          this.statusCode = code
          return this
        },
        json(body) {
          this.body = body
          return this
        },
      }
      await authenticateAdmin(req1, res1, () => {})
      assert.equal(res1.statusCode, 500)

      config.security.apiKeyPrefix = 'company_'
      const customSecret = `company_${crypto.createHash('sha256').update('admin-auth-err-custom').digest('hex')}`
      const req2 = {
        headers: { authorization: `Bearer ${validAdminToken}` },
        cookies: {},
        ip: '127.0.0.1',
        originalUrl: `/admin/api-keys?searchMode=apiKey&search=${encodeURIComponent(customSecret)}`,
        get: () => 'TestAgent/1.0',
      }
      const res2 = {
        statusCode: 200,
        status(code) {
          this.statusCode = code
          return this
        },
        json(body) {
          this.body = body
          return this
        },
      }
      await authenticateAdmin(req2, res2, () => {})
      assert.equal(res2.statusCode, 500)

      const serialized = JSON.stringify(loggedEntries)
      assert.equal(loggedEntries.length, 2)
      assert.equal(serialized.includes(defaultSecret), false)
      assert.equal(serialized.includes(customSecret), false)
    } finally {
      redis.getSession = origGetSession
      logger.error = origLoggerError
      config.security.apiKeyPrefix = origPrefix
    }
  })
})

// 清理引入路由模块时创建的后台单例定时器，确保 node --test 自行正常退出
after(() => {
  for (const timer of importedIntervals) {
    clearInterval(timer)
  }
  importedIntervals.clear()
})
