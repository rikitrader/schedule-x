// Dispatch rules shared by the Worker and the browser: no I/O, no bindings.
import { Temporal } from 'temporal-polyfill'
import { isWorkingDay } from './work-calendar'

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
  /** AccuLynx job id the work-orders material check runs against; materialCheck is the last answer (ok, exception, unverified). */
  acculynxJobId?: string | null; materialCheck?: string | null
  opening?: Opening | null
  /** Content version the board read; a save sends it back and is refused when the job changed since. */
  version?: string
  /** Schedule changes waiting for approval in Work Orders (calendar requests). */
  pending?: PendingView[]
}
/** A proposed schedule change waiting in Work Orders; eventId null = a new booking. */
export type PendingView = {
  requestId: string; label: string; eventId: string | null; kind: 'book' | 'move' | 'cancel'; source: string; requester: string; reason: string; createdAt: string
  title: string; departmentKey: string; date: string; lastDate: string; allDay: boolean; time: number; minutes: number; assignee: string; service: Service
  /** When the days are free again unless somebody accepts (ms). */
  holdUntil?: number | null
}
/** "TENTATIVE until Mon 1/11, 3:00 PM", in Los Angeles. */
export const tentative = (p: Pick<PendingView, 'holdUntil'>) => `TENTATIVE${p.holdUntil ? ` until ${new Date(p.holdUntil).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }).replace(/^(\w+), /u, '$1 ')}` : ''}`
export type Opening = { date: string; time: number }
export type Busy = { start: number; end: number }

export const BUFFER_MINUTES = 30
const DAY_START = 8 * 60
const DAY_END = 17 * 60
export const SEARCH_DAYS = 14

export const clock = (minutes: number) => `${Math.floor(minutes / 60) % 12 || 12}:${String(minutes % 60).padStart(2, '0')} ${minutes < 720 ? 'AM' : 'PM'}`
export const addDays = (date: string, days: number) => Temporal.PlainDate.from(date).add({ days }).toString()
/** 0 = Monday … 6 = Sunday. */
export const weekday = (date: string) => Temporal.PlainDate.from(date).dayOfWeek - 1
export const formatDate = (date: string, options: Intl.DateTimeFormatOptions) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { ...options, timeZone: 'UTC' })
export const shortDate = (date: string) => formatDate(date, { month: 'short', day: 'numeric' })

/** "3380 East Chevy Chase Drive, Glendale, CA, 91206" → "Glendale". */
export const cityOf = (location: string) => location.match(/([^,]+),\s*CA\b/u)?.[1].trim() || location

/** An AccuLynx visit: a person's own appointment (estimate, leak check, meeting), not crew labor or a delivery. */
export const isVisit = (text: string) => /· (?:Appointment|Personal)\nAccuLynx #[\w-]+$/u.test(text)

/** AccuLynx has no service type, so an untouched job gets a best guess from its words; saving the job settles it. */
export function guessService(text: string): Service {
  // A visit's notes are what the customer called about ("roof leak", "wants a new roof"), not work for a crew: read its name only.
  if (isVisit(text)) text = text.split('\n', 1)[0]
  if (/· (?:CrewLabor|MaterialDelivery)\b/u.test(text) || /\b(?:install|re-?roof(?:ing)?|tear-?off|new roof)\b/iu.test(text)) return 'Installation'
  if (/\b(?:follow[- ]?up|warranty|final walk|punch list)\b/iu.test(text)) return 'Follow-up'
  if (/\b(?:repairs?|leaks?|leaking|patch|tarp)\b/iu.test(text)) return 'Repair'
  return 'Inspection'
}

/** Next working-day opening (no weekends, no federal holidays): 8 AM–5 PM, half-hour steps, 30 minutes clear on both sides, within 14 days, never in the past. Times are epoch seconds.
 *  `allowed`: the days Work Orders would take for this crew work; then only those count, however far they are. */
export function nextOpening(busy: Busy[], minutes: number, now: number, timezone: string, allowed?: string[] | null): Opening | null {
  const gap = BUFFER_MINUTES * 60
  const today = Temporal.Instant.fromEpochMilliseconds(now * 1000).toZonedDateTimeISO(timezone).toPlainDate()
  const days = allowed ? [...allowed].sort().map((date) => Temporal.PlainDate.from(date)) : Array.from({ length: SEARCH_DAYS }, (_, offset) => today.add({ days: offset })).filter((day) => isWorkingDay(day.toString()))
  for (const day of days) {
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

/** Spanish letters without their accent, written as one character or as a letter plus a mark ("José", "JOSÉ", "Jose\u0301"). Used
 *  one by one, here and in store.SCHEDULE, so both sides always say the same. */
export const NAME_LETTERS: Array<[string, string]> = [...[...'áÁéÉíÍóÓúÚüÜñÑ'].map((c, i): [string, string] => [c, 'aaeeiioouuuunn'[i]]), ['\u0301', ''], ['\u0303', ''], ['\u0308', '']]
/** One crew or person, however it was typed: "crew a", " Crew  A " and "Crew A" are the same assignee. ASCII-only
 *  lowercasing so it matches SQLite's lower() in the clash check (see store.SCHEDULE). */
export const assigneeKey = (name: string) => NAME_LETTERS.reduce((out, [from, to]) => out.replaceAll(from, to), name).trim().replace(/\s+/gu, ' ').replace(/[A-Z]/gu, (c) => c.toLowerCase())
/** The end of a company's name ("Inc.", "L.L.C.", "S.A."), never a crew. Work Orders has the same list (src/crewrules.ts). */
const ENDING = /^(?:inc|incorporated|corp|corporation|co|company|ltd|l\.? ?l\.? ?[cp]|s\.? ?a|s\.? ?r\.? ?l|c\.? ?a)\.?$/iu
/** "Crew A, Crew B" is two crews. "Smith Roofing, Inc." is one. */
export function crewsIn(assignee: string) {
  const names = assignee.split(/[,;+]/u).map(cleanAssignee).filter((name) => name && !ENDING.test(name)); const seen = new Set<string>()
  return (names.length ? names : [cleanAssignee(assignee)]).filter((name) => { const key = assigneeKey(name); return !seen.has(key) && seen.add(key) })
}
/** How an assignee is stored: trimmed, single spaces, case kept. */
export const cleanAssignee = (name: string) => name.trim().replace(/\s+/gu, ' ')

// Money stays off the board for Limited (viewer) staff: amounts after $, before %, next to a currency, or beside a money word.
const AMOUNT = '\\d+(?:,\\d{3})*(?:\\.\\d+)?'
/** Next to a money word, but not money: a phone number, a time or date, a count of something, the number of a job. */
const NOT_MONEY = '(?![\\d,.]*\\d)(?![-.\\s]\\d{3}[-.\\s]\\d{4})(?!\\)?\\s?:\\d)(?!(?<=(?<!\\d)\\d{1,2})/\\d{1,2}(?!\\d))(?!\\s*(?:squares?|sqs?|bundles?|rolls?|sheets?|pieces?|pcs|boxes|days?|weeks?|hours?|feet|ft|vents?|cuadros?|rollos?|d[ií]as?|semanas?|horas?)\\b)'
const MONEY_WORDS = new RegExp(`(\\b(?:prices?|costs?|totals?|contracts?|margins?|deposits?|balances?|invoices?|amounts?|payments?|paid|fees?|precios?|costos?|pagos?|dep[oó]sitos?|saldos?|facturas?|montos?|abonos?|anticipos?)\\b[^\\d\\n]{0,24}?(?:\\d{1,2}/\\d{1,2}(?:/\\d{2,4})?\\s+)?)${AMOUNT}${NOT_MONEY}`, 'giu')
const MONEY_OF = new RegExp(`(•••\\s?(?:of|out of|de|/)\\s?)${AMOUNT}${NOT_MONEY}`, 'giu')
const MONEY_RANGE = new RegExp(`(•••[-–/])${AMOUNT}${NOT_MONEY}`, 'gu')
const MONEY_CHECK = new RegExp(`(\\b(?:cash|efectivo|cheque|check)\\s(?:for|of|de|por)\\s)\\d[\\d,.]{2,}${NOT_MONEY}`, 'giu')
const MONEY_AFTER = new RegExp(`(?<![\\d,.])(?<!\\bjob\\s?#?\\s?)${AMOUNT}(k?\\s?(?:(?:in|de)\\s)?(?:deposit|balance|down payment|cash|USD|dollars?|bucks|d[oó]lares|dep[oó]sito|saldo|abono|anticipo|en efectivo|efectivo)(?![\\p{L}\\p{N}]))`, 'giu')
const MONEY_USD = new RegExp(`(\\bUSD\\s?)${AMOUNT}`, 'giu')
export function redactMoney(text: string) {
  return text.replace(/(?:US)?\$\s*\d+(?:,\d{3})*(?:\.\d+)?(?:\s?[kKmM]\b)?/gu, () => '$•••').replace(/\d+(?:,\d{3})*(?:\.\d+)?\s?%/gu, () => '••%').replace(MONEY_AFTER, (_, tail: string) => `•••${tail}`).replace(MONEY_USD, (_, lead: string) => `${lead}•••`).replace(MONEY_WORDS, (_, lead: string) => `${lead}•••`).replace(MONEY_RANGE, (_, lead: string) => `${lead}•••`).replace(MONEY_CHECK, (_, lead: string) => `${lead}•••`).replace(MONEY_OF, (_, lead: string) => `${lead}•••`)
}
