import { jest, expect, test } from '@jest/globals'
import https from 'node:https'
import { EventEmitter } from 'node:events'
import { Readable, Writable } from 'node:stream'
import { IncrementalSSEParser } from '../src/modules/relay/relay_sse_parser.js'
import { droidRelayService as service } from '../src/modules/relay/relay_droid_relay_service.js'
import { requestDetailService } from '../src/modules/relay/relay_request_detail_service.js'

afterEach(() => jest.restoreAllMocks())

test.each([
  ['comm', true, null],
  ['openai', true, null],
  ['anthropic', true, null],
  ['openai', false, null],
  ['openai', false, { type: 'error', code: 'rate_limit_exceeded', message: 'Slow down' }],
])(
  'Droid %s reads fragmented native SSE once and preserves its real terminal (complete=%s)',
  async (dialect, complete, failure) => {
    let events
    if (dialect === 'anthropic') {
      events = [
        { type: 'message_start', message: { usage: { input_tokens: 2, cache_read_input_tokens: 8 } } },
        { type: 'message_delta', usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ]
    } else if (dialect === 'openai') {
      events = [
        { type: 'response.created', response: { model: 'test' } },
        {
          type: 'response.completed',
          response: {
            model: 'test',
            service_tier: 'priority',
            usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 8 }, output_tokens: 1 },
          },
        },
      ]
    } else {
      events = [
        { choices: [{ delta: { content: '你好' }, finish_reason: null }] },
        {
          usage: { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 8 }, completion_tokens: 1 },
          choices: [{ finish_reason: 'stop' }],
        },
      ]
    }
    if (!complete) {
      events.pop()
    }
    const wire = Buffer.from(events.map((event) => `data:${JSON.stringify(event)}\r\n\r\n`).join(''))
    const input = failure ? Buffer.concat([wire, Buffer.from(`data: ${JSON.stringify(failure)}\n\n`)]) : wire
    const upstream = Readable.from([...input].map((byte) => Buffer.from([byte])))
    upstream.statusCode = 200
    upstream.complete = true
    jest.spyOn(https, 'request').mockImplementation((_options, accept) => {
      const request = new EventEmitter()
      request.end = () => queueMicrotask(() => accept(upstream))
      request.destroy = () => {}
      return request
    })
    const record = jest.spyOn(service, '_recordUsage').mockResolvedValue({})
    const unmetered = jest.spyOn(requestDetailService, 'captureUnmeteredRequest').mockResolvedValue()
    jest.spyOn(service, '_applyRateLimitTracking').mockResolvedValue()
    const chunks = []
    const target = new Writable({
      write(chunk, _encoding, done) {
        chunks.push(Buffer.from(chunk))
        done()
      },
    })
    target.setHeader = () => {}
    const result = await service._handleStreamRequest(
      'https://fixture.invalid',
      {},
      {},
      null,
      {},
      target,
      { id: 'account' },
      { id: 'key' },
      {
        model: 'test',
        stream_options: { include_usage: true },
        ...(dialect !== 'anthropic' ? { service_tier: 'priority' } : {}),
      },
      dialect,
    )
    expect(result.statusCode).toBe(failure ? 429 : complete ? 200 : 502)
    if (failure) {
      const terminal = Buffer.concat(chunks).subarray(wire.length).toString()
      const [event] = new IncrementalSSEParser().feed(terminal)
      expect(event.data.type).toBe('response.failed')
      expect(event.data.response.error.code).toBe(failure.code)
      expect(event.data.response.error.message).toContain(' / ')
    }
    expect(record).toHaveBeenCalledTimes(complete ? 1 : 0)
    expect(unmetered).toHaveBeenCalledTimes(complete ? 0 : 1)
    expect(Buffer.concat(chunks).subarray(0, wire.length).equals(wire)).toBe(true)
    if (dialect === 'openai' && complete) {
      expect(record.mock.calls[0][3]._upstreamUsage.input_tokens).toBe(10)
      expect(record.mock.calls[0][4].serviceTier).toBe('priority')
    }
  },
)

test('requests native Chat usage without including the proxy system prompt in the original client input', () => {
  const body = {
    stream: true,
    messages: [{ role: 'system', content: 'client' }],
    stream_options: { include_usage: false },
  }
  const outbound = service._processRequestBody(body, 'comm', { streamRequested: true })
  expect(outbound.stream_options.include_usage).toBe(true)
  expect(body.stream_options.include_usage).toBe(false)
  expect(body.messages[0].content).toBe('client')
})
