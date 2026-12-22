import { tokenizerConfig } from '../../../config/tokenizers.js'
import { estimateTokensByLength } from '../tokenizer/tokenizer_text.js'

// 上游始终请求用量，未订阅的客户端只收到原来的内容和终止帧。
export const chatClientFrame = (frame, data, includeUsage) => {
  if (includeUsage || !data || data.error || !Object.hasOwn(data, 'usage')) {
    return frame
  }
  if (!data.choices?.length && data.usage) {
    return null
  }
  const chunk = { ...data }
  delete chunk.usage
  return `data: ${JSON.stringify(chunk)}\n\n`
}

const visitMessage = (message, append) => {
  if (Array.isArray(message.content)) {
    for (const part of message.content) {
      append(part?.text)
    }
  } else {
    append(message.content)
  }
  append(message.refusal)
  append(message.reasoning_content)
  append(message.function_call?.name)
  append(message.function_call?.arguments)
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      append(call?.function?.name ?? call?.custom?.name)
      append(call?.function?.arguments ?? call?.custom?.input)
    }
  }
}

// 增量先拼接再分词，避免逐片向上取整。超过本地分词上限后只保留字符数。
export class ChatOutput {
  text = ''
  length = 0
  bytes = 0

  append = (value) => {
    if (typeof value !== 'string' || !value) {
      return
    }
    this.length += value.length
    if (this.text !== null) {
      this.bytes += Buffer.byteLength(value)
      this.text = this.bytes > tokenizerConfig.maxTextBytes ? null : this.text + value
    }
  }

  observe(data) {
    if (Array.isArray(data?.choices)) {
      for (const choice of data.choices) {
        if (
          choice?.finish_reason &&
          !['stop', 'length', 'tool_calls', 'function_call'].includes(choice.finish_reason)
        ) {
          this.failed = true
        }
        const message = choice?.delta ?? choice?.message
        if (message) {
          visitMessage(message, this.append)
        }
      }
    }
  }

  // DEC_20261222_194241 原生 Chat 成功但缺少用量时，按可见内容估算扣费并标明来源。
  async estimate(req, model) {
    if (
      this.failed ||
      !this.length ||
      !Array.isArray(req?.body?.messages) ||
      req._crsClientGone ||
      req._crsBridgeFailure
    ) {
      return null
    }
    const { countVisibleContent } = await import('../tokenizer/tokenizer_service.js')
    const texts = []
    const append = (value) => {
      if (typeof value === 'string' && value) {
        texts.push(value)
      }
    }
    for (const message of req.body.messages) {
      visitMessage(message, append)
    }
    for (const tools of [req.body.tools, req.body.functions]) {
      if (tools?.length) {
        append(JSON.stringify(tools))
      }
    }
    // 同一请求共用单次词表选择和工作线程，避免冷启动时两次计数互相挤占队列。
    const count = await countVisibleContent({ texts, model, outputText: this.text ?? undefined })
    const method = count.source === 'char-heuristic' ? count.source : count.selection.tokenizer
    return {
      inputTokens: texts.length ? count.contentTokens : 0,
      outputTokens: this.text === null ? estimateTokensByLength(this.length) : count.outputTokens,
      tokenCountEstimate: true,
      tokenCountEstimateMethod:
        this.text === null && method !== 'char-heuristic' ? `input=${method}, output=char-heuristic` : method,
    }
  }
}

export const estimateChatCompletion = (req, model, data) => {
  if (
    data?.error ||
    data?.type === 'error' ||
    (data?.status && data.status !== 'completed') ||
    data?.choices?.length < req?.body?.n
  ) {
    return null
  }
  const output = new ChatOutput()
  output.observe(data)
  return output.estimate(req, model)
}
