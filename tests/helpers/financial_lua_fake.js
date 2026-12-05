import { RedisLua } from '../../src/infra/redis_lua.js'

// Service tests use this serialized adapter; the integration suite executes the actual Lua on isolated Redis.
export const installFinancialLuaFake = (client) => {
  const originalEval = client.eval.bind(client)
  let pending = Promise.resolve()
  const round = (value) => Math.round(value * 1e6) / 1e6
  const append = async (record, keys, args) => {
    const [list, index, items] = keys
    const [now, ttl, perLimit, allLimit, minTime] = args
    if (record.time < minTime) {
      return
    }
    const old = await client.lrange(list, 0, Number(perLimit) - 1)
    const kept = old
      .map((raw) => JSON.parse(raw))
      .filter((entry) => entry.id !== record.id && entry.time >= minTime)
      .slice(0, Number(perLimit) - 1)
    await client.del(list)
    await client.rpush(list, JSON.stringify(record), ...kept.map((entry) => JSON.stringify(entry)))
    await client.zadd(index, record.timeMs ?? now, record.id)
    await client.hset(items, record.id, JSON.stringify(record))
    const expired = await client.zrangebyscore(index, '-inf', `(${Number(now) - Number(ttl) * 1000}`)
    if (expired.length) {
      await client.zrem(index, ...expired)
      await client.hdel(items, ...expired)
    }
    const excess = (await client.zcard(index)) - Number(allLimit)
    if (excess > 0) {
      const ids = await client.zrange(index, 0, excess - 1)
      await client.zrem(index, ...ids)
      await client.hdel(items, ...ids)
    }
    await client.expire(list, Number(ttl))
    await client.expire(index, Number(ttl))
    await client.expire(items, Number(ttl))
  }
  const snapshot = (record, key) =>
    Object.assign(record, {
      keyName: key.name ?? '',
      ownerId: key.userId ?? '',
      ownerName: key.userUsername ?? key.createdBy ?? '',
    })
  const execute = async (script, count, values) => {
    const keys = values.slice(0, count)
    const args = values.slice(count)
    if (script === RedisLua.apiKey.updateWithHistory) {
      for (const [name, keyIndex, ...commandArgs] of JSON.parse(args[0])) {
        if (name === 'hset') {
          const fields = {}
          for (let i = 0; i < commandArgs.length; i += 2) {
            fields[commandArgs[i]] = commandArgs[i + 1]
          }
          await client.hset(keys[keyIndex - 1], fields)
        } else {
          await client[name](keys[keyIndex - 1], ...commandArgs)
        }
      }
      for (const record of JSON.parse(args[1])) {
        await append(record, keys.slice(1, 4), args.slice(2))
      }
      return 1
    }
    if (script === RedisLua.apiKey.appendChangeHistory) {
      await append(JSON.parse(args[0]), keys, args.slice(1))
      return 1
    }
    if (script === RedisLua.apiKey.addTotalCostLimit || script === RedisLua.apiKey.deductTotalCostLimit) {
      const deduct = script === RedisLua.apiKey.deductTotalCostLimit
      const [rawAmount, rejectDeleted, rejectUnlimited, rawRecord, ...historyArgs] = args
      const revokeId = args[9]
      if (revokeId) {
        const saved = await client.get(keys[2])
        if (saved) {
          try {
            return JSON.stringify({ ...JSON.parse(saved), alreadyApplied: true })
          } catch {
            return JSON.stringify({ status: 'LEGACY_REVOKED' })
          }
        }
        if (await client.hget(keys[3], revokeId)) {
          return JSON.stringify({ status: 'LEGACY_REVOKED' })
        }
      }
      const key = await client.hgetall(keys[0])
      if (!Object.keys(key).length) {
        return JSON.stringify({ status: 'NOT_FOUND' })
      }
      if (rejectDeleted === '1' && key.isDeleted === 'true') {
        return JSON.stringify({ status: 'DELETED' })
      }
      if (revokeId && key.billingMode === 'prepaid') {
        return JSON.stringify({ status: 'NOT_POSTPAID' })
      }
      const current = Number(key.totalCostLimit ?? 0)
      const amount = round(Number(rawAmount))
      if (current <= 0 && (deduct || rejectUnlimited === '1')) {
        return JSON.stringify({ status: 'UNLIMITED', previousLimit: current })
      }
      const used = Number((await client.get(keys[1])) ?? 0)
      const actual = deduct ? round(Math.min(amount, Math.max(0, current - used))) : amount
      if (deduct && actual <= 0) {
        return JSON.stringify({ status: 'EXHAUSTED', previousLimit: current })
      }
      const next = round(current + (deduct ? -actual : actual))
      if (deduct && next <= 0) {
        return JSON.stringify({ status: 'WOULD_BECOME_UNLIMITED' })
      }
      const result = {
        status: 'OK',
        previousLimit: current,
        newTotalCostLimit: next,
        actualDeducted: deduct ? actual : 0,
        alreadyApplied: false,
      }
      await client.hset(keys[0], 'totalCostLimit', String(next))
      if (rawRecord) {
        const record = snapshot(JSON.parse(rawRecord), key)
        Object.assign(record, {
          before: { totalCostLimit: current },
          after: { totalCostLimit: next },
          delta: { amount: deduct ? -actual : actual },
        })
        await append(record, keys.slice(4), historyArgs.slice(0, 5))
        if (revokeId) {
          Object.assign(result, {
            revokeEntryId: record.id,
            entryId: revokeId,
            keyId: record.keyId,
            requestedAmount: amount,
          })
          await client.set(keys[2], JSON.stringify(result), 'EX', historyArgs[1])
          await client.hset(keys[3], revokeId, record.id)
        }
      }
      return JSON.stringify(result)
    }
    const [amountRaw, refId, fingerprint, recordRaw, ...historyArgs] = args
    const amount = Number(amountRaw)
    const saved = await client.hget(keys[8], refId)
    if (saved) {
      const receipt = JSON.parse(saved)
      return JSON.stringify(
        receipt.fingerprint === fingerprint ? { ...receipt, alreadyApplied: true } : { status: 'IDEMPOTENCY_CONFLICT' },
      )
    }
    const key = await client.hgetall(keys[7])
    if (!Object.keys(key).length) {
      return JSON.stringify({ status: 'NOT_FOUND' })
    }
    const switchMode = args[10] === '1'
    if (!switchMode && key.isDeleted === 'true') {
      return JSON.stringify({ status: 'DELETED' })
    }
    if (!switchMode && key.billingMode !== 'prepaid') {
      return JSON.stringify({ status: 'NOT_PREPAID' })
    }
    const [credit, refunded, oldBaseline, consumed] = await Promise.all(
      keys.slice(0, 4).map(async (name) => Number((await client.get(name)) ?? 0)),
    )
    const baseline = switchMode && key.billingMode !== 'prepaid' ? consumed : oldBaseline
    const before = round(credit - refunded - Math.max(0, consumed - baseline))
    const actual = amount > 0 ? amount : -round(Math.min(-amount, Math.max(0, before)))
    if (!actual) {
      return JSON.stringify({ status: 'INSUFFICIENT_BALANCE' })
    }
    const after = round(before + actual)
    const record = snapshot(JSON.parse(recordRaw), key)
    Object.assign(record, { before: { balance: before }, after: { balance: after }, delta: { amount: actual } })
    const receipt = {
      status: 'OK',
      fingerprint,
      beforeBalance: before,
      balance: after,
      actualAmount: actual,
      requestedAmount: amount,
      alreadyApplied: false,
      history: record,
    }
    await client.set(
      amount > 0 ? keys[0] : keys[1],
      String(amount > 0 ? round(credit + actual) : round(refunded - actual)),
    )
    if (amount < 0) {
      await client.hset(keys[6], refId, String(-actual))
    }
    await client.sadd(keys[4], refId)
    await client.rpush(
      keys[5],
      JSON.stringify({
        ...JSON.parse(args[11]),
        type: amount > 0 ? 'credit' : 'reverse',
        amount: Math.abs(actual),
        refId,
        at: record.time,
      }),
    )
    if (switchMode && key.billingMode !== 'prepaid') {
      await client.set(keys[2], String(baseline))
      await client.hset(keys[7], 'billingMode', 'prepaid')
    }
    await client.hset(keys[8], refId, JSON.stringify(receipt))
    await append(record, keys.slice(9), historyArgs.slice(0, 5))
    return JSON.stringify(receipt)
  }
  const handled = new Set([
    RedisLua.apiKey.updateWithHistory,
    RedisLua.apiKey.appendChangeHistory,
    RedisLua.apiKey.addTotalCostLimit,
    RedisLua.apiKey.deductTotalCostLimit,
    RedisLua.payment.applyBalanceChange,
  ])
  client.eval = (script, count, ...values) => {
    if (!handled.has(script)) {
      return originalEval(script, count, ...values)
    }
    const operation = pending.then(() => execute(script, count, values))
    pending = operation.catch(() => {})
    return operation
  }
  return client
}
