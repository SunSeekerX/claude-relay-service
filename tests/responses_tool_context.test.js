import { describe, expect, test, jest } from '@jest/globals'
import { Readable } from 'node:stream'
import {
  normalizeNamedToolNotifications,
  sendResponsesWithToolRecovery,
} from '../src/modules/relay/relay_responses_tool_context.js'
import { repairResponsesToolCallsInBody } from '../src/modules/relay/relay_codex_responses_ws_tool_repair.js'
import { CodexToOpenAIConverter } from '../src/modules/relay/relay_codex_to_openai.js'
import { buildResponsesProviderRequest } from '../src/modules/relay/relay_responses_conversion.js'

const notice = {
  type: 'function_call_output',
  name: 'notifications',
  namespace: 'slack',
  output: [
    { type: 'input_text', text: '' },
    { type: 'input_image', image_url: 'data:image/png;base64,YQ==' },
  ],
}
const rejection = { error: { message: 'function_call_output requires call_id on HTTP requests' } }

describe('native tool context and notification compatibility', () => {
  test('WS preparation preserves unpaired notices and never invents call IDs', () => {
    const body = { input: [notice, { type: 'function_call', id: 'fc_item', name: 'read', arguments: '{}' }] }
    const result = repairResponsesToolCallsInBody(body)
    expect(result.input).toHaveLength(2)
    expect(result.input[0]).toEqual(notice)
    expect(result.input[1]).not.toHaveProperty('call_id')
    expect(body.input[1]).not.toHaveProperty('call_id')
  })
  test('strict provider conversion preserves named notification text, origin and media', () => {
    const body = { model: 'fixture', input: [notice] }
    const normalized = normalizeNamedToolNotifications(body)
    expect(normalized.body.input[0].content.slice(1)).toEqual(notice.output)
    expect(normalized.body.input[0].content[0].text).toContain('"namespace":"slack"')
    const chat = new CodexToOpenAIConverter().buildChatRequestFromResponses(body)
    expect(chat.messages[0].role).toBe('user')
    expect(JSON.stringify(chat)).toContain('data:image/png;base64,YQ==')
    const claude = buildResponsesProviderRequest(body, 'claude').request
    expect(claude.messages[0].role).toBe('user')
    expect(claude.messages[0].content).toContainEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'YQ==' },
    })
    expect(body.input[0]).toEqual(notice)
    const gemini = buildResponsesProviderRequest(body, 'gemini').request
    expect(JSON.stringify(gemini)).toContain('slack')
    expect(JSON.stringify(gemini)).toContain('YQ==')
  })
  test('anonymous receipts fail clearly in strict bridges instead of acquiring fake IDs', () => {
    const body = { model: 'fixture', input: [{ type: 'function_call_output', output: 'keep this result' }] }
    expect(() => buildResponsesProviderRequest(body, 'claude')).toThrow('original call_id')
    expect(() => new CodexToOpenAIConverter().buildChatRequestFromResponses(body)).toThrow('original call_id')
    expect(repairResponsesToolCallsInBody(body).input[0].output).toBe('keep this result')
  })
  test.each([false, true])(
    'HTTP recovery sends the native shape first and retries once (stream=%s)',
    async (stream) => {
      const body = {
        previous_response_id: 'resp_keep',
        input: [notice, { type: 'function_call_output', call_id: 'call_real', output: '' }],
      }
      const original = structuredClone(body)
      const final = { status: 200, data: 'success' }
      const send = jest
        .fn()
        .mockResolvedValueOnce({ status: 400, data: stream ? Readable.from([JSON.stringify(rejection)]) : rejection })
        .mockResolvedValueOnce(final)
      expect(await sendResponsesWithToolRecovery({ body, send, timeoutMs: 1000 })).toBe(final)
      expect(send).toHaveBeenCalledTimes(2)
      expect(send.mock.calls[0][0]).toEqual(original)
      expect(send.mock.calls[1][0].input[0].type).toBe('message')
      expect(send.mock.calls[1][0].input[1]).toEqual(original.input[1])
      expect(send.mock.calls[1][0].previous_response_id).toBe('resp_keep')
      expect(body).toEqual(original)
    },
  )
  test('a repeated rejection stops after one repair; explicit no-retry sends only once', async () => {
    const body = { input: [notice] }
    const send = jest.fn(async () => ({ status: 400, data: rejection }))
    expect((await sendResponsesWithToolRecovery({ body, send, timeoutMs: 1000 })).status).toBe(400)
    expect(send).toHaveBeenCalledTimes(2)
    const forbidden = jest.fn(async () => ({ status: 400, headers: { 'x-should-retry': 'false' }, data: rejection }))
    await sendResponsesWithToolRecovery({ body, send: forbidden, timeoutMs: 1000 })
    expect(forbidden).toHaveBeenCalledTimes(1)
  })
  test('unrelated streamed errors remain readable and native successes remain untouched', async () => {
    const body = { input: [notice] }
    const raw = JSON.stringify({ error: { message: 'quota exhausted' } })
    const send = jest.fn(async () => ({ status: 400, data: Readable.from([raw]) }))
    const response = await sendResponsesWithToolRecovery({ body, send, timeoutMs: 1000 })
    let text = ''
    for await (const chunk of response.data) {
      text += chunk
    }
    expect(text).toBe(raw)
    expect(send).toHaveBeenCalledTimes(1)
    const native = jest.fn(async () => ({ status: 200, data: 'ok' }))
    await sendResponsesWithToolRecovery({ body, send: native, timeoutMs: 1000 })
    expect(native.mock.calls[0][0]).toBe(body)
  })
  test('client disconnect and expired budget stop before another model request', async () => {
    for (const condition of [{ isClientGone: () => true, timeoutMs: 1000 }, { timeoutMs: 0 }]) {
      const send = jest.fn(async () => ({ status: 400, data: rejection }))
      await sendResponsesWithToolRecovery({ body: { input: [notice] }, send, ...condition })
      expect(send).toHaveBeenCalledTimes(1)
    }
  })
})
