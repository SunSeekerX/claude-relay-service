import { IncrementalSSEParser, parseSSEEvent } from './relay_sse_parser.js'

// Claude 工具名混淆与还原编解码器（纯函数模块，供 ClaudeRelayService 复用）

export const toPascalCaseToolName = (name) => {
  const parts = name.split(/[_-]/).filter(Boolean)
  if (parts.length === 0) {
    return name
  }
  const pascal = parts.map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()).join('')
  return `${pascal}_tool`
}

export const transformToolNamesInRequestBody = (body, options = {}) => {
  if (!body || typeof body !== 'object') {
    return null
  }

  const useRandomized = options.useRandomizedToolNames === true
  const getRandomizedName = options.toRandomizedToolName
  const forwardMap = new Map()
  const reverseMap = new Map()

  const transformName = (name) => {
    if (typeof name !== 'string' || name.length === 0) {
      return name
    }
    if (forwardMap.has(name)) {
      return forwardMap.get(name)
    }
    const transformed = useRandomized && getRandomizedName ? getRandomizedName(name) : toPascalCaseToolName(name)
    if (transformed !== name) {
      forwardMap.set(name, transformed)
      reverseMap.set(transformed, name)
    }
    return transformed
  }

  if (Array.isArray(body.tools)) {
    body.tools.forEach((tool) => {
      if (tool && typeof tool.name === 'string') {
        tool.name = transformName(tool.name)
      }
    })
  }

  if (body.tool_choice && typeof body.tool_choice === 'object') {
    if (typeof body.tool_choice.name === 'string') {
      body.tool_choice.name = transformName(body.tool_choice.name)
    }
  }

  if (Array.isArray(body.messages)) {
    body.messages.forEach((message) => {
      const content = message?.content
      if (Array.isArray(content)) {
        content.forEach((block) => {
          if (block?.type === 'tool_use' && typeof block.name === 'string') {
            block.name = transformName(block.name)
          }
        })
      }
    })
  }

  return reverseMap.size > 0 ? reverseMap : null
}

export const restoreToolName = (name, toolNameMap) => {
  if (!toolNameMap || toolNameMap.size === 0) {
    return name
  }
  return toolNameMap.get(name) || name
}

export const restoreToolNamesInContentBlocks = (content, toolNameMap) => {
  if (!Array.isArray(content)) {
    return
  }

  content.forEach((block) => {
    if (block?.type === 'tool_use' && typeof block.name === 'string') {
      block.name = restoreToolName(block.name, toolNameMap)
    }
  })
}

export const restoreToolNamesInResponseObject = (responseBody, toolNameMap) => {
  if (!responseBody || typeof responseBody !== 'object') {
    return
  }

  if (Array.isArray(responseBody.content)) {
    restoreToolNamesInContentBlocks(responseBody.content, toolNameMap)
  }

  if (responseBody.message && Array.isArray(responseBody.message.content)) {
    restoreToolNamesInContentBlocks(responseBody.message.content, toolNameMap)
  }
}

export const restoreToolNamesInResponseBody = (responseBody, toolNameMap) => {
  if (!responseBody || !toolNameMap || toolNameMap.size === 0) {
    return responseBody
  }

  if (typeof responseBody === 'string') {
    try {
      const parsed = JSON.parse(responseBody)
      restoreToolNamesInResponseObject(parsed, toolNameMap)
      return JSON.stringify(parsed)
    } catch {
      return responseBody
    }
  }

  if (typeof responseBody === 'object') {
    restoreToolNamesInResponseObject(responseBody, toolNameMap)
  }

  return responseBody
}

export const restoreToolNamesInStreamEvent = (event, toolNameMap) => {
  if (!event || typeof event !== 'object') {
    return
  }

  if (event.content_block && event.content_block.type === 'tool_use') {
    if (typeof event.content_block.name === 'string') {
      event.content_block.name = restoreToolName(event.content_block.name, toolNameMap)
    }
  }

  if (event.delta && event.delta.type === 'tool_use') {
    if (typeof event.delta.name === 'string') {
      event.delta.name = restoreToolName(event.delta.name, toolNameMap)
    }
  }

  if (event.message && Array.isArray(event.message.content)) {
    restoreToolNamesInContentBlocks(event.message.content, toolNameMap)
  }

  if (Array.isArray(event.content)) {
    restoreToolNamesInContentBlocks(event.content, toolNameMap)
  }
}

export const createToolNameStripperStreamTransformer = (streamTransformer, toolNameMap) => {
  if (!toolNameMap || toolNameMap.size === 0) {
    return streamTransformer
  }

  return (payload) => {
    const transformed = streamTransformer ? streamTransformer(payload) : payload
    if (!transformed || typeof transformed !== 'string') {
      return transformed
    }
    // 快速跳过普通文本/思考 delta 块，仅在出现 tool_use / name 字段时解析还原工具名
    if (!transformed.includes('"tool_use"') && !transformed.includes('"name"')) {
      return transformed
    }

    const parser = new IncrementalSSEParser()
    return parser
      .feedFrames(transformed)
      .concat(parser.finishFrames())
      .map((frame) => {
        const event = parseSSEEvent(frame)
        if (event.type !== 'data') {
          return frame
        }
        restoreToolNamesInStreamEvent(event.data, toolNameMap)
        const fields = frame.split(/\r\n|\n|\r/).filter((line) => line && !line.startsWith('data:'))
        return `${fields.join('\n')}${fields.length ? '\n' : ''}` + `data: ${JSON.stringify(event.data)}\n\n`
      })
      .join('')
  }
}
