/// <reference types="@cloudflare/workers-types" />
import { Temporal } from 'temporal-polyfill'
import { employeeMode, employeeWorkspace, timezone, wcprKit, type Env } from '../tenant'
import { ClientError } from '../util'
import { approvalOn, clearWaiting, logStatement, PRODUCTION_SERVICES } from './approval'
import { checkMaterial, ACCULYNX_JOB_ID, needsMaterialCheck } from './material'
import { SERVICES, cleanAssignee, clock, redactMoney, shortDate, type Service } from './rules'
import { PEOPLE_UNREAD, sharedOf } from './people'
import * as store from './store'
import { offDayReason, workingDays } from './work-calendar'

// Bookings made by email to calendar@ (the Work Orders Worker checks the sender, finds the job and the crew, then
// calls this over a service binding). One board entry per working day (Monday to Friday, no federal holidays), each
// checked for a clash like a dispatcher's save, and all of them written in one transaction or none. The reference is
// the booking's: the same reference again moves it, `cancel` cancels it.
export type EmailBooking = { ref: string; title: string; location: string; service: string; date: string; time: number; minutes: number; days: number; assignee: string; notes: string; by: string; acculynxId?: string; /** Work Orders just checked the material for these days. */ materialChecked?: boolean; /** Crew-app requests: days in a row, Saturdays included, as the crew app writes them. */ consecutive?: boolean; /** Entries this booking takes the place of (a day moved in the crew app): canceled in the same transaction. */ replaces?: string[]; /** No start time was given: each day is an all-day entry. */ allDay?: boolean; /** See ApprovedChange. */ repairsPerDay?: number }
export type BookingResult = { ok: true; ids: string[]; when: string; moved: boolean; material: string } | { ok: false; error: string }

const DEPARTMENT = 'operations'
const MAX_DAYS = 14
const REF = /^[a-z0-9-]{6,60}$/u
const clip = (value: unknown, max: number) => (typeof value === 'string' ? value.replace(/[\r\n]+/gu, ' ').trim().slice(0, max) : '')
const dayId = (ref: string, i: number) => `mail-${ref}-${i + 1}`
const allDayIds = (ref: string) => Array.from({ length: MAX_DAYS }, (_, i) => dayId(ref, i))

function validDay(value: string) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false
  try { Temporal.PlainDate.from(value); return true } catch { return false }
}
function checkRange(from: string, to: string) {
  if (!validDay(from) || !validDay(to) || from > to) throw new Error('bad_range')
}

function check(env: Env, b: EmailBooking) {
  if (!wcprKit(env) || !employeeMode(env)) throw new Error('dispatch_not_enabled')
  if (!REF.test(b.ref)) throw new Error('bad_ref')
  if (!validDay(b.date)) throw new Error('bad_date')
  if (!Number.isInteger(b.time) || b.time < 0 || b.time > 1439) throw new Error('bad_time')
  if (!Number.isInteger(b.minutes) || b.minutes < 15 || b.minutes > 720) throw new Error('bad_minutes')
  if (!Number.isInteger(b.days) || b.days < 1 || b.days > MAX_DAYS) throw new Error('bad_days')
  if (!clip(b.assignee, 80) || !clip(b.title, 200)) throw new Error('missing_fields')
  if (b.acculynxId !== undefined && b.acculynxId !== null && !ACCULYNX_JOB_ID.test(String(b.acculynxId))) throw new Error('bad_acculynx_id')
}

const auditStatement = (env: Env, id: string, by: string, action: string, target: string, detail: unknown, now: string) => env.CALENDAR_DB.prepare('INSERT INTO calendar_audit_log (id, actor, action, department_key, target, detail_json, created_at) VALUES (?,?,?,?,?,?,?)')
  .bind(id, `email:${clip(by, 120)}`, action, DEPARTMENT, target, JSON.stringify(detail), now)

// In a single batch, withdraw the audit marker before any writes if a day changed.
const markerExists = (marker: string): store.Condition => ({ sql: 'EXISTS (SELECT 1 FROM calendar_audit_log WHERE id=?)', values: [marker] })
function checkDay(env: Env, marker: string, row: store.ScheduleRow) {
  const same = store.unchanged(env, row)
  return env.CALENDAR_DB.prepare(`DELETE FROM calendar_audit_log WHERE id=? AND NOT (${same.sql})`).bind(marker, ...same.values)
}

/** Every slot of this booking's days, whatever their state (canceled ones included). */
async function bookingRows(env: Env, ref: string) {
  const ids = allDayIds(ref)
  const rows = await env.CALENDAR_DB.prepare(`SELECT * FROM dispatch_schedule WHERE workspace_id=? AND id IN (${ids.map(() => '?').join(',')})`).bind(employeeWorkspace(env), ...ids).all<store.ScheduleRow>()
  return new Map(rows.results.map((row) => [row.id, row]))
}

/** Books (or moves) every working day of an emailed booking in one transaction: all days land, or none do. */
export async function bookFromEmail(env: Env, b: EmailBooking): Promise<BookingResult> {
  check(env, b)
  if (!b.allDay && b.time + b.minutes > 1440) return { ok: false, error: 'This job runs past midnight. Start earlier or make it shorter.' }
  if (Array.isArray(b.replaces) && b.replaces.length > MAX_DAYS) throw new Error('bad_replacements')
  const reason = b.consecutive ? null : offDayReason(b.date)
  if (reason) return { ok: false, error: `${shortDate(b.date)} is ${reason === 'Saturday' || reason === 'Sunday' ? 'a ' : ''}${reason}, not a working day. Start on a weekday that is not a holiday.` }
  const assignee = cleanAssignee(clip(b.assignee, 80)); const service = SERVICES.find((name) => name === b.service) ?? ('Installation' as Service)
  const dates = b.consecutive ? Array.from({ length: b.days }, (_, i) => Temporal.PlainDate.from(b.date).add({ days: i }).toString()) : workingDays(b.date, b.days)
  let days: Array<{ id: string; date: string; slot: store.Slot }>
  try { days = dates.map((date, i) => ({ id: dayId(b.ref, i), date, slot: b.allDay ? store.allDaySlot(env, date, 1) : store.slotFor(env, date, b.time, b.minutes) })) }
  catch (caught) { if (caught instanceof ClientError) return { ok: false, error: caught.message }; throw caught }
  const own = allDayIds(b.ref)
  const gone = (Array.isArray(b.replaces) ? b.replaces : []).filter((id) => typeof id === 'string' && !own.includes(id)).slice(0, 14)
  const excluded = [...own, ...gone]
  const share = store.shareOf(env, b.repairsPerDay, service, b.acculynxId, dates); const shared = await sharedOf(env, assignee, service, b.acculynxId, share?.limit)
  if (!shared) return { ok: false, error: PEOPLE_UNREAD }
  if (shared.driver) return { ok: false, error: shared.driver }
  // Friendly answer first; the transaction below re-checks everything, so a booking that slips in between is still refused.
  for (const day of days) {
    const clash = await store.clashMessage(env, excluded, assignee, day.slot, () => true, share, shared)
    if (clash) return { ok: false, error: clash }
  }
  const acculynxId = b.acculynxId ? String(b.acculynxId) : null
  const material = !needsMaterialCheck(service) ? null : b.materialChecked ? { state: 'ok' as const, note: 'Material checked by Work Orders.' } : acculynxId ? await checkMaterial(env, acculynxId, dates[0], { from: null, crew: assignee }) : { state: 'unverified' as const, note: 'Material not verified: the booking came without an AccuLynx job id.' }
  if (material?.state === 'blocked') return { ok: false, error: material.note }

  const now = new Date().toISOString(); const existing = await bookingRows(env, b.ref)
  const moved = days.some((day) => existing.has(day.id))
  const when = `${shortDate(dates[0])}${dates.length > 1 ? ` to ${shortDate(dates[dates.length - 1])}` : ''}, ${b.allDay ? 'all day' : clock(b.time)}`
  // The audit row doubles as the commit marker: it is written first, any day whose slot or revision no longer holds
  // deletes it, and every write below runs only while it is still there. D1 runs a batch as one transaction.
  const marker = crypto.randomUUID(); const live = markerExists(marker)
  const changes = [`${moved ? 'Moved' : 'Booked'} by email for ${when}`, `Assigned to ${assignee}`, ...(dates.length > 1 ? [`${b.consecutive ? 'Days' : 'Working days'}: ${dates.map(shortDate).join(', ')}`] : []), ...(material ? [material.note] : [])]
  const checks: D1PreparedStatement[] = []; const writes: D1PreparedStatement[] = []
  for (const [i, day] of days.entries()) {
    const row = existing.get(day.id)
    const job: store.Saved = { id: day.id, departmentKey: DEPARTMENT, title: clip(b.title, 200), location: clip(b.location, 300), description: '', notes: [clip(b.notes, 2500), dates.length > 1 ? `Day ${i + 1} of ${dates.length}` : ''].filter(Boolean).join('\n'), service, assignee, status: 'Scheduled', urgent: false, closeout: {}, minutes: b.minutes, acculynxJobId: acculynxId, materialCheck: material?.state ?? null }
    // Same clash rule as a dispatcher's save, except this booking's own days (a move may overlap itself).
    const free = store.slotFree(env, excluded, assignee, day.slot, share && { ...share, days: [share.days[i]] }, shared)
    const same = row ? store.unchanged(env, row) : { sql: 'NOT EXISTS (SELECT 1 FROM calendar_events WHERE workspace_id=? AND id=?)', values: [employeeWorkspace(env), day.id] }
    checks.push(env.CALENDAR_DB.prepare(`DELETE FROM calendar_audit_log WHERE id=? AND NOT (${free.sql} AND ${same.sql})`).bind(marker, ...free.values, ...same.values))
    writes.push(...(row ? store.updateStatements(env, row, { ...job, closeout: JSON.parse(row.closeout_json) as store.Saved['closeout'] }, day.slot, live, now) : store.createStatements(env, job, day.slot, live, now)))
  }
  // A move to fewer days cancels the days left over (every one of them, gaps included).
  for (const id of allDayIds(b.ref).slice(days.length)) { const row = existing.get(id); if (row && row.status !== 'Canceled') { checks.push(checkDay(env, marker, row)); writes.push(...cancelStatements(env, row, live, now)) } }
  if (gone.length) for (const row of (await env.CALENDAR_DB.prepare(`SELECT * FROM dispatch_schedule WHERE workspace_id=? AND id IN (${gone.map(() => '?').join(',')})`).bind(employeeWorkspace(env), ...gone).all<store.ScheduleRow>()).results) if (row.status !== 'Canceled') {
    checks.push(checkDay(env, marker, row))
    writes.push(...cancelStatements(env, row, live, now), logStatement(env, { source: 'external', kind: 'cancel', eventId: row.id, requester: `email:${clip(b.by, 120)}`, result: 'applied_by_workorders', message: `The day was moved to ${shortDate(dates[0])}.` }, now, live))
  }
  // Work Orders calls this only for a request a decider accepted (calendar@ bookings wait there first): the append-only log records the write.
  const logged = approvalOn(env) ? [logStatement(env, { source: 'email', sourceRef: `email:${b.ref}`, kind: moved ? 'move' : 'book', eventId: days[0].id, requester: `email:${clip(b.by, 120)}`, proposed: { date: dates[0], days: dates.length, time: b.allDay ? null : b.time, minutes: b.minutes, crew: assignee, service }, result: 'applied_by_workorders' }, now, live)] : []
  const results = await env.CALENDAR_DB.batch([auditStatement(env, marker, b.by, moved ? 'job.updated' : 'job.created', days[0].id, { title: clip(b.title, 200), changes }, now), ...checks, ...writes, ...logged])
  const landed = Number(results[0].meta.changes) === 1 && results.slice(1, 1 + checks.length).every((result) => Number(result.meta.changes) === 0)
  if (!landed) {
    for (const day of days) { const clash = await store.clashMessage(env, excluded, assignee, day.slot, () => true, share, shared); if (clash) return { ok: false, error: clash } }
    return { ok: false, error: 'Nothing was booked: someone changed the board at the same moment. Send it again.' }
  }
  return { ok: true, ids: days.map((day) => day.id), when, moved, material: material?.state ?? 'not needed' }
}

function cancelStatements(env: Env, row: store.ScheduleRow, when: store.Condition, now: string) {
  const job = store.jobFromRow(row, timezone(env))
  const saved: store.Saved = { id: row.id, departmentKey: row.department_key, title: row.title, location: row.location, description: row.description, notes: job.notes, service: job.service, assignee: row.assignee, status: 'Canceled', urgent: job.urgent, closeout: job.closeout, minutes: job.minutes, acculynxJobId: row.acculynx_job_id, materialCheck: row.material_check }
  return store.updateStatements(env, row, saved, null, when, now)
}

/** Cancels every day of an emailed booking (kept on the board as Canceled, like a dispatcher's cancel). A day missing
 *  from the middle (deleted by hand) does not stop the days after it from being canceled. */
export async function cancelFromEmail(env: Env, ref: string, by: string): Promise<{ canceled: number }> {
  if (!wcprKit(env) || !employeeMode(env)) throw new Error('dispatch_not_enabled')
  if (!REF.test(ref)) throw new Error('bad_ref')
  const now = new Date().toISOString(); const rows = [...(await bookingRows(env, ref)).values()].filter((row) => row.status !== 'Canceled')
  if (!rows.length) return { canceled: 0 }
  const canceled = rows.length
  const marker = crypto.randomUUID(); const live = markerExists(marker)
  const statements = rows.flatMap((row) => cancelStatements(env, row, live, now))
  if (approvalOn(env)) statements.push(...rows.flatMap((row) => [
    ...clearWaiting(env, row.id, 'job_canceled', now, null, live),
    logStatement(env, { source: 'email', sourceRef: `email:${ref}`, kind: 'cancel', eventId: row.id, requester: `email:${clip(by, 120)}`, result: 'applied_immediately' }, now, live),
  ]))
  const audit = auditStatement(env, marker, by, 'job.updated', dayId(ref, 0), { title: rows[0].title, changes: [`Canceled by email (${canceled} day${canceled === 1 ? '' : 's'})`] }, now)
  const results = await env.CALENDAR_DB.batch([audit, ...rows.map(row => checkDay(env, marker, row)), ...statements])
  if (results.slice(1, 1 + rows.length).some(r => Number(r.meta.changes))) throw new Error('board_changed')
  return { canceled }
}

export type JobEntry = { id: string; date: string; lastDate: string; time: number | null; minutes: number; assignee: string; service: string; production: boolean }
/** Every live entry of one AccuLynx job, in any department: Work Orders keeps the crew app and the work order on these dates. */
export async function jobDays(env: Env, acculynxId: string, from: string, to: string): Promise<JobEntry[]> {
  if (!wcprKit(env) || !employeeMode(env)) throw new Error('dispatch_not_enabled')
  checkRange(from, to)
  if (!acculynxId) throw new Error('bad_range')
  const epoch = (date: string, add = 0) => Temporal.PlainDate.from(date).add({ days: add }).toZonedDateTime({ timeZone: timezone(env) }).epochMilliseconds / 1000
  const rows = await env.CALENDAR_DB.prepare("SELECT * FROM dispatch_schedule WHERE workspace_id=? AND acculynx_job_id=? AND status<>'Canceled' AND start_ts<? AND end_ts>? ORDER BY start_ts").bind(employeeWorkspace(env), acculynxId, epoch(to, 1), epoch(from)).all<store.ScheduleRow>()
  return rows.results.map((row) => { const job = store.jobFromRow(row, timezone(env)); return { id: job.id, date: job.date, lastDate: job.lastDate, time: job.allDay ? null : job.time, minutes: job.minutes, assignee: job.assignee, service: job.service, production: PRODUCTION_SERVICES.includes(job.service) } })
}

/** The crew app took these days off a crew (a removal, a safety hold, a finished job). An entry inside them is canceled; a
 *  longer one loses just those days: it is shortened, or split in two when the days are in its middle. */
export async function takeOff(env: Env, a: { ids: string[]; from: string; to: string; by: string }): Promise<{ changed: number }> {
  if (!wcprKit(env) || !employeeMode(env)) throw new Error('dispatch_not_enabled')
  checkRange(a.from, a.to)
  if (!Array.isArray(a.ids) || a.ids.length > 60) throw new Error('bad_ids')
  const ids = a.ids.map(String); if (!ids.length) return { changed: 0 }
  const now = new Date().toISOString(); const day = (date: string, add: number) => Temporal.PlainDate.from(date).add({ days: add }).toString(); const count = (x: string, y: string) => Temporal.PlainDate.from(x).until(y).days + 1
  const rows = (await env.CALENDAR_DB.prepare(`SELECT * FROM dispatch_schedule WHERE workspace_id=? AND status<>'Canceled' AND id IN (${ids.map(() => '?').join(',')})`).bind(employeeWorkspace(env), ...ids).all<store.ScheduleRow>()).results
  let changed = 0
  for (const row of rows) {
    const job = store.jobFromRow(row, timezone(env)); if (job.lastDate < a.from || job.date > a.to) continue
    const marker = crypto.randomUUID(); const live = markerExists(marker)
    const before = job.date < a.from; const after = job.lastDate > a.to; const statements: D1PreparedStatement[] = []
    if (!before && !after) statements.push(...cancelStatements(env, row, live, now), ...clearWaiting(env, row.id, 'job_canceled', now, null, live))
    else {
      const saved: store.Saved = { id: row.id, departmentKey: row.department_key, title: row.title, location: row.location, description: row.description, notes: job.notes, service: job.service, assignee: row.own_assignee, status: job.status, urgent: job.urgent, closeout: job.closeout, minutes: job.minutes, acculynxJobId: row.acculynx_job_id, materialCheck: row.material_check }
      const first = before ? job.date : day(a.to, 1); const last = before ? day(a.from, -1) : job.lastDate
      statements.push(...store.updateStatements(env, row, saved, store.allDaySlot(env, first, count(first, last)), live, now), ...clearWaiting(env, row.id, 'superseded', now, null, live))
      if (before && after) { const rest = day(a.to, 1); statements.push(...store.createStatements(env, { ...saved, id: crypto.randomUUID(), description: job.notes, assignee: job.assignee }, store.allDaySlot(env, rest, count(rest, job.lastDate)), live, now)) }
    }
    statements.push(logStatement(env, { source: 'external', kind: 'cancel', eventId: row.id, requester: clip(a.by, 120), original: { date: job.date, lastDate: job.lastDate }, result: 'applied_immediately', message: `Taken off in the Crew app: ${a.from}${a.to !== a.from ? ` to ${a.to}` : ''}.` }, now, live))
    const audit = auditStatement(env, marker, a.by, 'job.updated', row.id, { title: row.title, changes: [`Taken off in the Crew app: ${shortDate(a.from)}${a.to !== a.from ? ` to ${shortDate(a.to)}` : ''}`] }, now)
    const results = await env.CALENDAR_DB.batch([audit, checkDay(env, marker, row), ...statements])
    if (Number(results[1].meta.changes)) throw new Error('board_changed')
    changed += 1
  }
  return { changed }
}

export type DayRow = { id: string; date: string; lastDate: string; time: number | null; minutes: number; title: string; location: string; assignee: string; service: string; status: string; acculynxJobId: string | null }
// Executives' own appointments stay on the board; a booking summary never carries them.
const SUMMARY_DEPARTMENTS = ['operations', 'sales']

/** Jobs on the board between two dates (through start + 31 days for Work Orders, canceled ones left out, amounts removed). */
export async function scheduleForDays(env: Env, from: string, to: string): Promise<DayRow[]> {
  if (!wcprKit(env) || !employeeMode(env)) throw new Error('dispatch_not_enabled')
  checkRange(from, to)
  const start = Temporal.PlainDate.from(from); const end = Temporal.PlainDate.from(to)
  if (start.until(end).days > 31) throw new Error('bad_range')
  const epoch = (date: Temporal.PlainDate) => date.toZonedDateTime({ timeZone: timezone(env) }).epochMilliseconds / 1000
  const rows = await store.scheduleBetween(env, SUMMARY_DEPARTMENTS, epoch(start), epoch(end.add({ days: 1 })))
  // Work Orders uses absence to cancel work. Never return a truncated list as a complete answer.
  if (rows.length > store.SCHEDULE_LIMIT) throw new Error('schedule_too_large')
  return rows.filter((row) => row.status !== 'Canceled').map((row) => {
    const job = store.jobFromRow(row, timezone(env))
    return { id: job.id, date: job.date, lastDate: job.lastDate, time: job.allDay ? null : job.time, minutes: job.minutes, title: redactMoney(job.title).slice(0, 120), location: redactMoney(job.location).slice(0, 160), assignee: job.assignee, service: job.service, status: job.status, acculynxJobId: job.acculynxJobId ?? null }
  })
}
