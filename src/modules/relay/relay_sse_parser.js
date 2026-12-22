import { StringDecoder } from 'node:string_decoder'

/**
 * Server-Sent Events (SSE) 解析工具
 *
 * 用于解析标准 SSE 格式的数据流
 * 当前主要用于 Gemini API 的流式响应处理
 *
 * @module sseParser
 */

/**
 * 解析单行 SSE 数据
 *
 * @param {string} line - SSE 格式的行（如："data: {json}\n"）
 * @returns {Object} 解析结果
 * @returns {'data'|'control'|'other'|'invalid'} .type - 行类型
 * @returns {Object|null} .data - 解析后的 JSON 数据（仅 type='data' 时）
 * @returns {string} .line - 原始行内容
 * @returns {string} [.jsonStr] - JSON 字符串
 * @returns {Error} [.error] - 解析错误（仅 type='invalid' 时）
 *
 * @example
 * // 数据行
 * parseSSELine('data: {"key":"value"}')
 * // => { type: 'data', data: {key: 'value'}, line: '...', jsonStr: '...' }
 *
 * @example
 * // 控制行
 * parseSSELine('data: [DONE]')
 * // => { type: 'control', data: null, line: '...', jsonStr: '[DONE]' }
 */
export const parseSSELine = (line) => {
  if (!line.startsWith('data:')) {
    return { type: 'other', line, data: null }
  }

  const jsonStr = line.substring(5).trim()

  if (!jsonStr || jsonStr === '[DONE]') {
    return { type: 'control', line, data: null, jsonStr }
  }

  try {
    const data = JSON.parse(jsonStr)
    return { type: 'data', line, data, jsonStr }
  } catch (e) {
    return { type: 'invalid', line, data: null, jsonStr, error: e }
  }
}

const SSE_BOUNDARY_RE = /\r\n\r\n|\r\n\n|\n\r\n|\n\n|\r\r/g

const nonempty = (value) => typeof value === 'string' && value.length > 0
const responseDelta =
  /^response\.(?:output_text|reasoning_text|reasoning_summary_text|function_call_arguments|custom_tool_call_input|audio|output_audio|refusal)\.delta$/
export const hasStreamContent = (data) => {
  if (!data || data.error) {
    return false
  }
  if (responseDelta.test(data.type)) {
    return nonempty(data.delta)
  }
  if (data.type === 'content_block_delta') {
    const { delta } = data
    return nonempty(delta?.text) || nonempty(delta?.thinking) || nonempty(delta?.partial_json)
  }
  if (data.type === 'content_block_start') {
    return nonempty(data.content_block?.text) || nonempty(data.content_block?.thinking)
  }
  if (Array.isArray(data.choices)) {
    return data.choices.some((choice) => {
      const delta = choice?.delta
      return (
        nonempty(choice?.text) ||
        nonempty(delta?.content) ||
        nonempty(delta?.reasoning_content) ||
        nonempty(delta?.reasoning) ||
        nonempty(delta?.refusal) ||
        nonempty(delta?.audio?.data) ||
        nonempty(delta?.function_call?.arguments) ||
        (Array.isArray(delta?.tool_calls) &&
          delta.tool_calls.some((tool) => nonempty(tool?.function?.arguments) || nonempty(tool?.custom?.input)))
      )
    })
  }
  const candidates = data.candidates ?? data.response?.candidates
  if (Array.isArray(candidates)) {
    return candidates.some((candidate) => {
      const parts = candidate?.content?.parts
      return (
        Array.isArray(parts) &&
        parts.some(
          (part) => nonempty(part?.text) || nonempty(part?.inlineData?.data) || nonempty(part?.functionCall?.name),
        )
      )
    })
  }
  return data.type === 'content.delta' && (nonempty(data.delta?.text) || nonempty(data.delta?.data))
}

// 在实际写出时复用解析结果。协议桥改写了帧时，计时器按客户端最终收到的帧判断。
export const writeParsedSSEFrame = (req, res, frame, event) => {
  if (req.firstTokenAt !== null && req._crsProtocolBridge !== 'openai-chat->openai-responses') {
    return res.write(frame)
  }
  req._crsParsedFrame = { frame, event }
  try {
    return res.write(frame)
  } finally {
    req._crsParsedFrame = null
  }
}

// data 字段允许省略冒号后的空格；同一事件的多行 data 必须合并后解析。
export const parseSSEEvent = (frame) => {
  let name = ''
  let firstData = null
  let dataLines = null
  const len = frame.length
  const hasCR = frame.indexOf('\r') !== -1
  let start = 0
  if (!hasCR) {
    // 热路径：标准 LF 分隔 SSE（使用 V8 SIMD indexOf('\n')）
    while (start < len) {
      let end = frame.indexOf('\n', start)
      if (end === -1) {
        end = len
      }
      if (end > start) {
        const firstCode = frame.charCodeAt(start)
        if (firstCode === 100 && frame.startsWith('data:', start)) {
          const valStart = start + 5 < end && frame.charCodeAt(start + 5) === 32 ? start + 6 : start + 5
          const value = frame.slice(valStart, end)
          if (firstData === null) {
            firstData = value
          } else {
            if (dataLines === null) {
              dataLines = [firstData]
            }
            dataLines.push(value)
          }
        } else if (firstCode === 101 && frame.startsWith('event:', start)) {
          name = frame.slice(start + 6, end).trim()
        }
      }
      start = end + 1
    }
  } else {
    while (start < len) {
      let end = start
      while (end < len) {
        const ch = frame.charCodeAt(end)
        if (ch === 10 || ch === 13) {
          break
        }
        end += 1
      }
      if (end > start) {
        const firstCode = frame.charCodeAt(start)
        if (firstCode === 100 && frame.startsWith('data:', start)) {
          const valStart = start + 5 < end && frame.charCodeAt(start + 5) === 32 ? start + 6 : start + 5
          const value = frame.slice(valStart, end)
          if (firstData === null) {
            firstData = value
          } else {
            if (dataLines === null) {
              dataLines = [firstData]
            }
            dataLines.push(value)
          }
        } else if (firstCode === 101 && frame.startsWith('event:', start)) {
          name = frame.slice(start + 6, end).trim()
        }
      }
      if (end < len && frame.charCodeAt(end) === 13 && end + 1 < len && frame.charCodeAt(end + 1) === 10) {
        start = end + 2
      } else {
        start = end + 1
      }
    }
  }
  if (firstData === null) {
    return { type: 'event', name }
  }
  const raw = dataLines === null ? firstData : dataLines.join('\n')
  if (!raw.trim()) {
    return { type: 'event', name }
  }
  if (raw === '[DONE]' || raw.trim() === '[DONE]') {
    return { type: 'done', name }
  }
  try {
    return { type: 'data', name, data: JSON.parse(raw) }
  } catch (error) {
    return { type: 'invalid', name, raw, error }
  }
}

/**
 * 增量 SSE 解析器类
 * 用于处理流式数据，避免每次都 split 整个 buffer
 */
export class IncrementalSSEParser {
  constructor() {
    this.parts = []
    this.smallParts = []
    this.smallLength = 0
    this.pendingLength = 0
    this.tail = ''
    this.decoder = new StringDecoder('utf8')
    this._hasBinaryPending = false
  }

  /**
   * 添加数据块并返回完整的事件
   * @param {string} chunk - 数据块
   * @returns {Array<Object>} 解析出的完整事件数组
   */
  feed(chunk) {
    return this.feedFrames(chunk).map(parseSSEEvent)
  }

  // 返回含原始分隔符的完整事件，供出站改写复用同一个字节解码和分帧规则。
  feedFrames(chunk) {
    if (typeof chunk === 'string') {
      if (this._hasBinaryPending) {
        this._hasBinaryPending = false
        return this._takeFrames(this.decoder.end() + chunk)
      }
      return this._takeFrames(chunk)
    }
    this._hasBinaryPending = true
    return this._takeFrames(this.decoder.write(chunk))
  }

  _flushSmallParts() {
    if (this.smallLength > 0) {
      this.parts.push(this.smallParts.join(''))
      this.smallParts = []
      this.smallLength = 0
    }
  }

  _append(text) {
    if (!text) {
      return
    }
    this.pendingLength += text.length
    if (this.pendingLength > 64 * 1024 * 1024) {
      throw new Error('SSE event exceeds the buffer limit')
    }
    // 合并细碎分片，避免单字节输入产生与正文同量级的数组条目。
    if (text.length >= 4096) {
      this._flushSmallParts()
      this.parts.push(text)
    } else {
      this.smallParts.push(text)
      this.smallLength += text.length
      if (this.smallLength >= 4096) {
        this._flushSmallParts()
      }
    }
  }

  _takePending() {
    this._flushSmallParts()
    const text = this.parts.length === 1 ? this.parts[0] : this.parts.join('')
    this.parts = []
    this.pendingLength = 0
    this.tail = ''
    return text
  }

  _takeFrames(text) {
    const frames = []
    if (!text) {
      return frames
    }
    // 最长分隔符为四字符；只重看前一分片末尾三字符，不重扫累计事件。
    const prefixLength = this.tail.length
    const scanned = prefixLength === 0 ? text : this.tail + text
    let consumed = 0

    // 热路径：标准 LF 分隔 SSE（无 \r）使用 SIMD indexOf('\n\n') 替代全局正则
    if (text.indexOf('\r') === -1 && (prefixLength === 0 || this.tail.indexOf('\r') === -1)) {
      let searchPos = 0
      let idx
      while ((idx = scanned.indexOf('\n\n', searchPos)) !== -1) {
        const end = idx + 2 - prefixLength
        const part = consumed === 0 && end === text.length ? text : text.slice(consumed, end)
        if (this.pendingLength === 0) {
          if (part.length > 64 * 1024 * 1024) {
            throw new Error('SSE event exceeds the buffer limit')
          }
          frames.push(part)
          this.tail = ''
        } else {
          this._append(part)
          frames.push(this._takePending())
        }
        consumed = end
        searchPos = idx + 2
      }
    } else {
      // DEC_20260905_155232
      SSE_BOUNDARY_RE.lastIndex = 0
      let match
      while ((match = SSE_BOUNDARY_RE.exec(scanned))) {
        const end = match.index + match[0].length - prefixLength
        const part = text.slice(consumed, end)
        if (this.pendingLength === 0) {
          if (part.length > 64 * 1024 * 1024) {
            throw new Error('SSE event exceeds the buffer limit')
          }
          frames.push(part)
          this.tail = ''
        } else {
          this._append(part)
          frames.push(this._takePending())
        }
        consumed = end
      }
    }
    if (consumed < text.length) {
      const remaining = consumed === 0 ? text : text.slice(consumed)
      this._append(remaining)
      this.tail = (this.tail + remaining).slice(-3)
    }
    return frames
  }

  finishFrames() {
    const frames = this._takeFrames(this.decoder.end())
    const remaining = this._takePending()
    if (remaining.trim()) {
      frames.push(`${remaining}\n\n`)
    }
    return frames
  }

  finish() {
    return this.finishFrames().map(parseSSEEvent)
  }

  /**
   * 是否有尚未完成的事件；不拼接累计正文。
   * @returns {boolean}
   */
  hasPending() {
    return this.pendingLength > 0
  }

  /**
   * 重置解析器
   */
  reset() {
    this.parts = []
    this.smallParts = []
    this.smallLength = 0
    this.pendingLength = 0
    this.tail = ''
    this.decoder = new StringDecoder('utf8')
  }
}

IncrementalSSEParser.parseFrame = parseSSEEvent
