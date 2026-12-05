import assert from 'node:assert/strict'
import { describe, test, before, after, beforeEach, afterEach } from 'node:test'
import Redis from 'ioredis'
import express from 'express'
import supertest from 'supertest'

const timers = []
const savedInterval = globalThis.setInterval
globalThis.setInterval = (...args) => {
  const timer = savedInterval(...args)
  timer.unref?.()
  timers.push(timer)
  return timer
}
const { redis } = await import('../src/infra/redis.js')
const { RedisKeys } = await import('../src/infra/redis_key.js')
const { RedisLua } = await import('../src/infra/redis_lua.js')
const { apiKeyService } = await import('../src/modules/apikey/apikey_service.js')
const history = await import('../src/modules/apikey/apikey_change_history_service.js')
const { balanceLedger } = await import('../src/modules/payment/payment_balance_ledger.js')
const { paymentOrderService } = await import('../src/modules/payment/payment_order_service.js')
const { orderRepository } = await import('../src/modules/payment/payment_order_repository.js')
const { buildBackupArchive } = await import('../src/modules/admin/admin_backup_service.js')
const basic = await import('../scripts/data-transfer.js')
const enhanced = await import('../scripts/data-transfer-enhanced.js')
const audit = await import('../src/modules/admin/admin_audit_service.js')
const { asyncRoute } = await import('../src/common/route_handler.js')
const accountPlatforms = [
  ['claude', 'claude'],
  ['claude_console', 'claudeConsole'],
  ['ccr', 'ccr'],
  ['gemini', 'gemini'],
  ['gemini_api', 'geminiApi'],
  ['openai', 'openai'],
  ['openai_responses', 'openaiResponses'],
  ['azure_openai', 'azureOpenai'],
  ['bedrock', 'bedrock'],
  ['droid', 'droid'],
  ['grok', 'grok'],
]
const accountRouters = await Promise.all(
  accountPlatforms.map(async ([file, registry]) => ({
    file,
    registry,
    router: (await import(`../src/modules/account/account_${file}_routes.js`)).router,
  })),
)
const { webhookNotifier } = await import('../src/modules/webhook/webhook_notifier.js')
const { bedrockAccountService } = await import('../src/modules/account/account_bedrock_service.js')
const sendAnomaly = webhookNotifier.sendAccountAnomalyNotification
const sendEvent = webhookNotifier.sendAccountEvent

globalThis.setInterval = savedInterval

const url = process.env.CRS_FINANCE_TEST_REDIS_URL
const suite = url ? describe : describe.skip
suite('financial recovery on an owned disposable Redis', { concurrency: false }, () => {
  let client
  let originalEval
  let originalDuplicate
  let originalMulti
  const originalCas = orderRepository.casStatus
  before(async () => {
    assert.match(url, /^redis:\/\/127\.0\.0\.1:\d+\/?$/)
    client = new Redis(url, { lazyConnect: true, retryStrategy: null, maxRetriesPerRequest: 0 })
    await client.connect()
    assert.equal(await client.get('crs:test:owner'), process.env.CRS_FINANCE_TEST_OWNER)
    assert.ok(process.env.CRS_FINANCE_TEST_OWNER)
    redis.client = client
    redis.isConnected = true
    originalEval = client.eval
    originalDuplicate = client.duplicate
    originalMulti = client.multi
  })
  beforeEach(async () => {
    await client.flushdb()
    await client.hset(RedisKeys.system.migrationsApplied, history.CHANGE_HISTORY_MIGRATION_ID, String(Date.now()))
  })
  afterEach(() => {
    client.eval = originalEval
    client.duplicate = originalDuplicate
    client.multi = originalMulti
    orderRepository.casStatus = originalCas
    webhookNotifier.sendAccountAnomalyNotification = sendAnomaly
    webhookNotifier.sendAccountEvent = sendEvent
  })
  after(async () => {
    await client.quit()
    redis.client = null
    redis.isConnected = false
    timers.forEach(clearInterval)
  })
  const seed = async (id = 'review-key', mode = 'postpaid', limit = 150) => {
    await client.hset(RedisKeys.apiKey.byId(id), {
      id,
      name: id,
      billingMode: mode,
      isActive: 'true',
      totalCostLimit: String(limit),
      createdAt: new Date().toISOString(),
    })
  }
  const adjust = (id, amount, requestId = 'request-1', reason = 'review') =>
    apiKeyService.adjustPrepaidBalance(id, amount, { requestId, reason })
  const seedOrder = async () => {
    await seed()
    await orderRepository.save({
      id: 'order-1',
      apiKeyId: 'review-key',
      apiKeyName: 'review-key',
      status: 'paid',
      quotaAmount: 50,
      payAmount: 100,
      price: 100,
      createdAt: new Date().toISOString(),
      providerInstanceId: '',
    })
  }

  test('quota zero protection and real concurrent deductions preserve the sum', async () => {
    await seed()
    await assert.rejects(apiKeyService.deductTotalCostLimit('review-key', 150), /0/)
    await Promise.all(
      Array.from({ length: 5 }, () => apiKeyService.deductTotalCostLimit('review-key', 10, { recordHistory: true })),
    )
    assert.equal((await redis.getApiKey('review-key')).totalCostLimit, '100')
    assert.equal((await history.getKeyChangeHistory('review-key')).pagination.total, 5)
  })

  test('lost revoke reply cannot release committed idempotency or lose its event', async () => {
    await seed()
    await history.appendChangeHistory('review-key', { id: 'add-1', action: 'add_cost_limit', delta: { amount: 50 } })
    let lost = false
    client.eval = async function (...args) {
      const result = await originalEval.apply(this, args)
      if (!lost && args[0] === RedisLua.apiKey.deductTotalCostLimit) {
        lost = true
        throw new Error('lost committed reply')
      }
      return result
    }
    await assert.rejects(history.revokeQuickAddEntry('add-1'), /lost committed reply/)
    const replay = await history.revokeQuickAddEntry('add-1')
    assert.equal(replay.alreadyApplied, true)
    assert.equal(replay.actualDeducted, 50)
    assert.equal((await redis.getApiKey('review-key')).totalCostLimit, '100')
    assert.equal(
      (await history.getKeyChangeHistory('review-key')).items.filter((row) => row.action === 'deduct_cost_limit')
        .length,
      1,
    )
  })

  test('manual credit survives an unknown write outcome with one history entry', async () => {
    await seed('review-key', 'prepaid')
    let lost = false
    client.eval = async function (...args) {
      const result = await originalEval.apply(this, args)
      if (!lost && args[0] === RedisLua.payment.applyBalanceChange) {
        lost = true
        throw new Error('lost committed reply')
      }
      return result
    }
    await assert.rejects(adjust('review-key', 10), /lost committed reply/)
    assert.equal((await adjust('review-key', 10)).alreadyApplied, true)
    assert.equal(await balanceLedger.get('review-key'), 10)
    assert.equal((await history.getKeyChangeHistory('review-key')).pagination.total, 1)
  })

  test('manual idempotency is scoped by Key and rejects changed amount or reason', async () => {
    await seed('a', 'prepaid')
    await seed('b', 'prepaid')
    await adjust('a', 10)
    await adjust('b', 20)
    assert.equal((await history.queryGlobalChangeHistory()).pagination.total, 2)
    await assert.rejects(adjust('a', 50), { statusCode: 409 })
    await assert.rejects(adjust('a', 10, 'request-1', 'changed'), { statusCode: 409 })
    assert.equal(await balanceLedger.get('a'), 10)
    const first = await adjust('b', -50, 'debit-1')
    const replay = await adjust('b', -50, 'debit-1')
    assert.equal(first.actualDeducted, 20)
    assert.equal(replay.actualDeducted, 20)
    assert.equal(replay.alreadyApplied, true)
    assert.equal(await balanceLedger.get('b'), 0)
  })

  test('an absent manual idempotency key is rejected before any write', async () => {
    await seed('review-key', 'prepaid')
    await assert.rejects(apiKeyService.adjustPrepaidBalance('review-key', 10, { reason: 'review' }), {
      statusCode: 400,
    })
    assert.equal(await balanceLedger.get('review-key'), 0)
  })

  test('failed first credit does not freeze a baseline while the Key is postpaid', async () => {
    await seedOrder()
    await client.set(RedisKeys.usage.costTotal('review-key'), '40')
    client.eval = async function (...args) {
      if (args[0] === RedisLua.payment.applyBalanceChange) throw new Error('before commit')
      return originalEval.apply(this, args)
    }
    await assert.rejects(paymentOrderService.fulfillOrder('order-1'), /before commit/)
    assert.equal(await client.get(RedisKeys.payment.balanceBaseline('review-key')), null)
    assert.equal((await redis.getApiKey('review-key')).billingMode, 'postpaid')
    await client.set(RedisKeys.usage.costTotal('review-key'), '50')
    client.eval = originalEval
    await paymentOrderService.fulfillOrder('order-1')
    assert.equal(await balanceLedger.get('review-key'), 50)
    assert.equal(await client.get(RedisKeys.payment.balanceBaseline('review-key')), '50')
  })

  test('order completion retry preserves the original credit snapshot', async () => {
    await seedOrder()
    let fail = true
    orderRepository.casStatus = async function (...args) {
      if (fail) {
        fail = false
        throw new Error('completion unavailable')
      }
      return originalCas.apply(this, args)
    }
    await assert.rejects(paymentOrderService.fulfillOrder('order-1'), /completion unavailable/)
    await paymentOrderService.fulfillOrder('order-1')
    const rows = (await history.getKeyChangeHistory('review-key')).items
    assert.equal(rows.length, 1)
    assert.deepEqual(rows[0].before, { balance: 0 })
    assert.deepEqual(rows[0].after, { balance: 50 })
  })

  test('type corruption is rejected before changing money or idempotency state', async () => {
    await seed('review-key', 'prepaid')
    await client.set(RedisKeys.apiKey.changeHistoryItems, 'wrong type')
    await assert.rejects(adjust('review-key', 20), /Unexpected Redis type/)
    assert.equal(await balanceLedger.get('review-key'), 0)
    assert.equal(await client.scard(RedisKeys.payment.balanceApplied('review-key')), 0)
  })

  test('recent refunds are backfilled even for orders created before retention', async () => {
    await seed('review-key', 'prepaid')
    const createdAt = new Date(Date.now() - 185 * 86400000).toISOString()
    await orderRepository.save({
      id: 'old-order',
      apiKeyId: 'review-key',
      status: 'refunded',
      quotaAmount: 50,
      reversedQuota: 20,
      createdAt,
      completedAt: createdAt,
      refundedAt: new Date().toISOString(),
    })
    await history.backfillGlobalChangeHistory()
    const rows = (await history.queryGlobalChangeHistory()).items
    assert.equal(rows.length, 1)
    assert.equal(rows[0].action, 'prepaid_refund')
    assert.equal(rows[0].delta.amount, -20)
  })

  test('single-Key history filters and removes records older than 180 days', async () => {
    await seed()
    const old = {
      id: 'old',
      keyId: 'review-key',
      time: new Date(Date.now() - 185 * 86400000).toISOString(),
      action: 'add_cost_limit',
      delta: { amount: 10 },
    }
    await client.lpush(RedisKeys.apiKey.changeHistory('review-key'), JSON.stringify(old))
    assert.equal((await history.getKeyChangeHistory('review-key')).pagination.total, 0)
    await history.appendChangeHistory('review-key', { id: 'new', action: 'add_cost_limit', delta: { amount: 10 } })
    assert.equal(await client.llen(RedisKeys.apiKey.changeHistory('review-key')), 1)
    assert.equal((await history.getKeyChangeHistory('review-key', { scope: 'quota' })).pagination.total, 1)
  })

  test('both CLI importers restore postpaid, prepaid, periodic costs, history and operation results', async () => {
    await seed('postpaid', 'postpaid', 100)
    await client.set(RedisKeys.usage.costTotal('postpaid'), '90')
    await client.set(RedisKeys.usage.costDaily('postpaid', '2026-12-05'), '7', 'EX', 3600)
    await seed('prepaid', 'prepaid')
    await adjust('prepaid', 100)
    await adjust('prepaid', -20, 'refund-1')
    const archive = await buildBackupArchive({ mode: 'full' })
    for (const importer of [basic, enhanced]) {
      await client.flushdb()
      await importer.importBackupPayload(archive, { forceOverwrite: true })
      assert.equal(await client.get(RedisKeys.usage.costTotal('postpaid')), '90')
      assert.equal(await client.get(RedisKeys.usage.costDaily('postpaid', '2026-12-05')), '7')
      assert.equal(await balanceLedger.get('prepaid'), 80)
      assert.equal((await history.getKeyChangeHistory('prepaid')).pagination.total, 2)
      assert.equal((await adjust('prepaid', 100)).alreadyApplied, true)
      assert.equal(await balanceLedger.get('prepaid'), 80)
    }
  })

  test('force restore deletes absent counters and stale group reverse membership', async () => {
    await seed('review-key', 'prepaid')
    await adjust('review-key', 100)
    await client.hset(RedisKeys.accountGroup.group('group-1'), { id: 'group-1', platform: 'claude', name: 'group' })
    await client.sadd(RedisKeys.accountGroup.groups, 'group-1')
    await client.sadd(RedisKeys.accountGroup.members('group-1'), 'source-account')
    const archive = await buildBackupArchive({ mode: 'full' })
    for (const importer of [basic, enhanced]) {
      await client.set(RedisKeys.payment.balanceRefunded('review-key'), '20')
      await client.set(RedisKeys.usage.costTotal('review-key'), '30')
      await client.del(RedisKeys.accountGroup.members('group-1'))
      await client.sadd(RedisKeys.accountGroup.members('group-1'), 'stale-account')
      await client.sadd(RedisKeys.accountGroup.reverse('claude', 'stale-account'), 'group-1')
      await importer.importBackupPayload(archive, { forceOverwrite: true })
      assert.equal(await balanceLedger.get('review-key'), 100)
      assert.equal(await client.get(RedisKeys.payment.balanceRefunded('review-key')), null)
      assert.deepEqual(await client.smembers(RedisKeys.accountGroup.reverse('claude', 'stale-account')), [])
      assert.deepEqual(await client.smembers(RedisKeys.accountGroup.reverse('claude', 'source-account')), ['group-1'])
    }
  })

  test('a failed backup read produces no archive', async () => {
    await seed('review-key', 'prepaid')
    await client.hset(RedisKeys.payment.balanceRefunded('review-key'), 'bad', 'value')
    await assert.rejects(buildBackupArchive({ mode: 'full' }), /WRONGTYPE/)
  })

  test('backup refuses a snapshot changed while being read', async () => {
    await seed()
    client.duplicate = function (...args) {
      const connection = originalDuplicate.apply(this, args)
      const get = connection.get
      let changed = false
      connection.get = async function (...values) {
        const result = await get.apply(this, values)
        if (!changed) {
          changed = true
          await client.hset(RedisKeys.apiKey.byId('review-key'), 'name', 'concurrent edit')
        }
        return result
      }
      return connection
    }
    await assert.rejects(buildBackupArchive({ mode: 'full' }), /业务数据发生变化/)
  })

  test('invalid archive fails preflight without writing any object', async () => {
    await seed('review-key', 'prepaid')
    const archive = await buildBackupArchive({ mode: 'full' })
    delete archive.data.paymentBalanceLedger[0].credit
    await client.flushdb()
    await assert.rejects(basic.importBackupPayload(archive, { forceOverwrite: true }), /预检失败/)
    assert.equal(await client.dbsize(), 0)
  })

  test('a restore command error reports progress and stops; force replay is safe', async () => {
    await seed('review-key', 'prepaid')
    await adjust('review-key', 100)
    const archive = await buildBackupArchive({ mode: 'full' })
    await client.flushdb()
    let failed = false
    client.multi = function (...args) {
      const transaction = originalMulti.apply(this, args)
      const exec = transaction.exec
      transaction.exec = async function (...values) {
        const results = await exec.apply(this, values)
        if (!failed) {
          failed = true
          results[0] = [new Error('injected command failure'), null]
        }
        return results
      }
      return transaction
    }
    await assert.rejects(basic.importBackupPayload(archive, { forceOverwrite: true }), (error) => {
      assert.equal(error.progress.errors, 1)
      assert.equal(error.progress.imported, 0)
      return true
    })
    client.multi = originalMulti
    await basic.importBackupPayload(archive, { forceOverwrite: true })
    assert.equal(await balanceLedger.get('review-key'), 100)
    assert.equal((await adjust('review-key', 100)).alreadyApplied, true)
  })

  test('missing indexed history and malformed ledger reads abort backup', async () => {
    await seed('review-key', 'prepaid')
    await client.zadd(RedisKeys.apiKey.changeHistoryIndex, Date.now(), 'missing-history')
    await assert.rejects(buildBackupArchive({ mode: 'full' }), /历史缺失/)
    await client.del(RedisKeys.apiKey.changeHistoryIndex)
    await client.hset(RedisKeys.payment.balanceCredit('review-key'), 'wrong', 'type')
    await assert.rejects(buildBackupArchive({ mode: 'full' }), /WRONGTYPE/)
  })

  test('missing config sections and destination type errors fail before any restore writes', async () => {
    await seed('review-key', 'prepaid')
    const archive = await buildBackupArchive({ mode: 'full' })
    await client.flushdb()
    const incomplete = structuredClone(archive)
    delete incomplete.data.systemConfigs.webhookConfig
    await assert.rejects(basic.importBackupPayload(incomplete, { forceOverwrite: true }), /缺少配置项/)
    assert.equal(await client.dbsize(), 0)
    await client.set(RedisKeys.apiKey.idx.all, 'wrong type')
    await assert.rejects(basic.importBackupPayload(archive, { forceOverwrite: true }), /预检失败/)
    assert.equal(await client.dbsize(), 1)
  })

  test('upgrading a legacy manual receipt preserves history and scopes colliding old IDs by Key', async () => {
    for (const id of ['legacy-a', 'legacy-b']) {
      await seed(id, 'prepaid')
      await client.set(RedisKeys.payment.balanceCredit(id), '25')
      await client.sadd(RedisKeys.payment.balanceApplied(id), 'manual:old-request')
      await client.rpush(
        RedisKeys.payment.balanceTx(id),
        JSON.stringify({
          type: 'credit',
          amount: 25,
          refId: 'manual:old-request',
          reason: 'review',
          at: new Date().toISOString(),
        }),
      )
      await history.appendChangeHistory(id, {
        id: 'manual:old-request:credit',
        action: 'prepaid_manual_credit',
        before: { balance: 0 },
        after: { balance: 25 },
        delta: { amount: 25 },
      })
    }
    for (const id of ['legacy-a', 'legacy-b']) {
      const replay = await adjust(id, 25, 'old-request')
      assert.equal(replay.alreadyApplied, true)
      assert.equal(replay.beforeBalance, 0)
      assert.equal(replay.newBalance, 25)
      assert.equal(await balanceLedger.get(id), 25)
      const entries = await history.getKeyChangeHistory(id)
      assert.equal(entries.pagination.total, 1)
      assert.equal(entries.items[0].before.balance, 0)
    }
    assert.equal(await client.zcard(RedisKeys.apiKey.changeHistoryIndex), 2)
    await assert.rejects(adjust('legacy-a', 50, 'old-request'), /不同的调账参数/)
  })

  test('legacy applied credit with no prior history is recovered without fabricating before balances', async () => {
    await seed('review-key', 'prepaid')
    await client.set(RedisKeys.payment.balanceCredit('review-key'), '30')
    await client.sadd(RedisKeys.payment.balanceApplied('review-key'), 'manual:old-request')
    await client.rpush(
      RedisKeys.payment.balanceTx('review-key'),
      JSON.stringify({
        type: 'credit',
        amount: 30,
        refId: 'manual:old-request',
        reason: 'review',
        at: new Date().toISOString(),
      }),
    )
    const replay = await adjust('review-key', 30, 'old-request')
    assert.equal(replay.alreadyApplied, true)
    assert.equal(replay.beforeBalance, null)
    assert.equal(await balanceLedger.get('review-key'), 30)
    const entries = await history.getKeyChangeHistory('review-key')
    assert.equal(entries.items[0].before, null)
    assert.equal(entries.items[0].meta.recoveredLegacyResult, true)
    await adjust('review-key', 30, 'old-request')
    assert.equal((await history.getKeyChangeHistory('review-key')).pagination.total, 1)
  })

  test('user index empty and rebuild markers are not exported as user profiles', async () => {
    await client.set(RedisKeys.emptyMarker(RedisKeys.user.index), '1')
    await client.sadd(`${RedisKeys.user.index}:rebuild:fixture`, 'not-a-user')
    const backup = await buildBackupArchive({ mode: 'full' })
    assert.deepEqual(backup.data.users, [])
    assert.equal(backup.counts.users, 0)
  })

  test('full backup restores ownership, roles and status and expires only restored user sessions', async () => {
    const user = { id: 'owner-1', username: 'customer', role: 'admin', isActive: true, email: 'owner@example.com' }
    await client.set(RedisKeys.user.byId(user.id), JSON.stringify(user))
    await client.set(RedisKeys.user.byName(user.username), user.id)
    await client.sadd(RedisKeys.user.index, user.id)
    const disabledUser = { id: 'disabled-owner', username: 'disabled-customer', role: 'user', isActive: false }
    await client.set(RedisKeys.user.byId(disabledUser.id), JSON.stringify(disabledUser))
    await seed('owned-key')
    await client.hset(RedisKeys.apiKey.byId('owned-key'), { userId: user.id, userUsername: user.username })
    assert.equal((await apiKeyService.validateKeyActiveById('owned-key')).valid, true)
    const backup = await buildBackupArchive({ mode: 'full' })
    assert.equal(backup.data.users.length, 2)
    const sanitized = await buildBackupArchive({ mode: 'sanitized' })
    assert.equal(sanitized.data.users.find((item) => item.id === user.id).email, '[REDACTED]')
    for (const importer of [basic, enhanced]) {
      await client.flushdb()
      await client.set(
        RedisKeys.user.byId(user.id),
        JSON.stringify({ ...user, role: 'user', isActive: false, username: 'old-name' }),
      )
      await client.set(RedisKeys.user.byName('old-name'), user.id)
      await client.set(RedisKeys.user.session('old-session'), JSON.stringify({ userId: user.id }))
      await client.set(RedisKeys.user.session('other-session'), JSON.stringify({ userId: 'unrelated-user' }))
      await importer.importBackupPayload(backup, { forceOverwrite: true })
      assert.deepEqual(JSON.parse(await client.get(RedisKeys.user.byId(user.id))), user)
      assert.deepEqual(JSON.parse(await client.get(RedisKeys.user.byId(disabledUser.id))), disabledUser)
      assert.equal(await client.get(RedisKeys.user.byName(user.username)), user.id)
      assert.equal(await client.exists(RedisKeys.user.byName('old-name')), 0)
      assert.equal(await client.sismember(RedisKeys.user.index, user.id), 1)
      assert.equal(await client.exists(RedisKeys.user.session('old-session')), 0)
      assert.equal(await client.exists(RedisKeys.user.session('other-session')), 1)
      assert.equal((await apiKeyService.validateKeyActiveById('owned-key')).valid, true)
    }
  })

  test('missing owners and occupied usernames stop restore before any writes', async () => {
    const user = { id: 'owner-1', username: 'customer', role: 'user', isActive: true }
    await client.set(RedisKeys.user.byId(user.id), JSON.stringify(user))
    await seed('owned-key')
    await client.hset(RedisKeys.apiKey.byId('owned-key'), 'userId', user.id)
    const backup = await buildBackupArchive({ mode: 'full' })
    const incomplete = structuredClone(backup)
    incomplete.data.users = []
    await client.flushdb()
    await assert.rejects(basic.importBackupPayload(incomplete, { forceOverwrite: true }), /缺少所属用户/)
    assert.equal(await client.dbsize(), 0)
    await client.set(RedisKeys.user.byName(user.username), 'different-id')
    await assert.rejects(basic.importBackupPayload(backup, { forceOverwrite: true }), /另一用户 ID/)
    assert.equal(await client.dbsize(), 1)
  })

  test('legacy webpage backups missing ownership and revoke state fail before restore', async () => {
    await seed()
    const backup = await buildBackupArchive({ mode: 'full' })
    backup.metadata.version = '1.2'
    delete backup.data.users
    delete backup.data.changeHistoryRevokeResults
    await client.flushdb()
    await assert.rejects(basic.importBackupPayload(backup, { forceOverwrite: true }), /1.3/)
    assert.equal(await client.dbsize(), 0)
  })

  test('restoring an unrevoked backup removes later revoke guards even with interactive conflict decisions', async () => {
    await seed('review-key', 'postpaid', 100)
    await apiKeyService.addTotalCostLimit('review-key', 50, { recordHistory: true })
    const entry = (await history.getKeyChangeHistory('review-key')).items[0]
    const backup = await buildBackupArchive({ mode: 'full' })
    await history.revokeQuickAddEntry(entry.id)
    await basic.importBackupPayload(backup, { confirmFn: async (label) => label.startsWith('Key 与计费账本') })
    assert.equal(await client.exists(RedisKeys.apiKey.changeHistoryRevokeResult(entry.id)), 0)
    assert.equal(await client.hexists(RedisKeys.apiKey.changeHistoryRevoked, entry.id), 0)
    const result = await history.revokeQuickAddEntry(entry.id)
    assert.equal(result.alreadyApplied, false)
    assert.equal((await redis.getApiKey('review-key')).totalCostLimit, '100')
  })

  test('revoke receipts and legacy pending guards survive full backup recovery', async () => {
    await seed('review-key', 'postpaid', 100)
    await apiKeyService.addTotalCostLimit('review-key', 50, { recordHistory: true })
    const entry = (await history.getKeyChangeHistory('review-key')).items[0]
    await history.revokeQuickAddEntry(entry.id)
    const backup = await buildBackupArchive({ mode: 'full' })
    await client.flushdb()
    await basic.importBackupPayload(backup, { forceOverwrite: true })
    assert.equal((await history.revokeQuickAddEntry(entry.id)).alreadyApplied, true)
    assert.equal((await redis.getApiKey('review-key')).totalCostLimit, '100')
    await client.set(RedisKeys.apiKey.changeHistoryRevokeResult(entry.id), 'pending:legacy-request')
    await client.hdel(RedisKeys.apiKey.changeHistoryRevoked, entry.id)
    const legacy = await buildBackupArchive({ mode: 'full' })
    await client.flushdb()
    await basic.importBackupPayload(legacy, { forceOverwrite: true })
    await assert.rejects(history.revokeQuickAddEntry(entry.id), /旧撤回操作/)
    assert.equal((await redis.getApiKey('review-key')).totalCostLimit, '100')
  })

  test('editing quota cannot commit money or indexes when required history is unwritable', async () => {
    await seed('review-key', 'postpaid', 100)
    await client.set(RedisKeys.apiKey.changeHistoryIndex, 'wrong-type')
    await assert.rejects(
      apiKeyService.updateApiKey('review-key', { totalCostLimit: 120, name: 'new-name' }),
      /Unexpected Redis type/,
    )
    assert.equal((await redis.getApiKey('review-key')).totalCostLimit, '100')
    assert.equal((await redis.getApiKey('review-key')).name, 'review-key')
    assert.equal(await client.zcard(RedisKeys.apiKey.idx.name), 0)
    await client.del(RedisKeys.apiKey.changeHistoryIndex)
    await apiKeyService.updateApiKey('review-key', { totalCostLimit: 120, name: 'new-name' })
    const entries = await history.getKeyChangeHistory('review-key')
    assert.equal(entries.pagination.total, 1)
    assert.deepEqual(entries.items[0].before, { totalCostLimit: 100 })
    assert.deepEqual(entries.items[0].after, { totalCostLimit: 120 })
  })

  test('an edit with a lost commit reply leaves exactly one quota history entry on retry', async () => {
    await seed('review-key', 'postpaid', 100)
    let loseReply = true
    client.duplicate = function (...args) {
      const connection = originalDuplicate.apply(this, args)
      const multi = connection.multi
      connection.multi = function (...values) {
        const transaction = multi.apply(this, values)
        const exec = transaction.exec
        transaction.exec = async function (...params) {
          const result = await exec.apply(this, params)
          if (loseReply && result) {
            loseReply = false
            throw new Error('lost committed edit reply')
          }
          return result
        }
        return transaction
      }
      return connection
    }
    await assert.rejects(apiKeyService.updateApiKey('review-key', { totalCostLimit: 120 }), /lost committed edit reply/)
    await apiKeyService.updateApiKey('review-key', { totalCostLimit: 120 })
    assert.equal((await redis.getApiKey('review-key')).totalCostLimit, '120')
    assert.equal((await history.getKeyChangeHistory('review-key')).pagination.total, 1)
  })

  test('editing quota retries concurrent changes and records the actual preceding limit', async () => {
    await seed('review-key', 'postpaid', 100)
    let mutate = true
    client.duplicate = function (...args) {
      const connection = originalDuplicate.apply(this, args)
      const read = connection.hgetall
      connection.hgetall = async function (...values) {
        const snapshot = await read.apply(this, values)
        if (mutate && values[0] === RedisKeys.apiKey.byId('review-key')) {
          mutate = false
          await apiKeyService.addTotalCostLimit('review-key', 10, { recordHistory: true })
        }
        return snapshot
      }
      return connection
    }
    await apiKeyService.updateApiKey('review-key', { totalCostLimit: 120 })
    const entries = await history.getKeyChangeHistory('review-key')
    assert.equal(entries.pagination.total, 2)
    assert.equal(entries.items.find((entry) => entry.action === 'update_cost_limit').before.totalCostLimit, 110)
  })

  for (const { file, registry, router } of accountRouters) {
    test(`explicit schedulable target is idempotent for ${file}`, async () => {
      let notifications = 0
      webhookNotifier.sendAccountAnomalyNotification = async () => {
        notifications++
      }
      webhookNotifier.sendAccountEvent = async () => {
        notifications++
      }
      const account = {
        id: 'account-1',
        name: 'test-account',
        schedulable: 'true',
        isActive: 'true',
        accountType: 'shared',
      }
      if (registry === 'bedrock') {
        await client.set(
          RedisKeys.accounts[registry](account.id),
          JSON.stringify({
            ...account,
            schedulable: true,
            isActive: true,
            credentialType: 'bearer_token',
            bearerToken: bedrockAccountService._encryptAwsCredentials({ token: 'isolated-test-only' }),
          }),
        )
      } else {
        await client.hset(RedisKeys.accounts[registry](account.id), account)
      }
      await client.sadd(RedisKeys.accounts[`${registry}Index`], account.id)
      const route = router.stack.find((layer) => layer.route?.path.endsWith('/toggle-schedulable')).route
      const handler = route.stack.at(-1).handle
      const app = express()
      app.use(express.json())
      app.put(route.path, handler)
      const url = route.path.replace(/:accountId|:id/g, account.id)
      const first = await supertest(app).put(url).send({ schedulable: false }).expect(200)
      assert.equal(first.body.data.schedulable, false)
      const sent = notifications
      const retry = await supertest(app).put(url).send({ schedulable: false }).expect(200)
      assert.equal(retry.body.data.schedulable, false)
      assert.equal(notifications, sent)
      const enabled = await supertest(app).put(url).send({ schedulable: true }).expect(200)
      assert.equal(enabled.body.data.schedulable, true)
      await supertest(app).put(url).send({ schedulable: 'false' }).expect(400)
      const toggle = await supertest(app).put(url).send({}).expect(200)
      assert.equal(toggle.body.data.schedulable, false)
    })
  }

  test('audit captures actual post-toggle fields before returning the response', async () => {
    await client.hset(RedisKeys.accounts.claude('account-1'), { id: 'account-1', name: 'Account', schedulable: 'true' })
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => {
      req.admin = { username: 'test-admin' }
      next()
    })
    app.use('/admin', audit.createAdminAuditMiddleware())
    app.put(
      '/admin/claude-accounts/account-1/toggle-schedulable',
      asyncRoute(async () => {
        await client.hset(RedisKeys.accounts.claude('account-1'), 'schedulable', 'false')
        return { schedulable: false }
      }),
    )
    await supertest(app).put('/admin/claude-accounts/account-1/toggle-schedulable').send({}).expect(200)
    let rows = []
    for (let attempt = 0; attempt < 20 && !rows.length; attempt++) {
      rows = (await audit.queryAdminAuditLogs()).items
      if (!rows.length) await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.deepEqual(rows[0].detail.changes, [{ field: 'schedulable', before: 'true', after: 'false' }])
  })
})
