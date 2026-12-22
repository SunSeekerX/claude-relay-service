import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import { opsBuffer } from '../src/modules/relay/relay_ops_metrics.js'
import { parseSSEEvent, writeParsedSSEFrame } from '../src/modules/relay/relay_sse_parser.js'
import { httpRequestStats } from '../src/common/http_request_stats.js'
import { createRequestResourceBudget } from '../src/infra/middleware_request_resources.js'
import { createRequestDetailMeta, recordRequestUsageSummary } from '../src/modules/relay/relay_request_detail_helper.js'

const logger = Object.fromEntries(['info', 'warn', 'error', 'debug', 'security'].map((name) => [name, jest.fn()]))
const modules = {
  '../config/config.js': { config: { security: {} } },
  '../config/env.js': { env: {} },
  '../src/common/logger.js': { logger },
  '../src/infra/redis.js': { redis: {} },
  '../src/modules/apikey/apikey_service.js': { apiKeyService: {} },
  '../src/modules/user/user_service.js': { userService: {} },
  '../src/modules/relay/relay_claude_relay_config_service.js': { claudeRelayConfigService: {} },
  '../src/modules/payment/payment_balance_ledger.js': { balanceLedger: {} },
  '../src/modules/account/account_group_policy.js': {},
  '../src/modules/relay/relay_routing_service.js': {
    resolveRequestRoute: jest.fn(),
    applyRouteBinding: jest.fn(),
    resolveDefaultModelRoutes: jest.fn(),
    getRouteModels: jest.fn(),
    getLegacyProviderModels: jest.fn(),
  },
}
for (const [name, exports] of Object.entries(modules)) {
  jest.unstable_mockModule(name, () => exports)
}
const { requestLogger } = await import('../src/infra/middleware_auth.js')
const fixture = (path, stream = false) => {
  const req = {
    originalUrl: path,
    method: stream ? 'POST' : 'GET',
    body: { stream },
    get: () => undefined,
    ip: '127.0.0.1',
  }
  const res = new EventEmitter()
  Object.assign(res, {
    statusCode: 200,
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    setHeader: jest.fn(),
    get: () => (stream ? 'text/event-stream' : 'application/json'),
    write: jest.fn(() => {
      res.headersSent = true
      return true
    }),
    json: jest.fn(),
  })
  requestLogger(req, res, jest.fn())
  return { req, res }
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.useFakeTimers().setSystemTime(Date.parse('2026-10-13T12:00:00.000Z'))
  httpRequestStats.reset()
})
afterEach(() => jest.useRealTimers())

it('logs one successful access summary with persisted model, account, terminal and accumulated usage', () => {
  const { req, res } = fixture('/openai/responses', true)
  const meta = createRequestDetailMeta(req)
  for (let part = 0; part < 2; part++) {
    recordRequestUsageSummary(meta, {
      model: 'actual-model', accountId: 'account-1', accountType: 'openai-responses',
      inputTokens: 2, outputTokens: 3, totalTokens: 5, cost: 0.01, realCost: 0.01,
      billingAudit: { protocolTerminal: 'response.completed' },
    })
  }
  res.emit('finish')
  res.emit('close')
  req._crsFinalizeRequestLog()
  expect(logger.info).toHaveBeenCalledTimes(1)
  expect(logger.info.mock.calls[0][1]._file).toMatchObject({
    model: 'actual-model', accountId: 'account-1', protocolTerminal: 'response.completed',
    usage: { inputTokens: 4, outputTokens: 6, totalTokens: 10, recordCount: 2, cost: 0.02 },
  })
})

it('logs only safe trace identifiers and terminal status for relay traffic', () => {
  const { req, res } = fixture('/openai/v1/responses', true)
  req._relayOpsKey = 'key-fixture'
  req.body.input = 'private input'
  req.body.model = 'sol'
  req._crsUpstreamHeaders = { 'x-request-id': 'http-a' }
  req._crsUpstreamResponseId = 'resp_a'
  req._crsProtocolTerminal = 'response.failed'
  res.write('data: {"type":"response.created","response":{"error":null,"instructions":"private input"}}\n\n')
  res.write('data: {"type":"response.output_text.delta","delta":"private output"}\n\n')
  res.write('data: {"type":"response.failed","response":{"error":{"code":"stream_timeout"}}}\n\n')
  req._crsRecordRelayResult({ statusCode: 502, errorCode: 'stream_timeout', hasUsage: false, final: true })
  res.emit('finish')
  const file = logger.warn.mock.calls[0][1]._file
  expect(file).toMatchObject({
    upstreamRequestId: 'http-a',
    upstreamResponseId: 'resp_a',
    statusCode: 200,
    relayStatusCode: 502,
    errorCode: 'stream_timeout',
    hasUsage: false,
  })
  expect(file).not.toHaveProperty('req')
  expect(file).not.toHaveProperty('res')
  expect(JSON.stringify(file)).not.toContain('private')
  const event = opsBuffer.drain().feeds.samples.at(-1)
  expect(event).toMatchObject({ broken: true, unmeteredFailure: true, upstreamResponseId: 'resp_a' })
})

it('logs a disconnect after end was called when the response never finished flushing', () => {
  const { res } = fixture('/openai/responses', true)
  res.headersSent = true
  res.writableEnded = true
  res.writableFinished = false
  res.emit('close')
  expect(logger.info).not.toHaveBeenCalled()
  expect(logger.warn).toHaveBeenCalledTimes(1)
  expect(logger.warn.mock.calls[0][1]._file).toMatchObject({ statusCode: 200, clientDisconnected: true })
})

it('waits for usage draining after disconnect and emits one warning summary', () => {
  const { req, res } = fixture('/openai/responses', true)
  req.headers = { 'content-length': '20' }
  const budget = createRequestResourceBudget({ maxRequests: 0, maxBodyBytes: 1000, maxInflightBodyBytes: 0 })
  budget.middleware(req, res, () => {})
  req._crsReleaseRequestBodyProcessing()
  const release = req._crsRetainRequestResources()
  res.write('data:{"type":"response.output_text.delta","delta":"hi"}\n\n')
  jest.advanceTimersByTime(100)
  res.emit('close')
  expect(logger.info).not.toHaveBeenCalled()
  expect(logger.warn).not.toHaveBeenCalled()
  jest.advanceTimersByTime(200)
  recordRequestUsageSummary(createRequestDetailMeta(req), {
    model: 'actual-model', totalTokens: 9, cost: 0.1, billingAudit: { protocolTerminal: 'response.completed' },
  })
  release()
  expect(logger.warn).toHaveBeenCalledTimes(1)
  expect(logger.warn.mock.calls[0][1]._file).toMatchObject({
    durationMs: 100, drainDurationMs: 200, clientDisconnected: true,
    protocolTerminal: 'response.completed', usage: { totalTokens: 9 },
  })
})

it('does not hide a failed SSE terminal behind its HTTP 200 status', () => {
  const { req, res } = fixture('/openai/responses', true)
  req._crsRecordRelayResult({ statusCode: 502, errorCode: 'upstream_stream_incomplete', hasUsage: false, final: true })
  res.emit('finish')
  expect(logger.warn).toHaveBeenCalledTimes(1)
  expect(logger.warn.mock.calls[0][1]._file).toMatchObject({ statusCode: 200, relayStatusCode: 502, errorCode: 'upstream_stream_incomplete' })
})

it('keeps a long successful generation in access logs without a slow-first-token warning', () => {
  const { res } = fixture('/openai/responses', true)
  jest.advanceTimersByTime(100)
  res.write('data: {"type":"response.output_text.delta","delta":"hi"}\n\n')
  jest.advanceTimersByTime(60000)
  res.emit('finish')
  res.emit('close')
  expect(logger.warn).not.toHaveBeenCalled()
  expect(logger.info.mock.calls[0][1]._file.durationMs).toBe(60100)
  expect(httpRequestStats.getStats().requests).toBe(1)
})

it('warns about a slow content start and includes the request identity', () => {
  const { req, res } = fixture('/openai/responses', true)
  jest.advanceTimersByTime(6000)
  res.write('data: {"type":"response.output_text.delta","delta":"hi"}\n\n')
  res.emit('finish')
  expect(logger.warn).toHaveBeenCalledWith('Slow first token: 6000ms POST /openai/responses', {
    requestId: req.requestId,
    durationMs: 6000,
  })
})

it('times a custom tool input delta after control frames and keeps the first content time', () => {
  const { req, res } = fixture('/openai/responses', true)
  jest.advanceTimersByTime(100)
  res.write('event: response.created\ndata: {"type":"response.created","response":{}}\n\n')
  res.write('data: {"type":"response.output_item.added","item":{"type":"custom_tool_call"}}\n\n')
  expect(req.firstTokenMs).toBeNull()
  jest.advanceTimersByTime(500)
  res.write(Buffer.from('data: {"type":"response.custom_tool_call_input.delta","delta":"*** Begin Patch"}\n\n'))
  expect(req.firstTokenMs).toBe(600)
  jest.advanceTimersByTime(6000)
  res.write('data: {"type":"response.output_text.delta","delta":"done"}\n\n')
  res.emit('finish')
  expect(req.firstTokenMs).toBe(600)
  expect(logger.warn).not.toHaveBeenCalled()
})

it('warns when a custom tool input is the first content after a slow start', () => {
  const { req, res } = fixture('/openai/responses', true)
  jest.advanceTimersByTime(6000)
  res.write('data: {"type":"response.custom_tool_call_input.delta","delta":"patch"}\n\n')
  res.emit('finish')
  expect(logger.warn).toHaveBeenCalledWith('Slow first token: 6000ms POST /openai/responses', {
    requestId: req.requestId,
    durationMs: 6000,
  })
})

it('waits across heartbeat, empty content and split UTF-8 frames without changing the output', () => {
  const { req, res } = fixture('/openai/responses', true)
  res.write(': keepalive\r\n\r\n')
  expect(parseSSEEvent('data: \n\n')).toMatchObject({ type: 'event' })
  res.write('data: [DONE]\n\ndata: {"type":"response.output_text.delta","delta":""}\n\n')
  const first = Buffer.from('data: {"type":"response.output_text.delta","delta":"你"}\n\n')
  const offset = first.indexOf('你') + 1
  res.write(first.subarray(0, offset))
  expect(req.firstTokenMs).toBeNull()
  jest.advanceTimersByTime(670)
  res.write(first.subarray(offset))
  expect(req.firstTokenMs).toBe(670)
})

it('observes only meaningful deltas from parsed frames and keeps timing empty on failures', () => {
  const { req, res } = fixture('/openai/responses', true)
  for (const frame of [
    ': ping\n\n',
    'data: {"type":"response.created","response":{"error":null}}\n\n',
    'data: {"type":"response.reasoning_text.delta","delta":""}\n\n',
    'data: {"type":"response.failed","response":{"error":{"message":"no output"}}}\n\n',
  ]) {
    writeParsedSSEFrame(req, res, frame, parseSSEEvent(frame))
    expect(req._crsParsedFrame).toBeNull()
  }
  expect(req.firstTokenMs).toBeNull()
})

it.each([
  [{ choices: [{ delta: { role: 'assistant', content: '' } }] }, { choices: [{ delta: { content: 'text' } }] }],
  [{ type: 'ping' }, { type: 'content_block_delta', delta: { type: 'text_delta', text: 'text' } }],
  [{ candidates: [{ content: { parts: [] } }] }, { candidates: [{ content: { parts: [{ text: 'text' }] } }] }],
])('skips protocol control frames before a real output', (control, delta) => {
  const { req, res } = fixture('/openai/responses', true)
  res.write(`data: ${JSON.stringify(control)}\n\n`)
  expect(req.firstTokenMs).toBeNull()
  jest.advanceTimersByTime(23)
  res.write(`data: ${JSON.stringify(delta)}\n\n`)
  expect(req.firstTokenMs).toBe(23)
})

it('reports a safe admission error without copying the client response or adding to upstream failures', () => {
  opsBuffer.drain()
  const { req, res } = fixture('/openai/responses', true)
  req.body.model = 'test'
  req._relayOpsKey = 'fixture'
  res.statusCode = 402
  res.json({ error: { code: 'total_cost_limit_exceeded', message: 'not for monitoring' } })
  res.emit('finish')
  const sample = opsBuffer.drain().feeds.samples[0]
  expect(sample).toMatchObject({ code: 'total_cost_limit_exceeded', forwarded: false, eligible: false })
  expect(JSON.stringify(sample)).not.toContain('not for monitoring')
})

it('keeps requested, reported and billed service tiers distinct even after the outbound body is changed', () => {
  opsBuffer.drain()
  const { req, res } = fixture('/openai/responses', true)
  req._relayOpsKey = 'fixture'
  req._relayOpsRequestedTier = 'priority'
  req._serviceTier = 'priority'
  req.body.model = 'gpt-6.2-sol'
  const meta = createRequestDetailMeta(req, { upstreamServiceTier: 'auto' })
  recordRequestUsageSummary(meta, {
    model: req.body.model,
    cost: 0.003,
    billingAudit: { serviceTier: 'auto', protocolTerminal: 'response.completed' },
  })
  res.emit('finish')
  expect(opsBuffer.drain().feeds.samples[0]).toMatchObject({
    requestedServiceTier: 'priority',
    upstreamServiceTier: 'auto',
    serviceTier: 'auto',
    cost: 0.003,
  })
})

it('keeps the upstream tier without inventing a billed tier on unmetered requests', () => {
  opsBuffer.drain()
  const { req, res } = fixture('/openai/responses', true)
  req._relayOpsKey = 'fixture'
  req._relayOpsRequestedTier = 'priority'
  req.body.model = 'gpt-6.2-sol'
  req._crsUpstreamServiceTier = 'auto'
  req._crsProtocolTerminal = 'response.completed'
  res.emit('finish')
  expect(opsBuffer.drain().feeds.samples[0]).toMatchObject({
    requestedServiceTier: 'priority',
    upstreamServiceTier: 'auto',
    serviceTier: null,
    hasUsage: false,
  })
})

it('retains slow nonstream request warnings and excludes query-string health requests', () => {
  const { res } = fixture('/admin/dashboard')
  jest.advanceTimersByTime(6000)
  res.emit('finish')
  expect(logger.warn.mock.calls[0][0]).toBe('Slow request: 6000ms GET /admin/dashboard')
  const health = fixture('/health?probe=local')
  health.res.emit('finish')
  expect(httpRequestStats.getStats().requests).toBe(1)
})
