import { EventEmitter } from 'node:events'
import { jest } from '@jest/globals'
import request from 'supertest'
import express from 'express'
import { httpRequestStats } from '../src/common/http_request_stats.js'
import {
  createRequestDetailMeta,
  finalizeRequestDetailMeta
} from '../src/modules/relay/relay_request_detail_helper.js'

jest.unstable_mockModule('../src/modules/relay/relay_anthropic_request_dump.js', () => ({
  dumpAnthropicMessagesRequest: jest.fn(),
}))

it('exposes minimal probes and requires a live administrator session for operational metrics', async () => {
  const { Application } = await import('../src/app.js')
  const { redis } = await import('../src/infra/redis.js')
  const app = new Application()
  app._setupHttpMonitoringRoutes()
  const ping = jest.fn().mockResolvedValue('PONG')
  jest.spyOn(redis, 'getClientSafe').mockReturnValue({ ping })
  const stats = jest.spyOn(redis, 'getSystemStats').mockResolvedValue({ internalCount: 123 })
  const session = jest.spyOn(redis, 'getSession').mockResolvedValueOnce(null).mockResolvedValueOnce({
    username: 'admin',
    loginTime: new Date().toISOString(),
    sessionTimeoutSeconds: 3600,
  })
  jest.spyOn(redis, 'setSession').mockResolvedValue()
  try {
    for (const path of [
      '/health',
      '/api/health',
      '/claude/health',
      '/antigravity/api/health',
      '/gemini-cli/api/health',
    ]) {
      const { body, headers } = await request(app.app).get(path).expect(200)
      expect(body).toEqual({ status: 'healthy', uptime: expect.any(Number), version: expect.any(String) })
      expect(headers['cache-control']).toBe('no-store')
    }
    ping.mockRejectedValueOnce(new Error('private storage error'))
    await request(app.app).get('/health').expect(503, { status: 'unhealthy' })
    await request(app.app).get('/metrics').expect(401)
    await request(app.app).get('/metrics').set('x-admin-token', 'x'.repeat(36)).expect(401)
    expect(stats).not.toHaveBeenCalled()
    const { body, headers } = await request(app.app)
      .get('/metrics')
      .set('Authorization', `Bearer ${'y'.repeat(36)}`)
      .expect(200)
    expect(session).toHaveBeenCalledTimes(2)
    expect(stats).toHaveBeenCalledTimes(1)
    expect(headers['cache-control']).toBe('no-store')
    expect(body).toMatchObject({
      internalCount: 123,
      memory: { rss: expect.any(Number) },
      requestResources: expect.any(Object),
    })
  } finally {
    jest.restoreAllMocks()
  }
})

it('rejects forced Claude 5.6 tools with a local 400 before scheduling or billing', async () => {
  const { handleMessagesRequest } = await import('../src/modules/relay/relay_api_routes.js')
  const { handleChatCompletion } = await import('../src/modules/relay/relay_openai_claude_routes.js')
  const { unifiedClaudeScheduler } = await import('../src/modules/relay/relay_unified_claude_scheduler.js')
  const { apiKeyService } = await import('../src/modules/apikey/apikey_service.js')
  const select = jest
    .spyOn(unifiedClaudeScheduler, 'selectAccountForApiKey')
    .mockRejectedValue(new Error('unexpected scheduling'))
  const charge = jest.spyOn(apiKeyService, 'recordUsageWithDetails').mockResolvedValue()
  const app = express()
  app.use(express.json(), (req, res, next) => {
    req.apiKey = { id: 'key', permissions: ['claude'] }
    next()
  })
  app.post('/messages', handleMessagesRequest)
  app.post('/chat/completions', (req, res) => handleChatCompletion(req, res, req.apiKey))
  try {
    const messages = [{ role: 'user', content: 'hello' }]
    for (const stream of [true, false]) {
      const native = await request(app)
        .post('/messages')
        .send({
          model: 'claude-opus-5-6',
          messages,
          stream,
          tool_choice: { type: 'tool', name: 'read' },
        })
        .expect(400)
      expect(native.body).toMatchObject({
        type: 'error',
        error: { type: 'invalid_request_error', message: expect.stringContaining('tool_choice') },
      })
      const chat = await request(app)
        .post('/chat/completions')
        .send({
          model: 'claude-sonnet-5-6',
          messages,
          stream,
          tool_choice: 'required',
        })
        .expect(400)
      expect(chat.body.error).toMatchObject({ code: 'unsupported_parameter', param: 'tool_choice' })
    }
    expect(select).not.toHaveBeenCalled()
    expect(charge).not.toHaveBeenCalled()
  } finally {
    jest.restoreAllMocks()
  }
})

const observe = (url = '/openai/responses', statusCode = 200) => {
  const req = { originalUrl: url, method: 'POST' }
  const res = new EventEmitter()
  Object.assign(res, { statusCode, headersSent: true })
  httpRequestStats.observe(req, res)
  return { req, res }
}

beforeEach(() => httpRequestStats.reset())

it('counts HTTP statuses and disconnects exactly once, excluding health checks', () => {
  for (const status of [200, 302, 401, 502]) {
    const { res } = observe('/admin/dashboard', status)
    res.emit('finish')
    res.emit('close')
  }
  observe('/openai/responses').res.emit('close')
  observe('/health?probe=docker').res.emit('finish')
  observe('/api/health').res.emit('finish')
  expect(httpRequestStats.getStats()).toMatchObject({
    requests: 5,
    http: { completed: 4, disconnected: 1, status2xx: 2, status3xx: 1, status4xx: 1, status5xx: 1 },
    relay: { total: 0 }
  })
})

it('keeps an HTTP 200 separate from a failed SSE terminal and missing usage', () => {
  const { req, res } = observe()
  req.firstTokenMs = 0
  req.body = { stream: true }
  req._crsRecordRelayResult({
    statusCode: 502,
    errorCode: 'server_error',
    hasUsage: false,
    final: true
  })
  res.emit('finish')
  expect(httpRequestStats.getStats()).toMatchObject({
    http: { completed: 1, status2xx: 1 },
    relay: { total: 1, completed: 0, failed: 1, unmetered: 1, unmeteredFailures: 1 },
  })
})

it('records the later upstream completion after the client disconnects', () => {
  const { req, res } = observe()
  res.emit('close')
  expect(httpRequestStats.getStats().relay.total).toBe(0)
  req._crsRecordRelayResult({ statusCode: 200, hasUsage: true, final: true })
  req._crsRecordRelayResult({ statusCode: 200, hasUsage: true, final: true })
  expect(httpRequestStats.getStats()).toMatchObject({
    requests: 1,
    http: { disconnected: 1 },
    relay: { total: 1, completed: 1, unmetered: 0 }
  })
})

it('retains an explicit final failure after an earlier usage callback and later billing callback', () => {
  const { req } = observe()
  const meta = createRequestDetailMeta(req)
  finalizeRequestDetailMeta(meta)
  req._crsRecordRelayResult({ statusCode: 502, hasUsage: true, final: true })
  finalizeRequestDetailMeta(meta)
  expect(httpRequestStats.getStats().relay).toEqual({
    total: 1,
    completed: 0,
    failed: 1,
    incomplete: 0,
    unmetered: 0,
    unmeteredFailures: 0,
  })
})

it('keeps output-limited incompleteness distinct from failures and normal completion', () => {
  const { req } = observe()
  req._crsRecordRelayResult({ statusCode: 200, errorCode: 'response_incomplete', hasUsage: true })
  expect(httpRequestStats.getStats().relay).toMatchObject({ total: 1, incomplete: 1, failed: 0 })
})

it('counts upstream nonstream rejection but does not treat an auth refusal as forwarding', () => {
  const denied = observe('/api/v1/messages', 401)
  denied.res.emit('finish')
  const upstream = observe('/openai/responses', 503)
  upstream.req._crsUpstreamHeaders = {}
  upstream.res.emit('finish')
  expect(httpRequestStats.getStats()).toMatchObject({
    requests: 2,
    relay: { total: 1, failed: 1 }
  })
})

it('returns independent snapshots and resets the counters', () => {
  observe().res.emit('finish')
  const snapshot = httpRequestStats.getStats()
  snapshot.http.completed = 99
  expect(httpRequestStats.getStats().http.completed).toBe(1)
  httpRequestStats.reset()
  expect(httpRequestStats.getStats().requests).toBe(0)
})
