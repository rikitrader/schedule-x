// Working days for WCPR dispatch: Monday to Friday, minus US federal holidays on their observed dates
// (5 U.S.C. 6103: a Saturday holiday is observed the Friday before, a Sunday one the Monday after).
// Dates are plain calendar dates in the board's time zone (America/Los_Angeles); no I/O, shared with the browser.
import { Temporal } from 'temporal-polyfill'

type Day = Temporal.PlainDate
const on = (year: number, month: number, day: number) => Temporal.PlainDate.from({ year, month, day })
/** The nth given weekday (1 = Monday … 7 = Sunday) of a month. */
function nth(year: number, month: number, weekday: number, n: number) { const first = on(year, month, 1); return first.add({ days: ((weekday - first.dayOfWeek + 7) % 7) + 7 * (n - 1) }) }
function lastOf(year: number, month: number, weekday: number) { const end = on(year, month, 1).add({ months: 1 }).subtract({ days: 1 }); return end.subtract({ days: (end.dayOfWeek - weekday + 7) % 7 }) }
const observed = (day: Day) => (day.dayOfWeek === 6 ? day.subtract({ days: 1 }) : day.dayOfWeek === 7 ? day.add({ days: 1 }) : day)

function federal(year: number): Array<[Day, string]> {
  const fixed: Array<[Day, string]> = [[on(year, 1, 1), "New Year's Day"], [on(year, 7, 4), 'Independence Day'], [on(year, 11, 11), 'Veterans Day'], [on(year, 12, 25), 'Christmas Day']]
  if (year >= 2021) fixed.push([on(year, 6, 19), 'Juneteenth'])
  const shifted = fixed.map(([day, name]): [Day, string] => { const seen = observed(day); return [seen, seen.equals(day) ? name : `${name} (observed)`] })
  return [...shifted, [nth(year, 1, 1, 3), 'Martin Luther King Jr. Day'], [nth(year, 2, 1, 3), "Washington's Birthday"], [lastOf(year, 5, 1), 'Memorial Day'], [nth(year, 9, 1, 1), 'Labor Day'], [nth(year, 10, 1, 2), 'Columbus Day'], [nth(year, 11, 4, 4), 'Thanksgiving Day']]
}

const byYear = new Map<number, Map<string, string>>()
/** Observed federal holidays that fall in a year (New Year's of the next year can be observed on Dec 31). */
export function holidaysIn(year: number): Map<string, string> {
  let found = byYear.get(year)
  if (!found) { found = new Map([...federal(year), ...federal(year + 1)].filter(([day]) => day.year === year).map(([day, name]) => [day.toString(), name])); byYear.set(year, found) }
  return found
}

/** Why a date is not a working day ("Saturday", "Christmas Day (observed)"), or null when it is one. */
export function offDayReason(date: string): string | null {
  const day = Temporal.PlainDate.from(date)
  if (day.dayOfWeek === 6) return 'Saturday'
  if (day.dayOfWeek === 7) return 'Sunday'
  return holidaysIn(day.year).get(day.toString()) ?? null
}
export const isWorkingDay = (date: string) => offDayReason(date) === null

/** The first `count` working days from `start` on (start included when it is one). */
export function workingDays(start: string, count: number): string[] {
  const out: string[] = []
  for (let day = Temporal.PlainDate.from(start); out.length < count; day = day.add({ days: 1 })) if (isWorkingDay(day.toString())) out.push(day.toString())
  return out
}
export const nextWorkingDay = (date: string) => workingDays(date, 1)[0]
