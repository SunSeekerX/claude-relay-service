import { installFinancialLuaFake } from './helpers/financial_lua_fake.js'
import assert from 'node:assert/strict'
import { describe, test, beforeEach, afterEach, after } from 'node:test'
import express from 'express'
import supertest from 'supertest'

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
let adminBackupService
let adminAuditService
let balanceLedger
let webhookRoutes
let userRoutes
let apiKeyService
let dataTransferBasic
let dataTransferEnhanced

try {
  ;({ redis } = await import('../src/infra/redis.js'))
  ;({ RedisKeys } = await import('../src/infra/redis_key.js'))
  ;({ RedisLua } = await import('../src/infra/redis_lua.js'))
  adminBackupService = await import('../src/modules/admin/admin_backup_service.js')
  adminAuditService = await import('../src/modules/admin/admin_audit_service.js')
  ;({ balanceLedger } = await import('../src/modules/payment/payment_balance_ledger.js'))
  ;({ router: webhookRoutes } = await import('../src/modules/webhook/webhook_routes.js'))
  ;({ router: userRoutes } = await import('../src/modules/user/user_routes.js'))
  ;({ apiKeyService } = await import('../src/modules/apikey/apikey_service.js'))
  dataTransferBasic = await import('../scripts/data-transfer.js')
  dataTransferEnhanced = await import('../scripts/data-transfer-enhanced.js')
} finally {
  globalThis.setInterval = origSetInterval
}

after(() => {
  for (const timer of importedIntervals) {
    globalThis.clearInterval(timer)
  }
  importedIntervals.clear()
})

const waitForAuditFlush = () => new Promise((resolve) => globalThis.setTimeout(resolve, 25))

// 轻量内存 Fake Redis（完整支持 String/Hash/List/Set/ZSet/Pipeline/SCAN 与 adminAudit 180 天年龄裁剪 Lua）
const createFakeRedisClient = () => {
  const strings = new Map()
  const hashes = new Map()
  const lists = new Map()
  const sets = new Map()
  const zsets = new Map()
  const evalCalls = []

  const ensureHash = (key) => {
    if (!hashes.has(key)) {
      hashes.set(key, new Map())
    }
    return hashes.get(key)
  }
  const ensureList = (key) => {
    if (!lists.has(key)) {
      lists.set(key, [])
    }
    return lists.get(key)
  }
  const ensureSet = (key) => {
    if (!sets.has(key)) {
      sets.set(key, new Set())
    }
    return sets.get(key)
  }
  const ensureZSet = (key) => {
    if (!zsets.has(key)) {
      zsets.set(key, new Map())
    }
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
    if (bound === '-inf') {
      return { value: -Infinity, exclusive: false }
    }
    if (bound === '+inf') {
      return { value: Infinity, exclusive: false }
    }
    const str = String(bound)
    if (str.startsWith('(')) {
      return { value: Number(str.slice(1)), exclusive: true }
    }
    return { value: Number(str), exclusive: false }
  }

  const inScoreBounds = (score, minBound, maxBound) => {
    const minOk = minBound.exclusive ? score > minBound.value : score >= minBound.value
    const maxOk = maxBound.exclusive ? score < maxBound.value : score <= maxBound.value
    return minOk && maxOk
  }

  const client = {
    evalCalls,
    async get(key) {
      return strings.has(key) ? strings.get(key) : null
    },
    async mget(...keys) {
      return keys.map((k) => (strings.has(k) ? strings.get(k) : null))
    },
    async set(key, value, ...opts) {
      const hasNx = opts.some((item) => String(item).toUpperCase() === 'NX')
      if (hasNx && strings.has(key)) {
        return null
      }
      strings.set(key, String(value))
      return 'OK'
    },
    async setex(key, _ttl, value) {
      strings.set(key, String(value))
      return 'OK'
    },
    async incr(key) {
      const next = Number(strings.get(key) || 0) + 1
      strings.set(key, String(next))
      return next
    },
    async exists(key) {
      return strings.has(key) || hashes.has(key) || lists.has(key) || sets.has(key) || zsets.has(key) ? 1 : 0
    },
    async type(key) {
      if (strings.has(key)) return 'string'
      if (hashes.has(key)) return 'hash'
      if (lists.has(key)) return 'list'
      if (sets.has(key)) return 'set'
      if (zsets.has(key)) return 'zset'
      return 'none'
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
    async hmset(key, obj) {
      return this.hset(key, obj)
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
      if (!hash) {
        return 0
      }
      let n = 0
      for (const f of fields) {
        if (hash.delete(f)) {
          n += 1
        }
      }
      return n
    },
    async rpush(key, ...values) {
      const list = ensureList(key)
      for (const v of values) {
        list.push(String(v))
      }
      return list.length
    },
    async lpush(key, ...values) {
      const list = ensureList(key)
      for (const v of values) {
        list.unshift(String(v))
      }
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
      if (len === 0) {
        return []
      }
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
      if (!s) {
        return 0
      }
      let removed = 0
      for (const m of members) {
        if (s.delete(String(m))) {
          removed += 1
        }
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
      ensureZSet(key).set(String(member), Number(score))
      return 1
    },
    async zrem(key, ...members) {
      const z = zsets.get(key)
      if (!z) {
        return 0
      }
      let removed = 0
      for (const m of members) {
        if (z.delete(String(m))) {
          removed += 1
        }
      }
      return removed
    },
    async zcard(key) {
      return zsets.get(key)?.size || 0
    },
    async zrange(key, start, stop) {
      const z = zsets.get(key)
      if (!z) {
        return []
      }
      const sorted = [...z.entries()].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])).map(([m]) => m)
      const len = sorted.length
      const s = start < 0 ? Math.max(0, len + start) : start
      const e = stop < 0 ? len + stop : Math.min(len - 1, stop)
      return s <= e ? sorted.slice(s, e + 1) : []
    },
    async zrevrange(key, start, stop) {
      const z = zsets.get(key)
      if (!z) {
        return []
      }
      const sorted = [...z.entries()].sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0])).map(([m]) => m)
      const len = sorted.length
      const s = start < 0 ? Math.max(0, len + start) : start
      const e = stop < 0 ? len + stop : Math.min(len - 1, stop)
      return s <= e ? sorted.slice(s, e + 1) : []
    },
    async zrangebyscore(key, min, max, ...rest) {
      const z = zsets.get(key)
      if (!z) {
        return []
      }
      const minBound = parseScoreBound(min)
      const maxBound = parseScoreBound(max)
      let items = [...z.entries()]
        .filter(([, score]) => inScoreBounds(score, minBound, maxBound))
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
      if (!z) {
        return []
      }
      const minBound = parseScoreBound(min)
      const maxBound = parseScoreBound(max)
      let items = [...z.entries()]
        .filter(([, score]) => inScoreBounds(score, minBound, maxBound))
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
      if (String(cursor) !== '0') {
        return ['0', []]
      }
      const matchIdx = args.findIndex((item) => String(item).toUpperCase() === 'MATCH')
      const pattern = matchIdx !== -1 ? args[matchIdx + 1] : '*'
      return ['0', allKeys().filter((key) => matchPattern(key, pattern))]
    },
    pipeline() {
      const queue = []
      const pipe = new Proxy(
        {},
        {
          get(_target, prop) {
            if (prop === 'exec') {
              return async () => {
                const results = []
                for (const { cmd, args } of queue) {
                  try {
                    const value = await client[cmd](...args)
                    results.push([null, value])
                  } catch (err) {
                    results.push([err, null])
                  }
                }
                return results
              }
            }
            return (...args) => {
              queue.push({ cmd: String(prop), args })
              return pipe
            }
          },
        },
      )
      return pipe
    },
    async eval(script, numKeys, ...rest) {
      const keys = rest.slice(0, numKeys)
      const argv = rest.slice(numKeys)
      evalCalls.push({ script, numKeys, keys, argv })

      if (script === RedisLua.adminAudit.append) {
        const [indexKey, itemsKey] = keys
        const [id, scoreStr, payload, maxEntriesStr, , minScoreStr] = argv
        const score = Number(scoreStr)
        const maxEntries = Number(maxEntriesStr)
        const minScoreMs = minScoreStr !== undefined ? Number(minScoreStr) : 0

        await client.zadd(indexKey, score, id)
        await client.hset(itemsKey, id, payload)

        // 模拟 180 天年龄裁剪（ARGV[6] = minScoreMs）
        if (Number.isFinite(minScoreMs) && minScoreMs > 0) {
          let expired = await client.zrangebyscore(indexKey, '-inf', `(${minScoreMs}`, 'LIMIT', 0, 100)
          while (expired.length > 0) {
            await client.zrem(indexKey, ...expired)
            await client.hdel(itemsKey, ...expired)
            expired = await client.zrangebyscore(indexKey, '-inf', `(${minScoreMs}`, 'LIMIT', 0, 100)
          }
        }

        if (maxEntries > 0) {
          const count = await client.zcard(indexKey)
          if (count > maxEntries) {
            const oldIds = await client.zrange(indexKey, 0, count - maxEntries - 1)
            if (oldIds.length > 0) {
              await client.zrem(indexKey, ...oldIds)
              await client.hdel(itemsKey, ...oldIds)
            }
          }
        }
        return 1
      }

      throw new Error(`Unsupported fake eval script: ${String(script).slice(0, 60)}`)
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

const installFakeRedis = (fakeClient) => {
  redis.client = fakeClient
  redis.isConnected = true
  redis.getClientSafe = () => fakeClient
  redis.getClient = () => fakeClient
}

describe('数据备份、脱敏安全与全站审计回归验证 (#6 #7 #8 #9 #18 #19 #20)', () => {
  let fakeClient
  let origClient
  let origIsConnected
  let origGetClientSafe
  let origGetClient
  let origDisableUserApiKeys

  beforeEach(() => {
    origClient = redis.client
    origIsConnected = redis.isConnected
    origGetClientSafe = redis.getClientSafe
    origGetClient = redis.getClient
    origDisableUserApiKeys = apiKeyService.disableUserApiKeys

    fakeClient = createFakeRedisClient()
    installFakeRedis(fakeClient)
  })

  afterEach(() => {
    redis.client = origClient
    redis.isConnected = origIsConnected
    redis.getClientSafe = origGetClientSafe
    redis.getClient = origGetClient
    apiKeyService.disableUserApiKeys = origDisableUserApiKeys
  })

  test('#6 脱敏备份彻底遮蔽 SMTP pass、Bark deviceKey、Telegram botToken、敏感键与带密钥 URL', async () => {
    const secrets = [
      'smtp-plain-pass-9999',
      'BarkDeviceKey9876543210AB',
      '123456789:AAH_TelegramBotSecretToken999',
      'wecom-query-secret-key-888',
      'ding-access-token-777',
      'ding-sign-secret-666',
      'feishu-hook-secret-555',
      'proxy-user-secret-pass-444',
      'whsec_custom_signing_333',
      'aws-secret-access-key-222',
      'aws-access-key-id-111',
      'rsa-private-key-material-000',
      'session-key-xyz-987',
      'bearer-auth-header-654',
      'cookie-session-value-321',
    ]

    await fakeClient.set(
      'webhook_config:default',
      JSON.stringify({
        enabled: true,
        platforms: [
          {
            id: 'p-smtp',
            type: 'smtp',
            host: 'smtp.example.com',
            port: 465,
            user: 'alert@example.com',
            pass: 'smtp-plain-pass-9999',
            to: 'ops@example.com',
          },
          {
            id: 'p-bark',
            type: 'bark',
            deviceKey: 'BarkDeviceKey9876543210AB',
            serverUrl: 'https://api.day.app/BarkDeviceKey9876543210AB/push',
          },
          {
            id: 'p-tg',
            type: 'telegram',
            botToken: '123456789:AAH_TelegramBotSecretToken999',
            chatId: '-1001234567',
            apiBaseUrl: 'https://api.telegram.org/bot123456789:AAH_TelegramBotSecretToken999/sendMessage',
            proxyUrl: 'http://tguser:proxy-user-secret-pass-444@proxy.example.com:8080',
          },
          {
            id: 'p-wecom',
            type: 'wechat_work',
            url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=wecom-query-secret-key-888',
          },
          {
            id: 'p-ding',
            type: 'dingtalk',
            url: 'https://oapi.dingtalk.com/robot/send?access_token=ding-access-token-777&sign=ding-sign-secret-666',
            secret: 'ding-sign-secret-666',
          },
          {
            id: 'p-feishu',
            type: 'feishu',
            url: 'https://open.feishu.cn/open-apis/bot/v2/hook/feishu-hook-secret-555',
            webhookSecret: 'whsec_custom_signing_333',
            signingSecret: 'whsec_custom_signing_333',
          },
        ],
      }),
    )

    await fakeClient.set(
      RedisKeys.accounts.bedrock('bed-1'),
      JSON.stringify({
        id: 'bed-1',
        name: 'Bedrock Prod',
        accessKey: 'aws-access-key-id-111',
        secretKey: 'aws-secret-access-key-222',
        privateKey: 'rsa-private-key-material-000',
        sessionKey: 'session-key-xyz-987',
        authorization: 'bearer-auth-header-654',
        cookie: 'cookie-session-value-321',
        endpointUrl: 'https://user:proxy-user-secret-pass-444@bedrock.internal/invoke?token=ding-access-token-777',
      }),
    )

    await fakeClient.hset(
      RedisKeys.proxy.configs,
      'px-1',
      JSON.stringify({
        id: 'px-1',
        name: 'HK Proxy',
        url: 'socks5://pxuser:proxy-user-secret-pass-444@hk.example.com:1080',
        pass: 'proxy-user-secret-pass-444',
      }),
    )

    const sanitized = await adminBackupService.buildBackupArchive({ mode: 'sanitized', operator: 'ssx' })
    const serialized = JSON.stringify(sanitized)

    for (const secret of secrets) {
      assert.equal(serialized.includes(secret), false, `脱敏备份不应泄露明文凭据: ${secret}`)
    }

    const platforms = sanitized.data.systemConfigs.webhookConfig.platforms
    assert.equal(platforms.find((p) => p.id === 'p-smtp').pass, '[REDACTED]')
    assert.equal(platforms.find((p) => p.id === 'p-bark').deviceKey, '[REDACTED]')
    assert.equal(platforms.find((p) => p.id === 'p-bark').serverUrl, 'https://api.day.app/[REDACTED]/push')
    assert.equal(platforms.find((p) => p.id === 'p-tg').botToken, '[REDACTED]')
    assert.equal(
      platforms.find((p) => p.id === 'p-tg').apiBaseUrl,
      'https://api.telegram.org/bot[REDACTED]/sendMessage',
    )
    assert.equal(platforms.find((p) => p.id === 'p-tg').proxyUrl, 'http://tguser:[REDACTED]@proxy.example.com:8080')
    assert.equal(platforms.find((p) => p.id === 'p-wecom').url, '[REDACTED]')

    const bedrock = sanitized.data.accounts.bedrock[0]
    assert.equal(bedrock.accessKey, '[REDACTED]')
    assert.equal(bedrock.secretKey, '[REDACTED]')
    assert.equal(bedrock.privateKey, '[REDACTED]')
    assert.equal(bedrock.sessionKey, '[REDACTED]')
    assert.equal(bedrock.authorization, '[REDACTED]')
    assert.equal(bedrock.cookie, '[REDACTED]')
    assert.equal(bedrock.endpointUrl, 'https://user:[REDACTED]@bedrock.internal/invoke?token=[REDACTED]')

    // 完整模式保留原始值
    const full = await adminBackupService.buildBackupArchive({ mode: 'full', operator: 'ssx' })
    assert.equal(
      full.data.systemConfigs.webhookConfig.platforms.find((p) => p.id === 'p-smtp').pass,
      'smtp-plain-pass-9999',
    )
    assert.equal(
      full.data.systemConfigs.webhookConfig.platforms.find((p) => p.id === 'p-bark').deviceKey,
      'BarkDeviceKey9876543210AB',
    )
  })

  test('#7 审计日志保存 Webhook/SMTP/Bark/Telegram 配置时不落盘任何明文凭据', async () => {
    const adminToken = 'a'.repeat(64)
    await fakeClient.hset(RedisKeys.session.admin(adminToken), {
      username: 'ssx',
      loginTime: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
    })

    const app = express()
    app.use(express.json())
    app.use('/admin', adminAuditService.createAdminAuditMiddleware())
    app.use('/admin/webhook', webhookRoutes)

    const secrets = [
      'smtp-audit-pass-secret',
      'BarkAuditDeviceKey12345678',
      '987654321:AAH_AuditTelegramBotSecret',
      'audit-proxy-pass-999',
      'wecom-audit-key-777',
      'ding-audit-token-666',
      'ding-audit-sign-555',
      'feishu-audit-hook-444',
      'custom-whsec-333',
    ]

    const resSmtp = await supertest(app)
      .post('/admin/webhook/platforms')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        type: 'smtp',
        name: 'SMTP 告警',
        host: 'smtp.example.com',
        port: 587,
        user: 'bot@example.com',
        pass: 'smtp-audit-pass-secret',
        to: 'ops@example.com',
      })
    assert.equal(resSmtp.status, 200)

    const resBark = await supertest(app)
      .post('/admin/webhook/platforms')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        type: 'bark',
        name: 'Bark 推送',
        deviceKey: 'BarkAuditDeviceKey12345678',
        serverUrl: 'https://api.day.app/BarkAuditDeviceKey12345678/push',
      })
    assert.equal(resBark.status, 200)

    const resTg = await supertest(app)
      .post('/admin/webhook/platforms')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        type: 'telegram',
        name: 'TG 通知',
        botToken: '987654321:AAH_AuditTelegramBotSecret',
        chatId: '-100888999',
        apiBaseUrl: 'https://api.telegram.org/bot987654321:AAH_AuditTelegramBotSecret',
        proxyUrl: 'socks5://u:audit-proxy-pass-999@127.0.0.1:1080',
      })
    assert.equal(resTg.status, 200)

    const resDing = await supertest(app)
      .post('/admin/webhook/platforms')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        type: 'dingtalk',
        name: '钉钉机器人',
        url: 'https://oapi.dingtalk.com/robot/send?access_token=ding-audit-token-666&sign=ding-audit-sign-555',
        enableSign: true,
        secret: 'ding-audit-sign-555',
      })
    assert.equal(resDing.status, 200)

    // 直接测试 recordAdminAudit 的 requestSummary / before / after / changes 统一脱敏
    await adminAuditService.recordAdminAudit({
      module: 'webhook',
      action: 'webhook_update',
      method: 'PUT',
      path: '/admin/webhook/platforms/p1?key=wecom-audit-key-777',
      operator: 'ssx',
      detail: {
        requestSummary: {
          url: 'https://open.feishu.cn/open-apis/bot/v2/hook/feishu-audit-hook-444',
          webhookSecret: 'custom-whsec-333',
          apiKeyId: 'safe-key-id-keep',
        },
        before: { pass: 'smtp-audit-pass-secret', deviceKey: 'BarkAuditDeviceKey12345678' },
        after: { botToken: '987654321:AAH_AuditTelegramBotSecret' },
        changes: [
          {
            field: 'url',
            before: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=wecom-audit-key-777',
            after: 'https://open.feishu.cn/open-apis/bot/v2/hook/feishu-audit-hook-444',
          },
        ],
      },
    })

    await waitForAuditFlush()

    // 直接检查落盘在 Redis Hash 中的原始序列化内容
    const storedHash = await fakeClient.hgetall(RedisKeys.adminAudit.items)
    const rawStored = JSON.stringify(storedHash)
    for (const secret of secrets) {
      assert.equal(rawStored.includes(secret), false, `审计落盘记录不应包含明文凭据: ${secret}`)
    }

    const queried = await adminAuditService.queryAdminAuditLogs({ module: 'webhook', pageSize: 20 })
    assert.equal(queried.items.length, 5)
    const customLog = queried.items.find((item) => item.action === 'webhook_update')
    assert.equal(customLog.detail.requestSummary.apiKeyId, 'safe-key-id-keep')
    assert.equal(customLog.detail.requestSummary.webhookSecret, '***')
    assert.equal(customLog.detail.requestSummary.url, 'https://open.feishu.cn/open-apis/bot/v2/hook/***')
    assert.equal(customLog.detail.before.pass, '***')
    assert.equal(customLog.detail.before.deviceKey, '***')
    assert.equal(customLog.detail.after.botToken, '***')
    assert.equal(customLog.detail.changes[0].before, 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=***')
  })

  test('#8 + #9 网页完整备份兼容 CLI 导入器，完整导出并无损还原预付费资金账本与余额', async () => {
    // 1. 预置源 Redis 业务数据（API Key、多平台账户、分组、支付、额度卡、系统配置、预付费资金账本）
    const hashedKey = 'b'.repeat(64)
    await fakeClient.hset(RedisKeys.apiKey.byId('key-prepaid-1'), {
      id: 'key-prepaid-1',
      name: '预付费主 Key',
      apiKey: hashedKey,
      billingMode: 'prepaid',
      isActive: 'true',
    })
    await fakeClient.hset(RedisKeys.apiKey.hashMap, hashedKey, 'key-prepaid-1')

    await fakeClient.hset(RedisKeys.accounts.claude('cl-1'), {
      id: 'cl-1',
      name: 'Claude OAuth 01',
      accessToken: 'enc:claude-access-cipher',
      claudeAiOauth: JSON.stringify({ accessToken: 'enc:oauth' }),
    })
    await fakeClient.hset(RedisKeys.accounts.gemini('gm-1'), {
      id: 'gm-1',
      name: 'Gemini OAuth 01',
      refreshToken: 'enc:gemini-refresh-cipher',
    })
    await fakeClient.hset(RedisKeys.accounts.openai('oa-1'), {
      id: 'oa-1',
      name: 'OpenAI 01',
      apiKey: 'enc:openai-cipher',
    })
    await fakeClient.set(
      RedisKeys.accounts.bedrock('br-1'),
      JSON.stringify({ id: 'br-1', name: 'Bedrock 01', region: 'us-east-1', accessKey: 'ak-cipher' }),
    )
    await fakeClient.sadd(RedisKeys.accountGroup.groups, 'grp-1')
    await fakeClient.hset(RedisKeys.accountGroup.group('grp-1'), {
      id: 'grp-1',
      name: '主力分组',
      platform: 'claude',
    })
    await fakeClient.sadd(RedisKeys.accountGroup.members('grp-1'), 'cl-1')

    // 支付配置、商品、渠道、订单、额度卡、兑换
    await fakeClient.set(RedisKeys.payment.config, JSON.stringify({ enabled: true, currency: 'CNY' }))
    await fakeClient.sadd(RedisKeys.payment.plansAll, 'plan-1')
    await fakeClient.hset(RedisKeys.payment.plan('plan-1'), { id: 'plan-1', name: '百元套餐', price: '100' })
    await fakeClient.sadd(RedisKeys.payment.providersAll, 'prov-1')
    await fakeClient.hset(RedisKeys.payment.provider('prov-1'), {
      id: 'prov-1',
      name: '支付宝主渠道',
      config: 'enc:alipay-private-key',
    })
    const orderCreated = '2026-12-01T08:00:00.000Z'
    await fakeClient.hset(RedisKeys.payment.order('ord-100'), {
      id: 'ord-100',
      apiKeyId: 'key-prepaid-1',
      outTradeNo: 'OUT-20261201-100',
      status: 'completed',
      payAmount: '100',
      createdAt: orderCreated,
    })
    await fakeClient.zadd(RedisKeys.payment.orderIdxCreated, Date.parse(orderCreated), 'ord-100')

    await fakeClient.sadd(RedisKeys.quotaCard.all, 'qc-1')
    await fakeClient.hset(RedisKeys.quotaCard.byId('qc-1'), {
      id: 'qc-1',
      code: 'CARD-9999-8888',
      status: 'active',
    })
    await fakeClient.sadd(RedisKeys.redemption.all, 'red-1')
    await fakeClient.hset(RedisKeys.redemption.byId('red-1'), {
      id: 'red-1',
      apiKeyId: 'key-prepaid-1',
      userId: 'u-1',
      quota: '20',
    })
    await fakeClient.set('oem:settings', JSON.stringify({ siteName: 'Production Relay' }))
    await fakeClient.set(RedisKeys.system.serviceRates, JSON.stringify({ claude: 1.2 }))

    // 预付费资金账本：2 个 Key（现为 prepaid 的 key-prepaid-1 + 曾为 prepaid 的历史 key-legacy-prepaid）
    // key-prepaid-1: credit=120, refunded=20, baseline=15, usageCostTotal=47.5 => 余额 = (120-20) - (47.5-15) = 67.5
    await fakeClient.set(RedisKeys.payment.balanceCredit('key-prepaid-1'), '120')
    await fakeClient.set(RedisKeys.payment.balanceRefunded('key-prepaid-1'), '20')
    await fakeClient.set(RedisKeys.payment.balanceBaseline('key-prepaid-1'), '15')
    await fakeClient.sadd(RedisKeys.payment.balanceApplied('key-prepaid-1'), 'ord-100', 'ord-100:refund')
    await fakeClient.hset(RedisKeys.payment.balanceReversed('key-prepaid-1'), 'ord-100:refund', '20')
    await fakeClient.rpush(
      RedisKeys.payment.balanceTx('key-prepaid-1'),
      JSON.stringify({ type: 'credit', amount: 120, refId: 'ord-100', note: '充值', token: 'tx-secret-tok' }),
      JSON.stringify({ type: 'reverse', amount: 20, refId: 'ord-100:refund', note: '部分退款' }),
    )
    await fakeClient.set(RedisKeys.usage.costTotal('key-prepaid-1'), '47.5')

    // 曾为 prepaid（无 billingMode=prepaid 的 Key，但 Redis 中存在账本键）
    // credit=50, refunded=0, baseline=0, usageCostTotal=12.25 => 余额 = 37.75
    await fakeClient.set(RedisKeys.payment.balanceCredit('key-legacy-prepaid'), '50')
    await fakeClient.set(RedisKeys.payment.balanceBaseline('key-legacy-prepaid'), '0')
    await fakeClient.set(RedisKeys.usage.costTotal('key-legacy-prepaid'), '12.25')

    const originalBalance1 = await balanceLedger.get('key-prepaid-1')
    const originalBalance2 = await balanceLedger.get('key-legacy-prepaid')
    assert.equal(originalBalance1, 67.5)
    assert.equal(originalBalance2, 37.75)

    // 2. 概览统计包含 prepaidLedgers
    const summary = await adminBackupService.getBackupSummary()
    assert.equal(summary.prepaidLedgers, 2)

    // 3. 脱敏备份同样导出结构化账本数值快照，并脱敏 tx 内敏感元信息
    const sanitizedArchive = await adminBackupService.buildBackupArchive({ mode: 'sanitized', operator: 'ssx' })
    assert.equal(sanitizedArchive.metadata.sanitized, true)
    assert.equal(sanitizedArchive.counts.prepaidLedgers, 2)
    assert.equal(JSON.stringify(sanitizedArchive).includes('tx-secret-tok'), false)
    const sanLedger1 = sanitizedArchive.data.paymentBalanceLedger.find((item) => item.keyId === 'key-prepaid-1')
    assert.equal(sanLedger1.credit, '120')
    assert.equal(sanLedger1.tx[0].token, '[REDACTED]')

    // 4. 完整备份符合 CLI 兼容结构 + 完整资金账本
    const fullArchive = await adminBackupService.buildBackupArchive({ mode: 'full', operator: 'ssx' })
    assert.equal(fullArchive.metadata.version, '1.3')
    assert.equal(fullArchive.metadata.format, 'admin-web-backup')
    assert.equal(fullArchive.metadata.sanitized, false)
    assert.equal(fullArchive.metadata.decrypted, false)
    assert.equal(fullArchive.metadata.mode, 'full')
    assert.equal(fullArchive.metadata.exportedBy, 'ssx')
    assert.equal(typeof fullArchive.metadata.timestamp, 'number')
    assert.equal(fullArchive.metadata.exportDate, fullArchive.exportedAt)
    assert.equal(fullArchive.counts.prepaidLedgers, 2)
    assert.equal(fullArchive.data.claudeAccounts.length, 1)
    assert.equal(fullArchive.data.geminiAccounts.length, 1)
    assert.equal(fullArchive.data.paymentBalanceLedger.length, 2)

    // 5. 分别用两份 CLI 脚本导入到全新空 Redis，验证 100% 兼容与余额完全一致
    for (const [label, importer] of [
      ['data-transfer.js', dataTransferBasic],
      ['data-transfer-enhanced.js', dataTransferEnhanced],
    ]) {
      const targetClient = createFakeRedisClient()
      installFakeRedis(targetClient)

      const validation = importer.validateBackupArchive(fullArchive)
      assert.equal(validation.valid, true, `${label} 应通过网页备份格式校验`)

      const stats = await importer.importBackupPayload(fullArchive, {
        forceOverwrite: true,
        skipConflicts: false,
        confirmFn: async () => true,
      })
      assert.equal(stats.errors, 0, `${label} 导入不应报错`)
      assert.ok(stats.imported >= 12, `${label} 应导入所有主要实体`)

      // 校验 API Key + 哈希映射
      assert.equal(await targetClient.hget(RedisKeys.apiKey.hashMap, hashedKey), 'key-prepaid-1')
      assert.equal(await targetClient.hget(RedisKeys.apiKey.byId('key-prepaid-1'), 'billingMode'), 'prepaid')

      // 校验多平台账户（含 Claude 索引、Gemini 索引、OpenAI、Bedrock JSON String）
      assert.equal(await targetClient.hget(RedisKeys.accounts.claude('cl-1'), 'name'), 'Claude OAuth 01')
      assert.equal((await targetClient.smembers(RedisKeys.accounts.claudeIndex)).includes('cl-1'), true)
      assert.equal(await targetClient.hget(RedisKeys.accounts.gemini('gm-1'), 'name'), 'Gemini OAuth 01')
      assert.equal(await targetClient.hget(RedisKeys.accounts.openai('oa-1'), 'name'), 'OpenAI 01')
      const restoredBedrock = JSON.parse(await targetClient.get(RedisKeys.accounts.bedrock('br-1')))
      assert.equal(restoredBedrock.region, 'us-east-1')

      // 校验账户分组与成员
      assert.deepEqual(await targetClient.smembers(RedisKeys.accountGroup.members('grp-1')), ['cl-1'])
      assert.deepEqual(await targetClient.smembers(RedisKeys.accountGroup.reverse('claude', 'cl-1')), ['grp-1'])

      // 校验支付与额度卡与系统配置
      assert.equal(JSON.parse(await targetClient.get(RedisKeys.payment.config)).currency, 'CNY')
      assert.equal(await targetClient.hget(RedisKeys.payment.plan('plan-1'), 'price'), '100')
      assert.equal(await targetClient.hget(RedisKeys.payment.provider('prov-1'), 'config'), 'enc:alipay-private-key')
      assert.equal(await targetClient.get(RedisKeys.payment.orderOuttrade('OUT-20261201-100')), 'ord-100')
      assert.equal(await targetClient.get(RedisKeys.quotaCard.byCode('CARD-9999-8888')), 'qc-1')
      assert.equal(await targetClient.hget(RedisKeys.redemption.byId('red-1'), 'quota'), '20')
      assert.equal(JSON.parse(await targetClient.get('oem:settings')).siteName, 'Production Relay')

      // 校验预付费资金账本恢复后派生余额、流水与回收记录完全一致
      const restoredBalance1 = await balanceLedger.get('key-prepaid-1')
      const restoredBalance2 = await balanceLedger.get('key-legacy-prepaid')
      assert.equal(restoredBalance1, originalBalance1, `${label} 恢复后 key-prepaid-1 余额应完全一致`)
      assert.equal(restoredBalance2, originalBalance2, `${label} 恢复后 key-legacy-prepaid 余额应完全一致`)
      assert.equal(await balanceLedger.getReversedQuota('key-prepaid-1', 'ord-100:refund'), 20)
      const restoredTx = await balanceLedger.getTransactions('key-prepaid-1', 10)
      assert.equal(restoredTx.length, 2)
      assert.equal(restoredTx[0].refId, 'ord-100')
      assert.equal(restoredTx[1].refId, 'ord-100:refund')
      const restoredApplied = await targetClient.smembers(RedisKeys.payment.balanceApplied('key-prepaid-1'))
      assert.equal(restoredApplied.includes('ord-100'), true)
      assert.equal(restoredApplied.includes('ord-100:refund'), true)
    }
  })

  test('#18 审计日志写入时按 180 天年龄裁剪旧记录，且查询不返回 >180 天记录', async () => {
    const DAY_MS = 86400 * 1000
    const now = Date.now()
    const old200dIso = new Date(now - 200 * DAY_MS).toISOString()
    const recent10dIso = new Date(now - 10 * DAY_MS).toISOString()
    const nowIso = new Date(now).toISOString()

    // 先写入 200 天前与 10 天前记录
    const oldRec = await adminAuditService.recordAdminAudit({
      module: 'system',
      action: 'old_action',
      method: 'POST',
      path: '/admin/system/old',
      operator: 'ssx',
      time: old200dIso,
    })
    const recentRec = await adminAuditService.recordAdminAudit({
      module: 'system',
      action: 'recent_action',
      method: 'POST',
      path: '/admin/system/recent',
      operator: 'ssx',
      time: recent10dIso,
    })

    // 写入最新记录触发 180 天年龄裁剪（验证 ARGV[6] = minScoreMs 传入）
    const latestRec = await adminAuditService.recordAdminAudit({
      module: 'system',
      action: 'latest_action',
      method: 'POST',
      path: '/admin/system/latest',
      operator: 'ssx',
      time: nowIso,
    })

    const lastEval = fakeClient.evalCalls[fakeClient.evalCalls.length - 1]
    assert.equal(lastEval.argv.length, 6)
    const expectedMinScore = Math.max(0, Date.parse(nowIso) - 180 * DAY_MS)
    assert.equal(lastEval.argv[5], String(expectedMinScore))

    // 200 天前记录应已从 index 与 items 裁剪清除
    assert.equal(await fakeClient.hget(RedisKeys.adminAudit.items, oldRec.id), null)
    assert.notEqual(await fakeClient.hget(RedisKeys.adminAudit.items, recentRec.id), null)
    assert.notEqual(await fakeClient.hget(RedisKeys.adminAudit.items, latestRec.id), null)

    // 额外手动注入一条未被写入裁剪扫到的 190 天前脏记录，验证查询层强制 180 天下限
    const zombieMs = now - 190 * DAY_MS
    await fakeClient.zadd(RedisKeys.adminAudit.index, zombieMs, 'zombie-190d')
    await fakeClient.hset(
      RedisKeys.adminAudit.items,
      'zombie-190d',
      JSON.stringify({
        id: 'zombie-190d',
        time: new Date(zombieMs).toISOString(),
        module: 'system',
        action: 'zombie_action',
        method: 'POST',
        path: '/admin/system/zombie',
        operator: 'ssx',
        statusCode: 200,
      }),
    )

    // 默认查询与传入 365 天前 startTime 的查询都绝不返回超龄记录
    const defaultQuery = await adminAuditService.queryAdminAuditLogs({})
    assert.equal(
      defaultQuery.items.some((i) => i.id === 'zombie-190d'),
      false,
    )
    assert.equal(defaultQuery.items.length, 2)

    const wideQuery = await adminAuditService.queryAdminAuditLogs({
      startTime: new Date(now - 365 * DAY_MS).toISOString(),
    })
    assert.equal(
      wideQuery.items.some((i) => i.id === 'zombie-190d'),
      false,
    )
    assert.equal(wideQuery.items.length, 2)

    // 查询完全早于 180 天前的窗口平稳返回空结果
    const ancientQuery = await adminAuditService.queryAdminAuditLogs({
      startTime: new Date(now - 260 * DAY_MS).toISOString(),
      endTime: new Date(now - 200 * DAY_MS).toISOString(),
    })
    assert.equal(ancientQuery.items.length, 0)
    assert.equal(ancientQuery.pagination.total, 0)
  })

  test('#19 修改配置记录 before/changes 前后值，删除账户记录删除前 targetName 与完整脱敏 before 快照', async () => {
    // 预置原配置和原账户
    await fakeClient.set(
      'oem:settings',
      JSON.stringify({ siteName: '旧站点名称', showAdminButton: true, siteIcon: 'https://old.example.com/a.png' }),
    )
    await fakeClient.set(RedisKeys.system.serviceRates, JSON.stringify({ claude: 1.0, openai: 1.0 }))
    await fakeClient.hset(RedisKeys.accounts.claude('acc-del-1'), {
      id: 'acc-del-1',
      name: '即将删除的 Claude 旗舰号',
      email: 'owner@example.com',
      accessToken: 'sk-ant-oat01-must-mask-before-delete',
      refreshToken: 'rt-must-mask-before-delete',
      proxy: JSON.stringify({ host: '10.0.0.1', port: 8080, password: 'proxy-del-secret' }),
      priority: '50',
    })

    const app = express()
    app.use(express.json())
    // 模拟已认证管理员
    app.use((req, _res, next) => {
      req.admin = { username: 'ssx' }
      next()
    })
    app.use('/admin', adminAuditService.createAdminAuditMiddleware())

    app.put('/admin/oem-settings', async (req, res) => {
      await fakeClient.set('oem:settings', JSON.stringify(req.body))
      res.json({ code: 200, msg: 'ok' })
    })
    app.put('/admin/service-rates', async (req, res) => {
      await fakeClient.set(RedisKeys.system.serviceRates, JSON.stringify(req.body))
      res.json({ code: 200, msg: 'ok' })
    })
    app.delete('/admin/claude-accounts/:id', async (req, res) => {
      await fakeClient.del(RedisKeys.accounts.claude(req.params.id))
      res.json({ code: 200, msg: 'deleted' })
    })

    // 1. 修改 OEM 配置（只改 siteName，showAdminButton 保持 true）
    const oemRes = await supertest(app)
      .put('/admin/oem-settings')
      .send({ siteName: '新站点名称', showAdminButton: true })
    assert.equal(oemRes.status, 200)

    // 2. 修改服务费率
    const rateRes = await supertest(app).put('/admin/service-rates').send({ claude: 1.5, openai: 1.0 })
    assert.equal(rateRes.status, 200)

    // 3. 删除 Claude 账户（无 body，要求审计中仍能看到删除前名称与脱敏快照）
    const delRes = await supertest(app).delete('/admin/claude-accounts/acc-del-1')
    assert.equal(delRes.status, 200)
    assert.equal(await fakeClient.exists(RedisKeys.accounts.claude('acc-del-1')), 0)

    await waitForAuditFlush()

    const logs = await adminAuditService.queryAdminAuditLogs({ pageSize: 20 })
    const oemLog = logs.items.find((item) => item.path === '/admin/oem-settings')
    assert.ok(oemLog)
    assert.equal(oemLog.detail.before.siteName, '旧站点名称')
    assert.deepEqual(oemLog.detail.changes, [
      { field: 'siteName', before: '旧站点名称', after: '新站点名称' },
      { field: 'siteIcon', before: 'https://old.example.com/a.png', after: null },
    ])

    const rateLog = logs.items.find((item) => item.path === '/admin/service-rates')
    assert.ok(rateLog)
    assert.equal(rateLog.detail.before.claude, 1.0)
    assert.deepEqual(rateLog.detail.changes, [{ field: 'claude', before: 1.0, after: 1.5 }])

    const delLog = logs.items.find((item) => item.path === '/admin/claude-accounts/acc-del-1')
    assert.ok(delLog)
    assert.equal(delLog.targetId, 'acc-del-1')
    assert.equal(delLog.targetName, '即将删除的 Claude 旗舰号')
    assert.equal(delLog.summary.includes('即将删除的 Claude 旗舰号'), true)
    assert.equal(delLog.detail.before.name, '即将删除的 Claude 旗舰号')
    assert.equal(delLog.detail.before.priority, '50')
    assert.equal(delLog.detail.before.accessToken, '***')
    assert.equal(delLog.detail.before.refreshToken, '***')
    assert.equal(JSON.stringify(delLog).includes('sk-ant-oat01-must-mask-before-delete'), false)
    assert.equal(JSON.stringify(delLog).includes('proxy-del-secret'), false)
  })

  test('#20 /users 管理员写操作全部进入全站审计且含前值快照，普通用户自助请求不误录', async () => {
    // 预置管理员会话、目标用户、普通用户会话
    const adminToken = 'c'.repeat(64)
    await fakeClient.hset(RedisKeys.session.admin(adminToken), {
      username: 'ssx-admin',
      loginTime: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
    })

    const targetUser = {
      id: 'u-target-01',
      username: 'alice',
      email: 'alice@example.com',
      displayName: 'Alice Wang',
      role: 'user',
      isActive: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    await fakeClient.set(RedisKeys.user.byId(targetUser.id), JSON.stringify(targetUser))

    const regularUser = {
      id: 'u-regular-02',
      username: 'bob',
      email: 'bob@example.com',
      displayName: 'Bob Li',
      role: 'user',
      isActive: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    await fakeClient.set(RedisKeys.user.byId(regularUser.id), JSON.stringify(regularUser))
    const regularToken = 'd'.repeat(40)
    await fakeClient.set(
      RedisKeys.user.session(regularToken),
      JSON.stringify({
        token: regularToken,
        userId: regularUser.id,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
      }),
    )

    apiKeyService.disableUserApiKeys = async () => ({ count: 3 })

    const app = express()
    app.use(express.json())
    app.use('/users', userRoutes)

    // 1. 管理员禁用用户（PATCH /users/:userId/status）
    const statusRes = await supertest(app)
      .patch(`/users/${targetUser.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ isActive: false })
    assert.equal(statusRes.status, 200)

    // 2. 管理员变更用户角色（PATCH /users/:userId/role）
    const roleRes = await supertest(app)
      .patch(`/users/${targetUser.id}/role`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: 'admin' })
    assert.equal(roleRes.status, 200)

    // 3. 管理员禁用用户全部 Key（POST /users/:userId/disable-keys）
    const disableKeysRes = await supertest(app)
      .post(`/users/${targetUser.id}/disable-keys`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({})
    assert.equal(disableKeysRes.status, 200)

    // 4. 普通用户自助请求（登出）与普通用户越权请求管理员接口（403）——均不应误录
    const forbiddenRes = await supertest(app)
      .patch(`/users/${targetUser.id}/status`)
      .set('x-user-token', regularToken)
      .send({ isActive: true })
    assert.equal(forbiddenRes.status, 403)

    const logoutRes = await supertest(app).post('/users/logout').set('x-user-token', regularToken).send({})
    assert.equal(logoutRes.status, 200)

    await waitForAuditFlush()

    const auditResult = await adminAuditService.queryAdminAuditLogs({ module: 'users', pageSize: 20 })
    assert.equal(auditResult.items.length, 3, '仅应记录 3 条管理员用户管理写操作，不误录普通用户请求')

    const statusLog = auditResult.items.find((item) => item.path === `/users/${targetUser.id}/status`)
    assert.ok(statusLog)
    assert.equal(statusLog.operator, 'ssx-admin')
    assert.equal(statusLog.targetId, targetUser.id)
    assert.equal(statusLog.targetName, 'Alice Wang')
    assert.equal(statusLog.detail.before.isActive, true)
    assert.equal(statusLog.detail.before.username, 'alice')
    assert.deepEqual(
      statusLog.detail.changes.filter((change) => change.field === 'isActive'),
      [{ field: 'isActive', before: true, after: false }],
    )
    assert.equal(statusLog.detail.after.isActive, false)

    const roleLog = auditResult.items.find((item) => item.path === `/users/${targetUser.id}/role`)
    assert.ok(roleLog)
    assert.equal(roleLog.detail.before.role, 'user')
    assert.deepEqual(
      roleLog.detail.changes.filter((change) => change.field === 'role'),
      [{ field: 'role', before: 'user', after: 'admin' }],
    )
    assert.equal(roleLog.detail.after.role, 'admin')

    const disableLog = auditResult.items.find((item) => item.path === `/users/${targetUser.id}/disable-keys`)
    assert.ok(disableLog)
    assert.equal(disableLog.action, 'users_disable_keys')
    assert.equal(disableLog.detail.before.username, 'alice')
    assert.equal(disableLog.detail.before.role, 'admin')
  })

  test('#21 /users 静态路径 /redemption-history 与 /quota-info 不被 /:userId 遮蔽，且 /redeem-card 具备 IP 限流与失败锁定', async () => {
    const regularToken = 'd'.repeat(64)
    const regularUser = {
      id: 'u-redeem-01',
      username: 'redeemer',
      email: 'redeemer@example.com',
      displayName: 'Redeemer',
      role: 'user',
      isActive: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    await fakeClient.set(RedisKeys.user.byId(regularUser.id), JSON.stringify(regularUser))
    await fakeClient.set(
      RedisKeys.user.session(regularToken),
      JSON.stringify({
        userId: regularUser.id,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
    )
    const apiKeyId = 'key-redeem-own-01'
    await fakeClient.hset(RedisKeys.apiKey.byId(apiKeyId), {
      id: apiKeyId,
      userId: regularUser.id,
      name: 'Own Key',
      isActive: 'true',
      isAggregated: 'false',
    })

    const app = express()
    app.use(express.json())
    app.use('/users', userRoutes)

    // 1. 静态 GET 路由不再被 /:userId (requireAdmin) 拦截返回 403
    const historyRes = await supertest(app)
      .get('/users/redemption-history')
      .set('x-user-token', regularToken)
    assert.equal(historyRes.status, 200)

    const quotaRes = await supertest(app)
      .get(`/users/quota-info?apiKeyId=${apiKeyId}`)
      .set('x-user-token', regularToken)
    assert.equal(quotaRes.status, 200)
    assert.equal(quotaRes.body.data.isAggregated, false)

    // 2. POST /users/redeem-card 连续失败 5 次触发 IP 锁定（返回 403）
    for (let i = 0; i < 5; i += 1) {
      const failRes = await supertest(app)
        .post('/users/redeem-card')
        .set('x-user-token', regularToken)
        .send({ code: `INVALID-CODE-${i}`, apiKeyId })
      assert.equal(failRes.status, 400)
    }
    const lockedRes = await supertest(app)
      .post('/users/redeem-card')
      .set('x-user-token', regularToken)
      .send({ code: 'INVALID-CODE-6', apiKeyId })
    assert.equal(lockedRes.status, 403)
  })
})
