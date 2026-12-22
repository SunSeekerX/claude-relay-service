import crypto from 'node:crypto'
import { ChatOutput } from './relay_chat_usage.js'
import {
  buildClientError,
  extractSafeMessage,
  extractUpstreamErrorCode,
  isResponsesRateLimitError,
} from '../../common/client_error_builder.js'
export { isResponsesRateLimitError }

const TERMINAL_EVENTS = new Set([
  'response.completed',
  'response.done',
  'response.incomplete',
  'response.failed',
  'response.cancelled',
  'response.canceled',
  'error',
])
export const isResponsesTerminalEvent = (type) => TERMINAL_EVENTS.has(type)

export const hasReportedTokenUsage = (usage) =>
  Boolean(
    usage &&
    ['input_tokens', 'output_tokens', 'prompt_tokens', 'completion_tokens'].some(
      (key) =>
        (typeof usage[key] === 'number' || (typeof usage[key] === 'string' && usage[key].trim() !== '')) &&
        Number.isFinite(Number(usage[key])) &&
        Number(usage[key]) >= 0,
    ),
  )

export const getResponsesTerminalType = (data) => {
  if (data?.error || data?.response?.error) {
    return 'response.failed'
  }
  if (!TERMINAL_EVENTS.has(data?.type)) {
    return null
  }
  const status = data.response?.status
  if (['failed', 'incomplete', 'cancelled', 'canceled'].includes(status)) {
    return `response.${status}`
  }
  return data.type === 'error' ? 'response.failed' : data.type
}

// 每个 HTTP 请求独立观察原始事件；出站转换不能改变计费和失败判定。
export class ResponsesStreamState {
  constructor({ model = null, protocol = 'responses', choices = 1 } = {}) {
    this.model = model
    this.protocol = protocol
    this.responseId = null
    this.createdAt = null
    this.sequenceNumber = -1
    this.usage = null
    this.serviceTier = null
    this.terminalType = null
    this.error = null
    this.incompleteReason = null
    this.chatOutput = protocol === 'chat' ? new ChatOutput() : null
    this.expectedChoices = choices
    this.finishedChoices = protocol === 'chat' ? new Set() : null
    this.sawDone = false
  }

  observe(event) {
    if (!event || typeof event !== 'object' || this.terminalType) {
      return
    }
    if (Number.isInteger(event.sequence_number) && event.sequence_number > this.sequenceNumber) {
      this.sequenceNumber = event.sequence_number
    }
    const response = event.response ?? event
    const id = event.response?.id ?? event.response_id ?? (Array.isArray(event.choices) ? event.id : null)
    if (typeof id === 'string' && id) {
      this.responseId = id
    }
    if (Number.isInteger(response.created_at) && response.created_at > 0) {
      this.createdAt = response.created_at
    }
    if (typeof response.model === 'string' && response.model) {
      this.model = response.model
    }
    if (typeof response.service_tier === 'string' && response.service_tier) {
      this.serviceTier = response.service_tier
    }
    if (hasReportedTokenUsage(response.usage)) {
      this.usage = response.usage
      this.chatOutput = null
    }
    if (this.protocol === 'chat' && Array.isArray(event.choices)) {
      this.chatOutput?.observe(event)
      for (const choice of event.choices) {
        const index = choice?.index ?? 0
        if (choice?.finish_reason && Number.isInteger(index) && index >= 0 && index < this.expectedChoices) {
          this.finishedChoices.add(index)
        }
      }
    }
    const upstreamError = event.response?.error ?? event.error ?? (event.type === 'error' ? event : null)
    if (upstreamError) {
      this.error = typeof upstreamError === 'object' ? upstreamError : { message: String(upstreamError) }
    }
    const terminalType = getResponsesTerminalType(event)
    if (terminalType) {
      this.terminalType = terminalType
      this.incompleteReason = response.incomplete_details?.reason ?? null
    }
  }

  estimateChatUsage(req) {
    return this.terminalType === 'response.completed' && !this.error ? this.chatOutput?.estimate(req, this.model) : null
  }

  finish(transportError = null) {
    if (!this.terminalType) {
      const chatFinished =
        this.protocol === 'chat' &&
        (this.finishedChoices.size === this.expectedChoices || (this.expectedChoices === 1 && this.sawDone))
      if (chatFinished && !transportError) {
        this.terminalType = 'response.completed'
      } else {
        this.terminalType = 'response.failed'
        this.error = {
          code: transportError ? 'upstream_stream_error' : 'upstream_stream_incomplete',
          message: transportError
            ? '上游流式连接异常中断，请重试 / Upstream stream ended with a transport error.'
            : '上游流式响应未完整结束，请重试 / Upstream stream ended before a terminal response event.',
        }
      }
    }
    return this.result()
  }

  result() {
    const completed = this.terminalType === 'response.completed' || this.terminalType === 'response.done'
    if (completed) {
      return { statusCode: 200, errorCode: null, errorMessage: null, clientError: null }
    }
    if (this.terminalType === 'response.incomplete') {
      const limited = ['max_output_tokens', 'max_tokens', 'steered', 'interrupted'].includes(this.incompleteReason)
      const reason = extractSafeMessage(String(this.incompleteReason ?? 'unknown'))
      return {
        statusCode: limited ? 200 : 502,
        errorCode: 'response_incomplete',
        errorMessage: `响应未完整结束 (${reason}) / Response incomplete: ${reason}`,
        clientError: null,
      }
    }
    const statusCode = isResponsesRateLimitError(this.error) ? 429 : 502
    const errorCode = extractUpstreamErrorCode({ error: this.error }) || 'response_failed'
    const clientError = buildClientError({
      statusCode,
      protocol: 'openai',
      upstreamBody: { error: this.error },
    })
    const wireError =
      this.protocol === 'chat'
        ? clientError.body
        : {
            type: 'response.failed',
            sequence_number: this.sequenceNumber + 1,
            response: {
              id: this.responseId || `resp_${crypto.randomUUID().replace(/-/g, '')}`,
              object: 'response',
              created_at: this.createdAt ?? Math.floor(Date.now() / 1000),
              ...(this.model ? { model: this.model } : {}),
              status: 'failed',
              output: [],
              error: {
                code: errorCode === 'response_failed' ? clientError.body.error.code || 'server_error' : errorCode,
                message: clientError.body.error.message,
              },
            },
          }
    return {
      statusCode,
      errorCode,
      errorMessage: extractSafeMessage({ error: this.error }) || clientError.body.error.message,
      clientError: wireError,
    }
  }
}
