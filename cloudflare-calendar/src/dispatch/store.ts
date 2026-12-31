/// <reference types="@cloudflare/workers-types" />
import { Temporal } from 'temporal-polyfill'
import { toZoned } from '../event-time'
import { employeeWorkspace, timezone, type Env } from '../tenant'
import { ClientError } from '../util'
import { fnv } from './approval'
import { CREW_WORK, crewsNow, peopleIn, type Crew, type Shared } from './people'
import { BUFFER_MINUTES, NAME_LETTERS, SEARCH_DAYS, assigneeKey, clock, crewsIn, formatDate, guessService, nameKey, shortDate, streetKey, type Busy, type Closeout, type Job, type Service, type Status } from './rules'

export type ScheduleRow = {
  id: string; department_key: string; title: string; start_at: string; end_at: string; is_all_day: number; description: string; location: string; revision: number
  service: string | null; status: string; notes: string; urgent: number; closeout_json: string; assignee: string; own_assignee: string | null; start_ts: number; end_ts: number
  updated_at: string; acculynx_job_id: string | null; material_check: string | null
}
export type RequestRow = { id: string; department_key: string; title: string; location: string; service: string | null; assignee: string | null; status: string; notes: string; urgent: number; closeout_json: string; minutes: number; created_at: string; updated_at?: string; acculynx_job_id?: string | null; material_check?: string | null }

export const isAccuLynx = (description: string) => /\nAccuLynx #[\w-]+$/u.test(`\n${description}`)
const LOOKBACK = 62 * 86400 // a job longer than two months is not a thing; keeps the range query on the index

export function jobFromRow(row: ScheduleRow, tz: string): Job {
  const synced = isAccuLynx(row.description); const allDay = row.is_all_day === 1
  const base = {
    id: row.id, request: false, departmentKey: row.department_key, title: row.title, location: row.location, assignee: row.assignee, status: row.status as Status, urgent: row.urgent === 1,
    service: (row.service as Service | null) ?? guessService(`${row.title}\n${row.description}`), serviceGuessed: !row.service, closeout: JSON.parse(row.closeout_json) as Closeout,
    notes: synced ? row.notes : row.description, details: synced ? row.description : '', fromAccuLynx: synced, allDay, acculynxJobId: row.acculynx_job_id ?? null, materialCheck: row.material_check ?? null,
    // What the editor saw: a save that carries an older version is refused (409) instead of overwriting a newer change.
    version: fnv(JSON.stringify(row)),
  }
  if (allDay) {
    // All-day ends are exclusive: a one-day event ends on the next date.
    const start = Temporal.PlainDate.from(row.start_at); const last = Temporal.PlainDate.from(row.end_at).subtract({ days: 1 })
    return { ...base, date: start.toString(), lastDate: Temporal.PlainDate.compare(last, start) < 0 ? start.toString() : last.toString(), time: 0, minutes: 0 }
  }
  const start = toZoned(row.start_at, tz).withTimeZone(tz); const end = toZoned(row.end_at, tz).withTimeZone(tz)
  return { ...base, date: start.toPlainDate().toString(), lastDate: end.subtract({ seconds: 1 }).toPlainDate().toString(), time: start.hour * 60 + start.minute, minutes: Math.round((row.end_ts - row.start_ts) / 60) }
}

export const jobFromRequest = (row: RequestRow): Job => ({
  id: row.id, request: true, departmentKey: row.department_key, title: row.title, location: row.location, assignee: row.assignee ?? '', status: row.status as Status, urgent: row.urgent === 1,
  service: (row.service as Service | null) ?? 'Inspection', serviceGuessed: false, closeout: JSON.parse(row.closeout_json) as Closeout, notes: row.notes, details: '', fromAccuLynx: false,
  allDay: false, date: '', lastDate: '', time: 540, minutes: row.minutes, createdAt: row.created_at, acculynxJobId: row.acculynx_job_id ?? null, materialCheck: row.material_check ?? null, version: fnv(JSON.stringify(row)),
})

const marks = (values: unknown[]) => values.map(() => '?').join(',')
const isoDay = (epoch: number) => new Date(epoch * 1000).toISOString().slice(0, 10)

/** Jobs touching [from, to) (epoch seconds), canceled ones included so they can be found and restored. */
export const SCHEDULE_LIMIT = 2000
export async function scheduleBetween(env: Env, departments: string[], from: number, to: number) {
  if (!departments.length) return []
  const rows = await env.CALENDAR_DB.prepare(`SELECT * FROM dispatch_schedule WHERE workspace_id=? AND department_key IN (${marks(departments)}) AND start_at>=? AND start_at<? AND start_ts<? AND end_ts>? ORDER BY start_ts, title LIMIT ${SCHEDULE_LIMIT + 1}`)
    .bind(employeeWorkspace(env), ...departments, isoDay(from - LOOKBACK), isoDay(to + 2 * 86400), to, from).all<ScheduleRow>()
  return rows.results
}

export async function openRequests(env: Env, departments: string[]) {
  if (!departments.length) return []
  const rows = await env.CALENDAR_DB.prepare(`SELECT * FROM dispatch_jobs WHERE workspace_id=? AND is_request=1 AND status<>'Canceled' AND department_key IN (${marks(departments)}) ORDER BY urgent DESC, created_at`)
    .bind(employeeWorkspace(env), ...departments).all<RequestRow>()
  return rows.results
}

export const findScheduled = (env: Env, id: string) => env.CALENDAR_DB.prepare('SELECT * FROM dispatch_schedule WHERE workspace_id=? AND id=?').bind(employeeWorkspace(env), id).first<ScheduleRow>()
export const findRequest = (env: Env, id: string) => env.CALENDAR_DB.prepare('SELECT * FROM dispatch_jobs WHERE workspace_id=? AND id=? AND is_request=1').bind(employeeWorkspace(env), id).first<RequestRow>()

/** Same customer, or same street address, among open requests and jobs from the last month on. */
export async function sameCustomer(env: Env, departments: string[], name: string, street: string): Promise<Job | null> {
  if (!departments.length) return null
  const same = (job: { title: string; location: string }) => (name !== '' && nameKey(job.title) === name) || (street !== '' && streetKey(job.location) === street)
  const request = (await openRequests(env, departments)).find(same); if (request) return jobFromRequest(request)
  // Names and addresses only, so all of them can be read: a list that stops at some number would miss the twin after it.
  const now = Date.now() / 1000; const booked = await env.CALENDAR_DB.prepare(`SELECT id, title, location FROM dispatch_schedule WHERE workspace_id=? AND department_key IN (${marks(departments)}) AND status<>'Canceled' AND start_at>=? AND start_at<? ORDER BY start_at, id`)
    .bind(employeeWorkspace(env), ...departments, isoDay(now - 30 * 86400), isoDay(now + 365 * 86400)).all<{ id: string; title: string; location: string }>()
  const twin = booked.results.find(same); const row = twin && await findScheduled(env, twin.id); return row ? jobFromRow(row, timezone(env)) : null
}

/** "PEÑA", "peña" and "pena" are the same word to somebody searching. SQLite only lowercases A-Z. */
const ACCENTS: Array<[string, string]> = [['áÁàÀâÂäÄãÃ', 'a'], ['éÉèÈêÊëË', 'e'], ['íÍìÌîÎïÏ', 'i'], ['óÓòÒôÔöÖõÕ', 'o'], ['úÚùÙûÛüÜ', 'u'], ['ñÑ', 'n'], ['çÇ', 'c']]
const plain = (text: string) => ACCENTS.reduce((out, [from, to]) => out.replace(new RegExp(`[${from}]`, 'gu'), to), text.normalize('NFC')).replace(/[A-Z]/gu, (c) => c.toLowerCase())
const PLAIN_SQL = ACCENTS.flatMap(([from, to]) => [...from].map((c) => [c, to])).reduce((sql, [c, to]) => `replace(${sql},'${c}','${to}')`, "lower(title||' '||location)")
/** Jobs and requests on any date whose name or address has all these words, canceled ones too, the nearest dates first. `shown` is
 *  the job as the caller may see it: hidden amounts cannot be found by searching for them. */
export async function searchJobs(env: Env, departments: string[], words: string[], shown: (job: Job) => Job, max: number) {
  if (!departments.length) return []
  const match = words.map(() => `instr(${PLAIN_SQL},?)>0`).join(' AND '); const values = [employeeWorkspace(env), ...departments, ...words.map(plain)]
  const [requests, booked] = await Promise.all([
    env.CALENDAR_DB.prepare(`SELECT * FROM dispatch_jobs WHERE workspace_id=? AND department_key IN (${marks(departments)}) AND ${match} AND is_request=1 ORDER BY created_at DESC LIMIT 200`).bind(...values).all<RequestRow>(),
    env.CALENDAR_DB.prepare(`SELECT * FROM dispatch_schedule WHERE workspace_id=? AND department_key IN (${marks(departments)}) AND ${match} ORDER BY abs(start_ts-?) LIMIT 200`).bind(...values, Date.now() / 1000).all<ScheduleRow>(),
  ])
  const jobs = [...requests.results.map(jobFromRequest), ...booked.results.map((row) => jobFromRow(row, timezone(env)))].map(shown).filter((job) => { const text = plain(`${job.title} ${job.location}`); return words.every((word) => text.includes(plain(word))) })
  return jobs.slice(0, max)
}

/** What an assignee already has in the days the next opening is looked for in, whatever department it sits in; for a crew also what its
 *  people have with their other crews or on their own. `beside`: a repair of this
 *  AccuLynx job is looking; another repair without a start time is not in its way (Work Orders counts them). */
export async function busyTimes(env: Env, assignee: string, now: number, days = SEARCH_DAYS, beside: string | null = null): Promise<Busy[]> {
  const rows = await env.CALENDAR_DB.prepare(`SELECT start_ts AS start, end_ts AS end, s.who<>? AND s.service IN ('${CREW_WORK.join("','")}') AS whole FROM ${SCHEDULE} s WHERE workspace_id=? AND (s.who=? OR EXISTS (SELECT 1 FROM json_each(?) c WHERE instr(s.crews,','||c.value||',')>0)) AND status<>'Canceled' AND start_at>=? AND start_at<? AND start_ts<? AND end_ts>?${beside ? " AND NOT (s.is_all_day=1 AND s.service='Repair' AND s.acculynx_job_id IS NOT NULL AND s.acculynx_job_id<>?)" : ''}`)
    .bind(assigneeKey(assignee), employeeWorkspace(env), assigneeKey(assignee), JSON.stringify(peopleIn(await crewList(env), assignee).flatMap((person) => person.others)), isoDay(now - LOOKBACK), isoDay(now + (days + 3) * 86400), now + (days + 1) * 86400, now - BUFFER_MINUTES * 60, ...(beside ? [beside] : [])).all<Busy & { whole: number }>()
  // Their crew work with another crew takes the whole day, as `personBusy` says on saving.
  const midnight = (ts: number, add: number) => Temporal.Instant.fromEpochMilliseconds(ts * 1000).toZonedDateTimeISO(timezone(env)).toPlainDate().add({ days: add }).toZonedDateTime({ timeZone: timezone(env) }).epochMilliseconds / 1000
  return rows.results.map(({ start, end, whole }) => (whole ? { start: midnight(start, 0), end: midnight(end - 1, 1) } : { start, end }))
}

/** People and crews seen on the schedule lately, plus the crew app's active crews. */
let crewCache: { at: number; crews: Crew[] } | null = null
/** For suggestions and lists only, up to five minutes old. A save asks the crew app again (people.ts sharedOf). */
async function crewList(env: Env) {
  if (env.CREW && (!crewCache || Date.now() - crewCache.at > 300_000)) {
    try { crewCache = { at: Date.now(), crews: await crewsNow(env) } }
    catch (caught) { console.error('crew_catalog_failed', String(caught).slice(0, 200)) }
  }
  return env.CREW ? crewCache?.crews ?? [] : []
}
export async function assignees(env: Env) {
  const since = isoDay(Date.now() / 1000 - 120 * 86400)
  const rows = await env.CALENDAR_DB.prepare("SELECT DISTINCT assignee AS name FROM dispatch_schedule WHERE workspace_id=? AND start_at>=? AND assignee<>''").bind(employeeWorkspace(env), since).all<{ name: string }>()
  return [...new Set([...rows.results.map((row) => row.name), ...(await crewList(env)).filter((crew) => !crew.retired).map((crew) => crew.name)])].sort((a, b) => a.localeCompare(b))
}

// ---- Writing. Every save is one D1 batch (a transaction): the slot check and the write cannot be split by another dispatcher. ----

export type { Condition }
export type Slot = { start: string; end: string; startTs: number; endTs: number; allDay?: boolean }
export type Saved = { id: string; departmentKey: string; title: string; location: string; description: string; service: Service | null; assignee: string | null; status: Status; notes: string; urgent: boolean; closeout: Closeout; minutes: number; acculynxJobId?: string | null; materialCheck?: string | null }

/** A local start time. A time the clock skips (2:30 AM on the March change) is refused, never moved to 3:30. */
export function slotFor(env: Env, date: string, time: number, minutes: number): Slot {
  const wanted = Temporal.PlainTime.from({ hour: Math.floor(time / 60), minute: time % 60 })
  const start = Temporal.PlainDate.from(date).toZonedDateTime({ timeZone: timezone(env), plainTime: wanted }); const end = start.add({ minutes })
  if (!start.toPlainTime().equals(wanted)) throw new ClientError(`${clock(time)} does not exist on ${shortDate(date)}: the clocks jump forward an hour. Pick another start time.`)
  return { start: start.toString({ smallestUnit: 'minute' }), end: end.toString({ smallestUnit: 'minute' }), startTs: start.epochMilliseconds / 1000, endTs: end.epochMilliseconds / 1000 }
}
/** An all-day entry over `days` calendar days (the end date is exclusive, as on every all-day event). */
export function allDaySlot(env: Env, date: string, days: number): Slot {
  const first = Temporal.PlainDate.from(date); const after = first.add({ days }); const at = (d: Temporal.PlainDate) => d.toZonedDateTime({ timeZone: timezone(env) }).epochMilliseconds / 1000
  return { start: first.toString(), end: after.toString(), startTs: at(first), endTs: at(after), allDay: true }
}

type Condition = { sql: string; values: unknown[] }
// Dispatch-only edits (e.g. crew reassignment) do not increment the calendar revision.
export function unchanged(env: Env, row: ScheduleRow): Condition {
  return {
    sql: `EXISTS (SELECT 1 FROM dispatch_schedule WHERE workspace_id=? AND id=? AND revision=? AND updated_at=?
      AND status=? AND assignee=? AND service IS ? AND acculynx_job_id IS ? AND closeout_json=? AND notes=? AND urgent=? AND material_check IS ?)`,
    values: [employeeWorkspace(env), row.id, row.revision, row.updated_at, row.status, row.assignee, row.service, row.acculynx_job_id, row.closeout_json, row.notes, row.urgent, row.material_check],
  }
}
/** The same for a request that waits for a date. */
export function requestUnchanged(env: Env, row: RequestRow): Condition {
  return {
    sql: `EXISTS (SELECT 1 FROM dispatch_jobs WHERE workspace_id=? AND id=? AND is_request=1 AND updated_at IS ? AND department_key=? AND title=? AND location=? AND status=? AND assignee IS ? AND service IS ? AND notes=? AND urgent=? AND closeout_json=? AND minutes=?)`,
    values: [employeeWorkspace(env), row.id, row.updated_at ?? null, row.department_key, row.title, row.location, row.status, row.assignee, row.service, row.notes, row.urgent, row.closeout_json, row.minutes],
  }
}
export const both = (a: Condition, b: Condition): Condition => ({ sql: `(${a.sql}) AND (${b.sql})`, values: [...a.values, ...b.values] })
export const ALWAYS: Condition = { sql: '1=1', values: [] }
const swap = (column: string, pairs: Array<[string, string]>) => pairs.reduce((sql, [from, to]) => `replace(${sql},'${from}','${to}')`, column)
/** The schedule with two more columns: `who`, the assignee as an assigneeKey(), and `crews`, the crews of the entry as ",crew a,crew b," (the
 *  same split as crewsIn()). In layers of a few replaces each: D1 refuses an expression more than 100 levels deep. */
const SCHEDULE = (() => {
  let from = 'dispatch_schedule'; let name = 'assignee'; const layer = (sql: (column: string) => string, as: string) => { from = `(SELECT v.*, ${sql(`v.${name}`)} AS ${as} FROM ${from} v)`; name = as }
  for (let i = 0; i < NAME_LETTERS.length; i += 6) layer((column) => swap(column, NAME_LETTERS.slice(i, i + 6)), `name${i}`)
  layer((column) => `lower(${swap(`trim(${column})`, [['    ', ' '], ['  ', ' '], ['  ', ' ']])})`, 'who')
  layer((column) => `','||${swap(column, [[';', ','], ['+', ','], [', ', ','], [' ,', ',']])}||','`, 'crews'); return from
})()
/**
 * More than one repair for a crew on one day (owner rule 2026-12-29). The rule and the limit live in Work Orders; the board only counts,
 * inside the same transaction that writes. Work Orders sends the limit with a repair and with an installation: without it nothing here
 * applies. `own` is this job's AccuLynx id, `days` the days it takes, each from midnight to midnight.
 */
export type Share = { limit: number; own: string; install: boolean; days: Array<[number, number]> }
export function shareOf(env: Env, limit: unknown, service: string | null | undefined, own: string | null | undefined, dates: string[]): Share | undefined {
  const install = service === 'Installation'
  if ((!install && (service !== 'Repair' || !own)) || !Number.isInteger(limit) || Number(limit) < 1) return undefined
  return { limit: Number(limit), own: own ?? '', install, days: dates.map((date) => { const day = allDaySlot(env, date, 1); return [day.startTs, day.endTs] }) }
}
/** The days that are taken, for each crew in the entry. For a repair: an installation is on it at any hour, or it already has as many other
 *  repairs as the limit leaves room for. For an installation: a repair is on it at any hour. */
const fullDays = (env: Env, id: string | string[], assignee: string, share: Share): Condition => {
  const there = `FROM ${SCHEDULE} s WHERE s.workspace_id=? AND s.id NOT IN (SELECT value FROM json_each(?)) AND instr(s.crews,','||json_extract(c.value,'$[0]')||',')>0 AND s.status<>'Canceled' AND s.start_at>=? AND s.start_ts<json_extract(y.value,'$[1]') AND s.end_ts>json_extract(y.value,'$[0]')`
  const values = [employeeWorkspace(env), JSON.stringify([id].flat()), isoDay(share.days[0][0] - LOOKBACK)]
  const from = `SELECT json_extract(y.value,'$[0]') AS day, json_extract(c.value,'$[1]') AS crew FROM json_each(?) y, json_each(?) c`; const lists = [JSON.stringify(share.days), JSON.stringify(crewsIn(assignee).map((name) => [assigneeKey(name), name]))]
  if (share.install) return { sql: `${from} WHERE EXISTS (SELECT 1 ${there} AND s.service='Repair')`, values: [...lists, ...values] }
  return {
    sql: `${from} WHERE EXISTS (SELECT 1 ${there} AND s.service='Installation') OR (SELECT COUNT(DISTINCT COALESCE(s.acculynx_job_id,s.id)) ${there} AND s.service='Repair' AND COALESCE(s.acculynx_job_id,'')<>?)>=?`,
    values: [...lists, ...values, ...values, share.own, share.limit],
  }
}
/** Lengths the apps fill in when nobody writes one: 1 hour in the board's form, 4 hours for an emailed repair, 8 hours for a crew day. The
 *  entry does not say who wrote it, so next to another repair these lengths never block: only the start time counts. */
const DEFAULT_SECONDS = [3600, 14400, 28800]
// The travel gap is between two timed jobs. An all-day entry ends at midnight, so the next morning is free for the same crew.
const overlap = (env: Env, id: string | string[], assignee: string, slot: { startTs: number; endTs: number; allDay?: boolean }, share?: Share): Condition => {
 const excluded = Array.isArray(id) ? id : [id]
 const gap = slot.allDay ? '0' : `(CASE WHEN s.is_all_day=1 THEN 0 ELSE ${BUFFER_MINUTES * 60} END)`
 // Another job's repair is not in the way of a repair, unless a person wrote a start time on both and the written times meet. No travel gap.
 const repairs = Boolean(share && !share.install); const meets = repairs && !slot.allDay
 const beside = repairs ? ` AND NOT (s.service='Repair' AND s.acculynx_job_id IS NOT NULL AND s.acculynx_job_id<>?${meets ? ` AND NOT (s.is_all_day=0 AND s.start_ts<? AND (CASE WHEN s.end_ts-s.start_ts IN (${DEFAULT_SECONDS.join(',')}) THEN s.start_ts+1 ELSE s.end_ts END)>?)` : ''})` : ''
 const end = DEFAULT_SECONDS.includes(slot.endTs - slot.startTs) ? slot.startTs + 1 : slot.endTs
 const who = share ? { sql: `EXISTS (SELECT 1 FROM json_each(?) c WHERE instr(s.crews,','||c.value||',')>0)`, value: JSON.stringify(crewsIn(assignee).map(assigneeKey)) } : { sql: 's.who=?', value: assigneeKey(assignee) }
 return {
  sql: `SELECT %s FROM ${SCHEDULE} s WHERE s.workspace_id=? AND s.id NOT IN (${excluded.map(() => '?').join(',')}) AND ${who.sql} AND s.status<>'Canceled' AND s.start_at>=? AND s.start_ts<?+${gap} AND s.end_ts>?-${gap}${beside}`,
  values: [employeeWorkspace(env), ...excluded, who.value, isoDay(slot.startTs - LOOKBACK), slot.endTs, slot.startTs, ...(repairs ? [share!.own] : []), ...(meets ? [end, slot.startTs] : [])],
 }
}
/** The people of this crew who are already on another job in that slot, with another crew or by their own name (owner rule 2026-12-31). Crew
 *  work takes the whole day: an installation shares it with nothing, a repair with other repairs up to the limit, counted for the person over
 *  all their crews. Other visits only need the hour, but not on a day with crew work, whatever hour that is written for. The same AccuLynx
 *  job through two crews is one job. */
const personBusy = (env: Env, id: string | string[], slot: { startTs: number; endTs: number; allDay?: boolean }, shared: Shared): Condition => {
  const tz = timezone(env); const day = (ts: number) => Temporal.Instant.fromEpochMilliseconds(ts * 1000).toZonedDateTimeISO(tz).toPlainDate()
  const first = day(slot.startTs); const last = day(slot.endTs - 1); const midnight = (date: Temporal.PlainDate) => date.toZonedDateTime({ timeZone: tz }).epochMilliseconds / 1000
  const gap = shared.crewWork || slot.allDay ? 0 : BUFFER_MINUTES * 60
  const spans = shared.crewWork ? Array.from({ length: first.until(last).days + 1 }, (_, i) => [midnight(first.add({ days: i })), midnight(first.add({ days: i + 1 }))]) : [[slot.startTs, slot.endTs, midnight(first), midnight(last.add({ days: 1 }))]]
  const edge = (at: number) => `json_extract(y.value,'$[${at}]')${at ? '+' : '-'}(CASE WHEN s.is_all_day=1 THEN 0 ELSE ${gap} END)`
  // Crew work that is there already takes its whole day too.
  const until = (at: number) => (shared.crewWork ? edge(at) : `(CASE WHEN s.service IN ('${CREW_WORK.join("','")}') THEN json_extract(y.value,'$[${at + 2}]') ELSE ${edge(at)} END)`)
  const on = (column: number) => `FROM ${SCHEDULE} s WHERE s.workspace_id=? AND s.id NOT IN (SELECT value FROM json_each(?)) AND s.status<>'Canceled' AND s.start_at>=? AND s.start_ts<${until(1)} AND s.end_ts>${until(0)}
    AND (?='' OR COALESCE(s.acculynx_job_id,'')<>?) AND EXISTS (SELECT 1 FROM json_each(json_extract(p.value,'$[${column}]')) k WHERE instr(s.crews,','||k.value||',')>0)`
  const values = [employeeWorkspace(env), JSON.stringify([id].flat()), isoDay(slot.startTs - LOOKBACK), shared.own, shared.own]; const repair = shared.crewWork && shared.limit !== null
  const lists = [JSON.stringify(spans), JSON.stringify(shared.people.map((person) => [person.name, person.others, person.all]))]; const from = "SELECT json_extract(y.value,'$[0]') AS day, json_extract(p.value,'$[0]') AS person, %s FROM json_each(?) y, json_each(?) p"
  // `%s` names the entry that is in the way: the one that is not a repair first.
  const other = `(SELECT s.id ${on(1)}${repair ? " AND NOT (s.service='Repair' AND s.acculynx_job_id IS NOT NULL)" : ''} ORDER BY s.start_ts LIMIT 1)`
  if (!repair) return { sql: `SELECT * FROM (${from.replace('%s', `${other} AS entry, 0 AS full`)}) WHERE entry IS NOT NULL`, values: [...values, ...lists] }
  return { sql: `SELECT day, person, COALESCE(block, near) AS entry, block IS NULL AS full FROM (${from.replace('%s', `${other} AS block, (SELECT s.id ${on(1)} ORDER BY s.start_ts LIMIT 1) AS near, (SELECT COUNT(DISTINCT COALESCE(s.acculynx_job_id,s.id)) ${on(2)} AND s.service='Repair') AS repairs`)}) WHERE block IS NOT NULL OR (near IS NOT NULL AND repairs>=?)`, values: [...values, ...values, ...values, ...lists, shared.limit] }
}
export function slotFree(env: Env, id: string | string[], assignee: string, slot: { startTs: number; endTs: number; allDay?: boolean } | null, share?: Share, shared?: Shared): Condition {
  if (!slot || !assigneeKey(assignee)) return ALWAYS
  if (shared?.people.length) { const busy = personBusy(env, id, slot, shared); return both(slotFree(env, id, assignee, slot, share), { sql: `NOT EXISTS (${busy.sql})`, values: busy.values }) }
  const clash = overlap(env, id, assignee, slot, share); const free = { sql: `NOT EXISTS (${clash.sql.replace('%s', '1')})`, values: clash.values }
  if (!share) return free
  const full = fullDays(env, id, assignee, share); return both(free, { sql: `NOT EXISTS (${full.sql})`, values: full.values })
}

/** Why a save was refused; a job in a department the caller cannot see stays anonymous. */
export async function clashMessage(env: Env, id: string | string[], assignee: string, slot: { startTs: number; endTs: number; allDay?: boolean }, visible: (department: string) => boolean, share?: Share, shared?: Shared): Promise<string | null> {
  if (shared?.people.length) {
    const own = await clashMessage(env, id, assignee, slot, visible, share); if (own) return own
    const busy = personBusy(env, id, slot, shared); const taken = await env.CALENDAR_DB.prepare(`${busy.sql} LIMIT 1`).bind(...busy.values).first<{ day: number; person: string; entry: string; full: number }>()
    const entry = taken && await findScheduled(env, taken.entry); if (!entry) return null
    const job = jobFromRow(entry, timezone(env)); const date = shared.crewWork || CREW_WORK.includes(job.service) ? Temporal.Instant.fromEpochMilliseconds(taken.day * 1000).toZonedDateTimeISO(timezone(env)).toPlainDate().toString() : job.date
    const by = assigneeKey(job.assignee) === assigneeKey(taken.person) ? '' : ` with ${job.assignee}`
    return `${taken.person} is already on ${visible(entry.department_key) ? job.title : 'another job'}${by} on ${formatDate(date, { weekday: 'short' })} ${Number(date.slice(5, 7))}/${Number(date.slice(8))}${job.allDay || shared.crewWork || CREW_WORK.includes(job.service) ? '' : `, ${clock(job.time)} to ${clock((job.time + job.minutes) % 1440)}`}. ${taken.full ? `One person can have ${shared.limit === 1 ? '1 repair' : `${shared.limit} repairs`} a day. ` : ''}Somebody on two crews can't be on two jobs the same day. Pick another day or crew.`
  }
  const clash = overlap(env, id, assignee, slot, share)
  const row = await env.CALENDAR_DB.prepare(`${clash.sql.replace('%s', '*')} ORDER BY s.start_ts LIMIT 1`).bind(...clash.values).first<ScheduleRow>()
  if (!row && share) {
    const full = fullDays(env, id, assignee, share); const taken = await env.CALENDAR_DB.prepare(`${full.sql} LIMIT 1`).bind(...full.values).first<{ day: number; crew: string }>()
    if (!taken) return null
    const day = shortDate(Temporal.Instant.fromEpochMilliseconds(taken.day * 1000).toZonedDateTimeISO(timezone(env)).toPlainDate().toString())
    return share.install ? `${taken.crew} has a repair on ${day}, and an installation can't go on the same day. Pick another day or crew.`
      : `${taken.crew} is full on ${day}: a crew can have ${share.limit === 1 ? '1 repair' : `${share.limit} repairs`} a day, and none on a day with an installation. Pick another day or crew.`
  }
  if (!row) return null
  const job = jobFromRow(row, timezone(env)); const when = job.allDay ? `all day ${shortDate(job.date)}` : `${shortDate(job.date)}, ${clock(job.time)} to ${clock((job.time + job.minutes) % 1440)}`
  const advice = share && !share.install && row.service === 'Repair' && row.acculynx_job_id ? 'Start this repair after it, or leave the start time blank.' : 'Leave 30 minutes between jobs, or pick another time or crew.'
  return `${assignee} already has ${visible(row.department_key) ? job.title : 'another job'} on ${when}. ${advice}`
}

const metaStatement = (env: Env, job: Saved, isRequest: boolean, now: string, when: Condition) => env.CALENDAR_DB.prepare(`INSERT INTO dispatch_jobs (workspace_id,id,is_request,department_key,service,assignee,status,notes,urgent,closeout_json,title,location,minutes,created_at,updated_at,acculynx_job_id,material_check)
  SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE ${when.sql}
  ON CONFLICT(workspace_id,id) DO UPDATE SET is_request=excluded.is_request,department_key=excluded.department_key,service=excluded.service,assignee=excluded.assignee,status=excluded.status,notes=excluded.notes,urgent=excluded.urgent,closeout_json=excluded.closeout_json,title=excluded.title,location=excluded.location,minutes=excluded.minutes,updated_at=excluded.updated_at,acculynx_job_id=excluded.acculynx_job_id,material_check=excluded.material_check`)
  .bind(employeeWorkspace(env), job.id, isRequest ? 1 : 0, job.departmentKey, job.service, job.assignee, job.status, job.notes, job.urgent ? 1 : 0, JSON.stringify(job.closeout), isRequest ? job.title : '', isRequest ? job.location : '', job.minutes, now, now, job.acculynxJobId ?? null, job.materialCheck ?? null, ...when.values)

// The CRM hears about a change only if the change itself was accepted.
// Its row goes first and carries the conditions; everything after it runs only if this very row is there. The time and the revision
// cannot tell two saves of the same millisecond apart, a random id can.
function announce(env: Env, eventId: string, type: string, event: unknown, now: string, when: Condition) {
  const id = crypto.randomUUID(); const sent: Condition = { sql: 'EXISTS (SELECT 1 FROM calendar_webhook_outbox WHERE id=?)', values: [id] }
  return { sent, statement: outboxWhen(env, id, eventId, type, event, now, when) }
}
const outboxWhen = (env: Env, id: string, eventId: string, type: string, event: unknown, now: string, when: Condition) => env.CALENDAR_DB.prepare(`INSERT INTO calendar_webhook_outbox (id,workspace_id,event_id,event_type,payload_json,status,attempts,next_attempt_at,created_at,updated_at) SELECT ?,?,?,?,?,'pending',0,?,?,? WHERE ${when.sql}`)
  .bind(id, employeeWorkspace(env), eventId, type, JSON.stringify({ event }), now, now, now, ...when.values)

const deleteEvent = (env: Env, id: string, when: Condition) => env.CALENDAR_DB.prepare(`DELETE FROM calendar_events WHERE workspace_id=? AND id=? AND ${when.sql}`).bind(employeeWorkspace(env), id, ...when.values)
const accepted = (results: D1Result[]) => Number(results[0].meta.changes) === 1

/** `replaces`: the booking that goes back to requests; `waiting`: the request as it was read. Either one changed since = nothing is written. */
export async function saveRequest(env: Env, job: Saved, now: string, replaces?: ScheduleRow, waiting?: RequestRow | null) {
  const workspaceId = employeeWorkspace(env)
  if (!replaces) return accepted(await env.CALENDAR_DB.batch([metaStatement(env, job, true, now, waiting ? requestUnchanged(env, waiting) : ALWAYS)]))
  const { sent, statement } = announce(env, job.id, 'calendar.event.deleted', { id: job.id, workspaceId, departmentKey: replaces.department_key, revision: replaces.revision + 1, updatedAt: now }, now, unchanged(env, replaces))
  return accepted(await env.CALENDAR_DB.batch([statement, deleteEvent(env, job.id, sent), metaStatement(env, job, true, now, sent)]))
}

/** The first revision of an entry. An id can come back (a date cleared and given again, a visit deleted and synced again) and the CRM
 *  ignores a revision below the last one it saw, then deletes the entry: so it starts from the clock (seconds of 2026 on), never at 1. */
export const firstRevision = (now: string) => Math.max(1, Math.floor((Date.parse(now) - Date.UTC(2026, 0, 1)) / 1000))
/** The statements of a new booking; the first runs only when `free` holds, the rest only if it ran. */
export function createStatements(env: Env, job: Saved, slot: Slot, free: Condition, now: string) {
  const workspaceId = employeeWorkspace(env); const revision = firstRevision(now)
  const event = { id: job.id, workspaceId, departmentKey: job.departmentKey, title: job.title, start: slot.start, end: slot.end, isAllDay: Boolean(slot.allDay), calendarId: 'team', description: job.description, location: job.location, source: 'calendar', revision, createdAt: now, updatedAt: now }
  const { sent, statement } = announce(env, job.id, 'calendar.event.created', event, now, free)
  return [
    statement,
    env.CALENDAR_DB.prepare(`INSERT INTO calendar_events (workspace_id,id,title,start_at,end_at,is_all_day,calendar_id,description,location,source,revision,created_at,updated_at,department_key) SELECT ?,?,?,?,?,?,'team',?,?,'calendar',?,?,?,? WHERE ${sent.sql}`).bind(workspaceId, job.id, job.title, slot.start, slot.end, slot.allDay ? 1 : 0, job.description, job.location, revision, now, now, job.departmentKey, ...sent.values),
    metaStatement(env, job, false, now, sent),
  ]
}
export async function createEvent(env: Env, job: Saved, slot: Slot, free: Condition, now: string) { return accepted(await env.CALENDAR_DB.batch(createStatements(env, job, slot, free, now))) }

/** The statements of a change to a booked job; the first runs only on the revision it was read at and when `free` holds. */
export function updateStatements(env: Env, existing: ScheduleRow, job: Saved, slot: Slot | null, free: Condition, now: string) {
  const start = slot?.start ?? existing.start_at; const end = slot?.end ?? existing.end_at; const isAllDay = slot ? (slot.allDay ? 1 : 0) : existing.is_all_day
  const eventChanged = Boolean(slot) || job.title !== existing.title || job.location !== existing.location || job.description !== existing.description || job.departmentKey !== existing.department_key
  // Status, crew and notes are dispatch-only: they leave the calendar event (and so the CRM and the AccuLynx fingerprint) alone.
  if (!eventChanged) return [metaStatement(env, job, false, now, free)]
  const workspaceId = employeeWorkspace(env); const revision = existing.revision + 1
  const event = { id: job.id, workspaceId, departmentKey: job.departmentKey, title: job.title, start, end, isAllDay: isAllDay === 1, calendarId: 'team', description: job.description, location: job.location, source: 'calendar', revision, updatedAt: now }
  const { sent, statement } = announce(env, job.id, 'calendar.event.updated', event, now, both(free, { sql: 'EXISTS (SELECT 1 FROM calendar_events WHERE workspace_id=? AND id=? AND revision=?)', values: [workspaceId, job.id, existing.revision] }))
  return [
    statement,
    env.CALENDAR_DB.prepare(`UPDATE calendar_events SET title=?,start_at=?,end_at=?,is_all_day=?,description=?,location=?,source='calendar',revision=?,updated_at=?,department_key=? WHERE workspace_id=? AND id=? AND ${sent.sql}`).bind(job.title, start, end, isAllDay, job.description, job.location, revision, now, job.departmentKey, workspaceId, job.id, ...sent.values),
    metaStatement(env, job, false, now, sent),
  ]
}
/** Nothing is written when somebody saved this job since `existing` was read, a status or a note included. */
export async function updateEvent(env: Env, existing: ScheduleRow, job: Saved, slot: Slot | null, free: Condition, now: string) { return accepted(await env.CALENDAR_DB.batch(updateStatements(env, existing, job, slot, both(free, unchanged(env, existing)), now))) }

/** false = somebody saved the job or the request since it was read, and nothing was deleted. */
export async function removeJob(env: Env, existing: { row: ScheduleRow } | { request: RequestRow }, now: string) {
  const workspaceId = employeeWorkspace(env); const id = 'row' in existing ? existing.row.id : existing.request.id
  const drop = (when: Condition) => env.CALENDAR_DB.prepare(`DELETE FROM dispatch_jobs WHERE workspace_id=? AND id=? AND ${when.sql}`).bind(workspaceId, id, ...when.values)
  if ('request' in existing) return accepted(await env.CALENDAR_DB.batch([drop(requestUnchanged(env, existing.request))]))
  const { sent, statement } = announce(env, id, 'calendar.event.deleted', { id, workspaceId, departmentKey: existing.row.department_key, revision: existing.row.revision + 1, updatedAt: now }, now, unchanged(env, existing.row))
  return accepted(await env.CALENDAR_DB.batch([statement, deleteEvent(env, id, sent), drop(sent)]))
}
