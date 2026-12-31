import { jest } from '@jest/globals'
import { PassThrough } from 'node:stream'
import { repairResponsesToolCallsInBody } from '../src/modules/relay/relay_codex_responses_ws_tool_repair.js'
const post = jest.fn()
const recordUsage = jest.fn().mockResolvedValue({ ratedCost: 1 })
const captureRequestDetail = jest.fn().mockResolvedValue({ captured: true })
const captureUnmeteredRequest = jest.fn()
const release = jest.fn()
const keyData = { id: 'fixture-key' }
const endpoint = { sendText: jest.fn() }
const accept = jest.fn(() => endpoint)
const mocks = {
  axios: { default: { post } },
  '../src/common/gateway_ws_endpoint.js': {
    acceptWebSocketEndpoint: accept,
    encodeWsClientText: jest.fn(),
    encodeWsClientPong: jest.fn(),
    encodeWsClientClose: jest.fn(),
  },
  '../src/modules/relay/relay_pricing_admission.js': { admitHttpModel: jest.fn() },
  '../src/modules/proxy/proxy_resolver.js': { proxyResolver: { resolveAgent: () => ({}), report: jest.fn() } },
  '../config/config.js': { config: {} },
  '../config/env.js': { env: {} },
  '../src/common/logger.js': { logger: new Proxy({}, { get: () => jest.fn() }) },
  '../src/infra/redis.js': { redis: {} },
  '../src/modules/account/account_openai_service.js': { getAccount: async () => ({}), isTokenExpired: () => false },
  '../src/modules/relay/relay_unified_openai_scheduler.js': {
    unifiedOpenAIScheduler: {
      assertAccountForWebSocket: jest.fn(),
      selectAccountForApiKey: async () => ({ accountType: 'openai', accountId: 'a', accessToken: 'fixture' }),
    },
  },
  '../src/modules/apikey/apikey_service.js': { apiKeyService: { recordUsage } },
  '../src/modules/relay/relay_request_detail_service.js': {
    requestDetailService: { captureRequestDetail, captureUnmeteredRequest },
  },
  '../src/common/gateway_ws_api_key_auth.js': {
    validateWsApiKey: async () => ({ ok: true, keyData }),
    acquireWsTurnConcurrency: async () => ({ ok: true, release }),
  }
}
for (const [name, exports] of Object.entries(mocks)) {
  jest.unstable_mockModule(name, () => exports)
}
const { createHttpBridgeLanes, handleResponsesWebSocketHttpBridge, saveBridgeLaneHistory } =
  await import('../src/modules/relay/relay_codex_responses_ws_bridge.js')

const { opsBuffer } = await import('../src/modules/relay/relay_ops_metrics.js')

describe('HTTP bridge WebSocket lanes', () => {
  it('evicts the previous replay snapshot when the same lane exceeds the history limit', async () => {
    const sendText = jest.fn()
    const run = jest.fn(async (body, state) => {
      const output = state.lastResponseId ? [{ text: 'x'.repeat(16 * 1024 * 1024) }] : []
      saveBridgeLaneHistory(state, output.length ? 'large' : 'first', body, output)
    })
    const lanes = createHttpBridgeLanes({ run, sendText })
    const create = (previous) =>
      lanes.processText(JSON.stringify({ type: 'response.create', model: 'gpt-test', previous_response_id: previous }))
    await create()
    await create('first')
    await create('first')
    expect(run).toHaveBeenCalledTimes(2)
    expect(JSON.parse(sendText.mock.calls[0][0]).error.code).toBe('previous_response_not_found')
  })

  it('lets reverse-provider lanes resolve a persisted parent outside the current connection', async () => {
    const run = jest.fn(async () => {})
    const sendText = jest.fn()
    const lanes = createHttpBridgeLanes({
      run,
      sendText,
      allowExternalPreviousResponse: true,
      buildBody: (message, state) => ({ ...message, externalAllowed: state.allowExternalPreviousResponse }),
    })
    await lanes.processText(
      JSON.stringify({ type: 'response.create', model: 'claude-test', previous_response_id: 'resp_stored', input: [] }),
    )
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ previous_response_id: 'resp_stored', externalAllowed: true }),
      expect.any(Object),
      expect.any(Function),
      expect.objectContaining({ startedAt: expect.any(Number) }),
    )
    expect(sendText).not.toHaveBeenCalled()
  })
  it('preserves the client tier outside of the aliased upstream payload', async () => {
    const run = jest.fn()
    const lanes = createHttpBridgeLanes({ run, sendText: jest.fn() })
    await lanes.processText(
      JSON.stringify({ type: 'response.create', model: 'gpt-test', service_tier: 'fast', input: [] }),
    )
    expect(run.mock.calls[0][0].service_tier).toBe('priority')
    expect(run.mock.calls[0][3].requestedServiceTier).toBe('fast')
  })
  it('runs separate lanes concurrently and queues each lane in order', async () => {
    const started = []
    const gates = new Map()
    const run = jest.fn((body) => {
      const id = body.input[0].content
      started.push(id)
      return new Promise((resolve) => gates.set(id, resolve))
    })
    const lanes = createHttpBridgeLanes({ run, sendText: jest.fn() })
    const create = (lane, content) =>
      lanes.processText(
        JSON.stringify({
          type: 'response.create',
          stream_id: lane,
          model: 'gpt-test',
          input: [{ role: 'user', content }]
        })
      )
    const a1 = create('a', 'a1')
    const a2 = create('a', 'a2')
    const b1 = create('b', 'b1')
    await Promise.resolve()
    expect(started).toEqual(['a1', 'b1'])
    gates.get('a1')()
    await a1
    await Promise.resolve()
    expect(started).toEqual(['a1', 'b1', 'a2'])
    gates.get('b1')()
    gates.get('a2')()
    await Promise.all([a2, b1, lanes.drain()])
    expect(run.mock.calls.every(([body]) => body.stream_id === undefined)).toBe(true)
  })

  it('keeps upstream failures isolated per turn and never bills them', async () => {
    jest.clearAllMocks()
    post
      .mockResolvedValueOnce({
        status: 400,
        headers: { 'x-request-id': 'first-turn' },
        data: { error: { code: 'invalid_request_error', message: 'invalid input' } },
      })
      .mockRejectedValueOnce(new Error('upstream closed Bearer private-credential'))
    const closed = Promise.withResolvers()
    await handleResponsesWebSocketHttpBridge({ url: '/openai/v1/responses', headers: {} }, {}, null, {
      apiKeyData: keyData,
      releaseAuth: closed.resolve,
    })
    const { onTextMessage, onClose } = accept.mock.calls[0][3]
    const request = JSON.stringify({ type: 'response.create', model: 'gpt-test', input: [] })
    onTextMessage(request)
    onTextMessage(request)
    await new Promise((resolve) => setImmediate(resolve))
    onClose()
    await closed.promise
    const [[http], [network]] = captureRequestDetail.mock.calls
    expect(http).toMatchObject({ statusCode: 400, upstreamRequestId: 'first-turn', accountId: 'a', stream: true })
    expect(network).toMatchObject({ statusCode: 502, apiKeyId: keyData.id, model: 'gpt-test', accountId: 'a' })
    expect(network.requestId).not.toBe(http.requestId)
    expect(network.upstreamRequestId).toBeUndefined()
    expect(network.errorMessage).not.toContain('private-credential')
    expect(post).toHaveBeenCalledTimes(2)
    expect(release).toHaveBeenCalledTimes(2)
    expect(recordUsage).not.toHaveBeenCalled()
  })

  it('records a plain client disconnect after output as 499 in both views', async () => {
    jest.clearAllMocks()
    opsBuffer.drain()
    const stream = new PassThrough()
    post.mockResolvedValueOnce({ status: 200, headers: {}, data: stream })
    const closed = Promise.withResolvers()
    await handleResponsesWebSocketHttpBridge({ url: '/openai/v1/responses', headers: {} }, {}, null, {
      apiKeyData: keyData,
      releaseAuth: closed.resolve,
    })
    const { onTextMessage, onClose } = accept.mock.calls[0][3]
    onTextMessage(JSON.stringify({ type: 'response.create', model: 'gpt-test', input: [] }))
    stream.write('data: {"type":"response.output_text.delta","delta":"partial"}\n\n')
    await new Promise((resolve) => setImmediate(resolve))
    onClose()
    stream.end()
    await closed.promise
    expect(post.mock.calls[0][2].signal.aborted).toBe(true)
    const [[request, detail]] = captureUnmeteredRequest.mock.calls
    expect(request.firstTokenMs).toBeGreaterThanOrEqual(0)
    expect(detail.result).toMatchObject({ statusCode: 499, errorCode: 'client_disconnected' })
    expect(opsBuffer.drain().feeds.samples).toMatchObject([
      { status: 499, outcome: 'cancelled', unmeteredFailure: false },
    ])
    expect(recordUsage).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])(
    'acknowledges an interrupt immediately and settles the drained usage once, close=%s',
    async (close) => {
      jest.clearAllMocks()
      const stream = new PassThrough()
      post.mockResolvedValueOnce({ status: 200, headers: { 'x-request-id': 'up-http' }, data: stream })
      const closed = Promise.withResolvers()
      await handleResponsesWebSocketHttpBridge({ url: '/openai/v1/responses', headers: {} }, {}, null, {
        apiKeyData: keyData,
        releaseAuth: closed.resolve,
      })
      const { onTextMessage, onClose } = accept.mock.calls[0][3]
      const send = (body) => onTextMessage(JSON.stringify(body))
      const replies = () => endpoint.sendText.mock.calls.map(([text]) => JSON.parse(text))
      const frame = (event) => `data: ${JSON.stringify(event)}\n\n`
      send({ type: 'response.create', stream_id: 'a', model: 'gpt-test', input: [], max_output_tokens: 42 })
      stream.write(frame({ type: 'response.created', sequence_number: 0, response: { id: 'resp_a' } }))
      stream.write(frame({ type: 'response.output_text.delta', sequence_number: 1, delta: 'partial' }))
      await new Promise((resolve) => setImmediate(resolve))
      const command = { type: 'response.interrupt', mode: 'discard_partial_items', response_id: 'resp_a' }
      send({ ...command, stream_id: 'b' })
      expect(replies().at(-1).type).toBe('response.interrupt.failed')
      send(command)
      expect(replies().slice(-2)).toMatchObject([
        { type: 'response.interrupt.accepted', response_id: 'resp_a', stream_id: 'a' },
        {
          type: 'response.incomplete',
          stream_id: 'a',
          sequence_number: 2,
          response: { id: 'resp_a', status: 'incomplete', output: [], incomplete_details: { reason: 'interrupted' } },
        },
      ])
      expect(recordUsage).not.toHaveBeenCalled()
      expect(release).not.toHaveBeenCalled()
      expect(post.mock.calls[0][1].max_output_tokens).toBe(42)
      const delivered = replies().length
      if (close) {
        onClose()
      } else {
        send({ type: 'response.append', stream_id: 'a', model: 'gpt-test', input: [] })
      }
      expect(post.mock.calls[0][2].signal.aborted).toBe(false)
      stream.write(frame({ type: 'response.output_text.delta', delta: 'do not send' }))
      stream.end(
        frame({
          type: 'response.completed',
          response: {
            id: 'resp_a',
            output: [{ type: 'message', content: 'discarded' }],
            usage: { input_tokens: 7, output_tokens: 11 },
          },
        }),
      )
      if (!close) {
        await new Promise((resolve) => setImmediate(resolve))
        expect(replies().at(-1)).toMatchObject({ type: 'error', status: 400 })
        onClose()
      }
      await closed.promise
      expect(replies()).toHaveLength(delivered + (close ? 0 : 1))
      expect(post).toHaveBeenCalledTimes(1)
      expect(recordUsage).toHaveBeenCalledTimes(1)
      expect(recordUsage.mock.calls[0][1]).toMatchObject({ input_tokens: 7, output_tokens: 11 })
      expect(recordUsage.mock.calls[0][6]).toMatchObject({
        clientInterrupted: true,
        protocolTerminal: 'response.completed',
        upstreamRequestId: 'up-http',
        upstreamResponseId: 'resp_a',
      })
      expect(release).toHaveBeenCalledTimes(1)
    },
  )

  it('forks the latest response context without mutating the source lane and tags outputs', async () => {
    const bodies = []
    const output = []
    const lanes = createHttpBridgeLanes({
      sendText: (text) => output.push(JSON.parse(text)),
      run: async (body, state, sendText) => {
        bodies.push(body)
        state.lastResponseId = `response-${bodies.length}`
        state.inputItems = [...body.input, { role: 'assistant', content: 'answer' }]
        state.model = body.model
        state.lastRequestBody = { ...body }
        sendText(
          JSON.stringify({ type: 'response.completed', response: { id: state.lastResponseId } })
        )
      }
    })
    const create = (event) =>
      lanes.processText(JSON.stringify({ type: 'response.create', model: 'gpt-test', ...event }))
    await create({ stream_id: 'source', input: [{ role: 'user', content: 'original' }] })
    await create({
      stream_id: 'fork',
      previous_response_id: 'response-1',
      input: [{ role: 'user', content: 'forked' }]
    })
    await create({
      stream_id: 'source',
      previous_response_id: 'response-1',
      input: [{ role: 'user', content: 'continued' }]
    })
    expect(bodies[1].input.map((item) => item.content)).toEqual(['original', 'answer', 'forked'])
    expect(bodies[2].input.map((item) => item.content)).toEqual(['original', 'answer', 'continued'])
    expect(output.map((event) => event.stream_id)).toEqual(['source', 'fork', 'source'])
  })

  it('requires native transport for real mid-turn steering', async () => {
    const run = jest.fn()
    const sendText = jest.fn()
    const lanes = createHttpBridgeLanes({ run, sendText })
    await lanes.processText(
      JSON.stringify({ type: 'response.steer', previous_response_id: 'response', input: [] })
    )
    expect(run).not.toHaveBeenCalled()
    expect(JSON.parse(sendText.mock.calls[0][0])).toMatchObject({
      type: 'error',
      status: 400,
      error: { code: 'steering_not_supported' }
    })
  })

  it('blocks later queued turns after a critical billing failure', async () => {
    const run = jest.fn().mockRejectedValue(
      Object.assign(new Error('billing unavailable'), {
        statusCode: 503,
        code: 'billing_unavailable'
      })
    )
    const sendText = jest.fn()
    const lanes = createHttpBridgeLanes({ run, sendText })
    await lanes.processText(
      JSON.stringify({ type: 'response.create', model: 'gpt-test', input: [] })
    )
    await lanes.processText(
      JSON.stringify({ type: 'response.create', model: 'gpt-test', input: [] })
    )
    expect(run).toHaveBeenCalledTimes(1)
    expect(JSON.parse(sendText.mock.calls.at(-1)[0]).status).toBe(503)
  })

  it('keeps image and file content arrays in valid function outputs', () => {
    const output = [
      { type: 'input_image', image_url: 'data:image/png;base64,YQ==' },
      { type: 'input_file', file_data: 'data:application/pdf;base64,YQ==' }
    ]
    const body = repairResponsesToolCallsInBody({
      input: [
        { type: 'function_call', call_id: 'call', name: 'inspect', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call', output }
      ]
    })
    expect(body.input[1].output).toEqual(output)
    expect(Array.isArray(body.input[1].output)).toBe(true)
  })
})
