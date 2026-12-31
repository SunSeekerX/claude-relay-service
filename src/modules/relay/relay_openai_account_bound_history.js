// OpenAI / Codex Responses 跨号切流自包含重试辅助（对齐 sub2api openai_account_bound_history）
// 仅当上游返回 account-bound history / invalid_encrypted_content 400 且剩余输入不含强账号绑定引用时，
// 剥离加密 reasoning/compaction 项与服务端 item id 进行单次自包含重试。

import { parseHttpErrorBody, readHttpErrorBody } from './relay_http_error_body.js'

export const canRetryOpenAIRequest = (req, res) =>
  !res.headersSent && !res.destroyed && !res.writableEnded && !req._crsClientGone && !req.aborted

const ACCOUNT_BOUND_HISTORY_PREFIX = 'this request contains account-bound history or file references'

const extractErrorInfo = (body) => {
  if (!body) {
    return { code: '', message: '' }
  }
  const err = body?.error && typeof body.error === 'object' ? body.error : body
  const code = typeof err?.code === 'string' ? err.code.trim().toLowerCase() : ''
  const message =
    typeof err?.message === 'string'
      ? err.message.trim().toLowerCase()
      : typeof body === 'string'
        ? body.trim().toLowerCase()
        : ''
  return { code, message }
}

export const isOpenAIAccountBoundOrEncryptedError = (statusCode, body) => {
  if (statusCode !== 400) {
    return false
  }
  const { code, message } = extractErrorInfo(body)
  if (code === 'invalid_encrypted_content' || message.includes('invalid_encrypted_content')) {
    return true
  }
  return message.startsWith(ACCOUNT_BOUND_HISTORY_PREFIX)
}

const isNonEmptyReference = (value) => {
  if (value === null || value === undefined) {
    return false
  }
  if (typeof value === 'string') {
    return value.trim().length > 0
  }
  if (Array.isArray(value)) {
    return value.length > 0
  }
  return true
}

const hasAccountBoundReference = (value) => {
  if (Array.isArray(value)) {
    return value.some((item) => hasAccountBoundReference(item))
  }
  if (!value || typeof value !== 'object') {
    return false
  }
  if (value.type === 'item_reference') {
    return true
  }
  for (const [key, nested] of Object.entries(value)) {
    if (key === 'parameters') {
      // 工具 JSON schema 字段名可能叫 file_id，不属于账号绑定引用
      continue
    }
    if (['encrypted_content', 'file_id', 'file_ids', 'vector_store_ids', 'container_id'].includes(key)) {
      if (isNonEmptyReference(nested)) {
        return true
      }
    }
    if (key === 'container' && typeof nested === 'string' && nested.trim()) {
      return true
    }
    if (hasAccountBoundReference(nested)) {
      return true
    }
  }
  return false
}

export const buildOpenAISelfContainedRetryBody = (sourceBody) => {
  if (!sourceBody || typeof sourceBody !== 'object' || !Array.isArray(sourceBody.input)) {
    return null
  }
  if (isNonEmptyReference(sourceBody.previous_response_id) || isNonEmptyReference(sourceBody.conversation)) {
    return null
  }

  let removedCiphertext = false
  const kept = []
  for (const rawItem of sourceBody.input) {
    if (!rawItem || typeof rawItem !== 'object') {
      kept.push(rawItem)
      continue
    }
    const itemType = typeof rawItem.type === 'string' ? rawItem.type.trim() : ''
    const hasEncrypted = Object.prototype.hasOwnProperty.call(rawItem, 'encrypted_content')
    if (itemType === 'reasoning') {
      removedCiphertext ||= hasEncrypted
      continue
    }
    if ((itemType === 'compaction' || itemType === 'compaction_summary') && hasEncrypted) {
      removedCiphertext = true
      continue
    }
    if (
      ['', 'message', 'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output'].includes(
        itemType,
      ) &&
      Object.prototype.hasOwnProperty.call(rawItem, 'id')
    ) {
      const cloned = { ...rawItem }
      delete cloned.id
      kept.push(cloned)
      continue
    }
    kept.push(rawItem)
  }

  if (!removedCiphertext || kept.length === 0) {
    return null
  }

  const retryBody = { ...sourceBody, input: kept }
  if (hasAccountBoundReference(retryBody.input) || hasAccountBoundReference(retryBody.tools)) {
    return null
  }
  return retryBody
}

// 一次客户端请求在所有候选账号间共用一次历史恢复机会。
export const getOpenAIHistoryRetryBody = async (req, res, response, body, { signal, timeout }) => {
  if (response.status !== 400 || req._crsAccountBoundRetried || !canRetryOpenAIRequest(req, res)) {
    return null
  }
  await readHttpErrorBody(response, { signal, timeoutMs: timeout })
  if (!canRetryOpenAIRequest(req, res)) {
    return null
  }
  const raw = Buffer.isBuffer(response.data) ? response.data.toString('utf8') : response.data
  const parsed = parseHttpErrorBody(raw, response.headers?.['content-type']).data
  if (!isOpenAIAccountBoundOrEncryptedError(response.status, parsed?.response?.error ? parsed.response : parsed)) {
    return null
  }
  const retryBody = buildOpenAISelfContainedRetryBody(body)
  if (retryBody) {
    req._crsAccountBoundRetried = true
  }
  return retryBody
}
