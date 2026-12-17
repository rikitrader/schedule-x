/// <reference types="@cloudflare/workers-types" />
import { Temporal } from 'temporal-polyfill'
import { employeeMode, employeeWorkspace, timezone, wcprKit, type Env } from '../tenant'
import { BUFFER_MINUTES, SERVICES, clock, shortDate, type Service } from './rules'
import * as store from './store'

// Bookings made by email to calendar@ (the Work Orders Worker checks the sender, finds the job and the crew, then
// calls this over a service binding). One board entry per working day, each checked for a clash like a dispatcher's
// save. The reference is the booking's: the same reference again moves it, `cancel` cancels it.
export type EmailBooking = { ref: string; title: string; location: string; service: string; date: string; time: number; minutes: number; days: number; assignee: string; notes: string; by: string }
export type BookingResult = { ok: true; ids: string[]; when: string; moved: boolean } | { ok: false; error: string }

const DEPARTMENT = 'operations'
const REF = /^[a-z0-9-]{6,60}$/u
const clip = (value: unknown, max: number) => (typeof value === 'string' ? value.replace(/[\r\n]+/gu, ' ').trim().slice(0, max) : '')
const dayId = (ref: string, i: number) => `mail-${ref}-${i + 1}`
const addDays = (date: string, n: number) => Temporal.PlainDate.from(date).add({ days: n }).toString()

function check(env: Env, b: EmailBooking) {
  if (!wcprKit(env) || !employeeMode(env)) throw new Error('dispatch_not_enabled')
  if (!REF.test(b.ref)) throw new Error('bad_ref')
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(b.date) || Number.isNaN(Date.parse(b.date))) throw new Error('bad_date')
  if (!Number.isInteger(b.time) || b.time < 0 || b.time > 1439) throw new Error('bad_time')
  if (!Number.isInteger(b.minutes) || b.minutes < 15 || b.minutes > 720) throw new Error('bad_minutes')
  if (!Number.isInteger(b.days) || b.days < 1 || b.days > 14) throw new Error('bad_days')
  if (!clip(b.assignee, 80) || !clip(b.title, 200)) throw new Error('missing_fields')
}

async function audit(env: Env, by: string, action: string, target: string, detail: unknown, now: string) {
  await env.CALENDAR_DB.prepare('INSERT INTO calendar_audit_log (id, actor, action, department_key, target, detail_json, created_at) VALUES (?,?,?,?,?,?,?)')
    .bind(crypto.randomUUID(), `email:${clip(by, 120)}`, action, DEPARTMENT, target, JSON.stringify(detail), now).run()
}

/** Books (or moves) every day of an emailed booking. Nothing is written when any day clashes. */
export async function bookFromEmail(env: Env, b: EmailBooking): Promise<BookingResult> {
  check(env, b)
  const assignee = clip(b.assignee, 80); const service = SERVICES.find((name) => name === b.service) ?? ('Installation' as Service)
  const days = Array.from({ length: b.days }, (_, i) => ({ id: dayId(b.ref, i), slot: store.slotFor(env, addDays(b.date, i), b.time, b.minutes) }))
  // Every day is checked before any is written, so a clash on day 3 never leaves days 1 and 2 behind.
  for (const day of days) {
    const clash = await store.clashMessage(env, day.id, assignee, day.slot, () => true)
    // A day of this same booking (a move) is not a clash with itself.
    if (clash && !(await sameBookingClash(env, b.ref, assignee, day.slot))) return { ok: false, error: clash }
  }
  const now = new Date().toISOString(); let moved = false
  for (const [i, day] of days.entries()) {
    const job: store.Saved = { id: day.id, departmentKey: DEPARTMENT, title: clip(b.title, 200), location: clip(b.location, 300), description: '', notes: [clip(b.notes, 2500), b.days > 1 ? `Day ${i + 1} of ${b.days}` : ''].filter(Boolean).join('\n'), service, assignee, status: 'Scheduled', urgent: false, closeout: {}, minutes: b.minutes }
    const row = await store.findScheduled(env, day.id)
    // Same clash rule as a dispatcher's save, except this booking's own days (a move may overlap itself).
    const base = store.slotFree(env, day.id, assignee, day.slot)
    const free = { sql: base.sql.replace('s.id<>?', 's.id NOT LIKE ?'), values: base.values.map((value, k) => (k === 1 ? `mail-${b.ref}-%` : value)) }
    const ok = row ? await store.updateEvent(env, row, { ...job, status: row.status === 'Canceled' ? 'Scheduled' : job.status }, day.slot, free, now) : await store.createEvent(env, job, day.slot, free, now)
    if (row) moved = true
    if (!ok) return { ok: false, error: `Day ${i + 1} could not be booked: someone changed the board at the same moment. Send it again.` }
  }
  // A move to fewer days cancels the days that are left over.
  for (let i = b.days; i < 14; i++) { const row = await store.findScheduled(env, dayId(b.ref, i)); if (!row) break; await cancelRow(env, row, now) }
  const when = `${shortDate(b.date)}${b.days > 1 ? ` to ${shortDate(addDays(b.date, b.days - 1))}` : ''}, ${clock(b.time)}`
  await audit(env, b.by, moved ? 'job.updated' : 'job.created', days[0].id, { title: clip(b.title, 200), changes: [`${moved ? 'Moved' : 'Booked'} by email for ${when}`, `Assigned to ${assignee}`] }, now)
  return { ok: true, ids: days.map((day) => day.id), when, moved }
}

async function sameBookingClash(env: Env, ref: string, assignee: string, slot: { startTs: number; endTs: number }) {
  // The clash is only with this booking's own days when every overlapping row carries its reference.
  const rows = await env.CALENDAR_DB.prepare("SELECT s.id FROM dispatch_schedule s WHERE s.workspace_id=? AND s.assignee=? AND s.status<>'Canceled' AND s.start_ts<? AND s.end_ts>?")
    .bind(employeeWorkspace(env), assignee, slot.endTs + BUFFER_MINUTES * 60, slot.startTs - BUFFER_MINUTES * 60).all<{ id: string }>()
  return rows.results.length > 0 && rows.results.every((row) => row.id.startsWith(`mail-${ref}-`))
}

async function cancelRow(env: Env, row: store.ScheduleRow, now: string) {
  const job = store.jobFromRow(row, timezone(env))
  const saved: store.Saved = { id: row.id, departmentKey: row.department_key, title: row.title, location: row.location, description: row.description, notes: job.notes, service: job.service, assignee: row.assignee, status: 'Canceled', urgent: job.urgent, closeout: job.closeout, minutes: job.minutes }
  return store.updateEvent(env, row, saved, null, { sql: '1=1', values: [] }, now)
}

/** Cancels every day of an emailed booking (kept on the board as Canceled, like a dispatcher's cancel). */
export async function cancelFromEmail(env: Env, ref: string, by: string): Promise<{ canceled: number }> {
  if (!wcprKit(env) || !employeeMode(env)) throw new Error('dispatch_not_enabled')
  if (!REF.test(ref)) throw new Error('bad_ref')
  const now = new Date().toISOString(); let canceled = 0
  for (let i = 0; i < 14; i++) {
    const row = await store.findScheduled(env, dayId(ref, i)); if (!row) break
    if (row.status !== 'Canceled' && await cancelRow(env, row, now)) canceled++
  }
  if (canceled) await audit(env, by, 'job.updated', dayId(ref, 0), { title: '', changes: [`Canceled by email (${canceled} day${canceled > 1 ? 's' : ''})`] }, now)
  return { canceled }
}
