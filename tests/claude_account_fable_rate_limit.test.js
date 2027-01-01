import { claudeAccountService } from '../src/modules/account/account_claude_service.js'
// Regression test for Fable-5 rate-limit isolation.
//
// Bug: a `claude-fable-5` 429 (a separate, weekly-scale limit) was routed into the
// account-wide rate-limit bucket (markAccountRateLimited → schedulable='false'),
// taking the whole OAuth account offline. Subsequent `claude-opus-4-8` requests then
// failed with "No available Claude accounts support the requested model".
//
// Fix: Fable limits get their own model-scoped bucket (markAccountFableRateLimited),
// mirroring the Opus bucket, that does NOT disable account-wide scheduling and does
// NOT set the general rate-limit state that gates every other model.

const mockStore = new Map()

jest.mock('../src/infra/redis.js', () => ({
  getClaudeAccount: jest.fn(async (id) => mockStore.get(id) || {}),
  setClaudeAccount: jest.fn(async (id, data) => {
    mockStore.set(id, { ...data })
  }),
  client: {
    hdel: jest.fn(async () => 1)
  }
}))

jest.mock('../src/common/logger.js', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  success: jest.fn()
}))

// Side-effectful deps the Fable rate-limit methods never touch.
jest.mock('../src/modules/account/account_token_refresh_service.js', () => ({}))
jest.mock('../src/common/token_refresh_logger.js', () => ({}))
jest.mock('../src/modules/webhook/webhook_notifier.js', () => ({
  sendAccountAnomalyNotification: jest.fn()
}))
jest.mock('../src/modules/relay/relay_upstream_error_helper.js', () => ({
  recordErrorHistory: jest.fn(() => ({ catch: jest.fn() })),
  markTempUnavailable: jest.fn(() => ({ catch: jest.fn() })),
  parseRetryAfter: jest.fn(() => null)
}))
jest.mock('../src/modules/proxy/proxy_helper.js', () => ({}))
jest.mock('axios', () => ({}))

// The service constructor starts a cache-cleanup setInterval at load. Unref it so the
// timer never keeps the Jest process alive (avoids needing --forceExit for this file).
const _realSetInterval = global.setInterval
global.setInterval = (fn, ms, ...args) => {
  const timer = _realSetInterval(fn, ms, ...args)
  if (timer && typeof timer.unref === 'function') {
    timer.unref()
  }
  return timer
}
global.setInterval = _realSetInterval

const ACCOUNT_ID = 'acct-fable-test'
const DAY = 24 * 60 * 60 * 1000

const seedActiveAccount = () => {
  mockStore.clear()
  mockStore.set(ACCOUNT_ID, {
    id: ACCOUNT_ID,
    name: 'test-account',
    isActive: 'true',
    status: 'active',
    schedulable: 'true'
  })
}

describe('Fable rate-limit isolation (claudeAccountService)', () => {
  beforeEach(() => {
    seedActiveAccount()
  })

  it('records the Fable bucket without flipping the account-wide kill switch', async () => {
    // ~3 days out — a weekly-scale limit, exactly the shape that regressed opus.
    const resetTs = Math.floor((Date.now() + 3 * DAY) / 1000)

    await claudeAccountService.markAccountModelRateLimited(ACCOUNT_ID, 'fable', resetTs)

    const stored = mockStore.get(ACCOUNT_ID)
    expect(stored.fableRateLimitedAt).toBeTruthy()
    expect(stored.fableRateLimitEndAt).toBeTruthy()
    // The heart of the bug: a Fable limit must NOT disable scheduling account-wide,
    // and must NOT write the general rate-limit state that blocks every other model.
    expect(stored.schedulable).not.toBe('false')
    expect(stored.rateLimitStatus).toBeUndefined()
    expect(stored.rateLimitAutoStopped).toBeUndefined()
    expect(stored.rateLimitEndAt).toBeUndefined()
  })

  it('is fable-limited but NOT general (account-wide) rate-limited', async () => {
    const resetTs = Math.floor((Date.now() + 3 * DAY) / 1000)
    await claudeAccountService.markAccountModelRateLimited(ACCOUNT_ID, 'fable', resetTs)

    expect(await claudeAccountService.isAccountModelRateLimited(ACCOUNT_ID, 'fable')).toBe(true)
    // Opus (and every non-fable model) is gated by the GENERAL bucket; a fable limit
    // must leave it false so opus-4-8 keeps scheduling on this account.
    expect(await claudeAccountService.isAccountRateLimited(ACCOUNT_ID)).toBe(false)
    // And it must not leak into the Opus bucket either.
    expect(await claudeAccountService.isAccountModelRateLimited(ACCOUNT_ID, 'opus')).toBe(false)
  })

  it('auto-clears an expired Fable limit', async () => {
    const pastTs = Math.floor((Date.now() - 60 * 60 * 1000) / 1000)
    await claudeAccountService.markAccountModelRateLimited(ACCOUNT_ID, 'fable', pastTs)

    expect(await claudeAccountService.isAccountModelRateLimited(ACCOUNT_ID, 'fable')).toBe(false)
    expect(mockStore.get(ACCOUNT_ID).fableRateLimitEndAt).toBeUndefined()
  })

  it('surfaces fable status via getAccountModelRateLimitInfo', async () => {
    const resetTs = Math.floor((Date.now() + 3 * DAY) / 1000)
    await claudeAccountService.markAccountModelRateLimited(ACCOUNT_ID, 'fable', resetTs)

    const info = await claudeAccountService.getAccountModelRateLimitInfo(ACCOUNT_ID, 'fable')
    expect(info.isRateLimited).toBe(true)
    expect(info.minutesRemaining).toBeGreaterThan(0)
  })
})
