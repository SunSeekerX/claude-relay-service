/**
 * Token 脱敏工具
 * 用于在日志中安全显示 token，只显示70%的内容，其余用*代替
 */

/**
 * 对 token 进行脱敏处理
 * @param {string} token - 需要脱敏的 token
 * @param {number} visiblePercent - 可见部分的百分比，默认 70
 * @returns {string} 脱敏后的 token
 */
export const maskToken = (token, visiblePercent = 70) => {
  if (!token || typeof token !== 'string') {
    return '[EMPTY]'
  }

  const { length } = token

  // 对于非常短的 token，至少隐藏一部分
  if (length <= 2) {
    return '*'.repeat(length)
  }

  if (length <= 5) {
    return token.slice(0, 1) + '*'.repeat(length - 1)
  }

  if (length <= 10) {
    const visibleLength = Math.min(5, length - 2)
    const front = token.slice(0, visibleLength)
    return front + '*'.repeat(length - visibleLength)
  }

  // 计算可见字符数量
  const visibleLength = Math.floor(length * (visiblePercent / 100))

  // 在前部和尾部分配可见字符
  const frontLength = Math.ceil(visibleLength * 0.6)
  const backLength = visibleLength - frontLength

  // 构建脱敏后的 token
  const front = token.slice(0, frontLength)
  const back = token.slice(-backLength)
  const middle = '*'.repeat(length - visibleLength)

  return `${front}${middle}${back}`
}

/**
 * 对任意敏感值（Header/密钥/凭证）做定长前后脱敏
 * @param {*} value - 待脱敏值
 * @param {object} options
 * @returns {*}
 */
export const maskSecret = (
  value,
  { minLength = 8, head = 4, tail = 4, ellipsis = '***', preserveNullish = false } = {},
) => {
  if (preserveNullish && (value === null || value === undefined)) {
    return value
  }
  const text = String(value ?? '')
  if (!text) {
    return ''
  }
  if (text.length <= minLength) {
    return '***'
  }
  const tailPart = tail > 0 ? text.slice(-tail) : ''
  return `${text.slice(0, head)}${ellipsis}${tailPart}`
}
