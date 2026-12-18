/// <reference types="@cloudflare/workers-types" />
// Schedule approval gate (WCPR). With SCHEDULE_APPROVAL="on" and the WORKORDERS binding, a change to a PRODUCTION job is
// not saved on the board: it goes to Work Orders (requestSchedule) and waits there as a calendar request (CR-XXXXXX).
// The board keeps the live job as it was and shows the proposal as "Pending approval". Work Orders applies an accepted
// change through DispatchRpc.applyApprovedChange and clears a rejected one through DispatchRpc.clearPending.
// Cancels (and deletes) are never held: they are logged in Work Orders, then applied at once. When Work Orders cannot
// be reached, or refuses, nothing is written (fail closed), except a cancel: it is applied anyway and its Work Orders log
// entry is sent again on the next cron run (unlogged_cancels). Every production write attempt is logged in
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

/** The gate is on where the flag is. Without the Work Orders binding it fails closed (every production change: 503). */
export const approvalOn = (env: Pick<Env, 'SCHEDULE_APPROVAL'>) => env.SCHEDULE_APPROVAL === 'on'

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

/** Installation or Repair assigned to a crew that works production jobs (seen on one lately, or a crew-app crew). */
export async function productionCrew(env: Env, service: string | null | undefined, assignee: string | null | undefined) {
  const key = crewKey(assignee ?? ''); if (!key || !service || !PRODUCTION_SERVICES.includes(service as Service)) return false
  return (await productionCrews(env))(service, assignee)
}
/** productionCrew for many checks (one AccuLynx sync run): the crew app's roster and the board's history are read once. */
export async function productionCrews(env: Env): Promise<(service: string | null | undefined, assignee: string | null | undefined) => boolean> {
  const names = new Set<string>()
  if (env.CREW) { try { for (const crew of (await env.CREW.catalog()).crews) names.add(crewKey(crew.name)) } catch { /* crew app down: the board's own history decides */ } }
  const since = new Date(Date.now() - 120 * 86_400_000).toISOString().slice(0, 10)
  const rows = await env.CALENDAR_DB.prepare("SELECT DISTINCT s.assignee AS name FROM dispatch_schedule s LEFT JOIN dispatch_jobs d ON d.workspace_id=s.workspace_id AND d.id=s.id AND d.is_request=0 WHERE s.workspace_id=? AND s.start_at>=? AND s.assignee<>'' AND s.service IN ('Installation','Repair') AND (s.department_key='operations' OR d.acculynx_job_id IS NOT NULL OR s.description LIKE '%· CrewLabor%') LIMIT 500")
    .bind(employeeWorkspace(env), since).all<{ name: string }>()
  for (const row of rows.results) names.add(crewKey(row.name))
  return (service, assignee) => { const key = crewKey(assignee ?? ''); return Boolean(key && service && PRODUCTION_SERVICES.includes(service as Service) && names.has(key)) }
}
const crewKey = (name: string) => name.trim().replace(/\s+/gu, ' ').toLowerCase()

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

/** The version of a board job (the same fnv the editor sees as Job.version), or null when there is none. */
export async function boardVersion(env: Env, id: string | null) {
  if (!id) return null
  const ws = employeeWorkspace(env)
  const row = await env.CALENDAR_DB.prepare('SELECT * FROM dispatch_schedule WHERE workspace_id=? AND id=?').bind(ws, id).first()
    ?? await env.CALENDAR_DB.prepare('SELECT * FROM dispatch_jobs WHERE workspace_id=? AND id=? AND is_request=1').bind(ws, id).first()
  return row ? fnv(JSON.stringify(row)) : null
}

/** Statements that stop every proposal still waiting for one job (and the sync's record of it), with the reason why. */
export function clearWaiting(env: Env, id: string, reason: 'replaced' | 'superseded' | 'job_canceled', now: string, keep: string | null = null) {
  const open = "workspace_id=? AND status='waiting' AND COALESCE(event_id, planned_id)=? AND request_id<>?"; const values = [employeeWorkspace(env), id, keep ?? '']
  return [
    env.CALENDAR_DB.prepare(`UPDATE acculynx_requests SET status='cleared',updated_at=? WHERE status='waiting' AND request_id IN (SELECT request_id FROM pending_changes WHERE ${open})`).bind(now, ...values),
    env.CALENDAR_DB.prepare(`INSERT INTO schedule_write_log (id,created_at,source,event_id,requester,result,request_id,message) SELECT lower(hex(randomblob(16))),?,source,?,'calendar','cleared',request_id,? FROM pending_changes WHERE ${open}`).bind(now, id, reason, ...values),
    env.CALENDAR_DB.prepare(`UPDATE pending_changes SET status='cleared',cleared_reason=?,cleared_at=? WHERE ${open}`).bind(reason, now, ...values),
  ]
}
/** A cancel (status Canceled, sent back to requests, deleted) was applied: nothing still waiting may bring the job back. */
export const clearForCanceled = async (env: Env, id: string, now: string) => { await env.CALENDAR_DB.batch(clearWaiting(env, id, 'job_canceled', now)) }

/** Asks Work Orders; logs the attempt; on "waiting" stores the proposal (and retires an older one for the same job). `apply` = go ahead and write. */
export async function gate(env: Env, input: GateInput, now: string): Promise<Outcome> {
  const request: ScheduleRequest = { source: input.source, sourceRef: input.sourceRef.slice(0, 200), requester: input.requester, acculynxId: input.acculynxId, jobNumber: null, kind: input.kind, crew: input.crew, service: input.service, ...input.schedule, original: input.original, reason: input.reason, boardEventId: input.plannedId }
  let outcome = await askWorkOrders(env, request)
  // A cancel is never held: Work Orders down, it is applied anyway and its log entry is sent again next cron run.
  const unlogged = input.kind === 'cancel' && outcome.kind === 'unreachable'; if (unlogged) outcome = { kind: 'apply' }
  const who = `${input.requester.name ?? ''} <${input.requester.email}>`.trim()
  const statements = [logStatement(env, { source: input.source, sourceRef: request.sourceRef, kind: input.kind, eventId: input.eventId ?? input.plannedId, requester: who, original: input.original, proposed: { ...input.schedule, crew: input.crew, service: input.service }, reason: input.reason, result: unlogged ? 'unlogged_cancel' : outcome.kind === 'pending' ? 'waiting' : outcome.kind === 'apply' ? 'applied_immediately' : outcome.kind, requestId: outcome.kind === 'pending' ? outcome.requestId : null, message: 'message' in outcome ? outcome.message : null }, now)]
  if (unlogged) statements.push(env.CALENDAR_DB.prepare("INSERT INTO unlogged_cancels (id,request_json,status,attempts,created_at,updated_at) VALUES (?,?,'waiting',0,?,?)").bind(crypto.randomUUID(), JSON.stringify(request), now, now))
  if (outcome.kind === 'pending') {
    // The proposal remembers the board version it was made on: once the job moves past it, it can no longer be applied.
    const proposal = { ...input.proposal, baseVersion: await boardVersion(env, input.eventId) }
    // One waiting proposal per job: a newer one replaces the older (Work Orders replaces the same job + crew already).
    if (input.eventId) statements.push(...clearWaiting(env, input.eventId, 'replaced', now, outcome.requestId))
    statements.push(env.CALENDAR_DB.prepare('INSERT OR IGNORE INTO pending_changes (request_id,workspace_id,event_id,planned_id,source,source_ref,kind,proposed_json,original_json,requester,reason,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,\'waiting\',?)')
      .bind(outcome.requestId, employeeWorkspace(env), input.eventId, input.plannedId, input.source, request.sourceRef, input.kind, JSON.stringify(proposal), input.original ? JSON.stringify(input.original) : null, who, input.reason, now))
  }
  await env.CALENDAR_DB.batch(statements)
  return outcome
}

/** Next cron run: sends the Work Orders log entry of cancels applied while it was down (at most 10 a run). */
export async function retryUnloggedCancels(env: Env, now = new Date().toISOString()) {
  if (!approvalOn(env)) return { retried: 0, logged: 0 }
  const rows = await env.CALENDAR_DB.prepare("SELECT id, request_json FROM unlogged_cancels WHERE status='waiting' ORDER BY created_at LIMIT 10").all<{ id: string; request_json: string }>()
  let logged = 0
  for (const row of rows.results) {
    const request = JSON.parse(row.request_json) as ScheduleRequest; const outcome = await askWorkOrders(env, request)
    const done = outcome.kind !== 'unreachable'; if (done) logged += 1
    await env.CALENDAR_DB.batch([
      env.CALENDAR_DB.prepare(`UPDATE unlogged_cancels SET status=?,attempts=attempts+1,updated_at=? WHERE id=?`).bind(done ? 'logged' : 'waiting', now, row.id),
      ...(done ? [logStatement(env, { source: request.source, sourceRef: request.sourceRef, kind: 'cancel', eventId: request.boardEventId ?? null, requester: `${request.requester.name ?? ''} <${request.requester.email}>`.trim(), original: request.original, reason: request.reason, result: 'cancel_logged_late', message: 'message' in outcome ? outcome.message : null }, now)] : []),
    ])
  }
  return { retried: rows.results.length, logged }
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
