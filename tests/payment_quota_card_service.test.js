import { jest } from '@jest/globals'
import { RedisKeys } from '../src/infra/redis_key.js'

const store = {
  strings: new Map(),
  hashes: new Map(),
  sets: new Map(),
}

const createTx = () => {
  const ops = []
  return {
    hset: (key, fieldOrObj, value) => {
      ops.push(() => {
        const hash = store.hashes.get(key) || {}
        if (typeof fieldOrObj === 'object' && fieldOrObj !== null) {
          for (const [k, v] of Object.entries(fieldOrObj)) {
            hash[k] = String(v)
          }
        } else {
          hash[fieldOrObj] = String(value)
        }
        store.hashes.set(key, hash)
      })
    },
    sadd: (key, member) => {
      ops.push(() => {
        const set = store.sets.get(key) || new Set()
        set.add(String(member))
        store.sets.set(key, set)
      })
    },
    srem: (key, member) => {
      ops.push(() => {
        const set = store.sets.get(key)
        if (set) {
          set.delete(String(member))
        }
      })
    },
    _commit: () => {
      for (const op of ops) {
        op()
      }
    },
  }
}

const fakeClient = {
  get: jest.fn(async (key) => store.strings.get(key) ?? null),
  set: jest.fn(async (key, value) => {
    store.strings.set(key, String(value))
    return 'OK'
  }),
  hgetall: jest.fn(async (key) => ({ ...(store.hashes.get(key) || {}) })),
  multi: jest.fn(() => createTx()),
}

jest.unstable_mockModule('../src/infra/redis.js', () => ({
  redis: {
    client: fakeClient,
    getClientSafe: () => fakeClient,
  },
}))

jest.unstable_mockModule('../src/infra/redis_transaction.js', () => ({
  withRedisTransaction: jest.fn(async (_keys, handler) => {
    const res = await handler(fakeClient)
    if (res && res.transaction) {
      res.transaction._commit()
    }
    return res ? res.value : undefined
  }),
}))

const queueEntitlementUpdate = jest.fn((transaction, keyData, updates) => {
  transaction.hset(RedisKeys.apiKey.byId(keyData.id), updates)
})
const appendChangeHistory = jest.fn().mockResolvedValue(undefined)

jest.unstable_mockModule('../src/modules/apikey/apikey_service.js', () => ({
  apiKeyService: {
    queueEntitlementUpdate,
    appendChangeHistory,
  },
}))

jest.unstable_mockModule('../src/common/logger.js', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    success: jest.fn(),
    debug: jest.fn(),
  },
}))

const { quotaCardService } = await import('../src/modules/payment/payment_quota_card_service.js')

const seedKey = (id, fields = {}) => {
  store.hashes.set(RedisKeys.apiKey.byId(id), {
    id,
    name: `key-${id}`,
    isActive: 'true',
    isDeleted: 'false',
    billingMode: 'postpaid',
    totalCostLimit: '1000',
    expiresAt: '',
    ...fields,
  })
}

const seedCard = (id, code, fields = {}) => {
  store.hashes.set(RedisKeys.quotaCard.byId(id), {
    id,
    code,
    type: 'quota',
    quotaAmount: '50',
    timeAmount: '0',
    timeUnit: 'days',
    status: 'unused',
    expiresAt: '',
    ...fields,
  })
  store.strings.set(RedisKeys.quotaCard.byCode(code), id)
  const unused = store.sets.get(RedisKeys.quotaCard.status('unused')) || new Set()
  unused.add(id)
  store.sets.set(RedisKeys.quotaCard.status('unused'), unused)
}

beforeEach(() => {
  store.strings.clear()
  store.hashes.clear()
  store.sets.clear()
  jest.clearAllMocks()
  store.strings.set(
    RedisKeys.system.quotaCardLimits,
    JSON.stringify({ enabled: true, maxExpiryDays: 90, maxTotalCostLimit: 1000 }),
  )
})

describe('quotaCardService.redeemCard - 零到账不消耗兑换卡', () => {
  test('总额度已达上限时兑换纯额度卡失败且卡片保持未使用，换有空间的 Key 可正常兑换一次', async () => {
    seedKey('key-full', { totalCostLimit: '1000' })
    seedKey('key-room', { totalCostLimit: '200' })
    seedCard('card-1', 'CC_FULL_TEST')

    await expect(
      quotaCardService.redeemCard('CC_FULL_TEST', 'key-full', null, 'API Stats'),
    ).rejects.toThrow('额度已达上限，额度卡未使用')

    expect(store.hashes.get(RedisKeys.quotaCard.byId('card-1')).status).toBe('unused')
    expect(store.sets.get(RedisKeys.quotaCard.status('unused')).has('card-1')).toBe(true)
    expect(store.sets.get(RedisKeys.redemption.all)).toBeUndefined()
    expect(appendChangeHistory).not.toHaveBeenCalled()

    const redeemed = await quotaCardService.redeemCard('CC_FULL_TEST', 'key-room', null, 'API Stats')
    expect(redeemed.success).toBe(true)
    expect(redeemed.quotaAdded).toBe(50)
    expect(store.hashes.get(RedisKeys.apiKey.byId('key-room')).totalCostLimit).toBe('250')
    expect(store.hashes.get(RedisKeys.quotaCard.byId('card-1')).status).toBe('redeemed')
    expect(appendChangeHistory).toHaveBeenCalledTimes(1)

    // 已被消耗后换其他 Key 不得再次兑换
    await expect(
      quotaCardService.redeemCard('CC_FULL_TEST', 'key-full', null, 'API Stats'),
    ).rejects.toThrow('卡片已使用、撤销或禁用，无法兑换')
  })

  test('组合卡在额度和有效期均达上限时同样中止兑换并保留原卡', async () => {
    const futureExpiry = new Date(Date.now() + 95 * 24 * 60 * 60 * 1000).toISOString()
    seedKey('key-both-full', {
      totalCostLimit: '1000',
      expirationMode: 'fixed',
      isActivated: 'true',
      expiresAt: futureExpiry,
    })
    seedCard('card-combo', 'CC_COMBO_FULL', {
      type: 'combo',
      quotaAmount: '50',
      timeAmount: '7',
      timeUnit: 'days',
    })

    await expect(
      quotaCardService.redeemCard('CC_COMBO_FULL', 'key-both-full', null, 'API Stats'),
    ).rejects.toThrow('额度和有效期均已达上限，组合卡未使用')

    expect(store.hashes.get(RedisKeys.quotaCard.byId('card-combo')).status).toBe('unused')
    expect(store.sets.get(RedisKeys.redemption.all)).toBeUndefined()
  })
})
