import { installFinancialLuaFake } from './helpers/financial_lua_fake.js'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test, beforeEach, afterEach, after } from 'node:test'
import bcrypt from 'bcryptjs'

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
let RedisLua
let webhookConfigService
let webhookService
let webhookAlertService
let upstreamErrorHelper
let errorHistoryRouter
let orderRepository
let paymentAdminRouter
let adminAuditService
let adminAuditRouter
let adminBackupService
let adminBackupRouter

try {
  ;({ redis } = await import('../src/infra/redis.js'))
  ;({ RedisKeys } = await import('../src/infra/redis_key.js'))
  ;({ RedisLua } = await import('../src/infra/redis_lua.js'))
  ;({ webhookConfigService } = await import('../src/modules/webhook/webhook_config_service.js'))
  ;({ webhookService } = await import('../src/modules/webhook/webhook_service.js'))
  ;({ webhookAlertService } = await import('../src/modules/webhook/webhook_alert_service.js'))
  upstreamErrorHelper = await import('../src/modules/relay/relay_upstream_error_helper.js')
  ;({ router: errorHistoryRouter } = await import('../src/modules/relay/relay_error_history_routes.js'))
  ;({ orderRepository } = await import('../src/modules/payment/payment_order_repository.js'))
  ;({ router: paymentAdminRouter } = await import('../src/modules/payment/payment_admin_routes.js'))
  adminAuditService = await import('../src/modules/admin/admin_audit_service.js')
  ;({ router: adminAuditRouter } = await import('../src/modules/admin/admin_audit_routes.js'))
  adminBackupService = await import('../src/modules/admin/admin_backup_service.js')
  ;({ router: adminBackupRouter } = await import('../src/modules/admin/admin_backup_routes.js'))
} finally {
  globalThis.setInterval = origSetInterval
}

after(() => {
  for (const timer of importedIntervals) {
    globalThis.clearInterval(timer)
  }
  importedIntervals.clear()
})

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
    if (bound === '-inf') return -Infinity
    if (bound === '+inf') return Infinity
    return Number(bound)
  }

  const client = {
    async get(key) {
      return strings.has(key) ? strings.get(key) : null
    },
    async set(key, value, ...opts) {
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
    async hget(key, field) {
      return hashes.get(key)?.get(field) ?? null
    },
    async hlen(key) {
      return hashes.get(key)?.size || 0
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
    async ltrim(key, start, stop) {
      const list = ensureList(key)
      const len = list.length
      const s = start < 0 ? Math.max(0, len + start) : start
      const e = stop < 0 ? len + stop : Math.min(len - 1, stop)
      lists.set(key, s <= e ? list.slice(s, e + 1) : [])
      return 'OK'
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
    async smembers(key) {
      return [...(sets.get(key) || [])]
    },
    async scard(key) {
      return sets.get(key)?.size || 0
    },
    async zadd(key, score, member) {
      ensureZSet(key).set(String(member), Number(score))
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
    async zrevrange(key, start, stop) {
      const z = zsets.get(key)
      if (!z) return []
      const sorted = [...z.entries()].sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0])).map(([m]) => m)
      const len = sorted.length
      const s = start < 0 ? Math.max(0, len + start) : start
      const e = stop < 0 ? len + stop : Math.min(len - 1, stop)
      return s <= e ? sorted.slice(s, e + 1) : []
    },
    async zrangebyscore(key, min, max, ...rest) {
      const z = zsets.get(key)
      if (!z) return []
      const minVal = parseScoreBound(min)
      const maxVal = parseScoreBound(max)
      let items = [...z.entries()]
        .filter(([, score]) => score >= minVal && score <= maxVal)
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
      const minVal = parseScoreBound(min)
      const maxVal = parseScoreBound(max)
      let items = [...z.entries()]
        .filter(([, score]) => score >= minVal && score <= maxVal)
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
      return ['0', allKeys().filter((k) => matchPattern(k, pattern))]
    },
    async eval(script, numKeys, ...args) {
      if (script === RedisLua.upstream.appendErrorHistoryAccount) {
        assert.equal(numKeys, 1)
        const [listKey, entry, maxEntriesRaw, , cutoffIso] = args
        const list = ensureList(listKey)
        list.unshift(String(entry))
        const maxEntries = Number(maxEntriesRaw)
        if (maxEntries > 0 && list.length > maxEntries) {
          list.length = maxEntries
        }
        if (cutoffIso) {
          while (list.length > 0) {
            const match = String(list[list.length - 1]).match(/"time":"([^"]+)"/)
            if (!match || match[1] >= cutoffIso) break
            list.pop()
          }
        }
        return 1
      }
      if (
        script === RedisLua.upstream.appendErrorHistoryGlobal ||
        script === RedisLua.adminAudit.append ||
        script === RedisLua.apiKey.appendChangeHistoryGlobal
      ) {
        assert.equal(numKeys, 2)
        const [indexKey, itemsKey, id, scoreRaw, payload, maxEntriesRaw, , arg6, arg7] = args
        const onlyIfAbsent = script === RedisLua.upstream.appendErrorHistoryGlobal ? arg6 : null
        const minScoreMs = Number(
          script === RedisLua.upstream.appendErrorHistoryGlobal ? arg7 : script === RedisLua.adminAudit.append ? arg6 : 0,
        )
        const itemsHash = ensureHash(itemsKey)
        if (onlyIfAbsent === '1' && itemsHash.has(id)) {
          return 0
        }
        const z = ensureZSet(indexKey)
        if (minScoreMs > 0) {
          for (const [member, score] of [...z.entries()]) {
            if (score < minScoreMs) {
              z.delete(member)
              itemsHash.delete(member)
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
      throw new Error('Unexpected Lua script in test')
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

const createAdminAuth = async (fakeClient, username = 'ssx') => {
  const token = crypto.randomBytes(32).toString('hex')
  await fakeClient.hset(RedisKeys.session.admin(token), {
    username,
    role: 'admin',
    loginTime: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    lastActivity: new Date().toISOString(),
  })
  return { authorization: `Bearer ${token}` }
}

const invokeRouter = async (router, { method, url, headers = {}, query = {}, body = {} }) =>
  new Promise((resolve, reject) => {
    const normalizedHeaders = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
    const resEmitter = new EventEmitter()
    const responseHeaders = {}
    const req = {
      method: method.toUpperCase(),
      url,
      originalUrl: url,
      headers: normalizedHeaders,
      query,
      body,
      ip: '127.0.0.1',
      get(name) {
        return normalizedHeaders[name.toLowerCase()]
      },
    }
    const res = Object.assign(resEmitter, {
      statusCode: 200,
      headersSent: false,
      body: null,
      setHeader(k, v) {
        responseHeaders[k.toLowerCase()] = v
      },
      status(code) {
        this.statusCode = code
        return this
      },
      json(payload) {
        this.body = payload
        this.headersSent = true
        this.emit('finish')
        resolve({ status: this.statusCode, headers: responseHeaders, body: payload })
        return this
      },
      send(payload) {
        this.body = payload
        this.headersSent = true
        this.emit('finish')
        resolve({ status: this.statusCode, headers: responseHeaders, body: payload })
        return this
      },
    })
    router.handle(req, res, (err) => {
      if (err) {
        reject(err)
      } else if (!res.headersSent) {
        resolve({ status: 404, headers: responseHeaders, body: null })
      }
    })
  })

describe('运维增强全量回归（Webhook / 错误聚合 / 支付导出 / 审计 / 备份）', () => {
  let fakeClient
  let origClient
  let origConnected
  let origSendNotification

  beforeEach(() => {
    fakeClient = createFakeRedisClient()
    origClient = redis.client
    origConnected = redis.isConnected
    redis.client = fakeClient
    redis.isConnected = true
    origSendNotification = webhookService.sendNotification
    webhookAlertService.clearConfigCache()
    webhookAlertService.clearAlertCooldownCache()
    upstreamErrorHelper.resetGlobalErrorHistoryBackfillState()
  })

  afterEach(() => {
    redis.client = origClient
    redis.isConnected = origConnected
    webhookService.sendNotification = origSendNotification
    webhookAlertService.clearConfigCache()
    webhookAlertService.clearAlertCooldownCache()
    upstreamErrorHelper.resetGlobalErrorHistoryBackfillState()
  })

  test('Webhook 告警：额度 80%/95% 阈值去重、到期提醒、安全冷却与 Redis 断开降级内存冷却', async () => {
    const sent = []
    webhookService.sendNotification = async (type, data) => {
      sent.push({ type, data })
      return { succeeded: 1, failed: 0 }
    }

    // 校验可配阈值校验器
    const normalized = webhookConfigService.validateAndNormalizeQuotaWarningSettings({
      thresholds: [95, 80, 80],
      expiryDays: 3,
      prepaidLowBalance: 5,
    })
    assert.deepEqual(normalized, { thresholds: [80, 95], expiryDays: 3, prepaidLowBalance: 5 })
    assert.throws(
      () =>
        webhookConfigService.validateAndNormalizeQuotaWarningSettings({
          thresholds: [0, 101],
          expiryDays: 3,
          prepaidLowBalance: 5,
        }),
      /正整数/,
    )

    // 写入启用全部 3 个告警开关的 Webhook 配置
    await fakeClient.set(
      'webhook_config:default',
      JSON.stringify({
        enabled: true,
        platforms: [{ id: 'p1', type: 'custom', enabled: true, url: 'https://example.invalid/hook' }],
        notificationTypes: {
          quotaWarning: true,
          securityAlert: true,
          systemError: true,
        },
        quotaWarningSettings: {
          thresholds: [80, 95],
          expiryDays: 3,
          prepaidLowBalance: 5,
        },
      }),
    )

    // 1. Key 达到 85% -> 触发 80% 预警；再次检查不重复发送；升到 96% -> 触发 95% 预警
    await fakeClient.hset(RedisKeys.apiKey.byId('k-warn'), {
      id: 'k-warn',
      name: '告警测试Key',
      isActive: 'true',
      billingMode: 'postpaid',
      totalCostLimit: '100',
      dailyCostLimit: '0',
      expiresAt: new Date(Date.now() + 2 * 86400_000).toISOString(),
    })
    await fakeClient.set(RedisKeys.usage.costTotal('k-warn'), '85')

    const r1 = await webhookAlertService.checkAndNotifyKeyQuota('k-warn')
    assert.equal(r1.notified, true)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].type, 'quotaWarning')
    assert.equal(sent[0].data.threshold, 80)

    const r2 = await webhookAlertService.checkAndNotifyKeyQuota('k-warn')
    assert.equal(r2.notified, false)
    assert.equal(sent.length, 1)

    await fakeClient.set(RedisKeys.usage.costTotal('k-warn'), '96')
    const r3 = await webhookAlertService.checkAndNotifyKeyQuota('k-warn')
    assert.equal(r3.notified, true)
    assert.equal(sent.length, 2)
    assert.equal(sent[1].data.threshold, 95)

    // 2. 到期前 3 天扫描 + 同到期桶去重
    const exp1 = await webhookAlertService.scanExpiringApiKeys()
    assert.equal(exp1.notified, 1)
    const exp2 = await webhookAlertService.scanExpiringApiKeys()
    assert.equal(exp2.notified, 0)

    // 3. 安全告警冷却去重
    const sec1 = await webhookAlertService.notifySecurityAlert('admin_login_rate_limited', {
      ip: '10.0.0.1',
      actor: 'admin',
    })
    assert.equal(sec1.notified, true)
    const sec2 = await webhookAlertService.notifySecurityAlert('admin_login_rate_limited', {
      ip: '10.0.0.1',
      actor: 'admin',
    })
    assert.equal(sec2.notified, false)
    assert.equal(sec2.reason, 'cooldown')

    // 4. Redis 断开时仍可通过缓存配置 + 本地内存冷却发送 systemError
    redis.isConnected = false
    const sys1 = await webhookAlertService.notifySystemError('redis', new Error('ECONNREFUSED'))
    assert.equal(sys1.notified, true)
    const sys2 = await webhookAlertService.notifySystemError('redis', new Error('ECONNREFUSED'))
    assert.equal(sys2.notified, false)
    assert.equal(sys2.reason, 'cooldown')
  })

  test('跨账户错误聚合：双写全局索引、按平台/状态码/关键词筛选、路由顺序与清空', async () => {
    const authHeaders = await createAdminAuth(fakeClient)
    await fakeClient.hset(RedisKeys.accounts.claude('acc-1'), { id: 'acc-1', name: '主力Claude账号' })
    await fakeClient.hset(RedisKeys.accounts.openai('acc-2'), { id: 'acc-2', name: '主力OpenAI账号' })

    // 模拟存量单账户历史 + 直接双写全局索引
    const now = Date.now()
    await fakeClient.eval(
      RedisLua.upstream.appendErrorHistoryGlobal,
      2,
      RedisKeys.upstream.errorHistoryAllIndex,
      RedisKeys.upstream.errorHistoryAllItems,
      'err-1',
      String(now - 2000),
      JSON.stringify({
        id: 'err-1',
        accountId: 'acc-1',
        accountType: 'claude-official',
        time: new Date(now - 2000).toISOString(),
        status: 429,
        errorType: 'rate_limit',
        context: { model: 'claude-sonnet-4-5', message: 'rate limit exceeded' },
      }),
      '5000',
      '259200',
      '0',
    )
    await fakeClient.eval(
      RedisLua.upstream.appendErrorHistoryGlobal,
      2,
      RedisKeys.upstream.errorHistoryAllIndex,
      RedisKeys.upstream.errorHistoryAllItems,
      'err-2',
      String(now - 1000),
      JSON.stringify({
        id: 'err-2',
        accountId: 'acc-2',
        accountType: 'openai',
        time: new Date(now - 1000).toISOString(),
        status: 503,
        errorType: 'service_unavailable',
        context: { model: 'gpt-5', message: 'upstream unavailable' },
      }),
      '5000',
      '259200',
      '0',
    )

    // 路由命中 /accounts/error-history 且批量补全账号名
    const listResp = await invokeRouter(errorHistoryRouter, {
      method: 'GET',
      url: '/accounts/error-history',
      headers: authHeaders,
      query: { page: '1', pageSize: '20' },
    })
    assert.equal(listResp.status, 200)
    assert.equal(listResp.body.code, 200)
    assert.equal(listResp.body.data.pagination.total, 2)
    assert.equal(listResp.body.data.items[0].accountName, '主力OpenAI账号')
    assert.equal(listResp.body.data.items[1].accountName, '主力Claude账号')

    // 按 status=5xx 筛选
    const filter5xx = await invokeRouter(errorHistoryRouter, {
      method: 'GET',
      url: '/accounts/error-history',
      headers: authHeaders,
      query: { status: '5xx' },
    })
    assert.equal(filter5xx.body.data.pagination.total, 1)
    assert.equal(filter5xx.body.data.items[0].id, 'err-2')

    // 按 accountType 清空单平台错误
    const clearOpenai = await invokeRouter(errorHistoryRouter, {
      method: 'DELETE',
      url: '/accounts/error-history',
      headers: authHeaders,
      query: { accountType: 'openai' },
    })
    assert.equal(clearOpenai.status, 200)
    assert.equal(clearOpenai.body.code, 200)

    const afterClear = await upstreamErrorHelper.queryGlobalErrorHistory({})
    assert.equal(afterClear.pagination.total, 1)
    assert.equal(afterClear.items[0].id, 'err-1')
  })

  test('支付订单服务端全量检索、汇总统计与 CSV（含 BOM 与防公式注入）/JSON 导出', async () => {
    const authHeaders = await createAdminAuth(fakeClient)
    const t1 = Date.parse('2026-12-04T10:00:00.000Z')
    const t2 = Date.parse('2026-12-05T10:00:00.000Z')

    await fakeClient.hset(RedisKeys.payment.order('ord-1'), {
      id: 'ord-1',
      outTradeNo: 'P202612040001',
      tradeNo: 'ALI-998877',
      apiKeyId: 'k1',
      apiKeyName: '=HYPERLINK("http://evil")',
      userId: 'u1',
      subject: '套餐A',
      quotaAmount: '50',
      price: '350',
      payAmount: '350',
      feeRate: '0',
      paymentType: 'alipay',
      status: 'completed',
      providerConfigSnapshot: '{"secret":"MUST_NOT_EXPORT"}',
      createdAt: '2026-12-04T10:00:00.000Z',
    })
    await fakeClient.zadd(RedisKeys.payment.orderIdxCreated, t1, 'ord-1')
    await fakeClient.zadd(RedisKeys.payment.orderIdxStatus('completed'), t1, 'ord-1')

    await fakeClient.hset(RedisKeys.payment.order('ord-2'), {
      id: 'ord-2',
      outTradeNo: 'P202612050002',
      tradeNo: 'WX-112233',
      apiKeyId: 'k2',
      apiKeyName: '正常客户Key',
      userId: 'u2',
      subject: '套餐B',
      quotaAmount: '100',
      price: '700',
      payAmount: '700',
      feeRate: '0',
      paymentType: 'wxpay',
      status: 'refunded',
      refundedAmount: '700',
      createdAt: '2026-12-05T10:00:00.000Z',
    })
    await fakeClient.zadd(RedisKeys.payment.orderIdxCreated, t2, 'ord-2')
    await fakeClient.zadd(RedisKeys.payment.orderIdxStatus('refunded'), t2, 'ord-2')

    // 回归 #11：新增一笔未支付 pending 订单 ¥100，不得被计入已付汇总与净实付
    const t3 = Date.parse('2026-12-05T11:00:00.000Z')
    await fakeClient.hset(RedisKeys.payment.order('ord-3'), {
      id: 'ord-3',
      outTradeNo: 'P202612050003',
      apiKeyId: 'k3',
      apiKeyName: '待支付客户Key',
      userId: 'u3',
      subject: '套餐C',
      quotaAmount: '20',
      price: '100',
      payAmount: '100',
      paidAmount: '0',
      refundedAmount: '0',
      feeRate: '0',
      paymentType: 'stripe',
      status: 'pending',
      createdAt: '2026-12-05T11:00:00.000Z',
    })
    await fakeClient.zadd(RedisKeys.payment.orderIdxCreated, t3, 'ord-3')
    await fakeClient.zadd(RedisKeys.payment.orderIdxStatus('pending'), t3, 'ord-3')

    // 仅筛选待支付订单时：totalPaidAmount=0，netPayAmount=0（不把应付 ¥100 算成净实付）
    const pendingOnly = await orderRepository.listAll({ status: 'pending', offset: 0, limit: 20 })
    assert.equal(pendingOnly.total, 1)
    assert.equal(pendingOnly.summary.totalPayAmount, 100)
    assert.equal(pendingOnly.summary.totalPaidAmount, 0)
    assert.equal(pendingOnly.summary.netPayAmount, 0)

    // 全部订单汇总：已付 = 350 + 700 = 1050，退款 = 700，净实付 = 350（排除 pending ¥100）
    const allSummary = await orderRepository.listAll({ offset: 0, limit: 20 })
    assert.equal(allSummary.total, 3)
    assert.equal(allSummary.summary.totalPaidAmount, 1050)
    assert.equal(allSummary.summary.netPayAmount, 350)

    // 全量检索（搜索交易号 + 汇总）
    const searched = await orderRepository.listAll({ search: 'ALI-998877', offset: 0, limit: 20 })
    assert.equal(searched.total, 1)
    assert.equal(searched.orders[0].id, 'ord-1')
    assert.equal(searched.summary.totalPayAmount, 350)
    assert.equal(searched.summary.totalPaidAmount, 350)
    assert.equal(searched.summary.netPayAmount, 350)

    // CSV 导出：UTF-8 BOM + 公式注入前缀转义
    const csvResp = await invokeRouter(paymentAdminRouter, {
      method: 'GET',
      url: '/payment/orders/export',
      headers: authHeaders,
      query: { format: 'csv' },
    })
    assert.equal(csvResp.status, 200)
    assert.equal(csvResp.headers['content-type'], 'text/csv; charset=utf-8')
    assert.equal(csvResp.body.startsWith('\uFEFF'), true)
    assert.equal(csvResp.body.includes("'=HYPERLINK("), true)
    assert.equal(csvResp.body.includes('MUST_NOT_EXPORT'), false)

    // JSON 导出：剥离 providerConfigSnapshot
    const jsonResp = await invokeRouter(paymentAdminRouter, {
      method: 'GET',
      url: '/payment/orders/export',
      headers: authHeaders,
      query: { format: 'json', paymentType: 'alipay' },
    })
    assert.equal(jsonResp.status, 200)
    const parsed = JSON.parse(jsonResp.body)
    assert.equal(parsed.count, 1)
    assert.equal(parsed.orders[0].providerConfigSnapshot, undefined)
  })

  test('全站操作审计：敏感字段脱敏、写操作自动捕获、只读 POST 排除与查询过滤', async () => {
    const authHeaders = await createAdminAuth(fakeClient)

    // 脱敏检查
    const sanitized = adminAuditService.sanitizeAuditValue({
      name: '测试',
      password: 'my-secret-password',
      apiKey: 'cr_abcdefghijklmnop',
      nested: { refreshToken: 'tok-xyz', normalId: 'key-123' },
    })
    assert.equal(sanitized.name, '测试')
    assert.equal(sanitized.password, '***')
    assert.equal(sanitized.apiKey, '***')
    assert.equal(sanitized.nested.refreshToken, '***')
    assert.equal(sanitized.nested.normalId, 'key-123')

    // 直接通过 middleware 验证写操作捕获 & 只读 POST 排除
    const mw = adminAuditService.createAdminAuditMiddleware()
    const runMw = (method, originalUrl, body = {}) =>
      new Promise((resolve) => {
        const res = new EventEmitter()
        res.statusCode = 200
        const req = {
          method,
          originalUrl,
          url: originalUrl,
          body,
          query: {},
          params: {},
          ip: '127.0.0.1',
          admin: { username: 'ssx' },
        }
        mw(req, res, () => {
          res.emit('finish')
          globalThis.setImmediate(resolve)
        })
      })

    await runMw('PUT', '/admin/api-keys/key-abc', { name: '新名字', password: 'leak' })
    await runMw('POST', '/admin/api-keys/batch-stats', { ids: ['key-abc'] }) // 应排除
    await runMw('POST', '/admin/auth/login', { username: 'ssx', password: '123' }) // 应排除
    // 给异步 recordAdminAudit 落盘一个微任务循环
    await new Promise((r) => globalThis.setTimeout(r, 20))

    const auditResp = await invokeRouter(adminAuditRouter, {
      method: 'GET',
      url: '/audit-logs',
      headers: authHeaders,
      query: { module: 'api_keys' },
    })
    assert.equal(auditResp.status, 200)
    assert.equal(auditResp.body.code, 200)
    assert.equal(auditResp.body.data.pagination.total, 1)
    assert.equal(auditResp.body.data.items[0].targetId, 'key-abc')
    assert.equal(auditResp.body.data.items[0].detail.body.password, '***')
  })

  test('数据备份导出：概览统计、脱敏导出遮盖凭据、完整导出强制管理员密码校验并记审计', async () => {
    const authHeaders = await createAdminAuth(fakeClient)
    const passwordHash = await bcrypt.hash('CorrectPass!2026', 6)
    await fakeClient.hset(RedisKeys.session.adminCredentials, {
      username: 'ssx',
      passwordHash,
    })

    // 预置被备份实体
    await fakeClient.hset(RedisKeys.apiKey.byId('bk-key-1'), {
      id: 'bk-key-1',
      name: '备份Key',
      apiKey: 'secret_hash_value',
    })
    await fakeClient.hset(RedisKeys.accounts.claude('bk-acc-1'), {
      id: 'bk-acc-1',
      name: '备份账号',
      accessToken: 'sk-ant-oat01-secret',
    })
    await fakeClient.sadd(RedisKeys.quotaCard.all, 'qc-1')
    await fakeClient.hset(RedisKeys.quotaCard.byId('qc-1'), {
      id: 'qc-1',
      code: 'QUOTA-CARD-1234',
    })
    await fakeClient.set(
      'webhook_config:default',
      JSON.stringify({
        enabled: true,
        platforms: [{ id: 'p1', url: 'https://hooks.slack.com/services/SECRET' }],
      }),
    )

    // 1. 概览统计
    const summaryResp = await invokeRouter(adminBackupRouter, {
      method: 'GET',
      url: '/system/backup/summary',
      headers: authHeaders,
    })
    assert.equal(summaryResp.status, 200)
    assert.equal(summaryResp.body.data.apiKeys, 1)
    assert.equal(summaryResp.body.data.accounts, 1)
    assert.equal(summaryResp.body.data.quotaCards, 1)

    // 2. 脱敏导出
    const sanitizedResp = await invokeRouter(adminBackupRouter, {
      method: 'POST',
      url: '/system/backup/export',
      headers: authHeaders,
      body: { mode: 'sanitized' },
    })
    assert.equal(sanitizedResp.status, 200)
    assert.equal(sanitizedResp.body.includes('sk-ant-oat01-secret'), false)
    assert.equal(sanitizedResp.body.includes('QUOTA-CARD-1234'), false)
    assert.equal(sanitizedResp.body.includes('hooks.slack.com/services/SECRET'), false)
    const sanitizedArchive = JSON.parse(sanitizedResp.body)
    assert.equal(sanitizedArchive.mode, 'sanitized')
    assert.equal(sanitizedArchive.data.accounts.claude[0].accessToken, '[REDACTED]')
    assert.equal(sanitizedArchive.data.quotaCards[0].code, 'QUOT****1234')

    // 3. 完整导出：缺密码 400、错密码 401、正确密码 200 且记录审计
    const missingPwd = await invokeRouter(adminBackupRouter, {
      method: 'POST',
      url: '/system/backup/export',
      headers: authHeaders,
      body: { mode: 'full' },
    })
    assert.equal(missingPwd.body.code, 400)

    const wrongPwd = await invokeRouter(adminBackupRouter, {
      method: 'POST',
      url: '/system/backup/export',
      headers: authHeaders,
      body: { mode: 'full', currentPassword: 'WrongPassword' },
    })
    assert.equal(wrongPwd.body.code, 401)

    const fullResp = await invokeRouter(adminBackupRouter, {
      method: 'POST',
      url: '/system/backup/export',
      headers: authHeaders,
      body: { mode: 'full', currentPassword: 'CorrectPass!2026' },
    })
    assert.equal(fullResp.status, 200)
    const fullArchive = JSON.parse(fullResp.body)
    assert.equal(fullArchive.mode, 'full')
    assert.equal(fullArchive.data.accounts.claude[0].accessToken, 'sk-ant-oat01-secret')
    assert.equal(fullArchive.data.quotaCards[0].code, 'QUOTA-CARD-1234')

    const auditAfterBackup = await adminAuditService.queryAdminAuditLogs({ module: 'system' })
    assert.equal(
      auditAfterBackup.items.some((item) => item.action === 'backup_export' && item.targetId === 'full'),
      true,
    )
    assert.equal(typeof adminBackupService.getBackupSummary, 'function')
  })

  test('护眼极简（deck）主题预设：对齐 AgentDeck 日夜冷雾/曜石色板、扁平无渐变与旧色系兼容', async () => {
    const { ColorSchemes, createThemeTokens } = await import('../web/admin-spa/src/libs/theme_presets.js')
    assert.equal(Object.keys(ColorSchemes)[0], 'deck')
    assert.equal(ColorSchemes.deck.name, '护眼极简')
    assert.equal(ColorSchemes.deck.layout, 'sidebar')
    assert.equal(ColorSchemes.deck.material, 'flat')
    assert.equal(Object.hasOwn(ColorSchemes, 'purple'), true)

    const light = createThemeTokens('deck', false)
    assert.equal(light['page-bg'], '#eceff4')
    assert.equal(light['surface-color'], '#f7f9fc')
    assert.equal(light['border-color'], '#dfe5ee')
    assert.equal(light['nav-rail-bg'], '#e4e8f0')
    assert.equal(light['bg-gradient-start'], light['bg-gradient-end'])
    assert.equal(light['action-bg'], '#2563eb')

    const dark = createThemeTokens('deck', true)
    assert.equal(dark['page-bg'], '#0e121a')
    assert.equal(dark['surface-color'], '#151b27')
    assert.equal(dark['border-color'], '#1f2838')
    assert.equal(dark['nav-rail-bg'], '#0a0d14')
    assert.equal(dark['bg-gradient-start'], dark['bg-gradient-end'])
    assert.equal(dark['action-bg'], '#2563eb')
  })

  test('回归 #5：懒挂载弹窗对 props.show 的初始化 watcher 均带 immediate: true 且避免 TDZ 与重复 ESC 注册', () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    const modalFiles = [
      'web/admin-spa/src/components/api_keys/expiry_edit_modal.vue',
      'web/admin-spa/src/components/api_keys/usage_detail_modal.vue',
      'web/admin-spa/src/components/api_keys/tag_management_modal.vue',
    ]

    for (const relPath of modalFiles) {
      const content = fs.readFileSync(path.resolve(repoRoot, relPath), 'utf8')
      const scriptMatch = content.match(/<script setup>([\s\S]*?)<\/script>/)
      assert.ok(scriptMatch, `${relPath} 应包含 <script setup>`)
      const script = scriptMatch[1]

      const showWatchMatch = script.match(
        /watch\(\s*\(\)\s*=>\s*props\.show\s*,[\s\S]*?\{\s*immediate:\s*true\s*\}\s*\)/,
      )
      assert.ok(showWatchMatch, `${relPath} 监听 props.show 的 watcher 必须带 { immediate: true }`)
      assert.ok(script.includes('registerModalEscape'), `${relPath} 应注册 ESC 关闭监听`)
      assert.ok(script.includes('onUnmounted'), `${relPath} 应在 onUnmounted 清理 ESC 监听`)
    }

    // 额外校验 expiry_edit_modal.vue 的 initializeForm 定义在 immediate watcher 之前，避免懒挂载首次打开触发 TDZ
    const expiryContent = fs.readFileSync(
      path.resolve(repoRoot, 'web/admin-spa/src/components/api_keys/expiry_edit_modal.vue'),
      'utf8',
    )
    const initIndex = expiryContent.indexOf('const initializeForm =')
    const watchShowIndex = expiryContent.indexOf('() => props.show')
    assert.ok(initIndex > 0 && watchShowIndex > 0, 'expiry_edit_modal.vue 应包含 initializeForm 与 props.show watcher')
    assert.ok(initIndex < watchShowIndex, 'initializeForm 必须定义在 immediate watcher 之前')
    assert.ok(expiryContent.includes('if (!releaseEsc)'), 'expiry_edit_modal.vue 应防止重复注册 ESC 监听')
  })

  test('回归 #15：Webhook 发送全部失败/无渠道/抛错时不写长期去重标记，恢复后可重发并正确去重与防并发重复', async () => {
    await fakeClient.set(
      'webhook_config:default',
      JSON.stringify({
        enabled: true,
        platforms: [{ id: 'p1', type: 'custom', enabled: true, url: 'https://example.invalid/hook' }],
        notificationTypes: {
          quotaWarning: true,
          securityAlert: true,
          systemError: true,
        },
        quotaWarningSettings: {
          thresholds: [80, 95],
          expiryDays: 3,
          prepaidLowBalance: 5,
        },
      }),
    )

    const expiresAt = new Date(Date.now() + 2 * 86400_000).toISOString()
    await fakeClient.hset(RedisKeys.apiKey.byId('k-fail'), {
      id: 'k-fail',
      name: '失败重试Key',
      isActive: 'true',
      billingMode: 'postpaid',
      totalCostLimit: '100',
      dailyCostLimit: '0',
      expiresAt,
    })
    await fakeClient.set(RedisKeys.usage.costTotal('k-fail'), '85')

    const quotaDedupKey = RedisKeys.webhook.quotaWarningSent('k-fail', 'total', 80)
    const quotaInflightKey = `${quotaDedupKey}:inflight`

    // 1. 全部渠道发送失败（succeeded: 0, failed: 1）
    let attempts = 0
    webhookService.sendNotification = async () => {
      attempts += 1
      return { succeeded: 0, failed: 1 }
    }
    const failQuota = await webhookAlertService.checkAndNotifyKeyQuota('k-fail')
    assert.equal(failQuota.notified, false)
    assert.equal(failQuota.failed, true)
    assert.equal(attempts, 1)
    assert.equal(await fakeClient.get(quotaDedupKey), null)
    assert.equal(await fakeClient.get(quotaInflightKey), null)

    // 2. 未配置启用渠道返回 undefined 或抛异常，均不写长期去重标记
    webhookService.sendNotification = async () => undefined
    const noChannelQuota = await webhookAlertService.checkAndNotifyKeyQuota('k-fail')
    assert.equal(noChannelQuota.notified, false)
    assert.equal(await fakeClient.get(quotaDedupKey), null)

    webhookService.sendNotification = async () => {
      throw new Error('network timeout')
    }
    const throwQuota = await webhookAlertService.checkAndNotifyKeyQuota('k-fail')
    assert.equal(throwQuota.notified, false)
    assert.equal(await fakeClient.get(quotaDedupKey), null)
    assert.equal(await fakeClient.get(quotaInflightKey), null)

    // 3. 渠道恢复后并发触发：仅允许 1 次真实发送，另 1 次被 inflight 跳过；完成后写入长期去重标记
    let sendCalls = 0
    let releaseSend
    webhookService.sendNotification = async () => {
      sendCalls += 1
      await new Promise((resolve) => {
        releaseSend = resolve
      })
      return { succeeded: 1, failed: 0 }
    }
    const firstCallPromise = webhookAlertService.checkAndNotifyKeyQuota('k-fail')
    // 等待第一个调用进入 sendNotification 并占住 inflight 锁
    await new Promise((resolve) => globalThis.setTimeout(resolve, 15))
    const concurrentCall = await webhookAlertService.checkAndNotifyKeyQuota('k-fail')
    assert.equal(concurrentCall.notified, false)
    assert.equal(concurrentCall.skipped, true)
    assert.equal(sendCalls, 1)

    releaseSend()
    const recoveredQuota = await firstCallPromise
    assert.equal(recoveredQuota.notified, true)
    assert.equal(recoveredQuota.sent, 1)
    assert.equal(await fakeClient.get(quotaDedupKey), '1')
    assert.equal(await fakeClient.get(quotaInflightKey), null)

    // 4. 成功后再次触发同阈值应被长期去重跳过
    const dedupedQuota = await webhookAlertService.checkAndNotifyKeyQuota('k-fail')
    assert.equal(dedupedQuota.notified, false)
    assert.equal(dedupedQuota.skipped, true)
    assert.equal(sendCalls, 1)

    // 5. 到期预警 / 安全告警 / 系统错误在全部渠道失败时同样不落盘去重/冷却标记，恢复后可重发
    webhookService.sendNotification = async () => ({ succeeded: 0, failed: 1 })
    const expFail = await webhookAlertService.scanExpiringApiKeys()
    assert.equal(expFail.notified, 0)
    const secFail = await webhookAlertService.notifySecurityAlert('admin_login_rate_limited', { ip: '10.0.0.9' })
    assert.equal(secFail.notified, false)
    const sysFail = await webhookAlertService.notifySystemError('db', new Error('down'))
    assert.equal(sysFail.notified, false)

    webhookService.sendNotification = async () => ({ succeeded: 1, failed: 0 })
    const expOk = await webhookAlertService.scanExpiringApiKeys()
    assert.equal(expOk.notified, 1)
    const expDup = await webhookAlertService.scanExpiringApiKeys()
    assert.equal(expDup.notified, 0)

    const secOk = await webhookAlertService.notifySecurityAlert('admin_login_rate_limited', { ip: '10.0.0.9' })
    assert.equal(secOk.notified, true)
    const secDup = await webhookAlertService.notifySecurityAlert('admin_login_rate_limited', { ip: '10.0.0.9' })
    assert.equal(secDup.notified, false)
    assert.equal(secDup.reason, 'cooldown')

    const sysOk = await webhookAlertService.notifySystemError('db', new Error('down'))
    assert.equal(sysOk.notified, true)
    const sysDup = await webhookAlertService.notifySystemError('db', new Error('down'))
    assert.equal(sysDup.notified, false)
    assert.equal(sysDup.reason, 'cooldown')
  })

  test('回归 #16：升级后先产生新错误再首次查询全局汇总，仍完整回填存量单账户历史且扫描失败不误标完成', async () => {
    const now = Date.now()
    const legacyRec1 = {
      id: 'legacy-err-1',
      accountId: 'acc-legacy-1',
      accountType: 'claude-official',
      time: new Date(now - 60_000).toISOString(),
      status: 429,
      errorType: 'rate_limit',
      context: { message: 'legacy rate limit' },
    }
    const legacyRec2 = {
      id: 'legacy-err-2',
      accountId: 'acc-legacy-2',
      accountType: 'openai',
      time: new Date(now - 30_000).toISOString(),
      status: 503,
      errorType: 'service_unavailable',
      context: { message: 'legacy 503' },
    }
    await fakeClient.lpush(
      RedisKeys.upstream.errorHistory('claude-official', 'acc-legacy-1'),
      JSON.stringify(legacyRec1),
    )
    await fakeClient.lpush(RedisKeys.upstream.errorHistory('openai', 'acc-legacy-2'), JSON.stringify(legacyRec2))

    // 模拟升级后先产生 1 条新错误（全局索引 ZCARD 已经 > 0，但尚未完成历史迁移）
    await upstreamErrorHelper.recordErrorHistory('acc-new-1', 'claude-official', 502, 'server_error', {
      message: 'new error after upgrade',
    })
    assert.equal(await fakeClient.zcard(RedisKeys.upstream.errorHistoryAllIndex), 1)
    assert.equal(await fakeClient.get('error_history_all:migrated:v1'), null)

    // 先模拟首次回填读取失败：不应误写迁移完成标记
    const origLrange = fakeClient.lrange
    fakeClient.lrange = async () => {
      throw new Error('simulated transient redis error')
    }
    const failedQuery = await upstreamErrorHelper.queryGlobalErrorHistory({ page: 1, pageSize: 20 })
    assert.equal(failedQuery.pagination.total, 1)
    assert.equal(await fakeClient.get('error_history_all:migrated:v1'), null)
    fakeClient.lrange = origLrange

    // 恢复正常后再次查询：即使全局索引已有新错误，仍完整回填所有旧账户历史且不重复
    const recoveredQuery = await upstreamErrorHelper.queryGlobalErrorHistory({ page: 1, pageSize: 20 })
    assert.equal(recoveredQuery.pagination.total, 3)
    const ids = recoveredQuery.items.map((item) => item.id)
    assert.equal(ids.includes('legacy-err-1'), true)
    assert.equal(ids.includes('legacy-err-2'), true)
    assert.equal(new Set(ids).size, 3)
    assert.equal(await fakeClient.get('error_history_all:migrated:v1'), '1')
  })

  test('回归 #17：清空全局错误汇总后模拟进程重启，单账户旧错误不再复活且保留单账户独立明细', async () => {
    const now = Date.now()
    const oldRec1 = {
      id: 'old-rec-1',
      accountId: 'acc-clear-1',
      accountType: 'claude-official',
      time: new Date(now - 20_000).toISOString(),
      status: 429,
      errorType: 'rate_limit',
      context: { message: 'old error 1' },
    }
    const oldRec2 = {
      id: 'old-rec-2',
      accountId: 'acc-clear-1',
      accountType: 'claude-official',
      time: new Date(now - 10_000).toISOString(),
      status: 500,
      errorType: 'server_error',
      context: { message: 'old error 2' },
    }
    const perAccountKey = RedisKeys.upstream.errorHistory('claude-official', 'acc-clear-1')
    await fakeClient.lpush(perAccountKey, JSON.stringify(oldRec1), JSON.stringify(oldRec2))

    // 首次查询完成回填
    const beforeClear = await upstreamErrorHelper.queryGlobalErrorHistory({ page: 1, pageSize: 20 })
    assert.equal(beforeClear.pagination.total, 2)

    // 全量清空全局错误汇总
    const clearResult = await upstreamErrorHelper.clearGlobalErrorHistory({})
    assert.equal(clearResult.clearedAll, true)
    assert.equal(clearResult.deletedCount, 2)
    assert.equal(await fakeClient.get('error_history_all:migrated:v1'), '1')
    assert.ok(Number(await fakeClient.get('error_history_all:cleared_at')) > 0)

    // 单账户独立明细保持不受影响
    const perAccountEntries = await fakeClient.lrange(perAccountKey, 0, -1)
    assert.equal(perAccountEntries.length, 2)

    // 模拟进程重启：清空全部内存态
    upstreamErrorHelper.resetGlobalErrorHistoryBackfillState()

    // 重启后再次查询全局汇总应仍为空，旧记录不复活
    const afterRestart = await upstreamErrorHelper.queryGlobalErrorHistory({ page: 1, pageSize: 20 })
    assert.equal(afterRestart.pagination.total, 0)
    assert.deepEqual(afterRestart.items, [])

    // 即使显式再次执行回填，早于清空水位的旧记录也不会复活
    const forcedBackfill = await upstreamErrorHelper.backfillGlobalErrorHistoryFromPerAccount()
    assert.equal(forcedBackfill.imported, 0)
    const afterForcedBackfill = await upstreamErrorHelper.queryGlobalErrorHistory({ page: 1, pageSize: 20 })
    assert.equal(afterForcedBackfill.pagination.total, 0)

    // 清空后新产生的错误正常写入并展示
    await new Promise((resolve) => globalThis.setTimeout(resolve, 10))
    await upstreamErrorHelper.recordErrorHistory('acc-clear-1', 'claude-official', 503, 'service_unavailable', {
      message: 'fresh error after clear',
    })
    const afterNewError = await upstreamErrorHelper.queryGlobalErrorHistory({ page: 1, pageSize: 20 })
    assert.equal(afterNewError.pagination.total, 1)
    assert.equal(afterNewError.items[0].status, 503)
  })
})
