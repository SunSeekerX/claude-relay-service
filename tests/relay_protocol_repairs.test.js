import { describe, expect, test } from '@jest/globals'
import fs from 'node:fs'
import vm from 'node:vm'
import { buildResponsesProviderRequest } from '../src/modules/relay/relay_responses_conversion.js'
import {
  convertClaudeRequestToResponses,
  convertResponsesRequestToClaude,
} from '../src/modules/relay/translator/relay_translator_claude_responses.js'
import { mergeClaudeMessageTurns } from '../src/modules/relay/relay_claude_message_turns.js'
import {
  getClaudeThinkingCapabilities,
  normalizeClaudeRequestForModel,
} from '../src/modules/relay/translator/relay_translator_thinking.js'
import { buildTokenUsagePayload, normalizeOpenAITokenUsage } from '../src/modules/relay/relay_request_detail_helper.js'
import { buildAzureOpenAIRequest, assertAzureModelAccess } from '../src/modules/relay/relay_azure_openai_request.js'
import { buildBillingAudit } from '../src/modules/pricing/pricing_billing_audit.js'
import { CodexToOpenAIConverter } from '../src/modules/relay/relay_codex_to_openai.js'
import { resolveResponsesConfiguration } from '../src/modules/relay/relay_responses_configuration.js'

const sourceMethod = (file, from, to, globals = {}) => {
  const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8')
  const start = source.indexOf(from)
  const end = source.indexOf(to, start + from.length)
  if (start < 0 || end < 0) {
    throw new Error('Fixture could not locate production method')
  }
  return new vm.Script(`({${source.slice(start, end)}})`).runInNewContext(globals)
}
const patch = sourceMethod(
  '../src/modules/relay/relay_claude_relay_service.js',
  '  _patchOrphanedToolUse(messages) {',
  '  // 处理请求体',
  {
    mergeClaudeMessageTurns,
    logger: { warn: () => {} },
  },
)._patchOrphanedToolUse

test('parallel PDF tool results retain call ownership, error markers and user text', () => {
  const result = convertClaudeRequestToResponses({
    messages: [{
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'read_a', content: [
          { type: 'document', title: 'a.pdf', source: { type: 'base64', media_type: 'application/pdf', data: 'YQ==' } },
        ] },
        { type: 'tool_result', tool_use_id: 'read_b', is_error: true, content: [
          { type: 'text', text: 'partial result' },
          { type: 'document', title: 'b.pdf', source: { type: 'url', url: 'https://example.invalid/b.pdf' } },
        ] },
        { type: 'text', text: 'Compare the two tool results' },
      ],
    }],
  })
  expect(result.input).toHaveLength(3)
  expect(result.input[0]).toMatchObject({ type: 'function_call_output', call_id: 'read_a', output: [
    { type: 'input_file', filename: 'a.pdf', file_data: 'data:application/pdf;base64,YQ==' },
  ] })
  expect(result.input[1]).toMatchObject({ call_id: 'read_b', output: [
    { type: 'input_text', text: '[tool_result is_error=true]' },
    { type: 'input_text', text: 'partial result' },
    { type: 'input_file', file_url: 'https://example.invalid/b.pdf' },
  ] })
  expect(result.input[2].content).toEqual([{ type: 'input_text', text: 'Compare the two tool results' }])
})

test.each(['claude-opus-5-6', 'global.anthropic.claude-sonnet-5-6'])(
  'normalizes adaptive-only settings for %s',
  (model) => {
    const request = normalizeClaudeRequestForModel({
      model,
      thinking: { type: 'enabled', budget_tokens: 32768 },
      temperature: 1,
      top_p: 0.8,
      top_k: 3,
      output_config: { format: { type: 'json_schema' } },
    })
    expect(request).toEqual({
      model,
      thinking: { type: 'adaptive' },
      output_config: { format: { type: 'json_schema' }, effort: 'xhigh' },
    })
    expect(normalizeClaudeRequestForModel({ model, thinking: { type: 'between_tools' } })).toMatchObject({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low' },
    })
  },
)

test.each([
  ['gemini-4-hydrogen', 'minimal', 'LOW'],
  ['gemini-4-neon', 'xhigh', 'XHIGH'],
  ['gemini-helium', 'minimal', 'MINIMAL'],
  ['gemini-helium', 'xhigh', 'XHIGH'],
  ['gemini-4-carbon', 'xhigh', 'HIGH'],
  ['gemini-3.1-pro-preview', 'minimal', 'LOW'],
])('maps %s effort %s to its supported level', (model, effort, level) => {
  const { request } = buildResponsesProviderRequest({ model, input: 'hi', reasoning: { effort } }, 'gemini')
  expect(request.generationConfig.thinkingConfig).toEqual({ thinkingLevel: level })
})

test('retains custom tool definitions, raw Unicode input and original call IDs across both Chat translations', () => {
  const converter = new CodexToOpenAIConverter()
  const name = `edit_${'long'.repeat(20)}`
  const input = 'raw + 你好'
  const format = { type: 'text' }
  const request = converter.buildRequestFromOpenAI({
    messages: [
      { role: 'assistant', tool_calls: [{ id: 'call-a', type: 'custom', custom: { name, input } }] },
      { role: 'tool', tool_call_id: 'call-a', content: 'ok' },
    ],
    tools: [{ type: 'custom', custom: { name, format } }],
    tool_choice: { type: 'custom', custom: { name } },
    max_completion_tokens: 55,
    response_format: { type: 'json_object' },
  })
  const short = request.tools[0].name
  expect(short).toHaveLength(64)
  expect(request).toMatchObject({
    text: { format: { type: 'json_object' } },
    max_output_tokens: 55,
    tools: [{ type: 'custom', name: short, format }],
    tool_choice: { type: 'custom', name: short },
    input: [
      { type: 'custom_tool_call', name: short, input, call_id: 'call-a' },
      { type: 'custom_tool_call_output', call_id: 'call-a', output: 'ok' },
    ],
  })
  const chat = converter.buildChatRequestFromResponses(request)
  expect(chat.messages[0].tool_calls[0]).toMatchObject({ id: 'call-a', type: 'custom', custom: { name: short, input } })
  expect(chat.messages[1]).toMatchObject({ role: 'tool', tool_call_id: 'call-a' })
  const converted = converter.convertResponse({ output: [request.input[0]] })
  expect(converted.choices[0].message.tool_calls[0].custom).toEqual({ name, input })
})

test.each([false, true])('interleaves custom and function tools and honors Chat include_usage=%s', (include) => {
  const converter = new CodexToOpenAIConverter()
  const state = converter.createStreamState(include)
  const events = [
    { type: 'response.created', response: { id: 'resp_1', created_at: 100 } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'custom_tool_call', id: 'ctc', call_id: 'tool', name: 'paste' },
    },
    {
      type: 'response.output_item.added',
      output_index: 1,
      item: { type: 'function_call', id: 'fc', call_id: 'func', name: 'read' },
    },
    { type: 'response.custom_tool_call_input.delta', item_id: 'ctc', delta: 'a' },
    { type: 'response.function_call_arguments.delta', item_id: 'fc', delta: '{}' },
    { type: 'response.custom_tool_call_input.done', item_id: 'ctc', input: 'abc' },
    { type: 'response.completed', response: { id: 'resp_1', usage: { input_tokens: 2, output_tokens: 3 } } },
  ]
  const chunks = events
    .flatMap((event) => converter.convertStreamChunk(event, 'gpt-test', state))
    .map((s) => JSON.parse(s.slice(6)))
  expect(chunks[0].choices[0].delta.tool_calls[0]).toMatchObject({
    id: 'tool',
    type: 'custom',
    custom: { name: 'paste' },
  })
  expect(chunks[2].choices[0].delta.tool_calls).toEqual([{ index: 0, custom: { input: 'a' } }])
  expect(chunks[3].choices[0].delta.tool_calls).toEqual([{ index: 1, function: { arguments: '{}' } }])
  expect(chunks[4].choices[0].delta.tool_calls).toEqual([{ index: 0, custom: { input: 'bc' } }])
  expect(chunks[5].choices[0].finish_reason).toBe('tool_calls')
  if (include) {
    expect(chunks.slice(0, -1).every((chunk) => chunk.usage === null)).toBe(true)
    expect(chunks.at(-1)).toMatchObject({
      id: 'resp_1',
      choices: [],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    })
  } else {
    expect(chunks).toHaveLength(6)
    expect(chunks.every((chunk) => !('usage' in chunk))).toBe(true)
  }
})

describe('parallel tool turns', () => {
  test('turn merging preserves the latest per-message effort and leaves the input history intact', () => {
    const messages = [
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'a', content: 'a' }],
        output_config: { effort: 'low' },
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'b', content: 'b' }],
        output_config: { effort: 'xhigh' },
      },
    ]
    const result = mergeClaudeMessageTurns(messages)
    expect(result[0].output_config.effort).toBe('xhigh')
    expect(result[0].content).toHaveLength(2)
    expect(messages[0].content).toHaveLength(1)
  })
  test.each([
    ['gateway', (body) => buildResponsesProviderRequest(body, 'claude').request],
    ['registry', convertResponsesRequestToClaude],
  ])('%s never synthesizes errors for complete parallel results', (_name, convert) => {
    const request = convert({
      model: 'claude-fable-5-2',
      input: [
        { type: 'function_call', call_id: 'a', name: 'read_a', arguments: '{}' },
        { type: 'function_call', call_id: 'b', name: 'read_b', arguments: '{}' },
        { type: 'function_call_output', call_id: 'a', output: 'ok a' },
        { type: 'function_call_output', call_id: 'b', output: 'ok b' },
      ],
    })
    const messages = patch(request.messages)
    expect(messages.map((message) => message.role)).toEqual(['assistant', 'user'])
    expect(messages[1].content.map((block) => block.tool_use_id)).toEqual(['a', 'b'])
    expect(messages[1].content.some((block) => block.is_error)).toBe(false)
  })
  test('real missing results still receive one synthetic error after combining the turn', () => {
    const messages = patch([
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'a' },
          { type: 'tool_use', id: 'b' },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'continue' }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b', content: 'ok' }] },
    ])
    expect(messages[1].content[0]).toMatchObject({ tool_use_id: 'a', is_error: true })
    expect(messages[1].content[1]).toMatchObject({ tool_use_id: 'b', content: 'ok' })
    expect(messages[1].content[2]).toMatchObject({ type: 'text', text: 'continue' })
  })
})

test('file-backed images fail explicitly and failed tool results retain their meaning', () => {
  expect(() =>
    convertClaudeRequestToResponses({
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'file', file_id: 'private-file' } }] }],
    }),
  ).toThrow(/image source/)
  const result = convertClaudeRequestToResponses({
    messages: [
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', is_error: true, content: 'exit 1' }] },
    ],
  })
  expect(result.input[0].output).toContain('is_error=true')
  expect(result.input[0].output).toContain('exit 1')
})

test('new models preserve requested effort before token budget clamping', () => {
  for (const effort of ['high', 'xhigh']) {
    const { request } = buildResponsesProviderRequest(
      { model: 'claude-fable-5-2', input: 'solve', reasoning: { effort } },
      'claude',
    )
    expect(request.thinking).toEqual({ type: 'adaptive' })
    expect(request.output_config.effort).toBe(effort)
  }
  expect(getClaudeThinkingCapabilities('claude-haiku-5-5')).toMatchObject({ adaptiveOnly: false, xhighEffort: true })
  expect(convertClaudeRequestToResponses({ output_config: { effort: 'xhigh' }, messages: [] }).reasoning.effort).toBe(
    'xhigh',
  )
})

test('Haiku 5.5 uses adaptive reasoning while retaining its supported disabled mode', () => {
  const { request } = buildResponsesProviderRequest(
    { model: 'claude-haiku-5-5', input: 'solve', reasoning: { effort: 'high' } },
    'claude',
  )
  expect(request.thinking).toEqual({ type: 'adaptive' })
  expect(request.output_config.effort).toBe('high')
  const disabled = { model: 'claude-haiku-5-5', thinking: { type: 'disabled' }, temperature: 1, top_p: 1, top_k: 1 }
  normalizeClaudeRequestForModel(disabled)
  expect(disabled.thinking.type).toBe('disabled')
  expect(disabled.temperature).toBeUndefined()
  const implicit = { model: 'claude-fable-5-2', temperature: 1, top_p: 1 }
  normalizeClaudeRequestForModel(implicit)
  expect(implicit.temperature).toBeUndefined()
  expect(implicit.top_p).toBeUndefined()
})

test('configuration updates change effective effort and inline audio reaches Gemini media parts', () => {
  const { request } = buildResponsesProviderRequest(
    {
      model: 'claude-fable-5-2',
      input: [
        { role: 'user', content: 'solve' },
        { type: 'configuration_update', reasoning: { effort: 'xhigh' } },
      ],
    },
    'claude',
  )
  expect(request.output_config.effort).toBe('xhigh')
  const gemini = buildResponsesProviderRequest(
    {
      model: 'gemini-3.8-pro',
      input: [{ role: 'user', content: [{ type: 'input_audio', audio_url: 'data:audio/wav;base64,AQID' }] }],
    },
    'gemini',
  ).request
  expect(gemini.contents[0].parts[0]).toEqual({ inlineData: { mimeType: 'audio/wav', data: 'AQID' } })
  expect(() =>
    buildResponsesProviderRequest(
      { input: [{ role: 'user', content: [{ type: 'input_audio', file_id: 'private' }] }] },
      'gemini',
    ),
  ).toThrow(/audio IDs/)
})

describe('Responses configuration updates', () => {
  const schema = {
    type: 'object',
    properties: { ok: { type: 'boolean' } },
    required: ['ok'],
    additionalProperties: false,
  }
  const format = { type: 'json_schema', name: 'result', strict: true, schema }
  const input = [
    { role: 'user', content: 'solve' },
    { type: 'configuration_update', text: { format } },
    { type: 'configuration_update', reasoning: { effort: 'high' } },
  ]

  test('resolves effort and format independently without rewriting the source history', () => {
    const source = {
      input,
      reasoning: { effort: 'low', summary: 'auto' },
      text: { format: { type: 'text' }, verbosity: 'low' },
    }
    const resolved = resolveResponsesConfiguration(source)
    expect(resolved.reasoning).toEqual({ effort: 'high', summary: 'auto' })
    expect(resolved.text).toEqual({ format, verbosity: 'low' })
    expect(resolved.input).toEqual([input[0]])
    expect(source.input).toHaveLength(3)
    expect(source.text.format).toEqual({ type: 'text' })
    expect(source.reasoning.effort).toBe('low')
  })

  test.each([
    ['gateway', (body) => buildResponsesProviderRequest(body, 'claude').request],
    ['registry', convertResponsesRequestToClaude],
  ])('%s preserves structured output together with the effective effort', (_name, convert) => {
    const request = convert({ model: 'claude-fable-5-2', input })
    expect(request.output_config).toEqual({ effort: 'high', format: { type: 'json_schema', schema } })
    expect(request.messages).toHaveLength(1)
  })

  test('format-only updates reach Gemini and Chat without requiring an effort', () => {
    const source = { model: 'gemini-3.8-pro', input: input.slice(0, 2) }
    expect(buildResponsesProviderRequest(source, 'gemini').request.generationConfig).toMatchObject({
      responseMimeType: 'application/json',
      responseJsonSchema: schema,
    })
    expect(new CodexToOpenAIConverter().buildChatRequestFromResponses(source).response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'result', strict: true, schema },
    })
  })

  test('combined updates and a later text reset keep the last effort but remove the old schema', () => {
    const source = {
      model: 'claude-fable-5-2',
      input: [
        input[0],
        { type: 'configuration_update', reasoning: { effort: 'xhigh' }, text: { format } },
        { type: 'configuration_update', text: { format: { type: 'text' } } },
      ],
    }
    expect(resolveResponsesConfiguration(source)).toMatchObject({
      reasoning: { effort: 'xhigh' },
      text: { format: { type: 'text' } },
    })
    expect(buildResponsesProviderRequest(source, 'claude').request.output_config).toEqual({ effort: 'xhigh' })
    expect(convertResponsesRequestToClaude(source).output_config).toEqual({ effort: 'xhigh' })
    expect(new CodexToOpenAIConverter().buildChatRequestFromResponses(source).response_format).toEqual({ type: 'text' })
  })

  test.each([
    { type: 'configuration_update' },
    { type: 'configuration_update', reasoning: { effort: '' } },
    { type: 'configuration_update', reasoning: { effort: 123 } },
    { type: 'configuration_update', text: { format: { type: 'invalid' } } },
  ])('rejects unsupported configuration updates explicitly: %j', (update) => {
    expect(() => resolveResponsesConfiguration({ input: [input[0], update] })).toThrow(
      expect.objectContaining({ statusCode: 400, code: 'unsupported_parameter' }),
    )
  })
})

test('Droid partitions OpenAI input exactly once and retains Anthropic additive caches', () => {
  const service = sourceMethod(
    '../src/modules/relay/relay_droid_relay_service.js',
    '  _normalizeUsageSnapshot(',
    '  /**\n   * 计算 usage',
    { buildTokenUsagePayload, normalizeOpenAITokenUsage },
  )
  const raw = {
    input_tokens: 10000,
    output_tokens: 100,
    input_tokens_details: { cached_tokens: 8000 },
    output_tokens_details: { reasoning_tokens: 20 },
  }
  expect(service._normalizeUsageSnapshot(raw, 'openai')).toMatchObject({
    input_tokens: 2000,
    cache_read_input_tokens: 8000,
    output_tokens: 100,
    reasoning_tokens: 20,
    reasoning_included_in_output: true,
    _upstreamUsage: { input_tokens: 10000 },
  })
  expect(
    service._normalizeUsageSnapshot(
      { input_tokens: 2000, output_tokens: 100, cache_read_input_tokens: 8000 },
      'anthropic',
    ),
  ).toMatchObject({ input_tokens: 2000, cache_read_input_tokens: 8000 })
})

test('Azure v1 and deployment modes use their own URL and authentication contracts', () => {
  const account = {
    azureEndpoint: 'https://resource.openai.azure.com/',
    deploymentName: 'deployment',
    apiKey: 'fixture',
  }
  expect(buildAzureOpenAIRequest(account, 'chat/completions', { model: 'azure/gpt-test' }).url).toContain(
    '/openai/deployments/deployment/chat/completions?api-version=',
  )
  const request = buildAzureOpenAIRequest({ ...account, apiMode: 'v1', authType: 'entra' }, 'responses', {
    model: 'gpt-test',
  })
  expect(request.url).toBe('https://resource.openai.azure.com/openai/v1/responses')
  expect(request.headers.Authorization).toBe('Bearer fixture')
  expect(request.body.model).toBe('deployment')
})

test('Azure checks both the public model and final deployment against key restrictions', () => {
  const key = { enableModelRestriction: true, restrictedModels: ['gpt-6-sol'] }
  expect(() => assertAzureModelAccess(key, 'azure/gpt-6-sol', { deploymentName: 'custom' })).toThrow(/not allowed/)
  expect(() => assertAzureModelAccess(key, 'gpt-4', { deploymentName: 'gpt-6-sol' })).toThrow(/not allowed/)
  expect(() => assertAzureModelAccess(key, 'gpt-4', { deploymentName: 'custom' })).not.toThrow()
})

test.each(['gemini-3.8-pro', 'gemini-2.5-pro'])('Claude tool images remain model-visible on %s', (model) => {
  const source = fs.readFileSync(
    new URL('../src/modules/relay/relay_anthropic_gemini_bridge_service.js', import.meta.url),
    'utf8',
  )
  const section = (name) => {
    const start = source.indexOf(`const ${name} =`)
    return source.slice(start, source.indexOf('/**', start))
  }
  const convert = new vm.Script(
    `${section('normalizeToolResultContent')}\n${section('convertAnthropicMessagesToGeminiContents')}\nconvertAnthropicMessagesToGeminiContents`,
  ).runInNewContext({ MAX_ANTIGRAVITY_TOOL_RESULT_CHARS: 200000 })
  const messages = [
    {
      role: 'user',
      content: ['a', 'b'].map((id) => ({
        type: 'tool_result',
        tool_use_id: id,
        content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } }],
      })),
    },
  ]
  for (const vendor of ['antigravity', 'gemini-cli']) {
    const [content] = convert(
      messages,
      new Map([
        ['a', 'screenshot'],
        ['b', 'screenshot'],
      ]),
      { vendor, model },
    )
    if (model.startsWith('gemini-3')) {
      expect(content.parts.map((part) => part.functionResponse.parts[0].inlineData.data)).toEqual(['AQID', 'AQID'])
    } else {
      expect(content.parts.slice(0, 2).map((part) => part.functionResponse.id)).toEqual(['a', 'b'])
      expect(content.parts.slice(2).map((part) => part.inlineData.data)).toEqual(['AQID', 'AQID'])
    }
  }
})

test.each([
  ['deployment', '2024-02-01', false],
  ['deployment', '2024-08-01-preview', false],
  ['deployment', '2024-09-01-preview', true],
  ['deployment', '2024-10-21', true],
  ['v1', '2024-02-01', true],
])('matches Azure Chat usage support for %s %s', (apiMode, apiVersion, enabled) => {
  const account = { azureEndpoint: 'https://fixture.invalid', deploymentName: 'd', apiMode, apiVersion }
  const input = { model: 'm', stream: true }
  const { body } = buildAzureOpenAIRequest(account, 'chat/completions', input)
  expect(body.stream_options).toEqual(enabled ? { include_usage: true } : undefined)
  expect(input.stream_options).toBeUndefined()
  expect(buildAzureOpenAIRequest(account, 'responses', input).body.stream_options).toBeUndefined()
})

test('Azure denies a Claude-only key before account selection', () => {
  const source = fs.readFileSync(new URL('../src/modules/relay/relay_azure_openai_routes.js', import.meta.url), 'utf8')
  const authorize = new vm.Script(
    `${source.slice(source.indexOf('const authorizeAzureOpenAI'), source.indexOf('// 支持的模型'))}\nauthorizeAzureOpenAI`,
  ).runInNewContext({
    apiKeyService: { hasPermission: (permissions, service) => permissions.includes(service) },
    buildGatewayClientError: ({ statusCode, code, message }) => ({
      statusCode,
      body: { error: { type: 'permission_error', code, message } },
    }),
  })
  let called = false
  const res = {
    status(code) {
      this.code = code
      return this
    },
    json(body) {
      this.body = body
    },
  }
  authorize({ apiKey: { permissions: ['claude'] } }, res, () => {
    called = true
  })
  expect(res.code).toBe(403)
  expect(called).toBe(false)
})

test('Azure hard gates apply to bound, shared and session candidates regardless of auto protection', async () => {
  const source = fs.readFileSync(
    new URL('../src/modules/account/account_azure_openai_service.js', import.meta.url),
    'utf8',
  )
  const start = source.indexOf('export const _isAccountAvailable')
  const end = source.indexOf('export const selectAvailableAccount', start)
  let account = {
    id: 'account',
    isActive: 'true',
    schedulable: 'true',
    supportedModels: ['gpt-test'],
    disableAutoProtection: 'true',
  }
  const available = new vm.Script(
    `${source.slice(start, end).replace('export ', '')}\n_isAccountAvailable`,
  ).runInNewContext({
    getAccount: async () => account,
    isSubscriptionExpired: (value) => value.expired,
    upstreamErrorHelper: { isTempUnavailable: async () => true },
  })
  expect(await available('account', 'azure-openai', 'gpt-test')).toBe(true)
  for (const change of [{ schedulable: 'false' }, { isActive: 'false' }, { expired: true }]) {
    const previous = account
    account = { ...account, ...change }
    expect(await available('account', 'azure-openai', 'gpt-test')).toBe(false)
    account = previous
  }
  expect(await available('account', 'azure-openai', 'other')).toBe(false)
})

test('Claude 1h unit price reaches the independent billing snapshot', () => {
  const source = fs.readFileSync(new URL('../src/modules/pricing/pricing_cost_calculator.js', import.meta.url), 'utf8')
  const start = source.indexOf('  static buildDetailedPricingResult(')
  const end = source.indexOf('  static buildLegacyCostResult(', start)
  const calculator = new vm.Script(`({${source.slice(start, end).replace('static ', '')}})`).runInNewContext()
  calculator.formatCost = String
  calculator.isOpenAIModel = () => false
  const result = calculator.buildDetailedPricingResult({}, 'claude-test', {
    pricing: { input: 3e-6, output: 15e-6, cacheCreate: 3.75e-6, cacheRead: 0.3e-6, ephemeral1h: 6e-6 },
    totalCost: 0,
  })
  const audit = buildBillingAudit({ model: 'claude-test', pricing: result.pricing })
  expect(audit.pricingSnapshot).toMatchObject({ cacheWrite: 3.75, cacheWrite1h: 6 })
})
