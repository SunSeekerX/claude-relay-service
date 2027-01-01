import { describe, expect, it, jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import { registerCustomRedisCommands } from '../src/infra/redis.js'
import { ClaudeStreamState } from '../src/modules/relay/relay_claude_stream_state.js'
import { releaseLargeRequestBody } from '../src/modules/relay/relay_openai_response.js'
import { createSseKeepalive } from '../src/common/stream_helper.js'
import {
  isOpenAIAccountBoundOrEncryptedError,
  buildOpenAISelfContainedRetryBody,
} from '../src/modules/relay/relay_openai_account_bound_history.js'
import { resolveResponsesConfiguration } from '../src/modules/relay/relay_responses_configuration.js'
import { stripThoughtPartsPreserveSignatures } from '../src/modules/relay/translator/relay_translator_gemini_signature.js'
import {
  isGrokCompactV2Request,
  buildGrokCompactV2RequestBody,
  buildGrokCompactResponseObject,
  buildGrokCompactSseFrames,
  convertGrokCompactInputs,
  isChatBridgeEligible,
  normalizeToolsForResponses,
} from '../src/modules/relay/relay_grok_protocol.js'
import { createRequestResourceBudget } from '../src/infra/middleware_request_resources.js'
import { RedisLua } from '../src/infra/redis_lua.js'
import { saveBridgeLaneHistory } from '../src/modules/relay/relay_codex_responses_ws_bridge.js'
import { updateRateLimitCounters } from '../src/modules/relay/relay_rate_limit_helper.js'
import { redis } from '../src/infra/redis.js'
import {
  parseAntigravityRetryDelayMs,
  classifyAntigravityError,
} from '../src/modules/relay/relay_antigravity_retry.js'
import {
  getAntigravityModelMetadata,
  mapAntigravityUpstreamModel,
} from '../src/modules/relay/relay_antigravity_model.js'
import { normalizeClaudeCodeToolUsesInMessages } from '../src/modules/relay/relay_claude_code_tool_schemas.js'
import {
  cacheSignature,
  getCachedSignature,
  clearSignatureCache,
  getCacheStats,
  MAX_SESSIONS,
} from '../src/common/signature_cache.js'
import { createGroupHoldGuard } from '../src/modules/account/account_group_policy.js'
import { ClaudeCodeValidator } from '../src/common/validator_client_claude_code_validator.js'

describe('v2.0.43 audit fixes & enhancements', () => {
  it('pre-registers all custom Redis Lua commands with exact key counts', () => {
    const defined = new Map()
    const fakeClient = {
      defineCommand: (name, def) => {
        defined.set(name, def)
        fakeClient[name] = jest.fn()
      },
    }
    registerCustomRedisCommands(fakeClient)
    expect(defined.get('crsCostIncrementTotal')?.numberOfKeys).toBe(4)
    expect(defined.get('crsRateLimitCheckAndIncr')?.numberOfKeys).toBe(4)
    expect(defined.get('crsRateLimitIncrCounters')?.numberOfKeys).toBe(3)
    expect(defined.get('crsConcurrencyIncr')?.numberOfKeys).toBe(1)
    expect(defined.get('touchApiKeyLastUsed')?.numberOfKeys).toBe(2)
    expect(defined.size).toBe(11)
  })

  it('createGroupHoldGuard does not release when admission did not acquire a new hold', async () => {
    const holdTarget = {
      groupCostHoldGroupId: 'grp-1',
      groupCostHoldMeta: { groupId: 'grp-1', holdId: 'hold-A' },
    }
    const guard = createGroupHoldGuard('grp-1', holdTarget)
    // 模拟请求 B 被拒或复用已有 hold（acquired=false）
    guard.bindFromResult({ acquired: false, reused: true, holdId: 'hold-A' })
    await guard.release()
    expect(holdTarget.groupCostHoldGroupId).toBe('grp-1')
    expect(holdTarget.groupCostHoldMeta?.holdId).toBe('hold-A')
  })

  it('releaseLargeRequestBody drops multi-MB input while keeping scalar metadata', () => {
    const req = {
      body: {
        model: 'gpt-6.3-astra',
        stream: true,
        service_tier: 'priority',
        n: 2,
        stream_options: { include_usage: true },
        input: [{ role: 'user', content: 'x'.repeat(10000) }],
      },
      rawBody: Buffer.alloc(1024),
    }
    releaseLargeRequestBody(req)
    expect(req.rawBody).toBeNull()
    expect(req.body.input).toBeUndefined()
    expect(req.body).toEqual({
      model: 'gpt-6.3-astra',
      stream: true,
      service_tier: 'priority',
      n: 2,
      stream_options: { include_usage: true },
    })

    const chatReq = { body: { model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] } }
    releaseLargeRequestBody(chatReq, { keepForChatEstimate: true })
    expect(chatReq.body.messages).toHaveLength(1)
  })

  it('ClaudeStreamState.getObservedUsage retains message_start input & cache tokens on early disconnect', () => {
    const state = new ClaudeStreamState({ model: 'claude-sonnet-5-6' })
    state.observe({
      type: 'message_start',
      message: {
        id: 'msg_1',
        model: 'claude-sonnet-5-6',
        usage: {
          input_tokens: 12000,
          cache_creation_input_tokens: 5000,
          cache_read_input_tokens: 8000,
          cache_creation: { ephemeral_5m_input_tokens: 5000, ephemeral_1h_input_tokens: 0 },
        },
      },
    })
    expect(state.getUsage()).toBeNull()
    expect(state.getObservedUsage()).toMatchObject({
      input_tokens: 12000,
      cache_creation_input_tokens: 5000,
      cache_read_input_tokens: 8000,
    })
  })

  it('createSseKeepalive writes comments only after headersSent and stops cleanly', async () => {
    jest.useFakeTimers()
    try {
      const res = new EventEmitter()
      res.headersSent = false
      res.destroyed = false
      res.writableEnded = false
      res.write = jest.fn(() => true)
      const ka = createSseKeepalive(res, 100)
      jest.advanceTimersByTime(150)
      expect(res.write).not.toHaveBeenCalled()
      ka.stop()

      const res2 = new EventEmitter()
      res2.headersSent = true
      res2.destroyed = false
      res2.writableEnded = false
      res2.write = jest.fn(() => true)
      const ka2 = createSseKeepalive(res2, 100)
      jest.advanceTimersByTime(250)
      expect(res2.write).toHaveBeenCalledWith(': keep-alive\n\n')
      const countBeforeStop = res2.write.mock.calls.length
      ka2.stop()
      jest.advanceTimersByTime(500)
      expect(res2.write).toHaveBeenCalledTimes(countBeforeStop)
    } finally {
      jest.useRealTimers()
    }
  })

  it('account-bound history helper strips encrypted items/ids and refuses strong account refs', () => {
    expect(
      isOpenAIAccountBoundOrEncryptedError(400, {
        error: { message: 'This request contains account-bound history or file references' },
      }),
    ).toBe(true)
    expect(
      isOpenAIAccountBoundOrEncryptedError(400, { error: { code: 'invalid_encrypted_content' } }),
    ).toBe(true)

    const retry = buildOpenAISelfContainedRetryBody({
      model: 'gpt-6.3-astra',
      input: [
        { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc_blob' },
        { type: 'message', id: 'msg_1', role: 'user', content: 'hello' },
        { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read', arguments: '{}' },
      ],
    })
    expect(retry.input).toEqual([
      { type: 'message', role: 'user', content: 'hello' },
      { type: 'function_call', call_id: 'call_1', name: 'read', arguments: '{}' },
    ])

    const blocked = buildOpenAISelfContainedRetryBody({
      model: 'gpt-6.3-astra',
      previous_response_id: 'resp_prev',
      input: [{ type: 'reasoning', encrypted_content: 'enc' }],
    })
    expect(blocked).toBeNull()
  })

  it('resolveResponsesConfiguration allows custom non-empty string effort while preserving json_schema', () => {
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } } }
    const resolved = resolveResponsesConfiguration({
      input: [
        { role: 'user', content: 'hi' },
        { type: 'configuration_update', text: { format: { type: 'json_schema', name: 'r', schema } } },
        { type: 'configuration_update', reasoning: { effort: '  custom_tier  ' } },
      ],
    })
    expect(resolved.reasoning.effort).toBe('custom_tier')
    expect(resolved.text.format.type).toBe('json_schema')
  })

  it('Gemini signature cleaner isolates server tool calls and only injects bypass on first parallel functionCall', () => {
    const contents = [
      {
        role: 'model',
        parts: [
          { toolCall: { name: 'google_search' }, thoughtSignature: 'server_sig_1234567890123456789012345678901234567890123456' },
          { functionCall: { name: 'fn_a', args: {} } },
          { functionCall: { name: 'fn_b', args: {} } },
        ],
      },
    ]
    const cleaned = stripThoughtPartsPreserveSignatures(contents, { syntheticSignature: 'skip_thought_signature_validator' })
    const fnParts = cleaned[0].parts.filter((p) => p.functionCall)
    expect(fnParts).toHaveLength(2)
    expect(fnParts[0].thoughtSignature).toBe('skip_thought_signature_validator')
    expect(fnParts[1].thoughtSignature).toBeUndefined()
  })

  it('Grok remote_compaction_v2 converts request, extracts summary, and builds single compaction SSE frames', () => {
    const body = {
      model: 'grok-4.6',
      tools: [{ type: 'function', name: 'bash', parameters: {} }],
      input: [
        { type: 'message', role: 'user', content: 'Fix the bug' },
        { type: 'compaction_trigger' },
      ],
    }
    expect(isGrokCompactV2Request({ path: '/v1/responses' }, body)).toBe(true)
    const built = buildGrokCompactV2RequestBody(body)
    expect(built.stream).toBe(false)
    expect(built.tool_choice).toBe('none')
    expect(built.input.some((i) => i.type === 'compaction_trigger')).toBe(false)

    const compactObj = buildGrokCompactResponseObject(
      {
        id: 'resp_1',
        status: 'completed',
        model: 'grok-4.6',
        output: [
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '<summary>Done A, next B</summary>' }] },
        ],
        usage: { input_tokens: 100, output_tokens: 20 },
      },
      'grok-4.6',
    )
    expect(compactObj.output).toHaveLength(1)
    expect(compactObj.output[0].type).toBe('compaction')
    expect(compactObj.output[0].summary[0].text).toBe('Done A, next B')

    const frames = buildGrokCompactSseFrames(compactObj)
    expect(frames).toHaveLength(4)
    expect(frames[0]).toContain('event: response.created')
    expect(frames[3]).toContain('event: response.completed')

    expect(buildGrokCompactResponseObject({ status: 'failed', output: [] }, 'grok-4.6')).toBeNull()
    expect(isChatBridgeEligible({ model: 'grok-4.6', reasoning_effort: 'high', messages: [{ role: 'user', content: 'hi' }] }).ok).toBe(true)
    expect(normalizeToolsForResponses([{ type: 'code_interpreter' }, { type: 'mcp', server_label: 'x' }])).toHaveLength(2)
  })

  it('Antigravity retry classifies quota/capacity/validation errors and parses quotaResetDelay', () => {
    const quotaBody = {
      error: {
        status: 'RESOURCE_EXHAUSTED',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'QUOTA_EXHAUSTED', metadata: { quotaResetDelay: '1m30s' } }],
      },
    }
    expect(parseAntigravityRetryDelayMs({ data: quotaBody, headers: {} })).toBe(90000)
    expect(classifyAntigravityError(429, quotaBody)).toMatchObject({
      kind: 'QUOTA_EXHAUSTED',
      retryable: false,
      resetDelayMs: 90000,
    })
    expect(classifyAntigravityError(429, { error: { message: 'MODEL_CAPACITY_EXHAUSTED' } })).toMatchObject({
      kind: 'MODEL_CAPACITY_EXHAUSTED',
      retryable: true,
    })
    expect(classifyAntigravityError(403, { error: { message: 'VALIDATION_REQUIRED' } })).toMatchObject({
      kind: 'VALIDATION_REQUIRED',
      retryable: false,
    })
    expect(getAntigravityModelMetadata('gemini-4-neon')).toBeTruthy()
    expect(mapAntigravityUpstreamModel('claude-opus-5-5')).toBeTruthy()
  })

  it('normalizeClaudeCodeToolUsesInMessages uses copy-on-write for untouched messages', () => {
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }]
    expect(normalizeClaudeCodeToolUsesInMessages(messages)).toBe(messages)
  })

  it('signature_cache bounds outer session count with LRUCache', () => {
    clearSignatureCache()
    const sig = 's'.repeat(64)
    cacheSignature('sess-1', 'thought-a', sig)
    expect(getCachedSignature('sess-1', 'thought-a')).toBe(sig)
    expect(getCacheStats()).toEqual({ sessionCount: 1, totalEntries: 1 })
    expect(MAX_SESSIONS).toBe(2000)
    clearSignatureCache()
  })

  it('recognizes Claude Code background session state classifier prompt', () => {
    const bgPrompt =
      'A user kicked off a Claude Code agent to do a coding task and walked away. ' +
      'THE FOUR STATES THE HARD BOUNDARIES OTHER DISAMBIGUATION: "output.result" ' +
      'x'.repeat(8100)
    expect(ClaudeCodeValidator.isClaudeCodeBackgroundStatePrompt([{ type: 'text', text: bgPrompt }])).toBe(true)
  })

  it('P0 #2: groupPolicy Lua scripts forbid empty expectedHoldId from deleting an owned hold', () => {
    expect(RedisLua.groupPolicy.settle).toContain("if expectedHoldId ~= '' and redis.call('TYPE', holdKey).ok == 'hash' then")
    expect(RedisLua.groupPolicy.release).toContain("if expectedHoldId == '' then")
    expect(RedisLua.groupPolicy.acquire).not.toContain("if redis.call('EXISTS', holdKey) == 1 then")
  })

  it('P0 #3: request resource budget refuses to reserve capacity if client already disconnected', () => {
    const budget = createRequestResourceBudget({
      maxRequests: 10,
      maxBodyBytes: 60 * 1024 * 1024,
      maxInflightBodyBytes: 256 * 1024 * 1024,
    })
    const req = { method: 'POST', headers: { 'content-length': String(50 * 1024 * 1024) }, aborted: false }
    const res = new EventEmitter()
    res.destroyed = true
    const next = jest.fn()
    budget.middleware(req, res, next)
    expect(next).not.toHaveBeenCalled()
    expect(budget.status().activeRequests).toBe(0)
    expect(budget.status().activeBodyBytes).toBe(0)
  })

  it('P1 #8: updateRateLimitCounters respects 0-multiplier free group ratedCost=0 without falling back to realCost', async () => {
    const evalMock = jest.fn(async () => 1)
    const origGetClient = redis.getClient
    redis.getClient = () => ({ eval: evalMock })
    try {
      const result = await updateRateLimitCounters(
        {
          windowStartKey: 'rl:start:k1',
          windowStart: 123456,
          tokenCountKey: 'rl:tok:k1',
          costCountKey: 'rl:cost:k1',
        },
        { inputTokens: 1000, outputTokens: 200 },
        'gpt-6.3-astra',
        'k1',
        'openai',
        { realCost: 5.0, ratedCost: 0 },
      )
      expect(result.ratedCost).toBe(0)
      expect(result.totalCost).toBe(5.0)
      expect(evalMock).toHaveBeenCalledTimes(1)
      expect(evalMock.mock.calls[0][7]).toBe('0')
    } finally {
      redis.getClient = origGetClient
    }
  })

  it('P1 #10: saveBridgeLaneHistory clears replay state above 16MiB instead of silently truncating, and strips input from lastRequestBody', () => {
    const state = { lastResponseId: null, inputItems: [], lastRequestBody: null, model: null }
    const ok = saveBridgeLaneHistory(
      state,
      'resp_ok',
      { model: 'gpt-6.3-astra', instructions: 'sys', input: [{ role: 'user', content: 'hi' }, { type: 'compaction_trigger' }] },
      [{ type: 'message', role: 'assistant', content: 'hello' }],
    )
    expect(ok).toBe(true)
    expect(state.lastResponseId).toBe('resp_ok')
    expect(state.inputItems).toHaveLength(2)
    expect(state.lastRequestBody.input).toBeUndefined()
    expect(state.lastRequestBody.instructions).toBe('sys')

    const huge = saveBridgeLaneHistory(
      state,
      'resp_huge',
      { model: 'gpt-6.3-astra', input: [{ role: 'user', content: 'a'.repeat(17 * 1024 * 1024) }] },
      [],
    )
    expect(huge).toBe(false)
    expect(state.lastResponseId).toBeNull()
    expect(state.inputItems).toEqual([])
  })

  it('P1 #11: Grok remote_compaction_v2 requires <summary> tag and survives Codex dropping summary field on next turn', () => {
    // 无 <summary> 标签的普通文本必须被拒绝
    expect(
      buildGrokCompactResponseObject(
        {
          id: 'resp_untagged',
          status: 'completed',
          model: 'grok-4.6',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Plain text without tag' }] }],
        },
        'grok-4.6',
      ),
    ).toBeNull()

    // 带 <summary> 的响应编码至 encrypted_content，模拟 Codex 丢弃 summary 字段后下一轮仍可恢复
    const compact = buildGrokCompactResponseObject(
      {
        id: 'resp_ok',
        status: 'completed',
        model: 'grok-4.6',
        output: [
          { type: 'reasoning', encrypted_content: 'enc_grok_123' },
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '<summary>Key decision X</summary>' }] },
        ],
      },
      'grok-4.6',
    )
    expect(compact.output[0].encrypted_content).toMatch(/^crs_grok_summary_v1:/)

    // 模拟 Codex 客户端下一轮只回传 { type: 'compaction', encrypted_content }（丢弃 summary）
    const nextTurnBody = convertGrokCompactInputs({
      model: 'grok-4.6',
      input: [
        { type: 'compaction', id: compact.output[0].id, encrypted_content: compact.output[0].encrypted_content },
        { type: 'message', role: 'user', content: 'continue' },
      ],
    })
    expect(nextTurnBody.input.some((item) => item.type === 'reasoning' && item.encrypted_content === 'enc_grok_123')).toBe(true)
    expect(
      nextTurnBody.input.some(
        (item) => item.type === 'message' && item.content?.[0]?.text?.includes('Key decision X'),
      ),
    ).toBe(true)

    // 原生 xAI 不透明 compaction（无信封前缀、无 summary）保持原样透传
    const nativeBody = convertGrokCompactInputs({
      model: 'grok-4.6',
      input: [{ type: 'compaction', id: 'cmp_native', encrypted_content: 'opaque_xai_blob' }],
    })
    expect(nativeBody.input).toEqual([{ type: 'compaction', id: 'cmp_native', encrypted_content: 'opaque_xai_blob' }])
  })
})
