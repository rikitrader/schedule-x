import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker, { DispatchRpc } from '../worker'
import type { Env } from '../tenant'
import { __resetHubCache } from '../hub'
import { runAccuLynxSync, type OutboxFn } from '../acculynx-sync'
import { calendarSchema, createD1 } from '../test/d1'
import { sha256 } from '../util'
import { isProduction, type ScheduleRequest } from './approval'

const seeds = import.meta.glob('../../seeds/*.sql', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
const ORIGIN = 'https://calendar.example'; const WS = 'workspace-test-1'; const SECRET = 'calendar-sync-secret-that-is-at-least-32-bytes'
const LEVELS: Record<string, { level: number; departments: string[] }> = { owner: { level: 1, departments: [] }, office: { level: 3, departments: ['operations', 'sales'] } }
type TestEnv = Env & { CALENDAR_DB: ReturnType<typeof createD1> }
const ctx = { waitUntil: (promise: Promise<unknown>) => void promise.catch(() => undefined) } as unknown as ExecutionContext
const READY = { ok: true, needsMaterial: true, reasons: [], earliest: null, exception: null, workOrders: ['WO-1'] }

/** Work Orders stand-in: one request id per source reference (as the real one), cancels applied at once. */
function workOrders(answer?: (r: ScheduleRequest) => unknown) {
  const ids = new Map<string, string>()
  const requestSchedule = vi.fn(async (r: ScheduleRequest) => {
    if (answer) return answer(r)
    if (r.kind === 'cancel') return { id: null, status: 'applied_immediately', message: 'Logged.' }
    if (!ids.has(r.sourceRef)) ids.set(r.sourceRef, `CR-${String(ids.size + 101).padStart(6, '0')}`)
    return { id: ids.get(r.sourceRef), status: 'waiting', message: 'Waiting for approval.' }
  })
  return { readiness: vi.fn(async () => READY), requestSchedule }
}
function makeEnv(extra: Record<string, unknown> = {}) {
  const db = createD1(...calendarSchema, seeds['../../seeds/wcpr.sql'])
  db.raw.prepare("INSERT INTO calendar_workspaces (id,name,source,created_at,updated_at) VALUES (?,'WCPR','crm','2026-01-01','2026-01-01')").run(WS)
  return { CALENDAR_DB: db, AUTH_MODE: 'employee', BRAND_KIT: 'wcpr', WORKSPACE_ID: WS, LOCALE: 'en', TIMEZONE: 'America/Los_Angeles', BRAND_NAME: 'WCPR', HUB_PROJECT: 'wcpr', HUB_LOGIN_URL: 'https://hub.example/login', CALENDAR_SYNC_SECRET: SECRET, SCHEDULE_APPROVAL: 'on', WORKORDERS: workOrders(),
    HUB: { verify: async (cookie: string) => { const name = cookie.split('=')[1]; const user = LEVELS[name]; return user ? { ok: true, project: 'wcpr', sessionId: name, userId: name, email: `${name}@example.com`, name, allowed: true, levelName: '', ...user } : { ok: false, project: 'wcpr', reason: 'no_session' } }, sessionActive: async () => true }, ...extra } as unknown as TestEnv
}
let env: TestEnv
beforeEach(() => { __resetHubCache(); env = makeEnv() })
afterEach(() => vi.unstubAllGlobals())

async function dispatch(method: string, path: string, body?: unknown, on: TestEnv = env) {
  const response = await worker.fetch(new Request(`${ORIGIN}/api/dispatch${path}`, { method, headers: { origin: ORIGIN, 'content-type': 'application/json', cookie: 'hub_session=office' }, body: body === undefined ? undefined : JSON.stringify(body) }), on, ctx)
  return { status: response.status, body: response.status === 204 ? null : await response.json() as any }
}
const install = (title: string, date: string, time = 540, extra = {}) => ({ title, location: '12 Oak St, Glendale, CA 91206', service: 'Installation', assignee: 'Crew A', departmentKey: 'operations', timing: { date, time, minutes: 120 }, ...extra })
const count = (sql: string, on: TestEnv = env) => Number(Object.values(on.CALENDAR_DB.raw.prepare(sql).get() as object)[0])
const asked = (on: TestEnv = env) => (on.WORKORDERS!.requestSchedule as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0] as ScheduleRequest)
const startOf = (id: string, on: TestEnv = env) => String(on.CALENDAR_DB.raw.prepare('SELECT start_at FROM calendar_events WHERE id=?').get(id)?.start_at)
const logResults = (on: TestEnv = env) => on.CALENDAR_DB.raw.prepare('SELECT result FROM schedule_write_log ORDER BY created_at, rowid').all().map((row) => row.result)
/** A production job already on the board (booked before the gate was on). */
async function booked(on: TestEnv = env, extra = {}) {
  on.SCHEDULE_APPROVAL = 'off'; const made = await dispatch('POST', '/jobs', install('Reroof Ruiz', '2027-03-02', 540, extra), on); on.SCHEDULE_APPROVAL = 'on'
  expect(made.status).toBe(201); return made.body.job as { id: string; version: string }
}
const rpc = (on: TestEnv = env) => new DispatchRpc(ctx as never, on as never)

describe('the production test', () => {
  it('is install or repair work by a crew; sales, inspections and office events are not', () => {
    expect(isProduction({ departmentKey: 'operations', service: 'Installation' })).toBe(true)
    expect(isProduction({ departmentKey: 'operations', service: 'Repair' })).toBe(true)
    expect(isProduction({ departmentKey: 'sales', service: 'Repair', acculynxJobId: 'acx-1' })).toBe(true)
    expect(isProduction({ departmentKey: 'general', service: 'Installation', details: 'Calendar: Crew B · CrewLabor\nAccuLynx #a1' })).toBe(true)
    expect(isProduction({ departmentKey: 'operations', service: 'Inspection' })).toBe(false)
    expect(isProduction({ departmentKey: 'operations', service: 'Follow-up' })).toBe(false)
    expect(isProduction({ departmentKey: 'sales', service: 'Installation' })).toBe(false)
    expect(isProduction({ departmentKey: 'executive', service: 'Repair' })).toBe(false)
  })
})

describe('board changes to production jobs', () => {
  it('asks for a reason, then sends a new booking for approval and writes no event', async () => {
    const missing = await dispatch('POST', '/jobs', install('Reroof Lee', '2027-03-02'))
    expect(missing.status).toBe(409); expect(missing.body.needsReason).toBe(true); expect(asked()).toHaveLength(0)
    const sent = await dispatch('POST', '/jobs', install('Reroof Lee', '2027-03-02', 540, { reason: 'Customer asked for March' }))
    expect(sent.status).toBe(202); expect(sent.body.pending).toMatchObject({ label: 'CR-000101' })
    expect(asked()[0]).toMatchObject({ source: 'board', kind: 'book', requester: { email: 'office@example.com', name: 'office' }, crew: 'Crew A', service: 'Installation', date: '2027-03-02', days: 1, time: 540, minutes: 120, original: null, reason: 'Customer asked for March' })
    expect(asked()[0].boardEventId).toEqual(expect.any(String))
    expect(count('SELECT COUNT(*) FROM calendar_events')).toBe(0); expect(count('SELECT COUNT(*) FROM dispatch_jobs')).toBe(0)
    expect(count("SELECT COUNT(*) FROM pending_changes WHERE status='waiting' AND event_id IS NULL")).toBe(1)
    // The same click sent twice is the same request.
    await dispatch('POST', '/jobs', install('Reroof Lee', '2027-03-02', 540, { reason: 'Customer asked for March' }))
    expect(new Set(asked().map((r) => r.sourceRef)).size).toBe(1); expect(count('SELECT COUNT(*) FROM pending_changes')).toBe(1)
    const board = await dispatch('GET', '/board?from=2027-03-01&to=2027-03-05')
    expect(board.body.pending).toEqual([expect.objectContaining({ label: 'CR-000101', eventId: null, title: 'Reroof Lee', date: '2027-03-02', kind: 'book', requester: 'office', reason: 'Customer asked for March' })])
    expect(logResults()).toEqual(['missing_reason', 'waiting', 'waiting'])
  })

  it('keeps the live job when it is moved, re-crewed or re-scoped, and shows the proposal on it', async () => {
    const job = await booked()
    const moved = await dispatch('PUT', `/jobs/${job.id}`, { timing: { date: '2027-03-03', time: 600, minutes: 120 }, reason: 'Material late', baseVersion: job.version })
    expect(moved.status).toBe(202); expect(startOf(job.id)).toBe('2027-03-02T09:00-08:00[America/Los_Angeles]')
    expect(asked()[0]).toMatchObject({ kind: 'move', date: '2027-03-03', time: 600, original: { date: '2027-03-02', days: 1, time: 540, crew: 'Crew A' }, boardEventId: job.id })
    expect(count(`SELECT COUNT(*) FROM pending_changes WHERE event_id='${job.id}'`)).toBe(1)
    const board = await dispatch('GET', '/board?from=2027-03-01&to=2027-03-05')
    expect(board.body.jobs[0].pending).toEqual([expect.objectContaining({ label: 'CR-000101', date: '2027-03-03', time: 600 })])
    expect((await dispatch('PUT', `/jobs/${job.id}`, { assignee: 'Crew B', reason: 'Crew A out sick' })).status).toBe(202)
    expect((await dispatch('PUT', `/jobs/${job.id}`, { service: 'Inspection', reason: 'Only a look' })).status).toBe(202)
    expect(String(env.CALENDAR_DB.raw.prepare('SELECT assignee FROM dispatch_jobs WHERE id=?').get(job.id)!.assignee)).toBe('Crew A')
    // Field notes, progress and closeout are not schedule changes: saved at once, Work Orders not asked.
    const calls = asked().length
    expect((await dispatch('PUT', `/jobs/${job.id}`, { notes: 'Gate code 1234', status: 'Confirmed' })).status).toBe(200)
    expect(asked()).toHaveLength(calls)
  })

  it('tags a bulk change as bulk', async () => {
    const job = await booked()
    expect((await dispatch('PUT', `/jobs/${job.id}`, { timing: { date: '2027-03-04', time: 540, minutes: 120 }, reason: 'Rain week shift', source: 'bulk' })).status).toBe(202)
    expect(asked()[0].source).toBe('bulk')
  })

  it('saves everything else directly', async () => {
    const sales = await dispatch('POST', '/jobs', install('Estimate Kim', '2027-03-02', 540, { service: 'Inspection', departmentKey: 'sales' }))
    expect(sales.status).toBe(201); expect(asked()).toHaveLength(0); expect(count('SELECT COUNT(*) FROM calendar_events')).toBe(1)
    const request = await dispatch('POST', '/jobs', { ...install('Leak Park', '2027-03-02'), location: '40 Pine Ave, Pasadena, CA 91101', service: 'Repair', timing: null })
    expect(request.status).toBe(201); expect(asked()).toHaveLength(0) // a request has no date yet
  })

  it('cancels and deletes at once, after logging them in Work Orders', async () => {
    const job = await booked()
    expect((await dispatch('PUT', `/jobs/${job.id}`, { status: 'Canceled' })).body.needsReason).toBe(true)
    const canceled = await dispatch('PUT', `/jobs/${job.id}`, { status: 'Canceled', reason: 'Customer canceled' })
    expect(canceled.status).toBe(200); expect(canceled.body.job.status).toBe('Canceled'); expect(asked()[0]).toMatchObject({ kind: 'cancel', reason: 'Customer canceled', date: '2027-03-02' })
    const other = await booked(env, { title: 'Reroof Two', assignee: 'Crew C' })
    expect((await dispatch('DELETE', `/jobs/${other.id}?reason=${encodeURIComponent('Duplicate entry')}`)).status).toBe(204)
    expect(asked()[1]).toMatchObject({ kind: 'cancel', reason: 'Duplicate entry' }); expect(count(`SELECT COUNT(*) FROM calendar_events WHERE id='${other.id}'`)).toBe(0)
  })

  it('writes nothing when Work Orders is down or refuses', async () => {
    const job = await booked()
    env.WORKORDERS = workOrders(() => { throw new Error('connection refused') }) as never
    const down = await dispatch('PUT', `/jobs/${job.id}`, { timing: { date: '2027-03-03', time: 540, minutes: 120 }, reason: 'Material late' })
    expect(down.status).toBe(503); expect(down.body.error).toContain('nothing was saved')
    const cancel = await dispatch('PUT', `/jobs/${job.id}`, { status: 'Canceled', reason: 'Customer canceled' })
    expect(cancel.status).toBe(503); expect(String(env.CALENDAR_DB.raw.prepare('SELECT status FROM dispatch_schedule WHERE id=?').get(job.id)!.status)).toBe('Scheduled')
    env.WORKORDERS = workOrders(() => ({ id: null, status: 'refused', message: 'Start date is a Saturday.' })) as never
    const refused = await dispatch('PUT', `/jobs/${job.id}`, { timing: { date: '2027-03-03', time: 540, minutes: 120 }, reason: 'Material late' })
    expect(refused.status).toBe(409); expect(refused.body).toMatchObject({ error: 'Start date is a Saturday.', refused: true })
    env.WORKORDERS = workOrders(() => ({ weird: true })) as never
    expect((await dispatch('POST', '/jobs', install('Reroof X', '2027-03-04', 540, { assignee: 'Crew Z', reason: 'New job' }))).status).toBe(503)
    expect(startOf(job.id)).toBe('2027-03-02T09:00-08:00[America/Los_Angeles]'); expect(count('SELECT COUNT(*) FROM pending_changes')).toBe(0); expect(count('SELECT COUNT(*) FROM calendar_events')).toBe(1)
    expect(logResults()).toEqual(['unreachable', 'unreachable', 'refused', 'unreachable'])
  })

  it('refuses a save made on an older copy (409)', async () => {
    env.SCHEDULE_APPROVAL = 'off'
    const job = (await dispatch('POST', '/jobs', install('Reroof Ruiz', '2027-03-02'))).body.job
    expect((await dispatch('PUT', `/jobs/${job.id}`, { notes: 'first', baseVersion: job.version })).status).toBe(200)
    const stale = await dispatch('PUT', `/jobs/${job.id}`, { notes: 'second', baseVersion: job.version })
    expect(stale.status).toBe(409); expect(stale.body.error).toContain('Someone else just changed this job')
    expect((await dispatch('DELETE', `/jobs/${job.id}?version=${job.version}`)).status).toBe(409)
    expect(String(env.CALENDAR_DB.raw.prepare('SELECT notes FROM dispatch_jobs WHERE id=?').get(job.id)!.notes)).toBe('first')
    // The version the board hands out is the one a save is checked against.
    const shown = (await dispatch('GET', '/board?from=2027-03-01&to=2027-03-05')).body.jobs[0]
    expect((await dispatch('PUT', `/jobs/${job.id}`, { notes: 'third', baseVersion: shown.version })).status).toBe(200)
    const request = (await dispatch('POST', '/jobs', { ...install('Leak Park', '2027-03-02'), location: '40 Pine Ave, Pasadena, CA 91101', service: 'Repair', timing: null })).body.job
    const listed = (await dispatch('GET', '/board?from=2027-03-01&to=2027-03-05')).body.requests.find((r: { id: string }) => r.id === request.id)
    expect((await dispatch('PUT', `/jobs/${request.id}`, { notes: 'call first', baseVersion: listed.version })).status).toBe(200)
  })
})

describe('Work Orders answers (DispatchRpc)', () => {
  it('applies an approved move once', async () => {
    const job = await booked()
    const sent = await dispatch('PUT', `/jobs/${job.id}`, { timing: { date: '2027-03-03', time: 600, minutes: 120 }, notes: 'Bring the long ladder', reason: 'Material late' })
    const requestId = sent.body.pending.requestId
    const change = { requestId, boardEventId: job.id, date: '2027-03-04', days: 1, time: 480, minutes: 180, assignee: 'Crew B', service: 'Installation' }
    expect(await rpc().applyApprovedChange(change)).toEqual({ ok: true })
    expect(startOf(job.id)).toBe('2027-03-04T08:00-08:00[America/Los_Angeles]')
    expect(env.CALENDAR_DB.raw.prepare('SELECT assignee, notes, status FROM dispatch_jobs WHERE id=?').get(job.id)).toMatchObject({ assignee: 'Crew B', notes: 'Bring the long ladder', status: 'Scheduled' })
    expect(count(`SELECT COUNT(*) FROM pending_changes WHERE request_id='${requestId}' AND status='applied'`)).toBe(1)
    const revision = count(`SELECT revision FROM calendar_events WHERE id='${job.id}'`)
    expect(await rpc().applyApprovedChange(change)).toEqual({ ok: true })
    expect(count(`SELECT revision FROM calendar_events WHERE id='${job.id}'`)).toBe(revision)
    expect(count("SELECT COUNT(*) FROM calendar_audit_log WHERE actor='approval:workorders'")).toBe(1)
    expect((await dispatch('GET', '/board?from=2027-03-01&to=2027-03-05')).body.pending).toEqual([])
  })

  it('creates an approved new booking under the id it was sent with, and refuses a clash', async () => {
    const sent = await dispatch('POST', '/jobs', install('Reroof Lee', '2027-03-02', 540, { reason: 'Signed contract' }))
    const plannedId = asked()[0].boardEventId!
    expect(await rpc().applyApprovedChange({ requestId: sent.body.pending.requestId, boardEventId: plannedId, date: '2027-03-02', days: 1, time: 540, minutes: 120, assignee: 'Crew A', service: 'Installation' })).toEqual({ ok: true })
    expect(env.CALENDAR_DB.raw.prepare('SELECT title, location, department_key FROM calendar_events WHERE id=?').get(plannedId)).toMatchObject({ title: 'Reroof Lee', location: '12 Oak St, Glendale, CA 91206', department_key: 'operations' })
    const second = await dispatch('POST', '/jobs', install('Reroof Ng', '2027-03-03', 540, { reason: 'Signed contract' }))
    const clash = await rpc().applyApprovedChange({ requestId: second.body.pending.requestId, boardEventId: asked()[1].boardEventId!, date: '2027-03-02', days: 1, time: 600, minutes: 60, assignee: 'Crew A', service: 'Installation' })
    expect(clash.ok).toBe(false); expect(clash.error).toContain('Crew A already has Reroof Lee')
    expect(count("SELECT COUNT(*) FROM pending_changes WHERE status='waiting'")).toBe(1)
  })

  it('clears a rejected proposal, and will not apply it afterwards', async () => {
    const job = await booked()
    const { requestId } = (await dispatch('PUT', `/jobs/${job.id}`, { timing: { date: '2027-03-03', time: 540, minutes: 120 }, reason: 'Material late' })).body.pending
    expect(await rpc().clearPending({ requestId, boardEventId: job.id })).toEqual({ ok: true })
    expect(await rpc().clearPending({ requestId, boardEventId: job.id })).toEqual({ ok: true })
    expect((await dispatch('GET', '/board?from=2027-03-01&to=2027-03-05')).body.jobs[0].pending).toBeUndefined()
    expect((await rpc().applyApprovedChange({ requestId, boardEventId: job.id, date: '2027-03-03', days: 1, time: 540, minutes: 120, assignee: 'Crew A', service: 'Installation' })).ok).toBe(false)
    expect(startOf(job.id)).toBe('2027-03-02T09:00-08:00[America/Los_Angeles]')
  })

  it('has no public HTTP route', async () => {
    for (const path of ['/applyApprovedChange', '/clearPending', '/apply', '/pending']) expect((await dispatch('POST', path, {})).status).toBe(404)
  })
})

describe('the audit log', () => {
  it('is append-only', async () => {
    await dispatch('POST', '/jobs', install('Reroof Lee', '2027-03-02'))
    expect(() => env.CALENDAR_DB.raw.prepare("UPDATE schedule_write_log SET result='x'").run()).toThrow(/append-only/u)
    expect(() => env.CALENDAR_DB.raw.prepare('DELETE FROM schedule_write_log').run()).toThrow(/append-only/u)
  })
})

describe('AccuLynx sync with the gate on', () => {
  const outbox: OutboxFn = (e, workspaceId, eventId, eventType, payload, now) => e.CALENDAR_DB.prepare("INSERT INTO calendar_webhook_outbox (id,workspace_id,event_id,event_type,payload_json,status,attempts,next_attempt_at,created_at,updated_at) VALUES (?,?,?,?,?,'pending',0,?,?,?)").bind(crypto.randomUUID(), workspaceId, eventId, eventType, JSON.stringify(payload), now, now, now)
  function stub(items: Array<{ id: string; start: string; eventType: string; title?: string }>) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = new URL(url)
      if (u.pathname.endsWith('/calendars')) return Response.json({ count: 1, items: [{ id: 'c1', name: 'Field Calendar' }] })
      return Response.json({ count: items.length, items: items.map((a) => ({ title: a.title ?? 'Jones, Ann', end: a.start.replace('T17', 'T19'), allDay: 'False', location: '1 Elm St', notes: '', ...a })) })
    }))
  }
  const synced = (extra = {}) => { const on = makeEnv({ ACCULYNX_SYNC: 'true', ACCULYNX_API_KEY: 'k', ACCULYNX_CALENDAR_DEPARTMENTS: JSON.stringify({ 'Field Calendar': 'operations' }), ...extra }); on.CALENDAR_DB.raw.prepare("INSERT INTO acculynx_sync_state (key,value,updated_at) VALUES ('backfill_cursor','2099-01-01','x')").run(); return on }
  const run = (on: TestEnv, at: string) => runAccuLynxSync(on, outbox, new Date(at))

  it('turns a production appointment into one request, however often it is seen; other appointments sync as before', async () => {
    const on = synced()
    stub([{ id: 'appt-crew', start: '2027-03-02T17:00:00Z', eventType: 'CrewLabor' }, { id: 'appt-look', start: '2027-03-03T17:00:00Z', eventType: 'Appointment', title: 'Inspection Kim' }, { id: 'appt-old', start: '2026-11-20T17:00:00Z', eventType: 'CrewLabor' }])
    expect(await run(on, '2026-12-01T14:00:00Z')).toMatchObject({ ok: true, created: 2, held: 1 })
    expect(asked(on)).toHaveLength(1)
    expect(asked(on)[0]).toMatchObject({ source: 'acculynx', kind: 'book', reason: 'AccuLynx sync', crew: 'Field Calendar', service: 'Installation', date: '2027-03-02', time: 540, minutes: 120, requester: { name: 'AccuLynx sync' } })
    // The inspection and the past crew day are on the board; the future crew day is not.
    expect(on.CALENDAR_DB.raw.prepare('SELECT title FROM calendar_events ORDER BY start_at').all().map((row) => row.title)).toEqual(['Jones, Ann', 'Inspection Kim'])
    expect(await run(on, '2026-12-01T20:00:00Z')).toMatchObject({ ok: true, created: 0, held: 1 })
    expect(await run(on, '2026-12-02T01:00:00Z')).toMatchObject({ ok: true, created: 0 })
    expect(asked(on)).toHaveLength(1); expect(count('SELECT COUNT(*) FROM pending_changes', on)).toBe(1)
    // Approved: written once, and the sync treats it as its own from then on.
    const request = on.CALENDAR_DB.raw.prepare('SELECT request_id, planned_id FROM pending_changes').get() as { request_id: string; planned_id: string }
    expect(await rpc(on).applyApprovedChange({ requestId: request.request_id, boardEventId: request.planned_id, date: '2027-03-02', days: 1, time: 540, minutes: 120, assignee: 'Field Calendar', service: 'Installation' })).toEqual({ ok: true })
    expect(on.CALENDAR_DB.raw.prepare('SELECT title, description FROM calendar_events WHERE id=?').get(request.planned_id)).toMatchObject({ title: 'Jones, Ann', description: expect.stringContaining('AccuLynx #appt-crew') })
    expect(await run(on, '2026-12-02T14:00:00Z')).toMatchObject({ ok: true, created: 0, updated: 0 }); expect(asked(on)).toHaveLength(1)
  })

  it('asks again on the next run when Work Orders did not answer', async () => {
    const on = synced({ WORKORDERS: workOrders(() => { throw new Error('down') }) })
    stub([{ id: 'appt-crew', start: '2027-03-02T17:00:00Z', eventType: 'CrewLabor' }])
    expect(await run(on, '2026-12-01T14:00:00Z')).toMatchObject({ ok: true, created: 0, requestFailures: 1 })
    expect(String(on.CALENDAR_DB.raw.prepare('SELECT status FROM acculynx_requests').get()!.status)).toBe('failed')
    on.WORKORDERS = workOrders() as never
    expect(await run(on, '2026-12-01T20:00:00Z')).toMatchObject({ ok: true, created: 0, held: 1 })
    expect(asked(on)).toHaveLength(1); expect(on.CALENDAR_DB.raw.prepare('SELECT status, attempts FROM acculynx_requests').get()).toMatchObject({ status: 'waiting', attempts: 2 })
    expect(count('SELECT COUNT(*) FROM calendar_events', on)).toBe(0)
  })

  it('holds a move of a synced production job and keeps the live one', async () => {
    const on = synced(); on.SCHEDULE_APPROVAL = 'off'
    stub([{ id: 'appt-crew', start: '2027-03-02T17:00:00Z', eventType: 'CrewLabor' }]); await run(on, '2026-12-01T14:00:00Z')
    on.SCHEDULE_APPROVAL = 'on'
    stub([{ id: 'appt-crew', start: '2027-03-03T17:00:00Z', eventType: 'CrewLabor' }])
    expect(await run(on, '2026-12-01T20:00:00Z')).toMatchObject({ ok: true, updated: 0, held: 1 })
    expect(asked(on)[0]).toMatchObject({ kind: 'move', date: '2027-03-03', original: { date: '2027-03-02', time: 540, crew: 'Field Calendar' } })
    expect(String(on.CALENDAR_DB.raw.prepare('SELECT start_at FROM calendar_events').get()!.start_at)).toBe('2027-03-02T09:00-08:00[America/Los_Angeles]')
  })
})

describe('CRM writes with the gate on', () => {
  const encoder = new TextEncoder()
  async function signed(method: string, id: string, body: unknown = undefined) {
    const path = `/api/internal/v1/workspaces/${WS}/events/${id}`; const raw = body === undefined ? '' : JSON.stringify(body); const timestamp = String(Date.now())
    const key = await crypto.subtle.importKey('raw', encoder.encode(SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    const signature = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${method}.${path}.${await sha256(raw)}`)))].map((b) => b.toString(16).padStart(2, '0')).join('')
    const response = await worker.fetch(new Request(`https://calendar.internal${path}`, { method, headers: { 'content-type': 'application/json', 'x-calendar-timestamp': timestamp, 'x-calendar-signature': signature, 'x-calendar-request-id': crypto.randomUUID() }, body: raw || undefined }), env, ctx)
    return { status: response.status, body: response.status === 204 ? null : await response.json() as any }
  }
  it('sends a CRM move of a production job for approval and keeps the board copy', async () => {
    const job = await booked(); env.CALENDAR_DB.raw.prepare("UPDATE calendar_webhook_outbox SET status='delivered'").run()
    const moved = await signed('PUT', job.id, { title: 'Reroof Ruiz', start: '2027-03-02T13:00-08:00[America/Los_Angeles]', end: '2027-03-02T15:00-08:00[America/Los_Angeles]', calendarId: 'team', revision: 1 })
    expect(moved.status).toBe(409); expect(moved.body).toMatchObject({ error: 'approval_required', pending: 'CR-000101' })
    expect(asked()[0]).toMatchObject({ source: 'api', kind: 'move', time: 780, requester: { name: 'CRM' } }); expect(startOf(job.id)).toBe('2027-03-02T09:00-08:00[America/Los_Angeles]')
  })
})

describe('tenants without the gate', () => {
  it('book production jobs directly, exactly as before', async () => {
    for (const on of [makeEnv({ SCHEDULE_APPROVAL: undefined }), makeEnv({ WORKORDERS: undefined })]) {
      const made = await dispatch('POST', '/jobs', install('Reroof Lee', '2027-03-02'), on)
      expect(made.status).toBe(201)
      const moved = await dispatch('PUT', `/jobs/${made.body.job.id}`, { timing: { date: '2027-03-03', time: 540, minutes: 120 } }, on)
      expect(moved.status).toBe(200); expect(startOf(made.body.job.id, on)).toBe('2027-03-03T09:00-08:00[America/Los_Angeles]')
      expect(count('SELECT COUNT(*) FROM schedule_write_log', on)).toBe(0); expect((await dispatch('GET', '/board?from=2027-03-01&to=2027-03-05', undefined, on)).body.pending).toBeUndefined()
    }
    const unchanged = makeEnv({ SCHEDULE_APPROVAL: undefined }); expect(await rpc(unchanged).clearPending({ requestId: 'CR-1' })).toEqual({ ok: true })
    expect(asked(makeEnv({ SCHEDULE_APPROVAL: undefined }))).toHaveLength(0)
  })
})
