import test from 'node:test'
import assert from 'node:assert/strict'
import { attach as attachUsageStatsMethods } from '../src/infra/redis_usage_stats_store.js'
import { redis } from '../src/infra/redis.js'
import { balanceLedger } from '../src/modules/payment/payment_balance_ledger.js'

test('getAllUsedModels caches scan results within TTL and deduplicates in-flight scans', async () => {
  let scanCalls = 0
  const fakeClient = {
    async scan(cursor) {
      scanCalls += 1
      await new Promise((resolve) => globalThis.setTimeout(resolve, 15))
      if (cursor === '0') {
        return [
          '0',
          [
            'usage:key-1:model:daily:gpt-5.4:2026-12-05',
            'usage:key-2:model:daily:claude-sonnet-4-6:2026-12-05',
            'usage:key-3:model:daily:gpt-5.4:2026-12-04',
          ],
        ]
      }
      return ['0', []]
    },
  }
  const fakeRedis = {
    getClientSafe: () => fakeClient,
  }
  attachUsageStatsMethods(fakeRedis)

  const [first, second] = await Promise.all([
    fakeRedis.getAllUsedModels(),
    fakeRedis.getAllUsedModels(),
  ])
  assert.deepEqual(first, ['claude-sonnet-4-6', 'gpt-5.4'])
  assert.deepEqual(second, ['claude-sonnet-4-6', 'gpt-5.4'])
  assert.equal(scanCalls, 1)

  const cached = await fakeRedis.getAllUsedModels()
  assert.deepEqual(cached, ['claude-sonnet-4-6', 'gpt-5.4'])
  assert.equal(scanCalls, 1)

  const refreshed = await fakeRedis.getAllUsedModels({ forceRefresh: true })
  assert.deepEqual(refreshed, ['claude-sonnet-4-6', 'gpt-5.4'])
  assert.equal(scanCalls, 2)
})

test('balanceLedger.batchGet reads multiple prepaid balances in a single Redis pipeline', async () => {
  const originalClient = redis.client
  const store = new Map([
    ['payment:balance:credit:k1', '100'],
    ['payment:balance:refunded:k1', '15'],
    ['payment:balance:baseline:k1', '10'],
    ['usage:cost:total:k1', '22.5'],
    ['payment:balance:credit:k2', '50'],
    ['payment:balance:refunded:k2', '0'],
    ['payment:balance:baseline:k2', '5'],
    ['usage:cost:total:k2', '3'],
  ])
  let pipelineExecCount = 0
  redis.client = {
    pipeline() {
      const keys = []
      return {
        get(key) {
          keys.push(key)
          return this
        },
        async exec() {
          pipelineExecCount += 1
          return keys.map((key) => [null, store.get(key) ?? null])
        },
      }
    },
  }

  try {
    const map = await balanceLedger.batchGet(['k1', 'k2', 'k1', ''])
    assert.equal(pipelineExecCount, 1)
    assert.equal(map.size, 2)
    // k1: (100 - 15) - max(0, 22.5 - 10) = 85 - 12.5 = 72.5
    assert.equal(map.get('k1'), 72.5)
    // k2: (50 - 0) - max(0, 3 - 5) = 50 - 0 = 50
    assert.equal(map.get('k2'), 50)
  } finally {
    redis.client = originalClient
  }
})
