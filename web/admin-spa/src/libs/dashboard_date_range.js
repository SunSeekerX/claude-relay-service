const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

export const countDashboardHourBuckets = (startWallMs, endWallMs) =>
  Math.floor(endWallMs / HOUR_MS) - Math.floor(startWallMs / HOUR_MS) + 1

const last24HourBuckets = (now, systemTimezone) => {
  const offset = (systemTimezone ?? 8) * HOUR_MS
  const currentHour = Math.floor((now.getTime() + offset) / HOUR_MS) * HOUR_MS - offset
  return { start: new Date(currentHour - 23 * HOUR_MS), end: new Date(now.getTime()) }
}

const pad2 = (value) => String(value).padStart(2, '0')

const extractDatePart = (value) => {
  if (!value) return ''
  return String(value).trim().split(/[T ]/)[0] || ''
}

const parseCalendarDateUtcMs = (dateStr) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim())
  if (!match) return Number.NaN
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
}

const formatUtcDateStr = (utcMs) => {
  const date = new Date(utcMs)
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`
}

export const parseSystemWallTimeUtcMs = (timeStr) => {
  if (!timeStr) return Number.NaN
  const [datePart, timePart = '00:00:00'] = String(timeStr).trim().split(/[T ]/)
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(datePart || '')
  if (!dateMatch) return Number.NaN
  const timeParts = timePart.split(':').map(Number)
  const hours = Number.isFinite(timeParts[0]) ? timeParts[0] : 0
  const minutes = Number.isFinite(timeParts[1]) ? timeParts[1] : 0
  const seconds = Number.isFinite(timeParts[2]) ? timeParts[2] : 0
  return Date.UTC(
    Number(dateMatch[1]),
    Number(dateMatch[2]) - 1,
    Number(dateMatch[3]),
    hours,
    minutes,
    seconds
  )
}

export const systemTimeStringToISO = (timeStr, systemTimezone = 8) => {
  const tz = systemTimezone ?? 8
  const wallUtcMs = parseSystemWallTimeUtcMs(timeStr)
  if (!Number.isFinite(wallUtcMs)) return ''
  return new Date(wallUtcMs - tz * HOUR_MS).toISOString()
}

export const getSystemTimezoneDateString = (date = new Date(), systemTimezone = 8) => {
  const tz = systemTimezone ?? 8
  const shifted = new Date(date.getTime() + tz * HOUR_MS)
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`
}

export const formatSystemTimezoneDateTime = (date, systemTimezone = 8) => {
  if (!date) return ''
  const tz = systemTimezone ?? 8
  const systemTime = new Date(date.getTime() + tz * HOUR_MS)
  const year = systemTime.getUTCFullYear()
  const month = pad2(systemTime.getUTCMonth() + 1)
  const day = pad2(systemTime.getUTCDate())
  const hours = pad2(systemTime.getUTCHours())
  const minutes = pad2(systemTime.getUTCMinutes())
  const seconds = pad2(systemTime.getUTCSeconds())
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`
}

export const shiftCalendarDateStr = (dateStr, deltaDays) => {
  const utcMs = parseCalendarDateUtcMs(dateStr)
  if (!Number.isFinite(utcMs)) return ''
  return formatUtcDateStr(utcMs + deltaDays * DAY_MS)
}

export const getSystemTimezoneDayBoundsFromDateStr = (dateStr, systemTimezone = 8) => {
  const tz = systemTimezone ?? 8
  const utcMs = parseCalendarDateUtcMs(dateStr)
  if (!Number.isFinite(utcMs)) return null
  const offsetMs = tz * HOUR_MS
  return {
    start: new Date(utcMs - offsetMs),
    end: new Date(utcMs + DAY_MS - 1 - offsetMs)
  }
}

export const getSystemTimezoneDay = (localDate, startOfDay = true, systemTimezone = 8) => {
  const dateStr = getSystemTimezoneDateString(localDate, systemTimezone)
  const bounds = getSystemTimezoneDayBoundsFromDateStr(dateStr, systemTimezone)
  return startOfDay ? bounds.start : bounds.end
}

// 包含式自然日天数：同一天返回 1，12-01 至 12-03 返回 3
export const calculateInclusiveDaysBetween = (start, end) => {
  const startStr = extractDatePart(start)
  const endStr = extractDatePart(end)
  const startUtc = parseCalendarDateUtcMs(startStr)
  const endUtc = parseCalendarDateUtcMs(endStr)
  if (!Number.isFinite(startUtc) || !Number.isFinite(endUtc)) return 7
  return Math.floor(Math.abs(endUtc - startUtc) / DAY_MS) + 1
}

export const getEffectiveDashboardGranularity = (dateFilter, trendGranularity) =>
  dateFilter?.type === 'preset' && dateFilter?.preset === 'today' && trendGranularity === 'day'
    ? 'hour'
    : trendGranularity

export const getPresetDateRange = ({
  preset,
  granularity = 'day',
  presetOptions = [],
  systemTimezone = 8,
  now = new Date()
}) => {
  const todayStr = getSystemTimezoneDateString(now, systemTimezone)

  if (granularity === 'hour') {
    switch (preset) {
      case 'today':
        return getSystemTimezoneDayBoundsFromDateStr(todayStr, systemTimezone)
      case 'yesterday':
        return getSystemTimezoneDayBoundsFromDateStr(
          shiftCalendarDateStr(todayStr, -1),
          systemTimezone
        )
      case 'dayBefore':
        return getSystemTimezoneDayBoundsFromDateStr(
          shiftCalendarDateStr(todayStr, -2),
          systemTimezone
        )
      case 'last24h':
      default:
        return last24HourBuckets(now, systemTimezone)
    }
  }

  if (preset === 'today') {
    return getSystemTimezoneDayBoundsFromDateStr(todayStr, systemTimezone)
  }

  const option = presetOptions.find((item) => item.value === preset)
  const days = option?.days || (preset === '30days' ? 30 : 7)
  const startDateStr = shiftCalendarDateStr(todayStr, -(days - 1))
  const startBounds = getSystemTimezoneDayBoundsFromDateStr(startDateStr, systemTimezone)
  const endBounds = getSystemTimezoneDayBoundsFromDateStr(todayStr, systemTimezone)
  return {
    start: startBounds.start,
    end: endBounds.end,
    startDateStr,
    endDateStr: todayStr,
    days
  }
}

export const buildQueryUrl = (path, params) => {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      search.set(key, String(value))
    }
  }
  return `${path}?${search.toString()}`
}

// 为同一次刷新统一解析趋势图与模型分布的查询参数，保证按天自定义自然日范围与按小时边界完全一致
export const resolveDashboardQueryContext = ({
  dateFilter,
  trendGranularity,
  systemTimezone = 8,
  now = new Date(),
  refreshId = ''
}) => {
  const effectiveGranularity = getEffectiveDashboardGranularity(dateFilter, trendGranularity)
  const tz = systemTimezone ?? 8
  const sharedRefresh = refreshId ? { refreshId } : {}

  if (effectiveGranularity === 'hour') {
    let startIso = ''
    let endIso = ''
    if (dateFilter.type === 'preset') {
      const range = getPresetDateRange({
        preset: dateFilter.preset,
        granularity: 'hour',
        presetOptions: dateFilter.presetOptions || [],
        systemTimezone: tz,
        now
      })
      startIso = range.start.toISOString()
      endIso = range.end.toISOString()
    } else if (dateFilter.customRange && dateFilter.customRange.length === 2) {
      startIso = systemTimeStringToISO(dateFilter.customRange[0], tz)
      endIso = systemTimeStringToISO(dateFilter.customRange[1], tz)
    } else {
      const range = last24HourBuckets(now, tz)
      startIso = range.start.toISOString()
      endIso = range.end.toISOString()
    }

    return {
      granularity: 'hour',
      days: 1,
      modelPeriod: 'daily',
      trendParams: {
        granularity: 'hour',
        startDate: startIso,
        endDate: endIso,
        ...sharedRefresh
      },
      modelStatsParams: {
        period: 'daily',
        granularity: 'hour',
        startDate: startIso,
        endDate: endIso,
        includeMeta: '1',
        ...sharedRefresh
      }
    }
  }

  if (dateFilter.type === 'custom') {
    const rawStart = extractDatePart(dateFilter.customRange?.[0] || dateFilter.customStart)
    const rawEnd = extractDatePart(dateFilter.customRange?.[1] || dateFilter.customEnd)
    if (rawStart && rawEnd) {
      const startDateStr = rawStart <= rawEnd ? rawStart : rawEnd
      const endDateStr = rawStart <= rawEnd ? rawEnd : rawStart
      const startBounds = getSystemTimezoneDayBoundsFromDateStr(startDateStr, tz)
      const endBounds = getSystemTimezoneDayBoundsFromDateStr(endDateStr, tz)
      const days = calculateInclusiveDaysBetween(startDateStr, endDateStr)
      const startIso = startBounds.start.toISOString()
      const endIso = endBounds.end.toISOString()
      return {
        granularity: 'day',
        days,
        modelPeriod: 'daily',
        startDateStr,
        endDateStr,
        trendParams: {
          granularity: 'day',
          startDate: startIso,
          endDate: endIso,
          ...sharedRefresh
        },
        modelStatsParams: {
          period: 'daily',
          granularity: 'day',
          startDate: startIso,
          endDate: endIso,
          includeMeta: '1',
          ...sharedRefresh
        }
      }
    }
  }

  const presetRange = getPresetDateRange({
    preset: dateFilter.preset,
    granularity: 'day',
    presetOptions: dateFilter.presetOptions || [],
    systemTimezone: tz,
    now
  })
  const days = presetRange.days || 7
  const modelPeriod = dateFilter.preset === 'today' ? 'daily' : 'monthly'

  return {
    granularity: 'day',
    days,
    modelPeriod,
    startDateStr: presetRange.startDateStr,
    endDateStr: presetRange.endDateStr,
    trendParams: {
      granularity: 'day',
      days,
      ...sharedRefresh
    },
    modelStatsParams: {
      period: modelPeriod,
      granularity: 'day',
      startDate: presetRange.start.toISOString(),
      endDate: presetRange.end.toISOString(),
      includeMeta: '1',
      ...sharedRefresh
    }
  }
}
