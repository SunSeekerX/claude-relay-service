import { mergeGeminiUsage } from './relay_request_detail_helper.js'
/**
 * Gemini 响应格式 → OpenAI Chat Completions 格式转换器
 * 将 Gemini API 的原生响应转为标准 OpenAI chat.completion / chat.completion.chunk 格式
 */

import { IncrementalSSEParser, parseSSEEvent } from './relay_sse_parser.js'

export const getGeminiPromptBlockReason = (response) => {
  const data = response.response ?? response
  if (data.candidates?.length) {
    return null
  }
  const reason = data.promptFeedback?.blockReason
  return typeof reason === 'string' && reason !== '' && reason !== 'BLOCK_REASON_UNSPECIFIED' ? reason : null
}

export const mapGeminiUsageToOpenAI = (meta) => {
  meta = mergeGeminiUsage(null, meta)
  if (!meta) {
    return undefined
  }
  const result = {
    prompt_tokens: (meta.promptTokenCount ?? 0) + (meta.toolUsePromptTokenCount ?? 0),
    completion_tokens: (meta.candidatesTokenCount ?? 0) + (meta.thoughtsTokenCount ?? 0),
    total_tokens: meta.totalTokenCount ?? 0,
  }
  if (meta.thoughtsTokenCount > 0) {
    result.completion_tokens_details = { reasoning_tokens: meta.thoughtsTokenCount }
  }
  if (meta.cachedContentTokenCount > 0) {
    result.prompt_tokens_details = { cached_tokens: meta.cachedContentTokenCount }
  }
  return result
}

export class GeminiToOpenAIConverter {
  createStreamState() {
    return {
      parser: new IncrementalSSEParser(),
      id: `chatcmpl-${Date.now()}`,
      created: Math.floor(Date.now() / 1000),
      functionIndex: 0,
      candidatesWithFunctionCalls: new Set(),
      roleSent: false,
      usage: null,
    }
  }

  /**
   * 流式转换: 拦截 res.write 的 chunk → OpenAI SSE 字符串
   * @param {Buffer|string} rawChunk
   * @param {string} model
   * @param {Object} state - createStreamState() 返回的状态
   * @returns {string|null} 转换后的 SSE 字符串，null 表示跳过
   */
  convertStreamChunk(rawChunk, model, state) {
    if (!state.parser.hasPending()) {
      const text = typeof rawChunk === 'string' ? rawChunk : rawChunk.toString()
      if (!text.trim()) {
        return text
      }
    }
    return this._convertFrames(state.parser.feedFrames(rawChunk), model, state)
  }

  finishStream(model, state) {
    return this._convertFrames(state.parser.finishFrames(), model, state)
  }

  _convertFrames(frames, model, state) {
    let output = ''
    for (const frame of frames) {
      const event = parseSSEEvent(frame)
      if (event.type === 'invalid') {
        throw Object.assign(new Error('Invalid Gemini SSE payload'), { code: 'upstream_parse_error' })
      }
      if (event.type === 'event') {
        output += frame
      } else if (event.type === 'data') {
        output += this.convertStreamEvent(event.data, model, state)
      }
    }
    return output || null
  }

  convertStreamEvent(data, model, state) {
    if (data.error) {
      return `data: ${JSON.stringify(data)}\n\n`
    }
    return this._convertGeminiChunkToOpenAI(data, model, state)
      .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
      .join('')
  }

  /**
   * 非流式转换: Gemini JSON → OpenAI chat.completion
   * @param {Object} geminiData - { candidates, usageMetadata, modelVersion, responseId }
   * @param {string} model
   * @returns {Object}
   */
  convertResponse(geminiData, model) {
    // 兼容 v1internal 包裹格式 { response: { candidates: [...] } }
    const data = geminiData.response || geminiData
    const candidates = data.candidates || []
    const choices = candidates.map((candidate, i) => {
      const parts = candidate.content?.parts || []
      const textParts = []
      const thoughtParts = []
      const toolCalls = []
      const images = []
      let fnIndex = 0

      for (const part of parts) {
        if (part.thoughtSignature && !part.text && !part.functionCall && !part.inlineData && !part.inline_data) {
          continue
        }

        if (part.functionCall) {
          toolCalls.push({
            id: part.functionCall.id || `${part.functionCall.name}-${Date.now()}-${fnIndex}`,
            type: 'function',
            function: {
              name: part.functionCall.name,
              arguments: JSON.stringify(part.functionCall.args || {}),
            },
            ...(part.thoughtSignature
              ? { extra_content: { google: { thought_signature: part.thoughtSignature } } }
              : {}),
          })
          fnIndex++
        } else if (part.text !== undefined) {
          if (part.thought) {
            thoughtParts.push(part.text)
          } else {
            textParts.push(part.text)
          }
        } else if (part.inlineData || part.inline_data) {
          const inlineData = part.inlineData || part.inline_data
          const imgData = inlineData.data
          if (imgData) {
            const mimeType = inlineData.mimeType || inlineData.mime_type || 'image/png'
            images.push({
              type: 'image_url',
              index: images.length,
              image_url: { url: `data:${mimeType};base64,${imgData}` },
            })
          }
        }
      }

      const message = { role: 'assistant' }
      if (textParts.length > 0) {
        message.content = textParts.join('')
      } else {
        message.content = null
      }
      if (thoughtParts.length > 0) {
        message.reasoning_content = thoughtParts.join('')
      }
      if (toolCalls.length > 0) {
        message.tool_calls = toolCalls
      }
      if (images.length > 0) {
        message.images = images
      }

      let finishReason = 'stop'
      if (toolCalls.length > 0) {
        finishReason = 'tool_calls'
      } else if (candidate.finishReason) {
        finishReason = this._mapFinishReason(candidate.finishReason)
      }

      return {
        index: candidate.index !== undefined ? candidate.index : i,
        message,
        finish_reason: finishReason,
      }
    })

    const blockReason = getGeminiPromptBlockReason(data)
    if (blockReason) {
      // DEC_20261026_234619 上游提示词拦截以 HTTP 200 和 content_filter 正常结束，保留拦截原因。
      choices.push({ index: 0, message: { role: 'assistant', content: null }, finish_reason: 'content_filter' })
    }

    const result = {
      id: data.responseId || `chatcmpl-${Date.now()}`,
      object: 'chat.completion',
      created: this._parseCreateTime(data.createTime),
      model: data.modelVersion || model,
      choices,
      ...(blockReason ? { prompt_feedback: data.promptFeedback } : {}),
    }

    const usage = this._mapUsage(data.usageMetadata)
    if (usage) {
      result.usage = usage
    }

    return result
  }

  // --- 内部方法 ---

  _convertGeminiChunkToOpenAI(geminiData, model, state) {
    // 兼容 v1internal 包裹格式 { response: { candidates: [...] } }
    const data = geminiData.response || geminiData

    const previousUsage = state.usage
    state.usage = mergeGeminiUsage(previousUsage, data.usageMetadata)

    // 更新元数据
    if (data.responseId) {
      state.id = data.responseId
    }
    if (data.modelVersion) {
      state.model = data.modelVersion
    }
    if (data.createTime) {
      const ts = this._parseCreateTime(data.createTime)
      if (ts !== Math.floor(Date.now() / 1000)) {
        state.created = ts
      }
    }

    const candidates = data.candidates || []
    if (getGeminiPromptBlockReason(data)) {
      const chunk = this._makeChunk(state, model)
      this._injectRole(state, chunk.choices[0].delta)
      chunk.choices[0].finish_reason = 'content_filter'
      chunk.prompt_feedback = data.promptFeedback
      const usage = this._mapUsage(state.usage)
      if (usage) {
        chunk.usage = usage
      }
      return [chunk]
    }
    if (candidates.length === 0 && state.usage && state.usage !== previousUsage) {
      // 仅 usage 的最终 chunk
      const chunk = this._makeChunk(state, model)
      chunk.choices = []
      chunk.usage = this._mapUsage(state.usage)
      return [chunk]
    }

    const results = []
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i]
      const candidateIndex = candidate.index !== undefined ? candidate.index : i
      const parts = candidate.content?.parts || []

      for (const part of parts) {
        if (part.thoughtSignature && !part.text && !part.functionCall && !part.inlineData && !part.inline_data) {
          continue
        }

        const chunk = this._makeChunk(state, model)
        chunk.choices[0].index = candidateIndex

        if (part.functionCall) {
          state.candidatesWithFunctionCalls.add(candidateIndex)
          chunk.choices[0].delta = {
            tool_calls: [
              {
                index: state.functionIndex,
                id: part.functionCall.id || `${part.functionCall.name}-${Date.now()}-${state.functionIndex}`,
                type: 'function',
                function: {
                  name: part.functionCall.name,
                  arguments: JSON.stringify(part.functionCall.args || {}),
                },
                ...(part.thoughtSignature
                  ? { extra_content: { google: { thought_signature: part.thoughtSignature } } }
                  : {}),
              },
            ],
          }
          this._injectRole(state, chunk.choices[0].delta)
          state.functionIndex++
          results.push(chunk)
        } else if (part.text !== undefined) {
          if (part.thought) {
            chunk.choices[0].delta = { reasoning_content: part.text }
          } else {
            chunk.choices[0].delta = { content: part.text }
          }
          this._injectRole(state, chunk.choices[0].delta)
          results.push(chunk)
        } else if (part.inlineData || part.inline_data) {
          const inlineData = part.inlineData || part.inline_data
          const imgData = inlineData.data
          if (imgData) {
            const mimeType = inlineData.mimeType || inlineData.mime_type || 'image/png'
            chunk.choices[0].delta = {
              images: [
                {
                  type: 'image_url',
                  index: 0,
                  image_url: { url: `data:${mimeType};base64,${imgData}` },
                },
              ],
            }
            this._injectRole(state, chunk.choices[0].delta)
            results.push(chunk)
          }
        }
      }

      // finish_reason
      if (candidate.finishReason) {
        const chunk = this._makeChunk(state, model)
        chunk.choices[0].index = candidateIndex

        if (state.candidatesWithFunctionCalls.has(candidateIndex)) {
          chunk.choices[0].finish_reason = 'tool_calls'
        } else {
          chunk.choices[0].finish_reason = this._mapFinishReason(candidate.finishReason)
        }

        if (state.usage) {
          chunk.usage = this._mapUsage(state.usage)
        }

        results.push(chunk)
      }
    }

    return results
  }

  _mapFinishReason(geminiReason) {
    // 按 Gemini FinishReason 官方枚举完整映射
    const fr = geminiReason.toLowerCase()
    if (fr === 'stop') {
      return 'stop'
    }
    if (fr === 'max_tokens') {
      return 'length'
    }
    // 工具调用异常 → stop（调用失败不等于内容过滤）
    if (fr === 'malformed_function_call' || fr === 'too_many_tool_calls' || fr === 'unexpected_tool_call') {
      return 'stop'
    }
    // 内容策略/安全拦截 → content_filter
    if (
      fr === 'safety' ||
      fr === 'recitation' ||
      fr === 'blocklist' ||
      fr === 'prohibited_content' ||
      fr === 'spii' ||
      fr === 'image_safety' ||
      fr === 'language'
    ) {
      return 'content_filter'
    }
    // FINISH_REASON_UNSPECIFIED, OTHER, 未知值 → stop
    return 'stop'
  }

  _makeChunk(state, model) {
    return {
      id: state.id,
      object: 'chat.completion.chunk',
      created: state.created,
      model: state.model || model,
      choices: [{ index: 0, delta: {}, finish_reason: null }],
    }
  }

  _injectRole(state, delta) {
    if (!state.roleSent) {
      delta.role = 'assistant'
      state.roleSent = true
    }
  }

  _parseCreateTime(createTime) {
    if (!createTime) {
      return Math.floor(Date.now() / 1000)
    }
    // Gemini 官方文档：createTime 为 RFC3339 格式字符串
    const ts = Math.floor(new Date(createTime).getTime() / 1000)
    return isNaN(ts) ? Math.floor(Date.now() / 1000) : ts
  }

  _mapUsage(meta) {
    return mapGeminiUsageToOpenAI(meta)
  }
}
