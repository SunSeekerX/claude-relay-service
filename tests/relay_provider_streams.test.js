import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import { IncrementalSSEParser } from '../src/modules/relay/relay_sse_parser.js'
import { adaptResponsesTools } from '../src/modules/relay/relay_responses_tools.js'
import { createRequestResourceBudget } from '../src/infra/middleware_request_resources.js'

const axios = jest.fn()
const videoDb = {
  eval: jest.fn().mockResolvedValue(1),
  hgetall: jest.fn(),
  expire: jest.fn(),
  zadd: jest.fn(),
  hset: jest.fn(),
  hdel: jest.fn(),
}
const reserveCost = jest.fn().mockResolvedValue()
const releaseCostReservation = jest.fn().mockResolvedValue()
const logger = Object.fromEntries(['debug', 'info', 'warn', 'error', 'api', 'success'].map((name) => [name, jest.fn()]))
const apiKeyService = {
  recordUsage: jest.fn().mockResolvedValue({ realCost: 1, ratedCost: 1 }),
  hasPermission: jest.fn().mockReturnValue(true),
  calculateRatedCost: jest.fn(async (_key, _service, base) => base * 2),
}
const requestDetailService = {
  captureUnmeteredRequest: jest.fn().mockResolvedValue({ captured: true }),
  captureRequestDetail: jest.fn().mockResolvedValue({ captured: true }),
}
const openaiResponsesAccountService = {
  getAccount: jest.fn(),
  recordUsage: jest.fn().mockResolvedValue(undefined),
  updateAccountUsage: jest.fn().mockResolvedValue(undefined),
  updateUsageQuota: jest.fn().mockResolvedValue(undefined),
}
const unifiedOpenAIScheduler = {
  markAccountRateLimited: jest.fn().mockResolvedValue(undefined),
  _deleteSessionMapping: jest.fn().mockResolvedValue(),
}
const grokAccountService = {
  recordQuotaObservation: jest.fn().mockResolvedValue(undefined),
  markAccountRateLimited: jest.fn().mockResolvedValue(undefined),
  markAccountUnauthorized: jest.fn().mockResolvedValue(undefined),
  getAccount: jest.fn(),
  ensureMediaEligible: jest.fn().mockResolvedValue({ eligible: true }),
  ensureFreshToken: jest.fn(async (id) => ({
    id,
    authType: 'apikey',
    apiKey: 'fixture-token',
    disableAutoProtection: true,
  })),
  getUpstreamBaseUrl: () => 'https://api.x.ai/v1',
  updateAccountUsage: jest.fn().mockResolvedValue(undefined),
}
const grokScheduler = { selectAccount: jest.fn() }
const markTempUnavailable = jest.fn().mockResolvedValue(undefined)
const geminiAccount = {
  id: 'gemini-account',
  name: 'fixture',
  baseUrl: 'https://example.invalid',
  apiKey: 'fixture-key',
}

const countVisibleContent = jest.fn(async ({ texts, outputText }) => ({
  contentTokens: texts.join('').length,
  outputTokens: outputText?.length,
  source: 'node-vocabulary',
  selection: { tokenizer: 'fixture-vocabulary' },
}))
const azureAccountService = {
  selectAvailableAccount: jest.fn().mockResolvedValue({
    id: 'account',
    apiMode: 'v1',
    azureEndpoint: 'https://fixture.invalid',
    deploymentName: 'azure-model',
  }),
  updateAccountUsage: jest.fn(),
}
const modules = {
  '../src/modules/account/account_azure_openai_service.js': azureAccountService,
  '../src/modules/tokenizer/tokenizer_service.js': { countVisibleContent },
  '../src/modules/relay/relay_routing_service.js': { getLegacyProviderModels: async () => [] },
  '../src/modules/relay/relay_test_prompt_config_service.js': { testPromptConfigService: {} },
  axios: { default: axios },
  '../config/config.js': { config: { requestTimeout: 1000, proxy: { timeout: 1000 } } },
  '../src/common/logger.js': { logger },
  '../src/infra/redis.js': {
    redis: {
      getClientSafe: () => videoDb,
      reserveCost,
      releaseCostReservation,
      incrOpenaiResponsesAccountConcurrency: jest.fn().mockResolvedValue(2),
      decrOpenaiResponsesAccountConcurrency: jest.fn().mockResolvedValue(1),
    },
  },
  '../src/infra/redis_key.js': {
    RedisKeys: { session: { grokVideoTask: (_key, id) => `fixture-video:${id}` } },
    TTL: { grokVideoTask: 172800, grokVideoSettlementLease: 60 },
    LIMITS: { responsesContextBytes: 16 * 1024 * 1024 },
  },
  '../src/modules/apikey/apikey_service.js': { apiKeyService },
  '../src/modules/account/account_grok_service.js': { grokAccountService },
  '../src/modules/account/account_openai_responses_service.js': { openaiResponsesAccountService },
  '../src/modules/account/account_gemini_service.js': {
    getAccount: jest.fn().mockResolvedValue({ ...geminiAccount, oauthProvider: 'gemini-cli' }),
    markAccountUsed: jest.fn().mockResolvedValue(),
  },
  '../src/modules/account/account_gemini_api_service.js': {
    geminiApiAccountService: {
      getAccount: jest.fn().mockResolvedValue(geminiAccount),
      markAccountUsed: jest.fn().mockResolvedValue(undefined),
    },
  },
  '../src/modules/relay/relay_grok_scheduler.js': { grokScheduler },
  '../src/modules/relay/relay_unified_openai_scheduler.js': { unifiedOpenAIScheduler },
  '../src/modules/relay/relay_unified_gemini_scheduler.js': {
    unifiedGeminiScheduler: {
      selectAccountForApiKey: jest.fn().mockResolvedValue({
        accountId: geminiAccount.id,
        accountType: 'gemini-api',
      }),
    },
  },
  '../src/modules/relay/relay_request_detail_service.js': { requestDetailService },
  '../src/modules/relay/relay_upstream_error_helper.js': {
    buildErrorContext: (value) => value,
    markTempUnavailable,
    parseRetryAfter: () => 60,
  },
  '../src/modules/proxy/proxy_resolver.js': {
    proxyResolver: {
      resolveProxyConfigForAccount: jest.fn().mockReturnValue(undefined),
      resolveAgent: jest.fn().mockReturnValue({}),
      report: jest.fn(),
    },
  },
  '../src/modules/proxy/proxy_helper.js': { ProxyHelper: {} },
  '../src/common/xai_helper.js': {
    normalizeChatCompletionsBody: (body) => ({
      ...body,
      ...(body.stream ? { stream_options: { ...body.stream_options, include_usage: true } } : {}),
    }),
    isOfficialBaseUrl: () => true,
    mapModel: (model) => model,
    buildResponsesUrl: (base) => `${base}/responses`,
    buildResponsesCompactUrl: (base) => `${base}/responses/compact`,
    buildChatCompletionsUrl: (base) => `${base}/chat/completions`,
    buildVideoStatusUrl: (base, id) => `${base}/videos/${id}`,
    buildImagesGenerationsUrl: (base) => `${base}/images/generations`,
    buildCliIdentityHeaders: () => ({ 'x-grok-version': 'fixture-oauth' }),
  },
  '../src/common/common_helper.js': { getMappedModelName: jest.fn() },
  '../src/modules/pricing/pricing_cost_calculator.js': {
    CostCalculator: { hasBillablePrice: (name) => Boolean(name) },
  },
  '../src/modules/pricing/pricing_service.js': {
    pricingService: { calculateCost: () => ({ totalCost: 3.25 }) },
  },
  '../src/modules/payment/payment_service_rates_service.js': {
    serviceRatesService: { getService: () => 'grok' },
  },
  '../src/modules/account/account_claude_console_service.js': {
    claudeConsoleAccountService: {
      isAccountRateLimited: jest.fn().mockResolvedValue(false),
      removeAccountRateLimit: jest.fn(),
      isAccountOverloaded: jest.fn().mockResolvedValue(false),
      removeAccountOverload: jest.fn(),
    },
  },
  '../src/modules/user/user_message_queue_service.js': { userMessageQueueService: {} },
  '../src/modules/relay/relay_rate_limit_helper.js': {
    updateRateLimitCounters: jest.fn(),
    applyRateLimitTracking: jest.fn(),
  },
  '../src/modules/relay/relay_upstream_protocol_guard.js': {
    isNonProtocolUpstreamBody: jest.fn(),
    handleNonProtocolUpstream: jest.fn(),
  },
  '../src/modules/relay/relay_openai_compact_v2.js': { applyOpenAIServiceTierAlias: jest.fn() },
  '../src/modules/relay/relay_codex_bootstrap_normalize.js': {
    normalizeCodexBootstrapBody: jest.fn((body) => ({ body, changed: false })),
  },
  '../src/modules/relay/relay_gemini_relay_service.js': {
    relayGeminiChatResponse: jest.fn(),
    getAvailableModels: jest.fn(),
  },
  '../src/modules/relay/relay_session_helper.js': {
    sessionHelper: { generateSessionHash: () => 'fixture-session' },
    generateRequestSessionHash: () => 'fixture-session',
  },
  '../src/modules/relay/translator/relay_translator_interactions.js': {},
}
for (const [name, exports] of Object.entries(modules)) {
  jest.unstable_mockModule(name, () => exports)
}

const { claudeConsoleRelayService } = await import('../src/modules/relay/relay_claude_console_relay_service.js')
const { grokRelayService } = await import('../src/modules/relay/relay_grok_relay_service.js')
const { modelPromoService, PROMO_SNAPSHOT } = await import('../src/modules/pricing/pricing_model_promo_service.js')
const { CodexToOpenAIConverter } = await import('../src/modules/relay/relay_codex_to_openai.js')
const { attachResponsesToChatBridge } = await import('../src/modules/relay/relay_openai_chat_bridge.js')
const { openaiResponsesRelayService } = await import('../src/modules/relay/relay_openai_responses_relay_service.js')
const { handleMessages, handleStandardGenerateContent, handleStandardStreamGenerateContent } =
  await import('../src/modules/relay/relay_gemini_handlers_routes.js')
const { relayResponsesViaProvider } = await import('../src/modules/relay/relay_responses_gateway.js')

const makeResponse = () => {
  const res = new EventEmitter()
  res.statusCode = 200
  res.headersSent = false
  res.destroyed = false
  res.writableEnded = false
  res.chunks = []
  res.completion = new Promise((resolve) => {
    res.finishResponse = resolve
  })
  res.setHeader = jest.fn()
  res.status = jest.fn((status) => {
    res.statusCode = status
    return res
  })
  res.write = jest.fn((chunk) => {
    res.headersSent = true
    res.chunks.push(String(chunk))
    return true
  })
  res.end = jest.fn((chunk) => {
    if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') {
      res.chunks.push(String(chunk))
    }
    res.writableEnded = true
    res.emit('finish')
    res.finishResponse()
    return res
  })
  res.json = jest.fn((body) => {
    res.body = body
    res.end()
    return res
  })
  return res
}

const makeRequest = (res, body = { model: 'gpt-test', stream: true }) => ({
  body,
  res,
  headers: {},
  apiKey: { id: 'fixture-key-id', permissions: ['openai', 'gemini'] },
  requestId: 'fixture-request',
  requestStartedAt: Date.now(),
  method: 'POST',
  path: '/openai/responses',
  originalUrl: '/openai/responses',
  params: {},
})
const upstream = (events) => ({
  status: 200,
  headers: {},
  data: Readable.from(events.map((event) => Buffer.from(`data: ${JSON.stringify(event)}\n\n`))),
})
const account = { id: 'fixture-account', dailyQuota: '0', disableAutoProtection: true }
const usage = { input_tokens: 1000, output_tokens: 40, input_tokens_details: { cached_tokens: 900 } }
const nextTick = () => new Promise((resolve) => setImmediate(resolve))

beforeEach(() => {
  jest.clearAllMocks()
  axios.mockReset()
  grokScheduler.selectAccount.mockReset()
  grokAccountService.getAccount.mockReset()
  apiKeyService.recordUsage.mockReset().mockResolvedValue({ realCost: 1, ratedCost: 1 })
  videoDb.eval.mockReset().mockResolvedValue(1)
})

describe('OpenAI Responses account-bound history recovery', () => {
  it.each([true, false])('only retries while connected, disconnected=%s', async (disconnected) => {
    const res = makeResponse()
    const req = makeRequest(res, {
      model: 'gpt-test',
      stream: true,
      input: [{ type: 'reasoning', encrypted_content: 'opaque' }, { role: 'user', content: 'hi' }],
    })
    openaiResponsesAccountService.getAccount.mockResolvedValue({
      ...account,
      baseApi: 'https://example.invalid/v1',
      apiKey: 'fixture',
    })
    axios.mockImplementationOnce(async () => {
      if (disconnected) {
        res.destroyed = true
        res.emit('close')
      }
      return { status: 400, headers: {}, data: { error: { code: 'invalid_encrypted_content' } } }
    })
    axios.mockResolvedValueOnce({ status: 429, headers: {}, data: { error: { message: 'rate limited' } } })
    const result = await openaiResponsesRelayService.handleRequest(req, res, account, req.apiKey, { allowFailover: true })
    expect(axios).toHaveBeenCalledTimes(disconnected ? 1 : 2)
    if (!disconnected) {
      expect(result).toMatchObject({ _crsFailover: true, statusCode: 429 })
      expect(unifiedOpenAIScheduler.markAccountRateLimited).toHaveBeenCalled()
    }
  })
})

describe('native Chat usage and provider-specific settlement', () => {
  const chat = (stream = true) => {
    const res = makeResponse()
    const req = makeRequest(res, {
      model: 'gpt-test',
      stream,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'abc' },
            { type: 'image_url', image_url: { url: 'private' } },
          ],
        },
      ],
    })
    req.path = '/v1/chat/completions'
    return { req, res }
  }
  const first = { id: 'chatcmpl-a', choices: [{ delta: { content: 'he' }, finish_reason: null }] }
  const last = { id: 'chatcmpl-a', choices: [{ delta: { content: 'llo' }, finish_reason: 'stop' }] }
  const run = (req, res, events) =>
    openaiResponsesRelayService._handleStreamResponse(
      upstream(events),
      res,
      account,
      req.apiKey,
      'gpt-test',
      jest.fn(),
      req,
    )

  it.each([true, false])(
    'settles visible input and output only on success without usage, stream=%s',
    async (stream) => {
      const { req, res } = chat(stream)
      if (stream) {
        await run(req, res, [first, last])
      } else {
        const data = {
          id: first.id,
          choices: [{ message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
        }
        await openaiResponsesRelayService._handleNormalResponse(
          { status: 200, data },
          res,
          account,
          req.apiKey,
          'gpt-test',
          req,
        )
      }
      expect(countVisibleContent).toHaveBeenCalledTimes(1)
      expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
      const call = apiKeyService.recordUsage.mock.calls[0]
      expect(call[1]).toMatchObject({ input_tokens: 3, output_tokens: 5, cache_read_input_tokens: 0 })
      expect(call[6]).toMatchObject({
        tokenCountEstimate: true,
        tokenCountEstimateMethod: 'fixture-vocabulary',
        upstreamResponseId: first.id,
      })
      expect(openaiResponsesAccountService.updateAccountUsage).toHaveBeenCalledWith(account.id, 8)
      expect(axios).not.toHaveBeenCalled()
    },
  )

  it.each([true, false])(
    'requests usage upstream and honors the client setting %s, including explicit zero',
    async (include) => {
      const { req, res } = chat()
      req.body.stream_options = { include_usage: include, include_obfuscation: false }
      openaiResponsesAccountService.getAccount.mockResolvedValue({
        ...account,
        baseApi: 'https://example.invalid/v1',
        apiKey: 'fixture',
        providerEndpoint: 'auto',
      })
      const zero = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
      axios.mockResolvedValueOnce(
        upstream([{ ...first, usage: null }, last, { id: first.id, choices: [], usage: zero }]),
      )
      await openaiResponsesRelayService.handleRequest(req, res, account, req.apiKey)
      expect(axios).toHaveBeenCalledTimes(1)
      expect(axios.mock.calls[0][0]).toMatchObject({
        url: 'https://example.invalid/v1/chat/completions',
        data: { stream_options: { include_usage: true, include_obfuscation: false } },
      })
      expect(req.body.stream_options.include_usage).toBe(include)
      const events = new IncrementalSSEParser().feed(res.chunks.join('')).map((event) => event.data)
      expect(events).toHaveLength(include ? 3 : 2)
      expect(events.at(-1).usage).toEqual(include ? zero : undefined)
      expect(events[0].choices).toEqual(first.choices)
      expect(countVisibleContent).not.toHaveBeenCalled()
      expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
      expect(apiKeyService.recordUsage.mock.calls[0][1]).toMatchObject({ input_tokens: 0, output_tokens: 0 })
    },
  )

  it.each(['failure', 'eof', 'disconnect'])('does not estimate a partial generation after %s', async (mode) => {
    const { req, res } = chat()
    req._crsClientGone = mode === 'disconnect'
    const failure = { error: { code: 'stream_timeout', message: 'timeout' } }
    await run(req, res, mode === 'failure' ? [first, failure] : mode === 'eof' ? [first] : [first, last])
    expect(countVisibleContent).not.toHaveBeenCalled()
    expect(apiKeyService.recordUsage).not.toHaveBeenCalled()
    expect(requestDetailService.captureUnmeteredRequest).toHaveBeenCalledTimes(1)
    expect(req._crsUpstreamResponseId).toBe(first.id)
    expect(axios).not.toHaveBeenCalled()
  })

  it('does not estimate a partial multi-choice stream with a missing candidate and an invalid index', async () => {
    const { req, res } = chat()
    req.body.n = 2
    await run(req, res, [first, last, { choices: [{ index: 2, finish_reason: 'stop' }] }])
    expect(countVisibleContent).not.toHaveBeenCalled()
    expect(apiKeyService.recordUsage).not.toHaveBeenCalled()
    expect(requestDetailService.captureUnmeteredRequest.mock.calls[0][1].result).toMatchObject({
      statusCode: 502,
      errorCode: 'upstream_stream_incomplete',
    })
  })

  it('never treats Chat quality fields as media usage after a Grok stream failure', async () => {
    const { req, res } = chat()
    req.body.quality = 'high'
    await grokRelayService._handleStreamResponse(
      upstream([first, { error: { code: 'stream_timeout' } }]),
      res,
      account,
      req.apiKey,
      'grok-4.7',
      req,
      { endpointKind: 'chat', effectiveEndpointKind: 'chat' },
    )
    expect(requestDetailService.captureUnmeteredRequest).toHaveBeenCalledTimes(1)
    expect(apiKeyService.recordUsage).not.toHaveBeenCalled()
    expect(countVisibleContent).not.toHaveBeenCalled()
  })

  it('preserves Grok charge evidence independently of estimated visible text', async () => {
    const { req, res } = chat()
    await grokRelayService._handleStreamResponse(
      upstream([first, last, { choices: [], usage: { cost_in_usd_ticks: 300000 } }]),
      res,
      account,
      req.apiKey,
      'grok-4.7',
      req,
      { endpointKind: 'chat', effectiveEndpointKind: 'chat' },
    )
    const call = apiKeyService.recordUsage.mock.calls[0]
    expect(call[1]).toMatchObject({ input_tokens: 3, output_tokens: 5, cost_in_usd_ticks: 300000 })
    expect(call[5].tokenCountEstimate).toBe(true)
    expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
  })

  it('rejects deferred Grok jobs before scheduling', async () => {
    const { req, res } = chat(false)
    req.body.deferred = true
    await grokRelayService.relayChatCompletions(req, res, req.apiKey)
    expect(res.statusCode).toBe(400)
    expect(res.body.error).toMatchObject({ code: 'unsupported_parameter', param: 'deferred' })
    expect(grokScheduler.selectAccount).not.toHaveBeenCalled()
    expect(axios).not.toHaveBeenCalled()
  })

  it.each([
    [55, true],
    [55, false],
    [220, true],
  ])('accounts for Grok reasoning exactly once with completion=%i, stream=%s', async (completion, stream) => {
    const { req, res } = chat(stream)
    const raw = {
      prompt_tokens: 1259,
      prompt_tokens_details: { cached_tokens: 1152 },
      completion_tokens: completion,
      completion_tokens_details: { reasoning_tokens: 165 },
      total_tokens: 1479,
      cost_in_usd_ticks: 21100000,
    }
    const options = { endpointKind: 'chat', effectiveEndpointKind: 'chat' }
    if (stream) {
      await grokRelayService._handleStreamResponse(
        upstream([first, last, { choices: [], usage: raw }]),
        res,
        account,
        req.apiKey,
        'grok-4.7',
        req,
        options,
      )
    } else {
      await grokRelayService._handleNormalResponse(
        { status: 200, headers: {}, data: { choices: [], usage: raw } },
        res,
        account,
        req.apiKey,
        'grok-4.7',
        req,
        options,
      )
    }
    expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
    expect(apiKeyService.recordUsage.mock.calls[0][1]).toMatchObject({
      input_tokens: 107,
      cache_read_input_tokens: 1152,
      output_tokens: 220,
      reasoning_tokens: 165,
      reasoning_included_in_output: true,
      _upstreamUsage: { completion_tokens: completion },
    })
  })
})

describe('Responses to Chat errors', () => {
  const bridge = (stream) => {
    const res = makeResponse()
    const req = makeRequest(res)
    attachResponsesToChatBridge(req, res, new CodexToOpenAIConverter(), 'gpt-test', stream)
    return { res, req }
  }

  it.each([true, false])('normalizes a flat failure exactly once before trailing events, stream %s', (stream) => {
    const { res, req } = bridge(stream)
    const event = {
      type: 'error',
      code: 'previous_response_not_found',
      message: 'Missing response https://private.example',
    }
    res.write(`data: ${JSON.stringify(event)}\n\n`)
    res.end('data: {"type":"response.completed","response":{}}\n\ndata: [DONE]\n\n')
    const body = stream ? new IncrementalSSEParser().feed(res.chunks.join(''))[0].data : res.body
    expect(body.error).toMatchObject({
      code: 'previous_response_not_found',
      type: 'invalid_request_error',
      param: null,
      message: expect.stringContaining('未找到关联的历史会话响应'),
    })
    expect(body.error.message).not.toContain('private.example')
    expect(req._crsBridgeFailure).toBeUndefined()
    expect(res.chunks).toHaveLength(stream ? 1 : 0)
    expect(res.statusCode).toBe(stream ? 200 : 400)
  })

  it.each([true, false])('returns one bilingual conversion error for an interrupted stream, stream %s', (stream) => {
    const { res, req } = bridge(stream)
    res.end('data: {"type":"response.created","response":{"id":"r"}}\n\n')
    const body = stream ? new IncrementalSSEParser().feed(res.chunks.join('')).at(-1).data : res.body
    expect(body.error).toMatchObject({ code: 'protocol_conversion_failed', type: 'server_error', param: null })
    expect(body.error.message).toContain(' / Upstream stream ended')
    expect(req._crsBridgeFailure.errorCode).toBe('protocol_conversion_failed')
    expect(res.chunks.join('')).not.toContain('[DONE]')
    expect(res.statusCode).toBe(stream ? 200 : 502)
  })

  it('preserves rate limits in JSON and catches malformed upstream responses without leaking the exception', () => {
    const { res } = bridge(false)
    res.json({ status: 'failed', error: { code: 'rate_limit_exceeded', resets_in_seconds: 15 } })
    expect(res.statusCode).toBe(429)
    expect(res.body.error).toMatchObject({ code: 'rate_limit_exceeded', resets_in_seconds: 15 })
    const malformed = bridge(false)
    malformed.res.json({ status: 'completed', output: [{ type: 'message', content: {} }] })
    expect(malformed.res.statusCode).toBe(502)
    expect(malformed.res.body.error.code).toBe('protocol_conversion_failed')
    expect(malformed.res.body.error.message).toContain(' / Unable to convert')
  })

  it('finishes a valid Chat stream only once', () => {
    const { res } = bridge(true)
    res.end('data: {"type":"response.done","response":{"status":"completed"}}\n\ndata: [DONE]\n\n')
    expect(res.chunks).toHaveLength(2)
    expect(res.chunks[0]).toContain('"finish_reason":"stop"')
    expect(res.chunks[1]).toBe('data: [DONE]\n\n')
  })
})

describe('Grok forwarding contracts', () => {
  it.each([
    [403, 'binding_error', 'grok_binding_dedicated_unavailable'],
    [402, 'resource_exhausted', 'grok_pool_exhausted'],
  ])(
    'preserves Grok scheduler status %s and code while hiding internal identifiers',
    async (statusCode, type, code) => {
      grokScheduler.selectAccount.mockRejectedValueOnce(
        Object.assign(new Error('Bound Grok account internal-account is unavailable'), { statusCode, type, code }),
      )
      const res = makeResponse()
      const req = makeRequest(res, { model: 'grok-test', input: 'hi' })
      await grokRelayService.relayResponses(req, res, req.apiKey)
      expect(res.statusCode).toBe(statusCode)
      expect(res.body.error).toMatchObject({ type, code, param: null, message: expect.stringContaining(' / ') })
      expect(res.body.error.message).not.toContain('internal-account')
      expect(axios).not.toHaveBeenCalled()
    },
  )
  it.each([
    ['native', {}],
    ['chat', { reverseBridgeToChat: true }],
    ['claude', { reverseBridgeToClaudeMessages: true }],
  ])('waits for a slow %s client and meters the terminal usage once', async (_label, options) => {
    const source = new PassThrough()
    const res = makeResponse()
    const req = makeRequest(res, { model: 'grok-test', stream: true })
    res.write.mockImplementationOnce((chunk) => {
      res.chunks.push(String(chunk))
      return false
    })
    const completion = grokRelayService._handleStreamResponse(
      { status: 200, headers: {}, data: source },
      res,
      account,
      req.apiKey,
      'grok-test',
      req,
      options,
    )
    source.write('data: {"type":"response.created","response":{"id":"fixture","model":"grok-test"}}\n\n')
    source.write(`data: ${JSON.stringify({ type: 'response.completed', response: { id: 'fixture', usage } })}\n\n`)
    await nextTick()
    expect(apiKeyService.recordUsage).not.toHaveBeenCalled()
    expect(res.chunks).toHaveLength(1)
    res.emit('drain')
    await completion
    expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
    expect(res.listenerCount('drain')).toBe(0)
    expect(res.writableEnded).toBe(true)
  })

  it('retains instance capacity after disconnect until Grok usage is drained', async () => {
    grokScheduler.selectAccount.mockResolvedValueOnce(account)
    const source = new PassThrough()
    axios.mockResolvedValueOnce({ status: 200, headers: {}, data: source })
    const res = makeResponse()
    const req = makeRequest(res, { model: 'grok-test', stream: true })
    const budget = createRequestResourceBudget({ maxRequests: 1, maxBodyBytes: 1000, maxInflightBodyBytes: 1000 })
    req.headers['content-length'] = '200'
    budget.middleware(req, res, () => {})
    req._crsReleaseRequestBodyProcessing()
    res.write.mockReturnValueOnce(false)
    const completion = grokRelayService.relayResponses(req, res, req.apiKey)
    source.write('data: {"type":"response.created","response":{"id":"fixture"}}\n\n')
    await nextTick()
    res.destroyed = true
    res.emit('close')
    expect(budget.status().activeRequests).toBe(1)
    source.end(`data: ${JSON.stringify({ type: 'response.completed', response: { usage } })}\n\n`)
    await completion
    expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
    expect(budget.status()).toMatchObject({ activeRequests: 0, activeBodyBytes: 0 })
    expect(res.listenerCount('drain')).toBe(0)
  })
  const compact = {
    id: 'cmp1',
    object: 'response.compaction',
    model: 'grok-4.7',
    output: [{ type: 'compaction', id: 'cmp_item1', encrypted_content: 'opaque-content' }],
    usage,
  }

  it('forwards native compact to the official path and returns opaque output unchanged', async () => {
    grokScheduler.selectAccount.mockResolvedValue({ id: 'fixture-account' })
    axios.mockResolvedValue({ status: 200, headers: {}, data: compact })
    const res = makeResponse()
    const input = [{ role: 'user', content: 'history' }]
    const req = makeRequest(res, { model: 'grok-4.7', input, stream: true, temperature: 0.5 })
    req.path = '/v1/responses/compact'
    await grokRelayService.relayResponses(req, res, req.apiKey)
    expect(axios).toHaveBeenCalledTimes(1)
    expect(axios.mock.calls[0][0]).toMatchObject({
      url: 'https://api.x.ai/v1/responses/compact',
      responseType: 'json',
      data: { model: 'grok-4.7', input },
    })
    expect(Object.keys(axios.mock.calls[0][0].data).sort()).toEqual(['input', 'model'])
    expect(res.body).toEqual(compact)
    expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)

    const continued = makeResponse()
    const continuedInput = [...res.body.output, { role: 'user', content: 'continue' }]
    const continuedRequest = makeRequest(continued, { model: 'grok-4.7', input: continuedInput })
    continuedRequest.path = '/v1/responses'
    axios.mockResolvedValueOnce({ status: 200, headers: {}, data: { object: 'response', output: [], usage } })
    await grokRelayService.relayResponses(continuedRequest, continued, continuedRequest.apiKey)
    expect(axios.mock.calls[1][0]).toMatchObject({
      url: 'https://api.x.ai/v1/responses',
      data: { input: continuedInput },
    })
    expect(axios.mock.calls[1][0].data.input[0]).toEqual(compact.output[0])
    expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(2)
  })

  it.each([405, 501])(
    'reports unsupported native compact %s without a summary request or account cooldown',
    async (status) => {
      grokScheduler.selectAccount.mockResolvedValue({ id: 'fixture-account' })
      axios.mockResolvedValue({ status, headers: {}, data: { error: { message: 'unsupported' } } })
      const res = makeResponse()
      const req = makeRequest(res, { model: 'grok-4.7', input: 'history' })
      req.path = '/v1/responses/compact'
      await grokRelayService.relayResponses(req, res, req.apiKey)
      expect(res.statusCode).toBe(501)
      expect(res.body.error.code).toBe('compact_not_supported')
      expect(res.body.error.message).toContain('不支持原生 Responses 压缩 / ')
      expect(axios).toHaveBeenCalledTimes(1)
      expect(apiKeyService.recordUsage).not.toHaveBeenCalled()
      expect(markTempUnavailable).not.toHaveBeenCalled()
    },
  )

  it('keeps failover on the native compact path', async () => {
    grokScheduler.selectAccount.mockResolvedValueOnce({ id: 'first' }).mockResolvedValueOnce({ id: 'second' })
    axios
      .mockResolvedValueOnce({ status: 503, headers: {}, data: { error: { message: 'busy' } } })
      .mockResolvedValueOnce({ status: 200, headers: {}, data: compact })
    const res = makeResponse()
    const req = makeRequest(res, { model: 'grok-4.7', input: 'history' })
    req.path = '/v1/responses/compact'
    await grokRelayService.relayResponses(req, res, req.apiKey)
    expect(axios.mock.calls.map(([options]) => options.url)).toEqual([
      'https://api.x.ai/v1/responses/compact',
      'https://api.x.ai/v1/responses/compact',
    ])
    expect(res.body).toEqual(compact)
    expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
    expect(apiKeyService.recordUsage.mock.calls[0][3]).toBe('second')
  })

  const selectCandidates = (ids) => {
    const selections = []
    grokScheduler.selectAccount.mockImplementation(async (_key, _model, _session, options = {}) => {
      selections.push([...(options.excludedAccountIds ?? [])])
      const id = ids.find((candidate) => !options.excludedAccountIds?.has(candidate))
      if (!id) {
        throw Object.assign(new Error('No available Grok accounts'), { code: 'grok_pool_exhausted' })
      }
      return { id }
    })
    return selections
  }
  const requestResponses = (body = { model: 'grok-4.7', input: 'history' }) => {
    const res = makeResponse()
    const req = makeRequest(res, body)
    req.path = '/v1/responses'
    return { req, res }
  }

  it('tries all unattempted candidates even when auto protection leaves previous accounts schedulable', async () => {
    const selections = selectCandidates(['first', 'second', 'third'])
    axios
      .mockResolvedValueOnce({ status: 503, headers: {}, data: { error: { message: 'busy' } } })
      .mockResolvedValueOnce({ status: 502, headers: {}, data: { error: { message: 'busy' } } })
      .mockResolvedValueOnce({ status: 200, headers: {}, data: { object: 'response', output: [], usage } })
    const { req, res } = requestResponses()
    await grokRelayService.relayResponses(req, res, req.apiKey, 'sticky')
    expect(selections).toEqual([[], ['first'], ['first', 'second']])
    expect(axios).toHaveBeenCalledTimes(3)
    expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
    expect(apiKeyService.recordUsage.mock.calls[0][3]).toBe('third')
    expect(grokScheduler.selectAccount.mock.calls[1][3].deferGroupAdmission).toBe(true)
    expect(markTempUnavailable).toHaveBeenCalledTimes(2)
  })

  it('ends after pool exhaustion and retains the last upstream rate limit without billing', async () => {
    const selections = selectCandidates(['first', 'second', 'third'])
    axios.mockResolvedValue({ status: 429, headers: {}, data: { error: { message: 'limited' } } })
    const { req, res } = requestResponses()
    await grokRelayService.relayResponses(req, res, req.apiKey)
    expect(selections).toEqual([[], ['first'], ['first', 'second'], ['first', 'second', 'third']])
    expect(axios).toHaveBeenCalledTimes(3)
    expect(res.statusCode).toBe(429)
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '60')
    expect(apiKeyService.recordUsage).not.toHaveBeenCalled()
    expect(markTempUnavailable).toHaveBeenCalledTimes(3)
  })

  it('continues after a retryable transport error and records usage only on the successful account', async () => {
    selectCandidates(['first', 'second'])
    axios
      .mockRejectedValueOnce(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }))
      .mockResolvedValueOnce({ status: 200, headers: {}, data: { object: 'response', output: [], usage } })
    const { req, res } = requestResponses()
    await grokRelayService.relayResponses(req, res, req.apiKey)
    expect(axios).toHaveBeenCalledTimes(2)
    expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
    expect(apiKeyService.recordUsage.mock.calls[0][3]).toBe('second')
    expect(res.statusCode).toBe(200)
  })

  it('prepares the next account protocol and headers without carrying OAuth identity into an API key account', async () => {
    selectCandidates(['first', 'second'])
    grokAccountService.ensureFreshToken
      .mockResolvedValueOnce({ id: 'first', authType: 'oauth', accessToken: 'oauth-token' })
      .mockResolvedValueOnce({ id: 'second', authType: 'apikey', apiKey: 'api-token' })
    const final = { choices: [{ message: { role: 'assistant', content: 'done' } }], usage }
    axios
      .mockResolvedValueOnce({ status: 503, headers: {}, data: { error: { message: 'busy' } } })
      .mockResolvedValueOnce({ status: 200, headers: {}, data: final })
    const { req, res } = requestResponses({ model: 'grok-4.7', messages: [{ role: 'user', content: 'hi' }] })
    await grokRelayService.relayChatCompletions(req, res, req.apiKey)
    const first = axios.mock.calls[0][0]
    const second = axios.mock.calls[1][0]
    expect(first.url).toBe('https://api.x.ai/v1/responses')
    expect(first.headers).toMatchObject({ Authorization: 'Bearer oauth-token', 'x-grok-version': 'fixture-oauth' })
    expect(second.url).toBe('https://api.x.ai/v1/chat/completions')
    expect(second.data.messages).toEqual(req.body.messages)
    expect(second.data.input).toBeUndefined()
    expect(second.headers.Authorization).toBe('Bearer api-token')
    expect(second.headers['x-grok-version']).toBeUndefined()
    expect(res.body).toEqual(final)
  })

  it('checks media eligibility before dispatching a replacement account', async () => {
    const selections = selectCandidates(['first', 'second', 'third'])
    grokAccountService.ensureMediaEligible
      .mockResolvedValueOnce({ eligible: true })
      .mockResolvedValueOnce({ eligible: false, reason: 'oauth_free' })
      .mockResolvedValueOnce({ eligible: true })
    axios
      .mockResolvedValueOnce({ status: 503, headers: {}, data: { error: { message: 'busy' } } })
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        data: { data: [{ url: 'https://example.invalid/image' }], usage },
      })
    const { req, res } = requestResponses({ model: 'grok-imagine-image', prompt: 'fixture' })
    await grokRelayService.relayMedia(req, res, req.apiKey, 'images_generations')
    expect(selections).toEqual([[], ['first'], ['first', 'second']])
    expect(grokAccountService.ensureMediaEligible.mock.calls.map(([id]) => id)).toEqual(['first', 'second', 'third'])
    expect(axios).toHaveBeenCalledTimes(2)
    expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
    expect(apiKeyService.recordUsage.mock.calls[0][3]).toBe('third')
  })

  it('permits one encrypted reasoning correction on the same account and then excludes that account on failover', async () => {
    const selections = selectCandidates(['first', 'second'])
    axios
      .mockResolvedValueOnce({
        status: 400,
        headers: {},
        data: { error: { code: 'invalid_encrypted_content', message: 'cannot decrypt encrypted_content' } },
      })
      .mockResolvedValueOnce({ status: 503, headers: {}, data: { error: { message: 'busy' } } })
      .mockResolvedValueOnce({ status: 200, headers: {}, data: { object: 'response', output: [], usage } })
    const { req, res } = requestResponses({
      model: 'grok-4.7',
      input: [{ type: 'reasoning', encrypted_content: 'opaque' }],
    })
    await grokRelayService.relayResponses(req, res, req.apiKey)
    expect(axios).toHaveBeenCalledTimes(3)
    expect(selections).toEqual([[], ['first']])
    expect(axios.mock.calls[1][0].data.input[0].encrypted_content).toBeUndefined()
    expect(req.body.input[0].encrypted_content).toBe('opaque')
    expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
  })

  it.each([
    [400, { error: { message: 'Invalid input' } }],
    [403, { error: { code: 'content_policy_violation', message: 'content policy violation' } }],
  ])('does not replay request-level errors or policy rejection %s', async (status, data) => {
    selectCandidates(['first', 'second'])
    axios.mockResolvedValueOnce({ status, headers: {}, data: Readable.from([JSON.stringify(data)]) })
    const { req, res } = requestResponses({ model: 'grok-4.7', input: 'history', stream: true })
    await grokRelayService.relayResponses(req, res, req.apiKey)
    expect(axios).toHaveBeenCalledTimes(1)
    expect(grokScheduler.selectAccount).toHaveBeenCalledTimes(1)
    expect(res.statusCode).toBe(status)
    expect(markTempUnavailable).not.toHaveBeenCalled()
  })

  it.each([{ previous_response_id: 'resp-parent' }, { conversation: 'conv-parent' }])(
    'retains the original account for a server-side continuation %j',
    async (continuation) => {
      selectCandidates(['first', 'second'])
      axios.mockResolvedValueOnce({ status: 503, headers: {}, data: { error: { message: 'busy' } } })
      const { req, res } = requestResponses({ model: 'grok-4.7', ...continuation })
      await grokRelayService.relayResponses(req, res, req.apiKey)
      expect(axios).toHaveBeenCalledTimes(1)
      expect(grokScheduler.selectAccount).toHaveBeenCalledTimes(1)
    },
  )

  it('shares the existing timeout across candidates instead of resetting it', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      selectCandidates(['first', 'second'])
      axios
        .mockImplementationOnce(async () => {
          clock.mockReturnValue(1600)
          return { status: 503, headers: {}, data: { error: { message: 'busy' } } }
        })
        .mockResolvedValueOnce({ status: 200, headers: {}, data: { object: 'response', output: [], usage } })
      const { req, res } = requestResponses()
      await grokRelayService.relayResponses(req, res, req.apiKey)
      expect(axios.mock.calls.map(([options]) => options.timeout)).toEqual([1000, 400])
    } finally {
      clock.mockRestore()
    }
  })

  it('stops before another dispatch when the request budget has expired', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      selectCandidates(['first', 'second'])
      axios.mockImplementationOnce(async () => {
        clock.mockReturnValue(2001)
        return { status: 503, headers: {}, data: { error: { message: 'busy' } } }
      })
      const { req, res } = requestResponses()
      await grokRelayService.relayResponses(req, res, req.apiKey)
      expect(axios).toHaveBeenCalledTimes(1)
      expect(grokScheduler.selectAccount).toHaveBeenCalledTimes(1)
    } finally {
      clock.mockRestore()
    }
  })

  it('does not dispatch another candidate after a streaming client disconnects', async () => {
    selectCandidates(['first', 'second'])
    const { req, res } = requestResponses({ model: 'grok-4.7', stream: true })
    axios.mockImplementationOnce(async () => {
      res.emit('close')
      return { status: 503, headers: {}, data: { error: { message: 'busy' } } }
    })
    await grokRelayService.relayResponses(req, res, req.apiKey)
    expect(axios).toHaveBeenCalledTimes(1)
    expect(grokScheduler.selectAccount).toHaveBeenCalledTimes(1)
  })

  it('rejects a missing original video account without falling back to the pool', async () => {
    const { req, res } = requestResponses()
    req.params.requestId = 'video-task'
    const redisModule = await import('../src/infra/redis.js')
    redisModule.redis.getSessionAccountMapping = jest.fn().mockResolvedValue('deleted')
    const keyModule = await import('../src/infra/redis_key.js')
    keyModule.RedisKeys.session.unifiedGrokMapping = (id) => id
    grokAccountService.getAccount.mockResolvedValueOnce(null)
    await grokRelayService.relayMedia(req, res, req.apiKey, 'video_status')
    expect(res.statusCode).toBe(404)
    expect(axios).not.toHaveBeenCalled()
    expect(grokScheduler.selectAccount).not.toHaveBeenCalled()
  })

  it('rejects a synthetic compact result while preserving already reported usage', async () => {
    const res = makeResponse()
    const req = makeRequest(res)
    await grokRelayService._handleNormalResponse(
      { status: 200, headers: {}, data: { object: 'response', output: [{ type: 'compaction', summary: [] }], usage } },
      res,
      account,
      req.apiKey,
      'grok-4.7',
      req,
      { isCompact: true, endpointKind: 'responses_compact' },
    )
    expect(res.statusCode).toBe(502)
    expect(res.body.error).toBeDefined()
    expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
    expect(apiKeyService.recordUsage.mock.calls[0][5]).toMatchObject({
      statusCode: 502,
      errorCode: 'protocol_conversion_failed',
    })
  })

  it('restores native Responses namespace calls while billing the raw terminal usage once', async () => {
    const res = makeResponse()
    const req = makeRequest(res, { model: 'grok-test', stream: true })
    const toolAdapter = adaptResponsesTools({
      tools: [{ type: 'namespace', name: 'fs', tools: [{ type: 'function', name: 'read', parameters: {} }] }],
    })
    const item = { type: 'function_call', id: 'fc1', call_id: 'c1', name: 'fs__read', arguments: '{}' }
    await grokRelayService._handleStreamResponse(
      upstream([
        { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { model: 'grok-test', status: 'completed', output: [item], usage } },
      ]),
      res,
      account,
      req.apiKey,
      'grok-test',
      req,
      { endpointKind: 'responses', toolAdapter },
    )
    const parser = new IncrementalSSEParser()
    const events = parser
      .feed(res.chunks.join(''))
      .filter((event) => event.type === 'data')
      .map((event) => event.data)
    expect(events.at(-1).response.output[0]).toMatchObject({ name: 'read', namespace: 'fs', call_id: 'c1' })
    expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
    expect(apiKeyService.recordUsage.mock.calls[0][1]).toMatchObject({
      input_tokens: 100,
      cache_read_input_tokens: 900,
      output_tokens: 40,
    })
  })
  it('keeps a failed non-stream response failed when it also reports usage', async () => {
    const res = makeResponse()
    const req = makeRequest(res, { model: 'grok-test', stream: false })
    await grokRelayService._handleNormalResponse(
      {
        status: 200,
        headers: {},
        data: {
          status: 'failed',
          usage,
          error: { code: 'server_error', message: 'upstream failed' },
        },
      },
      res,
      account,
      req.apiKey,
      'grok-test',
      req,
      { reverseBridgeToClaudeMessages: true },
    )
    expect(res.statusCode).toBe(502)
    expect(res.body.type).toBe('error')
    expect(apiKeyService.recordUsage.mock.calls[0][5]).toMatchObject({ statusCode: 502 })
    expect(apiKeyService.recordUsage.mock.calls[0][5].errorCode).toBe('server_error')
  })

  it('does not turn a conversion failure after completed into a successful DONE', async () => {
    const res = makeResponse()
    const req = makeRequest(res)
    const convert = jest.spyOn(CodexToOpenAIConverter.prototype, 'convertStreamChunk').mockImplementation(() => {
      throw new Error('conversion failed')
    })
    try {
      await grokRelayService._handleStreamResponse(
        upstream([{ type: 'response.completed', response: { usage } }]),
        res,
        account,
        req.apiKey,
        'grok-test',
        req,
        {
          endpointKind: 'responses',
          reverseBridgeToChat: true,
        },
      )
    } finally {
      convert.mockRestore()
    }
    const output = res.chunks.join('')
    expect(output).not.toContain('[DONE]')
    expect(new IncrementalSSEParser().feed(output)[0].data.error).toBeDefined()
    expect(apiKeyService.recordUsage.mock.calls[0][5]).toMatchObject({
      statusCode: 502,
      errorCode: 'protocol_conversion_failed',
    })
  })

  it('converts a non-stream Claude response once and bills the original usage', async () => {
    const originalRelay = grokRelayService._relay
    const res = makeResponse()
    const body = { model: 'grok-test', stream: false, messages: [{ role: 'user', content: 'hello' }] }
    const req = makeRequest(res, body)
    grokRelayService._relay = async () =>
      grokRelayService._handleNormalResponse(
        {
          status: 200,
          headers: {},
          data: {
            id: 'r1',
            model: 'grok-test',
            status: 'completed',
            usage,
            output: [{ type: 'message', content: [{ type: 'output_text', text: '完整响应' }] }],
          },
        },
        res,
        account,
        req.apiKey,
        'grok-test',
        req,
        { reverseBridgeToClaudeMessages: true },
      )
    try {
      await grokRelayService.relayMessages(req, res, req.apiKey)
    } finally {
      grokRelayService._relay = originalRelay
    }
    expect(res.body.content).toEqual([{ type: 'text', text: '完整响应' }])
    expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
    expect(apiKeyService.recordUsage.mock.calls[0][1]).toMatchObject({
      input_tokens: 100,
      cache_read_input_tokens: 900,
      output_tokens: 40,
    })
    expect(req.body).toBe(body)
  })

  it('keeps split UTF-8 bytes intact in a Responses passthrough', async () => {
    const res = makeResponse()
    const req = makeRequest(res)
    const bytes = Buffer.from('data: {"type":"response.output_text.delta","delta":"中文"}\n\n')
    const split = bytes.indexOf(Buffer.from('中')) + 1
    const completed = Buffer.from(`data: ${JSON.stringify({ type: 'response.completed', response: { usage } })}\n\n`)
    await grokRelayService._handleStreamResponse(
      {
        status: 200,
        headers: {},
        data: Readable.from([bytes.subarray(0, split), bytes.subarray(split), completed]),
      },
      res,
      account,
      req.apiKey,
      'grok-test',
      req,
      { endpointKind: 'responses' },
    )
    expect(res.chunks.join('')).toBe(bytes.toString() + completed.toString())
    expect(apiKeyService.recordUsage.mock.calls[0][1].input_tokens).toBe(100)
  })
})

describe('OpenAI Responses stream completion', () => {
  it('rejects background requests before an upstream can create an unsettled job', async () => {
    openaiResponsesAccountService.getAccount.mockResolvedValueOnce({ ...account, baseApi: 'https://example.invalid' })
    const res = makeResponse()
    const req = makeRequest(res, { model: 'gpt-6.3-astra', input: 'hello', background: true, stream: false })
    await openaiResponsesRelayService.handleRequest(req, res, account, req.apiKey)
    expect(res.statusCode).toBe(400)
    expect(res.body.error).toMatchObject({ code: 'unsupported_parameter', param: 'background' })
    expect(axios).not.toHaveBeenCalled()
    expect(apiKeyService.recordUsage).not.toHaveBeenCalled()
  })

  it('returns 429 when account admission is full, without dispatch or account cooldown', async () => {
    openaiResponsesAccountService.getAccount.mockResolvedValueOnce({ ...account, maxConcurrentTasks: '1' })
    const res = makeResponse()
    const req = makeRequest(res)
    await openaiResponsesRelayService.handleRequest(req, res, account, req.apiKey)
    expect(res.statusCode).toBe(429)
    expect(res.body.error).toMatchObject({ type: 'rate_limit_error', code: 'rate_limit_exceeded' })
    expect(axios).not.toHaveBeenCalled()
    expect(markTempUnavailable).not.toHaveBeenCalled()
    const { redis: redisClient } = await import('../src/infra/redis.js')
    expect(redisClient.decrOpenaiResponsesAccountConcurrency).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('preserves the Azure tier without usage (stream=%s)', async (stream) => {
    const { relayAzureOpenAI } = await import('../src/modules/relay/relay_azure_openai_relay_service.js')
    const res = makeResponse()
    res.req = makeRequest(res, { model: 'gpt-test', stream, service_tier: 'priority' })
    axios.mockResolvedValueOnce(
      stream
        ? upstream([
            { type: 'response.created', response: { id: 'azure', service_tier: 'auto' } },
            { type: 'response.completed', response: { id: 'azure' } },
          ])
        : { status: 200, headers: {}, data: { service_tier: 'auto' } },
    )
    await relayAzureOpenAI(res.req, res, 'responses')
    expect(res.req._crsUpstreamServiceTier).toBe('auto')
    expect(apiKeyService.recordUsage).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    'settles Azure cache buckets, model, tier and account totals once (stream=%s)',
    async (stream) => {
      const { relayAzureOpenAI } = await import('../src/modules/relay/relay_azure_openai_relay_service.js')
      const res = makeResponse()
      const req = makeRequest(res, { model: 'gpt-test', stream, messages: [{ role: 'user', content: 'hi' }] })
      const raw = {
        prompt_tokens: 10000,
        completion_tokens: 100,
        prompt_tokens_details: {
          cached_tokens: 8000,
          cache_write_tokens: 1000,
          cache_write_tokens_details: { ttl_30m_tokens: 600, ttl_12h_tokens: 400 },
        },
      }
      const data = {
        model: 'gpt-test',
        id: 'chatcmpl-up',
        choices: [{ finish_reason: 'stop' }],
        service_tier: 'priority',
        usage: raw,
      }
      axios.mockResolvedValueOnce(stream ? upstream([data]) : { status: 200, data, headers: {} })
      await relayAzureOpenAI(req, res, 'chat/completions')
      expect(axios).toHaveBeenCalledTimes(1)
      expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
      const recorded = apiKeyService.recordUsage.mock.calls[0]
      expect(recorded[1]).toMatchObject({
        input_tokens: 1000,
        output_tokens: 100,
        cache_read_input_tokens: 8000,
        cache_creation_input_tokens: 1000,
        cache_write_tokens_details: { ttl_30m_tokens: 600, ttl_12h_tokens: 400 },
        _upstreamUsage: { prompt_tokens: 10000 },
      })
      expect(recorded[5]).toBe('priority')
      expect(recorded[6].upstreamResponseId).toBe('chatcmpl-up')
      expect(azureAccountService.updateAccountUsage).toHaveBeenCalledWith('account', 10100)
      if (stream) {
        expect(axios.mock.calls[0][0].data.stream_options).toEqual({ include_usage: true })
        expect(res.chunks.join('')).not.toContain('prompt_tokens')
      }
    },
  )

  it('keeps Azure SSE failures unmetered even when generated content contains usage-like fields', async () => {
    const { relayAzureOpenAI } = await import('../src/modules/relay/relay_azure_openai_relay_service.js')
    const res = makeResponse()
    const req = makeRequest(res, { model: 'gpt-test', stream: true, messages: [{ role: 'user', content: 'hi' }] })
    axios.mockResolvedValueOnce(
      upstream([
        { choices: [{ delta: { content: 'partial', usage: { prompt_tokens: 123 } } }] },
        { error: { code: 'stream_timeout', message: 'timed out' } },
      ]),
    )
    await relayAzureOpenAI(req, res, 'chat/completions')
    expect(apiKeyService.recordUsage).not.toHaveBeenCalled()
    expect(countVisibleContent).not.toHaveBeenCalled()
    expect(requestDetailService.captureUnmeteredRequest).toHaveBeenCalledTimes(1)
    expect(requestDetailService.captureUnmeteredRequest.mock.calls[0][1].result.errorCode).toBe('stream_timeout')
  })

  it.each([true, false])('uses the settled real cost once for account quota (stream=%s)', async (stream) => {
    const res = makeResponse()
    const req = makeRequest(res, { model: 'gpt-test', stream })
    const limited = { ...account, dailyQuota: '1' }
    apiKeyService.recordUsage.mockResolvedValueOnce({ realCost: 0.544, ratedCost: 0.272 })
    if (stream) {
      const response = upstream([{ type: 'response.completed', response: { id: 'quota', usage } }])
      await openaiResponsesRelayService._handleStreamResponse(
        response,
        res,
        limited,
        req.apiKey,
        'gpt-test',
        jest.fn(),
        req,
      )
    } else {
      await openaiResponsesRelayService._handleNormalResponse(
        { status: 200, data: { usage } },
        res,
        limited,
        req.apiKey,
        'gpt-test',
        req,
      )
    }
    expect(openaiResponsesAccountService.updateUsageQuota).toHaveBeenCalledTimes(1)
    expect(openaiResponsesAccountService.updateUsageQuota).toHaveBeenCalledWith(limited.id, 0.544)
  })

  it('keeps the first event tier when terminal usage omits it', async () => {
    const res = makeResponse()
    const req = makeRequest(res, { model: 'gpt-test', stream: true, service_tier: 'priority' })
    req._serviceTier = 'priority'
    await openaiResponsesRelayService._handleStreamResponse(
      upstream([
        { type: 'response.created', response: { id: 'fixture', service_tier: 'auto' } },
        { type: 'response.completed', response: { usage } },
      ]),
      res,
      account,
      req.apiKey,
      'gpt-test',
      jest.fn(),
      req,
    )
    const call = apiKeyService.recordUsage.mock.calls[0]
    expect(call[5]).toBe('auto')
    expect(call[6]).toMatchObject({ requestedServiceTier: 'priority', upstreamServiceTier: 'auto' })
  })
  it('uses the nested reported tier in non-stream responses while preserving the requested tier', async () => {
    const res = makeResponse()
    const req = makeRequest(res, { model: 'gpt-test', stream: false, service_tier: 'priority' })
    req._serviceTier = 'priority'
    await openaiResponsesRelayService._handleNormalResponse(
      { status: 200, data: { response: { usage, service_tier: 'auto' } } },
      res,
      account,
      req.apiKey,
      'gpt-test',
      req,
    )
    const call = apiKeyService.recordUsage.mock.calls[0]
    expect(call[5]).toBe('auto')
    expect(call[6]).toMatchObject({ requestedServiceTier: 'priority', upstreamServiceTier: 'auto' })
  })

  it('ignores bytes after a terminal event in the same upstream chunk', async () => {
    const res = makeResponse()
    const req = makeRequest(res)
    const data = [
      { type: 'response.completed', response: { usage } },
      { type: 'error', error: { message: 'trailing failure' } },
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join('')
    await openaiResponsesRelayService._handleStreamResponse(
      { status: 200, headers: {}, data: Readable.from([data]) },
      res,
      account,
      req.apiKey,
      'gpt-test',
      jest.fn(),
      req,
    )
    expect(res.chunks.join('')).not.toContain('trailing failure')
    expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
  })
  it('waits for downstream drain before forwarding another chunk', async () => {
    const res = makeResponse()
    const req = makeRequest(res)
    const { write } = res
    res.write = jest.fn((chunk) => {
      write(chunk)
      return res.chunks.length > 1
    })
    const completion = openaiResponsesRelayService._handleStreamResponse(
      upstream([
        { type: 'response.created', response: { id: 'fixture' } },
        { type: 'response.output_text.delta', delta: 'hello' },
        { type: 'response.completed', response: { usage } },
      ]),
      res,
      account,
      req.apiKey,
      'gpt-test',
      jest.fn(),
      req,
    )
    await nextTick()
    expect(res.chunks).toHaveLength(1)
    expect(apiKeyService.recordUsage).not.toHaveBeenCalled()
    res.emit('drain')
    await completion
    expect(res.chunks).toHaveLength(3)
    expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
  })

  it('drains usage after a client closes while a write is blocked', async () => {
    const res = makeResponse()
    const req = makeRequest(res)
    res.write.mockImplementation((chunk) => {
      res.chunks.push(String(chunk))
      return false
    })
    const releaseConcurrency = jest.fn()
    const completion = openaiResponsesRelayService._handleStreamResponse(
      upstream([
        { type: 'response.created', response: { id: 'fixture' } },
        { type: 'response.completed', response: { usage } },
      ]),
      res,
      account,
      req.apiKey,
      'gpt-test',
      jest.fn(),
      req,
      { releaseConcurrency },
    )
    await nextTick()
    res.destroyed = true
    res.emit('close')
    await completion
    expect(res.chunks).toHaveLength(1)
    expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
    expect(releaseConcurrency).toHaveBeenCalledTimes(1)
    expect(res.listenerCount('drain')).toBe(0)
  })

  it('does not hang when upstream fails while waiting for the client to drain', async () => {
    const source = new PassThrough()
    const res = makeResponse()
    const req = makeRequest(res)
    res.write.mockReturnValueOnce(false)
    const completion = openaiResponsesRelayService._handleStreamResponse(
      { status: 200, headers: {}, data: source },
      res,
      account,
      req.apiKey,
      'gpt-test',
      jest.fn(),
      req,
    )
    source.write('data: {"type":"response.created","response":{"id":"fixture"}}\n\n')
    await nextTick()
    source.destroy(new Error('fixture upstream error'))
    await completion
    expect(requestDetailService.captureUnmeteredRequest).toHaveBeenCalled()
    expect(res.listenerCount('drain')).toBe(0)
  })

  it('finishes on a terminal event even if the upstream keeps its socket open', async () => {
    const res = makeResponse()
    const req = makeRequest(res)
    let sent = false
    const source = new Readable({
      read() {
        if (!sent) {
          sent = true
          this.push(`data: ${JSON.stringify({ type: 'response.completed', response: { usage } })}\n\n`)
        }
      },
    })
    await openaiResponsesRelayService._handleStreamResponse(
      { status: 200, headers: {}, data: source },
      res,
      account,
      req.apiKey,
      'gpt-test',
      jest.fn(),
      req,
    )
    expect(source.destroyed).toBe(true)
    expect(res.writableEnded).toBe(true)
    expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
  })

  it('accounts for an incomplete response that reports usage', async () => {
    const res = makeResponse()
    const req = makeRequest(res)
    const releaseConcurrency = jest.fn().mockResolvedValue(undefined)
    const detach = jest.fn()
    await openaiResponsesRelayService._handleStreamResponse(
      upstream([
        {
          type: 'response.incomplete',
          response: {
            status: 'incomplete',
            incomplete_details: { reason: 'max_output_tokens' },
            usage,
          },
        },
      ]),
      res,
      account,
      req.apiKey,
      'gpt-test',
      detach,
      req,
      { releaseConcurrency },
    )
    expect(apiKeyService.recordUsage.mock.calls[0][1]).toMatchObject({
      input_tokens: 100,
      cache_read_input_tokens: 900,
      output_tokens: 40,
    })
    expect(apiKeyService.recordUsage.mock.calls[0][6]).toMatchObject({ errorCode: 'response_incomplete' })
    expect(releaseConcurrency).toHaveBeenCalledTimes(1)
    expect(detach).toHaveBeenCalledTimes(1)
    expect(res.writableEnded).toBe(true)
  })

  it('records unmetered EOF failures and emits a terminal error', async () => {
    const res = makeResponse()
    const req = makeRequest(res)
    await openaiResponsesRelayService._handleStreamResponse(
      upstream([{ type: 'response.created', response: { id: 'r1', service_tier: 'default' } }]),
      res,
      account,
      req.apiKey,
      'gpt-test',
      jest.fn(),
      req,
    )
    expect(apiKeyService.recordUsage).not.toHaveBeenCalled()
    expect(req._crsUpstreamServiceTier).toBe('default')
    expect(requestDetailService.captureUnmeteredRequest).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        result: expect.objectContaining({ errorCode: 'upstream_stream_incomplete', statusCode: 502 }),
      }),
    )
    const events = new IncrementalSSEParser().feed(res.chunks.join('')).filter((event) => event.type === 'data')
    expect(events.at(-1).data).toMatchObject({
      type: 'response.failed',
      response: {
        status: 'failed',
        error: expect.objectContaining({
          message: expect.stringContaining(' / '),
        }),
      },
    })
    expect(res.writableEnded).toBe(true)
  })

  it('continues metering after the client disconnects', async () => {
    const res = makeResponse()
    res.destroyed = true
    const req = makeRequest(res)
    req._crsClientGone = true
    await openaiResponsesRelayService._handleStreamResponse(
      upstream([{ type: 'response.completed', response: { usage } }]),
      res,
      account,
      req.apiKey,
      'gpt-test',
      jest.fn(),
      req,
    )
    expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
    expect(res.write).not.toHaveBeenCalled()
  })

  it('recognizes a nested rate limit and retains its reset interval', async () => {
    const res = makeResponse()
    const req = makeRequest(res)
    await openaiResponsesRelayService._handleStreamResponse(
      upstream([
        {
          type: 'response.failed',
          response: {
            error: { code: 'rate_limit_exceeded', resets_in_seconds: 45 },
          },
        },
      ]),
      res,
      account,
      req.apiKey,
      'gpt-test',
      jest.fn(),
      req,
    )
    expect(unifiedOpenAIScheduler.markAccountRateLimited).toHaveBeenCalledWith(account.id, 'openai-responses', null, 45)
    expect(markTempUnavailable).toHaveBeenCalled()
  })

  it('ends the client response when concurrency cleanup fails', async () => {
    const res = makeResponse()
    const req = makeRequest(res)
    await expect(
      openaiResponsesRelayService._handleStreamResponse(
        upstream([{ type: 'response.completed', response: { usage } }]),
        res,
        account,
        req.apiKey,
        'gpt-test',
        jest.fn(),
        req,
        {
          releaseConcurrency: jest.fn().mockRejectedValue(new Error('cleanup failed')),
        },
      ),
    ).rejects.toThrow('cleanup failed')
    expect(res.writableEnded).toBe(true)
  })
})

describe('Gemini API Key tool responses', () => {
  it.each([false, true])('conversion errors cannot skip the upstream usage charge (stream=%s)', async (stream) => {
    const res = makeResponse()
    const req = makeRequest(res, { model: 'gemini-test', input: 'hello', stream, store: false })
    req.path = '/gemini/v1/responses'
    const data = {
      candidates: [
        {
          content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'YWJj' } }] },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
    }
    axios.mockResolvedValue({
      status: 200,
      headers: {},
      data: stream ? Readable.from([`data: ${JSON.stringify(data)}\n\n`]) : data,
    })
    await relayResponsesViaProvider(req, res, {
      provider: 'gemini',
      handle: stream ? handleStandardStreamGenerateContent : handleStandardGenerateContent,
    })
    await res.completion
    await nextTick()
    expect(axios).toHaveBeenCalledTimes(1)
    expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
    expect(apiKeyService.recordUsage.mock.calls[0][1]).toMatchObject({
      input_tokens: 10,
      output_tokens: 2,
    })
    expect(apiKeyService.recordUsage.mock.calls[0][6]).toMatchObject({
      statusCode: 502,
      errorCode: 'provider_conversion_error',
      protocolTerminal: 'response.failed',
    })
    if (stream) {
      expect(res.chunks.join('')).toContain('response.failed')
    } else {
      expect(res.statusCode).toBe(502)
    }
  })
  it.each([false, true])(
    'reverse Responses bills actual usage once with the failed terminal metadata (stream=%s)',
    async (stream) => {
      const res = makeResponse()
      const req = makeRequest(res, { model: 'gemini-test', input: 'hello', stream, store: false })
      req.path = '/gemini/v1/responses'
      req._crsRecordRelayResult = jest.fn()
      const data = {
        candidates: [{ content: { parts: [{ text: 'partial output' }] }, finishReason: 'UNEXPECTED_TOOL_CALL' }],
        usageMetadata: {
          promptTokenCount: 100,
          cachedContentTokenCount: 60,
          candidatesTokenCount: 7,
          thoughtsTokenCount: 3,
          totalTokenCount: 110,
        },
      }
      axios.mockResolvedValue({
        status: 200,
        headers: {},
        data: stream ? Readable.from([`data: ${JSON.stringify(data)}\n\n`]) : data,
      })
      await relayResponsesViaProvider(req, res, {
        provider: 'gemini',
        handle: stream ? handleStandardStreamGenerateContent : handleStandardGenerateContent,
      })
      await res.completion
      await nextTick()
      expect(axios).toHaveBeenCalledTimes(1)
      expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
      const call = apiKeyService.recordUsage.mock.calls[0]
      expect(call[1]).toMatchObject({
        input_tokens: 40,
        cache_read_input_tokens: 60,
        output_tokens: 7,
        reasoning_tokens: 3,
      })
      expect(call[6]).toMatchObject({
        statusCode: 502,
        errorCode: 'upstream_unexpected_tool_call',
        protocolTerminal: 'response.failed',
      })
      expect(req._crsRecordRelayResult).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 502,
          errorCode: 'upstream_unexpected_tool_call',
          hasUsage: true,
          final: true,
        }),
      )
      if (stream) {
        const events = new IncrementalSSEParser()
          .feed(res.chunks.join(''))
          .filter((event) => event.type === 'data')
          .map((event) => event.data)
        expect(events.at(-1)).toMatchObject({
          type: 'response.failed',
          response: {
            status: 'failed',
            usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
          },
        })
        expect(events.some((event) => event.type === 'response.completed')).toBe(false)
      } else {
        expect(res.body).toMatchObject({
          status: 'failed',
          error: { code: 'upstream_unexpected_tool_call' },
          usage: { total_tokens: 110 },
        })
      }
    },
  )
  it.each([false, true])(
    'reverse Responses preserves filtered partial output and one metered incomplete outcome (stream=%s)',
    async (stream) => {
      const res = makeResponse()
      const req = makeRequest(res, { model: 'gemini-test', input: 'hello', stream, store: false })
      req.path = '/gemini/v1/responses'
      const data = {
        candidates: [{ content: { parts: [{ text: 'partial output' }] }, finishReason: 'PROHIBITED_CONTENT' }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
      }
      axios.mockResolvedValue({
        status: 200,
        headers: {},
        data: stream ? Readable.from([`data: ${JSON.stringify(data)}\n\n`]) : data,
      })
      await relayResponsesViaProvider(req, res, {
        provider: 'gemini',
        handle: stream ? handleStandardStreamGenerateContent : handleStandardGenerateContent,
      })
      await res.completion
      await nextTick()
      expect(axios).toHaveBeenCalledTimes(1)
      expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
      expect(apiKeyService.recordUsage.mock.calls[0][6]).toMatchObject({
        statusCode: 200,
        errorCode: 'response_incomplete',
        protocolTerminal: 'response.incomplete',
      })
      const response = stream
        ? new IncrementalSSEParser()
            .feed(res.chunks.join(''))
            .filter((event) => event.type === 'data')
            .at(-1).data.response
        : res.body
      expect(response).toMatchObject({
        status: 'incomplete',
        incomplete_details: { reason: 'content_filter' },
        output: [{ content: [{ text: 'partial output' }] }],
        usage: { total_tokens: 12 },
      })
    },
  )
  it.each([false, true])('preserves tool IDs and media with stream=%s', async (stream) => {
    const functionResponse = {
      id: 'call_1',
      name: 'read_file',
      response: { output: 'image' },
      parts: [{ inlineData: { mimeType: 'image/png', data: 'YWJj' } }],
      willContinue: false,
      scheduling: 'SILENT',
    }
    const res = makeResponse()
    const req = makeRequest(res, { contents: [{ role: 'user', parts: [{ functionResponse }] }] })
    req.params.modelName = 'gemini-test'
    req.path = '/v1beta/models/gemini-test:generateContent'
    axios.mockResolvedValue({ status: 200, headers: {}, data: stream ? Readable.from([]) : { candidates: [] } })
    if (stream) {
      await handleStandardStreamGenerateContent(req, res)
    } else {
      await handleStandardGenerateContent(req, res)
    }
    await res.completion
    expect(res.statusCode).toBe(200)
    expect(axios).toHaveBeenCalledTimes(1)
    expect(axios.mock.calls[0][0].data.contents[0].parts[0]).toEqual({ functionResponse })
  })
})

describe('Gemini /messages OAuth dispatch', () => {
  it.each([false, true])(
    'passes the full request and selected account to the shared relay, stream=%s',
    async (stream) => {
      modules[
        '../src/modules/relay/relay_unified_gemini_scheduler.js'
      ].unifiedGeminiScheduler.selectAccountForApiKey.mockResolvedValueOnce({
        accountId: geminiAccount.id,
        accountType: 'gemini',
      })
      const forward = modules['../src/modules/relay/relay_gemini_relay_service.js'].relayGeminiChatResponse
      forward.mockImplementation(async ({ res }) => res.end())
      const res = makeResponse()
      const req = makeRequest(res, {
        model: 'gemini-fixture',
        stream,
        temperature: 0,
        messages: [{ role: 'user', content: 'fixture' }],
        tools: [{ type: 'function', function: { name: 'lookup' } }],
      })
      await handleMessages(req, res)
      expect(forward).toHaveBeenCalledTimes(1)
      expect(forward).toHaveBeenCalledWith(
        expect.objectContaining({
          req,
          res,
          model: 'gemini-fixture',
          stream,
          requestBody: req.body,
          account: expect.objectContaining({ id: geminiAccount.id, oauthProvider: 'gemini-cli' }),
          signal: expect.any(AbortSignal),
        }),
      )
      expect(axios).not.toHaveBeenCalled()
    },
  )
})

describe('Gemini UTF-8 success stream', () => {
  it.each([false, true])('normalizes cached input and reasoning, stream=%s', async (stream) => {
    apiKeyService.recordUsage.mockClear()
    const event = {
      candidates: [{ content: { parts: [{ text: '中文' }] }, finishReason: 'STOP' }],
      usageMetadata: {
        promptTokenCount: 1000,
        cachedContentTokenCount: 900,
        candidatesTokenCount: 100,
        thoughtsTokenCount: 50,
        totalTokenCount: 1150,
      },
    }
    const res = makeResponse()
    const req = makeRequest(res, { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] })
    req.params.modelName = 'gemini-test'
    axios.mockResolvedValue({
      status: 200,
      headers: {},
      data: stream ? Readable.from([Buffer.from(`data: ${JSON.stringify(event)}\n\n`)]) : event,
    })
    await (stream ? handleStandardStreamGenerateContent : handleStandardGenerateContent)(req, res)
    await res.completion
    expect(apiKeyService.recordUsage.mock.calls[0][1]).toMatchObject({
      input_tokens: 100,
      cache_read_input_tokens: 900,
      output_tokens: 100,
      reasoning_tokens: 50,
      reasoning_included_in_output: false,
    })
  })

  it('keeps legacy UTF-8 and captures usage at EOF without a newline', async () => {
    apiKeyService.recordUsage.mockClear()
    const event = {
      candidates: [{ content: { parts: [{ text: '中文测试' }] }, finishReason: 'STOP' }],
      usageMetadata: {
        promptTokenCount: 1000,
        cachedContentTokenCount: 900,
        candidatesTokenCount: 100,
        totalTokenCount: 1100,
      },
    }
    const wire = Buffer.from(`data: null\n\ndata: ${JSON.stringify(event)}`)
    const res = makeResponse()
    const bytes = []
    res.write.mockImplementation((chunk) => {
      bytes.push(Buffer.from(chunk))
      return true
    })
    const req = makeRequest(res, { messages: [{ role: 'user', content: 'hello' }], stream: true })
    axios.mockResolvedValue({
      status: 200,
      headers: {},
      data: Readable.from([...wire].map((byte) => Buffer.from([byte]))),
    })
    await handleMessages(req, res)
    await res.completion
    expect(res.body).toBeUndefined()
    expect(Buffer.concat(bytes).toString()).toBe(wire.toString())
    expect(apiKeyService.recordUsage.mock.calls[0][1]).toMatchObject({
      input_tokens: 100,
      cache_read_input_tokens: 900,
    })
  })

  it('preserves multibyte content when the network splits every byte', async () => {
    const event = {
      candidates: [{ content: { parts: [{ text: '中文测试' }] } }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    }
    const wire = Buffer.from(`data: ${JSON.stringify(event)}\n\n`)
    const res = makeResponse()
    const req = makeRequest(res, { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] })
    req.params.modelName = 'gemini-test'
    req.path = '/v1beta/models/gemini-test:streamGenerateContent'
    axios.mockResolvedValue({
      status: 200,
      headers: {},
      data: Readable.from([...wire].map((byte) => Buffer.from([byte]))),
    })
    await handleStandardStreamGenerateContent(req, res)
    await res.completion
    const parser = new IncrementalSSEParser()
    expect(
      parser
        .feed(res.chunks.join(''))
        .filter((value) => value.type === 'data')
        .map((value) => value.data),
    ).toContainEqual(event)
    expect(res.chunks.join('')).not.toContain('\uFFFD')
  })
})

describe('Claude Console UTF-8 error stream', () => {
  const consoleResponse = () => {
    const res = makeResponse()
    res.req = makeRequest(res)
    res.writeHead = jest.fn(() => {
      res.headersSent = true
    })
    res.end = jest.fn((callback) => {
      res.writableEnded = true
      res.emit('finish')
      callback?.()
      res.finishResponse()
    })
    return res
  }
  const consoleEvents = () =>
    Readable.from(
      [
        'data: {"type":"message_start","message":{"model":"claude-test","usage":{"input_tokens":10}}}\n\n',
        'data: {"type":"message_delta","usage":{"output_tokens":4}}\n\n',
        'data: {"type":"message_stop"}\n\n',
      ],
      { highWaterMark: 1 },
    )
  const runConsole = (res, usageCallback) =>
    claudeConsoleRelayService._makeClaudeConsoleStreamRequest(
      { model: 'claude-test', messages: [], stream: true },
      { ...account, apiUrl: 'https://example.invalid', apiKey: 'fixture' },
      null,
      {},
      res,
      account.id,
      usageCallback,
    )

  it('pauses a Console stream for downstream drain and reports final usage once', async () => {
    const res = consoleResponse()
    const source = consoleEvents()
    axios.mockResolvedValue({ status: 200, headers: {}, data: source })
    const { write } = res
    res.write = jest.fn((chunk) => {
      write(chunk)
      return res.chunks.length > 1
    })
    const usageCallback = jest.fn()
    const completion = runConsole(res, usageCallback)
    await nextTick()
    expect(res.chunks).toHaveLength(1)
    expect(source.isPaused()).toBe(true)
    res.emit('drain')
    await completion
    expect(usageCallback).toHaveBeenCalledTimes(1)
    expect(usageCallback.mock.calls[0][0]).toMatchObject({ input_tokens: 10, output_tokens: 4 })
    expect(res.listenerCount('drain')).toBe(0)
    expect(res.listenerCount('close')).toBe(0)
  })

  it('continues Console usage collection after the blocked client disconnects', async () => {
    const res = consoleResponse()
    axios.mockResolvedValue({ status: 200, headers: {}, data: consoleEvents() })
    res.write.mockReturnValue(false)
    const usageCallback = jest.fn()
    const completion = runConsole(res, usageCallback)
    const rejected = expect(completion).rejects.toThrow('Client disconnected')
    await nextTick()
    res.destroyed = true
    res.emit('close')
    await rejected
    expect(usageCallback).toHaveBeenCalledTimes(1)
    expect(usageCallback.mock.calls[0][0].output_tokens).toBe(4)
    expect(res.listenerCount('drain')).toBe(0)
  })

  it('retains the complete Chinese error and context when every byte is a separate chunk', async () => {
    const message = '中文参数错误'
    const wire = Buffer.from(JSON.stringify({ error: { type: 'invalid_request_error', message } }))
    const res = makeResponse()
    res.writeHead = jest.fn((status) => {
      res.statusCode = status
      return res
    })
    const req = makeRequest(res, { model: 'claude-test', messages: [] })
    res.req = req
    axios.mockResolvedValue({
      status: 400,
      headers: {},
      data: Readable.from([...wire].map((byte) => Buffer.from([byte]))),
    })
    await claudeConsoleRelayService._makeClaudeConsoleStreamRequest(
      req.body,
      { id: 'console', apiUrl: 'https://example.invalid', apiKey: 'fixture' },
      null,
      {},
      res,
      'console',
      jest.fn(),
    )
    const parser = new IncrementalSSEParser()
    const errors = parser.feed(res.chunks.join('')).filter((event) => event.type === 'data')
    expect(errors[0].data.error.message).toContain(message)
    expect(res.chunks.join('')).not.toContain('\uFFFD')
  })
})

describe('Grok video reservation and settlement', () => {
  it('reserves the price calculation total after the customer rate', async () => {
    const reservation = await grokRelayService._reserveVideoCost({ id: 'key', dailyCostLimit: 10 }, 'grok-video', {
      duration: 6,
    })
    expect(reservation.amount).toBe(6.5)
    expect(reserveCost.mock.calls[0][2]).toBe(6.5)
  })

  it.each([true, false])('keeps the submitted promo during an asynchronous video poll (promo=%s)', async (active) => {
    const model = 'grok-video'
    const at = Date.parse('2026-12-15T12:00:00Z')
    const promo = { enabled: true, factor: '0.68', applyTo: 'user_only', endAt: new Date(at + 1).toISOString() }
    const snapshot = { at, promos: new Map(active ? [[model, promo]] : []) }
    const body = { model, duration: 6 }
    const reservation = await grokRelayService._reserveVideoCost({ id: 'key' }, model, body, snapshot)
    await grokRelayService._createVideoTask({
      apiKeyId: 'key',
      requestId: 'task',
      accountId: account.id,
      body,
      model,
      snapshot: reservation.snapshot,
    })
    const savedTask = videoDb.hset.mock.calls[0][1]
    const res = makeResponse()
    const req = makeRequest(res, {})
    req[PROMO_SNAPSHOT] = { at: at + 2, promos: new Map([[model, { ...promo, factor: '0.4', endAt: null }]]) }
    req._crsVideoSettlement = { ...savedTask, key: 'fixture-video:task', settlementOwner: 'owner' }
    await grokRelayService._handleNormalResponse(
      { status: 200, headers: {}, data: { video: { url: 'fixture', duration: 6 } } },
      res,
      account,
      req.apiKey,
      model,
      req,
      { endpointKind: 'video_status' },
    )
    const captured = apiKeyService.recordUsage.mock.calls[0][5][PROMO_SNAPSHOT]
    expect(captured.at).toBe(at)
    expect(modelPromoService.resolveDiscount(model, null, undefined, captured).userFactor).toBe(active ? 0.68 : 1)
  })

  it('leaves processing polls unclaimed and unbilled', async () => {
    expect(await grokRelayService._claimVideoSettlement('key', 'task', { status: 'processing' })).toBeNull()
    expect(videoDb.eval).not.toHaveBeenCalled()
  })

  it('captures submission without charging its estimate or a completed duplicate poll', async () => {
    const res = makeResponse()
    const req = makeRequest(res, { model: 'grok-video', duration: 6 })
    req._crsVideoTaskId = 'task'
    await grokRelayService._handleNormalResponse(
      { status: 200, headers: {}, data: { request_id: 'task', usage } },
      res,
      account,
      req.apiKey,
      'grok-video',
      req,
      { endpointKind: 'videos_generations' },
    )
    expect(apiKeyService.recordUsage).not.toHaveBeenCalled()
    const pollRes = makeResponse()
    const pollReq = makeRequest(pollRes, {})
    await grokRelayService._handleNormalResponse(
      { status: 200, headers: {}, data: { video: { url: 'fixture', duration: 3 }, usage } },
      pollRes,
      account,
      req.apiKey,
      'grok-video',
      pollReq,
      { endpointKind: 'video_status' },
    )
    expect(apiKeyService.recordUsage).not.toHaveBeenCalled()
  })

  it('retains billing inputs and the reservation when the completion ledger write fails', async () => {
    const res = makeResponse()
    const req = makeRequest(res, {})
    req._crsVideoSettlement = {
      requestId: 'task',
      key: 'fixture-video:task',
      settlementOwner: 'owner',
      model: 'grok-video',
      reservationId: 'reservation',
      billingUsage: '{"video_resolution":"720p","video_input_seconds":4}',
    }
    apiKeyService.recordUsage.mockRejectedValueOnce(new Error('ledger offline'))
    await grokRelayService._handleNormalResponse(
      { status: 200, headers: {}, data: { video: { url: 'fixture', duration: 3 } } },
      res,
      account,
      req.apiKey,
      'grok-video',
      req,
      { endpointKind: 'video_status' },
    )
    expect(apiKeyService.recordUsage.mock.calls[0][1]).toMatchObject({
      video_output_seconds: 3,
      video_input_seconds: 4,
      video_resolution: '720p',
    })
    expect(apiKeyService.recordUsage.mock.calls[0][5]).toMatchObject({
      throwOnBillingFailure: true,
      billingDedupTtl: 172800,
    })
    expect(videoDb.hset).not.toHaveBeenCalled()
    expect(releaseCostReservation).not.toHaveBeenCalled()
    expect(videoDb.eval.mock.calls.at(-1).slice(1)).toEqual([1, 'fixture-video:task', 'owner'])
  })
})

describe('Responses HTTP error cleanup', () => {
  it.each([false, true])(
    'collects HTML once with bounded memory and releases concurrency, protectionDisabled=%s',
    async (disabled) => {
      openaiResponsesAccountService.getAccount.mockResolvedValueOnce({
        ...account,
        disableAutoProtection: disabled,
        baseApi: 'https://fixture.invalid/v1',
        apiKey: 'fixture-secret',
        maxConcurrentTasks: '3',
      })
      const source = Readable.from([Buffer.from(`<html>${'x'.repeat(100000)}</html>`)])
      axios.mockResolvedValueOnce({
        status: 502,
        statusText: 'Bad Gateway',
        headers: { 'content-type': 'text/html' },
        data: source,
      })
      modules['../src/modules/relay/relay_upstream_protocol_guard.js'].isNonProtocolUpstreamBody.mockReturnValueOnce(
        true,
      )
      const res = makeResponse()
      const req = makeRequest(res)
      req.headers['session-id'] = 'fixture-session'
      await openaiResponsesRelayService.handleRequest(
        req,
        res,
        { ...account, disableAutoProtection: disabled },
        req.apiKey,
      )
      expect(res.statusCode).toBe(502)
      expect(source.destroyed).toBe(true)
      expect(markTempUnavailable).toHaveBeenCalledTimes(1)
      expect(Buffer.byteLength(markTempUnavailable.mock.calls[0][4].responseBody)).toBe(65536)
      expect(unifiedOpenAIScheduler._deleteSessionMapping).toHaveBeenCalledTimes(1)
      expect(logger.error).toHaveBeenCalledTimes(1)
      expect(logger.error.mock.calls[0]).toEqual([
        'OpenAI-Responses API error',
        expect.objectContaining({
          status: 502,
          requestId: 'fixture-request',
          accountId: account.id,
          contentType: 'text/html',
        }),
      ])
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain('<html>')
      expect(JSON.stringify(res.body)).not.toContain('<html>')
      const { redis: redisClient } = await import('../src/infra/redis.js')
      expect(redisClient.decrOpenaiResponsesAccountConcurrency).toHaveBeenCalledTimes(1)
      expect(source.listenerCount('data')).toBe(0)
    },
  )
  it.each([
    ['application/json', '{"error":{"message":"tool arguments are invalid","code":"invalid_tool_arguments"}}'],
    [
      'text/event-stream',
      'event: error\ndata:{"error":{"message":"tool arguments are invalid","code":"invalid_tool_arguments"}}\n\n',
    ],
    [
      'text/event-stream',
      '{"error":{"message":"input exceeds context window","type":"invalid_request_error","code":"context_length_exceeded","param":"input"}}',
    ],
    [
      undefined,
      'event: error\ndata: {"error":{"message":"input exceeds context window","type":"invalid_request_error","code":"context_length_exceeded","param":"input"}}\n\n',
    ],
  ])('preserves actionable %s errors even when content-type mismatches body', async (contentType, body) => {
    openaiResponsesAccountService.getAccount.mockResolvedValueOnce({
      ...account,
      baseApi: 'https://fixture.invalid/v1',
      apiKey: 'fixture-secret',
    })
    const source = Readable.from([Buffer.from(body)])
    const headers = contentType ? { 'content-type': contentType } : {}
    axios.mockResolvedValueOnce({ status: 400, headers, data: source })
    const res = makeResponse()
    const req = makeRequest(res)
    await openaiResponsesRelayService.handleRequest(req, res, account, req.apiKey)
    expect(res.statusCode).toBe(400)
    if (body.includes('context_length_exceeded')) {
      expect(res.body.error.code).toBe('context_length_exceeded')
      expect(res.body.error.param).toBe('input')
    } else {
      expect(res.body.error.message).toContain('tool arguments are invalid')
    }
    expect(source.destroyed).toBe(true)
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(markTempUnavailable).not.toHaveBeenCalled()
  })

  it('parses 429 stream errors for both JSON under text/event-stream and compact SSE frames', async () => {
    for (const [headers, payload, expectedReset] of [
      [{ 'content-type': 'text/event-stream' }, '{"error":{"message":"rate limit","resets_in_seconds":42}}', 42],
      [{}, 'event: error\ndata:{"error":{"message":"rate limit","resets_in_seconds":95}}\n\n', 95],
    ]) {
      openaiResponsesAccountService.getAccount.mockResolvedValueOnce({
        ...account,
        baseApi: 'https://fixture.invalid/v1',
        apiKey: 'fixture-secret',
      })
      const source = Readable.from([Buffer.from(payload)])
      axios.mockResolvedValueOnce({ status: 429, headers, data: source })
      const res = makeResponse()
      const req = makeRequest(res)
      req.body.stream = true
      await openaiResponsesRelayService.handleRequest(req, res, account, req.apiKey)
      expect(res.statusCode).toBe(429)
      expect(unifiedOpenAIScheduler.markAccountRateLimited).toHaveBeenLastCalledWith(
        account.id,
        'openai-responses',
        null,
        expectedReset,
      )
    }
  })
})
