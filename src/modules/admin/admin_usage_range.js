import { config } from '../../../config/config.js'
import { redis } from '../../infra/redis.js'
import { parseDateTimeQuery } from '../../common/date_time.js'
import { DAY_MS } from '../../common/timezone.js'
import { badRequest } from '../../common/http_result.js'

const HOUR_MS = 60 * 60 * 1000
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/

const pad2 = (value) => String(value).padStart(2, '0')

const formatUtcDateStr = (utcMs) => {
  const date = new Date(utcMs)
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`
}

const parseCalendarDateToUtcMs = (dateStr) => {
  const match = DATE_ONLY_RE.exec(String(dateStr || '').trim())
  if (!match) {
    return null
  }
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const utcMs = Date.UTC(year, month - 1, day)
  if (formatUtcDateStr(utcMs) !== `${match[1]}-${match[2]}-${match[3]}`) {
    return null
  }
  return utcMs
}

const getTimezoneOffsetMs = () => {
  const offset = config.system?.timezoneOffset ?? 8
  return offset * HOUR_MS
}

export const shiftCalendarDateStr = (dateStr, deltaDays) => {
  const utcMs = parseCalendarDateToUtcMs(dateStr)
  if (utcMs === null) {
    return null
  }
  return formatUtcDateStr(utcMs + deltaDays * DAY_MS)
}

export const enumerateInclusiveCalendarDates = (startDateStr, endDateStr) => {
  const startUtcMs = parseCalendarDateToUtcMs(startDateStr)
  const endUtcMs = parseCalendarDateToUtcMs(endDateStr)
  if (startUtcMs === null || endUtcMs === null || startUtcMs > endUtcMs) {
    return []
  }
  const dates = []
  for (let cursor = startUtcMs; cursor <= endUtcMs; cursor += DAY_MS) {
    dates.push(formatUtcDateStr(cursor))
  }
  return dates
}

const parseRangeEndpoint = (value) => {
  if (value === undefined || value === null || value === '') {
    return null
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : { type: 'datetime', date: value }
  }
  const raw = String(value).trim()
  if (!raw) {
    return null
  }
  if (DATE_ONLY_RE.test(raw)) {
    const utcMs = parseCalendarDateToUtcMs(raw)
    return utcMs === null ? null : { type: 'date', dateStr: raw, date: null }
  }
  const parsed = parseDateTimeQuery(raw)
  return parsed ? { type: 'datetime', date: parsed } : null
}

// 解析按天统计范围：有起止日期时按系统时区自然日包含式枚举，仅无范围预设回退到最近 N 天
export const resolveUsageDayRange = ({ startDate, endDate, days = 7, maxDays = 365, now = new Date() } = {}) => {
  const hasStart = startDate !== undefined && startDate !== null && String(startDate).trim() !== ''
  const hasEnd = endDate !== undefined && endDate !== null && String(endDate).trim() !== ''

  if (hasStart || hasEnd) {
    if (!hasStart || !hasEnd) {
      throw badRequest('开始日期和结束日期必须同时提供')
    }
    const startParsed = parseRangeEndpoint(startDate)
    const endParsed = parseRangeEndpoint(endDate)
    if (!startParsed || !endParsed) {
      throw badRequest('日期格式无效')
    }
    if (startParsed.type === 'datetime' && endParsed.type === 'datetime' && startParsed.date > endParsed.date) {
      throw badRequest('开始日期不能晚于结束日期')
    }
    const startDateStr =
      startParsed.type === 'date' ? startParsed.dateStr : redis.getDateStringInTimezone(startParsed.date)
    const endDateStr = endParsed.type === 'date' ? endParsed.dateStr : redis.getDateStringInTimezone(endParsed.date)

    const startUtcMs = parseCalendarDateToUtcMs(startDateStr)
    const endUtcMs = parseCalendarDateToUtcMs(endDateStr)
    if (startUtcMs === null || endUtcMs === null) {
      throw badRequest('日期格式无效')
    }
    if (startUtcMs > endUtcMs) {
      throw badRequest('开始日期不能晚于结束日期')
    }
    const totalDays = Math.floor((endUtcMs - startUtcMs) / DAY_MS) + 1
    if (totalDays > maxDays) {
      throw badRequest(`日期范围不能超过 ${maxDays} 天`)
    }
    const dates = enumerateInclusiveCalendarDates(startDateStr, endDateStr)
    return {
      mode: 'custom',
      startDateStr,
      endDateStr,
      dates,
    }
  }

  const parsedDays = parseInt(days, 10)
  const daysCount = Number.isFinite(parsedDays) && parsedDays > 0 ? Math.min(parsedDays, maxDays) : 7
  const todayStr = redis.getDateStringInTimezone(now)
  const startDateStr = shiftCalendarDateStr(todayStr, -(daysCount - 1))
  const dates = enumerateInclusiveCalendarDates(startDateStr, todayStr)
  return {
    mode: 'preset',
    startDateStr,
    endDateStr: todayStr,
    dates,
  }
}

// 解析按小时统计范围：分布与趋势共用同一套系统时区小时边界，支持跨夜区间
export const resolveUsageHourRange = ({ startDate, endDate, maxHours = 24, now = new Date() } = {}) => {
  const hasStart = startDate !== undefined && startDate !== null && String(startDate).trim() !== ''
  const hasEnd = endDate !== undefined && endDate !== null && String(endDate).trim() !== ''

  let startTime
  let endTime
  const offsetMs = getTimezoneOffsetMs()
  const hourStart = (date) => Math.floor((date.getTime() + offsetMs) / HOUR_MS) * HOUR_MS - offsetMs

  if (hasStart || hasEnd) {
    if (!hasStart || !hasEnd) {
      throw badRequest('开始日期和结束日期必须同时提供')
    }
    const startParsed = parseRangeEndpoint(startDate)
    const endParsed = parseRangeEndpoint(endDate)
    if (!startParsed || !endParsed) {
      throw badRequest('日期格式无效')
    }
    startTime = startParsed.type === 'date' ? parseDateTimeQuery(`${startParsed.dateStr} 00:00:00`) : startParsed.date
    endTime = endParsed.type === 'date' ? parseDateTimeQuery(`${endParsed.dateStr} 23:59:59`) : endParsed.date
    if (!startTime || !endTime) {
      throw badRequest('日期格式无效')
    }
    if (startTime > endTime) {
      throw badRequest('开始日期不能晚于结束日期')
    }
  } else {
    endTime = new Date(now.getTime())
    startTime = new Date(hourStart(endTime) - (maxHours - 1) * HOUR_MS)
  }

  const firstHourStartMs = hourStart(startTime)
  if (hourStart(endTime) - firstHourStartMs >= maxHours * HOUR_MS) {
    throw badRequest(`小时粒度最多选择${maxHours}个小时桶`)
  }

  const endMs = endTime.getTime()

  const hours = []
  for (let cursorMs = firstHourStartMs; cursorMs <= endMs; cursorMs += HOUR_MS) {
    const bucketDate = new Date(cursorMs)
    const tzDate = redis.getDateInTimezone(bucketDate)
    const dateStr = redis.getDateStringInTimezone(bucketDate)
    const monthStr = pad2(tzDate.getUTCMonth() + 1)
    const dayStr = pad2(tzDate.getUTCDate())
    const hourStr = pad2(tzDate.getUTCHours())
    hours.push({
      hourKey: `${dateStr}:${hourStr}`,
      dateStr,
      isoTime: bucketDate.toISOString(),
      label: `${monthStr}/${dayStr} ${hourStr}:00`,
      startMs: cursorMs,
      endMs: cursorMs + HOUR_MS - 1,
    })
  }

  return {
    startTime,
    endTime,
    hours,
  }
}
