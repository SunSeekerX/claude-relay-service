import { beforeEach, describe, expect, jest, test } from '@jest/globals'
import { getDateInTimezone, getDateStringInTimezone } from '../src/common/timezone.js'
let currentInstant = new Date('2026-10-26T08:00:00+08:00')
let currentDailyCost = 0
const hashes = new Map()
const client = {
  hget: jest.fn(async (key, field) => hashes.get(key)?.[field] ?? null),
  hgetall: jest.fn(async (key) => ({ ...hashes.get(key) })),
  hset: jest.fn(async (key, value) => { if (!Object.keys(value).length) throw new Error('Redis HSET requires fields'); hashes.set(key, { ...hashes.get(key), ...value }); return 1 }),
  hmset: jest.fn(async (key, value) => { hashes.set(key, { ...hashes.get(key), ...value }); return 'OK' }),
  sadd: jest.fn(async () => 1),
  srem: jest.fn(async () => 1),
  hdel: jest.fn(async (key, ...fields) => {
    const entry = { ...hashes.get(key) }
    for (const f of fields) delete entry[f]
    hashes.set(key, entry)
    return fields.length
  }),
}
const redis = {
  getClientSafe: () => client,
  getDateInTimezone: (date = currentInstant) => getDateInTimezone(date, 8),
  getDateStringInTimezone: (date = currentInstant) => getDateStringInTimezone(date, 8),
  getAccountDailyCost: jest.fn(async () => currentDailyCost),
  getAccountUsageStats: jest.fn(async () => ({ daily: { cost: currentDailyCost } })),
  addToIndex: jest.fn(async () => {}),
  getAllIdsByIndex: async (_index, _pattern, expression) => [...hashes.keys()].map((key) => key.match(expression)?.[1]).filter(Boolean),
  batchHgetallChunked: async (keys) => keys.map((key) => ({ ...hashes.get(key) })),
  getConsoleAccountConcurrency: async () => 0,
}
await jest.unstable_mockModule('../src/infra/redis.js', () => ({ redis }))
await jest.unstable_mockModule('../config/config.js', () => ({ config: { security: { encryptionKey: 'isolated-model-range-fixture' }, system: { timezoneOffset: 8 } } }))
await jest.unstable_mockModule('../src/modules/account/account_group_service.js', () => ({accountGroupService: {}}))
await jest.unstable_mockModule('../src/common/logger.js', () => ({ logger: new Proxy({}, { get: () => jest.fn() }) }))
await jest.unstable_mockModule('../src/modules/webhook/webhook_notifier.js', () => ({ webhookNotifier: {} }))
await jest.unstable_mockModule('../src/modules/relay/relay_upstream_error_helper.js', () => ({}))
jest.useFakeTimers()
const { claudeConsoleAccountService } = await import('../src/modules/account/account_claude_console_service.js')
const { ccrAccountService } = await import('../src/modules/account/account_ccr_service.js')
const { openaiResponsesAccountService } = await import('../src/modules/account/account_openai_responses_service.js')
const { geminiApiAccountService } = await import('../src/modules/account/account_gemini_api_service.js')
const azureOpenaiAccountService = await import('../src/modules/account/account_azure_openai_service.js')
jest.clearAllTimers()
jest.useRealTimers()
const { RedisKeys } = await import('../src/infra/redis_key.js')
const { readMappedAccountModelRange } = await import('../src/common/compat_account_models.js')
beforeEach(() => { currentInstant = new Date('2026-10-26T08:00:00+08:00'); currentDailyCost = 0; hashes.clear(); jest.clearAllMocks() })


const services = [
 ['Console', claudeConsoleAccountService, RedisKeys.accounts.claudeConsole],
 ['CCR', ccrAccountService, RedisKeys.accounts.ccr],
 ['OpenAI Responses', openaiResponsesAccountService, RedisKeys.accounts.openaiResponses],
 ['Gemini API', geminiApiAccountService, RedisKeys.accounts.geminiApi],
 ['Azure', azureOpenaiAccountService, RedisKeys.accounts.azureOpenai]
]
describe.each(services)('%s API Key update protection', (_type, service, keyOf) => {
  const create = () => service.createAccount({ name: 'fixture', apiUrl: 'https://example.invalid', baseApi: 'https://example.invalid', azureEndpoint: 'https://example.invalid', deploymentName: 'fixture', apiKey: 'fixture-original-secret' })
  test('ordinary edits and empty credentials preserve the exact encrypted value', async () => {
    const account = await create()
    const original = hashes.get(keyOf(account.id)).apiKey
    for (const updates of [{ description: 'new' }, { apiKey: '' }, { apiKey: '  ' }, { apiKey: null }, { apiKey: undefined }]) {
      await service.updateAccount(account.id, { ...updates })
      expect(hashes.get(keyOf(account.id)).apiKey).toBe(original)
      expect((await service.getAccount(account.id)).apiKey).toBe('fixture-original-secret')
    }
  })
  test.each(['***','abcd***efgh','••••••',42,{}])('rejects placeholder or malformed credential %j before writing', async (apiKey) => {
    const account = await create()
    const before = {...hashes.get(keyOf(account.id))}
    client.hset.mockClear()
    await expect(service.updateAccount(account.id, { apiKey, name: 'must-not-change' })).rejects.toMatchObject({statusCode: 400})
    expect(client.hset).not.toHaveBeenCalled()
    expect(hashes.get(keyOf(account.id))).toEqual(before)
  })
  test('explicit valid replacement retains the existing encryption and API contract', async () => {
    const account = await create()
    const before = hashes.get(keyOf(account.id)).apiKey
    await service.updateAccount(account.id, { apiKey: '  fixture-new-secret  ' })
    expect(hashes.get(keyOf(account.id)).apiKey).not.toBe(before)
    expect(hashes.get(keyOf(account.id)).apiKey).not.toContain('fixture-new-secret')
    expect((await service.getAccount(account.id)).apiKey).toBe('fixture-new-secret')
  })
})

describe('Daily quota auto-stop recovery vs manual disable preservation (Console & CCR)', () => {
  test.each([
    ['Claude Console', claudeConsoleAccountService],
    ['CCR', ccrAccountService]
  ])('%s re-enables only quota-auto-stopped account on next day and preserves manual disable', async (_name, service) => {
    const autoAcc = await service.createAccount({
      name: 'auto-quota',
      apiUrl: 'https://example.invalid',
      apiKey: 'secret-1',
      dailyQuota: 10
    })
    const manualAcc = await service.createAccount({
      name: 'manual-disabled',
      apiUrl: 'https://example.invalid',
      apiKey: 'secret-2',
      dailyQuota: 10
    })

    // 人工禁用第二个账号
    await service.updateAccount(manualAcc.id, { schedulable: false })

    // 当日费用超额触发自动停用
    currentDailyCost = 15
    await service.checkQuotaUsage(autoAcc.id)
    await service.checkQuotaUsage(manualAcc.id)

    const stoppedAuto = await service.getAccount(autoAcc.id)
    const stoppedManual = await service.getAccount(manualAcc.id)
    expect(stoppedAuto.quotaStoppedAt).toBeTruthy()
    expect(stoppedAuto.quotaAutoStopped).toBe('true')
    expect(stoppedAuto.schedulable).toBe(false)
    expect(stoppedManual.quotaAutoStopped).not.toBe('true')
    expect(stoppedManual.schedulable).toBe(false)

    for (const time of ['15:59', '16:00', '23:59']) {
      currentInstant = new Date(`2026-10-26T${time}:00+08:00`)
      expect(await service.isAccountQuotaExceeded(autoAcc.id)).toBe(true)
      expect((await service.getAccount(autoAcc.id)).schedulable).toBe(false)
    }
    currentInstant = new Date('2026-10-27T00:00:00+08:00')
    currentDailyCost = 0
    expect(await service.isAccountQuotaExceeded(autoAcc.id)).toBe(false)
    expect(await service.isAccountQuotaExceeded(manualAcc.id)).toBe(false)

    const recoveredAuto = await service.getAccount(autoAcc.id)
    const stillManual = await service.getAccount(manualAcc.id)
    expect(recoveredAuto.schedulable).toBe(true)
    expect(recoveredAuto.status).toBe('active')
    expect(recoveredAuto.quotaStoppedAt).toBe('')
    expect(recoveredAuto.quotaAutoStopped).toBe('')
    // 人工禁用必须保留
    expect(stillManual.schedulable).toBe(false)
  })

  test.each(services.slice(0, 2))('%s 取消日限额只解除额度自动停用', async (_name, service, keyOf) => {
    currentDailyCost = 10
    for (const mode of ['auto', 'manual', 'limited', 'disabledNow', 'legacy']) {
      const account = await service.createAccount({
        name: mode,
        apiUrl: 'https://example.invalid',
        apiKey: 'fixture',
        dailyQuota: 10,
        schedulable: mode !== 'manual',
      })
      await service.checkQuotaUsage(account.id)
      if (mode === 'limited') {
        await client.hset(keyOf(account.id), { status: 'rate_limited', rateLimitAutoStopped: 'true', errorMessage: '429' })
      }
      if (mode === 'legacy') {
        await client.hset(keyOf(account.id), { dailyQuota: '0' })
        expect(await service.isAccountQuotaExceeded(account.id)).toBe(false)
      } else {
        const disable = mode === 'disabledNow' ? { schedulable: false } : {}
        await service.updateAccount(account.id, { dailyQuota: 0, ...disable })
      }
      const latest = await service.getAccount(account.id)
      expect(latest.schedulable).toBe(mode === 'auto' || mode === 'legacy')
      expect(latest.quotaAutoStopped).toBe('')
      expect(latest.quotaStoppedAt).toBe('')
      expect(latest.status).toBe(mode === 'limited' ? 'rate_limited' : 'active')
      if (mode === 'limited') expect(latest.errorMessage).toBe('429')
    }
  })

  test('CCR getAllAccounts exposes subscriptionExpiresAt and detects expired accounts consistently', async () => {
    const expired = await ccrAccountService.createAccount({
      name: 'expired-ccr',
      apiUrl: 'https://example.invalid',
      apiKey: 'secret-exp',
      subscriptionExpiresAt: '2020-01-01T00:00:00.000Z'
    })
    const active = await ccrAccountService.createAccount({
      name: 'active-ccr',
      apiUrl: 'https://example.invalid',
      apiKey: 'secret-ok',
      subscriptionExpiresAt: '2099-01-01T00:00:00.000Z'
    })

    const list = await ccrAccountService.getAllAccounts()
    const expiredItem = list.find((item) => item.id === expired.id)
    const activeItem = list.find((item) => item.id === active.id)

    expect(expiredItem.subscriptionExpiresAt).toBe('2020-01-01T00:00:00.000Z')
    expect(expiredItem.expiresAt).toBe('2020-01-01T00:00:00.000Z')
    expect(ccrAccountService.isSubscriptionExpired(expiredItem)).toBe(true)
    expect(ccrAccountService.isSubscriptionExpired({ expiresAt: '2020-01-01T00:00:00.000Z' })).toBe(true)
    expect(ccrAccountService.isSubscriptionExpired(activeItem)).toBe(false)
  })
})
