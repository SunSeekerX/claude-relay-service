import { readUserRestoreSessions, prepareUserRestore, queueUserRestore } from '../user/user_backup.js'
import { redis } from '../../infra/redis.js'
import { RedisKeys, TTL } from '../../infra/redis_key.js'
import { RedisLua } from '../../infra/redis_lua.js'
import { checkedRedisResults } from '../../infra/redis_transaction.js'
import { ACCOUNT_PLATFORMS, SYSTEM_CONFIG_SPECS, validateWebBackup, accountingKeyOwner } from './admin_backup_schema.js'
import { apiKeyIndexService } from '../apikey/apikey_index_service.js'
import { createChangeHistoryRecord, changeHistoryWriteArgs } from '../apikey/apikey_change_history_service.js'

const hashValue = (value) => (typeof value === 'object' ? JSON.stringify(value) : String(value))
const replaceHash = (queue, key, value) => {
  queue.del(key)
  if (Object.keys(value).length) {
    queue.hset(key, Object.fromEntries(Object.entries(value).map(([field, item]) => [field, hashValue(item)])))
  }
}
const replaceSet = (queue, key, values) => {
  queue.del(key)
  if (values.length) {
    queue.sadd(key, ...values)
  }
}
const replaceString = (queue, key, value) => {
  queue.del(key)
  if (value !== null) {
    queue.set(key, String(value))
  }
}
const ledgerKeys = (id) => [
  RedisKeys.payment.balanceCredit(id),
  RedisKeys.payment.balanceRefunded(id),
  RedisKeys.payment.balanceBaseline(id),
  RedisKeys.usage.costTotal(id),
  RedisKeys.payment.balanceApplied(id),
  RedisKeys.payment.balanceReversed(id),
  RedisKeys.payment.balanceOperations(id),
  RedisKeys.payment.balanceTx(id),
]
const parseTags = (value) => (Array.isArray(value) ? value : value ? JSON.parse(value) : [])

export const importWebBackup = async (archive, { forceOverwrite = false, skipConflicts = false, confirmFn } = {}) => {
  const data = validateWebBackup(archive)
  const client = redis.getClientSafe()
  const jobs = []
  const stats = { imported: 0, skipped: 0, errors: 0, completed: [] }
  const skippedKeys = new Set()
  const restoredKeys = new Set()
  const plan = async (name, exists, build) => {
    if (exists && !forceOverwrite && (skipConflicts || !(await confirmFn?.(`${name} 已存在，是否覆盖？`)))) {
      stats.skipped++
      return false
    }
    const commands = []
    const queue = new Proxy(
      {},
      {
        get:
          (_target, method) =>
          (...args) => {
            commands.push([method, args])
            return queue
          },
      },
    )
    await build(queue)
    jobs.push({ name, commands })
    return true
  }
  const users = data.users ?? []
  const sessions = await readUserRestoreSessions(
    client,
    users.map((user) => user.id),
  )
  for (const user of users) {
    const state = await prepareUserRestore(client, user)
    await plan(`用户 ${user.username} (${user.id})`, Boolean(state.previous), (queue) => {
      queueUserRestore(queue, user, state, sessions.get(user.id))
    })
  }
  const existingAccounting = new Map()
  for (const pattern of [RedisKeys.usage.costPattern, RedisKeys.usage.opusPattern]) {
    let cursor = '0'
    do {
      const [next, keys] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 200)
      cursor = next
      for (const key of keys) {
        const owner = accountingKeyOwner(key)
        if (owner && key !== RedisKeys.usage.costTotal(owner)) {
          if (!existingAccounting.has(owner)) {
            existingAccounting.set(owner, new Set())
          }
          existingAccounting.get(owner).add(key)
        }
      }
    } while (cursor !== '0')
  }
  const sourceAccounting = new Map()
  for (const item of data.apiKeyAccounting) {
    if (!sourceAccounting.has(item.keyId)) {
      sourceAccounting.set(item.keyId, [])
    }
    sourceAccounting.get(item.keyId).push(item)
  }
  apiKeyIndexService.init(redis)
  const sourceKeys = new Map(data.apiKeys.map((key) => [key.id, key]))
  for (const ledger of data.paymentBalanceLedger) {
    const id = ledger.keyId
    const key = sourceKeys.get(id)
    const old = await client.hgetall(RedisKeys.apiKey.byId(id))
    const exists =
      Object.keys(old).length > 0 ||
      (await Promise.all(ledgerKeys(id).map((name) => client.exists(name)))).some(Boolean)
    const accepted = await plan(`Key 与计费账本 ${id}`, exists, async (queue) => {
      if (key) {
        replaceHash(queue, RedisKeys.apiKey.byId(id), key)
        if (old.apiKey) {
          queue.hdel(RedisKeys.apiKey.hashMap, old.apiKey)
        }
        if (key.apiKey) {
          queue.hset(RedisKeys.apiKey.hashMap, key.apiKey, id)
        }
        await apiKeyIndexService.updateIndex(
          id,
          { ...key, tags: parseTags(key.tags) },
          { ...old, tags: parseTags(old.tags) },
          queue,
        )
        await apiKeyIndexService.addToIndex({ ...key, tags: parseTags(key.tags) }, queue)
        queue.zrem(RedisKeys.apiKey.idx.deletedAt, id)
        if (key.isDeleted === 'true' || key.isDeleted === true) {
          queue.zadd(
            RedisKeys.apiKey.idx.deletedAt,
            Date.parse(key.deletedAt || key.updatedAt || key.createdAt) || 0,
            id,
          )
        }
      }
      replaceString(queue, RedisKeys.payment.balanceCredit(id), ledger.credit)
      replaceString(queue, RedisKeys.payment.balanceRefunded(id), ledger.refunded)
      replaceString(queue, RedisKeys.payment.balanceBaseline(id), ledger.baseline)
      replaceString(queue, RedisKeys.usage.costTotal(id), ledger.usageCostTotal)
      for (const keyName of existingAccounting.get(id) ?? []) {
        queue.del(keyName)
      }
      for (const item of sourceAccounting.get(id) ?? []) {
        if (item.expiresAt !== null && item.expiresAt <= Date.now()) {
          continue
        }
        queue.set(item.key, String(item.value))
        if (item.expiresAt !== null) {
          queue.pexpireat(item.key, item.expiresAt)
        }
      }
      replaceSet(queue, RedisKeys.payment.balanceApplied(id), ledger.applied)
      replaceHash(queue, RedisKeys.payment.balanceReversed(id), ledger.reversed)
      replaceHash(queue, RedisKeys.payment.balanceOperations(id), ledger.operations)
      queue.del(RedisKeys.payment.balanceTx(id))
      if (ledger.tx.length) {
        queue.rpush(
          RedisKeys.payment.balanceTx(id),
          ...ledger.tx.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))),
        )
      }
    })
    if (!accepted) {
      skippedKeys.add(id)
    } else {
      restoredKeys.add(id)
    }
  }
  for (const spec of ACCOUNT_PLATFORMS) {
    for (const account of data.accounts[spec.key]) {
      const key = RedisKeys.accounts[spec.key](account.id)
      await plan(`账户 ${spec.key}/${account.id}`, await client.exists(key), (queue) => {
        if (spec.type === 'string') {
          replaceString(queue, key, JSON.stringify(account))
        } else {
          replaceHash(queue, key, account)
        }
        queue.sadd(RedisKeys.accounts[`${spec.key}Index`], account.id)
        queue.del(RedisKeys.emptyMarker(RedisKeys.accounts[`${spec.key}Index`]))
      })
    }
  }
  for (const group of data.accountGroups) {
    const key = RedisKeys.accountGroup.group(group.id)
    const old = await client.hgetall(key)
    const oldMembers = await client.smembers(RedisKeys.accountGroup.members(group.id))
    await plan(`账户分组 ${group.id}`, Object.keys(old).length > 0, (queue) => {
      const { members, ...fields } = group
      for (const id of oldMembers) {
        if (old.platform) {
          queue.srem(RedisKeys.accountGroup.reverse(old.platform, id), group.id)
        }
      }
      replaceHash(queue, key, fields)
      replaceSet(queue, RedisKeys.accountGroup.members(group.id), members)
      for (const id of members) {
        if (group.platform) {
          queue.sadd(RedisKeys.accountGroup.reverse(group.platform, id), group.id)
        }
      }
      queue.sadd(RedisKeys.accountGroup.groups, group.id)
    })
  }
  for (const [section, hashKey] of [
    ['proxyConfigs', RedisKeys.proxy.configs],
    ['proxyGroups', RedisKeys.proxy.groups],
  ]) {
    for (const value of data[section]) {
      await plan(`${section} ${value.id}`, Boolean(await client.hget(hashKey, value.id)), (queue) => {
        const { members, ...fields } = value
        queue.hset(hashKey, value.id, JSON.stringify(fields))
        if (section === 'proxyGroups') {
          replaceSet(queue, RedisKeys.proxy.groupMembers(value.id), members)
        }
      })
    }
  }
  for (const [section, keyFn, index] of [
    ['paymentPlans', RedisKeys.payment.plan, RedisKeys.payment.plansAll],
    ['paymentProviders', RedisKeys.payment.provider, RedisKeys.payment.providersAll],
  ]) {
    for (const row of data[section]) {
      await plan(`${section} ${row.id}`, await client.exists(keyFn(row.id)), (queue) => {
        replaceHash(queue, keyFn(row.id), row)
        queue.sadd(index, row.id)
      })
    }
  }
  for (const order of data.paymentOrders) {
    if (skippedKeys.has(order.apiKeyId)) {
      stats.skipped++
      continue
    }
    const key = RedisKeys.payment.order(order.id)
    const old = await client.hgetall(key)
    await plan(`支付订单 ${order.id}`, Object.keys(old).length > 0, (queue) => {
      if (old.status) {
        queue.zrem(RedisKeys.payment.orderIdxStatus(old.status), order.id)
      }
      if (old.apiKeyId) {
        queue.zrem(RedisKeys.payment.orderApikey(old.apiKeyId), order.id)
      }
      if (old.outTradeNo) {
        queue.del(RedisKeys.payment.orderOuttrade(old.outTradeNo))
      }
      queue.zrem(RedisKeys.payment.orderIdxPending, order.id)
      replaceHash(queue, key, order)
      const score = Date.parse(order.createdAt) || 0
      queue.zadd(RedisKeys.payment.orderIdxCreated, score, order.id)
      if (order.status) {
        queue.zadd(RedisKeys.payment.orderIdxStatus(order.status), score, order.id)
      }
      if (order.apiKeyId) {
        queue.zadd(RedisKeys.payment.orderApikey(order.apiKeyId), score, order.id)
      }
      if (order.outTradeNo) {
        queue.set(RedisKeys.payment.orderOuttrade(order.outTradeNo), order.id)
      }
      if (order.status === 'pending' && order.expiresAt) {
        queue.zadd(RedisKeys.payment.orderIdxPending, Date.parse(order.expiresAt), order.id)
      }
      queue.incr(RedisKeys.payment.orderSummaryVersion)
      queue.del(RedisKeys.payment.orderSummaryCache)
    })
  }
  for (const card of data.quotaCards) {
    if (skippedKeys.has(card.redeemedApiKeyId)) {
      stats.skipped++
      continue
    }
    const key = RedisKeys.quotaCard.byId(card.id)
    const old = await client.hgetall(key)
    await plan(`额度卡 ${card.id}`, Object.keys(old).length > 0, (queue) => {
      if (old.status) {
        queue.srem(RedisKeys.quotaCard.status(old.status), card.id)
      }
      if (old.code) {
        queue.del(RedisKeys.quotaCard.byCode(old.code))
      }
      replaceHash(queue, key, card)
      queue.sadd(RedisKeys.quotaCard.all, card.id)
      if (card.code) {
        queue.set(RedisKeys.quotaCard.byCode(card.code), card.id)
      }
      if (card.status) {
        queue.sadd(RedisKeys.quotaCard.status(card.status), card.id)
      }
    })
  }
  for (const row of data.redemptions) {
    if (skippedKeys.has(row.apiKeyId)) {
      stats.skipped++
      continue
    }
    const key = RedisKeys.redemption.byId(row.id)
    const old = await client.hgetall(key)
    await plan(`兑换记录 ${row.id}`, Object.keys(old).length > 0, (queue) => {
      if (old.apiKeyId) {
        queue.srem(RedisKeys.redemption.byApikey(old.apiKeyId), row.id)
      }
      if (old.userId) {
        queue.srem(RedisKeys.redemption.byUser(old.userId), row.id)
      }
      replaceHash(queue, key, row)
      queue.sadd(RedisKeys.redemption.all, row.id)
      if (row.apiKeyId) {
        queue.sadd(RedisKeys.redemption.byApikey(row.apiKeyId), row.id)
      }
      if (row.userId) {
        queue.sadd(RedisKeys.redemption.byUser(row.userId), row.id)
      }
    })
  }
  const configs = { ...data.systemConfigs }
  configs.paymentConfig = data.paymentConfig
  for (const [name, value] of Object.entries(configs)) {
    const spec =
      name === 'paymentConfig'
        ? { key: RedisKeys.payment.config, type: 'json' }
        : SYSTEM_CONFIG_SPECS.find((item) => item.name === name)
    await plan(`配置 ${name}`, await client.exists(spec.key), (queue) => {
      if (value === null) {
        queue.del(spec.key)
      } else if (spec.type === 'json') {
        replaceString(queue, spec.key, typeof value === 'string' ? value : JSON.stringify(value))
      } else {
        replaceHash(queue, spec.key, value)
      }
    })
  }
  const floor = Date.now() - TTL.apiKeyChangeHistory * 1000
  for (const entry of [...data.changeHistory].sort((a, b) => Date.parse(a.time) - Date.parse(b.time))) {
    if (Date.parse(entry.time) < floor || skippedKeys.has(entry.keyId)) {
      stats.skipped++
      continue
    }
    await plan(
      `额度历史 ${entry.id}`,
      !restoredKeys.has(entry.keyId) && Boolean(await client.hget(RedisKeys.apiKey.changeHistoryItems, entry.id)),
      (queue) => {
        const record = createChangeHistoryRecord(entry.keyId, entry)
        queue.eval(
          RedisLua.apiKey.appendChangeHistory,
          3,
          RedisKeys.apiKey.changeHistory(entry.keyId),
          RedisKeys.apiKey.changeHistoryIndex,
          RedisKeys.apiKey.changeHistoryItems,
          ...changeHistoryWriteArgs(record),
        )
        queue.hdel(RedisKeys.apiKey.changeHistoryRevoked, entry.id)
        queue.del(RedisKeys.apiKey.changeHistoryRevokeResult(entry.id))
        const receipt = data.changeHistoryRevokeResults?.[entry.id]
        if (receipt) {
          queue.set(
            RedisKeys.apiKey.changeHistoryRevokeResult(entry.id),
            typeof receipt === 'string' ? receipt : JSON.stringify(receipt),
            'EX',
            TTL.apiKeyChangeHistory,
          )
        }
        const revokedBy = data.changeHistoryRevoked[entry.id]
        if (revokedBy) {
          queue.hset(RedisKeys.apiKey.changeHistoryRevoked, entry.id, revokedBy)
          queue.expire(RedisKeys.apiKey.changeHistoryRevoked, TTL.apiKeyChangeHistory)
        }
      },
    )
  }
  const expectedTypes = new Map()
  const commandTypes = {
    hset: 'hash',
    hdel: 'hash',
    sadd: 'set',
    srem: 'set',
    zadd: 'zset',
    zrem: 'zset',
    rpush: 'list',
    incr: 'string',
  }
  for (const job of jobs) {
    for (const [method, args] of job.commands) {
      if (method === 'del') {
        args.forEach((key) => expectedTypes.set(key, 'none'))
        continue
      }
      if (method === 'set') {
        expectedTypes.set(args[0], 'string')
        continue
      }
      const checks =
        method === 'eval'
          ? [
              [args[2], 'list'],
              [args[3], 'zset'],
              [args[4], 'hash'],
            ]
          : commandTypes[method]
            ? [[args[0], commandTypes[method]]]
            : []
      for (const [key, expected] of checks) {
        const actual = expectedTypes.has(key) ? expectedTypes.get(key) : await client.type(key)
        if (actual !== 'none' && actual !== expected) {
          throw new Error(`恢复预检失败：${key} 类型为 ${actual}，预期 ${expected}；尚未写入任何对象`)
        }
        expectedTypes.set(key, expected)
      }
    }
  }
  for (const job of jobs) {
    try {
      const multi = client.multi()
      for (const [method, args] of job.commands) {
        multi[method](...args)
      }
      checkedRedisResults(await multi.exec(), `恢复 ${job.name}`)
      stats.imported++
      stats.completed.push(job.name)
    } catch (cause) {
      stats.errors++
      const error = new Error(
        `恢复在“${job.name}”停止；已完成 ${stats.imported} 项，跳过 ${stats.skipped} 项。请修复存储问题并保持服务停机，使用同一备份 --force 重跑。`,
        { cause },
      )
      error.progress = { ...stats, failedEntity: job.name }
      throw error
    }
  }
  return stats
}
