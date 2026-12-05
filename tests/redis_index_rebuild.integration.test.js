import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from '@jest/globals'
import crypto from 'node:crypto'
import Redis from 'ioredis'
import { attach } from '../src/infra/redis_scan_batch_store.js'
import { TTL } from '../src/infra/redis_key.js'

const redisUrl = process.env.CRS_INDEX_TEST_REDIS_URL
const suite = redisUrl ? describe : describe.skip

suite('index rebuild transactions on isolated Redis', () => {
  let client
  const cleanup = new Set()

  beforeAll(async () => {
    if (!['127.0.0.1', 'localhost'].includes(new URL(redisUrl).hostname)) {
      throw new Error('Index rebuild tests require an isolated local Redis')
    }
    client = new Redis(redisUrl, { retryStrategy: null })
    await client.ping()
  })

  afterEach(async () => {
    if (cleanup.size > 0) {
      await client.del([...cleanup])
      cleanup.clear()
    }
  })

  afterAll(async () => {
    await client?.quit()
  })

  const fixture = ({ count = 1001, beforeExec, afterExec, beforePublish, afterPublish, failCleanup = false } = {}) => {
    const prefix = `fixture:index:${crypto.randomUUID()}`
    const indexKey = `${prefix}:index`
    cleanup.add(indexKey)
    cleanup.add(`${indexKey}:empty`)
    const temporaryKeys = new Set()
    let executions = 0
    const adapter = {
      get: (...args) => client.get(...args),
      smembers: (...args) => client.smembers(...args),
      setex: (...args) => client.setex(...args),
      sadd: (...args) => client.sadd(...args),
      multi: () => {
        const transaction = client.multi()
        const sadd = transaction.sadd.bind(transaction)
        transaction.sadd = (key, ...members) => {
          cleanup.add(key)
          if (key !== indexKey) {
            temporaryKeys.add(key)
          }
          return sadd(key, ...members)
        }
        const exec = transaction.exec.bind(transaction)
        transaction.exec = async () => {
          executions += 1
          const state = { executions, temporaryKeys, indexKey }
          await beforeExec?.(state)
          const results = await exec()
          await afterExec?.(state)
          return results
        }
        return transaction
      },
      eval: async (...args) => {
        await beforePublish?.({ temporaryKey: args[3], indexKey })
        const result = await client.eval(...args)
        await afterPublish?.({ indexKey })
        return result
      },
      del: (...args) => {
        if (failCleanup) {
          return Promise.reject(new Error('Redis still disconnected during cleanup'))
        }
        return client.del(...args)
      },
    }
    const store = { getClientSafe: () => adapter }
    attach(store)
    store.scanKeys = jest.fn(async () => Array.from({ length: count }, (_, index) => `${prefix}:${index}`))
    return {
      store,
      indexKey,
      temporaryKeys,
      rebuild: (ttl = null) => store.getAllIdsByIndex(indexKey, `${prefix}:*`, new RegExp(`^${prefix}:(.+)$`), ttl),
    }
  }

  test.each([1, 500, 501, 1001])('publishes all %i members with the requested TTL', async (count) => {
    const state = fixture({ count })
    expect(await state.rebuild(3600)).toHaveLength(count)
    expect(await client.scard(state.indexKey)).toBe(count)
    expect(await client.ttl(state.indexKey)).toBeGreaterThan(0)
    expect(await client.ttl(state.indexKey)).toBeLessThanOrEqual(3600)
    for (const key of state.temporaryKeys) {
      expect(await client.exists(key)).toBe(0)
    }
    await state.rebuild(3600)
    expect(state.store.scanKeys).toHaveBeenCalledTimes(1)
  })

  test('keeps account indexes permanent instead of inheriting the temporary TTL', async () => {
    const state = fixture()
    await state.rebuild()
    expect(await client.ttl(state.indexKey)).toBe(-1)
  })

  test('keeps the first committed batch expiring when the next batch and cleanup cannot reach Redis', async () => {
    let interrupted = true
    const state = fixture({
      failCleanup: true,
      beforeExec: ({ executions }) => {
        if (interrupted && executions === 2) {
          throw new Error('Redis connection lost')
        }
      },
    })
    await expect(state.rebuild()).rejects.toThrow('Redis connection lost')
    const [temporaryKey] = state.temporaryKeys
    expect(await client.exists(state.indexKey)).toBe(0)
    expect(await client.scard(temporaryKey)).toBe(500)
    expect(await client.ttl(temporaryKey)).toBeGreaterThan(0)
    expect(await client.ttl(temporaryKey)).toBeLessThanOrEqual(TTL.indexRebuildTemp)

    interrupted = false
    expect(await state.rebuild()).toHaveLength(1001)
    expect(await client.scard(state.indexKey)).toBe(1001)
    await client.pexpireat(temporaryKey, Date.now() - 1)
    expect(await client.exists(temporaryKey)).toBe(0)
  })

  test.each([100, 1001])('a lost EXEC reply never leaves %i members without their intended TTL', async (count) => {
    const state = fixture({
      count,
      failCleanup: true,
      afterExec: ({ executions }) => {
        if (executions === 1) {
          throw new Error('EXEC reply lost')
        }
      },
    })
    await expect(state.rebuild(3600)).rejects.toThrow('EXEC reply lost')
    const key = count <= 500 ? state.indexKey : [...state.temporaryKeys][0]
    expect(await client.scard(key)).toBe(Math.min(count, 500))
    expect(await client.ttl(key)).toBeGreaterThan(0)
    expect(await client.ttl(key)).toBeLessThanOrEqual(count <= 500 ? 3600 : TTL.indexRebuildTemp)
    expect(await state.rebuild(3600)).toHaveLength(count)
    expect(await client.ttl(state.indexKey)).toBeGreaterThan(0)
  })

  test('refuses to publish a partial set recreated after the temporary key expired between batches', async () => {
    const state = fixture({
      beforeExec: async ({ executions, temporaryKeys }) => {
        if (executions === 2) {
          await client.pexpireat([...temporaryKeys][0], Date.now() - 1)
        }
      },
    })
    await expect(state.rebuild()).rejects.toThrow('Index rebuild expired or incomplete')
    expect(await client.exists(state.indexKey)).toBe(0)
    expect(await state.rebuild()).toHaveLength(1001)
    expect(await client.scard(state.indexKey)).toBe(1001)
  })

  test('refuses to publish a temporary key that expired immediately before publication', async () => {
    const state = fixture({
      beforePublish: async ({ temporaryKey }) => {
        await client.pexpireat(temporaryKey, Date.now() - 1)
      },
    })
    await expect(state.rebuild()).rejects.toThrow('Index rebuild expired or incomplete')
    expect(await client.exists(state.indexKey)).toBe(0)
  })

  test('preserves IDs added to the formal index while reconstruction was running', async () => {
    const state = fixture({
      beforePublish: async ({ indexKey }) => {
        await client.sadd(indexKey, 'concurrently-created')
      },
    })
    await state.rebuild()
    expect(await client.scard(state.indexKey)).toBe(1002)
    expect(await client.sismember(state.indexKey, 'concurrently-created')).toBe(1)
  })

  test('propagates transaction command errors and does not publish failed temporary data', async () => {
    const state = fixture({
      beforeExec: async ({ executions, temporaryKeys }) => {
        if (executions === 1) {
          await client.set([...temporaryKeys][0], 'wrong-type')
        }
      },
    })
    await expect(state.rebuild()).rejects.toThrow('WRONGTYPE')
    expect(await client.exists(state.indexKey)).toBe(0)
    expect(await client.exists(...state.temporaryKeys)).toBe(0)
  })

  test('a lost publish reply leaves a complete expiring index that can be read on retry', async () => {
    const state = fixture({
      afterPublish: () => {
        throw new Error('Publish reply lost')
      },
    })
    await expect(state.rebuild(3600)).rejects.toThrow('Publish reply lost')
    expect(await client.scard(state.indexKey)).toBe(1001)
    expect(await client.ttl(state.indexKey)).toBeGreaterThan(0)
    expect(await state.rebuild(3600)).toHaveLength(1001)
    expect(state.store.scanKeys).toHaveBeenCalledTimes(1)
  })
})
