export const parseLosslessJson = (text) =>
  JSON.parse(text, (_key, value, context) =>
    typeof value === 'number' && String(value) !== context.source ? JSON.rawJSON(context.source) : value,
  )

// JSON.rawJSON 不支持 structuredClone；原始数值对象不可变，克隆时保留即可。
export const cloneJsonValue = (value) => {
  if (value === null || typeof value !== 'object' || JSON.isRawJSON(value)) {
    return value
  }
  if (Array.isArray(value)) {
    return value.map(cloneJsonValue)
  }
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cloneJsonValue(entry)]))
}
