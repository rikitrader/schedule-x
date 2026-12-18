/// <reference types="@cloudflare/workers-types" />
// AccuLynx → calendar sync (WCPR only). Runs on its own cron, three times a day. AccuLynx is the source of truth for the
// appointments it owns: new ones are created, changed ones updated, removed ones deleted. Every write also queues a
// CRM outbox row, which the every-minute drain delivers 25 at a time, so a big backfill never bursts the CRM.
import { Temporal } from 'temporal-polyfill'
import type { Env } from './tenant'
import { employeeWorkspace, serviceName, timezone } from './tenant'
import { sha256 } from './util'
import { approvalOn, clearWaiting, gate, isProduction, lastDateOf, logStatement, productionCrews, spanSchedule, type Outcome, type Schedule } from './dispatch/approval'
import { guessService } from './dispatch/rules'

const ALX = 'https://api.acculynx.com/api/v2'
/** 06:00, 12:00 and 17:00 Pacific in winter (UTC-8); an hour later in summer. */
export const ACCULYNX_SYNC_CRON = '0 1,14,20 * * *'
const COMPANY_CALENDAR = 'West Coast Precision Roofing'
/** AccuLynx calendar name → calendar department comes from the ACCULYNX_CALENDAR_DEPARTMENTS secret (JSON object), because
 *  calendar names are staff names and this repo is public. Unlisted calendars go to "general". */
export function departmentMap(env: Pick<Env, 'ACCULYNX_CALENDAR_DEPARTMENTS'>): Record<string, string> {
  try { const parsed = JSON.parse(env.ACCULYNX_CALENDAR_DEPARTMENTS || ''); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {} } catch { return {} }
}
const WINDOW_DAYS = 89 // AccuLynx caps an appointment query at 90 days
const LIVE_PAST_DAYS = 30
const LIVE_FUTURE_DAYS = 365
const BACKFILL_FROM = '2019-01-01'
const BACKFILL_WINDOWS_PER_RUN = 12
const MAX_DESCRIPTION = 4000

export type Appointment = { id: string; title?: string | null; start: string; end: string; allDay?: unknown; location?: string | null; notes?: string | null; eventType?: string | null; calendar: string }
export type SyncedEvent = { title: string; start: string; end: string; isAllDay: boolean; calendarId: 'team'; description: string; location: string; departmentKey: string }
export type OutboxFn = (env: Env, workspaceId: string, eventId: string, eventType: string, payload: unknown, now: string) => D1PreparedStatement
type Window = { from: Temporal.PlainDate; to: Temporal.PlainDate }
/** A mapping row joined to its event as the board has it now (event fields are null when the event is gone). */
type MappingRow = { appointment_id: string; event_id: string; start_date: string; fingerprint: string; revision: number | null; synced_at?: string; updated_at?: string | null; title?: string | null; start_at?: string | null; end_at?: string | null; location?: string | null; department_key?: string | null; description?: string | null; own_service?: string | null; own_acculynx_job_id?: string | null }
/** A person (dispatcher, CRM) changed the event after the sync last wrote it: the sync must not overwrite it. */
export const editedSinceSync = (row: MappingRow) => row.revision !== null && Boolean(row.updated_at && row.synced_at && row.updated_at > row.synced_at)
const boardCopy = (row: MappingRow) => ({ title: row.title ?? '', start: row.start_at ?? '', end: row.end_at ?? '', location: row.location ?? '' })

export const syncEnabled = (env: Env) => Boolean(env.ACCULYNX_API_KEY) && env.ACCULYNX_SYNC === 'true' && Object.keys(departmentMap(env)).length > 0

/** AccuLynx sends allDay as the string "False"/"True". */
const isTrue = (value: unknown) => value === true || String(value).toLowerCase() === 'true'

export function toEvent(a: Appointment, tz: string, departments: Record<string, string>): SyncedEvent {
  const s = Temporal.Instant.from(a.start).toZonedDateTimeISO(tz)
  let e = Temporal.Instant.from(a.end).toZonedDateTimeISO(tz)
  const allDay = isTrue(a.allDay)
  let start: string, end: string
  if (allDay) {
    const sd = s.toPlainDate(); let ed = e.toPlainDate()
    if (Temporal.PlainDate.compare(ed, sd) <= 0) ed = sd.add({ days: 1 })
    start = sd.toString(); end = ed.toString()
  } else {
    if (Temporal.ZonedDateTime.compare(e, s) <= 0) e = s.add({ minutes: 30 }) // AccuLynx allows zero-length appointments; the calendar does not
    start = s.toString({ smallestUnit: 'minute' }); end = e.toString({ smallestUnit: 'minute' })
  }
  const tail = `Calendar: ${a.calendar} · ${a.eventType || 'Appointment'}\nAccuLynx #${a.id}` // the marker must survive truncation
  const raw = (a.notes || '').trim(); const notes = raw && raw !== 'N/A' ? raw : ''
  const description = notes ? `${notes.slice(0, MAX_DESCRIPTION - tail.length - 1)}\n${tail}` : tail
  const location = (a.location || '').replace(/\s*\n\s*/gu, ' ').trim().slice(0, 300)
  return { title: ((a.title || '').trim() || 'AccuLynx appointment').slice(0, 200), start, end, isAllDay: allDay, calendarId: 'team', description, location, departmentKey: departments[a.calendar] ?? 'general' }
}

async function alx<T>(env: Env, path: string): Promise<T> {
  const response = await fetch(`${ALX}${path}`, { headers: { authorization: `Bearer ${env.ACCULYNX_API_KEY}`, accept: 'application/json', 'user-agent': 'wcpr-calendar-sync' }, signal: AbortSignal.timeout(20_000) })
  if (!response.ok) throw new Error(`acculynx_http_${response.status}:${path.split('?')[0]}`)
  return response.json() as Promise<T>
}

async function paged<T>(env: Env, path: string): Promise<T[]> {
  const items: T[] = []; const sep = path.includes('?') ? '&' : '?'
  for (let index = 0; ; index += 50) {
    const page = await alx<{ count?: number; items?: T[] }>(env, `${path}${sep}pageSize=50&pageStartIndex=${index}`)
    items.push(...(page.items ?? []))
    if (index + 50 >= (page.count ?? 0) || !page.items?.length) return items
  }
}

/** Every appointment in the windows, across all calendars. The same appointment can sit on the company calendar and a person's; the person wins. */
export async function fetchAppointments(env: Env, windows: Window[]) {
  const calendars = await paged<{ id: string; name: string }>(env, '/calendars')
  const seen = new Map<string, Appointment>()
  for (const w of windows) for (const c of calendars) {
    for (const a of await paged<Omit<Appointment, 'calendar'>>(env, `/calendars/${c.id}/appointments?startDate=${w.from}&endDate=${w.to}`)) {
      const prior = seen.get(a.id)
      if (!prior || prior.calendar === COMPANY_CALENDAR) seen.set(a.id, { ...a, calendar: c.name })
    }
  }
  return seen
}

export function splitWindows(from: Temporal.PlainDate, to: Temporal.PlainDate): Window[] {
  const out: Window[] = []
  for (let s = from; Temporal.PlainDate.compare(s, to) <= 0; s = s.add({ days: WINDOW_DAYS + 1 })) {
    const e = s.add({ days: WINDOW_DAYS }); out.push({ from: s, to: Temporal.PlainDate.compare(e, to) > 0 ? to : e })
  }
  return out
}

async function readState(env: Env, key: string) { return (await env.CALENDAR_DB.prepare('SELECT value FROM acculynx_sync_state WHERE key=?').bind(key).first<{ value: string }>())?.value ?? null }
const writeState = (env: Env, key: string, value: string, now: string) => env.CALENDAR_DB.prepare('INSERT INTO acculynx_sync_state (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at').bind(key, value, now)

const inWindows = (date: string, windows: Window[]) => windows.some((w) => date >= w.from.toString() && date <= w.to.toString())

/** Pure plan: what to create, update and delete. Deletes only for appointments whose last known date is inside a window that was fully fetched. */
export async function planChanges(appointments: Map<string, Appointment>, mapping: MappingRow[], windows: Window[], tz: string, departments: Record<string, string>) {
  const byAppointment = new Map(mapping.map((row) => [row.appointment_id, row]))
  const creates: Array<{ appointmentId: string; event: SyncedEvent; fingerprint: string; eventId?: string }> = []
  const updates: Array<{ appointmentId: string; event: SyncedEvent; fingerprint: string; eventId: string; revision: number; row: MappingRow }> = []
  const conflicts: Array<{ kind: 'update' | 'delete'; appointmentId: string; eventId: string; event?: SyncedEvent; fingerprint?: string; row: MappingRow }> = []
  const fingerprints = new Map<string, string>() // every fetched appointment's current version
  for (const a of appointments.values()) {
    const event = toEvent(a, tz, departments); const fingerprint = await sha256(JSON.stringify(event)); const row = byAppointment.get(a.id); fingerprints.set(a.id, fingerprint)
    if (!row) creates.push({ appointmentId: a.id, event, fingerprint })
    else if (row.revision === null) creates.push({ appointmentId: a.id, event, fingerprint, eventId: row.event_id }) // event was deleted in the calendar; AccuLynx still has it
    else if (row.fingerprint !== fingerprint) {
      if (editedSinceSync(row)) conflicts.push({ kind: 'update', appointmentId: a.id, eventId: row.event_id, event, fingerprint, row })
      else updates.push({ appointmentId: a.id, event, fingerprint, eventId: row.event_id, revision: row.revision, row })
    }
  }
  const gone = mapping.filter((row) => !appointments.has(row.appointment_id) && inWindows(row.start_date, windows))
  for (const row of gone) if (editedSinceSync(row)) conflicts.push({ kind: 'delete', appointmentId: row.appointment_id, eventId: row.event_id, row })
  return { creates, updates, deletes: gone.filter((row) => !editedSinceSync(row)), conflicts, fingerprints }
}

export async function runAccuLynxSync(env: Env, outbox: OutboxFn, nowDate = new Date()) {
  if (!syncEnabled(env)) return { skipped: true }
  const tz = timezone(env); const workspaceId = employeeWorkspace(env); const now = nowDate.toISOString()
  const today = Temporal.Instant.from(now).toZonedDateTimeISO(tz).toPlainDate()
  const liveFrom = today.subtract({ days: LIVE_PAST_DAYS })
  const windows = splitWindows(liveFrom, today.add({ days: LIVE_FUTURE_DAYS }))
  // Backfill: walk history forward from the cursor, a bounded number of windows per run, until it meets the live range.
  const cursor = Temporal.PlainDate.from((await readState(env, 'backfill_cursor')) ?? BACKFILL_FROM)
  let nextCursor = cursor
  if (Temporal.PlainDate.compare(cursor, liveFrom) < 0) {
    const backfill = splitWindows(cursor, liveFrom.subtract({ days: 1 })).slice(0, BACKFILL_WINDOWS_PER_RUN)
    windows.push(...backfill); nextCursor = backfill[backfill.length - 1].to.add({ days: 1 })
  }
  try {
    const appointments = await fetchAppointments(env, windows)
    const mapping = (await env.CALENDAR_DB.prepare('SELECT m.appointment_id, m.event_id, m.start_date, m.fingerprint, m.synced_at, e.revision, e.updated_at, e.title, e.start_at, e.end_at, e.location, e.department_key, e.description, d.service AS own_service, d.acculynx_job_id AS own_acculynx_job_id FROM acculynx_appointments m LEFT JOIN calendar_events e ON e.workspace_id=? AND e.id=m.event_id LEFT JOIN dispatch_jobs d ON d.workspace_id=e.workspace_id AND d.id=e.id AND d.is_request=0').bind(workspaceId).all<MappingRow>()).results
    const plan = await planChanges(appointments, mapping, windows, tz, departmentMap(env))
    // Safety: an AccuLynx outage that returns empty pages must not wipe the calendar.
    const candidates = mapping.filter((row) => inWindows(row.start_date, windows)).length
    const removals = plan.deletes.length + plan.conflicts.filter((c) => c.kind === 'delete').length
    const deletesBlocked = removals > 20 && removals > candidates / 2
    // Approval gate: production appointments from today on become Work Orders requests instead of board writes.
    const approval = approvalOn(env) ? await holdProduction(env, plan, deletesBlocked, today.toString(), tz, now) : null
    const statements: D1PreparedStatement[] = []
    // Every sync change is audited with the board copy before and AccuLynx's after; writes after the first run only if it ran.
    const audit = (action: string, department: string, target: string, detail: unknown, when?: { sql: string; values: unknown[] }) => env.CALENDAR_DB.prepare(`INSERT INTO calendar_audit_log (id, actor, action, department_key, target, detail_json, created_at) SELECT ?,?,?,?,?,?,? WHERE ${when?.sql ?? '1=1'}`)
      .bind(crypto.randomUUID(), 'sync:acculynx', action, department, target, JSON.stringify(detail), now, ...(when?.values ?? []))
    const written = (id: string, revision: number) => ({ sql: 'EXISTS (SELECT 1 FROM calendar_events WHERE workspace_id=? AND id=? AND revision=? AND updated_at=?)', values: [workspaceId, id, revision, now] })
    const after = (e: SyncedEvent) => ({ title: e.title, start: e.start, end: e.end, location: e.location })
    const mapStatement = (appointmentId: string, eventId: string, start: string, fingerprint: string) => env.CALENDAR_DB.prepare('INSERT INTO acculynx_appointments (appointment_id,event_id,start_date,fingerprint,synced_at) VALUES (?,?,?,?,?) ON CONFLICT(appointment_id) DO UPDATE SET event_id=excluded.event_id,start_date=excluded.start_date,fingerprint=excluded.fingerprint,synced_at=excluded.synced_at').bind(appointmentId, eventId, start.slice(0, 10), fingerprint, now)
    for (const c of plan.creates) {
      const id = c.eventId ?? crypto.randomUUID(); const e = c.event
      statements.push(env.CALENDAR_DB.prepare(`INSERT INTO calendar_events (workspace_id,id,title,start_at,end_at,is_all_day,calendar_id,description,location,source,revision,created_at,updated_at,department_key) VALUES (?,?,?,?,?,?,?,?,?,'calendar',1,?,?,?)`).bind(workspaceId, id, e.title, e.start, e.end, e.isAllDay ? 1 : 0, e.calendarId, e.description, e.location, now, now, e.departmentKey))
      statements.push(outbox(env, workspaceId, id, 'calendar.event.created', { event: { id, workspaceId, ...e, source: 'calendar', revision: 1, createdAt: now, updatedAt: now } }, now))
      statements.push(mapStatement(c.appointmentId, id, e.start, c.fingerprint))
      statements.push(audit('sync.created', e.departmentKey, id, { title: e.title, changes: ['Added from AccuLynx'], after: after(e) }))
    }
    for (const u of plan.updates) {
      const e = u.event; const revision = u.revision + 1
      // Revision guard: a person's save between the read above and this write wins, and the next run sees it as an edit.
      statements.push(env.CALENDAR_DB.prepare(`UPDATE calendar_events SET title=?,start_at=?,end_at=?,is_all_day=?,calendar_id=?,description=?,location=?,source='calendar',revision=?,updated_at=?,department_key=? WHERE workspace_id=? AND id=? AND revision=? AND updated_at<=?`).bind(e.title, e.start, e.end, e.isAllDay ? 1 : 0, e.calendarId, e.description, e.location, revision, now, e.departmentKey, workspaceId, u.eventId, u.revision, u.row.synced_at ?? now))
      const done = written(u.eventId, revision)
      statements.push(env.CALENDAR_DB.prepare(`INSERT INTO calendar_webhook_outbox (id,workspace_id,event_id,event_type,payload_json,status,attempts,next_attempt_at,created_at,updated_at) SELECT ?,?,?,'calendar.event.updated',?,'pending',0,?,?,? WHERE ${done.sql}`)
        .bind(crypto.randomUUID(), workspaceId, u.eventId, JSON.stringify({ event: { id: u.eventId, workspaceId, ...e, source: 'calendar', revision, updatedAt: now } }), now, now, now, ...done.values))
      statements.push(env.CALENDAR_DB.prepare(`INSERT INTO acculynx_appointments (appointment_id,event_id,start_date,fingerprint,synced_at) SELECT ?,?,?,?,? WHERE ${done.sql} ON CONFLICT(appointment_id) DO UPDATE SET event_id=excluded.event_id,start_date=excluded.start_date,fingerprint=excluded.fingerprint,synced_at=excluded.synced_at`).bind(u.appointmentId, u.eventId, e.start.slice(0, 10), u.fingerprint, now, ...done.values))
      statements.push(audit('sync.updated', e.departmentKey, u.eventId, { title: e.title, changes: ['Updated from AccuLynx'], before: boardCopy(u.row), after: after(e) }, done))
    }
    // A person changed the board copy since the last sync: keep it, log what AccuLynx has now, and stop re-reporting
    // the same AccuLynx version (the fingerprint moves on; synced_at does not, so the board copy stays protected).
    for (const c of plan.conflicts) {
      if (c.kind === 'update') {
        statements.push(audit('event.sync_conflict', c.row.department_key ?? 'general', c.eventId, { title: c.row.title ?? '', changes: ['AccuLynx changed this appointment after it was edited on the board; the board copy was kept.'], before: boardCopy(c.row), after: after(c.event!) }))
        statements.push(env.CALENDAR_DB.prepare('UPDATE acculynx_appointments SET fingerprint=? WHERE appointment_id=?').bind(c.fingerprint!, c.appointmentId))
      } else if (!deletesBlocked) {
        // Gone from AccuLynx but edited here: keep the board copy and let go of it (the sync no longer owns it).
        statements.push(audit('event.sync_conflict', c.row.department_key ?? 'general', c.eventId, { title: c.row.title ?? '', changes: ['AccuLynx removed this appointment after it was edited on the board; the board copy was kept.'], before: boardCopy(c.row) }))
        statements.push(env.CALENDAR_DB.prepare('DELETE FROM acculynx_appointments WHERE appointment_id=?').bind(c.appointmentId))
      }
    }
    if (!deletesBlocked) for (const d of plan.deletes) {
      if (d.revision !== null) {
        statements.push(env.CALENDAR_DB.prepare('DELETE FROM calendar_events WHERE workspace_id=? AND id=?').bind(workspaceId, d.event_id))
        statements.push(outbox(env, workspaceId, d.event_id, 'calendar.event.deleted', { event: { id: d.event_id, workspaceId, revision: d.revision + 1, updatedAt: now } }, now))
        statements.push(audit('sync.deleted', d.department_key ?? 'general', d.event_id, { title: d.title ?? '', changes: ['Removed in AccuLynx'], before: boardCopy(d) }))
      }
      statements.push(env.CALENDAR_DB.prepare('DELETE FROM acculynx_appointments WHERE appointment_id=?').bind(d.appointment_id))
      statements.push(...clearWaiting(env, d.event_id, 'job_canceled', now)) // gone from AccuLynx: nothing waiting may bring it back
    }
    for (let i = 0; i < statements.length; i += 60) await env.CALENDAR_DB.batch(statements.slice(i, i + 60))
    const result = { ok: true, ranAt: now, windows: windows.length, fetched: appointments.size, created: plan.creates.length, updated: plan.updates.length, deleted: deletesBlocked ? 0 : plan.deletes.length, conflicts: plan.conflicts.length, deletesBlocked, backfillCursor: nextCursor.toString(), ...(approval ?? {}) }
    await env.CALENDAR_DB.batch([writeState(env, 'backfill_cursor', nextCursor.toString(), now), writeState(env, 'last_result', JSON.stringify(result), now)])
    console.log(JSON.stringify({ msg: 'acculynx_sync', ...result }))
    return result
  } catch (caught) {
    const result = { ok: false, ranAt: now, error: String(caught).slice(0, 300) }
    await writeState(env, 'last_result', JSON.stringify(result), now).run()
    console.error(JSON.stringify({ msg: 'acculynx_sync_failed', ...result }))
    return result
  }
}

// ---- Approval gate (dispatch/approval.ts) ----
/** Work Orders calls per run; the rest wait for the next run (nothing is written for them, so they come back). */
const MAX_REQUESTS_PER_RUN = 40
type Plan = Awaited<ReturnType<typeof planChanges>>
const crewOf = (description: string) => description.match(/(?:^|\n)Calendar: (.*?) · /u)?.[1] ?? ''

/**
 * Takes production creates, updates and deletes of appointments dated today or later out of the plan and asks Work
 * Orders instead. One request per AccuLynx version: the source reference is the appointment id plus the content
 * fingerprint, and acculynx_requests remembers the answer, so a version seen again (next run, duplicate delivery) is
 * never requested twice. A call Work Orders did not answer is stored as 'failed' and asked again next run.
 * Past appointments (history and backfill) and non-production ones sync as before.
 */
export async function holdProduction(env: Env, plan: Plan, deletesBlocked: boolean, today: string, tz: string, now: string) {
  const requester = { email: `acculynx-sync@${serviceName(env)}.internal`, name: 'AccuLynx sync' }
  const tally = { held: 0, deferred: 0, requestFailures: 0 }; let calls = 0
  // Same production test as the board: an install or repair on a crew that works production jobs counts too, whatever department its calendar maps to.
  const crewWorks = await productionCrews(env)
  const production = (e: Pick<SyncedEvent, 'departmentKey' | 'title' | 'description'>, service: string | null = null, acculynxJobId: string | null = null) => { const s = service ?? guessService(`${e.title}\n${e.description}`); return isProduction({ departmentKey: e.departmentKey, service: s, acculynxJobId, details: e.description }) || crewWorks(s, crewOf(e.description)) }
  const known = (ref: string) => env.CALENDAR_DB.prepare('SELECT status, event_id FROM acculynx_requests WHERE source_ref=?').bind(ref).first<{ status: string; event_id: string }>()
  const record = (ref: string, appointmentId: string, fingerprint: string, eventId: string, outcome: Outcome) => env.CALENDAR_DB.prepare(`INSERT INTO acculynx_requests (source_ref,appointment_id,fingerprint,event_id,request_id,status,attempts,last_error,updated_at) VALUES (?,?,?,?,?,?,1,?,?)
    ON CONFLICT(source_ref) DO UPDATE SET status=excluded.status,request_id=COALESCE(excluded.request_id,acculynx_requests.request_id),attempts=acculynx_requests.attempts+1,last_error=excluded.last_error,updated_at=excluded.updated_at`)
    .bind(ref, appointmentId, fingerprint, eventId, outcome.kind === 'pending' ? outcome.requestId : null, outcome.kind === 'pending' ? 'waiting' : outcome.kind === 'refused' ? 'refused' : outcome.kind === 'apply' ? 'applied' : 'failed', 'message' in outcome ? outcome.message.slice(0, 300) : null, now).run()
  /** true = write it now (not production, or Work Orders said apply); false = it waits (or was refused, or will be asked again). */
  async function ask(ref: string, appointmentId: string, fingerprint: string, eventId: string, existing: boolean, kind: 'book' | 'move' | 'cancel', schedule: Schedule, original: Schedule | null, e: Pick<SyncedEvent, 'title' | 'departmentKey' | 'description'>, event: SyncedEvent | null, acculynxId: string | null) {
    const prior = await known(ref)
    if (prior && prior.status !== 'failed') { if (prior.status !== 'applied') tally.held += 1; return prior.status === 'applied' } // applied before but planned again = the write did not land
    if (calls >= MAX_REQUESTS_PER_RUN) { tally.deferred += 1; return false }
    calls += 1
    const crew = crewOf(e.description); const service = guessService(`${e.title}\n${e.description}`)
    const outcome = await gate(env, {
      source: 'acculynx', sourceRef: ref, requester, kind, eventId: existing ? eventId : null, plannedId: eventId, schedule, crew, service, original: original ? { ...original, crew } : null, reason: 'AccuLynx sync', acculynxId,
      proposal: { view: { title: e.title, departmentKey: e.departmentKey, date: schedule.date, lastDate: lastDateOf(schedule), allDay: schedule.time === null, time: schedule.time ?? 0, minutes: schedule.minutes, assignee: crew, service }, ...(event ? { sync: { appointmentId, fingerprint, sourceRef: ref, event } } : {}) },
    }, now)
    await record(ref, appointmentId, fingerprint, eventId, outcome)
    if (outcome.kind === 'apply') return true
    if (outcome.kind === 'unreachable') tally.requestFailures += 1; else tally.held += 1
    return false
  }
  // AccuLynx moved on (a newer version) or back (it matches the board again): an older request still waiting for that
  // appointment is stale and must never be applied.
  const open = await env.CALENDAR_DB.prepare("SELECT source_ref, appointment_id, fingerprint, event_id, request_id FROM acculynx_requests WHERE status='waiting' AND fingerprint NOT LIKE 'delete:%' LIMIT 500").all<{ source_ref: string; appointment_id: string; fingerprint: string; event_id: string; request_id: string | null }>()
  const stale = open.results.filter((row) => plan.fingerprints.has(row.appointment_id) && plan.fingerprints.get(row.appointment_id) !== row.fingerprint)
  if (stale.length) await env.CALENDAR_DB.batch(stale.flatMap((row) => [
    env.CALENDAR_DB.prepare("UPDATE acculynx_requests SET status='cleared',updated_at=? WHERE source_ref=? AND status='waiting'").bind(now, row.source_ref),
    env.CALENDAR_DB.prepare("UPDATE pending_changes SET status='cleared',cleared_reason='superseded',cleared_at=? WHERE request_id=? AND status='waiting'").bind(now, row.request_id ?? ''),
    logStatement(env, { source: 'acculynx', sourceRef: row.source_ref, eventId: row.event_id, requester: 'AccuLynx sync', result: 'cleared', requestId: row.request_id, message: 'superseded' }, now),
  ]))
  const creates: Plan['creates'] = []
  for (const c of plan.creates) {
    if (c.event.start.slice(0, 10) < today || !production(c.event)) { creates.push(c); continue }
    const ref = `acculynx:${c.appointmentId}:${c.fingerprint}`; const eventId = c.eventId ?? (await known(ref))?.event_id ?? crypto.randomUUID()
    if (await ask(ref, c.appointmentId, c.fingerprint, eventId, false, 'book', spanSchedule(c.event.start, c.event.end, tz), null, c.event, c.event, null)) creates.push({ ...c, eventId })
  }
  const updates: Plan['updates'] = []
  for (const u of plan.updates) {
    const old = { departmentKey: u.row.department_key ?? 'general', title: u.row.title ?? '', description: u.row.description ?? '' }
    const oldProduction = production(old, u.row.own_service ?? null, u.row.own_acculynx_job_id ?? null)
    const future = u.event.start.slice(0, 10) >= today || (u.row.start_at ?? '').slice(0, 10) >= today
    if (!future || !(oldProduction || production(u.event, u.row.own_service ?? null, u.row.own_acculynx_job_id ?? null))) { updates.push(u); continue }
    const original = u.row.start_at && u.row.end_at ? spanSchedule(u.row.start_at, u.row.end_at, tz) : null
    if (await ask(`acculynx:${u.appointmentId}:${u.fingerprint}`, u.appointmentId, u.fingerprint, u.eventId, true, 'move', spanSchedule(u.event.start, u.event.end, tz), original, u.event, u.event, u.row.own_acculynx_job_id ?? null)) updates.push(u)
  }
  const deletes: Plan['deletes'] = []
  if (!deletesBlocked) for (const d of plan.deletes) {
    const old = { departmentKey: d.department_key ?? 'general', title: d.title ?? '', description: d.description ?? '' }
    const held = d.revision !== null && d.start_date >= today && production(old, d.own_service ?? null, d.own_acculynx_job_id ?? null)
    if (!held || !d.start_at || !d.end_at) { deletes.push(d); continue }
    // A cancel is never held: Work Orders logs it and the delete goes ahead; unanswered, it waits for the next run.
    const schedule = spanSchedule(d.start_at, d.end_at, tz)
    if (await ask(`acculynx:${d.appointment_id}:delete:${d.revision}`, d.appointment_id, `delete:${d.revision}`, d.event_id, true, 'cancel', schedule, schedule, old, null, d.own_acculynx_job_id ?? null)) deletes.push(d)
  }
  plan.creates = creates; plan.updates = updates; if (!deletesBlocked) plan.deletes = deletes
  return tally
}

export async function syncStatus(env: Env) {
  if (!syncEnabled(env)) return null
  const value = await readState(env, 'last_result').catch(() => null)
  // /api/health is public: expose only whether the last run worked and when. Counts and errors stay in D1 and the logs.
  const last = value ? JSON.parse(value) as { ok?: boolean; ranAt?: string } : {}
  return { ok: last.ok ?? null, ranAt: last.ranAt ?? null }
}
