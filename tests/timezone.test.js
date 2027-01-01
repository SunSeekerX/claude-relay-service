import { jest } from '@jest/globals'
import { getDateInTimezone, getDateStringInTimezone, getHourInTimezone, getWeekStringInTimezone, getPeriodString, getNextResetTime, getPeriodStartDate } from '../src/common/timezone.js'

describe('timezone utils', () => {
  test('getDateInTimezone shifts utc date by offset hours', () => {
    const result = getDateInTimezone(new Date('2026-04-07T00:00:00.000Z'), 8)
    expect(result.toISOString()).toBe('2026-04-07T08:00:00.000Z')
  })

  test('getDateStringInTimezone returns shifted calendar date', () => {
    expect(getDateStringInTimezone(new Date('2026-04-06T20:00:00.000Z'), 8)).toBe('2026-04-07')
  })

  test('getHourInTimezone returns shifted hour', () => {
    expect(getHourInTimezone(new Date('2026-04-06T20:00:00.000Z'), 8)).toBe(4)
  })

  test.each([
    ['2026-12-31T16:00:00.000Z', '2026-W53'],
    ['2027-01-03T15:59:59.999Z', '2026-W53'],
    ['2027-01-03T16:00:00.000Z', '2027-W01'],
    ['2027-01-04T04:00:00.000Z', '2027-W01'],
    ['2027-01-10T15:59:59.999Z', '2027-W01'],
    ['2027-01-10T16:00:00.000Z', '2027-W02'],
  ])('keeps ISO week boundaries in the business timezone at %s', (instant, week) => {
    expect(getWeekStringInTimezone(new Date(instant), 8)).toBe(week)
  })

  test('getPeriodString respects reset day/hour', () => {
    const result = getPeriodString(1, 8, new Date('2026-04-08T01:00:00.000Z'), 8)
    expect(result).toBe('2026-04-06T08')
  })

  test('getNextResetTime returns utc instant for next configured reset', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-04-07T00:00:00.000Z'))
    const result = getNextResetTime(1, 8, 8)
    expect(result).toBeInstanceOf(Date)
    jest.useRealTimers()
  })

  test('getPeriodStartDate returns shifted local period start date', () => {
    const result = getPeriodStartDate(1, 8, new Date('2026-04-08T01:00:00.000Z'), 8)
    expect(result).toBeInstanceOf(Date)
    expect(result.getUTCHours()).toBe(8)
  })
})
