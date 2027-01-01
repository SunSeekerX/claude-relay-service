import { formatLocalDate, formatLocalDateTime } from '@/libs/time'

// 数字格式化
export const formatNumber = (num) => {
  if (num === null || num === undefined) return '0'
  const absNum = Math.abs(num)
  if (absNum >= 1e9) return (num / 1e9).toFixed(2) + 'B'
  if (absNum >= 1e6) return (num / 1e6).toFixed(2) + 'M'
  if (absNum >= 1e3) return (num / 1e3).toFixed(1) + 'K'
  return num.toLocaleString()
}

// Token 数量格式化（K/M 单位，1 位小数）
export const formatTokenCount = (count) => {
  const num = Number(count || 0)
  if (num >= 1000000) return `${(num / 1000000).toFixed(1)}M`
  if (num >= 1000) return `${(num / 1000).toFixed(1)}K`
  return String(num)
}

// 字节大小格式化
export const formatBytes = (value) => {
  const num = Number(value) || 0
  if (num >= 1048576) return `${(num / 1048576).toFixed(1)} MiB`
  if (num >= 1024) return `${Math.ceil(num / 1024)} KiB`
  return `${num} B`
}

// 日期格式化
export const formatDate = (date, format = 'YYYY-MM-DD HH:mm:ss') => {
  if (!date) return ''
  return formatLocalDateTime(date, format)
}

// 相对时间格式化
export const formatRelativeTime = (date) => {
  if (!date) return ''
  const d = new Date(date)
  const diffMs = new Date() - d
  const diffMins = Math.floor(diffMs / 60000)
  const diffHours = Math.floor(diffMins / 60)
  const diffDays = Math.floor(diffHours / 24)
  if (diffDays >= 7) return formatLocalDate(date) || ''
  if (diffDays > 0) return `${diffDays}天前`
  if (diffHours > 0) return `${diffHours}小时前`
  if (diffMins > 0) return `${diffMins}分钟前`
  return '刚刚'
}

// 日期时间格式化 (简化版)
export const formatDateTime = (date) => {
  if (!date) return ''
  return formatLocalDateTime(date)
}

// 金额格式化（默认 2/6 位）
export const formatCost = (value) => {
  const num = Number(value || 0)
  if (num === 0) return '$0.00'
  if (num < 0.01) return `$${num.toFixed(6)}`
  return `$${num.toFixed(2)}`
}

// 精细金额格式化（支持按场景指定中段阈值与小数位）
export const formatDetailedCost = (value, { midThreshold = 0.001, midDecimals = 4 } = {}) => {
  const num = Number(value || 0)
  if (!Number.isFinite(num) || num === 0) return '$0.000000'
  if (num >= 1) return `$${num.toFixed(2)}`
  if (num >= midThreshold) return `$${num.toFixed(midDecimals)}`
  return `$${num.toFixed(6)}`
}

export const filenameFromDisposition = (response, fallback) => {
  const disposition = response.headers.get('content-disposition') || ''
  const match = disposition.match(/filename="?([^"]+)"?/i)
  return match ? decodeURIComponent(match[1]) : fallback
}
