import { buildResponsesEventError } from '../../common/client_error_builder.js'
import { resolveResponsesConfiguration } from './relay_responses_configuration.js'
import { getResponsesTerminalType } from './relay_responses_stream_state.js'
import { normalizeNamedToolNotifications, requireResponsesCallId } from './relay_responses_tool_context.js'
/**
 * Codex Responses API → OpenAI Chat Completions 格式转换器
 * 将 Codex/OpenAI Responses API 的 SSE 事件转为标准 chat.completion / chat.completion.chunk 格式
 */

export class CodexToOpenAIConverter {
  _toolNameMap = new Map()
  _reverseToolNameMap = new Map()

  createStreamState(includeUsage = false) {
    return {
      includeUsage,
      responseId: '',
      createdAt: 0,
      model: '',
      tools: [],
      toolKeys: new Map(),
      roleSent: false,
    }
  }

  /**
   * 流式转换: 单个已解析的 SSE 事件 → OpenAI chunk SSE 字符串数组
   * @param {Object} eventData - 已解析的 SSE JSON 对象
   * @param {string} model - 请求模型名
   * @param {Object} state - createStreamState() 的返回值
   * @returns {string[]} "data: {...}\n\n" 字符串数组（可能为空）
   */
  convertStreamChunk(eventData, model, state) {
    if (getResponsesTerminalType(eventData) === 'response.failed') {
      return [`data: ${JSON.stringify(buildResponsesEventError(eventData).body)}\n\n`]
    }
    const { type } = eventData
    if (!type) {
      return []
    }

    switch (type) {
      case 'response.created':
        return this._handleResponseCreated(eventData, state)

      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta':
        return this._emitChunk(state, model, { reasoning_content: eventData.delta })

      case 'response.reasoning_summary_text.done':
      case 'response.reasoning_text.done':
      case 'response.reasoning_summary_part.added':
      case 'response.reasoning_summary_part.done':
        // done/part 事件仅为结束或结构信号，delta 已通过 .delta 事件发送
        return []

      case 'response.output_text.delta':
        return this._emitChunk(state, model, { content: eventData.delta })

      case 'response.output_item.added':
        return this._handleOutputItemAdded(eventData, model, state)

      case 'response.function_call_arguments.delta':
      case 'response.custom_tool_call_input.delta':
        return this._handleArgumentsDelta(eventData, model, state)

      case 'response.function_call_arguments.done':
      case 'response.custom_tool_call_input.done':
        return this._handleArgumentsDone(eventData, model, state)

      case 'response.output_item.done':
        return this._handleOutputItemDone(eventData, model, state)

      case 'response.completed':
      case 'response.done':
      case 'response.incomplete':
        return this._handleResponseCompleted(eventData, model, state)

      case 'response.metadata':
      case 'codex.response.metadata':
      case 'response.in_progress':
      case 'response.content_part.added':
      case 'response.content_part.done':
      case 'response.output_text.done':
        return []

      default:
        return []
    }
  }

  /**
   * 非流式转换: Codex 完整响应 → OpenAI chat.completion
   * @param {Object} responseData - Codex 响应对象或 response.completed 事件
   * @param {string} model - 请求模型名
   * @returns {Object}
   */
  convertResponse(responseData, model) {
    if (responseData.status === 'failed' || getResponsesTerminalType(responseData) === 'response.failed') {
      return buildResponsesEventError(responseData).body
    }
    const resp = responseData.response ?? responseData

    const message = { role: 'assistant', content: null }
    const toolCalls = []

    const output = resp.output || []
    for (const item of output) {
      if (item.type === 'reasoning') {
        const summaryTexts = (item.summary || []).filter((s) => s.type === 'summary_text').map((s) => s.text)
        if (summaryTexts.length > 0) {
          message.reasoning_content = (message.reasoning_content || '') + summaryTexts.join('')
        }
      } else if (item.type === 'message') {
        const contentTexts = (item.content || []).filter((c) => c.type === 'output_text').map((c) => c.text)
        if (contentTexts.length > 0) {
          message.content = (message.content || '') + contentTexts.join('')
        }
      } else if (item.type === 'function_call' || item.type === 'custom_tool_call') {
        const name = this._restoreToolName(item.name)
        const id = item.call_id ?? item.id
        toolCalls.push(
          item.type === 'custom_tool_call'
            ? { id, type: 'custom', custom: { name, input: item.input } }
            : { id, type: 'function', function: { name, arguments: item.arguments ?? '{}' } },
        )
      }
    }

    if (toolCalls.length > 0) {
      message.tool_calls = toolCalls
    }

    const finishReason = this._mapResponseStatus(resp, toolCalls.length)

    const result = {
      id: resp.id || `chatcmpl-${Date.now()}`,
      object: 'chat.completion',
      created: this._parseCreatedAt(resp.created_at),
      model: resp.model || model,
      choices: [{ index: 0, message, finish_reason: finishReason }],
    }

    const usage = this._mapUsage(resp.usage)
    if (usage) {
      result.usage = usage
    }

    return result
  }

  // --- 内部方法：流式事件处理 ---

  _handleResponseCreated(eventData, state) {
    const resp = eventData.response || {}
    state.responseId = resp.id || ''
    if (resp.created_at) {
      state.createdAt = this._parseCreatedAt(resp.created_at)
    }
    state.model = resp.model || ''
    return []
  }

  _resolveTool(eventData, state, create = false) {
    const item = eventData.item ?? {}
    const keys = []
    if (Number.isInteger(eventData.output_index)) {
      keys.push(`index:${eventData.output_index}`)
    }
    for (const id of [eventData.item_id, item.id]) {
      if (typeof id === 'string' && id) {
        keys.push(`item:${id}`)
      }
    }
    for (const id of [eventData.call_id, item.call_id]) {
      if (typeof id === 'string' && id) {
        keys.push(`call:${id}`)
      }
    }
    let tool = keys.map((key) => state.toolKeys.get(key)).find(Boolean)
    if (!tool && create && keys.length > 0) {
      tool = { index: state.tools.length, announced: false, arguments: '', finished: false }
      state.tools.push(tool)
    }
    if (!tool) {
      throw new Error('Responses tool event has no matching output item')
    }
    for (const key of keys) {
      const existing = state.toolKeys.get(key)
      if (existing && existing !== tool) {
        throw new Error('Conflicting Responses tool identifiers')
      }
      state.toolKeys.set(key, tool)
    }
    return tool
  }

  _handleOutputItemAdded(eventData, model, state) {
    const { item } = eventData
    if (!item || !['function_call', 'custom_tool_call'].includes(item.type)) {
      return []
    }
    const tool = this._resolveTool(eventData, state, true)
    if (tool.announced) {
      return []
    }
    tool.announced = true
    tool.custom = item.type === 'custom_tool_call'
    const name = this._restoreToolName(item.name)
    const call = tool.custom
      ? { type: 'custom', custom: { name, input: '' } }
      : { type: 'function', function: { name, arguments: '' } }
    return this._emitChunk(state, model, {
      tool_calls: [{ index: tool.index, id: item.call_id ?? item.id, ...call }],
    })
  }

  _emitToolDelta(state, model, tool, text) {
    const delta = tool.custom ? { custom: { input: text } } : { function: { arguments: text } }
    return this._emitChunk(state, model, { tool_calls: [{ index: tool.index, ...delta }] })
  }

  _handleArgumentsDelta(eventData, model, state) {
    const tool = this._resolveTool(eventData, state)
    if (tool.finished) {
      return []
    }
    const delta = eventData.delta ?? ''
    if (typeof delta !== 'string') {
      throw new Error('Invalid Responses tool arguments delta')
    }
    tool.arguments += delta
    return this._emitToolDelta(state, model, tool, delta)
  }

  _handleArgumentsDone(eventData, model, state) {
    const tool = this._resolveTool(eventData, state)
    if (tool.finished) {
      return []
    }
    const raw = eventData.arguments ?? eventData.input
    const complete =
      raw === undefined || raw === null ? tool.arguments : typeof raw === 'string' ? raw : JSON.stringify(raw)
    if (!complete.startsWith(tool.arguments)) {
      throw new Error('Responses tool arguments differ from emitted deltas')
    }
    const remaining = complete.slice(tool.arguments.length)
    tool.arguments = complete
    tool.finished = true
    if (!remaining) {
      return []
    }
    return this._emitToolDelta(state, model, tool, remaining)
  }

  _handleOutputItemDone(eventData, model, state) {
    const { item } = eventData
    if (!item || !['function_call', 'custom_tool_call'].includes(item.type)) {
      return []
    }
    const chunks = this._handleOutputItemAdded(eventData, model, state)
    chunks.push(
      ...this._handleArgumentsDone(
        {
          ...eventData,
          arguments: item.arguments ?? item.input,
        },
        model,
        state,
      ),
    )
    return chunks
  }

  _handleResponseCompleted(eventData, model, state) {
    const resp = eventData.response ?? {}
    state.responseId ||= resp.id
    const chunk = this._makeChunk(state, model)
    chunk.choices[0].finish_reason = this._mapResponseStatus(resp, state.tools.length)
    const frames = [`data: ${JSON.stringify(chunk)}\n\n`]
    if (state.includeUsage && resp.usage) {
      frames.push(`data: ${JSON.stringify({ ...chunk, choices: [], usage: this._mapUsage(resp.usage) })}\n\n`)
    }
    return frames
  }

  // --- 工具方法 ---

  _emitChunk(state, model, delta) {
    const chunk = this._makeChunk(state, model)
    if (!state.roleSent) {
      delta.role = 'assistant'
      state.roleSent = true
    }
    chunk.choices[0].delta = delta
    return [`data: ${JSON.stringify(chunk)}\n\n`]
  }

  _makeChunk(state, model) {
    return {
      id: state.responseId || `chatcmpl-${Date.now()}`,
      object: 'chat.completion.chunk',
      created: state.createdAt || Math.floor(Date.now() / 1000),
      model: state.model || model,
      choices: [{ index: 0, delta: {}, finish_reason: null }],
      ...(state.includeUsage && { usage: null }),
    }
  }

  _mapResponseStatus(resp, toolCount) {
    if (resp.status === 'incomplete') {
      return resp.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'length'
    }
    return toolCount ? 'tool_calls' : 'stop'
  }

  _parseCreatedAt(createdAt) {
    if (!createdAt) {
      return Math.floor(Date.now() / 1000)
    }
    if (typeof createdAt === 'number') {
      return createdAt
    }
    const ts = Math.floor(new Date(createdAt).getTime() / 1000)
    return isNaN(ts) ? Math.floor(Date.now() / 1000) : ts
  }

  _mapUsage(usage) {
    if (!usage) {
      return undefined
    }
    const result = {
      prompt_tokens: usage.input_tokens || 0,
      completion_tokens: usage.output_tokens || 0,
      total_tokens: usage.total_tokens ?? (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0),
    }
    if (usage.input_tokens_details?.cached_tokens > 0) {
      result.prompt_tokens_details = { cached_tokens: usage.input_tokens_details.cached_tokens }
    }
    if (usage.output_tokens_details?.reasoning_tokens > 0) {
      result.completion_tokens_details = {
        reasoning_tokens: usage.output_tokens_details.reasoning_tokens,
      }
    }
    return result
  }

  /**
   * 将 OpenAI Chat Completions 请求体转为 Responses API 格式
   * @param {Object} chatBody - Chat Completions 格式请求体
   * @returns {Object} Responses API 格式请求体
   */
  buildRequestFromOpenAI(chatBody) {
    const result = {}
    this._toolNameMap.clear()
    this._reverseToolNameMap.clear()
    if (chatBody.model) {
      result.model = chatBody.model
    }
    result.stream = chatBody.stream === true
    if (chatBody.tools?.length) {
      result.tools = this._convertTools(chatBody.tools)
    }

    // messages → input（instructions 由调用方设置，此处只转换消息到 input）
    const input = []
    const customCalls = new Set()

    for (const msg of chatBody.messages || []) {
      switch (msg.role) {
        case 'system':
        case 'developer':
          input.push({
            type: 'message',
            role: 'developer',
            content: this._wrapContent(msg.content, 'user'),
          })
          break

        case 'user':
          input.push({
            type: 'message',
            role: 'user',
            content: this._wrapContent(msg.content, 'user'),
          })
          break

        case 'assistant':
          if (msg.content) {
            input.push({
              type: 'message',
              role: 'assistant',
              content: this._wrapContent(msg.content, 'assistant'),
            })
          }
          if (msg.tool_calls && msg.tool_calls.length > 0) {
            for (const tc of msg.tool_calls) {
              if (tc.type === 'custom') {
                customCalls.add(tc.id)
                input.push({
                  type: 'custom_tool_call',
                  call_id: tc.id,
                  name: this._shortenToolName(tc.custom.name),
                  input: tc.custom.input,
                })
              } else if (tc.type === 'function') {
                input.push({
                  type: 'function_call',
                  call_id: tc.id,
                  name: this._shortenToolName(tc.function?.name || ''),
                  arguments:
                    typeof tc.function?.arguments === 'string'
                      ? tc.function.arguments
                      : JSON.stringify(tc.function?.arguments ?? {}),
                })
              }
            }
          }
          break

        case 'tool':
          input.push({
            type: customCalls.has(msg.tool_call_id) ? 'custom_tool_call_output' : 'function_call_output',
            call_id: msg.tool_call_id,
            output: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content),
          })
          break
      }
    }

    result.input = input

    for (const field of ['temperature', 'top_p', 'parallel_tool_calls', 'service_tier', 'metadata', 'user', 'store']) {
      if (chatBody[field] !== undefined) {
        result[field] = chatBody[field]
      }
    }
    const maxOutputTokens = chatBody.max_completion_tokens ?? chatBody.max_tokens
    if (maxOutputTokens !== undefined && maxOutputTokens !== null) {
      result.max_output_tokens = maxOutputTokens
    }
    if (chatBody.reasoning_effort !== undefined) {
      result.reasoning = { effort: chatBody.reasoning_effort }
    }

    // tool_choice
    if (chatBody.tool_choice !== undefined) {
      result.tool_choice = this._convertToolChoice(chatBody.tool_choice)
    }

    // response_format → text.format
    if (chatBody.response_format) {
      const text = this._convertResponseFormat(chatBody.response_format)
      if (text && Object.keys(text).length > 0) {
        result.text = text
      }
    }

    // session 字段透传（handleResponses 用于 session hash）
    if (chatBody.session_id) {
      result.session_id = chatBody.session_id
    }
    if (chatBody.conversation_id) {
      result.conversation_id = chatBody.conversation_id
    }
    if (chatBody.prompt_cache_key) {
      result.prompt_cache_key = chatBody.prompt_cache_key
    }

    return result
  }

  // Responses API 请求 → OpenAI Chat Completions 请求（buildRequestFromOpenAI 的逆）
  buildChatRequestFromResponses(responsesBody = {}) {
    const body = resolveResponsesConfiguration(
      normalizeNamedToolNotifications(responsesBody && typeof responsesBody === 'object' ? responsesBody : {}).body,
    )
    const result = {}

    if (body.model) {
      result.model = body.model
    }
    if (body.stream !== undefined) {
      result.stream = body.stream
    }
    if (body.temperature !== undefined) {
      result.temperature = body.temperature
    }
    if (body.top_p !== undefined) {
      result.top_p = body.top_p
    }
    if (body.max_output_tokens !== undefined) {
      result.max_tokens = body.max_output_tokens
    } else if (body.max_tokens !== undefined) {
      result.max_tokens = body.max_tokens
    }

    const messages = []
    // instructions → system
    if (typeof body.instructions === 'string' && body.instructions.trim()) {
      messages.push({ role: 'system', content: body.instructions })
    }

    const inputItems = Array.isArray(body.input)
      ? body.input
      : typeof body.input === 'string'
        ? [{ type: 'message', role: 'user', content: body.input }]
        : []

    // 合并连续 assistant 文本 + tool_calls
    let pendingAssistant = null
    const flushAssistant = () => {
      if (pendingAssistant) {
        messages.push(pendingAssistant)
        pendingAssistant = null
      }
    }
    const ensureAssistant = () => {
      if (!pendingAssistant) {
        pendingAssistant = { role: 'assistant', content: null, tool_calls: [] }
      }
      return pendingAssistant
    }

    const contentToChatParts = (content, _role) => {
      if (typeof content === 'string') {
        return content
      }
      if (!Array.isArray(content)) {
        return content === null || content === undefined ? '' : String(content)
      }
      const parts = []
      for (const part of content) {
        if (!part || typeof part !== 'object') {
          continue
        }
        if (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') {
          parts.push({ type: 'text', text: part.text || '' })
        } else if (part.type === 'input_image' || part.type === 'image_url') {
          const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url || part.image_url
          if (url) {
            parts.push({ type: 'image_url', image_url: { url } })
          }
        }
      }
      if (parts.length === 0) {
        return ''
      }
      // 纯文本折叠为 string，多模态保留 array
      if (parts.every((part) => part.type === 'text')) {
        return parts.map((part) => part.text).join('')
      }
      return parts
    }

    for (const item of inputItems) {
      if (!item || typeof item !== 'object') {
        continue
      }

      if (item.type === 'message' || item.role) {
        const role = item.role || 'user'
        if (role === 'system' || role === 'developer') {
          flushAssistant()
          const text = contentToChatParts(item.content, 'system')
          const str = typeof text === 'string' ? text : JSON.stringify(text)
          if (str) {
            messages.push({ role: 'system', content: str })
          }
          continue
        }
        if (role === 'assistant') {
          const assistant = ensureAssistant()
          const text = contentToChatParts(item.content, 'assistant')
          if (typeof text === 'string' && text) {
            assistant.content = (assistant.content || '') + text
          } else if (Array.isArray(text) && text.length) {
            const prev = typeof assistant.content === 'string' ? assistant.content : ''
            assistant.content = prev ? [{ type: 'text', text: prev }, ...text] : text
          }
          continue
        }
        // user
        flushAssistant()
        messages.push({
          role: 'user',
          content: contentToChatParts(item.content, 'user'),
        })
        continue
      }

      if (item.type === 'function_call' || item.type === 'custom_tool_call') {
        const id = requireResponsesCallId(item)
        const { name } = item
        const call =
          item.type === 'custom_tool_call'
            ? { id, type: 'custom', custom: { name, input: item.input } }
            : {
                id,
                type: 'function',
                function: {
                  name,
                  arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
                },
              }
        ensureAssistant().tool_calls.push(call)
        continue
      }

      if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
        flushAssistant()
        messages.push({
          role: 'tool',
          tool_call_id: requireResponsesCallId(item),
          content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? ''),
        })
        continue
      }

      // reasoning 等控制项：Chat 无对等字段，跳过（thinking 不进 chat messages）
      if (item.type === 'reasoning') {
        continue
      }
    }
    flushAssistant()

    // 清理空 tool_calls
    for (const message of messages) {
      if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
        if (message.tool_calls.length === 0) {
          delete message.tool_calls
        }
        if (message.content === null || message.content === '') {
          // OpenAI 允许 tool_calls 时 content 为 null
          if (message.tool_calls) {
            message.content = null
          } else {
            message.content = ''
          }
        }
      }
    }

    result.messages = messages

    // tools：Responses 扁平 function → Chat function wrapper
    if (Array.isArray(body.tools) && body.tools.length > 0) {
      result.tools = body.tools
        .filter((tool) => tool && tool.type)
        .map((tool) => {
          if (tool.type === 'custom' && tool.name) {
            const { name, description, format } = tool
            return { type: 'custom', custom: { name, description, format } }
          }
          if (tool.type !== 'function') {
            return tool
          }
          // 已是 Chat 形态
          if (tool.function && tool.function.name) {
            return tool
          }
          return {
            type: 'function',
            function: {
              name: tool.name,
              description: tool.description || undefined,
              parameters: tool.parameters || { type: 'object', properties: {} },
              ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
            },
          }
        })
        .filter(Boolean)
    }

    const choice = body.tool_choice
    if (choice !== undefined) {
      result.tool_choice =
        choice?.name && ['function', 'custom'].includes(choice.type)
          ? { type: choice.type, [choice.type]: { name: choice.name } }
          : choice
    }

    // text.format → response_format
    const format = body.text?.format
    if (format && format.type) {
      if (format.type === 'json_schema') {
        result.response_format = {
          type: 'json_schema',
          json_schema: {
            name: format.name || 'response',
            schema: format.schema || {},
            ...(format.strict !== undefined ? { strict: format.strict } : {}),
          },
        }
      } else if (format.type === 'json_object') {
        result.response_format = { type: 'json_object' }
      } else if (format.type === 'text') {
        result.response_format = { type: 'text' }
      }
    }

    // reasoning.effort → reasoning_effort（Chat 侧常见扩展字段）
    if (body.reasoning?.effort) {
      result.reasoning_effort = body.reasoning.effort
    }

    if (body.session_id) {
      result.session_id = body.session_id
    }
    if (body.conversation_id) {
      result.conversation_id = body.conversation_id
    }
    if (body.prompt_cache_key) {
      result.prompt_cache_key = body.prompt_cache_key
    }

    return result
  }

  // --- 请求转换辅助方法 ---

  _wrapContent(content, role) {
    const textType = role === 'assistant' ? 'output_text' : 'input_text'
    if (typeof content === 'string') {
      return [{ type: textType, text: content }]
    }
    if (Array.isArray(content)) {
      return content
        .map((item) => {
          switch (item.type) {
            case 'text':
              return { type: textType, text: item.text }
            case 'image_url':
              return {
                type: 'input_image',
                image_url: item.image_url?.url || item.image_url,
              }
            default:
              return item
          }
        })
        .filter(Boolean)
    }
    return [{ type: textType, text: String(content || '') }]
  }

  _convertTools(tools) {
    return tools
      .filter((t) => t && t.type)
      .map((t) => {
        if (t.type === 'custom') {
          const custom = t.custom ?? t
          const tool = { type: 'custom', name: this._shortenToolName(custom.name) }
          if (custom.description !== undefined) {
            tool.description = custom.description
          }
          if (custom.format !== undefined) {
            tool.format = custom.format
          }
          return tool
        }
        if (t.type !== 'function' || !t.function) {
          return t
        }
        const tool = { type: 'function', name: this._shortenToolName(t.function.name) }
        if (t.function.description) {
          tool.description = t.function.description
        }
        if (t.function.parameters) {
          tool.parameters = t.function.parameters
        }
        if (t.function.strict !== undefined) {
          tool.strict = t.function.strict
        }
        return tool
      })
      .filter(Boolean)
  }

  _convertToolChoice(choice) {
    if (choice?.type === 'function' || choice?.type === 'custom') {
      const name = choice[choice.type]?.name ?? choice.name
      return { type: choice.type, name: this._shortenToolName(name) }
    }
    return choice
  }

  _convertResponseFormat(rf) {
    if (!rf || !rf.type) {
      return {}
    }
    if (rf.type === 'text' || rf.type === 'json_object') {
      return { format: { type: rf.type } }
    }
    if (rf.type === 'json_schema' && rf.json_schema) {
      const format = { type: 'json_schema' }
      if (rf.json_schema.name) {
        format.name = rf.json_schema.name
      }
      if (rf.json_schema.strict !== undefined) {
        format.strict = rf.json_schema.strict
      }
      if (rf.json_schema.schema) {
        format.schema = rf.json_schema.schema
      }
      return { format }
    }
    return {}
  }

  // 同名工具在定义、选择和历史中只映射一次，截断后保留唯一后缀。
  _shortenToolName(name) {
    if (!name || this._toolNameMap.has(name)) {
      return this._toolNameMap.get(name) ?? name
    }
    const limit = 64
    const last = name.lastIndexOf('__')
    const base = name.length > limit && name.startsWith('mcp__') && last > 3 ? `mcp__${name.slice(last + 2)}` : name
    let short = base.slice(0, limit)
    for (let i = 1; this._reverseToolNameMap.has(short); i++) {
      const suffix = `_${i}`
      short = base.slice(0, limit - suffix.length) + suffix
    }
    this._toolNameMap.set(name, short)
    this._reverseToolNameMap.set(short, name)
    return short
  }

  _restoreToolName(shortName) {
    return this._reverseToolNameMap.get(shortName) ?? shortName
  }
}
