import { describe, expect, test } from '@jest/globals'
import { cloneJsonValue, parseLosslessJson } from '../src/common/lossless_json.js'
import { ClaudeStreamState } from '../src/modules/relay/relay_claude_stream_state.js'
import {
  ProviderResponsesState,
  buildResponsesProviderRequest,
} from '../src/modules/relay/relay_responses_conversion.js'
import { GeminiToOpenAIConverter } from '../src/modules/relay/relay_gemini_to_openai.js'
import { openaiToClaude } from '../src/modules/relay/relay_openai_to_claude.js'
import {
  buildTokenUsagePayload,
  mergeGeminiUsage,
  isThinkingAlreadyInOutput,
} from '../src/modules/relay/relay_request_detail_helper.js'
import { projectUpstreamUsage } from '../src/modules/pricing/pricing_billing_audit.js'
import { convertResponsesRequestToClaude } from '../src/modules/relay/translator/relay_translator_claude_responses.js'
import { sanitizeClaudeBodyFallbacksClone } from '../src/modules/relay/translator/relay_translator_body_sanitize.js'
import {
  createInteractionStreamState,
  generateContentToInteractionEvents,
} from '../src/modules/relay/relay_interactions_protocol.js'

const adapter = { restoreItem: (item) => item, restoreEvent: (event) => [event] }
const measured = {
  promptTokenCount: 13,
  cachedContentTokenCount: 3,
  candidatesTokenCount: 4,
  thoughtsTokenCount: 1,
  totalTokenCount: 18,
}

describe('Gemini cumulative usage snapshots', () => {
  test.each([
    undefined,
    null,
    {},
    [],
    { promptTokenCount: null },
    { totalTokenCount: 'bad' },
    { trafficType: 'ON_DEMAND' },
  ])('ignores placeholder %j', (placeholder) => {
    expect(mergeGeminiUsage(measured, placeholder)).toBe(measured)
    expect(mergeGeminiUsage(null, placeholder)).toBeNull()
    const state = new ProviderResponsesState('gemini', 'gemini-test', adapter)
    state.updateUsage(measured)
    state.updateUsage(placeholder)
    expect(state.usage).toMatchObject({ input_tokens: 13, output_tokens: 5, total_tokens: 18 })
  })
  test('merges partial snapshots, retaining cache, accepting explicit zero and recalculating stale totals', () => {
    const next = mergeGeminiUsage(measured, { candidatesTokenCount: 0, thoughtsTokenCount: 0, promptTokenCount: null })
    expect(next).toEqual({ ...measured, candidatesTokenCount: 0, thoughtsTokenCount: 0, totalTokenCount: 13 })
    expect(measured.candidatesTokenCount).toBe(4)
    const state = new ProviderResponsesState('gemini', 'gemini-test', adapter)
    state.updateUsage(measured)
    state.updateUsage({ candidatesTokenCount: 0, thoughtsTokenCount: 0 })
    expect(state.usage).toMatchObject({ input_tokens: 13, output_tokens: 0, total_tokens: 13 })

    // 显式上报 totalTokenCount 时仍尊重上游值
    const explicitTotal = mergeGeminiUsage(measured, { candidatesTokenCount: 5, totalTokenCount: 25 })
    expect(explicitTotal.totalTokenCount).toBe(25)
  })

  test('recalculates total_tokens consistently across Chat, Interactions and Responses after partial candidate update', () => {
    const partial = { candidatesTokenCount: 5 }
    expect(mergeGeminiUsage(measured, partial)).toMatchObject({
      promptTokenCount: 13,
      cachedContentTokenCount: 3,
      candidatesTokenCount: 5,
      thoughtsTokenCount: 1,
      totalTokenCount: 19,
    })

    const converter = new GeminiToOpenAIConverter()
    const chatState = converter.createStreamState()
    converter.convertStreamEvent({ usageMetadata: measured }, 'gemini-test', chatState)
    const terminal = converter.convertStreamEvent(
      { candidates: [{ finishReason: 'STOP' }], usageMetadata: partial },
      'gemini-test',
      chatState,
    )
    expect(JSON.parse(terminal.slice(6)).usage).toMatchObject({
      prompt_tokens: 13,
      completion_tokens: 6,
      total_tokens: 19,
    })

    const interaction = createInteractionStreamState({ model: 'gemini-test' })
    generateContentToInteractionEvents({ usageMetadata: measured }, interaction)
    const events = generateContentToInteractionEvents(
      { candidates: [{ finishReason: 'STOP', content: { parts: [] } }], usageMetadata: partial },
      interaction,
    )
    const completed = events.find((event) => event.event_type === 'interaction.completed')
    expect(completed.interaction.usage).toMatchObject({
      total_input_tokens: 13,
      total_output_tokens: 5,
      total_thought_tokens: 1,
      total_cached_tokens: 3,
      total_tokens: 19,
    })

    const responsesState = new ProviderResponsesState('gemini', 'gemini-test', adapter)
    responsesState.updateUsage(measured)
    responsesState.updateUsage(partial)
    expect(responsesState.usage).toMatchObject({ input_tokens: 13, output_tokens: 6, total_tokens: 19 })
  })

  test('respects explicit upstream totalTokenCount consistently across Chat, Interactions and Responses', () => {
    const totalOnly = { totalTokenCount: 23 }
    expect(mergeGeminiUsage(null, totalOnly)).toEqual({ totalTokenCount: 23 })

    const converter = new GeminiToOpenAIConverter()
    const chatState = converter.createStreamState()
    const chatTerminal = converter.convertStreamEvent(
      { candidates: [{ finishReason: 'STOP' }], usageMetadata: totalOnly },
      'gemini-test',
      chatState,
    )
    expect(JSON.parse(chatTerminal.slice(6)).usage.total_tokens).toBe(23)

    const interaction = createInteractionStreamState({ model: 'gemini-test' })
    const interactionEvents = generateContentToInteractionEvents(
      { candidates: [{ finishReason: 'STOP', content: { parts: [] } }], usageMetadata: totalOnly },
      interaction,
    )
    const completed = interactionEvents.find((event) => event.event_type === 'interaction.completed')
    expect(completed.interaction.usage.total_tokens).toBe(23)

    const responsesTotalOnly = new ProviderResponsesState('gemini', 'gemini-test', adapter)
    responsesTotalOnly.updateUsage(totalOnly)
    expect(responsesTotalOnly.usage).toMatchObject({ input_tokens: 0, output_tokens: 0, total_tokens: 23 })

    const responsesExplicitOverride = new ProviderResponsesState('gemini', 'gemini-test', adapter)
    responsesExplicitOverride.updateUsage(measured)
    responsesExplicitOverride.updateUsage({ candidatesTokenCount: 5, totalTokenCount: 25 })
    expect(responsesExplicitOverride.usage).toMatchObject({ input_tokens: 13, output_tokens: 6, total_tokens: 25 })
  })
  test('Chat and Interactions keep measured usage after an empty trailer', () => {
    const converter = new GeminiToOpenAIConverter()
    const state = converter.createStreamState()
    converter.convertStreamEvent({ usageMetadata: measured }, 'gemini-test', state)
    expect(converter.convertStreamEvent({ usageMetadata: {} }, 'gemini-test', state)).toBe('')
    const terminal = converter.convertStreamEvent(
      { candidates: [{ finishReason: 'STOP' }], usageMetadata: {} },
      'gemini-test',
      state,
    )
    expect(JSON.parse(terminal.slice(6)).usage).toMatchObject({
      prompt_tokens: 13,
      completion_tokens: 5,
      total_tokens: 18,
    })
    const interaction = createInteractionStreamState({ model: 'gemini-test' })
    generateContentToInteractionEvents({ usageMetadata: measured }, interaction)
    generateContentToInteractionEvents({ usageMetadata: {} }, interaction)
    const events = generateContentToInteractionEvents(
      { candidates: [{ finishReason: 'STOP', content: { parts: [] } }] },
      interaction,
    )
    expect(JSON.stringify(events)).toContain('"total_tokens":18')
  })
})

describe('Claude thinking is a subset of output', () => {
  const raw = { input_tokens: 13, output_tokens: 8, output_tokens_details: { thinking_tokens: 6 } }
  test('retains the official detail in stream state, settlement and billing evidence', () => {
    const state = new ClaudeStreamState()
    state.observe({ type: 'message_start', message: { usage: { input_tokens: 13 } } })
    state.observe({ type: 'message_delta', usage: raw })
    state.observe({ type: 'message_delta', usage: { output_tokens: 8, output_tokens_details: {} } })
    const usage = state.getUsage()
    expect(usage).toMatchObject(raw)
    const payload = buildTokenUsagePayload({ inputTokens: 13, outputTokens: 8, rawUsage: usage })
    expect(payload).toMatchObject({ output_tokens: 8, reasoning_tokens: 6, reasoning_included_in_output: true })
    expect(isThinkingAlreadyInOutput(payload)).toBe(true)
    expect(projectUpstreamUsage(usage)).toEqual(raw)
    usage.output_tokens_details.thinking_tokens = 90
    expect(state.getUsage().output_tokens_details.thinking_tokens).toBe(6)
    state.observe({ type: 'message_delta', usage: { output_tokens: 8, output_tokens_details: { thinking_tokens: 0 } } })
    expect(state.getUsage().output_tokens_details.thinking_tokens).toBe(0)
  })
  test('maps into Responses and Chat reasoning details without increasing totals', () => {
    const state = new ProviderResponsesState('claude', 'claude-test', adapter)
    state.updateUsage(raw)
    state.updateUsage({ output_tokens: 8 })
    expect(state.usage).toMatchObject({
      output_tokens: 8,
      total_tokens: 21,
      output_tokens_details: { reasoning_tokens: 6 },
    })
    expect(openaiToClaude._convertUsage(raw)).toMatchObject({
      completion_tokens: 8,
      total_tokens: 21,
      completion_tokens_details: { reasoning_tokens: 6 },
    })
    const stream = {}
    openaiToClaude._convertStreamEvent(
      { type: 'message_start', message: { usage: raw } },
      'claude-test',
      'fixture-session',
      stream,
    )
    const chunk = openaiToClaude._convertStreamEvent(
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 8 } },
      'claude-test',
      'fixture-session',
      stream,
    )
    expect(chunk.usage).toMatchObject({
      completion_tokens: 8,
      total_tokens: 21,
      completion_tokens_details: { reasoning_tokens: 6 },
    })
  })
})

describe('tool argument number fidelity', () => {
  const argumentsText =
    '{"id":9007199254740993,"negative":-9007199254740993,"nested":[1.234567890123456789,1e400,-0],"safe":42,"text":"9007199254740993"}'
  const body = {
    model: 'claude-opus-4-5',
    input: [
      { type: 'function_call', call_id: 'lookup-1', name: 'lookup', arguments: argumentsText },
      { type: 'function_call_output', call_id: 'lookup-1', output: 'ok' },
    ],
  }
  test.each([
    ['registry', convertResponsesRequestToClaude],
    ['gateway', (request) => buildResponsesProviderRequest(request, 'claude').request],
  ])('%s preserves exact numeric values through sanitation and cloning', (_label, convert) => {
    const converted = cloneJsonValue(sanitizeClaudeBodyFallbacksClone(convert(body)))
    const call = converted.messages.flatMap((message) => message.content).find((block) => block.type === 'tool_use')
    expect(JSON.stringify(call.input)).toBe(argumentsText)
    expect(call.input.safe).toBe(42)
    expect(call.input.text).toBe('9007199254740993')
  })
  test('Gemini gateway preserves numeric arguments across intermediate Chat serialization', () => {
    const converted = buildResponsesProviderRequest({ ...body, model: 'gemini-test' }, 'gemini').request
    const call = converted.contents.flatMap((content) => content.parts).find((part) => part.functionCall)
    expect(JSON.stringify(call.functionCall.args)).toBe(argumentsText)
  })
  test('raw primitive numbers cannot masquerade as tool argument objects', () => {
    expect(() =>
      buildResponsesProviderRequest(
        { ...body, input: [{ ...body.input[0], arguments: '9007199254740993' }] },
        'claude',
      ),
    ).toThrow('JSON object')
  })
  test('cloning does not turn an own __proto__ key into prototype mutation', () => {
    const value = cloneJsonValue(parseLosslessJson('{"__proto__":{"id":9007199254740993}}'))
    expect(Object.hasOwn(value, '__proto__')).toBe(true)
    expect(JSON.stringify(value)).toBe('{"__proto__":{"id":9007199254740993}}')
    expect({}.id).toBeUndefined()
  })
})
