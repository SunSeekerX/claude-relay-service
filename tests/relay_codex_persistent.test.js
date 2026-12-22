import { jest, test, expect } from '@jest/globals'
import {
  CODEX_CLI_VERSION,
  CODEX_USER_AGENT,
  buildResponsesWebsocketUpstreamHeaders,
} from '../src/modules/relay/relay_codex_responses_ws.js'
import catalog from '../src/modules/pricing/pricing_codex_client_models.json' with { type: 'json' }
jest.unstable_mockModule('../src/common/logger.js', () => ({ logger: new Proxy({}, { get: () => jest.fn() }) }))
const { buildCodexModelsManifest, normalizeCodexEfforts } =
  await import('../src/modules/relay/relay_codex_models_manifest.js')
const { buildResponsesProviderRequest } = await import('../src/modules/relay/relay_responses_conversion.js')
const { extractRequestReasoningInfo } = await import('../src/modules/relay/relay_request_detail_helper.js')
const { convertClaudeRequestToResponses, convertResponsesRequestToClaude } =
  await import('../src/modules/relay/translator/relay_translator_claude_responses.js')
const { rejectResponsesBackground } = await import('../src/modules/relay/relay_responses_configuration.js')

const astra = 'gpt-6.3-astra'
test('the shared default client is compatible with every bundled model and keeps real client headers', () => {
  const version = CODEX_CLI_VERSION.split('.').map(Number)
  expect(CODEX_USER_AGENT).toBe('codex_cli_rs/0.177.3')
  for (const item of catalog.models) {
    if (!item.minimal_client_version) {
      continue
    }
    const minimum = item.minimal_client_version.split('.').map(Number)
    const differing = minimum.findIndex((value, i) => version[i] !== value)
    expect({ model: item.slug, compatible: differing < 0 || version[differing] > minimum[differing] }).toEqual({
      model: item.slug,
      compatible: true,
    })
  }
  const clientHeaders = { 'user-agent': 'custom-client/1.2.3', version: '1.2.3' }
  expect(buildResponsesWebsocketUpstreamHeaders({ clientHeaders })).toMatchObject(clientHeaders)
})
const input = [{ role: 'user', content: 'hello' }]
const update = (effort) => ({ type: 'configuration_update', reasoning: { effort } })
test('Codex catalog preserves the seven client choices without inventing wire efforts', () => {
  const ids = [astra, 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra']
  const { models } = buildCodexModelsManifest(ids)
  expect(models).toHaveLength(4)
  const entry = models.find((m) => m.slug === astra)
  expect(entry).toMatchObject({
    default_reasoning_level: 'medium',
    multi_agent_reasoning_effort: 'xhigh',
    input_modalities: ['text', 'image', 'audio'],
    supports_reasoning_effort_updates: true,
    use_responses_lite: false,
    context_window: 272000,
    max_context_window: 872000,
  })
  expect(entry.supported_reasoning_levels.map((m) => m.effort)).toEqual([
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
    'ultra',
    'persistent',
  ])
  for (const m of models) {
    expect(m.supported_reasoning_levels.map((i) => i.effort)).toContain('max')
  }
  expect(buildCodexModelsManifest([]).models).toEqual([])
  const body = {
    model: astra,
    reasoning: { effort: 'ultra', summary: 'auto' },
    input: [...input, update('persistent'), update('high'), update('ultra')],
  }
  normalizeCodexEfforts(body)
  expect(body.reasoning).toEqual({ effort: 'xhigh', summary: 'auto' })
  expect(body.input).toEqual([...input, update('disabled'), update('high'), update('xhigh')])
  expect(extractRequestReasoningInfo({ ...body, reasoning: { effort: 'medium' } })).toMatchObject({
    reasoningDisplay: 'xhigh',
    reasoningSource: 'configuration_update.reasoning.effort',
  })
})

test.each([
  ['claude-sonnet-5-5', 'xhigh'],
  ['claude-opus-5-5', 'high'],
  ['claude-opus-5-6', 'high'],
  ['claude-sonnet-5-6', 'high'],
  ['claude-haiku-5-5', 'high'],
  ['claude-opus-4-6', 'max'],
])('Persistent for %s advances one supported effort beyond the default', (model, effort) => {
  const top = { model, input, reasoning: { effort: 'disabled' } }
  const item = { model, input: [...input, update('high'), update('persistent')] }
  for (const b of [top, item]) {
    const req = buildResponsesProviderRequest(b, 'claude').request
    expect(req).toMatchObject({ thinking: { type: 'adaptive' }, output_config: { effort } })
    expect(convertResponsesRequestToClaude(b)).toMatchObject({
      thinking: { type: 'adaptive' },
      output_config: { effort },
    })
  }
})
test.each([
  ['gemini-3.1-pro-preview', 'HIGH'],
  ['gemini-3.1-flash-lite', 'LOW'],
  ['gemini-3.5-flash', 'HIGH'],
  ['gemini-3.5-flash-lite', 'LOW'],
  ['gemini-helium', 'XHIGH'],
  ['gemini-4-carbon', 'HIGH'],
  ['gemini-4-neon', 'XHIGH'],
  ['gemini-4-hydrogen', 'XHIGH'],
])('Persistent for %s respects the ceiling', (model, level) => {
  const { request } = buildResponsesProviderRequest({ model, input: [...input, update('disabled')] }, 'gemini')
  expect(request.generationConfig.thinkingConfig).toEqual({ thinkingLevel: level })
})
test('Claude running state is not turned into two final outputs', () => {
  const message = (status) => ({
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'a', status, content: 'ok' }],
  })
  expect(() => convertClaudeRequestToResponses({ messages: [message('running'), message(undefined)] })).toThrow(
    expect.objectContaining({ statusCode: 400 }),
  )
  expect(convertClaudeRequestToResponses({ messages: [message(undefined)] }).input).toEqual([
    { type: 'function_call_output', call_id: 'a', output: 'ok' },
  ])
})
test('Gemini parallel calls stay in one model turn and pair reversed results by ID', () => {
  const calls = ['a', 'b'].map((id) => ({ type: 'function_call', call_id: id, name: 'read', arguments: '{}' }))
  calls[0].encrypted_content = `crs:gemini:v1:${Buffer.from('signature').toString('base64url')}`
  const outputs = ['b', 'a'].map((id) => ({ type: 'function_call_output', call_id: id, output: `result-${id}` }))
  const { request } = buildResponsesProviderRequest(
    { model: 'gemini-3.1-pro', input: input.concat(calls, outputs) },
    'gemini',
  )
  expect(request.contents.map((c) => c.role)).toEqual(['user', 'model', 'user'])
  expect(request.contents[1].parts[0].thoughtSignature).toBe('signature')
  expect(request.contents[1].parts[1].thoughtSignature).toBeUndefined()
  expect(request.contents[2].parts.map((p) => [p.functionResponse.id, p.functionResponse.response.output])).toEqual([
    ['a', 'result-a'],
    ['b', 'result-b'],
  ])
  expect(() =>
    buildResponsesProviderRequest({ model: 'gemini-3.1-pro', input: input.concat(calls, outputs[0]) }, 'gemini'),
  ).toThrow('Parallel Gemini tool results')
})
test('background true is rejected while normal requests are admitted', () => {
  expect(() => rejectResponsesBackground({ background: true })).toThrow(
    expect.objectContaining({ statusCode: 400, param: 'background' }),
  )
  expect(() => rejectResponsesBackground({ background: false })).not.toThrow()
  expect(() => rejectResponsesBackground({ stream: true })).not.toThrow()
})

test('native and HTTP-bridged WebSockets normalize top-level and update efforts', async () => {
  const { rewriteClientWsTextForUpstream, buildHttpResponsesBodyFromWsMessage } =
    await import('../src/modules/relay/relay_codex_responses_ws_bridge.js')
  const frame = {
    type: 'response.create',
    model: astra,
    reasoning: { effort: 'persistent' },
    input: [...input, update('ultra')],
  }
  const native = JSON.parse(rewriteClientWsTextForUpstream(JSON.stringify(frame)))
  const converted = buildHttpResponsesBodyFromWsMessage(frame, {})
  for (const body of [native, converted]) {
    expect(body.reasoning.effort).toBe('disabled')
    expect(body.input.at(-1).reasoning.effort).toBe('xhigh')
  }
  const inherited = { type: 'response.append', stream_id: 's', reasoning: { effort: 'ultra' } }
  expect(JSON.parse(rewriteClientWsTextForUpstream(JSON.stringify(inherited), () => astra)).reasoning.effort).toBe(
    'xhigh',
  )
  expect(() => buildHttpResponsesBodyFromWsMessage({ ...frame, background: true }, {})).toThrow('Background')
})
