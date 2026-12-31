import { parseLosslessJson } from '../../common/lossless_json.js'
import { logger } from '../../common/logger.js'
import { parseSSEEvent } from './relay_sse_parser.js'
import { claudeSchemaFailure } from './relay_claude_stream_state.js'
import { responsesTextToClaudeOutputConfig } from './translator/relay_translator_response_format.js'
import { LIMITS } from '../../infra/redis_key.js'
import * as thinkingMap from './translator/relay_translator_thinking.js'

const normalizeCacheControl = (cacheControl) => {
  if (!cacheControl || typeof cacheControl !== 'object') {
    return null
  }
  const normalized = { type: cacheControl.type || 'ephemeral' }
  if (typeof cacheControl.ttl === 'string' && cacheControl.ttl) {
    normalized.ttl = cacheControl.ttl
  }
  if (typeof cacheControl.scope === 'string' && cacheControl.scope) {
    normalized.scope = cacheControl.scope
  }
  return normalized
}

const attachCacheControl = (target, cacheControl) => {
  const normalized = normalizeCacheControl(cacheControl)
  if (normalized && target && typeof target === 'object') {
    target.cache_control = normalized
  }
  return target
}
/**
 * OpenAI 到 Claude 格式转换服务
 * 处理 OpenAI API 格式与 Claude API 格式之间的转换
 */

class OpenAIToClaudeConverter {
  constructor() {
    this.streamUsage = new Map()
    // 停止原因映射
    this.stopReasonMapping = {
      end_turn: 'stop',
      max_tokens: 'length',
      model_context_window_exceeded: 'length',
      refusal: 'content_filter',
      stop_sequence: 'stop',
      tool_use: 'tool_calls',
    }
  }

  /**
   * 将 OpenAI 请求格式转换为 Claude 格式
   * @param {Object} openaiRequest - OpenAI 格式的请求
   * @returns {Object} Claude 格式的请求
   */
  convertRequest(openaiRequest) {
    const maxTokens = openaiRequest.max_tokens || openaiRequest.max_completion_tokens || 4096
    const claudeRequest = {
      model: openaiRequest.model,
      messages: this._convertMessages(openaiRequest.messages),
      max_tokens: maxTokens,
      temperature: openaiRequest.temperature,
      top_p: openaiRequest.top_p,
      stream: openaiRequest.stream || false,
    }

    // 定义 Claude Code 的默认系统提示词
    const claudeCodeSystemMessage = "You are Claude Code, Anthropic's official CLI for Claude."

    // 如果 OpenAI 请求中包含系统消息,提取并检查
    const systemInfo = this._extractSystemMessageWithCache(openaiRequest.messages)
    const systemMessage = systemInfo.text
    if (systemMessage && systemMessage.includes('You are currently in Xcode')) {
      // Xcode 系统提示词（若带 cache_control 转为数组块保留断点）
      claudeRequest.system = systemInfo.hasCacheControl ? systemInfo.blocks : systemMessage
      logger.info(`Xcode request detected, using Xcode system prompt (${systemMessage.length} chars)`)
    } else {
      // 使用 Claude Code 默认系统提示词
      claudeRequest.system = claudeCodeSystemMessage
      logger.debug(`Using Claude Code default system prompt${systemMessage ? '(ignored custom prompt)' : ''}`)
    }

    // 处理停止序列
    if (openaiRequest.stop) {
      claudeRequest.stop_sequences = Array.isArray(openaiRequest.stop) ? openaiRequest.stop : [openaiRequest.stop]
    }

    // 处理工具调用
    if (openaiRequest.tools) {
      claudeRequest.tools = this._convertTools(openaiRequest.tools)
      if (openaiRequest.tool_choice) {
        claudeRequest.tool_choice = this._convertToolChoice(openaiRequest.tool_choice)
      }
    }

    const format = openaiRequest.response_format
    const output = responsesTextToClaudeOutputConfig({
      format: format?.type === 'json_schema' ? { type: format.type, schema: format.json_schema?.schema } : format,
    })
    if (output) {
      claudeRequest.output_config = output
    }

    // reasoning_effort / 模型后缀 → Claude thinking + output_config.effort
    this._applyThinkingFromOpenAI(claudeRequest, openaiRequest)
    thinkingMap.rejectForcedClaudeToolChoice(claudeRequest.model, openaiRequest.tool_choice)
    thinkingMap.normalizeClaudeRequestForModel(claudeRequest, claudeRequest.model)

    // thinking 开启时采样参数冲突处理；forced tool_choice 时剥离 thinking
    if (thinkingMap.isThinkingEnabled(claudeRequest.thinking)) {
      const forcedTool =
        claudeRequest.tool_choice &&
        (claudeRequest.tool_choice.type === 'any' || claudeRequest.tool_choice.type === 'tool')
      if (forcedTool) {
        delete claudeRequest.thinking
        if (claudeRequest.output_config) {
          delete claudeRequest.output_config.effort
          if (Object.keys(claudeRequest.output_config).length === 0) {
            delete claudeRequest.output_config
          }
        }
      } else {
        thinkingMap.applyThinkingSamplingRules(claudeRequest, true)
        // budget 必须满足：>=1024 且 < max_tokens；max_tokens<=1024 时无法同时满足，降级 adaptive
        if (claudeRequest.thinking?.type === 'enabled' && Number.isFinite(claudeRequest.thinking.budget_tokens)) {
          const maxTokensLimit = Number(claudeRequest.max_tokens)
          if (!Number.isFinite(maxTokensLimit) || maxTokensLimit <= 1024) {
            claudeRequest.thinking = { type: 'adaptive' }
          } else if (claudeRequest.thinking.budget_tokens >= maxTokensLimit) {
            const capped = maxTokensLimit - 1
            if (capped < 1024) {
              claudeRequest.thinking = { type: 'adaptive' }
            } else {
              claudeRequest.thinking.budget_tokens = Math.min(claudeRequest.thinking.budget_tokens, capped)
            }
          }
        }
      }
    }

    // OpenAI 特有的参数已在转换过程中被忽略
    // 包括: n, presence_penalty, frequency_penalty, logit_bias, user

    logger.debug('Converted OpenAI request to Claude format:', {
      model: claudeRequest.model,
      messageCount: claudeRequest.messages.length,
      hasSystem: !!claudeRequest.system,
      stream: claudeRequest.stream,
      hasThinking: !!claudeRequest.thinking,
    })

    return claudeRequest
  }

  _applyThinkingFromOpenAI(claudeRequest, openaiRequest) {
    const suffix = thinkingMap.parseThinkingModelSuffix(openaiRequest.model)
    if (suffix.baseModel && suffix.baseModel !== openaiRequest.model) {
      claudeRequest.model = suffix.baseModel
    }
    if (suffix.forceOff) {
      claudeRequest.thinking = { type: 'disabled' }
      return
    }

    let effort = openaiRequest.reasoning_effort || openaiRequest.reasoning?.effort || suffix.effort
    if (!effort && Number.isFinite(suffix.budget)) {
      const mapped = thinkingMap.convertBudgetToLevel(suffix.budget)
      effort = mapped.ok ? mapped.level : null
    }
    if (!effort) {
      return
    }

    const mapped = thinkingMap.effortToClaudeThinking(effort, {
      supportsAdaptive: true,
      modelId: claudeRequest.model,
    })
    if (!mapped) {
      return
    }
    if (mapped.thinking) {
      claudeRequest.thinking = mapped.thinking
    }
    if (mapped.output_config) {
      claudeRequest.output_config = {
        ...(claudeRequest.output_config || {}),
        ...mapped.output_config,
      }
    }
    if (Number.isFinite(suffix.budget) && claudeRequest.thinking?.type === 'enabled') {
      claudeRequest.thinking.budget_tokens = suffix.budget
    }
  }

  /**
   * 将 Claude 响应格式转换为 OpenAI 格式
   * @param {Object} claudeResponse - Claude 格式的响应
   * @param {String} requestModel - 原始请求的模型名
   * @returns {Object} OpenAI 格式的响应
   */
  convertResponse(claudeResponse, requestModel) {
    if (claudeResponse.stop_reason === 'schema_enforcement_failed') {
      return { error: claudeSchemaFailure }
    }
    const timestamp = Math.floor(Date.now() / 1000)

    const openaiResponse = {
      id: `chatcmpl-${this._generateId()}`,
      object: 'chat.completion',
      created: timestamp,
      model: requestModel || 'gpt-4',
      choices: [
        {
          index: 0,
          message: this._convertClaudeMessage(claudeResponse),
          finish_reason: this._mapStopReason(claudeResponse.stop_reason),
        },
      ],
      usage: this._convertUsage(claudeResponse.usage),
    }

    logger.debug('Converted Claude response to OpenAI format:', {
      responseId: openaiResponse.id,
      finishReason: openaiResponse.choices[0].finish_reason,
      usage: openaiResponse.usage,
    })

    return openaiResponse
  }

  /**
   * 转换流式响应的单个数据块
   * @param {String} chunk - Claude SSE 数据块
   * @param {String} requestModel - 原始请求的模型名
   * @param {String} sessionId - 会话ID
   * @returns {String} OpenAI 格式的 SSE 数据块
   */
  convertStreamChunk(chunk, requestModel, sessionId, { includeUsage = false, guardTools = false } = {}) {
    const frames = chunk.split(/\r\n\r\n|\r\n\n|\n\r\n|\n\n|\r\r/)
    const chunks = []
    const state = this.streamUsage.get(sessionId) ?? { input: 0, cacheRead: 0, cacheCreate: 0 }
    this.streamUsage.set(sessionId, state)
    for (const frame of frames) {
      const event = parseSSEEvent(frame)
      if (event.type === 'done' || event.data?.type === 'message_stop') {
        if (!state.failed) {
          if (state.usageChunk) {
            chunks.push(`data: ${JSON.stringify(state.usageChunk)}\n\n`)
          }
          chunks.push('data: [DONE]\n\n')
        }
        this.streamUsage.delete(sessionId)
        break
      }
      if (event.type !== 'data' || state.failed) {
        continue
      }
      const { data } = event
      const converted = this._convertStreamEvent(data, requestModel, sessionId, state)
      if (!converted) {
        continue
      }
      if (converted.error) {
        state.failed = true
      } else {
        const choice = converted.choices[0]
        if (guardTools && choice.delta.tool_calls) {
          const [call] = choice.delta.tool_calls
          state.tools ??= new Map()
          if (call.id) {
            state.tools.set(call.index, call)
          } else {
            const args = call.function.arguments
            state.toolBytes = (state.toolBytes ?? 0) + Buffer.byteLength(args)
            if (state.toolBytes > LIMITS.responsesContextBytes) {
              throw new Error('Tool arguments exceed the bridge resource budget')
            }
            state.tools.get(call.index).function.arguments += args
          }
          continue
        }
        if (choice.finish_reason === 'tool_calls' && state.tools) {
          choice.delta.tool_calls = [...state.tools.values()]
        }
        if (includeUsage) {
          if (converted.usage) {
            state.usageChunk = { ...converted, choices: [] }
          }
          converted.usage = null
        } else {
          delete converted.usage
        }
      }
      chunks.push(`data: ${JSON.stringify(converted)}\n\n`)
    }
    return chunks.join('')
  }

  /**
   * 提取系统消息
   */
  _extractSystemMessage(messages) {
    return this._extractSystemMessageWithCache(messages).text
  }

  _extractSystemMessageWithCache(messages) {
    const systemMessages = (messages || []).filter((msg) => msg && msg.role === 'system')
    if (systemMessages.length === 0) {
      return { text: null, blocks: [], hasCacheControl: false }
    }

    const blocks = []
    let hasCacheControl = false
    for (const msg of systemMessages) {
      if (typeof msg.content === 'string') {
        const block = attachCacheControl({ type: 'text', text: msg.content }, msg.cache_control)
        if (block.cache_control) {
          hasCacheControl = true
        }
        blocks.push(block)
      } else if (Array.isArray(msg.content)) {
        for (const item of msg.content) {
          if (item && item.type === 'text' && typeof item.text === 'string') {
            const block = attachCacheControl({ type: 'text', text: item.text }, item.cache_control)
            if (block.cache_control) {
              hasCacheControl = true
            }
            blocks.push(block)
          }
        }
        if (msg.cache_control && blocks.length > 0 && !blocks.at(-1).cache_control) {
          attachCacheControl(blocks.at(-1), msg.cache_control)
          hasCacheControl = true
        }
      }
    }

    const text = blocks.map((block) => block.text).join('\n\n')
    return { text: text || null, blocks, hasCacheControl }
  }

  /**
   * 转换消息格式
   */
  _convertMessages(messages) {
    const claudeMessages = []

    for (const msg of messages) {
      // 跳过系统/developer 消息（system 字段处理；developer 并入 user 指令由调用方决定）
      if (msg.role === 'system') {
        continue
      }

      // 转换角色名称
      let role = msg.role === 'user' || msg.role === 'developer' ? 'user' : 'assistant'
      if (msg.role === 'developer') {
        role = 'user'
      }

      // 转换消息内容
      const { content: rawContent } = msg
      const msgCacheControl = normalizeCacheControl(msg.cache_control)
      let content

      if (typeof rawContent === 'string') {
        content = msgCacheControl ? [{ type: 'text', text: rawContent, cache_control: msgCacheControl }] : rawContent
      } else if (Array.isArray(rawContent)) {
        // 处理多模态内容
        content = this._convertMultimodalContent(rawContent)
        if (msgCacheControl && content.length > 0 && !content.at(-1)?.cache_control) {
          attachCacheControl(content.at(-1), msgCacheControl)
        }
      } else if (rawContent === null || rawContent === undefined) {
        content = []
      } else {
        content = JSON.stringify(rawContent)
      }

      const claudeMsg = {
        role,
        content,
      }

      // assistant reasoning_content → thinking 块（仅 assistant；无 signature 时不伪造）
      // 有 signature 才作为可回放 thinking；否则降级为不入 thinking（避免非法 signature）
      const reasoningText =
        role === 'assistant' && typeof msg.reasoning_content === 'string' ? msg.reasoning_content.trim() : ''

      // 处理工具调用
      if (msg.tool_calls) {
        const toolBlocks = this._convertToolCalls(msg.tool_calls)
        const blocks = []
        if (reasoningText && msg.thinking_signature) {
          blocks.push({
            type: 'thinking',
            thinking: reasoningText,
            signature: msg.thinking_signature,
          })
        }
        if (typeof content === 'string' && content) {
          blocks.push({ type: 'text', text: content })
        } else if (Array.isArray(content)) {
          blocks.push(...content)
        }
        blocks.push(...toolBlocks)
        claudeMsg.content = blocks
      } else if (reasoningText && msg.thinking_signature && role === 'assistant') {
        const blocks = [
          {
            type: 'thinking',
            thinking: reasoningText,
            signature: msg.thinking_signature,
          },
        ]
        if (typeof content === 'string' && content) {
          blocks.push({ type: 'text', text: content })
        } else if (Array.isArray(content)) {
          blocks.push(...content)
        } else {
          blocks.push({ type: 'text', text: '' })
        }
        claudeMsg.content = blocks
      }

      // 处理工具响应
      if (msg.role === 'tool') {
        claudeMsg.role = 'user'
        claudeMsg.content = [
          attachCacheControl(
            {
              type: 'tool_result',
              tool_use_id: msg.tool_call_id,
              content: msg.content,
            },
            msg.cache_control,
          ),
        ]
      }

      claudeMessages.push(claudeMsg)
    }

    return claudeMessages
  }

  /**
   * 转换多模态内容
   */
  _convertMultimodalContent(content) {
    return content.map((item) => {
      if (item.type === 'text') {
        return attachCacheControl(
          {
            type: 'text',
            text: item.text,
          },
          item.cache_control,
        )
      } else if (item.type === 'image_url') {
        const imageUrl = item.image_url.url

        // 检查是否是 base64 格式的图片
        if (imageUrl.startsWith('data:')) {
          // 解析 data URL: data:image/jpeg;base64,/9j/4AAQ...
          const matches = imageUrl.match(/^data:([^;]+);base64,(.+)$/)
          if (matches) {
            const mediaType = matches[1] // e.g., 'image/jpeg', 'image/png'
            const base64Data = matches[2]

            return attachCacheControl(
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: mediaType,
                  data: base64Data,
                },
              },
              item.cache_control,
            )
          } else {
            // 如果格式不正确，尝试使用默认处理
            logger.warn('Invalid base64 image format, using default parsing')
            return attachCacheControl(
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: 'image/jpeg',
                  data: imageUrl.split(',')[1] || '',
                },
              },
              item.cache_control,
            )
          }
        } else {
          // 官方 Messages 支持 url source；优先透传 URL，避免无脑拒绝
          return attachCacheControl(
            {
              type: 'image',
              source: {
                type: 'url',
                url: imageUrl,
              },
            },
            item.cache_control,
          )
        }
      }
      return item
    })
  }

  /**
   * 转换工具定义
   */
  _convertTools(tools) {
    return tools.map((tool) => {
      if (tool.type === 'function') {
        return attachCacheControl(
          {
            name: tool.function.name,
            description: tool.function.description,
            input_schema: tool.function.parameters,
            ...(tool.function.strict === true && { strict: true }),
          },
          tool.cache_control || tool.function.cache_control,
        )
      }
      return tool
    })
  }

  /**
   * 转换工具选择
   */
  _convertToolChoice(toolChoice) {
    if (toolChoice === 'none') {
      return { type: 'none' }
    }
    if (toolChoice === 'auto') {
      return { type: 'auto' }
    }
    if (toolChoice === 'required') {
      return { type: 'any' }
    }
    if (toolChoice.type === 'function') {
      return {
        type: 'tool',
        name: toolChoice.function.name,
      }
    }
    return { type: 'auto' }
  }

  /**
   * 转换工具调用
   */
  _convertToolCalls(toolCalls) {
    return toolCalls.map((tc) => ({
      type: 'tool_use',
      id: tc.id,
      name: tc.function.name,
      input: parseLosslessJson(tc.function.arguments),
    }))
  }

  /**
   * 转换 Claude 消息为 OpenAI 格式
   */
  _convertClaudeMessage(claudeResponse) {
    const message = {
      role: 'assistant',
      content: null,
    }

    // 处理内容
    if (claudeResponse.content) {
      if (typeof claudeResponse.content === 'string') {
        message.content = claudeResponse.content
      } else if (Array.isArray(claudeResponse.content)) {
        // 提取文本内容和工具调用
        const textParts = []
        const toolCalls = []
        const reasoningParts = []
        let thinkingSignature = null

        for (const item of claudeResponse.content) {
          if (item.type === 'text') {
            textParts.push(item.text)
          } else if (item.type === 'thinking') {
            // 仅 assistant thinking → reasoning_content；redacted_thinking 永不映射明文
            if (typeof item.thinking === 'string' && item.thinking.trim()) {
              reasoningParts.push(item.thinking)
            }
            if (typeof item.signature === 'string' && item.signature) {
              thinkingSignature = item.signature
            }
          } else if (item.type === 'redacted_thinking') {
            // 显式忽略
          } else if (item.type === 'tool_use') {
            toolCalls.push({
              id: item.id,
              type: 'function',
              function: {
                name: item.name,
                arguments: JSON.stringify(item.input || {}),
              },
            })
          }
        }

        message.content = textParts.join('') || null
        if (toolCalls.length > 0) {
          message.tool_calls = toolCalls
        }
        if (reasoningParts.length > 0) {
          message.reasoning_content = reasoningParts.join('\n\n')
        }
        if (thinkingSignature) {
          message.thinking_signature = thinkingSignature
        }
      }
    }

    return message
  }

  /**
   * 转换停止原因
   */
  _mapStopReason(claudeReason) {
    return this.stopReasonMapping[claudeReason] || 'stop'
  }

  /**
   * 转换使用统计
   */
  _convertUsage(claudeUsage) {
    if (!claudeUsage) {
      return undefined
    }

    const inputTokens = claudeUsage.input_tokens || 0
    const outputTokens = claudeUsage.output_tokens || 0
    const cacheRead = claudeUsage.cache_read_input_tokens || 0
    const cacheCreation = claudeUsage.cache_creation_input_tokens || 0
    // OpenAI 语义：prompt_tokens 通常含缓存；Anthropic input_tokens 多为未缓存增量
    const promptTokens = inputTokens + cacheRead + cacheCreation

    const usage = {
      prompt_tokens: promptTokens,
      completion_tokens: outputTokens,
      total_tokens: promptTokens + outputTokens,
    }

    if (cacheRead > 0 || cacheCreation > 0) {
      usage.prompt_tokens_details = {
        cached_tokens: cacheRead,
        cache_write_tokens: cacheCreation > 0 ? cacheCreation : undefined,
      }
      // 便于网关内部记账的原始 Anthropic 字段
      usage.cache_read_input_tokens = cacheRead
      usage.cache_creation_input_tokens = cacheCreation
      if (claudeUsage.cache_creation && typeof claudeUsage.cache_creation === 'object') {
        usage.cache_creation = claudeUsage.cache_creation
      }
    }

    const thinking = claudeUsage.output_tokens_details?.thinking_tokens
    if (thinking !== undefined && thinking !== null) {
      usage.completion_tokens_details = { reasoning_tokens: thinking }
    }
    return usage
  }

  /**
   * 转换流式事件
   */
  _convertStreamEvent(event, requestModel, sessionId, streamState = {}) {
    const timestamp = Math.floor(Date.now() / 1000)
    const baseChunk = {
      id: sessionId,
      object: 'chat.completion.chunk',
      created: timestamp,
      model: requestModel || 'gpt-4',
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: null,
        },
      ],
    }

    // 根据事件类型处理
    if (event.type === 'message_start') {
      // 处理消息开始事件，发送角色信息
      baseChunk.choices[0].delta.role = 'assistant'
      const usage = event.message?.usage
      if (usage) {
        streamState.thinking = usage.output_tokens_details?.thinking_tokens
        streamState.input = Number(usage.input_tokens) || 0
        streamState.cacheRead = Number(usage.cache_read_input_tokens) || 0
        streamState.cacheCreate = Number(usage.cache_creation_input_tokens) || 0
      }
      return baseChunk
    } else if (event.type === 'content_block_start' && event.content_block) {
      if (event.content_block.type === 'text') {
        baseChunk.choices[0].delta.content = event.content_block.text || ''
      } else if (event.content_block.type === 'thinking') {
        // thinking 开始：若有预填文本则作为 reasoning_content
        if (event.content_block.thinking) {
          baseChunk.choices[0].delta.reasoning_content = event.content_block.thinking
        } else {
          return null
        }
      } else if (event.content_block.type === 'redacted_thinking') {
        return null
      } else if (event.content_block.type === 'tool_use') {
        // 开始工具调用：按 OpenAI 规范从 0 顺序分配 tool_calls index（不复用 Anthropic content_block.index）
        if (!streamState.toolIndexByBlock) {
          streamState.toolIndexByBlock = new Map()
          streamState.nextToolIndex = 0
        }
        const blockIdx = event.index ?? 0
        let toolIndex = streamState.toolIndexByBlock.get(blockIdx)
        if (toolIndex === undefined) {
          toolIndex = streamState.nextToolIndex
          streamState.nextToolIndex += 1
          streamState.toolIndexByBlock.set(blockIdx, toolIndex)
        }
        baseChunk.choices[0].delta.tool_calls = [
          {
            index: toolIndex,
            id: event.content_block.id,
            type: 'function',
            function: {
              name: event.content_block.name,
              arguments: '',
            },
          },
        ]
      }
    } else if (event.type === 'content_block_delta' && event.delta) {
      if (event.delta.type === 'text_delta') {
        baseChunk.choices[0].delta.content = event.delta.text || ''
      } else if (event.delta.type === 'thinking_delta') {
        baseChunk.choices[0].delta.reasoning_content = event.delta.thinking || ''
      } else if (event.delta.type === 'signature_delta') {
        // signature 完整替换语义，挂到 delta 扩展字段供客户端可选保存
        baseChunk.choices[0].delta.thinking_signature = event.delta.signature || ''
      } else if (event.delta.type === 'input_json_delta') {
        // 工具调用参数的增量更新
        const blockIdx = event.index ?? 0
        const toolIndex = streamState.toolIndexByBlock?.get(blockIdx) ?? blockIdx
        baseChunk.choices[0].delta.tool_calls = [
          {
            index: toolIndex,
            function: {
              arguments: event.delta.partial_json || '',
            },
          },
        ]
      }
    } else if (event.type === 'message_delta' && event.delta) {
      if (event.delta.stop_reason === 'schema_enforcement_failed') {
        return { error: claudeSchemaFailure }
      }
      if (event.delta.stop_reason) {
        baseChunk.choices[0].finish_reason = this._mapStopReason(event.delta.stop_reason)
      }
      if (event.usage) {
        streamState.thinking = event.usage.output_tokens_details?.thinking_tokens ?? streamState.thinking
        baseChunk.usage = this._convertUsage({
          ...event.usage,
          output_tokens_details: { thinking_tokens: streamState.thinking },
          input_tokens: streamState.input,
          cache_read_input_tokens: streamState.cacheRead,
          cache_creation_input_tokens: streamState.cacheCreate,
        })
      }
    } else if (event.type === 'error') {
      return { error: event.error || { type: 'server_error', message: 'Upstream stream error' } }
    } else {
      // 忽略其他类型的事件
      return null
    }

    return baseChunk
  }

  /**
   * 生成随机 ID
   */
  _generateId() {
    return Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15)
  }
}

export const openaiToClaude = new OpenAIToClaudeConverter()
