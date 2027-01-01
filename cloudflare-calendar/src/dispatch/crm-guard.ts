/// <reference types="@cloudflare/workers-types" />
// CRM → board writes (the signed internal PUT/DELETE) on the WCPR dispatch board. The CRM only learns about board
// changes through the outbox, so a CRM write is applied only when the CRM has seen the board's latest copy: its
// revision is not older, and no board change for that event is still waiting in the outbox. Otherwise the board copy
// is kept and a conflict row goes to the audit log. A CRM move into a crew's taken slot is refused like any other.
import { Temporal } from 'temporal-polyfill'
import { toZoned } from '../event-time'
import { deletedHere } from '../tombstone'
import { crmHost, timezone, type Env } from '../tenant'
import { approvalOn, clearForCanceled, crLabel, fnv, gate, isProduction, lastDateOf, logStatement, productionCrew, scheduleOf, spanSchedule, type Schedule } from './approval'
import { guessService, type Job } from './rules'
import { heldVisit, PEOPLE_UNREAD, sharedOf, visitDays } from './people'
import * as store from './store'

type Input = { title: string; start: string; end: string; isAllDay?: boolean; calendarId?: string; description?: string; location?: string }
type EventRow = { id: string; title: string; start_at: string; end_at: string; is_all_day: number; calendar_id: string; description: string; location: string; revision: number; department_key: string }
export type CrmResult = { status: number; body: Record<string, unknown> | null }

const ACTOR = 'crm:sync'
const snapshot = (e: { title: string; start: string; end: string; location?: string; description?: string }) => ({ title: e.title, start: e.start, end: e.end, location: e.location ?? '', description: (e.description ?? '').slice(0, 500) })
const fromRow = (row: EventRow) => ({ title: row.title, start: row.start_at, end: row.end_at, location: row.location, description: row.description })
const unsent = (workspaceId: string, id: string): store.Condition => ({ sql: "NOT EXISTS (SELECT 1 FROM calendar_webhook_outbox WHERE workspace_id=? AND event_id=? AND status<>'delivered')", values: [workspaceId, id] })

function auditRow(env: Env, id: string, action: string, row: { department_key: string }, target: string, detail: unknown, now: string) {
  return env.CALENDAR_DB.prepare('INSERT OR IGNORE INTO calendar_audit_log (id, actor, action, department_key, target, detail_json, created_at) VALUES (?,?,?,?,?,?,?)').bind(id, ACTOR, action, row.department_key, target, JSON.stringify(detail), now)
}
function changes(before: ReturnType<typeof snapshot>, after: ReturnType<typeof snapshot>) {
  const out: string[] = []
  if (before.start !== after.start || before.end !== after.end) out.push(`Moved by the CRM: ${before.start} → ${after.start}`)
  if (before.title !== after.title) out.push(`Renamed by the CRM from ${before.title}`)
  if (before.location !== after.location) out.push('Address changed by the CRM')
  if (before.description !== after.description) out.push('Notes changed by the CRM')
  return out
}
const conflictId = (id: string, theirs: number | string, ours: number) => `crm-conflict:${id}:${theirs}:${ours}`

async function pendingFor(env: Env, workspaceId: string, id: string) {
  return Boolean(await env.CALENDAR_DB.prepare("SELECT 1 FROM calendar_webhook_outbox WHERE workspace_id=? AND event_id=? AND status<>'delivered' LIMIT 1").bind(workspaceId, id).first())
}
function span(input: Input, tz: string) {
  if (input.isAllDay) { const at = (date: string) => Temporal.PlainDate.from(date).toZonedDateTime({ timeZone: tz }).epochMilliseconds / 1000; return { startTs: at(input.start), endTs: at(input.end) } }
  return { startTs: toZoned(input.start, tz).epochMilliseconds / 1000, endTs: toZoned(input.end, tz).epochMilliseconds / 1000 }
}

// ---- Approval gate: a CRM move of a production job, or its delete, goes through Work Orders like a board change. ----
/** Production is decided from the board row as it is BEFORE the edit (stored service, department, AccuLynx link, crew), never from the CRM's text. */
const liveProduction = async (env: Env, job: Job) => job.status !== 'Canceled' && (isProduction(job) || await productionCrew(env, job.service, job.assignee))
const crmRequester = (env: Env) => ({ email: `sync@${crmHost(env)}`, name: 'CRM' })
async function crmGate(env: Env, job: Job, kind: 'move' | 'cancel', schedule: Schedule, revision: number, now: string): Promise<CrmResult | null> {
  const lastDate = lastDateOf(schedule)
  const outcome = await gate(env, {
    source: 'api', sourceRef: `api:${job.id}:${revision}:${kind}:${fnv(JSON.stringify(schedule))}`, requester: crmRequester(env), kind, eventId: job.id, plannedId: job.id, schedule, crew: job.assignee, service: job.service,
    original: { ...scheduleOf(job), crew: job.assignee }, reason: kind === 'cancel' ? 'Deleted in the CRM' : 'Moved in the CRM', acculynxId: job.acculynxJobId ?? null,
    proposal: { view: { title: job.title, departmentKey: job.departmentKey, date: schedule.date, lastDate, allDay: schedule.time === null, time: schedule.time ?? 0, minutes: schedule.minutes, assignee: job.assignee, service: job.service } },
  }, now)
  if (outcome.kind === 'apply') return null
  if (outcome.kind === 'pending') return { status: 409, body: { error: 'approval_required', pending: crLabel(outcome.requestId), message: outcome.message } }
  return { status: outcome.kind === 'refused' ? 409 : 503, body: { error: outcome.message } }
}

export async function crmPut(env: Env, workspaceId: string, id: string, input: Input, revision: number, now: string): Promise<CrmResult> {
  const current = await env.CALENDAR_DB.prepare('SELECT * FROM calendar_events WHERE workspace_id=? AND id=?').bind(workspaceId, id).first<EventRow>()
  const after = snapshot(input)
  // A new CRM event lands in "general" with no AccuLynx job, so it is production only if it claims to be AccuLynx crew labor: refused, never booked unapproved.
  if (!current && approvalOn(env) && isProduction({ departmentKey: 'general', service: guessService(`${input.title}\n${input.description ?? ''}`), details: input.description ?? '' })) {
    await logStatement(env, { source: 'api', kind: 'book', eventId: id, requester: 'CRM', proposed: after, result: 'refused', message: 'production booking from the CRM' }, now).run()
    return { status: 409, body: { error: 'approval_required: book production jobs on the board' } }
  }
  if (!current && await deletedHere(env, workspaceId, id, revision)) return { status: 200, body: { conflict: true } }
  if (!current) {
    await env.CALENDAR_DB.batch([
      env.CALENDAR_DB.prepare(`INSERT OR IGNORE INTO calendar_events (workspace_id,id,title,start_at,end_at,is_all_day,calendar_id,description,location,source,revision,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,'crm',?,?,?)`).bind(workspaceId, id, input.title, input.start, input.end, input.isAllDay ? 1 : 0, input.calendarId ?? 'public', input.description ?? '', input.location ?? '', revision, now, now),
      auditRow(env, crypto.randomUUID(), 'event.created', { department_key: 'general' }, id, { title: input.title, changes: ['Added by the CRM'], after }, now),
    ])
    return { status: 200, body: null }
  }
  const before = snapshot(fromRow(current))
  // The board changed after the CRM last heard from it: keep the board copy, log the CRM's version.
  if (revision < current.revision || await pendingFor(env, workspaceId, id)) {
    await auditRow(env, conflictId(id, revision, current.revision), 'event.sync_conflict', current, id, { title: current.title, changes: ['The CRM sent an older copy of this job; the board copy was kept.'], crmRevision: revision, boardRevision: current.revision, before, after }, now).run()
    return { status: 200, body: { conflict: true } }
  }
  // The CRM's reconcile sends every event again, three times a day. The same copy is not an edit: writing it would stamp
  // updated_at, and the AccuLynx sync would take the entry for hand-edited and ignore AccuLynx from then on.
  if (input.title === current.title && input.start === current.start_at && input.end === current.end_at && (input.isAllDay ? 1 : 0) === current.is_all_day && (input.location ?? '') === current.location && (input.description ?? '') === current.description) {
    if (revision > current.revision) {
      // The number is part of the job's version. Nobody changed the job, so a change waiting for approval stays good for it.
      const row = await store.findScheduled(env, id); const statements = [env.CALENDAR_DB.prepare('UPDATE calendar_events SET revision=? WHERE workspace_id=? AND id=? AND revision=?').bind(revision, workspaceId, id, current.revision)]
      if (row?.revision === current.revision) {
        const same = store.unchanged(env, { ...row, revision }); const tz = timezone(env)
        statements.push(env.CALENDAR_DB.prepare(`UPDATE pending_changes SET proposed_json=json_set(proposed_json,'$.baseVersion',?) WHERE workspace_id=? AND event_id=? AND status='waiting' AND json_extract(proposed_json,'$.baseVersion')=? AND ${same.sql}`).bind(store.jobFromRow({ ...row, revision }, tz).version, workspaceId, id, store.jobFromRow(row, tz).version, ...same.values))
      }
      await env.CALENDAR_DB.batch(statements)
    }
    return { status: 200, body: null }
  }
  const scheduled = await store.findScheduled(env, id); const tz = timezone(env)
  const moved = input.start !== current.start_at || input.end !== current.end_at || (input.isAllDay ? 1 : 0) !== current.is_all_day
  if (scheduled && approvalOn(env)) {
    const job = store.jobFromRow(scheduled, tz)
    // A guessed service follows the name and notes, so a CRM rename ("Inspection" → "Re-roof") can make a job production: test the CRM's version too.
    const service = scheduled.service ?? guessService(`${input.title}\n${input.description ?? ''}`)
    const becomes = job.status !== 'Canceled' && (isProduction({ departmentKey: job.departmentKey, service, acculynxJobId: job.acculynxJobId, details: input.description ?? '' }) || await productionCrew(env, service, job.assignee))
    if (await liveProduction(env, job) || becomes) {
      // The name and the notes carry what makes a job production (the guessed service, the AccuLynx crew marker), and a
      // schedule request cannot carry them: the CRM may not change them on a production job. Change them on the board.
      if (input.title !== current.title || (input.description ?? '') !== current.description) {
        await logStatement(env, { source: 'api', kind: 'move', eventId: id, requester: 'CRM', original: before, proposed: after, result: 'refused', message: 'title or notes of a production job from the CRM' }, now).run()
        return { status: 409, body: { error: 'approval_required: this is a production job; change its name or notes on the board' } }
      }
      if (moved) { const held = await crmGate(env, job, 'move', spanSchedule(input.start, input.end, tz), current.revision, now); if (held) return held }
    }
  }
  const slot = moved && scheduled && scheduled.status !== 'Canceled' && scheduled.assignee ? span(input, tz) : null
  const shared = slot ? await sharedOf(env, scheduled!.assignee, scheduled!.service, scheduled!.acculynx_job_id) : undefined
  if (shared === null) return { status: 409, body: { error: PEOPLE_UNREAD } }
  if (shared?.driver) return { status: 409, body: { error: shared.driver } }
  if (slot) { const tentative = await heldVisit(env, scheduled!.assignee, scheduled!.service, scheduled!.acculynx_job_id, visitDays(spanSchedule(input.start, input.end, tz))); if (tentative) return { status: 409, body: { error: tentative } } }
  const free = store.slotFree(env, id, scheduled?.assignee ?? '', slot, undefined, shared); const quiet = unsent(workspaceId, id)
  const result = await env.CALENDAR_DB.prepare(`UPDATE calendar_events SET title=?,start_at=?,end_at=?,is_all_day=?,calendar_id=?,description=?,location=?,source='crm',revision=?,updated_at=? WHERE workspace_id=? AND id=? AND revision=? AND ${quiet.sql} AND ${free.sql}`)
    .bind(input.title, input.start, input.end, input.isAllDay ? 1 : 0, input.calendarId ?? 'public', input.description ?? '', input.location ?? '', Math.max(revision, current.revision), now, workspaceId, id, current.revision, ...quiet.values, ...free.values).run()
  if (Number(result.meta.changes) !== 1) {
    const clash = slot ? await store.clashMessage(env, id, scheduled!.assignee, slot, () => true, undefined, shared) : null
    await auditRow(env, crypto.randomUUID(), 'event.sync_conflict', current, id, { title: current.title, changes: [clash ? `The CRM tried to move this job into a taken slot; the board copy was kept. ${clash}` : 'The board changed while the CRM wrote; the board copy was kept.'], before, after }, now).run()
    return { status: 409, body: { error: clash ?? 'board_changed' } }
  }
  const lines = changes(before, after)
  if (lines.length) await auditRow(env, crypto.randomUUID(), 'event.updated', current, id, { title: input.title, changes: lines, before, after }, now).run()
  return { status: 200, body: null }
}

/** `revision` (query string, optional) is the CRM's copy; without it, the outbox decides whether the CRM is current. */
export async function crmDelete(env: Env, workspaceId: string, id: string, revision: string | null, now: string): Promise<CrmResult> {
  const current = await env.CALENDAR_DB.prepare('SELECT * FROM calendar_events WHERE workspace_id=? AND id=?').bind(workspaceId, id).first<EventRow>()
  if (!current) return { status: 204, body: null }
  const before = snapshot(fromRow(current)); const theirs = revision !== null && /^\d{1,9}$/u.test(revision) ? Number(revision) : null
  const quiet = unsent(workspaceId, id)
  if (approvalOn(env) && !(theirs !== null && theirs < current.revision)) {
    const scheduled = await store.findScheduled(env, id); const job = scheduled ? store.jobFromRow(scheduled, timezone(env)) : null
    if (job && await liveProduction(env, job)) { const held = await crmGate(env, job, 'cancel', scheduleOf(job), current.revision, now); if (held) return held }
  }
  const deleted = (theirs !== null && theirs < current.revision) ? null
    : await env.CALENDAR_DB.prepare(`DELETE FROM calendar_events WHERE workspace_id=? AND id=? AND revision=? AND ${quiet.sql}`).bind(workspaceId, id, current.revision, ...quiet.values).run()
  if (!deleted || Number(deleted.meta.changes) !== 1) {
    await auditRow(env, conflictId(id, theirs ?? 'delete', current.revision), 'event.sync_conflict', current, id, { title: current.title, changes: ['The CRM deleted this job without the board\'s latest change; the board copy was kept.'], before }, now).run()
    return { status: 409, body: { error: 'board_newer' } }
  }
  await auditRow(env, crypto.randomUUID(), 'event.deleted', current, id, { title: current.title, changes: ['Deleted by the CRM'], before }, now).run()
  await clearForCanceled(env, id, now)
  return { status: 204, body: null }
}
