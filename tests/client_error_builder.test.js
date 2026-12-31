import {
  normalizeStatusCode,
  shouldExposeUpstreamMessage,
  extractSafeMessage,
  extractUpstreamErrorCode,
  isClientActionableUpstreamError,
  buildClientError,
  buildGatewayClientError,
  resolveAnthropicErrorType,
  buildAnthropicClientErrorBody,
  isBilingualMessage,
  resolveClientProtocol,
  formatApiKeyAuthError,
  writeHttpUpgradeError,
  writeUpstreamHttpUpgradeError,
  bilingualizeResponsesErrorEvent,
  bilingualizeResponsesSseFrame,
  toClientWebSocketEvent,
  rewriteUpstreamWebSocketText,
} from '../src/common/client_error_builder.js'
import { ResponsesStreamState } from '../src/modules/relay/relay_responses_stream_state.js'

describe('clientErrorBuilder 纯函数', () => {
  describe('normalizeStatusCode', () => {
    it('401/403 → 502（隐藏认证细节）', () => {
      expect(normalizeStatusCode(401)).toBe(502)
      expect(normalizeStatusCode(403)).toBe(502)
    })

    it('529 → 503，429 → 429（保留限流语义）', () => {
      expect(normalizeStatusCode(529)).toBe(503)
      expect(normalizeStatusCode(429)).toBe(429)
    })

    it('5xx → 502', () => {
      expect(normalizeStatusCode(500)).toBe(502)
      expect(normalizeStatusCode(502)).toBe(502)
      expect(normalizeStatusCode(503)).toBe(502)
      expect(normalizeStatusCode(504)).toBe(502)
    })

    it('普通 4xx 原样', () => {
      expect(normalizeStatusCode(400)).toBe(400)
      expect(normalizeStatusCode(404)).toBe(404)
      expect(normalizeStatusCode(422)).toBe(422)
    })

    it('非整数 → 502', () => {
      expect(normalizeStatusCode(undefined)).toBe(502)
      expect(normalizeStatusCode(null)).toBe(502)
      expect(normalizeStatusCode('500')).toBe(502)
    })
  })

  describe('shouldExposeUpstreamMessage', () => {
    it('普通 4xx 暴露，429 与 5xx 不暴露', () => {
      expect(shouldExposeUpstreamMessage(400)).toBe(true)
      expect(shouldExposeUpstreamMessage(404)).toBe(true)
      expect(shouldExposeUpstreamMessage(429)).toBe(false)
      expect(shouldExposeUpstreamMessage(502)).toBe(false)
      expect(shouldExposeUpstreamMessage(503)).toBe(false)
    })
  })

  describe('extractSafeMessage', () => {
    it('去账户/渠道标记', () => {
      expect(extractSafeMessage({ error: { message: 'boom [account/abc123]' } })).toBe('boom')
    })

    it('去 URL', () => {
      expect(extractSafeMessage('failed at https://api.upstream.com/v1/x now')).toBe('failed at [upstream] now')
    })

    it('支持字符串/对象/嵌套 message，空输入返回空串', () => {
      expect(extractSafeMessage('plain')).toBe('plain')
      expect(extractSafeMessage({ message: 'top' })).toBe('top')
      expect(extractSafeMessage(null)).toBe('')
      expect(extractSafeMessage({})).toBe('')
    })

    it('限长 500', () => {
      const long = 'x'.repeat(800)
      expect(extractSafeMessage(long).length).toBe(500)
    })

    it('脱敏夹带的凭证形态', () => {
      expect(extractSafeMessage('bad key sk-ant-abcdefgh123456 here')).toBe('bad key *** here')
    })
  })

  describe('isClientActionableUpstreamError', () => {
    it('识别 session_blocked_by_cyber_policy', () => {
      expect(
        isClientActionableUpstreamError(403, {
          error: {
            code: 'session_blocked_by_cyber_policy',
            message:
              '该会话已被网络安全策略屏蔽，请开启新会话 / This session is blocked by cyber-security policy, please start a new session',
            type: 'permission_error',
          },
        }),
      ).toBe(true)
    })

    it('普通 401 账户鉴权不算可自愈', () => {
      expect(
        isClientActionableUpstreamError(401, {
          error: { message: 'invalid api key', type: 'authentication_error' },
        }),
      ).toBe(false)
    })

    it('5xx / 429 不算可自愈', () => {
      expect(
        isClientActionableUpstreamError(502, {
          error: { code: 'session_blocked_by_cyber_policy', message: 'blocked' },
        }),
      ).toBe(false)
      expect(
        isClientActionableUpstreamError(429, {
          error: { message: 'rate limited' },
        }),
      ).toBe(false)
    })

    it('仅靠文案也能识别', () => {
      expect(
        isClientActionableUpstreamError(403, {
          error: { message: 'This session is blocked by cyber-security policy, please start a new session' },
        }),
      ).toBe(true)
    })
  })

  describe('buildClientError', () => {
    it.each(['cyber_policy', 'bio_policy', 'misalignment_policy_violation'])(
      '保留策略码 %s，不依赖特定错误文案',
      (code) => {
        const upstreamBody = { error: { code, message: 'Request rejected' } }
        for (const statusCode of [400, 403]) {
          const result = buildClientError({ statusCode, upstreamBody })
          expect(result.statusCode).toBe(statusCode)
          expect(result.body.error.code).toBe(code)
          expect(isBilingualMessage(result.body.error.message)).toBe(true)
        }
      },
    )

    it('openai 协议 + 上游 401 → 502 通用双语 upstream_error（不透传上游原文）', () => {
      const r = buildClientError({
        statusCode: 401,
        protocol: 'openai',
        upstreamBody: { error: { message: 'invalid api key sk-xxx' } },
      })
      expect(r.statusCode).toBe(502)
      expect(r.body.error.type).toBe('upstream_error')
      expect(isBilingualMessage(r.body.error.message)).toBe(true)
      expect(r.body.error.message).toContain('Upstream service temporarily unavailable')
      expect(r.body.error.message).not.toContain('sk-xxx')
    })

    it('anthropic 协议 + 上游 529 → 503，anthropic 错误结构 + 双语', () => {
      const r = buildClientError({ statusCode: 529, protocol: 'anthropic' })
      expect(r.statusCode).toBe(503)
      expect(r.body.type).toBe('error')
      expect(r.body.error.type).toBe('overloaded_error')
      expect(isBilingualMessage(r.body.error.message)).toBe(true)
    })

    it('gemini 协议 + 上游 400/429/500 → Gemini 标准 status 枚举 + 双语', () => {
      const r502 = buildClientError({ statusCode: 500, protocol: 'gemini' })
      expect(r502.statusCode).toBe(502)
      expect(r502.body.error.code).toBe(502)
      expect(r502.body.error.status).toBe('UNAVAILABLE')
      expect(isBilingualMessage(r502.body.error.message)).toBe(true)

      const r400 = buildClientError({
        statusCode: 400,
        protocol: 'gemini',
        upstreamBody: { error: { message: 'Invalid generationConfig.temperature' } },
      })
      expect(r400.statusCode).toBe(400)
      expect(r400.body.error.status).toBe('INVALID_ARGUMENT')
      expect(isBilingualMessage(r400.body.error.message)).toBe(true)

      const r429 = buildClientError({ statusCode: 429, protocol: 'gemini' })
      expect(r429.statusCode).toBe(429)
      expect(r429.body.error.status).toBe('RESOURCE_EXHAUSTED')
      expect(isBilingualMessage(r429.body.error.message)).toBe(true)
    })

    it('429 带 retryAfterSeconds（openai 透出 resets_in_seconds + 双语）', () => {
      const r = buildClientError({ statusCode: 429, protocol: 'openai', retryAfterSeconds: 30 })
      expect(r.statusCode).toBe(429)
      expect(r.body.error.type).toBe('rate_limit_error')
      expect(r.body.error.resets_in_seconds).toBe(30)
      expect(isBilingualMessage(r.body.error.message)).toBe(true)
    })

    it('上游 400 未知长尾错误 → 加双语前缀并保留脱敏后的上游 message', () => {
      const r = buildClientError({
        statusCode: 400,
        protocol: 'openai',
        upstreamBody: { error: { message: 'model not found [account/x]' } },
      })
      expect(r.statusCode).toBe(400)
      expect(isBilingualMessage(r.body.error.message)).toBe(true)
      expect(r.body.error.message).toBe('请求参数错误 / Invalid request: model not found')
    })

    it('session_blocked_by_cyber_policy → 保留 403 且已双语文案幂等不重复拼接', () => {
      const message =
        '该会话已被网络安全策略屏蔽，请开启新会话 / This session is blocked by cyber-security policy, please start a new session (trace: t123)'
      const r = buildClientError({
        statusCode: 403,
        protocol: 'openai',
        upstreamBody: {
          error: {
            code: 'session_blocked_by_cyber_policy',
            message,
            type: 'permission_error',
          },
        },
      })
      expect(r.statusCode).toBe(403)
      expect(r.body.error.type).toBe('permission_error')
      expect(r.body.error.code).toBe('session_blocked_by_cyber_policy')
      expect(r.body.error.message).toBe(message)
    })

    it('extractUpstreamErrorCode 只放行标识符', () => {
      expect(extractUpstreamErrorCode({ error: { code: 'session_blocked_by_cyber_policy' } })).toBe(
        'session_blocked_by_cyber_policy',
      )
      expect(extractUpstreamErrorCode({ error: { code: 'bad code with space' } })).toBe('')
    })
  })

  describe('buildAnthropicClientErrorBody', () => {
    it('恢复 type:error 信封、保留白名单 error.type 并补齐双语文案', () => {
      const body = buildAnthropicClientErrorBody({
        statusCode: 429,
        upstreamBody: {
          type: 'error',
          error: { type: 'rate_limit_error', message: 'hit limit [account/abc]' },
        },
      })
      expect(body.type).toBe('error')
      expect(body.error.type).toBe('rate_limit_error')
      expect(isBilingualMessage(body.error.message)).toBe(true)
      expect(body.error.message).toContain(' / hit limit')
    })

    it('未知 type 归 api_error；403 无 type 时兜底 permission_error', () => {
      expect(resolveAnthropicErrorType(500, { error: { type: 'secret_account_type', message: 'x' } })).toBe('api_error')
      expect(resolveAnthropicErrorType(403, { error: { message: 'nope' } })).toBe('permission_error')
    })

    it('禁止自定义 status/details 字段', () => {
      const body = buildAnthropicClientErrorBody({
        statusCode: 400,
        upstreamBody: { error: { type: 'invalid_request_error', message: 'bad' } },
      })
      expect(body.status).toBeUndefined()
      expect(body.details).toBeUndefined()
      expect(body.type).toBe('error')
      expect(isBilingualMessage(body.error.message)).toBe(true)
    })
  })

  describe('buildGatewayClientError & WebSocket / Responses SSE 双语协议契约', () => {
    it.each(['context_length_exceeded', 'previous_response_not_found', 'invalid_image', 'cyber_policy'])(
      'WS 与响应失败事件缺少 HTTP 状态时仍保留 %s，计费观察的事件保持不变',
      (code) => {
        const error = { code, message: 'Invalid request [account/a1] https://channel.example Bearer abcdef1234567890' }
        const event = {
          type: 'response.failed',
          sequence_number: 3,
          stream_id: 's',
          response: { id: 'r', status: 'failed', error },
        }
        const result = toClientWebSocketEvent(event)
        expect(result).toMatchObject({
          type: 'response.failed',
          sequence_number: 3,
          stream_id: 's',
          response: { id: 'r', status: 'failed', error: { code } },
        })
        expect(isBilingualMessage(result.response.error.message)).toBe(true)
        expect(JSON.stringify(result)).not.toMatch(/account\/a1|channel\.example|abcdef1234567890/)
        expect(event.response.error.message).toContain('channel.example')
      },
    )

    it('WS 隐藏未知故障原文和凭证，保留请求 ID、事件关联与退避信息', () => {
      const event = {
        type: 'error',
        stream_id: 's1',
        message: 'internal raw',
        msg: 'internal alias',
        headers: { 'X-Request-Id': 'req_1', Authorization: 'secret' },
        error: {
          code: 'private_account_1',
          msg: 'raw detail',
          event_id: 'evt_1',
          headers: { 'Retry-After': '15', cookie: 'secret' },
        },
      }
      const result = JSON.parse(rewriteUpstreamWebSocketText(JSON.stringify(event)))
      expect(result).toMatchObject({
        type: 'error',
        status: 502,
        request_id: 'req_1',
        stream_id: 's1',
        headers: { 'retry-after': '15' },
        error: { code: 'upstream_error', event_id: 'evt_1' },
      })
      expect(isBilingualMessage(result.error.message)).toBe(true)
      expect(JSON.stringify(result)).not.toMatch(/internal|private_account|raw detail|secret/)
      const flat = toClientWebSocketEvent({ type: 'error', message: 'private billing info' }, 'req_2')
      expect(flat).toMatchObject({ type: 'error', code: 'upstream_error', request_id: 'req_2' })
      expect(flat.message).toBe(result.error.message)
      const normal = '{ "type": "response.output_text.delta", "delta": "error" }'
      expect(rewriteUpstreamWebSocketText(normal)).toBe(normal)
    })

    it('Realtime 保留 response.done 失败位置、用量和转写片段索引', () => {
      const failure = {
        type: 'response.done',
        event_id: 'evt_1',
        response: {
          id: 'resp_1',
          status: 'failed',
          status_details: { type: 'failed', error: { type: 'server_error', message: 'private channel' } },
          usage: { total_tokens: 12 },
        },
      }
      const result = JSON.parse(rewriteUpstreamWebSocketText(JSON.stringify(failure)))
      expect(result).toMatchObject({
        type: 'response.done',
        event_id: 'evt_1',
        response: {
          status: 'failed',
          status_details: { type: 'failed', error: { message: expect.stringContaining(' / ') } },
          usage: failure.response.usage,
        },
      })
      expect(result.response.error).toBeUndefined()
      expect(JSON.stringify(result)).not.toContain('private channel')
      const transcription = toClientWebSocketEvent({
        type: 'conversation.item.input_audio_transcription.failed',
        item_id: 'item_2',
        content_index: 0,
        error: { code: 'invalid_value', message: 'Unsupported input xai-abcdefghijklmnop' },
      })
      expect(transcription).toMatchObject({ item_id: 'item_2', content_index: 0, error: { code: 'invalid_value' } })
      expect(transcription.error.message).not.toContain('xai-')
    })

    it('WS 保留限流冷却、重连和会话策略语义，隐藏上游凭据拒绝', () => {
      expect(
        toClientWebSocketEvent({
          type: 'error',
          error: { code: 'rate_limit_exceeded', resets_in_seconds: 20 },
        }),
      ).toMatchObject({ status: 429, error: { code: 'rate_limit_exceeded', resets_in_seconds: 20 } })
      expect(
        toClientWebSocketEvent({
          type: 'error',
          error: { code: 'websocket_connection_limit_reached' },
        }).error.code,
      ).toBe('websocket_connection_limit_reached')
      expect(
        toClientWebSocketEvent({
          type: 'error',
          status_code: 403,
          error: { code: 'session_blocked_by_cyber_policy' },
        }),
      ).toMatchObject({ status: 403, error: { code: 'session_blocked_by_cyber_policy' } })
      const denied = toClientWebSocketEvent({
        type: 'error',
        status_code: 403,
        error: { code: 'invalid_api_key', message: 'account locked' },
      })
      expect(denied.status).toBe(502)
      expect(JSON.stringify(denied)).not.toMatch(/invalid_api_key|account locked/)
    })

    it('保留网关真实 HTTP 401/403/503 状态码（绝不转换成 502），按路径输出 OpenAI / Claude / Gemini 标准信封', () => {
      expect(resolveClientProtocol({ originalUrl: '/openai/responses' })).toBe('openai')
      expect(resolveClientProtocol({ originalUrl: '/gemini/v1/responses' })).toBe('openai')
      expect(resolveClientProtocol({ originalUrl: '/v1/models' })).toBe('openai')
      expect(resolveClientProtocol({ originalUrl: '/openai/v1/models' })).toBe('openai')
      expect(resolveClientProtocol({ originalUrl: '/grok/v1/models' })).toBe('openai')
      expect(resolveClientProtocol({ originalUrl: '/openai/gemini/v1/models' })).toBe('openai')
      for (const originalUrl of ['/gemini/models', '/gemini/v1/models', '/gemini/v1/models/gemini-2.5-pro']) {
        const error = buildGatewayClientError({ req: { originalUrl }, ...formatApiKeyAuthError('Missing API key') })
        expect(error.body.error).toMatchObject({ code: 401, status: 'UNAUTHENTICATED' })
      }
      expect(resolveClientProtocol({ originalUrl: '/v1/models', headers: { 'anthropic-version': '2023-06-01' } })).toBe(
        'anthropic',
      )
      expect(resolveClientProtocol({ originalUrl: '/api/v1/messages' })).toBe('anthropic')
      expect(resolveClientProtocol({ originalUrl: '/antigravity/v1/messages' })).toBe('anthropic')
      expect(resolveClientProtocol({ originalUrl: '/v1beta/models' })).toBe('gemini')
      expect(resolveClientProtocol({ originalUrl: '/v1beta/models/gemini-2.5-pro:generateContent' })).toBe('gemini')
      expect(resolveClientProtocol({ originalUrl: '/v1/models/gemini-2.5-pro:generateContent' })).toBe('gemini')

      const authErr = formatApiKeyAuthError('API key has expired', { selfRenewalEnabled: false })
      const openai401 = buildGatewayClientError({
        req: { originalUrl: '/openai/responses' },
        statusCode: authErr.statusCode,
        code: authErr.code,
        message: authErr.message,
      })
      expect(openai401.statusCode).toBe(401)
      expect(openai401.body.error).toMatchObject({
        type: 'invalid_request_error',
        code: 'api_key_expired',
        param: null,
      })
      expect(isBilingualMessage(openai401.body.error.message)).toBe(true)

      const gemini503 = buildGatewayClientError({
        req: { originalUrl: '/v1beta/models/gemini-2.5-pro:streamGenerateContent' },
        statusCode: 503,
        code: 'service_unavailable',
        message: '服务繁忙 / Service busy.',
      })
      expect(gemini503.statusCode).toBe(503)
      expect(gemini503.body).toEqual({
        error: {
          code: 503,
          status: 'UNAVAILABLE',
          message: '服务繁忙 / Service busy.',
        },
      })
    })

    it('writeHttpUpgradeError 输出 JSON 错误体而非空包，供 Codex / Grok WS 握手失败直接提取 error.message', () => {
      const written = []
      let destroyed = false
      const fakeSocket = {
        write: (chunk) => written.push(chunk),
        destroy: () => {
          destroyed = true
        },
      }
      const authErr = formatApiKeyAuthError('API key has expired', { selfRenewalEnabled: true })
      writeHttpUpgradeError(fakeSocket, {
        req: { url: '/openai/responses', headers: {} },
        statusCode: authErr.statusCode,
        code: authErr.code,
        message: authErr.message,
      })
      expect(destroyed).toBe(true)
      const wire = written.join('')
      expect(wire).toContain('HTTP/1.1 401 Unauthorized')
      expect(wire).toContain('Content-Type: application/json; charset=utf-8')
      const jsonBody = JSON.parse(wire.split('\r\n\r\n')[1])
      expect(jsonBody.error.code).toBe('api_key_expired')
      expect(isBilingualMessage(jsonBody.error.message)).toBe(true)
    })

    it('ResponsesStreamState 异常断流时生成包含 type:response.failed 与 sequence_number 的标准终止事件，并对上游错误帧双语化', () => {
      const state = new ResponsesStreamState({ model: 'gpt-5', protocol: 'responses' })
      state.observe({
        type: 'response.created',
        sequence_number: 0,
        response: { id: 'resp_abc123', created_at: 1700000000, model: 'gpt-5' },
      })
      const result = state.finish(new Error('ECONNRESET'))
      expect(result.statusCode).toBe(502)
      expect(result.clientError).toMatchObject({
        type: 'response.failed',
        sequence_number: 1,
        response: {
          id: 'resp_abc123',
          object: 'response',
          created_at: 1700000000,
          model: 'gpt-5',
          status: 'failed',
          output: [],
        },
      })
      expect(isBilingualMessage(result.clientError.response.error.message)).toBe(true)

      const rawFrame =
        'event: response.failed\ndata: {"type":"response.failed","sequence_number":3,"response":{"id":"resp_1","status":"failed","error":{"code":"context_length_exceeded","message":"Input exceeds context window"}}}\n\n'
      const rewritten = bilingualizeResponsesSseFrame(rawFrame)
      const parsed = JSON.parse(rewritten.split('\ndata: ')[1].trim())
      expect(parsed.response.error.code).toBe('context_length_exceeded')
      expect(isBilingualMessage(parsed.response.error.message)).toBe(true)
      expect(parsed.response.error.message).toContain('上下文长度超出模型上限 / Input exceeds context window')

      // 普通增量帧 O(1) 原样返回
      const deltaFrame = 'data: {"type":"response.output_text.delta","delta":"hello"}\n\n'
      expect(bilingualizeResponsesSseFrame(deltaFrame)).toBe(deltaFrame)
      expect(bilingualizeResponsesErrorEvent({ type: 'response.output_text.delta', delta: 'hello' }).changed).toBe(
        false,
      )
    })

    it('已双语的上游错误仍强制执行凭据/URL/账号标记脱敏，且支持顶层 error 事件与多行 data SSE 帧', () => {
      const leakedEvent = {
        type: 'response.failed',
        response: {
          id: 'resp_leak',
          status: 'failed',
          error: {
            code: 'upstream_error',
            message:
              '上游鉴权失败 / Upstream failed with key sk-ant-secret1234567890 at https://api.openai.com/v1/responses [account/acc_99]',
          },
        },
      }
      const scrubbed = bilingualizeResponsesErrorEvent(leakedEvent)
      expect(scrubbed.changed).toBe(true)
      expect(scrubbed.event.response.error.message).not.toContain('sk-ant-secret1234567890')
      expect(scrubbed.event.response.error.message).not.toContain('https://api.openai.com')
      expect(scrubbed.event.response.error.message).not.toContain('[account/acc_99]')
      expect(isBilingualMessage(scrubbed.event.response.error.message)).toBe(true)

      // 顶层 { type: 'error', code, message } + 多行 SSE data 帧
      const multilineFrame = [
        'event: error',
        'data: {"type":"error","code":"rate_limit_exceeded",',
        'data: "message":"Rate limit reached for https://api.openai.com/v1/responses"}',
        '',
        '',
      ].join('\n')
      const rewrittenMulti = bilingualizeResponsesSseFrame(multilineFrame)
      const parsedMulti = JSON.parse(rewrittenMulti.split('\ndata: ')[1].trim())
      expect(isBilingualMessage(parsedMulti.message)).toBe(true)
      expect(parsedMulti.message).not.toContain('https://api.openai.com')
    })

    it('gateway_concurrency_limit 与 gateway_queue_full 双语化归为并发/排队限流而非请求参数错误', () => {
      for (const [code, rawMsg, expectedZh] of [
        [
          'gateway_concurrency_limit',
          'Concurrency limit exceeded for account, please retry later.',
          '并发请求数已达上限，请稍后重试',
        ],
        ['gateway_queue_full', 'Too many pending requests, please retry later.', '上游排队请求过多，请稍后重试'],
        [
          'custom_concurrency_limit',
          'Too many concurrent requests.',
          '请求频率受限，请稍后重试 / Rate limit exceeded, please retry later:',
        ],
      ]) {
        const res = bilingualizeResponsesErrorEvent({
          type: 'response.failed',
          sequence_number: 3,
          response: {
            id: 'resp_conc',
            status: 'failed',
            error: { code, message: rawMsg },
          },
        })
        expect(res.changed).toBe(true)
        expect(res.event.response.error.message).toContain(expectedZh)
        expect(res.event.response.error.message).not.toContain('请求参数错误')
        expect(res.event.response.error.message).not.toContain('Invalid request')
      }
    })

    it('writeUpstreamHttpUpgradeError 将上游 WS 握手拒绝 401 归一化为 502 双语 JSON，不泄露上游原始文本与密钥', () => {
      const written = []
      let destroyed = false
      const fakeSocket = {
        write: (chunk) => written.push(chunk),
        destroy: () => {
          destroyed = true
        },
      }
      writeUpstreamHttpUpgradeError(fakeSocket, {
        req: { url: '/v1/realtime', headers: {} },
        statusCode: 401,
        upstreamBody: { error: { message: 'Invalid upstream token sk-proj-1234567890abcdef' } },
      })
      expect(destroyed).toBe(true)
      const wire = written.join('')
      expect(wire).toContain('HTTP/1.1 502 Bad Gateway')
      expect(wire).not.toContain('401 Unauthorized')
      expect(wire).not.toContain('sk-proj-1234567890abcdef')
      const parsed = JSON.parse(wire.split('\r\n\r\n')[1])
      expect(isBilingualMessage(parsed.error.message)).toBe(true)
    })
  })
})
