import crypto from 'node:crypto'
import { parseLosslessJson } from '../../../common/lossless_json.js'
// Claude Messages ↔ OpenAI Responses 双向转换（对齐 CLIProxyAPI/sub2api 核心字段）
import * as thinkingMap from './relay_translator_thinking.js'
import { mergeClaudeMessageTurns } from '../relay_claude_message_turns.js'
import { extractSessionId } from '../relay_metadata_user_id_helper.js'
import { resolveResponsesConfiguration } from '../relay_responses_configuration.js'
import { responsesTextToClaudeOutputConfig } from './relay_translator_response_format.js'
import { TranslatorFormat, TranslatorQuality } from './relay_translator_formats.js'
import { registerTranslator } from './relay_translator_registry.js'
import { normalizeOpenAITokenUsage } from '../relay_request_detail_helper.js'
import { buildAnthropicClientErrorBody } from '../../../common/client_error_builder.js'
import { buildResponsesToolMap, visibleReplayText, unsupportedReplay } from './relay_translator_response_tools.js'
import {
  createClaudeFromResponsesStreamState,
  convertResponsesStreamEventToClaude,
} from './relay_translator_responses_stream.js'
export {
  createClaudeFromResponsesStreamState,
  convertResponsesStreamEventToClaude,
  finishClaudeFromResponsesStream,
} from './relay_translator_responses_stream.js'

const generateId = (prefix) => `${prefix}_${Math.random().toString(36).slice(2, 12)}`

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

const derivePromptCacheKey = (body, instructions) => {
  if (typeof body.prompt_cache_key === 'string' && body.prompt_cache_key.trim()) {
    return body.prompt_cache_key.trim()
  }
  const rawUserId = typeof body.metadata?.user_id === 'string' ? body.metadata.user_id.trim() : ''
  const sessionId = extractSessionId(rawUserId)
  if (sessionId) {
    return `cc_sess_${sessionId}`
  }
  if (rawUserId) {
    const userHash = crypto.createHash('sha256').update(rawUserId, 'utf8').digest('hex').slice(0, 32)
    return `cc_user_${userHash}`
  }
  if (typeof instructions === 'string' && instructions.trim()) {
    const sysHash = crypto.createHash('sha256').update(instructions, 'utf8').digest('hex').slice(0, 32)
    return `cc_sys_${sysHash}`
  }
  return ''
}

const safeJsonParse = (text, fallback = {}) => {
  if (typeof text !== 'string') {
    return text ?? fallback
  }
  try {
    return parseLosslessJson(text)
  } catch {
    return fallback
  }
}

const extractSystemText = (system) => {
  if (!system) {
    return ''
  }
  if (typeof system === 'string') {
    return system
  }
  if (Array.isArray(system)) {
    return system
      .filter((block) => block && block.type === 'text' && block.text)
      .map((block) => block.text)
      .join('\n\n')
  }
  return ''
}

const claudeContentToResponsesInputParts = (content) => {
  if (typeof content === 'string') {
    return [{ type: 'input_text', text: content }]
  }
  if (!Array.isArray(content)) {
    return [{ type: 'input_text', text: String(content ?? '') }]
  }
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') {
      continue
    }
    if (block.type === 'text') {
      parts.push(attachCacheControl({ type: 'input_text', text: block.text || '' }, block.cache_control))
    } else if (block.type === 'image' && block.source) {
      if (block.source.type === 'base64') {
        const mediaType = block.source.media_type || 'image/png'
        parts.push(
          attachCacheControl(
            {
              type: 'input_image',
              image_url: `data:${mediaType};base64,${block.source.data || ''}`,
            },
            block.cache_control,
          ),
        )
      } else if (block.source.type === 'url' && block.source.url) {
        parts.push(attachCacheControl({ type: 'input_image', image_url: block.source.url }, block.cache_control))
      } else {
        throw unsupportedReplay('This image source cannot be shared across providers')
      }
    } else if (block.type === 'document' && block.source) {
      const { source } = block
      if (source.type === 'text') {
        parts.push(attachCacheControl({ type: 'input_text', text: source.data ?? '' }, block.cache_control))
      } else if (source.type === 'content') {
        const nestedParts = claudeContentToResponsesInputParts(source.content)
        if (block.cache_control && nestedParts.length > 0 && !nestedParts.at(-1).cache_control) {
          attachCacheControl(nestedParts.at(-1), block.cache_control)
        }
        parts.push(...nestedParts)
      } else if (source.type === 'base64') {
        parts.push(
          attachCacheControl(
            {
              type: 'input_file',
              filename: block.title ?? 'document.pdf',
              file_data: `data:${source.media_type ?? 'application/pdf'};base64,${source.data ?? ''}`,
            },
            block.cache_control,
          ),
        )
      } else if (source.type === 'url') {
        parts.push(attachCacheControl({ type: 'input_file', file_url: source.url }, block.cache_control))
      } else {
        throw Object.assign(new Error('This document source cannot be shared across providers'), {
          statusCode: 400,
          code: 'unsupported_document_source',
        })
      }
    }
    if (block.type === 'tool_reference') {
      throw unsupportedReplay('Claude tool references require their original provider')
    }
    // tool_use / tool_result / thinking 在消息级处理
  }
  return parts.length > 0 ? parts : [{ type: 'input_text', text: '' }]
}

const responsesContentToClaude = (content) =>
  content.map((part) => {
    if (['input_text', 'output_text', 'text'].includes(part?.type)) {
      return attachCacheControl({ type: 'text', text: part.text ?? '' }, part.cache_control)
    }
    if (part?.type === 'refusal') {
      return attachCacheControl({ type: 'text', text: part.refusal ?? '' }, part.cache_control)
    }
    if (part?.type === 'input_image') {
      const url = part.image_url?.url ?? part.image_url
      if (typeof url !== 'string') {
        throw unsupportedReplay('Provider-scoped image IDs cannot be shared across providers')
      }
      const data = url.match(/^data:([^;]+);base64,([\s\S]+)$/)
      return attachCacheControl(
        {
          type: 'image',
          source: data ? { type: 'base64', media_type: data[1], data: data[2] } : { type: 'url', url },
        },
        part.cache_control,
      )
    }
    if (part?.type === 'input_file') {
      if (part.file_url) {
        return attachCacheControl({ type: 'document', source: { type: 'url', url: part.file_url } }, part.cache_control)
      }
      if (part.file_data) {
        const data = part.file_data.match(/^data:([^;]+);base64,([\s\S]+)$/)
        const mime = data?.[1] ?? 'application/pdf'
        if (mime === 'application/pdf') {
          return attachCacheControl(
            {
              type: 'document',
              source: { type: 'base64', media_type: mime, data: data?.[2] ?? part.file_data },
            },
            part.cache_control,
          )
        }
        if (mime.startsWith('text/')) {
          return attachCacheControl(
            {
              type: 'document',
              source: { type: 'text', media_type: 'text/plain', data: Buffer.from(data[2], 'base64').toString('utf8') },
            },
            part.cache_control,
          )
        }
      }
      throw unsupportedReplay('This provider-scoped or unsupported file cannot be shared across providers')
    }
    throw unsupportedReplay(`Content ${part?.type ?? 'unknown'} cannot be shared across providers`)
  })

export const convertClaudeRequestToResponses = (claudeRequest, options = {}) => {
  const body = claudeRequest && typeof claudeRequest === 'object' ? claudeRequest : {}
  const input = []
  const instructions = extractSystemText(body.system)

  for (const message of body.messages || []) {
    if (!message) {
      continue
    }
    if (message.role === 'user') {
      const { content } = message
      if (Array.isArray(content)) {
        const toolResults = content.filter((block) => block && block.type === 'tool_result')
        const other = content.filter((block) => block && block.type !== 'tool_result')
        for (const result of toolResults) {
          if (result.status === 'running') {
            throw unsupportedReplay('Responses cannot represent a running Claude tool. Send its final result instead.')
          }
          const parts = Array.isArray(result.content) ? claudeContentToResponsesInputParts(result.content) : null
          input.push(
            attachCacheControl(
              {
                type: 'function_call_output',
                call_id: result.tool_use_id,
                output:
                  result.is_error === true
                    ? parts
                      ? [{ type: 'input_text', text: '[tool_result is_error=true]' }, ...parts]
                      : `[tool_result is_error=true]\n${String(result.content ?? '')}`
                    : (parts ?? String(result.content ?? '')),
              },
              result.cache_control,
            ),
          )
        }
        if (other.length > 0) {
          input.push({
            type: 'message',
            role: 'user',
            content: claudeContentToResponsesInputParts(other),
          })
        }
      } else {
        input.push({
          type: 'message',
          role: 'user',
          content: claudeContentToResponsesInputParts(content),
        })
      }
      continue
    }

    if (message.role === 'assistant') {
      const { content } = message
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'thinking') {
            if (block.thinking) {
              input.push({
                type: 'message',
                role: 'assistant',
                content: [attachCacheControl({ type: 'output_text', text: block.thinking }, block.cache_control)],
              })
            }
          } else if (block?.type === 'text') {
            const previous = input.at(-1)
            const part = attachCacheControl({ type: 'output_text', text: block.text ?? '' }, block.cache_control)
            if (previous?.type === 'message' && previous.role === 'assistant') {
              previous.content.push(part)
            } else {
              input.push({ type: 'message', role: 'assistant', content: [part] })
            }
          } else if (block?.type === 'tool_use') {
            input.push(
              attachCacheControl(
                {
                  type: 'function_call',
                  call_id: block.id || generateId('call'),
                  name: block.name,
                  arguments: JSON.stringify(block.input ?? {}),
                },
                block.cache_control,
              ),
            )
          }
        }
      } else if (typeof content === 'string') {
        input.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: content }],
        })
      }
    }
  }

  const result = {
    model: body.model,
    input,
    stream: body.stream === true,
    store: false,
    parallel_tool_calls: options.parallelToolCalls !== false && body.tool_choice?.disable_parallel_tool_use !== true,
  }

  if (instructions) {
    result.instructions = instructions
  }

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    result.tools = body.tools
      .filter((tool) => tool && tool.name)
      .map((tool) => {
        if (tool.type && !['custom', 'function'].includes(tool.type)) {
          throw unsupportedReplay(`Claude server tool ${tool.type} cannot execute on a Responses backend`)
        }
        return attachCacheControl(
          {
            type: 'function',
            name: tool.name,
            description: tool.description || '',
            parameters: tool.input_schema || tool.parameters || { type: 'object', properties: {} },
            strict: tool.strict === true,
          },
          tool.cache_control,
        )
      })
  }

  if (body.tool_choice) {
    if (body.tool_choice.type === 'auto') {
      result.tool_choice = 'auto'
    } else if (body.tool_choice.type === 'any') {
      result.tool_choice = 'required'
    } else if (body.tool_choice.type === 'none') {
      result.tool_choice = 'none'
    } else if (body.tool_choice.type === 'tool' && body.tool_choice.name) {
      result.tool_choice = { type: 'function', name: body.tool_choice.name }
    }
  }

  const effectiveOutputConfig =
    body.messages?.findLast((message) => message?.output_config?.effort)?.output_config ?? body.output_config
  const effort = thinkingMap.claudeThinkingToEffort(body.thinking, effectiveOutputConfig)
  if (effort && effort !== 'none') {
    result.reasoning = {
      effort: effort === 'auto' ? 'medium' : effort,
      summary: 'auto',
    }
    result.include = ['reasoning.encrypted_content']
  }

  if (Number.isFinite(body.max_tokens)) {
    result.max_output_tokens = body.max_tokens
  }

  const promptCacheKey = derivePromptCacheKey(body, instructions)
  if (promptCacheKey) {
    result.prompt_cache_key = promptCacheKey
  }

  return result
}

export const convertResponsesRequestToClaude = (responsesRequest, options = {}) => {
  const body = resolveResponsesConfiguration(
    responsesRequest && typeof responsesRequest === 'object' ? responsesRequest : {},
  )
  const toolMap = buildResponsesToolMap(body)
  const messages = []
  const systemBlocks = []
  let hasSystemCacheControl = false
  if (typeof body.instructions === 'string' && body.instructions) {
    systemBlocks.push({ type: 'text', text: body.instructions })
  }

  const pushAssistantBlocks = (blocks) => {
    if (blocks.length === 0) {
      return
    }
    messages.push({ role: 'assistant', content: blocks })
  }

  const inputItems = Array.isArray(body.input)
    ? body.input
    : typeof body.input === 'string'
      ? [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: body.input }] }]
      : []

  let pendingAssistant = []

  const flushAssistant = () => {
    if (pendingAssistant.length > 0) {
      pushAssistantBlocks(pendingAssistant)
      pendingAssistant = []
    }
  }

  for (const item of inputItems) {
    if (!item || typeof item !== 'object') {
      continue
    }
    if (['compaction', 'agent_message'].includes(item.type)) {
      const text = visibleReplayText(item)
      flushAssistant()
      messages.push({ role: 'user', content: [{ type: 'text', text }] })
      continue
    }
    if (item.type === 'message' || item.role) {
      const role = item.role || 'user'
      if (role === 'system' || role === 'developer') {
        const { content } = item
        if (typeof content === 'string') {
          if (content) {
            const block = attachCacheControl({ type: 'text', text: content }, item.cache_control)
            if (block.cache_control) {
              hasSystemCacheControl = true
            }
            systemBlocks.push(block)
          }
        } else if (Array.isArray(content)) {
          for (const part of content) {
            if (part?.type === 'input_text' || part?.type === 'text') {
              const block = attachCacheControl({ type: 'text', text: part.text || '' }, part.cache_control)
              if (block.cache_control) {
                hasSystemCacheControl = true
              }
              systemBlocks.push(block)
            }
          }
          if (item.cache_control && systemBlocks.length > 0 && !systemBlocks.at(-1).cache_control) {
            attachCacheControl(systemBlocks.at(-1), item.cache_control)
            hasSystemCacheControl = true
          }
        }
        continue
      }
      if (role === 'assistant') {
        flushAssistant()
        const blocks = []
        const { content } = item
        if (typeof content === 'string') {
          blocks.push(attachCacheControl({ type: 'text', text: content }, item.cache_control))
        } else if (Array.isArray(content)) {
          for (const part of content) {
            if (part?.type === 'output_text' || part?.type === 'text') {
              blocks.push(attachCacheControl({ type: 'text', text: part.text || '' }, part.cache_control))
            }
          }
          if (item.cache_control && blocks.length > 0 && !blocks.at(-1).cache_control) {
            attachCacheControl(blocks.at(-1), item.cache_control)
          }
        }
        pendingAssistant.push(...blocks)
        continue
      }
      // user
      flushAssistant()
      const parts = []
      const { content } = item
      if (typeof content === 'string') {
        parts.push(attachCacheControl({ type: 'text', text: content }, item.cache_control))
      } else if (Array.isArray(content)) {
        for (const part of content) {
          if (!part) {
            continue
          }
          if (part.type === 'input_text' || part.type === 'text') {
            parts.push(attachCacheControl({ type: 'text', text: part.text || '' }, part.cache_control))
          } else if (part.type === 'input_image') {
            parts.push(...responsesContentToClaude([part]))
          } else if (part.type === 'input_file') {
            parts.push(...responsesContentToClaude([part]))
          } else {
            throw unsupportedReplay(`Content ${part.type} cannot be shared across providers`)
          }
        }
        if (item.cache_control && parts.length > 0 && !parts.at(-1).cache_control) {
          attachCacheControl(parts.at(-1), item.cache_control)
        }
      }
      messages.push({ role: 'user', content: parts.length ? parts : [{ type: 'text', text: '' }] })
      continue
    }

    if (['reasoning', 'compaction', 'agent_message'].includes(item.type)) {
      const text = visibleReplayText(item)
      if (text) {
        pendingAssistant.push({ type: 'text', text })
      }
      continue
    }

    if (item.type === 'function_call' || item.type === 'custom_tool_call' || item.type === 'tool_search_call') {
      if (item.encrypted_function_args?.length) {
        throw unsupportedReplay('Encrypted tool arguments require their original provider')
      }
      const name = item.type === 'tool_search_call' ? 'tool_search' : item.name
      pendingAssistant.push(
        attachCacheControl(
          {
            type: 'tool_use',
            id: item.call_id || item.id || generateId('toolu'),
            name: toolMap.name(name, item.namespace),
            input: item.type === 'custom_tool_call' ? { input: item.input ?? '' } : safeJsonParse(item.arguments, {}),
          },
          item.cache_control,
        ),
      )
      continue
    }

    if (['function_call_output', 'custom_tool_call_output', 'tool_search_output'].includes(item.type)) {
      if (item.type === 'tool_search_output' && !item.call_id) {
        continue
      }
      flushAssistant()
      messages.push({
        role: 'user',
        content: [
          attachCacheControl(
            {
              type: 'tool_result',
              tool_use_id: item.call_id,
              content: Array.isArray(item.output)
                ? responsesContentToClaude(item.output)
                : item.type === 'tool_search_output'
                  ? JSON.stringify(item.tools ?? [])
                  : typeof item.output === 'string'
                    ? item.output
                    : JSON.stringify(item.output ?? ''),
            },
            item.cache_control,
          ),
        ],
      })
    }
  }
  flushAssistant()

  const claude = {
    model: body.model,
    messages: mergeClaudeMessageTurns(messages),
    max_tokens: body.max_output_tokens || options.defaultMaxTokens || 4096,
    stream: body.stream === true,
  }

  if (systemBlocks.length > 0) {
    if (hasSystemCacheControl) {
      claude.system = systemBlocks
    } else {
      const joinedSystem = systemBlocks
        .map((block) => block.text)
        .filter(Boolean)
        .join('\n\n')
      if (joinedSystem) {
        claude.system = joinedSystem
      }
    }
  }

  if (Array.isArray(body.tools) || toolMap.tools.length > 0) {
    if (Array.isArray(body.tools) && body.tools.length > 0) {
      const cacheByName = new Map()
      for (const rawTool of body.tools) {
        const name = rawTool?.name || rawTool?.function?.name
        const cacheControl = normalizeCacheControl(rawTool?.cache_control || rawTool?.function?.cache_control)
        if (name && cacheControl) {
          cacheByName.set(name, cacheControl)
        }
      }
      claude.tools = toolMap.tools.map((tool) => {
        const cacheControl = tool?.name ? cacheByName.get(tool.name) : null
        return cacheControl && !tool.cache_control ? { ...tool, cache_control: cacheControl } : tool
      })
    } else {
      claude.tools = toolMap.tools
    }
  }

  const { toolChoice } = toolMap
  thinkingMap.rejectForcedClaudeToolChoice(claude.model, toolChoice)
  if (toolChoice === 'auto') {
    claude.tool_choice = { type: 'auto' }
  } else if (toolChoice === 'required') {
    claude.tool_choice = { type: 'any' }
  } else if (toolChoice === 'none') {
    claude.tool_choice = { type: 'none' }
  } else if (toolChoice?.type === 'function' && toolChoice.name) {
    claude.tool_choice = { type: 'tool', name: toolChoice.name }
  } else if (toolChoice !== undefined) {
    throw unsupportedReplay('This tool choice cannot execute on a Claude backend')
  }
  if (body.parallel_tool_calls === false && toolMap.tools.length > 0 && toolChoice !== 'none') {
    claude.tool_choice = { type: 'auto', ...claude.tool_choice, disable_parallel_tool_use: true }
  }

  const outputConfig = responsesTextToClaudeOutputConfig(body.text)
  if (outputConfig) {
    claude.output_config = outputConfig
  }
  const effort = body.reasoning?.effort
  if (effort) {
    const mapped = thinkingMap.responsesEffortToClaudeThinking(effort, claude.model)
    if (mapped?.thinking) {
      claude.thinking = mapped.thinking
    }
    if (mapped?.output_config) {
      claude.output_config = { ...claude.output_config, ...mapped.output_config }
    }
    thinkingMap.applyThinkingSamplingRules(claude, thinkingMap.isThinkingEnabled(claude.thinking))
  }

  return thinkingMap.normalizeClaudeRequestForModel(claude, claude.model)
}

export const convertResponsesResultToClaudeMessage = (responseData) => {
  const response = responseData?.response || responseData || {}
  if (response.error || response.status === 'failed' || response.status === 'cancelled') {
    return buildAnthropicClientErrorBody({ statusCode: 502, upstreamBody: response })
  }
  const output = Array.isArray(response.output) ? response.output : []
  const content = []
  let stopReason = 'end_turn'
  let hasRefusal = false

  for (const item of output) {
    if (!item) {
      continue
    }
    if (item.type === 'reasoning') {
      const text = Array.isArray(item.summary) ? item.summary.map((entry) => entry?.text || '').join('\n') : ''
      if (text) {
        content.push({ type: 'text', text })
      }
    } else if (item.type === 'message') {
      const parts = Array.isArray(item.content) ? item.content : []
      for (const part of parts) {
        if (part?.type === 'output_text') {
          content.push({ type: 'text', text: part.text || '' })
        } else if (part?.type === 'refusal') {
          content.push({ type: 'text', text: part.refusal ?? '' })
          hasRefusal = true
        }
      }
    } else if (item.type === 'function_call') {
      stopReason = 'tool_use'
      content.push({
        type: 'tool_use',
        id: item.call_id || item.id || generateId('toolu'),
        name: item.name,
        input: safeJsonParse(item.arguments, {}),
      })
    }
  }

  if (hasRefusal) {
    stopReason = 'refusal'
  }
  if (response.status === 'incomplete') {
    const reason = response.incomplete_details?.reason
    if (reason === 'max_output_tokens' || reason === 'max_tokens') {
      stopReason = 'max_tokens'
    } else if (reason === 'content_filter') {
      stopReason = 'refusal'
    } else {
      return buildAnthropicClientErrorBody({ statusCode: 502 })
    }
  }
  const usage = normalizeOpenAITokenUsage(response.usage ?? {})

  return {
    id: response.id || generateId('msg'),
    type: 'message',
    role: 'assistant',
    model: response.model,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      cache_read_input_tokens: usage.cacheReadTokens,
      cache_creation_input_tokens: usage.cacheCreateTokens,
    },
  }
}

export const registerClaudeResponsesTranslators = () => {
  registerTranslator({
    from: TranslatorFormat.claudeMessages,
    to: TranslatorFormat.openaiResponses,
    quality: TranslatorQuality.good,
    convertRequest: (request, options) => convertClaudeRequestToResponses(request, options),
    convertResponse: (response) => convertResponsesResultToClaudeMessage(response),
    createStreamState: () => createClaudeFromResponsesStreamState(),
    convertStreamChunk: (chunk, state) => convertResponsesStreamEventToClaude(chunk, state),
  })

  registerTranslator({
    from: TranslatorFormat.openaiResponses,
    to: TranslatorFormat.claudeMessages,
    quality: TranslatorQuality.good,
    convertRequest: (request, options) => convertResponsesRequestToClaude(request, options),
    convertResponse: (response) => convertResponsesResultToClaudeMessage(response),
  })
}
