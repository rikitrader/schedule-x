/// <reference types="@cloudflare/workers-types" />
// AccuLynx → calendar sync (WCPR only). Runs on its own cron, three times a day. AccuLynx is the source of truth for the
// appointments it owns: new ones are created, changed ones updated, removed ones deleted. Every write also queues a
// CRM outbox row, which the every-minute drain delivers 25 at a time, so a big backfill never bursts the CRM.
import { Temporal } from 'temporal-polyfill'
import type { Env } from './tenant'
import { employeeWorkspace, serviceName, timezone } from './tenant'
import { sha256 } from './util'
import { jobDays } from './dispatch/email-booking'
import { firstRevision } from './dispatch/store'
import { approvalOn, clearWaiting, gate, isProduction, lastDateOf, logStatement, productionCrews, crewRoster, spanSchedule, type Outcome, type Schedule } from './dispatch/approval'
import { clock, guessService, isVisit, shortDate, type Service } from './dispatch/rules'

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

/** jobId: the AccuLynx job the appointment belongs to (leads have one too). Work Orders needs it to find the job. */
export type Appointment = { id: string; jobId?: string | null; title?: string | null; start: string; end: string; allDay?: unknown; location?: string | null; notes?: string | null; eventType?: string | null; calendar: string }
export type SyncedEvent = { title: string; start: string; end: string; isAllDay: boolean; calendarId: 'team'; description: string; location: string; departmentKey: string }
export type OutboxFn = (env: Env, workspaceId: string, eventId: string, eventType: string, payload: unknown, now: string, when?: { sql: string; values: unknown[] }) => D1PreparedStatement
type Window = { from: Temporal.PlainDate; to: Temporal.PlainDate }
/** A mapping row joined to its event as the board has it now (event fields are null when the event is gone). */
type MappingRow = { appointment_id: string; event_id: string; start_date: string; fingerprint: string; revision: number | null; synced_at?: string; updated_at?: string | null; title?: string | null; start_at?: string | null; end_at?: string | null; location?: string | null; department_key?: string | null; description?: string | null; own_service?: string | null; own_acculynx_job_id?: string | null; own_status?: string | null }
/** A person (dispatcher, CRM) changed the event after the sync last wrote it: the sync must not overwrite it. */
export const editedSinceSync = (row: MappingRow) => row.revision !== null && Boolean(row.updated_at && row.synced_at && row.updated_at > row.synced_at)
const boardCopy = (row: MappingRow) => ({ title: row.title ?? '', start: row.start_at ?? '', end: row.end_at ?? '', location: row.location ?? '' })

export const syncEnabled = (env: Env) => Boolean(env.ACCULYNX_API_KEY) && env.ACCULYNX_SYNC === 'true' && Object.keys(departmentMap(env)).length > 0

/** The sync is meant to run here but its key or its calendar list is missing: said out loud, or it would just never run. */
const notConnected = (env: Env) => env.ACCULYNX_SYNC === 'true' && !syncEnabled(env)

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
  const tail = `Calendar: ${a.calendar} · ${a.eventType || 'Untyped'}\nAccuLynx #${a.id}` // the marker must survive truncation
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

/** Entries without a type were stored as "Appointment" until 2026-12-28. The new word alone is no new version, or every old entry
 *  would be written again and sent to the CRM. */
export const versionOf = (event: SyncedEvent) => JSON.stringify({ ...event, description: event.description.replace(/· Untyped(?=\nAccuLynx #)/u, '· Appointment') })

const calendarOf = (row: MappingRow) => /(?:^|\n)Calendar: (.+?) · [^\n]*\nAccuLynx #/u.exec(row.description ?? '')?.[1] ?? ''
/** Pure plan: what to create, update and delete. Deletes only for appointments whose last known date is inside a window that was fully fetched. */
export async function planChanges(appointments: Map<string, Appointment>, mapping: MappingRow[], windows: Window[], tz: string, departments: Record<string, string>, heldBefore: ReadonlySet<string> = new Set()) {
  const byAppointment = new Map(mapping.map((row) => [row.appointment_id, row]))
  const creates: Array<{ appointmentId: string; event: SyncedEvent; fingerprint: string; eventId?: string }> = []
  const updates: Array<{ appointmentId: string; event: SyncedEvent; fingerprint: string; eventId: string; revision: number; row: MappingRow }> = []
  const conflicts: Array<{ kind: 'update' | 'delete'; appointmentId: string; eventId: string; event?: SyncedEvent; fingerprint?: string; row: MappingRow }> = []
  const fingerprints = new Map<string, string>() // every fetched appointment's current version
  const jobIds = new Map([...appointments.values()].map((a) => [a.id, a.jobId ?? null])) // not part of the event, so not of its fingerprint
  const unreadable: Appointment[] = [] // no end time, a broken date: reported, and the others still come in
  for (const a of appointments.values()) {
    let event: SyncedEvent; try { event = toEvent(a, tz, departments) } catch { unreadable.push(a); continue }
    const fingerprint = await sha256(versionOf(event)); const row = byAppointment.get(a.id); fingerprints.set(a.id, fingerprint)
    if (!row) creates.push({ appointmentId: a.id, event, fingerprint })
    else if (row.revision === null) creates.push({ appointmentId: a.id, event, fingerprint, eventId: row.event_id }) // event was deleted in the calendar; AccuLynx still has it
    else if (row.fingerprint !== fingerprint) {
      if (editedSinceSync(row)) conflicts.push({ kind: 'update', appointmentId: a.id, eventId: row.event_id, event, fingerprint, row })
      else updates.push({ appointmentId: a.id, event, fingerprint, eventId: row.event_id, revision: row.revision, row })
    }
  }
  // Many entries gone at once is an AccuLynx hiccup, not a cleared schedule: nothing is removed and they are held by name. A held
  // entry stays until AccuLynx has it again or a person cancels it here; canceling some never decides about the others.
  const all = mapping.filter((row) => inWindows(row.start_date, windows)); const held = new Set(mapping.filter((row) => heldBefore.has(row.appointment_id) && !appointments.has(row.appointment_id)).map((row) => row.appointment_id))
  const judged = all.filter((row) => !held.has(row.appointment_id)); let gone = judged.filter((row) => !appointments.has(row.appointment_id))
  const count = (rows: MappingRow[]) => rows.reduce((n, row) => (row.own_status === 'Canceled' ? n : n.set(calendarOf(row), (n.get(calendarOf(row)) ?? 0) + 1)), new Map<string, number>())
  const had = count(judged); const already = count(all.filter((row) => held.has(row.appointment_id))) // still in trouble: whatever else it loses is held too
  const silent = new Set([...count(gone)].filter(([name, n]) => name && ((n > 5 && n > had.get(name)! / 2) || already.has(name))).map(([name]) => name))
  for (const row of gone) if (silent.has(calendarOf(row))) held.add(row.appointment_id)
  gone = gone.filter((row) => !held.has(row.appointment_id))
  const deletesBlocked = gone.length > 20 && gone.length > judged.length / 2 // the same over all calendars together
  if (deletesBlocked) { for (const row of gone) held.add(row.appointment_id); gone = [] }
  for (const row of gone) if (editedSinceSync(row)) conflicts.push({ kind: 'delete', appointmentId: row.appointment_id, eventId: row.event_id, row })
  return { creates, updates, deletes: gone.filter((row) => !editedSinceSync(row)), conflicts, fingerprints, jobIds, listed: new Set<string>(), held, deletesBlocked, unreadable }
}

export async function runAccuLynxSync(env: Env, outbox: OutboxFn, nowDate = new Date()) {
  if (!syncEnabled(env)) return { skipped: true }
  // One run at a time: two at once would both add the same new visit. The one that is running does the same work.
  const start = new Date().toISOString(); const lease = `${new Date(Date.parse(start) + 10 * 60_000).toISOString()} ${crypto.randomUUID()}`
  const got = await env.CALENDAR_DB.prepare("INSERT INTO acculynx_sync_state (key,value,updated_at) VALUES ('running',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at WHERE acculynx_sync_state.value<?").bind(lease, start, start).run()
  if (!got.meta.changes) return { skipped: true }
  try { return await syncOnce(env, outbox, nowDate) } finally { await env.CALENDAR_DB.prepare("UPDATE acculynx_sync_state SET value='' WHERE key='running' AND value=?").bind(lease).run() }
}
async function syncOnce(env: Env, outbox: OutboxFn, nowDate: Date) {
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
    const mapping = (await env.CALENDAR_DB.prepare('SELECT m.appointment_id, m.event_id, m.start_date, m.fingerprint, m.synced_at, e.revision, e.updated_at, e.title, e.start_at, e.end_at, e.location, e.department_key, e.description, d.service AS own_service, d.acculynx_job_id AS own_acculynx_job_id, d.status AS own_status FROM acculynx_appointments m LEFT JOIN calendar_events e ON e.workspace_id=? AND e.id=m.event_id LEFT JOIN dispatch_jobs d ON d.workspace_id=e.workspace_id AND d.id=e.id AND d.is_request=0').bind(workspaceId).all<MappingRow>()).results
    const heldBefore = (await readState(env, 'held_removals')) ?? '[]'
    const plan = await planChanges(appointments, mapping, windows, tz, departmentMap(env), new Set(JSON.parse(heldBefore) as string[])); const { deletesBlocked } = plan
    // Remembered before anything is written: a run that stops halfway must not judge these again.
    const heldNow = JSON.stringify([...plan.held].sort()); if (heldNow !== heldBefore) await writeState(env, 'held_removals', heldNow, now).run()
    // Approval gate: production appointments from today on become Work Orders requests instead of board writes.
    const approval = approvalOn(env) ? await holdProduction(env, plan, deletesBlocked, today.toString(), tz, now) : null
    if (approval) await listDifferences(env, appointments, mapping, plan, deletesBlocked, today.toString(), tz, now)
    const statements: D1PreparedStatement[] = []; const cuts: number[] = [0]
    // Every sync change is audited with the board copy before and AccuLynx's after; writes after the first run only if it ran.
    const audit = (action: string, department: string, target: string, detail: unknown, when?: { sql: string; values: unknown[] }) => env.CALENDAR_DB.prepare(`INSERT INTO calendar_audit_log (id, actor, action, department_key, target, detail_json, created_at) SELECT ?,?,?,?,?,?,? WHERE ${when?.sql ?? '1=1'}`)
      .bind(crypto.randomUUID(), 'sync:acculynx', action, department, target, JSON.stringify(detail), now, ...(when?.values ?? []))
    const written = (id: string, revision: number) => ({ sql: 'EXISTS (SELECT 1 FROM calendar_events WHERE workspace_id=? AND id=? AND revision=? AND updated_at=?)', values: [workspaceId, id, revision, now] })
    const after = (e: SyncedEvent) => ({ title: e.title, start: e.start, end: e.end, location: e.location })
    const mapStatement = (appointmentId: string, eventId: string, start: string, fingerprint: string) => env.CALENDAR_DB.prepare('INSERT INTO acculynx_appointments (appointment_id,event_id,start_date,fingerprint,synced_at) VALUES (?,?,?,?,?) ON CONFLICT(appointment_id) DO UPDATE SET event_id=excluded.event_id,start_date=excluded.start_date,fingerprint=excluded.fingerprint,synced_at=excluded.synced_at').bind(appointmentId, eventId, start.slice(0, 10), fingerprint, now)
    for (const c of plan.creates) {
      cuts.push(statements.length); const id = c.eventId ?? crypto.randomUUID(); const e = c.event
      statements.push(env.CALENDAR_DB.prepare(`INSERT INTO calendar_events (workspace_id,id,title,start_at,end_at,is_all_day,calendar_id,description,location,source,revision,created_at,updated_at,department_key) VALUES (?,?,?,?,?,?,?,?,?,'calendar',?,?,?,?)`).bind(workspaceId, id, e.title, e.start, e.end, e.isAllDay ? 1 : 0, e.calendarId, e.description, e.location, firstRevision(now), now, now, e.departmentKey))
      statements.push(outbox(env, workspaceId, id, 'calendar.event.created', { event: { id, workspaceId, ...e, source: 'calendar', revision: firstRevision(now), createdAt: now, updatedAt: now } }, now))
      statements.push(mapStatement(c.appointmentId, id, e.start, c.fingerprint))
      statements.push(audit('sync.created', e.departmentKey, id, { title: e.title, changes: ['Added from AccuLynx'], after: after(e) }))
    }
    for (const u of plan.updates) {
      cuts.push(statements.length); const e = u.event; const revision = u.revision + 1
      // Revision guard: a person's save between the read above and this write wins, and the next run sees it as an edit.
      statements.push(env.CALENDAR_DB.prepare(`UPDATE calendar_events SET title=?,start_at=?,end_at=?,is_all_day=?,calendar_id=?,description=?,location=?,source='calendar',revision=?,updated_at=?,department_key=? WHERE workspace_id=? AND id=? AND revision=? AND updated_at<=?`).bind(e.title, e.start, e.end, e.isAllDay ? 1 : 0, e.calendarId, e.description, e.location, revision, now, e.departmentKey, workspaceId, u.eventId, u.revision, u.row.synced_at ?? now))
      const done = written(u.eventId, revision)
      statements.push(env.CALENDAR_DB.prepare(`INSERT INTO calendar_webhook_outbox (id,workspace_id,event_id,event_type,payload_json,status,attempts,next_attempt_at,created_at,updated_at) SELECT ?,?,?,'calendar.event.updated',?,'pending',0,?,?,? WHERE ${done.sql}`)
        .bind(crypto.randomUUID(), workspaceId, u.eventId, JSON.stringify({ event: { id: u.eventId, workspaceId, ...e, source: 'calendar', revision, updatedAt: now } }), now, now, now, ...done.values))
      statements.push(env.CALENDAR_DB.prepare(`INSERT INTO acculynx_appointments (appointment_id,event_id,start_date,fingerprint,synced_at) SELECT ?,?,?,?,? WHERE ${done.sql} ON CONFLICT(appointment_id) DO UPDATE SET event_id=excluded.event_id,start_date=excluded.start_date,fingerprint=excluded.fingerprint,synced_at=excluded.synced_at`).bind(u.appointmentId, u.eventId, e.start.slice(0, 10), u.fingerprint, now, ...done.values))
      // "Confirmed" was a yes to the old day, and a visit canceled here that AccuLynx gives a new day is on again.
      if (u.row.start_at !== e.start) statements.push(env.CALENDAR_DB.prepare(`UPDATE dispatch_jobs SET status='Scheduled',updated_at=? WHERE workspace_id=? AND id=? AND status IN ('Confirmed','Canceled') AND ${done.sql}`).bind(now, workspaceId, u.eventId, ...done.values))
      statements.push(audit('sync.updated', e.departmentKey, u.eventId, { title: e.title, changes: ['Updated from AccuLynx'], before: boardCopy(u.row), after: after(e) }, done))
    }
    // A person changed the board copy since the last sync: keep it, log what AccuLynx has now, and stop re-reporting
    // the same AccuLynx version (the fingerprint moves on; synced_at does not, so the board copy stays protected).
    for (const c of plan.conflicts) {
      cuts.push(statements.length)
      if (c.kind === 'update') {
        statements.push(audit('event.sync_conflict', c.row.department_key ?? 'general', c.eventId, { title: c.row.title ?? '', changes: ['AccuLynx changed this appointment after it was edited on the board; the board copy was kept.'], before: boardCopy(c.row), after: after(c.event!) }))
        statements.push(env.CALENDAR_DB.prepare('UPDATE acculynx_appointments SET fingerprint=?,start_date=? WHERE appointment_id=?').bind(c.fingerprint!, c.event!.start.slice(0, 10), c.appointmentId))
      } else if (!deletesBlocked && !plan.listed.has(c.appointmentId)) {
        // Gone from AccuLynx but edited here: keep the board copy and let go of it (the sync no longer owns it).
        statements.push(audit('event.sync_conflict', c.row.department_key ?? 'general', c.eventId, { title: c.row.title ?? '', changes: ['AccuLynx removed this appointment after it was edited on the board; the board copy was kept.'], before: boardCopy(c.row) }))
        statements.push(env.CALENDAR_DB.prepare('DELETE FROM acculynx_appointments WHERE appointment_id=?').bind(c.appointmentId))
      }
    }
    if (!deletesBlocked) for (const d of plan.deletes) {
      cuts.push(statements.length)
      if (d.revision !== null) {
        // Saved by a person since it was read: nothing goes, and the next run sees it as edited here.
        const same = { sql: 'EXISTS (SELECT 1 FROM calendar_events WHERE workspace_id=? AND id=? AND revision=? AND updated_at IS ?)', values: [workspaceId, d.event_id, d.revision, d.updated_at ?? null] }
        statements.push(outbox(env, workspaceId, d.event_id, 'calendar.event.deleted', { event: { id: d.event_id, workspaceId, revision: d.revision + 1, updatedAt: now } }, now, same))
        statements.push(audit('sync.deleted', d.department_key ?? 'general', d.event_id, { title: d.title ?? '', changes: ['Removed in AccuLynx'], before: boardCopy(d) }, same))
        statements.push(env.CALENDAR_DB.prepare(`DELETE FROM acculynx_appointments WHERE appointment_id=? AND ${same.sql}`).bind(d.appointment_id, ...same.values))
        statements.push(...clearWaiting(env, d.event_id, 'job_canceled', now, null, same)) // gone from AccuLynx: nothing waiting may bring it back
        statements.push(env.CALENDAR_DB.prepare(`DELETE FROM calendar_events WHERE workspace_id=? AND id=? AND ${same.sql}`).bind(workspaceId, d.event_id, ...same.values)) // last: the lines above ask whether it is still there
        continue
      }
      statements.push(env.CALENDAR_DB.prepare('DELETE FROM acculynx_appointments WHERE appointment_id=?').bind(d.appointment_id))
      statements.push(...clearWaiting(env, d.event_id, 'job_canceled', now)) // gone from AccuLynx: nothing waiting may bring it back
    }
    // About 60 a batch, never splitting one entry: half an entry written would look edited by hand at the next run.
    cuts.push(statements.length)
    for (let from = 0, i = 1; i < cuts.length; i += 1) if (i === cuts.length - 1 || cuts[i + 1] - from > 60) { if (cuts[i] > from) await env.CALENDAR_DB.batch(statements.slice(from, cuts[i])); from = cuts[i] }
    const result = { ok: true, ranAt: now, unmapped: unmappedCalendars(appointments, departmentMap(env), today.toString(), tz), windows: windows.length, fetched: appointments.size, created: plan.creates.length, updated: plan.updates.length, deleted: deletesBlocked ? 0 : plan.deletes.length, conflicts: plan.conflicts.length, deletesBlocked, backfillCursor: nextCursor.toString(), ...(approval ?? {}) }
    await env.CALENDAR_DB.batch([writeState(env, 'backfill_cursor', nextCursor.toString(), now), writeState(env, 'last_result', JSON.stringify(result), now)])
    console.log(JSON.stringify({ msg: 'acculynx_sync', ...result }))
    return result
  } catch (caught) {
    // Who still waits their turn is kept, or catchUp would stop until the next daily sync; so are the last good run and what it listed.
    const { waitingTurn = 0, requestFailures = 0, deferred, unmapped, ...before } = JSON.parse((await readState(env, 'last_result').catch(() => null)) ?? '{}') as LastResult
    const result = { ok: false, ranAt: now, okAt: lastGood(before), error: String(caught).slice(0, 300), waitingTurn, requestFailures, deferred, unmapped }
    await writeState(env, 'last_result', JSON.stringify(result), now).run()
    console.error(JSON.stringify({ msg: 'acculynx_sync_failed', ...result }))
    return result
  }
}

type LastResult = { ok?: boolean; ranAt?: string; okAt?: string | null; waitingTurn?: number; requestFailures?: number; deferred?: number; unmapped?: Array<{ name: string; entries: number }> }
const lastGood = (last: LastResult) => (last.ok === false ? last.okAt : last.ranAt) ?? null
/** The longest gap between two daily syncs is 13 hours. A run that was stopped halfway writes no result, so the clock has to tell. */
const LATE_MS = 15 * 3_600_000
const behind = (last: LastResult) => last.ok === false || Date.now() - Date.parse(lastGood(last) ?? '') > LATE_MS

/** AccuLynx calendars with entries from today on that nobody gave a department (new, or renamed): their entries went to General. */
function unmappedCalendars(appointments: Map<string, Appointment>, departments: Record<string, string>, today: string, tz: string) {
  const found = new Map<string, number>()
  for (const a of appointments.values()) {
    if (a.calendar === COMPANY_CALENDAR || Object.hasOwn(departments, a.calendar)) continue
    try { const e = toEvent(a, tz, departments); if (lastDateOf(spanSchedule(e.start, e.end, tz)) >= today) found.set(a.calendar, (found.get(a.calendar) ?? 0) + 1) } catch { /* listed as unreadable */ }
  }
  return [...found].map(([name, entries]) => ({ name, entries }))
}

/** Every few minutes: a sync that failed is tried again, and entries the last sync did not get to ask about are asked now, not at the next of the three daily syncs. */
export async function catchUp(env: Env, outbox: OutboxFn, now = new Date()) {
  if (!syncEnabled(env)) return { skipped: true }
  const last = JSON.parse((await readState(env, 'last_result')) ?? '{}') as LastResult
  if (last.waitingTurn && last.ok !== false) return runAccuLynxSync(env, outbox, now)
  // The whole run failed, or only entries that failed are left: ask again after 5, 10, 20 ... minutes, at most 4 hours, so one that always fails does not run all day.
  const tries = Number(await readState(env, 'catch_up_tries')) || 0
  if (!last.requestFailures && last.ok !== false) { if (tries) await writeState(env, 'catch_up_tries', '0', now.toISOString()).run(); return { skipped: true } }
  if (now.getTime() < Date.parse(last.ranAt ?? '') + Math.min(5 * 2 ** tries, 240) * 60_000 - 60_000) return { skipped: true }
  await writeState(env, 'catch_up_tries', String(Math.min(tries + 1, 10)), now.toISOString()).run()
  return runAccuLynxSync(env, outbox, now)
}

// ---- Approval gate (dispatch/approval.ts) ----
/** Work Orders calls per run. Cloudflare allows 32 Worker calls per request over the whole chain and one question takes up to 9;
 *  the rest wait a few minutes for catchUp (nothing is written for them, so they come back). */
const MAX_REQUESTS_PER_RUN = 2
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
  const tally = { held: 0, deferred: 0, refused: 0, requestFailures: 0, waitingTurn: 0 }; let calls = 0
  // Same production test as the board: an install or repair on a crew that works production jobs counts too, whatever department its calendar maps to.
  const crewWorks = await productionCrews(env); const roster = await crewRoster(env)
  const visitNotes = (e: Pick<SyncedEvent, 'title' | 'description'>) => guessService(`${e.title}\n${e.description.slice(0, e.description.lastIndexOf('Calendar: '))}`)
  // A visit is an entry on a person's calendar. On a crew's own calendar the notes count too, whatever type AccuLynx gave it.
  const crewVisit = (e: Pick<SyncedEvent, 'description'>) => isVisit(e.description) && Boolean(roster?.(crewOf(e.description)))
  /** One answer for both questions: does it need approval, and what do we ask approval for. */
  const serviceFor = (e: Pick<SyncedEvent, 'title' | 'description'>, own: string | null): Service => (own as Service | null) ?? (crewVisit(e) ? visitNotes(e) : guessService(`${e.title}\n${e.description}`))
  const production = (e: Pick<SyncedEvent, 'departmentKey' | 'title' | 'description'>, own: string | null = null, acculynxJobId: string | null = null) => {
    const s = serviceFor(e, own); if (!own && crewVisit(e) && isProduction({ departmentKey: 'operations', service: s })) return true
    return isProduction({ departmentKey: e.departmentKey, service: s, serviceGuessed: !own, acculynxJobId, details: e.description, assignee: own ? crewOf(e.description) : null }) || crewWorks(s, crewOf(e.description))
  }
  /** The crew app did not answer, so nobody can say whether this visit is on a crew's calendar: it waits, listed on the board. */
  const unsure = (e: Pick<SyncedEvent, 'title' | 'description'>, own: string | null = null) => !roster && !own && isVisit(e.description) && isProduction({ departmentKey: 'operations', service: visitNotes(e) })
  async function defer(ref: string, kind: string, eventId: string, schedule: Schedule, e: Pick<SyncedEvent, 'title' | 'departmentKey'>, message: string) {
    tally.deferred += 1
    if (tally.deferred <= 50) await logStatement(env, { source: 'acculynx', sourceRef: ref, kind, eventId, requester: 'AccuLynx sync', proposed: { ...schedule, title: e.title, departmentKey: e.departmentKey }, result: 'deferred', message }, now).run()
  }
  /** The reference to ask under. A version that was applied, or lost its request to a newer one, and is now AccuLynx's
   *  current one again is a new question; one Work Orders rejected or somebody canceled is not. null = a person's newer
   *  change to this entry is waiting or was approved, and that one stands. */
  async function refFor(base: string, eventId: string): Promise<string | null> {
    const asked = Number((await env.CALENDAR_DB.prepare('SELECT COUNT(*) AS n FROM acculynx_requests WHERE source_ref=? OR (source_ref>=? AND source_ref<?)').bind(base, `${base}:again`, `${base}:again:`).first<{ n: number }>())?.n ?? 0)
    if (!asked) return base
    const last = asked > 1 ? `${base}:again${asked - 1}` : base
    const row = await env.CALENDAR_DB.prepare('SELECT r.status, p.cleared_reason FROM acculynx_requests r LEFT JOIN pending_changes p ON p.request_id=r.request_id WHERE r.source_ref=?').bind(last).first<{ status: string; cleared_reason: string | null }>()
    const lost = row?.status === 'cleared' && (row.cleared_reason === 'replaced' || row.cleared_reason === 'superseded')
    if (row?.status !== 'applied' && !lost) return last
    if (row?.cleared_reason === 'replaced') {
      const newest = await env.CALENDAR_DB.prepare('SELECT source, status FROM pending_changes WHERE COALESCE(event_id,planned_id)=? ORDER BY created_at DESC, rowid DESC LIMIT 1').bind(eventId).first<{ source: string; status: string }>()
      if (newest && newest.source !== 'acculynx' && newest.status !== 'cleared') return null
    }
    return `${base}:again${asked}`
  }
  const known = (ref: string) => env.CALENDAR_DB.prepare('SELECT status, event_id FROM acculynx_requests WHERE source_ref=?').bind(ref).first<{ status: string; event_id: string }>()
  const record = (ref: string, appointmentId: string, fingerprint: string, eventId: string, outcome: Outcome) => env.CALENDAR_DB.prepare(`INSERT INTO acculynx_requests (source_ref,appointment_id,fingerprint,event_id,request_id,status,attempts,last_error,updated_at) VALUES (?,?,?,?,?,?,1,?,?)
    ON CONFLICT(source_ref) DO UPDATE SET status=excluded.status,request_id=COALESCE(excluded.request_id,acculynx_requests.request_id),attempts=acculynx_requests.attempts+1,last_error=excluded.last_error,updated_at=excluded.updated_at`)
    .bind(ref, appointmentId, fingerprint, eventId, outcome.kind === 'pending' ? outcome.requestId : null, outcome.kind === 'pending' ? 'waiting' : outcome.kind === 'refused' ? 'refused' : outcome.kind === 'apply' ? 'applied' : 'failed', 'message' in outcome ? outcome.message.slice(0, 300) : null, now).run()
  /** true = write it now (not production, or Work Orders said apply); false = it waits (or was refused, or will be asked again). */
  async function ask(base: string, appointmentId: string, fingerprint: string, eventId: string, existing: boolean, kind: 'book' | 'move' | 'cancel', schedule: Schedule, original: Schedule | null, e: Pick<SyncedEvent, 'title' | 'departmentKey' | 'description'>, event: SyncedEvent | null, acculynxId: string | null, own: string | null = null) {
    const ref = await refFor(base, eventId); if (!ref) { tally.held += 1; return false }
    const prior = await known(ref)
    // A refusal is asked again too: the job may reach Work Orders later, or the entry gets a working day or a crew.
    if (prior && prior.status !== 'failed' && prior.status !== 'refused') { if (prior.status !== 'applied') tally.held += 1; return prior.status === 'applied' } // applied before but planned again = the write did not land
    if (calls >= MAX_REQUESTS_PER_RUN) { if (!prior) tally.waitingTurn += 1; else if (prior.status === 'failed') tally.requestFailures += 1; await defer(ref, kind, eventId, schedule, e, prior?.status === 'refused' ? 'Work Orders refused it before. Asked again at a later sync.' : kind === 'cancel' ? 'Gone from AccuLynx. Being taken off here, a few minutes.' : 'Waiting its turn to be sent for approval, a few minutes.'); return false }
    calls += 1
    const crew = crewOf(e.description); const service = serviceFor(e, own)
    const outcome = await gate(env, {
      source: 'acculynx', sourceRef: ref, requester, kind, eventId: existing ? eventId : null, plannedId: eventId, schedule, crew, service, original: original ? { ...original, crew } : null, reason: 'AccuLynx sync', acculynxId,
      proposal: { view: { title: e.title, departmentKey: e.departmentKey, date: schedule.date, lastDate: lastDateOf(schedule), allDay: schedule.time === null, time: schedule.time ?? 0, minutes: schedule.minutes, assignee: crew, service }, ...(event ? { sync: { appointmentId, fingerprint, sourceRef: ref, event, jobId: acculynxId } } : {}) },
    }, now)
    await record(ref, appointmentId, fingerprint, eventId, outcome)
    if (outcome.kind === 'apply') return true
    if (outcome.kind === 'unreachable') tally.requestFailures += 1; else if (outcome.kind === 'refused') tally.refused += 1; else tally.held += 1
    return false
  }
  // AccuLynx moved on (a newer version) or back (it matches the board again): an older request still waiting for that
  // appointment is stale and must never be applied. So is one for an entry AccuLynx dropped (even while its removal is refused
  // or waits) or whose times it can no longer tell.
  const left = new Set([...plan.unreadable.map((a) => a.id), ...(deletesBlocked ? [] : plan.deletes.map((d) => d.appointment_id))])
  const open = await env.CALENDAR_DB.prepare("SELECT source_ref, appointment_id, fingerprint, event_id, request_id FROM acculynx_requests WHERE status='waiting' AND fingerprint NOT LIKE 'delete:%' LIMIT 500").all<{ source_ref: string; appointment_id: string; fingerprint: string; event_id: string; request_id: string | null }>()
  const stale = open.results.filter((row) => left.has(row.appointment_id) || (plan.fingerprints.has(row.appointment_id) && plan.fingerprints.get(row.appointment_id) !== row.fingerprint))
  if (stale.length) await env.CALENDAR_DB.batch(stale.flatMap((row) => [
    env.CALENDAR_DB.prepare("UPDATE acculynx_requests SET status='cleared',updated_at=? WHERE source_ref=? AND status='waiting'").bind(now, row.source_ref),
    env.CALENDAR_DB.prepare("UPDATE pending_changes SET status='cleared',cleared_reason='superseded',cleared_at=? WHERE request_id=? AND status='waiting'").bind(now, row.request_id ?? ''),
    logStatement(env, { source: 'acculynx', sourceRef: row.source_ref, eventId: row.event_id, requester: 'AccuLynx sync', result: 'cleared', requestId: row.request_id, message: 'superseded' }, now),
  ]))
  const deletes: Plan['deletes'] = []; const cancels: Plan['deletes'] = []
  if (!deletesBlocked) for (const d of plan.deletes) {
    const old = { departmentKey: d.department_key ?? 'general', title: d.title ?? '', description: d.description ?? '' }
    const ahead = d.revision !== null && d.own_status !== 'Canceled' && lastDay(d, tz) >= today
    if (ahead && d.start_at && d.end_at && unsure(old, d.own_service ?? null)) { await defer(`acculynx:${d.appointment_id}:delete:${d.revision}`, 'cancel', d.event_id, spanSchedule(d.start_at, d.end_at, tz), old, 'Gone from AccuLynx, but the Crew app did not answer. Trying again at the next sync.'); continue }
    if (!ahead || !d.start_at || !d.end_at || !production(old, d.own_service ?? null, d.own_acculynx_job_id ?? null)) deletes.push(d); else cancels.push(d)
  }
  async function cancel(d: Plan['deletes'][number]) {
    const old = { departmentKey: d.department_key ?? 'general', title: d.title ?? '', description: d.description ?? '' }; const schedule = spanSchedule(d.start_at!, d.end_at!, tz)
    if (await ask(`acculynx:${d.appointment_id}:delete:${d.revision}`, d.appointment_id, `delete:${d.revision}`, d.event_id, true, 'cancel', schedule, schedule, old, null, d.own_acculynx_job_id ?? null, d.own_service ?? null)) {
      deletes.push(d)
      // If AccuLynx puts the entry back, its versions are new questions: this cancel withdrew them, nobody said no.
      await env.CALENDAR_DB.batch([
        env.CALENDAR_DB.prepare("UPDATE pending_changes SET status='cleared',cleared_reason='superseded',cleared_at=? WHERE status='waiting' AND request_id IN (SELECT request_id FROM acculynx_requests WHERE appointment_id=?)").bind(now, d.appointment_id),
        env.CALENDAR_DB.prepare("UPDATE acculynx_requests SET status='cleared',updated_at=? WHERE status='waiting' AND appointment_id=?").bind(now, d.appointment_id),
      ])
      await env.CALENDAR_DB.prepare("UPDATE pending_changes SET cleared_reason='superseded' WHERE status='cleared' AND cleared_reason IN ('withdrawn','job_canceled') AND request_id IN (SELECT request_id FROM acculynx_requests WHERE appointment_id=?)").bind(d.appointment_id).run()
    }
  }
  const refused = new Map((await env.CALENDAR_DB.prepare("SELECT appointment_id, fingerprint, updated_at FROM acculynx_requests WHERE status IN ('refused','failed')").all<{ appointment_id: string; fingerprint: string; updated_at: string }>()).results.map((row) => [`${row.appointment_id}:${row.fingerprint}`, row.updated_at]))
  const unanswered = new Set((await env.CALENDAR_DB.prepare("SELECT appointment_id, fingerprint FROM acculynx_requests GROUP BY appointment_id, fingerprint HAVING MAX(status='applied')=0").all<{ appointment_id: string; fingerprint: string }>()).results.map((row) => `${row.appointment_id}:${row.fingerprint}`))
  // Somebody edited the board copy and AccuLynx now has another day. The board keeps its own text; the day is a change like
  // any other: approval for crew work, taken over for a visit. The same day as the board, or no new day: nothing to ask.
  const kept: Plan['conflicts'] = []
  for (const c of plan.conflicts) {
    const e = c.event; const row = c.row
    if (c.kind !== 'update' || !e || !row.start_at || !row.end_at) { kept.push(c); continue }
    const to = spanSchedule(e.start, e.end, tz); const off = row.own_status === 'Canceled'
    if (to.date === row.start_date || lastDateOf(to) < today || (!off && sameDays(to, spanSchedule(row.start_at, row.end_at, tz)))) { kept.push(c); continue }
    plan.updates.push({ appointmentId: c.appointmentId, event: { ...e, title: row.title || e.title, location: row.location || e.location }, fingerprint: c.fingerprint!, eventId: c.eventId, revision: row.revision!, row: { ...row, synced_at: row.updated_at ?? row.synced_at } })
  }
  plan.conflicts = kept
  // Gone from AccuLynx: a day it asked for before is no question any more.
  if (!deletesBlocked) for (const c of kept) if (c.kind === 'delete') await env.CALENDAR_DB.batch([
    env.CALENDAR_DB.prepare("UPDATE pending_changes SET status='cleared',cleared_reason='superseded',cleared_at=? WHERE status='waiting' AND request_id IN (SELECT request_id FROM acculynx_requests WHERE appointment_id=? AND status='waiting')").bind(now, c.appointmentId),
    env.CALENDAR_DB.prepare("UPDATE acculynx_requests SET status='cleared',updated_at=? WHERE status='waiting' AND appointment_id=?").bind(now, c.appointmentId),
  ])
  // Everything to ask in one line: never tried first (cancels before the rest, they free the crew), then the refused and unanswered
  // ones, longest ago first; the nearest day first. So a question refused every time cannot keep a new one from being asked.
  const turn = (x: { appointmentId: string; fingerprint: string }) => refused.get(`${x.appointmentId}:${x.fingerprint}`) ?? ''
  const line = [...cancels.map((d) => ({ turn: turn({ appointmentId: d.appointment_id, fingerprint: `delete:${d.revision}` }), day: d.start_at!, d, u: null, c: null })), ...plan.updates.map((u) => ({ turn: turn(u), day: u.event.start, d: null, u, c: null })), ...plan.creates.map((c) => ({ turn: turn(c), day: c.event.start, d: null, u: null, c }))]
    .sort((a, b) => (a.turn < b.turn ? -1 : a.turn > b.turn ? 1 : Number(!a.d) - Number(!b.d) || a.day.localeCompare(b.day)))
  const updates: Plan['updates'] = []; const creates: Plan['creates'] = []
  for (const { d, u, c } of line) {
    if (d) await cancel(d)
    else if (u) {
      const old = { departmentKey: u.row.department_key ?? 'general', title: u.row.title ?? '', description: u.row.description ?? '' }; const own = u.row.own_service ?? null
      const ref = `acculynx:${u.appointmentId}:${u.fingerprint}`; const to = spanSchedule(u.event.start, u.event.end, tz); const future = lastDateOf(to) >= today || lastDay(u.row, tz) >= today
      if (future && unsure(u.event, own)) { await defer(ref, 'move', u.eventId, to, u.event, 'The Crew app did not answer. Trying again at the next sync.'); continue }
      const crewWork = production(old, own, u.row.own_acculynx_job_id ?? null) || production(u.event, own, u.row.own_acculynx_job_id ?? null)
      if (!future && crewWork && unanswered.has(`${u.appointmentId}:${u.fingerprint}`)) continue // nobody approved it and its day passed: it did not happen
      if (!future || !crewWork) { updates.push(u); continue }
      const off = u.row.own_status === 'Canceled'; const original = !off && u.row.start_at && u.row.end_at ? spanSchedule(u.row.start_at, u.row.end_at, tz) : null
      if (await ask(ref, u.appointmentId, u.fingerprint, u.eventId, true, off ? 'book' : 'move', to, original, u.event, u.event, u.row.own_acculynx_job_id ?? plan.jobIds.get(u.appointmentId) ?? null, own)) updates.push(u)
    } else if (c) {
      const ref = `acculynx:${c.appointmentId}:${c.fingerprint}`; const schedule = spanSchedule(c.event.start, c.event.end, tz); const future = lastDateOf(schedule) >= today
      if (!future && unanswered.has(`${c.appointmentId}:${c.fingerprint}`) && production(c.event)) continue
      if (!future || !(production(c.event) || unsure(c.event))) { creates.push(c); continue }
      const eventId = c.eventId ?? (await known(ref))?.event_id ?? crypto.randomUUID()
      if (unsure(c.event)) { await defer(ref, 'book', eventId, schedule, c.event, 'The Crew app did not answer. Trying again at the next sync.'); continue }
      const job = plan.jobIds.get(c.appointmentId)
      if (job && await alreadyHere(env, job, schedule, crewOf(c.event.description))) continue // somebody entered it on this calendar
      if (await ask(ref, c.appointmentId, c.fingerprint, eventId, false, 'book', schedule, null, c.event, c.event, plan.jobIds.get(c.appointmentId) ?? null)) creates.push({ ...c, eventId })
    }
  }
  plan.creates = creates; plan.updates = updates; if (!deletesBlocked) plan.deletes = deletes
  return tally
}

/** The calendar has this job with the same crew on every one of these days: AccuLynx says nothing new. */
async function alreadyHere(env: Env, acculynxId: string, s: Schedule, crew: string) {
  const entries = (await jobDays(env, acculynxId, s.date, lastDateOf(s))).filter((e) => !crew || e.assignee.trim().toLowerCase() === crew.trim().toLowerCase())
  for (let d = s.date; d <= lastDateOf(s); d = Temporal.PlainDate.from(d).add({ days: 1 }).toString()) if (!entries.some((e) => e.date <= d && e.lastDate >= d)) return false
  return true
}

const lastDay = (row: Pick<MappingRow, 'start_at' | 'end_at' | 'start_date'>, tz: string) => (row.start_at && row.end_at ? lastDateOf(spanSchedule(row.start_at, row.end_at, tz)) : row.start_date)
const sameDays = (a: Schedule, b: Schedule) => a.date === b.date && lastDateOf(a) === lastDateOf(b)
const MAX_LISTED = 40
/** What AccuLynx and this calendar disagree about after this run, for the banner on the board: another day, an entry AccuLynx
 *  no longer has, a mass removal that was not applied, and how many entries still wait for a next run. */
async function listDifferences(env: Env, appointments: Map<string, Appointment>, mapping: MappingRow[], plan: Plan, deletesBlocked: boolean, today: string, tz: string, now: string) {
  const lines: Array<{ date: string; title: string; departmentKey: string; message: string }> = []; const fixed = new Set([...plan.updates.map((u) => u.appointmentId), ...plan.deletes.map((d) => d.appointment_id)])
  const waiting = new Set((await env.CALENDAR_DB.prepare("SELECT appointment_id FROM acculynx_requests WHERE status='waiting'").all<{ appointment_id: string }>()).results.map((row) => row.appointment_id))
  const told = new Set((await env.CALENDAR_DB.prepare("SELECT event_id FROM schedule_write_log WHERE created_at=? AND source='acculynx' AND result IN ('refused','unreachable','deferred')").bind(now).all<{ event_id: string | null }>()).results.map((row) => row.event_id))
  const text = (s: Schedule) => `${shortDate(s.date)}${lastDateOf(s) > s.date ? ` to ${shortDate(lastDateOf(s))}` : ''}`
  for (const row of mapping) {
    if (!row.start_at || !row.end_at || fixed.has(row.appointment_id) || waiting.has(row.appointment_id) || told.has(row.event_id)) continue
    const here = spanSchedule(row.start_at, row.end_at, tz); const a = appointments.get(row.appointment_id); const off = row.own_status === 'Canceled'; const title = row.title || 'AccuLynx entry'; const departmentKey = row.department_key ?? 'general'
    if (!a) {
      if (off || deletesBlocked || !editedSinceSync(row) || lastDateOf(here) < today || !plan.conflicts.some((c) => c.appointmentId === row.appointment_id)) continue
      plan.listed.add(row.appointment_id); lines.push({ date: here.date, title, departmentKey, message: `AccuLynx no longer has it, this calendar says ${text(here)}. Cancel it here if it is off.` }); continue
    }
    if (plan.unreadable.includes(a)) continue // listed below
    const e = toEvent(a, tz, departmentMap(env)); const there = spanSchedule(e.start, e.end, tz)
    if (off || sameDays(there, here) || (lastDateOf(there) < today && lastDateOf(here) < today)) continue
    lines.push({ date: here.date, title, departmentKey, message: `AccuLynx says ${text(there)}, this calendar says ${text(here)}. This calendar's day counts until a change is approved.` })
  }
  lines.sort((a, b) => a.date.localeCompare(b.date))
  const more = lines.splice(MAX_LISTED).length
  if (more) lines.push({ date: today, title: `${more} more`, departmentKey: 'operations', message: 'have another day in AccuLynx than here.' })
  const heldHere = mapping.filter((row) => plan.held.has(row.appointment_id) && row.start_at && row.end_at && row.own_status !== 'Canceled' && lastDay(row, tz) >= today).reduce((n, row) => n.set(calendarOf(row), (n.get(calendarOf(row)) ?? 0) + 1), new Map<string, number>())
  for (const [name, n] of heldHere) lines.push({ date: today, title: `${name || 'AccuLynx'}: ${n} ${n === 1 ? 'entry' : 'entries'}`, departmentKey: 'operations', message: 'gone from AccuLynx all at once, so nothing was removed here. Check AccuLynx; cancel here each one that is really off. The others stay.' })
  for (const a of plan.unreadable.slice(0, 20)) lines.push({ date: /^\d{4}-\d\d-\d\d/u.exec(String(a.start))?.[0] ?? today, title: a.title || 'AccuLynx appointment', departmentKey: 'operations', message: 'has no usable start or end time in AccuLynx, so it was not read. Fix its times there.' })
  if (lines.length) await env.CALENDAR_DB.batch(lines.map((l) => logStatement(env, { source: 'acculynx', kind: 'differs', requester: 'AccuLynx sync', proposed: { date: l.date, title: l.title, departmentKey: l.departmentKey }, result: 'differs', message: l.message }, now)))
}

export type SyncNote = { date: string; title: string; departmentKey: string; message: string; /** A sentence about the sync itself, not about one job. An empty department is for everybody. */ status?: true }
export const syncNote = (message: string, departmentKey = ''): SyncNote => ({ date: '', title: '', departmentKey, message, status: true })
/** What the board says about the sync: it stopped, a calendar nobody placed, and the production entries the last good run could not
 *  put on the board or send for approval, so nobody has to notice they are missing. */
export async function missedByLastSync(env: Env): Promise<SyncNote[]> {
  if (notConnected(env)) return [syncNote('AccuLynx is not connected, so nothing new comes in from it. Tell an administrator.')]
  const value = syncEnabled(env) ? await readState(env, 'last_result') : null
  const last = value ? JSON.parse(value) as LastResult : null; if (!last?.ranAt) return []
  const good = lastGood(last); const list: SyncNote[] = []
  if (behind(last)) {
    const at = good ? Temporal.Instant.from(good).toZonedDateTimeISO(timezone(env)) : null
    list.push(syncNote(`AccuLynx has not come in ${at ? `since ${shortDate(at.toPlainDate().toString())}, ${clock(at.hour * 60 + at.minute)}` : 'yet'}. The calendar keeps trying by itself. Until then, look in AccuLynx for new dates.`))
  }
  if (last.unmapped?.length) list.push(syncNote(`These AccuLynx calendars are new or were renamed, so their entries went to General: ${last.unmapped.map((c) => `${c.name} (${c.entries})`).join(', ')}. Tell an administrator which department they belong to.`, 'operations'))
  if (!good) return list
  const rows = await env.CALENDAR_DB.prepare("SELECT proposed_json, message FROM schedule_write_log WHERE created_at=? AND source='acculynx' AND result IN ('refused','unreachable','deferred','differs') ORDER BY json_extract(proposed_json,'$.date') LIMIT 120").bind(good).all<{ proposed_json: string; message: string | null }>()
  const over = (last.deferred ?? 0) - 50 // only the first 50 are logged one by one
  const entries = rows.results.map((row): SyncNote => { const p = JSON.parse(row.proposed_json) as { date: string; title?: string; departmentKey?: string }; return { date: p.date, title: p.title ?? 'AccuLynx entry', departmentKey: p.departmentKey ?? 'operations', message: row.message ?? '' } }).sort((a, b) => a.date.localeCompare(b.date))
  if (over > 0) entries.push({ date: good.slice(0, 10), title: `${over} more`, departmentKey: 'operations', message: 'are waiting their turn, a few minutes.' })
  return [...list, ...entries]
}

export async function syncStatus(env: Env) {
  if (notConnected(env)) return { ok: false, ranAt: null, connected: false }
  if (!syncEnabled(env)) return null
  const value = await readState(env, 'last_result').catch(() => null)
  // /api/health is public: expose only whether the last run worked and when. Counts and errors stay in D1 and the logs.
  const last = value ? JSON.parse(value) as LastResult : {}
  return { ok: last.ranAt ? !behind(last) && (last.ok ?? null) : null, ranAt: last.ranAt ?? null }
}
