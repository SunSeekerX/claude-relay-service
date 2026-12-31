export const lastResponsesEffortUpdate = (input) => {
  if (!Array.isArray(input)) {
    return undefined
  }
  const matched = input.findLast(
    (item) =>
      item?.type === 'configuration_update' &&
      typeof item.reasoning?.effort === 'string' &&
      item.reasoning.effort.trim().length > 0,
  )
  return matched ? matched.reasoning.effort.trim() : undefined
}

export const rejectResponsesBackground = (body) => {
  // DEC_20261212_170501 Responses 后台生成在可持续跟踪和结算之前明确拒绝。
  if (body?.background === true) {
    throw Object.assign(
      new Error(
        '暂不支持 Responses 后台异步模式，请移除 background 参数或设为 false / Background Responses are unavailable. Omit background or set it to false.',
      ),
      {
        statusCode: 400,
        code: 'unsupported_parameter',
        param: 'background',
      },
    )
  }
}

// Targets without durable configuration items receive the final effective settings.
export const resolveResponsesConfiguration = (source) => {
  if (!Array.isArray(source.input)) {
    return source
  }
  let reasoning
  let text
  let updated = false
  const input = source.input.filter((item) => {
    if (item?.type !== 'configuration_update') {
      return true
    }
    if (item.reasoning !== undefined) {
      const rawEffort = item.reasoning?.effort
      const effort = typeof rawEffort === 'string' ? rawEffort.trim() : ''
      if (!effort) {
        throw Object.assign(new Error('Unsupported configuration_update reasoning effort'), {
          statusCode: 400,
          code: 'unsupported_parameter',
        })
      }
      reasoning = { ...(reasoning ?? source.reasoning), effort }
    }
    if (item.text !== undefined) {
      const format = item.text?.format
      if (!['text', 'json_schema', 'json_object'].includes(format?.type)) {
        throw Object.assign(new Error('Unsupported configuration_update text format'), {
          statusCode: 400,
          code: 'unsupported_parameter',
        })
      }
      text = { ...(text ?? source.text), format }
    }
    if (item.reasoning === undefined && item.text === undefined) {
      throw Object.assign(new Error('configuration_update requires reasoning or text'), {
        statusCode: 400,
        code: 'unsupported_parameter',
      })
    }
    updated = true
    return false
  })
  return updated
    ? {
        ...source,
        input,
        ...(reasoning ? { reasoning } : {}),
        ...(text ? { text } : {}),
      }
    : source
}
