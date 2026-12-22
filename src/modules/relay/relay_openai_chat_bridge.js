import { buildGatewayClientError, buildResponsesEventError } from '../../common/client_error_builder.js'
import { getResponsesTerminalType } from './relay_responses_stream_state.js'
import { IncrementalSSEParser } from './relay_sse_parser.js'

// 上游允许固定使用 SSE；客户端仍按自己的 stream 参数接收 Chat JSON 或 SSE
export const attachResponsesToChatBridge = (req, res, converter, model, stream, includeUsage = false) => {
  const original = {
    write: res.write.bind(res),
    end: res.end.bind(res),
    json: res.json.bind(res),
    setHeader: res.setHeader.bind(res),
    flushHeaders: res.flushHeaders?.bind(res),
  }
  const parser = new IncrementalSSEParser()
  const state = converter.createStreamState(includeUsage)
  let completedResponse = null
  let failure = null
  let terminal = null
  let restored = false
  let writable = true
  const restore = () => {
    if (restored) {
      return
    }
    restored = true
    Object.assign(res, original)
  }
  const conversionFailure = (message) => {
    const code = 'protocol_conversion_failed'
    req._crsBridgeFailure = { errorCode: code, errorMessage: message }
    return buildGatewayClientError({ statusCode: 502, code, message })
  }
  const fail = (result) => {
    failure = result
    if (stream) {
      writable = original.write(`data: ${JSON.stringify(result.body)}\n\n`)
    }
  }
  const consume = (events) => {
    for (const event of events) {
      if (failure || terminal) {
        return
      }
      if (event.type === 'invalid' || (event.type === 'data' && (!event.data || typeof event.data !== 'object'))) {
        fail(conversionFailure('上游 Responses 事件格式无效 / Invalid upstream Responses event.'))
        return
      }
      if (event.type !== 'data') {
        continue
      }
      const { data } = event
      terminal = getResponsesTerminalType(data)
      if (terminal === 'response.failed' || event.name === 'error' || event.name === 'response.failed') {
        fail(buildResponsesEventError(data))
        return
      }
      if (terminal) {
        completedResponse = data.response
        if (!completedResponse || terminal === 'response.cancelled' || terminal === 'response.canceled') {
          fail(conversionFailure('上游响应未完整结束 / Upstream response was incomplete.'))
          return
        }
      }
      if (stream) {
        let chunks
        try {
          chunks = converter.convertStreamChunk(data, model, state)
        } catch {
          fail(conversionFailure('无法转换上游 Responses 事件 / Unable to convert upstream Responses events.'))
          return
        }
        for (const chunk of chunks) {
          if (!original.write(chunk)) {
            writable = false
          }
        }
      }
    }
  }
  const sendJson = (data) => {
    let converted
    if (!failure) {
      try {
        converted = converter.convertResponse(data, model)
      } catch {
        failure = conversionFailure('无法转换上游 Responses 响应 / Unable to convert the upstream Responses result.')
      }
    }
    if (converted?.error) {
      failure = buildResponsesEventError(data)
    }
    if (failure) {
      res.statusCode = failure.statusCode
      return original.json(failure.body)
    }
    return original.json(converted)
  }
  if (!stream) {
    res.setHeader = (name, value) =>
      original.setHeader(name, name.toLowerCase() === 'content-type' ? 'application/json' : value)
    res.flushHeaders = () => {}
  }
  res.json = (data) => {
    restore()
    if (res.statusCode >= 400) {
      return original.json(data)
    }
    return sendJson(data)
  }
  res.write = (chunk, encoding, callback) => {
    if (res.statusCode >= 400) {
      return original.write(chunk, encoding, callback)
    }
    writable = true
    const parsed = req._crsParsedFrame
    consume(
      parsed?.frame === chunk && !parsed.event.data?.error && !parsed.event.data?.response?.error
        ? [parsed.event]
        : parser.feed(chunk),
    )
    const done = typeof encoding === 'function' ? encoding : callback
    if (typeof done === 'function') {
      done()
    }
    return writable
  }
  res.end = (chunk, encoding, callback) => {
    if (res.statusCode >= 400) {
      restore()
      return original.end(chunk, encoding, callback)
    }
    if (chunk) {
      consume(parser.feed(chunk))
    }
    consume(parser.finish())
    if (!terminal && !failure) {
      fail(conversionFailure('上游流在返回终止事件前已断开 / Upstream stream ended before a terminal response event.'))
    }
    restore()
    if (stream) {
      if (!failure) {
        original.write('data: [DONE]\n\n')
      }
      return original.end(undefined, encoding, callback)
    }
    return sendJson(completedResponse)
  }
  return restore
}
