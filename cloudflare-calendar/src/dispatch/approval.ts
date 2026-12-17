/// <reference types="@cloudflare/workers-types" />
// Schedule approval gate (WCPR). With SCHEDULE_APPROVAL="on" and the WORKORDERS binding, a change to a PRODUCTION job is
// not saved on the board: it goes to Work Orders (requestSchedule) and waits there as a calendar request (CR-XXXXXX).
// The board keeps the live job as it was and shows the proposal as "Pending approval". Work Orders applies an accepted
// change through DispatchRpc.applyApprovedChange and clears a rejected one through DispatchRpc.clearPending.
// Cancels (and deletes) are never held: they are logged in Work Orders, then applied at once. When Work Orders cannot
// be reached, or refuses, nothing is written (fail closed). Every production write attempt is logged in
// schedule_write_log (append-only).
import { Temporal } from 'temporal-polyfill'
import { toZoned } from '../event-time'
import { employeeWorkspace, type Env } from '../tenant'
import type { Job, PendingView, Service } from './rules'

export type ScheduleRequest = {
  source: 'board' | 'crew' | 'acculynx' | 'bulk' | 'api' | 'weather'
  sourceRef: string
  requester: { email: string; name: string | null }
  acculynxId: string | null; jobNumber: string | null
  kind: 'book' | 'move' | 'cancel'
  crew: string; service: string
  date: string; days: number; time: number | null; minutes: number
  original: { date: string; days: number; time: number | null; crew: string } | null
  reason: string
  boardEventId?: string | null
  crewAssignmentIds?: string[]
}
export type ScheduleAnswer = { id: string | null; status: 'waiting' | 'applied_immediately' | 'refused'; message: string }
export type GateSource = 'board' | 'bulk' | 'api' | 'acculynx'
export type Outcome = { kind: 'apply' } | { kind: 'pending'; requestId: string; message: string } | { kind: 'refused'; message: string } | { kind: 'unreachable'; message: string }
export type Schedule = { date: string; days: number; time: number | null; minutes: number }

/** The gate is on only where both the flag and the Work Orders binding are present. Every other tenant: as before. */
export const approvalOn = (env: Pick<Env, 'SCHEDULE_APPROVAL' | 'WORKORDERS'>) => env.SCHEDULE_APPROVAL === 'on' && Boolean(env.WORKORDERS)

export const PRODUCTION_SERVICES: readonly Service[] = ['Installation', 'Repair']
/**
 * The production test. A job is production when its service is Installation or Repair (the board's words for
 * install, re-roof, tear-off and repair; AccuLynx CrewLabor and MaterialDelivery appointments read as Installation) AND
 * it is crew work: it sits in the operations department, or it is tied to an AccuLynx job (acculynxJobId), or it is an
 * AccuLynx CrewLabor appointment. Inspections, follow-ups, and sales, office, executive or finance appointments are not.
 */
export function isProduction(job: { departmentKey?: string | null; service?: string | null; acculynxJobId?: string | null; details?: string | null }) {
  if (!job.service || !PRODUCTION_SERVICES.includes(job.service as Service)) return false
  return job.departmentKey === 'operations' || Boolean(job.acculynxJobId) || /· CrewLabor\b/u.test(job.details ?? '')
}

export const crLabel = (id: string) => (/^CR-/iu.test(id) ? id : `CR-${id}`)
const UNREACHABLE = 'Work Orders did not answer, so nothing was saved. Try again in a minute.'
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u

/** One board job as a schedule: all-day entries have no time and count their days. */
export function scheduleOf(job: Pick<Job, 'date' | 'lastDate' | 'allDay' | 'time' | 'minutes'>): Schedule {
  if (!job.allDay) return { date: job.date, days: 1, time: job.time, minutes: job.minutes }
  const days = Math.max(1, Math.round((Date.parse(`${job.lastDate}T12:00:00Z`) - Date.parse(`${job.date}T12:00:00Z`)) / 86_400_000) + 1)
  return { date: job.date, days, time: null, minutes: 0 }
}

/** A calendar event's start/end (date-only = all day, end exclusive) as a schedule in the tenant's time zone. */
export function spanSchedule(start: string, end: string, tz: string): Schedule {
  if (/^\d{4}-\d{2}-\d{2}$/u.test(start)) return { date: start, days: Math.max(1, Temporal.PlainDate.from(start).until(Temporal.PlainDate.from(end.slice(0, 10))).days), time: null, minutes: 0 }
  const from = toZoned(start, tz).withTimeZone(tz); const to = toZoned(end, tz).withTimeZone(tz)
  return { date: from.toPlainDate().toString(), days: 1, time: from.hour * 60 + from.minute, minutes: Math.round((to.epochMilliseconds - from.epochMilliseconds) / 60_000) }
}
export const lastDateOf = (schedule: Schedule) => (schedule.time === null ? Temporal.PlainDate.from(schedule.date).add({ days: schedule.days - 1 }).toString() : schedule.date)

/** Small stable hash for source references and job versions (FNV-1a, 32 bit, hex). */
export function fnv(text: string) { let h = 0x811c9dc5; for (let i = 0; i < text.length; i += 1) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0 } return h.toString(16).padStart(8, '0') }

export async function askWorkOrders(env: Env, request: ScheduleRequest): Promise<Outcome> {
  let answer: ScheduleAnswer
  try {
    const call = env.WORKORDERS?.requestSchedule; if (typeof call !== 'function') throw new Error('request_schedule_missing')
    answer = await call.call(env.WORKORDERS, request)
  } catch (caught) { console.error('request_schedule_failed', String(caught).slice(0, 200)); return { kind: 'unreachable', message: UNREACHABLE } }
  if (!answer || typeof answer !== 'object' || !['waiting', 'applied_immediately', 'refused'].includes(answer.status)) return { kind: 'unreachable', message: UNREACHABLE }
  const message = typeof answer.message === 'string' ? answer.message.slice(0, 300) : ''
  if (answer.status === 'refused') return { kind: 'refused', message: message || 'Work Orders refused this change. Nothing was saved.' }
  if (answer.status === 'applied_immediately') return { kind: 'apply' }
  if (typeof answer.id !== 'string' || !REQUEST_ID.test(answer.id)) return { kind: 'unreachable', message: UNREACHABLE }
  return { kind: 'pending', requestId: answer.id, message }
}

export type LogEntry = { source: string; sourceRef?: string | null; kind?: string | null; eventId?: string | null; requester: string; original?: unknown; proposed?: unknown; reason?: string | null; result: string; requestId?: string | null; message?: string | null }
export function logStatement(env: Env, entry: LogEntry, now: string, when: { sql: string; values: unknown[] } = { sql: '1=1', values: [] }) {
  return env.CALENDAR_DB.prepare(`INSERT INTO schedule_write_log (id,created_at,source,source_ref,kind,event_id,requester,original_json,proposed_json,reason,result,request_id,message) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,? WHERE ${when.sql}`)
    .bind(crypto.randomUUID(), now, entry.source, entry.sourceRef ?? null, entry.kind ?? null, entry.eventId ?? null, entry.requester, entry.original === undefined ? null : JSON.stringify(entry.original), entry.proposed === undefined ? null : JSON.stringify(entry.proposed), entry.reason ?? null, entry.result, entry.requestId ?? null, entry.message ?? null, ...when.values)
}

export type Proposal = { view: Omit<PendingView, 'requestId' | 'label' | 'eventId' | 'kind' | 'source' | 'requester' | 'reason' | 'createdAt'>; [key: string]: unknown }
export type GateInput = { source: GateSource; sourceRef: string; requester: { email: string; name: string | null }; kind: 'book' | 'move' | 'cancel'; eventId: string | null; plannedId: string; schedule: Schedule; crew: string; service: string; original: ScheduleRequest['original']; reason: string; acculynxId: string | null; proposal: Proposal }

/** Asks Work Orders; logs the attempt; on "waiting" stores the proposal. `apply` = go ahead and write. */
export async function gate(env: Env, input: GateInput, now: string): Promise<Outcome> {
  const request: ScheduleRequest = { source: input.source, sourceRef: input.sourceRef.slice(0, 200), requester: input.requester, acculynxId: input.acculynxId, jobNumber: null, kind: input.kind, crew: input.crew, service: input.service, ...input.schedule, original: input.original, reason: input.reason, boardEventId: input.plannedId }
  const outcome = await askWorkOrders(env, request)
  const who = `${input.requester.name ?? ''} <${input.requester.email}>`.trim()
  const statements = [logStatement(env, { source: input.source, sourceRef: request.sourceRef, kind: input.kind, eventId: input.eventId ?? input.plannedId, requester: who, original: input.original, proposed: { ...input.schedule, crew: input.crew, service: input.service }, reason: input.reason, result: outcome.kind === 'pending' ? 'waiting' : outcome.kind === 'apply' ? 'applied_immediately' : outcome.kind, requestId: outcome.kind === 'pending' ? outcome.requestId : null, message: 'message' in outcome ? outcome.message : null }, now)]
  if (outcome.kind === 'pending') {
    statements.push(env.CALENDAR_DB.prepare('INSERT OR IGNORE INTO pending_changes (request_id,workspace_id,event_id,planned_id,source,source_ref,kind,proposed_json,original_json,requester,reason,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,\'waiting\',?)')
      .bind(outcome.requestId, employeeWorkspace(env), input.eventId, input.plannedId, input.source, request.sourceRef, input.kind, JSON.stringify(input.proposal), input.original ? JSON.stringify(input.original) : null, who, input.reason, now))
  }
  await env.CALENDAR_DB.batch(statements)
  return outcome
}

type PendingRow = { request_id: string; event_id: string | null; planned_id: string; kind: 'book' | 'move' | 'cancel'; source: string; proposed_json: string; requester: string; reason: string; created_at: string }
/** Proposals still waiting, as the board draws them (only departments the caller can see). */
export async function openProposals(env: Env, visible: (department: string) => boolean): Promise<PendingView[]> {
  const rows = await env.CALENDAR_DB.prepare("SELECT request_id,event_id,planned_id,kind,source,proposed_json,requester,reason,created_at FROM pending_changes WHERE workspace_id=? AND status='waiting' ORDER BY created_at LIMIT 300").bind(employeeWorkspace(env)).all<PendingRow>()
  const out: PendingView[] = []
  for (const row of rows.results) {
    const view = (JSON.parse(row.proposed_json) as Proposal).view; if (!view || !visible(view.departmentKey)) continue
    out.push({ ...view, requestId: row.request_id, label: crLabel(row.request_id), eventId: row.event_id, kind: row.kind, source: row.source, requester: row.requester.replace(/\s*<[^>]*>$/u, '') || row.requester, reason: row.reason, createdAt: row.created_at })
  }
  return out
}
