// Dispatch rules shared by the Worker and the browser: no I/O, no bindings.
import { Temporal } from 'temporal-polyfill'

export const SERVICES = ['Inspection', 'Installation', 'Repair', 'Follow-up'] as const
export const STATUSES = ['Scheduled', 'Confirmed', 'En route', 'On site', 'Complete', 'Canceled'] as const
export type Service = (typeof SERVICES)[number]
export type Status = (typeof STATUSES)[number]

/** Closeout steps from the workflow; `lead` steps need a department manager. */
export const CLOSEOUT = [
  { key: 'photos', label: 'Photos uploaded', lead: false },
  { key: 'scope', label: 'Scope changes signed, or none', lead: false },
  { key: 'verified', label: 'Supervisor verified the work', lead: true },
  { key: 'billing', label: 'Released to billing', lead: true },
  { key: 'warranty', label: 'Warranty follow-up set', lead: false },
] as const
export type CloseoutKey = (typeof CLOSEOUT)[number]['key']
export type Closeout = Partial<Record<CloseoutKey, { by: string; at: string }>>

export type Job = {
  id: string; request: boolean; departmentKey: string; title: string; location: string
  service: Service; serviceGuessed: boolean; assignee: string; status: Status; notes: string; urgent: boolean; closeout: Closeout
  /** Read-only text that came with an AccuLynx appointment. */
  details: string; fromAccuLynx: boolean
  allDay: boolean; date: string; lastDate: string; time: number; minutes: number; createdAt?: string
  opening?: Opening | null
}
export type Opening = { date: string; time: number }
export type Busy = { start: number; end: number }

export const BUFFER_MINUTES = 30
const DAY_START = 8 * 60
const DAY_END = 17 * 60
const SEARCH_DAYS = 14

export const clock = (minutes: number) => `${Math.floor(minutes / 60) % 12 || 12}:${String(minutes % 60).padStart(2, '0')} ${minutes < 720 ? 'AM' : 'PM'}`
export const addDays = (date: string, days: number) => Temporal.PlainDate.from(date).add({ days }).toString()
/** 0 = Monday … 6 = Sunday. */
export const weekday = (date: string) => Temporal.PlainDate.from(date).dayOfWeek - 1
export const formatDate = (date: string, options: Intl.DateTimeFormatOptions) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { ...options, timeZone: 'UTC' })
export const shortDate = (date: string) => formatDate(date, { month: 'short', day: 'numeric' })

/** "3380 East Chevy Chase Drive, Glendale, CA, 91206" → "Glendale". */
export const cityOf = (location: string) => location.match(/([^,]+),\s*CA\b/u)?.[1].trim() || location

/** AccuLynx has no service type, so an untouched job gets a best guess from its words; saving the job settles it. */
export function guessService(text: string): Service {
  if (/· (?:CrewLabor|MaterialDelivery)\b/u.test(text) || /\b(?:install|re-?roof(?:ing)?|tear-?off|new roof)\b/iu.test(text)) return 'Installation'
  if (/\b(?:follow[- ]?up|warranty|final walk|punch list)\b/iu.test(text)) return 'Follow-up'
  if (/\b(?:repairs?|leaks?|leaking|patch|tarp)\b/iu.test(text)) return 'Repair'
  return 'Inspection'
}

/** Next weekday opening: 8 AM–5 PM, half-hour steps, 30 minutes clear on both sides, within 14 days, never in the past. Times are epoch seconds. */
export function nextOpening(busy: Busy[], minutes: number, now: number, timezone: string): Opening | null {
  const gap = BUFFER_MINUTES * 60
  const today = Temporal.Instant.fromEpochMilliseconds(now * 1000).toZonedDateTimeISO(timezone).toPlainDate()
  for (let offset = 0; offset < SEARCH_DAYS; offset += 1) {
    const day = today.add({ days: offset }); if (day.dayOfWeek > 5) continue
    const midnight = Math.floor(day.toZonedDateTime({ timeZone: timezone, plainTime: '08:00' }).epochMilliseconds / 1000) - DAY_START * 60
    for (let time = DAY_START; time + minutes <= DAY_END; time += 30) {
      const start = midnight + time * 60; const end = start + minutes * 60
      if (start > now && !busy.some((b) => start < b.end + gap && b.start < end + gap)) return { date: day.toString(), time }
    }
  }
  return null
}

/** Two spellings of one customer ("Smith, John" / "John Smith") compare equal. */
export const nameKey = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').sort().join(' ')
/** Street line of an address, or '' when there is no house number to compare. */
export function streetKey(location: string) { const street = location.split(',')[0].toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim(); return /^\d+ \p{L}/u.test(street) ? street : '' }
