import crypto from 'node:crypto'
import { RedisKeys, TTL } from './redis_key.js'
import { RedisLua } from './redis_lua.js'

export const attach = (redis) => {
  redis.scanLegacyGeminiInteractions = async (cursor = '0') => {
    const client = redis.getClientSafe()
    const [nextCursor, keys] = await client.scan(
      cursor,
      'MATCH',
      RedisKeys.geminiInteraction.recordPattern,
      'COUNT',
      100
    )
    const records = []
    const recordKeys = keys.filter((key) => !key.endsWith(':billing_lock'))
    const values = recordKeys.length ? await client.mget(...recordKeys) : []
    for (const [index, value] of values.entries()) {
      if (!value) {
        continue
      }
      const record = JSON.parse(value)
      if (
        typeof record.ownerId === 'string' &&
        typeof record.id === 'string' &&
        recordKeys[index] === RedisKeys.geminiInteraction.record(record.ownerId, record.id) &&
        record.billed === false &&
        record.usageFinal === undefined &&
        record.usage &&
        typeof record.usage === 'object' &&
        !Array.isArray(record.usage) &&
        !record.settlementReviewRequired
      ) {
        records.push({ key: recordKeys[index], ownerId: record.ownerId, id: record.id })
      }
    }
    return { cursor: nextCursor, records }
  }

  redis.requeueLegacyGeminiInteraction = async (key) =>
    redis
      .getClientSafe()
      .eval(RedisLua.geminiInteraction.recoverLegacy, 2, key, RedisKeys.geminiInteraction.pending, Date.now())

  redis.getGeminiInteraction = async (ownerId, id) => {
    const raw = await redis.getClientSafe().get(RedisKeys.geminiInteraction.record(ownerId, id))
    return raw ? JSON.parse(raw) : null
  }

  redis.createGeminiInteraction = async (record) => {
    const key = RedisKeys.geminiInteraction.record(record.ownerId, record.id)
    await redis.getClientSafe().set(key, JSON.stringify(record), 'EX', TTL.geminiInteraction, 'NX')
    return key
  }

  redis.saveGeminiInteraction = async (key, record) => {
    await redis.getClientSafe().set(key, JSON.stringify(record), 'KEEPTTL', 'XX')
  }

  redis.scheduleGeminiInteraction = async (key, pending) => {
    const client = redis.getClientSafe()
    if (pending) {
      await client.zadd(RedisKeys.geminiInteraction.pending, Date.now() + TTL.geminiInteractionPoll * 1000, key)
    } else {
      await client.zrem(RedisKeys.geminiInteraction.pending, key)
    }
  }

  redis.getPendingGeminiInteractions = async () =>
    redis.getClientSafe().zrangebyscore(RedisKeys.geminiInteraction.pending, '-inf', Date.now(), 'LIMIT', 0, 50)

  redis.recordGeminiInteractionRateLimit = async (key, ownerId, totalTokens, ratedCost) =>
    redis
      .getClientSafe()
      .eval(
        RedisLua.geminiInteraction.recordRateLimit,
        4,
        key,
        RedisKeys.rateLimit.windowStart(ownerId),
        RedisKeys.rateLimit.tokens(ownerId),
        RedisKeys.rateLimit.cost(ownerId),
        totalTokens,
        ratedCost
      )

  redis.lockGeminiInteraction = async (key) => {
    const owner = crypto.randomUUID()
    const acquired = await redis
      .getClientSafe()
      .set(RedisKeys.geminiInteraction.lock(key), owner, 'EX', TTL.geminiInteractionLease, 'NX')
    return acquired ? owner : null
  }

  redis.unlockGeminiInteraction = async (key, owner) =>
    redis.getClientSafe().eval(RedisLua.geminiInteraction.unlock, 1, RedisKeys.geminiInteraction.lock(key), owner)

  redis.getGeminiCodeAssistOperationAccount = async (ownerId, operationId) =>
    redis.getClientSafe().get(RedisKeys.geminiCodeAssist.operation(ownerId, operationId))

  redis.saveGeminiCodeAssistOperationAccount = async (ownerId, operationId, accountId) => {
    const client = redis.getClientSafe()
    const key = RedisKeys.geminiCodeAssist.operation(ownerId, operationId)
    const saved = await client.set(key, accountId, 'EX', TTL.geminiCodeAssistOperation, 'NX')
    if (saved !== 'OK' && (await client.get(key)) !== accountId) {
      throw Object.assign(new Error('Code Assist operation has conflicting account ownership'), {
        statusCode: 503,
        code: 'operation_account_conflict',
      })
    }
  }
}
