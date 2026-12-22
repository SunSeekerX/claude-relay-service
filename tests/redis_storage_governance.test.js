import { jest } from '@jest/globals'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import path from 'node:path'

const xadd = jest.fn().mockResolvedValue('1-0')
const evalFn = jest.fn().mockResolvedValue(1)
const lindex = jest.fn().mockResolvedValue(null)
const llen = jest.fn().mockResolvedValue(0)
const lrange = jest.fn().mockResolvedValue([])
const zrevrangebyscore = jest.fn().mockResolvedValue([])
const zrangebyscore = jest.fn().mockResolvedValue([])
const hmget = jest.fn().mockResolvedValue([])
const getFn = jest.fn().mockResolvedValue('1')

const fakeClient = {
  xadd,
  eval: evalFn,
  lindex,
  llen,
  lrange,
  zrevrangebyscore,
  zrangebyscore,
  hmget,
  get: getFn,
}

jest.unstable_mockModule('../config/env.js', () => ({ env: {} }))
jest.unstable_mockModule('../src/common/logger.js', () => ({
  logger: new Proxy({}, { get: () => jest.fn() }),
}))

const { config } = await import('../config/config.js')
const { redis } = await import('../src/infra/redis.js')
const { RedisLua } = await import('../src/infra/redis_lua.js')
const { claudeRelayConfigService } = await import('../src/modules/relay/relay_claude_relay_config_service.js')
const { billingEventPublisher } = await import('../src/modules/payment/payment_billing_event_publisher.js')
const {
  buildErrorContext,
  recordErrorHistory,
  getErrorHistory,
  queryGlobalErrorHistory,
  resetGlobalErrorHistoryBackfillState,
} = await import('../src/modules/relay/relay_upstream_error_helper.js')

const savedUpstreamError = { ...config.upstreamError }

beforeEach(() => {
  jest.clearAllMocks()
  Object.assign(config.upstreamError, savedUpstreamError)
  resetGlobalErrorHistoryBackfillState()
  jest.spyOn(redis, 'getClientSafe').mockReturnValue(fakeClient)
  jest.spyOn(claudeRelayConfigService, 'isErrorHistoryCollectionEnabled').mockResolvedValue(true)
})

afterEach(() => {
  Object.assign(config.upstreamError, savedUpstreamError)
  jest.restoreAllMocks()
})

describe('Redis storage governance defaults & contracts', () => {
  test('docker-compose.yml explicitly passes through billing and error history env vars', () => {
    const composeText = fs.readFileSync(path.resolve('docker-compose.yml'), 'utf8')
    for (const key of [
      'BILLING_EVENTS_ENABLED',
      'ERROR_HISTORY_MAX_ENTRIES',
      'ERROR_HISTORY_TTL_DAYS',
      'ERROR_HISTORY_REQUEST_BODY_MAX',
      'ERROR_HISTORY_RESPONSE_BODY_MAX',
      'ERROR_HISTORY_HEADERS_MAX',
    ]) {
      expect(composeText).toContain(`${key}=\${${key}:-}`)
    }
  })

  test('billingEventPublisher is disabled by default when BILLING_EVENTS_ENABLED is unset', async () => {
    expect(billingEventPublisher.enabled).toBe(false)
    expect(billingEventPublisher.maxLength).toBe(10000)

    const id = await billingEventPublisher.publishBillingEvent({ keyId: 'k1', model: 'm1', cost: 1 })
    expect(id).toBeNull()
    expect(xadd).not.toHaveBeenCalled()
  })

  test('errorHistory truncates ASCII, Chinese UTF-8, and 4-byte emoji strictly by UTF-8 byte budget', () => {
    const context = buildErrorContext({
      requestBody: '汉'.repeat(4096),
      responseBody: 'a'.repeat(10000),
      requestHeaders: { 'x-large': '🚀'.repeat(1000) },
    })

    expect(Buffer.byteLength(context.requestBody, 'utf8')).toBeLessThanOrEqual(4096)
    expect(context.requestBody).toContain('... [truncated ')
    expect(context.requestBody).not.toContain('\uFFFD')

    expect(Buffer.byteLength(context.errorBody, 'utf8')).toBeLessThanOrEqual(4096)
    expect(context.errorBody).toContain('... [truncated ')

    expect(Buffer.byteLength(context.requestHeaders, 'utf8')).toBeLessThanOrEqual(2048)
    expect(context.requestHeaders).toContain('... [truncated ')
    expect(context.requestHeaders).not.toContain('\uFFFD')
  })

  test('custom config.upstreamError overrides take effect instead of falling back to defaults', async () => {
    config.upstreamError.errorHistoryMaxEntries = 123
    config.upstreamError.errorHistoryRequestBodyMaxBytes = 256
    config.upstreamError.errorHistoryResponseBodyMaxBytes = 128
    config.upstreamError.errorHistoryHeadersMaxBytes = 96

    const context = buildErrorContext({
      requestBody: '汉'.repeat(200),
      responseBody: '汉'.repeat(200),
      requestHeaders: { 'x-h': '汉'.repeat(100) },
    })

    expect(Buffer.byteLength(context.requestBody, 'utf8')).toBeLessThanOrEqual(256)
    expect(Buffer.byteLength(context.errorBody, 'utf8')).toBeLessThanOrEqual(128)
    expect(Buffer.byteLength(context.requestHeaders, 'utf8')).toBeLessThanOrEqual(96)

    await recordErrorHistory('acc-1', 'openai-responses', 529, 'overload', {
      errorBody: '汉'.repeat(200),
    })

    expect(evalFn).toHaveBeenNthCalledWith(
      1,
      RedisLua.upstream.appendErrorHistoryAccount,
      1,
      'error_history:openai-responses:acc-1',
      expect.any(String),
      '123',
      String(3 * 24 * 60 * 60),
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    )
    const savedEntry = JSON.parse(evalFn.mock.calls[0][3])
    expect(Buffer.byteLength(savedEntry.context.errorBody, 'utf8')).toBeLessThanOrEqual(128)
  })

  test('recordErrorHistory enforces 500 per-account, 1000 global, and 3-day cutoff on write', async () => {
    await recordErrorHistory('acc-1', 'openai-responses', 529, 'overload', { message: 'busy' })

    expect(evalFn).toHaveBeenNthCalledWith(
      1,
      RedisLua.upstream.appendErrorHistoryAccount,
      1,
      'error_history:openai-responses:acc-1',
      expect.any(String),
      '500',
      String(3 * 24 * 60 * 60),
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    )
    expect(evalFn).toHaveBeenNthCalledWith(
      2,
      RedisLua.upstream.appendErrorHistoryGlobal,
      2,
      'error_history_all:index',
      'error_history_all:items',
      expect.any(String),
      expect.any(String),
      expect.any(String),
      '1000',
      String(3 * 24 * 60 * 60),
      '0',
      expect.stringMatching(/^\d+$/),
    )
  })

  test('getErrorHistory and queryGlobalErrorHistory filter records older than retention window', async () => {
    const now = Date.now()
    const freshIso = new Date(now - 60 * 1000).toISOString()
    const staleIso = new Date(now - 5 * 24 * 60 * 60 * 1000).toISOString()
    const freshItem = JSON.stringify({ id: 'fresh', time: freshIso, status: 503 })
    const staleItem = JSON.stringify({ id: 'stale', time: staleIso, status: 503 })

    lindex.mockResolvedValueOnce(staleItem)
    lrange.mockResolvedValueOnce([freshItem, staleItem])

    const accountRes = await getErrorHistory('openai-responses', 'acc-1', 0, 20)
    expect(accountRes.total).toBe(1)
    expect(accountRes.items).toHaveLength(1)
    expect(accountRes.items[0].id).toBe('fresh')

    await queryGlobalErrorHistory({ page: 1, pageSize: 20 })
    const [, maxScore, minScore] = zrevrangebyscore.mock.calls[0]
    expect(maxScore).toBe('+inf')
    expect(typeof minScore).toBe('number')
    expect(now - minScore).toBeGreaterThanOrEqual(3 * 24 * 60 * 60 * 1000 - 2000)
    expect(now - minScore).toBeLessThanOrEqual(3 * 24 * 60 * 60 * 1000 + 2000)
  })

  test('account and global panels receive effective retention even on empty pages', async () => {
    config.upstreamError.errorHistoryTtlDays = 7
    config.upstreamError.errorHistoryMaxEntries = 90
    const page = await getErrorHistory('openai-responses', 'acc-1')
    const filtered = await getErrorHistory('openai-responses', 'acc-1', { startTime: new Date().toISOString() })
    const global = await queryGlobalErrorHistory({})
    expect(page.retention).toEqual({ days: 7, maxEntries: 90 })
    expect(filtered.retention).toEqual(page.retention)
    expect(global.retention).toEqual({ days: 7, maxEntries: 1000 })
  })
})
