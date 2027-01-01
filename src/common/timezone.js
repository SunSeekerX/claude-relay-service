export const DAY_MS = 24 * 60 * 60 * 1000

export const getDateInTimezone = (date = new Date(), offset = 8) => {
  const offsetMs = offset * 3600000
  return new Date(date.getTime() + offsetMs)
}

export const getDateStringInTimezone = (date = new Date(), offset = 8) => {
  const tzDate = getDateInTimezone(date, offset)
  return `${tzDate.getUTCFullYear()}-${String(tzDate.getUTCMonth() + 1).padStart(2, '0')}-${String(
    tzDate.getUTCDate(),
  ).padStart(2, '0')}`
}

export const getHourInTimezone = (date = new Date(), offset = 8) => {
  const tzDate = getDateInTimezone(date, offset)
  return tzDate.getUTCHours()
}

export const getWeekStringInTimezone = (date = new Date(), offset = 8) => {
  const thursday = getDateInTimezone(date, offset)
  thursday.setUTCHours(0, 0, 0, 0)
  thursday.setUTCDate(thursday.getUTCDate() + 4 - (thursday.getUTCDay() || 7))
  const year = thursday.getUTCFullYear()
  const weekNumber = 1 + Math.floor((thursday.getTime() - Date.UTC(year, 0, 1)) / (7 * DAY_MS))
  return `${year}-W${String(weekNumber).padStart(2, '0')}`
}

export const getPeriodString = (resetDay = 1, resetHour = 0, date = new Date(), offset = 8) => {
  const tzDate = getDateInTimezone(date, offset)
  const currentDay = tzDate.getUTCDay() || 7
  const currentHour = tzDate.getUTCHours()

  let daysSinceReset = (currentDay - resetDay + 7) % 7
  if (daysSinceReset === 0 && currentHour < resetHour) {
    daysSinceReset = 7
  }

  const periodStart = new Date(tzDate)
  periodStart.setUTCDate(tzDate.getUTCDate() - daysSinceReset)
  periodStart.setUTCHours(resetHour, 0, 0, 0)

  const y = periodStart.getUTCFullYear()
  const m = String(periodStart.getUTCMonth() + 1).padStart(2, '0')
  const d = String(periodStart.getUTCDate()).padStart(2, '0')
  const h = String(periodStart.getUTCHours()).padStart(2, '0')

  return `${y}-${m}-${d}T${h}`
}

export const getNextResetTime = (resetDay = 1, resetHour = 0, offset = 8) => {
  const tzDate = getDateInTimezone(new Date(), offset)
  const currentDay = tzDate.getUTCDay() || 7
  const currentHour = tzDate.getUTCHours()

  let daysUntilReset = (resetDay - currentDay + 7) % 7
  if (daysUntilReset === 0 && currentHour >= resetHour) {
    daysUntilReset = 7
  }

  const resetTz = new Date(tzDate)
  resetTz.setUTCDate(tzDate.getUTCDate() + daysUntilReset)
  resetTz.setUTCHours(resetHour, 0, 0, 0)

  return new Date(resetTz.getTime() - offset * 3600000)
}

export const getPeriodStartDate = (resetDay = 1, resetHour = 0, date = new Date(), offset = 8) => {
  const tzDate = getDateInTimezone(date, offset)
  const currentDay = tzDate.getUTCDay() || 7
  const currentHour = tzDate.getUTCHours()

  let daysSinceReset = (currentDay - resetDay + 7) % 7
  if (daysSinceReset === 0 && currentHour < resetHour) {
    daysSinceReset = 7
  }

  const periodStart = new Date(tzDate)
  periodStart.setUTCDate(tzDate.getUTCDate() - daysSinceReset)
  periodStart.setUTCHours(resetHour, 0, 0, 0)

  return periodStart
}
