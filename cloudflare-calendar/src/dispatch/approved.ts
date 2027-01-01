/// <reference types="@cloudflare/workers-types" />
// Work Orders' answer to a calendar request (DispatchRpc, service binding only; no HTTP route reaches these).
// applyApprovedChange writes the approved schedule on the board, once per request id; clearPending drops a rejected,
// expired or withdrawn proposal so its "TENTATIVE" badge goes away.
import { Temporal } from 'temporal-polyfill'
import { employeeMode, employeeWorkspace, timezone, wcprKit, type Env } from '../tenant'
import { ClientError } from '../util'
import { crLabel, isHold, scheduleOf, logStatement, type Proposal } from './approval'
import { SERVICES, cleanAssignee, clock, guessService, shortDate, type Service } from './rules'
import type { SyncedEvent } from '../acculynx-sync'
import { PEOPLE_UNREAD, sharedOf } from './people'
import * as store from './store'

export type ApprovedChange = { requestId: string; boardEventId: string | null; date: string; days: number; time: number | null; minutes: number; assignee: string; service: string; /** A repair: how many a crew may have that day (Work Orders' rule). Without it any other job that day is a clash. */ repairsPerDay?: number }
type PendingRow = { request_id: string; event_id: string | null; planned_id: string; source: string; kind: string; proposed_json: string; status: 'waiting' | 'applied' | 'cleared'; cleared_reason?: string | null }
type BoardProposal = Proposal & { baseVersion?: string | null; job?: store.Saved; changed?: string[]; sync?: { appointmentId: string; fingerprint: string; sourceRef: string; event: SyncedEvent; jobId?: string | null } }

const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,191}$/u
const ACTOR = 'approval:workorders'
const fail = (error: string) => ({ ok: false as const, error })

function valid(c: ApprovedChange): string | null {
  if (!c || typeof c !== 'object' || typeof c.requestId !== 'string' || !REQUEST_ID.test(c.requestId)) return 'bad_request_id'
  if (c.boardEventId !== null && c.boardEventId !== undefined && (typeof c.boardEventId !== 'string' || !EVENT_ID.test(c.boardEventId))) return 'bad_event_id'
  try { Temporal.PlainDate.from(String(c.date), { overflow: 'reject' }); if (!/^\d{4}-\d{2}-\d{2}$/u.test(c.date)) return 'bad_date' } catch { return 'bad_date' }
  if (!Number.isInteger(c.days) || c.days < 1 || c.days > 31) return 'bad_days'
  if (c.time !== null && (!Number.isInteger(c.time) || c.time < 0 || c.time > 1439)) return 'bad_time'
  if (c.time !== null && (!Number.isInteger(c.minutes) || c.minutes < 15 || c.minutes > 720 || c.time + c.minutes > 1440)) return 'bad_minutes'
  if (c.time !== null && c.days > 1) return 'multi_day_needs_all_day' // a board job is one entry; several timed days are booked by email (bookFromEmail)
  if (typeof c.assignee !== 'string' || c.assignee.length > 120) return 'bad_assignee'
  return null
}

export async function applyApprovedChange(env: Env, c: ApprovedChange): Promise<{ ok: boolean; error?: string }> {
  if (!wcprKit(env) || !employeeMode(env)) return fail('dispatch_not_enabled')
  const invalid = valid(c); if (invalid) return fail(invalid)
  const workspaceId = employeeWorkspace(env); const now = new Date().toISOString()
  let pending = await env.CALENDAR_DB.prepare('SELECT request_id,event_id,planned_id,source,kind,proposed_json,status,cleared_reason FROM pending_changes WHERE request_id=?').bind(c.requestId).first<PendingRow>()
  if (pending?.status === 'applied') return { ok: true } // idempotent: the second call changes nothing
  if (pending?.status === 'cleared') {
    if (pending.cleared_reason === 'job_canceled') return fail('job_canceled')
    if (pending.cleared_reason === 'replaced' || pending.cleared_reason === 'superseded') return fail('stale_proposal')
    return fail('This request was already cleared on the board; nothing was changed.')
  }
  const id = pending ? (pending.event_id ?? pending.planned_id) : c.boardEventId
  if (!id) return fail('unknown_request')
  if (pending && c.boardEventId && c.boardEventId !== id) return fail('event_mismatch')
  const row = await store.findScheduled(env, id); const waiting = row ? null : await store.findRequest(env, id)
  const proposal = (pending ? JSON.parse(pending.proposed_json) : {}) as BoardProposal
  if (!row && !waiting && !proposal.job && !proposal.sync) return fail('unknown_request') // nothing to apply it to, and nothing to build it from
  // A board proposal made on an existing job was made on one version of it: once the board moved past that, it is stale.
  if (pending?.event_id && (row || waiting)) {
    const live = row ? store.jobFromRow(row, timezone(env)) : store.jobFromRequest(waiting!)
    if (live.status === 'Canceled' && pending.kind !== 'book') return fail('job_canceled') // only an approved restore puts a canceled job back
    if (proposal.baseVersion && proposal.baseVersion !== live.version) return fail('stale_proposal')
  }
  if (!pending && (row ? row.status : waiting?.status) === 'Canceled') return fail('job_canceled')
  if (pending?.event_id && !row && !waiting) return fail('job_canceled') // the job was deleted after the proposal was made
  if (!pending) {
    // Approved somewhere else (no board proposal): record it so it applies once.
    await env.CALENDAR_DB.prepare("INSERT OR IGNORE INTO pending_changes (request_id,workspace_id,event_id,planned_id,source,source_ref,kind,proposed_json,requester,reason,status,created_at) VALUES (?,?,?,?,'external',?,'move',?,'Work Orders','','waiting',?)")
      .bind(c.requestId, workspaceId, row || waiting ? id : null, id, `external:${c.requestId}`, JSON.stringify({ view: null }), now).run()
    pending = { request_id: c.requestId, event_id: id, planned_id: id, source: 'external', kind: 'move', proposed_json: '{}', status: 'waiting' }
  }

  // Start from the board as it is now; take the fields the requester changed, then the schedule Work Orders approved.
  const tz = timezone(env); const current = row ? store.jobFromRow(row, tz) : waiting ? store.jobFromRequest(waiting) : null
  const job: store.Saved = current
    ? { id, departmentKey: current.departmentKey, title: current.title, location: current.location, description: row?.description ?? current.notes, notes: current.notes, service: (row?.service as Service | null) ?? current.service, assignee: row ? row.own_assignee : current.assignee, status: current.status, urgent: current.urgent, closeout: current.closeout, minutes: current.minutes, acculynxJobId: current.acculynxJobId ?? null, materialCheck: current.materialCheck ?? null }
    : { ...(proposal.job ?? { id, departmentKey: proposal.sync!.event.departmentKey, title: '', location: '', description: '', notes: '', service: null, assignee: null, status: 'Scheduled', urgent: false, closeout: {}, minutes: 60 }), id }
  if (current && proposal.job) for (const key of proposal.changed ?? []) (job as Record<string, unknown>)[key] = (proposal.job as Record<string, unknown>)[key]
  if (current && !current.fromAccuLynx) job.description = job.notes
  const sync = proposal.sync
  if (sync) Object.assign(job, { title: sync.event.title, location: sync.event.location, description: sync.event.description, departmentKey: sync.event.departmentKey, notes: current?.notes ?? '', acculynxJobId: job.acculynxJobId ?? sync.jobId ?? null })
  job.service = SERVICES.find((name) => name === c.service) ?? job.service ?? guessService(`${job.title}\n${job.description}`)
  const assignee = cleanAssignee(c.assignee); const derived = row && row.own_assignee === null ? row.assignee : null
  job.assignee = derived !== null && assignee === derived ? null : assignee
  if (job.status === 'Canceled') job.status = 'Scheduled' // an approved booking or move puts the job back on
  // "Confirmed" was the customer's yes to the old day.
  if (current && job.status === 'Confirmed') {
    const prior = scheduleOf(current)
    if (prior.date !== c.date || prior.time !== c.time || prior.days !== c.days || (c.time !== null && prior.minutes !== c.minutes)) job.status = 'Scheduled'
  }
  let slot: store.Slot
  try { slot = c.time === null ? store.allDaySlot(env, c.date, c.days) : store.slotFor(env, c.date, c.time, c.minutes) }
  catch (caught) { if (caught instanceof ClientError) return fail(caught.message); throw caught }
  if (c.time !== null) job.minutes = c.minutes

  // One transaction: claim the request, write the job (same crew-clash rule as any save), mark it applied only if the
  // job landed, then the audit rows. A second or concurrent call finds it claimed or applied and writes nothing.
  const token = crypto.randomUUID()
  const live: store.Condition = { sql: "EXISTS (SELECT 1 FROM pending_changes WHERE request_id=? AND apply_token=? AND status='waiting')", values: [c.requestId, token] }
  const share = store.shareOf(env, c.repairsPerDay, job.service, job.acculynxJobId, Array.from({ length: c.days }, (_, i) => Temporal.PlainDate.from(c.date).add({ days: i }).toString()))
  const shared = await sharedOf(env, assignee, job.service, job.acculynxJobId, share?.limit); if (!shared) return fail(PEOPLE_UNREAD)
  if (shared.driver) return fail(shared.driver)
  const base = store.slotFree(env, id, assignee, slot, share, shared)
  const snapshot = row ? store.unchanged(env, row) : waiting ? store.requestUnchanged(env, waiting) : store.ALWAYS
  const writes = row ? store.updateStatements(env, row, job, slot, live, now) : store.createStatements(env, job, slot, live, now)
  const applied: store.Condition = { sql: "EXISTS (SELECT 1 FROM pending_changes WHERE request_id=? AND apply_token=? AND status='applied')", values: [c.requestId, token] }
  const label = crLabel(c.requestId)
  const when = `${shortDate(c.date)}${c.time === null ? `, all day${c.days > 1 ? ` (${c.days} days)` : ''}` : `, ${clock(c.time)}`}`
  const statements = [
    env.CALENDAR_DB.prepare(`UPDATE pending_changes SET apply_token=? WHERE request_id=? AND status='waiting' AND (${snapshot.sql}) AND (${base.sql})`)
      .bind(token, c.requestId, ...snapshot.values, ...base.values),
    ...writes,
    env.CALENDAR_DB.prepare("UPDATE pending_changes SET status='applied',cleared_at=? WHERE request_id=? AND apply_token=? AND status='waiting' AND EXISTS (SELECT 1 FROM dispatch_jobs WHERE workspace_id=? AND id=? AND updated_at=?)").bind(now, c.requestId, token, workspaceId, id, now),
    env.CALENDAR_DB.prepare(`INSERT INTO calendar_audit_log (id, actor, action, department_key, target, detail_json, created_at) SELECT ?,?,?,?,?,?,? WHERE ${applied.sql}`)
      .bind(crypto.randomUUID(), ACTOR, row ? 'job.updated' : 'job.created', job.departmentKey, id, JSON.stringify({ title: job.title, changes: [`Approved in Work Orders (${label}): ${when}${assignee ? `, ${assignee}` : ''}`] }), now, ...applied.values),
    logStatement(env, { source: pending.source, kind: pending.kind, eventId: id, requester: 'Work Orders', proposed: { date: c.date, days: c.days, time: c.time, minutes: c.minutes, crew: assignee, service: job.service }, result: 'applied', requestId: c.requestId }, now, applied),
  ]
  if (sync) {
    // The sync now owns this version: it will not ask again, and it treats the board copy as its own.
    statements.push(env.CALENDAR_DB.prepare(`INSERT INTO acculynx_appointments (appointment_id,event_id,start_date,fingerprint,synced_at) SELECT ?,?,?,?,? WHERE ${applied.sql} ON CONFLICT(appointment_id) DO UPDATE SET event_id=excluded.event_id,start_date=excluded.start_date,fingerprint=excluded.fingerprint,synced_at=excluded.synced_at`).bind(sync.appointmentId, id, c.date, sync.fingerprint, now, ...applied.values))
    statements.push(env.CALENDAR_DB.prepare(`UPDATE acculynx_requests SET status='applied',updated_at=? WHERE source_ref=? AND ${applied.sql}`).bind(now, sync.sourceRef, ...applied.values))
  }
  await env.CALENDAR_DB.batch(statements)
  const after = await env.CALENDAR_DB.prepare('SELECT status FROM pending_changes WHERE request_id=?').bind(c.requestId).first<{ status: string }>()
  if (after?.status === 'applied') return { ok: true }
  const clash = assignee ? await store.clashMessage(env, id, assignee, slot, () => true, share, shared) : null
  await logStatement(env, { source: pending.source, kind: pending.kind, eventId: id, requester: 'Work Orders', proposed: { date: c.date, days: c.days, time: c.time, minutes: c.minutes, crew: assignee }, result: 'apply_failed', requestId: c.requestId, message: clash ?? 'board_changed' }, now).run()
  return fail(clash ?? 'The board changed at the same moment; nothing was applied. Try again.')
}

/** Every 10 minutes: a proposal Work Orders already closed, but could not tell the board about, stops showing (50 of them, any 50, so none is never looked at). */
export async function reconcilePending(env: Env) {
  if (!env.WORKORDERS?.requestStatus) return { cleared: 0 }
  const ids = (await env.CALENDAR_DB.prepare("SELECT request_id FROM pending_changes WHERE status='waiting' ORDER BY random() LIMIT 50").all<{ request_id: string }>()).results.map((row) => row.request_id)
  if (!ids.length) return { cleared: 0 }
  const answers = await env.WORKORDERS.requestStatus(ids); let cleared = 0
  for (const answer of Array.isArray(answers) ? answers : [])
    if (ids.includes(answer?.id) && ['rejected', 'expired', 'withdrawn', 'replaced'].includes(answer.status)) { await clearPending(env, { requestId: answer.id, status: answer.status }); cleared += 1 }
    // Asked before days had a deadline, or its deadline moved: the board shows the one Work Orders keeps.
    else if (ids.includes(answer?.id) && answer.status === 'waiting' && isHold(answer.holdUntil)) await env.CALENDAR_DB.prepare("UPDATE pending_changes SET proposed_json=json_set(proposed_json,'$.holdUntil',?) WHERE request_id=? AND status='waiting' AND json_extract(proposed_json,'$.holdUntil') IS NOT ?").bind(answer.holdUntil, answer.id, answer.holdUntil).run()
  return { cleared }
}

const CLEARED = ['rejected', 'expired', 'withdrawn', 'replaced', 'superseded']
/** Rejected, expired, withdrawn or replaced: the proposal stops showing and remembers why. Idempotent; an unknown id is fine. */
export async function clearPending(env: Env, input: { requestId: string; boardEventId?: string | null; status?: string }): Promise<{ ok: boolean }> {
  if (!wcprKit(env) || !employeeMode(env)) return { ok: false }
  if (!input || typeof input.requestId !== 'string' || !REQUEST_ID.test(input.requestId)) return { ok: false }
  const now = new Date().toISOString()
  const results = await env.CALENDAR_DB.batch([
    env.CALENDAR_DB.prepare("UPDATE pending_changes SET status='cleared',cleared_reason=?,cleared_at=? WHERE request_id=? AND status='waiting'").bind(CLEARED.includes(input.status ?? '') ? input.status! : null, now, input.requestId),
    env.CALENDAR_DB.prepare("UPDATE acculynx_requests SET status='cleared',updated_at=? WHERE request_id=? AND status='waiting'").bind(now, input.requestId),
  ])
  if (Number(results[0].meta.changes) === 1) await logStatement(env, { source: 'external', eventId: typeof input.boardEventId === 'string' ? input.boardEventId.slice(0, 192) : null, requester: 'Work Orders', result: 'cleared', requestId: input.requestId }, now).run()
  return { ok: true }
}
