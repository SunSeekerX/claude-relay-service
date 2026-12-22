import crypto from 'node:crypto'
import { extractSafeMessage } from '../../common/client_error_builder.js'

const GROK_GATEWAY_MESSAGES = {
  grok_binding_group_unavailable:
    '绑定的 Grok 分组暂无可用资源，请联系管理员 / No resources are available in the bound Grok group. Please contact the administrator.',
  grok_binding_dedicated_unavailable:
    '绑定的 Grok 专属账号不可用，请联系管理员 / The dedicated Grok account is unavailable. Please contact the administrator.',
  grok_binding_unavailable:
    '绑定的 Grok 服务不可用，请联系管理员 / The bound Grok service is unavailable. Please contact the administrator.',
  grok_pool_exhausted: 'Grok 暂无可用资源，请稍后重试 / No Grok resources are available. Please retry later.',
  grok_video_task_not_found:
    '视频任务不存在、已过期或不属于当前 API Key / The video task was not found, expired, or belongs to another API key.',
  invalid_image_size:
    '图片尺寸不受支持，请使用 aspect_ratio 和 resolution / Unsupported image size. Use aspect_ratio and resolution.',
  reservation_unavailable:
    '暂时无法预留费用，请稍后重试 / Cost reservation is temporarily unavailable. Please retry later.',
  prepaid_balance_reserved:
    '可用预付费余额不足，请等待正在执行的请求结算或充值 / Insufficient available prepaid balance. Wait for pending requests to settle or recharge.',
  cost_reservation_limit_exceeded: '预留费用将超出额度限制 / The cost reservation would exceed your spending limit.',
  400: 'Grok 请求或模型不符合当前分组配置 / The Grok request or model is not supported by the current group.',
  402: '当前可用额度不足，请稍后重试或联系管理员 / Insufficient available quota. Retry later or contact the administrator.',
  403: '当前 Grok 服务访问受限，请联系管理员 / Access to Grok is restricted. Please contact the administrator.',
  404: 'Grok 绑定配置不可用，请联系管理员 / The Grok binding is unavailable. Please contact the administrator.',
  429: 'Grok 请求频率受限，请稍后重试 / Grok rate limit reached. Please retry later.',
}

export const getGrokGatewayMessage = (error) => {
  const { statusCode, code } = error
  if (Object.hasOwn(GROK_GATEWAY_MESSAGES, code)) {
    return GROK_GATEWAY_MESSAGES[code]
  }
  return code && statusCode < 500 ? extractSafeMessage(error.message) : GROK_GATEWAY_MESSAGES[statusCode]
}

const IMAGE_SIZE_ALIASES = {
  '256x256': '1:1',
  '512x512': '1:1',
  '1024x1024': '1:1',
  '1536x1024': '3:2',
  '1024x1536': '2:3',
  '1792x1024': '16:9',
  '1024x1792': '9:16',
  '2048x2048': '1:1',
}

export const normalizeGrokImageBody = (body) => {
  const result = { ...body }
  if (result.size === undefined || result.size === null) {
    return result
  }
  const size = String(result.size).trim().toLowerCase()
  if (size !== 'auto' && !IMAGE_SIZE_ALIASES[size]) {
    throw Object.assign(new Error('Unsupported image size; use aspect_ratio and resolution'), {
      statusCode: 400,
      code: 'invalid_image_size',
    })
  }
  if (result.aspect_ratio === undefined && size !== 'auto') {
    result.aspect_ratio = IMAGE_SIZE_ALIASES[size]
  }
  if (result.resolution === undefined && size === '2048x2048') {
    result.resolution = '2k'
  }
  delete result.size
  return result
}
/**
 * Grok 协议增强：
 * - chat↔responses 桥
 * - tool protocol 规范化
 * - SSE ping 过滤
 * - 原生 compact 契约
 * - 405 / encrypted_content 判定
 * 对齐 sub2api openai_gateway_grok_* 核心契约
 */

export const stripSsePingFrames = (chunkText) => {
  if (!chunkText || typeof chunkText !== 'string') {
    return chunkText
  }
  const events = chunkText.split(/\n\n/)
  const kept = []
  for (const event of events) {
    if (!event.trim()) {
      continue
    }
    const lower = event.toLowerCase()
    if (
      lower.includes('event: ping') ||
      lower.includes('"type":"ping"') ||
      lower.includes('"type": "ping"') ||
      lower.includes('event: heartbeat')
    ) {
      continue
    }
    kept.push(event)
  }
  if (kept.length === 0) {
    return ''
  }
  return `${kept.join('\n\n')}\n\n`
}

// 校验工具名：必须是非空字符串
const isValidToolName = (name) => typeof name === 'string' && name.trim().length > 0

export const isChatBridgeEligible = (body) => {
  if (!body || typeof body !== 'object') {
    return { ok: false, reason: 'invalid_body' }
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return { ok: false, reason: 'no_messages' }
  }
  // 无法保留的 Chat 参数继续走原生 Chat，不静默丢弃
  const supportedFields = new Set([
    'model',
    'messages',
    'stream',
    'stream_options',
    'temperature',
    'top_p',
    'max_tokens',
    'max_completion_tokens',
    'tools',
    'tool_choice',
    'user',
    'metadata',
    'prompt_cache_key',
    'response_format',
    'parallel_tool_calls',
    'service_tier',
  ])
  for (const [field, value] of Object.entries(body)) {
    if (value !== null && value !== undefined && !supportedFields.has(field)) {
      return { ok: false, reason: `unsupported_${field}` }
    }
  }
  if (body.stream_options && Object.keys(body.stream_options).some((key) => key !== 'include_usage')) {
    return { ok: false, reason: 'unsupported_stream_options' }
  }
  if (body.tools) {
    if (!Array.isArray(body.tools)) {
      return { ok: false, reason: 'invalid_tools' }
    }
    for (const tool of body.tools) {
      if (!tool || typeof tool !== 'object') {
        return { ok: false, reason: 'invalid_tool' }
      }
      // DEC_20260913_155429 支持 Chat function 形态与 Responses 顶层 name 形态
      if (tool.type === 'function') {
        if (isValidToolName(tool.function?.name) || isValidToolName(tool.name)) {
          continue
        }
        return { ok: false, reason: 'invalid_tool_function' }
      }
      if (tool.type === 'web_search' || tool.type === 'x_search') {
        continue
      }
      return { ok: false, reason: 'unsupported_tool_type' }
    }
  }
  if (body.tool_choice !== undefined && body.tool_choice !== null) {
    if (typeof body.tool_choice === 'string') {
      if (!['auto', 'none', 'required'].includes(body.tool_choice)) {
        return { ok: false, reason: 'unsupported_tool_choice' }
      }
    } else if (typeof body.tool_choice === 'object') {
      const choiceName = body.tool_choice.function?.name || body.tool_choice.name
      if (body.tool_choice.type !== 'function' || !isValidToolName(choiceName)) {
        return { ok: false, reason: 'unsupported_tool_choice' }
      }
    } else {
      return { ok: false, reason: 'unsupported_tool_choice' }
    }
  }
  for (const message of body.messages) {
    if (!message || !message.role) {
      return { ok: false, reason: 'invalid_message' }
    }
    if (!['system', 'user', 'assistant', 'tool', 'developer'].includes(message.role)) {
      return { ok: false, reason: 'unsupported_role' }
    }
    if (message.role === 'tool' && !message.tool_call_id) {
      return { ok: false, reason: 'invalid_tool_call_id' }
    }
    if (message.role === 'assistant' && message.tool_calls) {
      if (!Array.isArray(message.tool_calls)) {
        return { ok: false, reason: 'invalid_tool_calls' }
      }
      for (const call of message.tool_calls) {
        if (!call?.id || call.type !== 'function' || !isValidToolName(call.function?.name)) {
          return { ok: false, reason: 'invalid_tool_calls' }
        }
      }
    }
  }
  return { ok: true, reason: 'eligible' }
}

// tool protocol：规范化 chat tools → responses tools
// DEC_20260912_232856 保持 chat→responses 桥接，补全 tools 顶层 name 避免 422
export const normalizeToolsForResponses = (tools) => {
  if (!Array.isArray(tools)) {
    return tools
  }
  const normalized = []
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') {
      continue
    }

    // 已是 Responses 形态（顶层 name）
    if (tool.type === 'function' && isValidToolName(tool.name) && !tool.function) {
      normalized.push({
        type: 'function',
        name: tool.name.trim(),
        description: tool.description,
        parameters: tool.parameters,
        strict: tool.strict,
      })
      continue
    }

    // Chat Completions 形态：{ type:'function', function:{ name } }
    if (tool.type === 'function' && isValidToolName(tool.function?.name)) {
      normalized.push({
        type: 'function',
        name: String(tool.function.name).trim(),
        description: tool.function.description,
        parameters: tool.function.parameters,
        strict: tool.function.strict,
      })
      continue
    }

    // 缺 type 但带 function.name
    if (!tool.type && isValidToolName(tool.function?.name)) {
      normalized.push({
        type: 'function',
        name: String(tool.function.name).trim(),
        description: tool.function.description,
        parameters: tool.function.parameters,
        strict: tool.function.strict,
      })
      continue
    }

    // 官方内置搜索工具原样保留
    if (tool.type === 'web_search' || tool.type === 'x_search') {
      normalized.push({ ...tool })
      continue
    }

    // 缺 name 的 function 工具直接丢弃，避免上游 422 missing field name
  }
  return normalized
}

const normalizeToolChoiceForResponses = (toolChoice) => {
  if (toolChoice === undefined || toolChoice === null) {
    return toolChoice
  }
  if (typeof toolChoice === 'string') {
    return toolChoice
  }
  if (toolChoice.type === 'function' && toolChoice.function?.name) {
    return { type: 'function', name: toolChoice.function.name }
  }
  return toolChoice
}

// messages → responses input items（含 tool 调用/结果）
export const messagesToResponsesInput = (messages) => {
  const input = []
  for (const message of messages || []) {
    if (!message) {
      continue
    }
    if (message.role === 'tool') {
      // tool 输出：文本走 function_call_output；图像进带 role 的 user message.content
      // DEC_20260904_174000 禁止顶层裸 input_image，避免无 role/content 归属
      if (Array.isArray(message.content)) {
        const textParts = []
        const imageParts = []
        for (const part of message.content) {
          if (!part) {
            continue
          }
          if (part.type === 'text' && part.text) {
            textParts.push(part.text)
          } else if (typeof part === 'string') {
            textParts.push(part)
          } else if (part.type === 'image_url' || part.type === 'input_image') {
            const url = part.image_url?.url || part.image_url || part.url
            if (url) {
              imageParts.push({ type: 'input_image', image_url: url })
            }
          }
        }
        input.push({
          type: 'function_call_output',
          call_id: message.tool_call_id,
          output: textParts.join('\n') || '',
        })
        if (imageParts.length) {
          input.push({
            type: 'message',
            role: 'user',
            content: imageParts,
          })
        }
      } else {
        input.push({
          type: 'function_call_output',
          call_id: message.tool_call_id,
          output: typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? ''),
        })
      }
      continue
    }
    if (message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length) {
      if (message.content) {
        input.push({
          type: 'message',
          role: 'assistant',
          content: [
            {
              type: 'output_text',
              text: typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
            },
          ],
        })
      }
      for (const call of message.tool_calls) {
        input.push({
          type: 'function_call',
          call_id: call.id,
          name: call.function?.name,
          arguments:
            typeof call.function?.arguments === 'string'
              ? call.function.arguments
              : JSON.stringify(call.function?.arguments || {}),
        })
      }
      continue
    }
    const role = message.role === 'developer' ? 'system' : message.role
    const contentType = role === 'assistant' ? 'output_text' : 'input_text'
    let text = ''
    if (typeof message.content === 'string') {
      text = message.content
    } else if (Array.isArray(message.content)) {
      // 多模态：尽量保留 image_url + 文本
      const parts = []
      for (const part of message.content) {
        if (!part) {
          continue
        }
        if (part.type === 'text' && part.text) {
          parts.push({ type: contentType, text: part.text })
        } else if (part.type === 'image_url') {
          const url = part.image_url?.url || part.image_url
          if (url) {
            parts.push({ type: 'input_image', image_url: url })
          }
        }
      }
      if (parts.length) {
        input.push({ type: 'message', role, content: parts })
        continue
      }
      text = JSON.stringify(message.content)
    } else if (message.content !== null && message.content !== undefined) {
      text = JSON.stringify(message.content)
    }
    input.push({
      type: 'message',
      role,
      content: [{ type: contentType, text }],
    })
  }
  return input
}

export const chatToResponsesBody = (body) => {
  const mapped = {
    model: body.model,
    input: messagesToResponsesInput(body.messages),
    stream: body.stream === true,
  }
  if (body.temperature !== undefined) {
    mapped.temperature = body.temperature
  }
  if (body.top_p !== undefined) {
    mapped.top_p = body.top_p
  }
  if (body.max_tokens !== undefined) {
    mapped.max_output_tokens = body.max_tokens
  }
  if (body.max_completion_tokens !== undefined) {
    mapped.max_output_tokens = body.max_completion_tokens
  }
  if (body.tools) {
    const tools = normalizeToolsForResponses(body.tools)
    if (Array.isArray(tools) && tools.length > 0) {
      mapped.tools = tools
    }
  }
  if (body.tool_choice !== undefined) {
    mapped.tool_choice = normalizeToolChoiceForResponses(body.tool_choice)
  }
  if (body.user) {
    mapped.user = body.user
  }
  if (body.metadata) {
    mapped.metadata = body.metadata
  }
  if (body.prompt_cache_key) {
    mapped.prompt_cache_key = body.prompt_cache_key
  }
  for (const field of ['parallel_tool_calls', 'service_tier']) {
    if (body[field] !== undefined) {
      mapped[field] = body[field]
    }
  }
  if (body.response_format) {
    const format = body.response_format
    mapped.text = {
      format: format.type === 'json_schema' ? { ...format.json_schema, type: 'json_schema' } : { ...format },
    }
  }
  // Grok 不需要 store/include 的 Codex 专属语义
  mapped.store = false
  return mapped
}

export const maybeInjectFreeCacheTools = (responsesBody, account) => {
  if (!account) {
    return responsesBody
  }
  const enabled = account.grokClientToolCacheEnabled === true || account.grokClientToolCacheEnabled === 'true'
  if (!enabled) {
    return responsesBody
  }
  if (Array.isArray(responsesBody.tools) && responsesBody.tools.length > 0) {
    return responsesBody
  }
  const plan = String(account.planType || account.subscriptionTier || '').toLowerCase()
  const isFree = plan === 'free' || plan === 'basic' || (plan.includes('free') && !plan.includes('super'))
  if (!isFree && plan !== '') {
    return responsesBody
  }
  return {
    ...responsesBody,
    tools: [{ type: 'web_search' }, { type: 'x_search' }],
  }
}

// 原生 compact 只接收 model 与 input, opaque 历史项保持原样。
export const buildGrokCompactRequestBody = (body) => ({ model: body.model, input: body.input })

export const isValidGrokCompactResponse = (body) =>
  body?.object === 'response.compaction' &&
  Array.isArray(body.output) &&
  body.output.some(
    (item) =>
      item?.type === 'compaction' && typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0,
  )

// failover 判定
export const shouldFailoverGrokStatus = (statusCode) => {
  if (!statusCode) {
    return false
  }
  if ([401, 402, 403, 405, 408, 409, 429, 500, 502, 503, 504, 529].includes(statusCode)) {
    return true
  }
  return statusCode >= 500
}

export const isInvalidEncryptedContentError = (statusCode, body) => {
  if (statusCode !== 400) {
    return false
  }
  let code = ''
  let message
  try {
    const parsed = typeof body === 'string' ? JSON.parse(body) : body
    if (!parsed) {
      return false
    }
    code = String(parsed.code || parsed.error?.code || '').trim()
    if (typeof parsed.error === 'string') {
      message = parsed.error
    } else {
      message = String(parsed.error?.message || parsed.message || '')
    }
  } catch {
    message = String(body || '')
  }
  const normalized = message.toLowerCase()
  if (!normalized) {
    return false
  }
  if (code.toLowerCase() === 'invalid_encrypted_content') {
    return true
  }
  if (code && !['invalid-argument', 'invalid_argument'].includes(code.toLowerCase())) {
    return false
  }
  return (
    normalized.includes('encrypted_content') && (normalized.includes('decrypt') || normalized.includes('unmodified'))
  )
}

// 剥离 reasoning.encrypted_content 以便同号重试（按需写时复制，避免无变更时整包深拷贝）
export const stripEncryptedReasoningContent = (body) => {
  if (!body || typeof body !== 'object' || !Array.isArray(body.input)) {
    return { body, changed: false }
  }
  let hasEncrypted = false
  for (let i = 0; i < body.input.length; i++) {
    const item = body.input[i]
    if (item && item.type === 'reasoning' && item.encrypted_content) {
      hasEncrypted = true
      break
    }
  }
  if (!hasEncrypted) {
    return { body, changed: false }
  }
  const nextInput = body.input.map((item) => {
    if (item && item.type === 'reasoning' && item.encrypted_content) {
      const copy = { ...item }
      delete copy.encrypted_content
      return copy
    }
    return item
  })
  return { body: { ...body, input: nextInput }, changed: true }
}

export const videoSessionHash = (requestId, apiKeyId) =>
  crypto
    .createHash('sha256')
    .update(`grok-video:${apiKeyId || 'anon'}:${requestId}`)
    .digest('hex')
