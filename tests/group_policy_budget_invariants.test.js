import { beforeEach, describe, expect, jest, test } from '@jest/globals'

// 内存 Redis 仿真器：精确实现新 groupPolicy Lua（Hash 并发预占 + 惰性过期 + 零预扣实付计数器 + Owner-CAS）
const createFakeGroupPolicyRedis = () => {
  const strings = new Map()
  const hashes = new Map()
  const types = new Map()
  let virtualNowMs = Date.UTC(2027, 0, 1, 4, 0, 0)

  const getStr = (k) => (types.get(k) === 'string' ? (strings.get(k) ?? null) : null)
  const incrFloat = (k, delta) => {
    const cur = Number(getStr(k) || '0')
    const next = cur + Number(delta)
    types.set(k, 'string')
    strings.set(k, String(next))
    return next
  }

  const client = {
    get: jest.fn(async (k) => getStr(k)),
    mget: jest.fn(async (...keys) => keys.map(getStr)),
    hgetall: jest.fn(async (k) => {
      if (types.get(k) !== 'hash') return {}
      return Object.fromEntries(hashes.get(k)?.entries() || [])
    }),
    incr: jest.fn(async (k) => {
      const next = Number(getStr(k) || '0') + 1
      types.set(k, 'string')
      strings.set(k, String(next))
      return next
    }),
    expire: jest.fn(async () => 1),
    eval: jest.fn(async (script, numKeys, ...rest) => {
      const keys = rest.slice(0, numKeys)
      const argv = rest.slice(numKeys)

      if (script.includes('estHoldUsd')) {
        // acquire
        const [holdKey, mCost, ...dayKeys] = keys
        const weekStart = argv[14]
        const dLimit = Number(argv[0]) || 0
        const wLimit = Number(argv[1]) || 0
        const mLimit = Number(argv[2]) || 0
        const epsilon = Number(argv[3]) || 0
        const holdTtl = Number(argv[4]) || 600
        const day = argv[5]
        const week = argv[6]
        const month = argv[7]
        const holdId = argv[11] || ''
        const nowMs = virtualNowMs || Number(argv[12]) || 0
        let estHoldUsd = Number(argv[13]) || 0.05
        if (estHoldUsd <= epsilon) estHoldUsd = 0.05

        if (dLimit <= 0 && wLimit <= 0 && mLimit <= 0) return [1, '']
        if (types.has(holdKey) && types.get(holdKey) !== 'hash') {
          strings.delete(holdKey)
          hashes.delete(holdKey)
          types.delete(holdKey)
        }
        let h = hashes.get(holdKey)
        if (!h) {
          h = new Map()
          hashes.set(holdKey, h)
          types.set(holdKey, 'hash')
        }
        let activeDaily = 0
        let activeWeekly = 0
        let activeMonthly = 0
        for (const [fid, raw] of [...h.entries()]) {
          const parts = raw.split('|')
          const amt = Number(parts[0]) || 0
          const expMs = Number(parts[1]) || 0
          if (expMs <= nowMs || amt <= epsilon) {
            h.delete(fid)
          } else {
            if (parts[2] === day) activeDaily += amt
            if (parts[2] >= weekStart && parts[2] <= day) activeWeekly += amt
            if (parts[4] === month) activeMonthly += amt
          }
        }
        const checkAxis = (spent, limit, activeHold) => {
          if (limit <= 0) return 0
          const used = spent + activeHold
          if (used + epsilon >= limit) return -1
          const rem = limit - used
          if (rem <= epsilon || estHoldUsd > rem + epsilon) return -1
          return rem
        }
        const days = dayKeys.map((key) => Number(getStr(key)))
        if (checkAxis(days[0], dLimit, activeDaily) < 0) return [0, 'daily']
        if (checkAxis(days.reduce((sum, n) => sum + n, 0), wLimit, activeWeekly) < 0) return [0, 'weekly']
        if (checkAxis(Number(getStr(mCost)), mLimit, activeMonthly) < 0) return [0, 'monthly']

        const reserved = estHoldUsd
        const expiresAtMs = nowMs + holdTtl * 1000
        const payload = `${reserved.toFixed(8)}|${expiresAtMs}|${day}|${week}|${month}|${holdId}`
        h.set(holdId, payload)
        return [1, payload]
      }

      if (script.includes('apply_axis')) {
        // settle
        const [holdKey] = keys
        const groupId = argv[0]
        const actual = Number(argv[1]) || 0
        const epsilon = Number(argv[2]) || 0
        let day = argv[6]
        let week = argv[7]
        let month = argv[8]
        const costPrefix = argv[9]
        const expectedHoldId = argv[10] || ''

        if (expectedHoldId && types.get(holdKey) === 'hash') {
          const h = hashes.get(holdKey)
          const payload = h?.get(expectedHoldId)
          if (payload) {
            h.delete(expectedHoldId)
            const parts = payload.split('|')
            if (parts[2]) day = parts[2]
            if (parts[3]) week = parts[3]
            if (parts[4]) month = parts[4]
          }
        }
        if (actual > epsilon) {
          incrFloat(`${costPrefix}daily:${groupId}:${day}`, actual)
          incrFloat(`${costPrefix}weekly:${groupId}:${week}`, actual)
          incrFloat(`${costPrefix}monthly:${groupId}:${month}`, actual)
        }
        return 1
      }

      // release
      const [holdKey] = keys
      const expectedHoldId = argv[6] || ''
      if (!expectedHoldId || types.get(holdKey) !== 'hash') return 0
      const h = hashes.get(holdKey)
      return h?.delete(expectedHoldId) ? 1 : 0
    }),
  }

  return {
    client,
    strings,
    hashes,
    types,
    setNowMs: (ms) => {
      virtualNowMs = ms
    },
    advanceMs: (ms) => {
      virtualNowMs += ms
    },
    getNowMs: () => virtualNowMs,
    setLegacyStringHold: (holdKey, value) => {
      types.set(holdKey, 'string')
      strings.set(holdKey, value)
    },
    reset: () => {
      strings.clear()
      hashes.clear()
      types.clear()
      virtualNowMs = Date.UTC(2027, 0, 1, 4, 0, 0)
      jest.clearAllMocks()
    },
  }
}

const fakeStore = createFakeGroupPolicyRedis()

await jest.unstable_mockModule('../src/infra/redis.js', () => ({
  redis: { getClientSafe: () => fakeStore.client },
}))
await jest.unstable_mockModule('../src/common/logger.js', () => ({
  logger: Object.fromEntries(['debug', 'info', 'warn', 'error', 'success'].map((m) => [m, jest.fn()])),
}))

const {
  groupCostInput,
  assertGroupRequestAllowed,
  recordGroupUsageCost,
  releaseGroupCostHolds,
  getGroupSchedulingSnapshot,
} = await import('../src/modules/account/account_group_policy.js')
const { RedisKeys } = await import('../src/infra/redis_key.js')
const { pricingService } = await import('../src/modules/pricing/pricing_service.js')
const { serviceRatesService } = await import('../src/modules/payment/payment_service_rates_service.js')

const mulberry32 = (seed) => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

beforeEach(() => {
  fakeStore.reset()
})

describe('Group USD policy concurrent reservations & crash safety invariants', () => {
  test.each(['daily', 'weekly', 'monthly'])('requires the full estimate on the %s axis', async (axis) => {
    const group = { id: 'rated', name: 'Rated', platform: 'openai', [`${axis}LimitUsd`]: 1.1, rateMultiplier: 2 }
    const pricing = jest.spyOn(pricingService, 'getModelPricing').mockReturnValue({
      input_cost_per_token: 0.0001, output_cost_per_token: 0.0004,
    })
    const rate = jest.spyOn(serviceRatesService, 'getServiceRate').mockResolvedValue(2)
    try {
      const targets = Array.from({ length: 20 }, () => ({
        groupCostInput: groupCostInput({ max_output_tokens: 1000 }, 3000, 'gpt-test', { codex: 0.25 }),
      }))
      const results = await Promise.allSettled(targets.map(holdTarget =>
        assertGroupRequestAllowed(group, { requestedModel: 'gpt-test', holdTarget })))
      const admitted = targets.filter(t => t.groupCostHoldMeta)
      expect(admitted.map(t => t.groupCostHoldMeta.reservedUsd)).toEqual([0.5, 0.5])
      expect(results.filter(r => r.status === 'rejected' && r.reason.statusCode === 402)).toHaveLength(18)
      const reused = await assertGroupRequestAllowed(group, { holdTarget: admitted[0] })
      expect(reused.reused).toBe(true)
      await recordGroupUsageCost(group.id, 0.6, admitted[0].groupCostHoldMeta.holdId)
      await expect(assertGroupRequestAllowed(group, { estimatedCostUsd: 0.01 })).rejects.toMatchObject({ statusCode: 402 })
    } finally {
      pricing.mockRestore()
      rate.mockRestore()
    }
  })

  test('normalizes output limits on all token request formats', () => {
    for (const body of [{ max_tokens: 100 }, { max_completion_tokens: 100 }, { max_output_tokens: 100 },
      { generationConfig: { maxOutputTokens: 100 } }, { request: { generation_config: { max_output_tokens: 100 } } }]) {
      expect(groupCostInput(body, 60).output).toBe(100)
    }
  })

  test('a low-cost request reserves its estimate instead of the fallback, down to the last unit', async () => {
    const group = { id: 'small', name: 'Small', dailyLimitUsd: 0.000001 }
    for (let i = 0; i < 2; i++) {
      const holdTarget = {}
      await assertGroupRequestAllowed(group, { holdTarget, estimatedCostUsd: 0.0000005 })
      expect(holdTarget.groupCostHoldMeta.reservedUsd).toBe(0.0000005)
    }
    await expect(assertGroupRequestAllowed(group, { estimatedCostUsd: 0.00000001 })).rejects.toMatchObject({ statusCode: 402 })
  })

  test('eliminates 1-concurrency deadlock: 50 concurrent in-flight requests all succeed when budget allows', async () => {
    const group = {
      id: 'g_conc',
      name: 'High Concurrency Group',
      platform: 'claude',
      dailyLimitUsd: 100,
      weeklyLimitUsd: 500,
      monthlyLimitUsd: 1000,
    }

    const targets = Array.from({ length: 50 }, () => ({}))
    const results = await Promise.all(
      targets.map((holdTarget) => assertGroupRequestAllowed(group, { holdTarget, estimatedCostUsd: 0.05 })),
    )

    expect(results.every((r) => r.acquired === true && Boolean(r.holdId))).toBe(true)
    const holdHash = fakeStore.hashes.get(RedisKeys.accountGroup.costHold('g_conc'))
    expect(holdHash.size).toBe(50)

    // Scheduling snapshot remains unblocked while budget remains
    const snapshot = await getGroupSchedulingSnapshot(group)
    expect(snapshot).toBeNull()

    // No actual spend counter was pre-incremented before settlement!
    for (const [k, v] of fakeStore.strings.entries()) {
      if (k.startsWith(RedisKeys.accountGroup.costPrefix)) {
        expect(Number(v)).toBe(0)
      }
    }
  })

  test('crash burn counterexample fixed: worker SIGKILL mid-flight burns $0 of daily/weekly/monthly budget and auto-recovers on TTL expiry', async () => {
    const group = {
      id: 'g_crash',
      name: 'Crash Recovery Group',
      platform: 'claude',
      dailyLimitUsd: 1.0,
      weeklyLimitUsd: 5.0,
      monthlyLimitUsd: 10.0,
    }

    // 20 concurrent requests reserve the entire $1.00 daily budget ($0.05 each), then process crashes (no settle/release!)
    for (let i = 0; i < 20; i++) {
      await assertGroupRequestAllowed(group, { holdTarget: {}, estimatedCostUsd: 0.05 })
    }

    // 21st concurrent request is bounded and rejected with 402 daily USD limit exceeded (not 1-slot busy!)
    await expect(
      assertGroupRequestAllowed(group, { holdTarget: {}, estimatedCostUsd: 0.05 }),
    ).rejects.toMatchObject({ statusCode: 402 })

    // Actual daily/weekly/monthly spend counters are still strictly $0!
    const spendKeys = [...fakeStore.strings.entries()].filter(([k]) => k.startsWith(RedisKeys.accountGroup.costPrefix))
    expect(spendKeys).toHaveLength(0)

    // Advance virtual clock past hold TTL (600s + 1s): expired holds lazily prune and 100% of budget recovers!
    fakeStore.advanceMs(601 * 1000)
    const recovered = await assertGroupRequestAllowed(group, { holdTarget: {}, estimatedCostUsd: 0.05 })
    expect(recovered.acquired).toBe(true)
    expect(fakeStore.hashes.get(RedisKeys.accountGroup.costHold('g_crash')).size).toBe(1)
  })

  test('property: 200 randomized acquire/settle/release/crash/wrong-owner ops conserve exact actual spend and Owner-CAS', async () => {
    const rand = mulberry32(424242)
    const group = {
      id: 'g_prop',
      name: 'Property Group',
      platform: 'claude',
      dailyLimitUsd: 50,
      weeklyLimitUsd: 200,
      monthlyLimitUsd: 500,
    }

    const active = []
    let expectedTotalActual = 0

    for (let step = 0; step < 200; step++) {
      const roll = rand()
      if (roll < 0.45) {
        // Acquire
        const est = Number((0.02 + rand() * 0.25).toFixed(4))
        try {
          const res = await assertGroupRequestAllowed(group, { holdTarget: {}, estimatedCostUsd: est })
          if (res.acquired) active.push(res.holdId)
        } catch (err) {
          expect(err.statusCode).toBe(402)
        }
      } else if (roll < 0.72 && active.length > 0) {
        // Settle an active hold with random actual cost
        const idx = Math.floor(rand() * active.length)
        const [holdId] = active.splice(idx, 1)
        const actual = Number((rand() * 0.2).toFixed(5))
        await recordGroupUsageCost(group.id, actual, holdId)
        expectedTotalActual += actual
      } else if (roll < 0.85 && active.length > 0) {
        // Clean release
        const idx = Math.floor(rand() * active.length)
        const [holdId] = active.splice(idx, 1)
        await releaseGroupCostHolds(group.id, holdId)
      } else if (roll < 0.93 && active.length > 0) {
        // Adversarial wrong/empty holdId release must NOT delete any active hold
        const holdHash = fakeStore.hashes.get(RedisKeys.accountGroup.costHold(group.id))
        const sizeBefore = holdHash ? holdHash.size : 0
        await releaseGroupCostHolds(group.id, '')
        await releaseGroupCostHolds(group.id, 'forged-hold-id')
        expect(holdHash ? holdHash.size : 0).toBe(sizeBefore)
      } else {
        // Simulate crash + time advance past TTL (drop local active list without releasing)
        active.length = 0
        fakeStore.advanceMs(605 * 1000)
      }
    }

    // Verify exact conservation on daily/weekly/monthly actual cost counters
    const dailyEntry = [...fakeStore.strings.entries()].find(([k]) => k.startsWith(`${RedisKeys.accountGroup.costPrefix}daily:g_prop:`))
    const weeklyEntry = [...fakeStore.strings.entries()].find(([k]) => k.startsWith(`${RedisKeys.accountGroup.costPrefix}weekly:g_prop:`))
    const monthlyEntry = [...fakeStore.strings.entries()].find(([k]) => k.startsWith(`${RedisKeys.accountGroup.costPrefix}monthly:g_prop:`))

    const recordedDaily = dailyEntry ? Number(dailyEntry[1]) : 0
    const recordedWeekly = weeklyEntry ? Number(weeklyEntry[1]) : 0
    const recordedMonthly = monthlyEntry ? Number(monthlyEntry[1]) : 0

    expect(Math.abs(recordedDaily - expectedTotalActual)).toBeLessThan(1e-4)
    expect(Math.abs(recordedWeekly - expectedTotalActual)).toBeLessThan(1e-4)
    expect(Math.abs(recordedMonthly - expectedTotalActual)).toBeLessThan(1e-4)
  })

  test('counts settled days and legacy holds across New Year, then resets only on Monday', async () => {
    const group = { id: 'winter', name: 'Winter', platform: 'claude', weeklyLimitUsd: 100 }
    const now = fakeStore.getNowMs()
    jest.useFakeTimers().setSystemTime(now)
    try {
      const keys = RedisKeys.accountGroup
      fakeStore.setLegacyStringHold(keys.costDaily(group.id, '2026-12-28'), '60')
      fakeStore.setLegacyStringHold(keys.costDaily(group.id, '2027-01-01'), '39')
      const hold = keys.costHold(group.id)
      fakeStore.types.set(hold, 'hash')
      fakeStore.hashes.set(hold, new Map([['old', `1|${now + 60000}|2027-01-01|2027-W53|2027-01|old`]]))
      expect(await getGroupSchedulingSnapshot(group)).toMatchObject({ state: 'blocked' })
      await expect(assertGroupRequestAllowed(group)).rejects.toMatchObject({ statusCode: 402 })
      await recordGroupUsageCost(group.id, 1, 'old')
      await expect(assertGroupRequestAllowed(group)).rejects.toMatchObject({ statusCode: 402 })

      jest.setSystemTime(new Date('2027-01-11T01:00:00+08:00'))
      fakeStore.setLegacyStringHold(keys.costWeekly(group.id, '2027-W02'), '100')
      fakeStore.setLegacyStringHold(keys.costDaily(group.id, '2027-01-10'), '100')
      expect(await getGroupSchedulingSnapshot(group)).toBeNull()
      await expect(assertGroupRequestAllowed(group)).resolves.toMatchObject({ acquired: true })
    } finally {
      jest.useRealTimers()
    }
  })

  test('rolling upgrade safety: legacy string costHold key is cleanly replaced without WRONGTYPE', async () => {
    const group = { id: 'g_legacy', name: 'Legacy', platform: 'claude', dailyLimitUsd: 10 }
    fakeStore.setLegacyStringHold(RedisKeys.accountGroup.costHold('g_legacy'), '9.5|0|0|2027-01-01|2027-W01|2027-01|old')

    const res = await assertGroupRequestAllowed(group, { holdTarget: {}, estimatedCostUsd: 0.05 })
    expect(res.acquired).toBe(true)
    expect(fakeStore.types.get(RedisKeys.accountGroup.costHold('g_legacy'))).toBe('hash')
  })
})
