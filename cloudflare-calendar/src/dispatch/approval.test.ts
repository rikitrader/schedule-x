import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker, { DispatchRpc } from '../worker'
import type { Env } from '../tenant'
import { __resetHubCache } from '../hub'
import { reconcilePending } from './approved'
import { tentative } from './rules'
import { runAccuLynxSync, type OutboxFn } from '../acculynx-sync'
import { calendarSchema, createD1 } from '../test/d1'
import { sha256 } from '../util'
import { isProduction, type ScheduleRequest, retryUnloggedCancels } from './approval'

const seeds = import.meta.glob('../../seeds/*.sql', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
const ORIGIN = 'https://calendar.example'; const WS = 'workspace-test-1'; const SECRET = 'calendar-sync-secret-that-is-at-least-32-bytes'
const LEVELS: Record<string, { level: number; departments: string[] }> = { owner: { level: 1, departments: [] }, office: { level: 3, departments: ['operations', 'sales'] } }
type TestEnv = Env & { CALENDAR_DB: ReturnType<typeof createD1> }
const ctx = { waitUntil: (promise: Promise<unknown>) => void promise.catch(() => undefined) } as unknown as ExecutionContext
const READY = { ok: true, needsMaterial: true, reasons: [], earliest: null, exception: null, workOrders: ['WO-1'] }

/** A service binding's method: it can be called, but it has no call/apply/bind (the runtime sends those to the other Worker, which refuses). */
const asRpc = <T extends object>(fn: T): T => new Proxy(fn, { get: (target, key) => { if (key === 'call' || key === 'apply' || key === 'bind') throw new TypeError(`The RPC receiver does not implement the method "${key}".`); return Reflect.get(target, key) } })

/** Work Orders stand-in: one request id per source reference (as the real one), cancels applied at once. */
function workOrders(answer?: (r: ScheduleRequest) => unknown) {
  const ids = new Map<string, string>()
  const requestSchedule = vi.fn(async (r: ScheduleRequest) => {
    if (answer) return answer(r)
    if (r.kind === 'cancel') return { id: null, status: 'applied_immediately', message: 'Logged.' }
    if (!ids.has(r.sourceRef)) ids.set(r.sourceRef, `CR-${String(ids.size + 101).padStart(6, '0')}`)
    return { id: ids.get(r.sourceRef), status: 'waiting', message: 'Waiting for approval.' }
  })
  return { readiness: vi.fn(async () => READY), requestSchedule: asRpc(requestSchedule) }
}
function makeEnv(extra: Record<string, unknown> = {}) {
  const db = createD1(...calendarSchema, seeds['../../seeds/wcpr.sql'])
  db.raw.prepare("INSERT INTO calendar_workspaces (id,name,source,created_at,updated_at) VALUES (?,'WCPR','crm','2026-01-01','2026-01-01')").run(WS)
  return { CALENDAR_DB: db, AUTH_MODE: 'employee', BRAND_KIT: 'wcpr', WORKSPACE_ID: WS, LOCALE: 'en', TIMEZONE: 'America/Los_Angeles', BRAND_NAME: 'WCPR', HUB_PROJECT: 'wcpr', HUB_LOGIN_URL: 'https://hub.example/login', CALENDAR_SYNC_SECRET: SECRET, SCHEDULE_APPROVAL: 'on', WORKORDERS: workOrders(),
    HUB: { verify: async (cookie: string) => { const name = cookie.split('=')[1]; const user = LEVELS[name]; return user ? { ok: true, project: 'wcpr', sessionId: name, userId: name, email: `${name}@example.com`, name, allowed: true, levelName: '', ...user } : { ok: false, project: 'wcpr', reason: 'no_session' } }, sessionActive: async () => true }, ...extra } as unknown as TestEnv
}
let env: TestEnv
beforeEach(() => { __resetHubCache(); env = makeEnv() })
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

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

  it('writes nothing when Work Orders is down or refuses (cancels: see approval-redteam)', async () => {
    const job = await booked()
    env.WORKORDERS = workOrders(() => { throw new Error('connection refused') }) as never
    const down = await dispatch('PUT', `/jobs/${job.id}`, { timing: { date: '2027-03-03', time: 540, minutes: 120 }, reason: 'Material late' })
    expect(down.status).toBe(503); expect(down.body.error).toContain('nothing was saved')
    env.WORKORDERS = workOrders(() => ({ id: null, status: 'refused', message: 'Start date is a Saturday.' })) as never
    const refused = await dispatch('PUT', `/jobs/${job.id}`, { timing: { date: '2027-03-03', time: 540, minutes: 120 }, reason: 'Material late' })
    expect(refused.status).toBe(409); expect(refused.body).toMatchObject({ error: 'Start date is a Saturday.', refused: true })
    env.WORKORDERS = workOrders(() => ({ weird: true })) as never
    expect((await dispatch('POST', '/jobs', install('Reroof X', '2027-03-04', 540, { assignee: 'Crew Z', reason: 'New job' }))).status).toBe(503)
    expect(startOf(job.id)).toBe('2027-03-02T09:00-08:00[America/Los_Angeles]'); expect(count('SELECT COUNT(*) FROM pending_changes')).toBe(0); expect(count('SELECT COUNT(*) FROM calendar_events')).toBe(1)
    expect(logResults()).toEqual(['unreachable', 'refused', 'unreachable'])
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

it('a rejected change can be asked again as a new request; two clicks are still one', async () => {
  const job = await booked(); const move = { timing: { date: '2027-03-03', time: 540, minutes: 120 }, reason: 'Material late' }
  const first = await dispatch('PUT', `/jobs/${job.id}`, move); const twice = await dispatch('PUT', `/jobs/${job.id}`, move)
  expect(twice.body.pending.requestId).toBe(first.body.pending.requestId)
  await rpc().clearPending({ requestId: first.body.pending.requestId, boardEventId: job.id })
  const again = await dispatch('PUT', `/jobs/${job.id}`, { ...move, reason: 'Material is here now' })
  expect(again.status).toBe(202); expect(again.body.pending.requestId).not.toBe(first.body.pending.requestId)
})

it('a second person asking for a change that already waits gets that request, not an error', async () => {
  const job = await booked(); const move = { timing: { date: '2027-03-03', time: 540, minutes: 120 } }
  const first = await dispatch('PUT', `/jobs/${job.id}`, { ...move, reason: 'Material late' }); const second = await dispatch('PUT', `/jobs/${job.id}`, { ...move, reason: 'Said another way' })
  expect(second.status).toBe(202); expect(second.body.pending.requestId).toBe(first.body.pending.requestId); expect(asked()).toHaveLength(1)
  expect(second.body.pending.message).not.toContain('Not saved'); const third = await dispatch('PUT', `/jobs/${job.id}`, { ...move, notes: 'Gate code 77', reason: 'Again' }); expect(third.body.pending.message).toContain('Not saved: your notes')
})

it('a job canceled on the board leaves it even when Work Orders refuses to log the cancel', async () => {
  const job = await booked(); env.WORKORDERS = workOrders(() => ({ id: null, status: 'refused', message: 'Unknown job.' })) as never
  expect((await dispatch('PUT', `/jobs/${job.id}`, { status: 'Canceled', reason: 'Customer canceled' })).status).toBe(200)
})

it('a cancel Work Orders missed is not sent over a newer booking: it waits for the answer, then goes or is dropped', async () => {
  for (const answer of ['approved', 'rejected']) {
    env = makeEnv(); const job = await booked(); const up = env.WORKORDERS; env.WORKORDERS = undefined
    expect((await dispatch('PUT', `/jobs/${job.id}`, { status: 'Canceled', reason: 'Rain' })).status).toBe(200); env.WORKORDERS = up
    const back = await dispatch('PUT', `/jobs/${job.id}`, { status: 'Scheduled', timing: { date: '2027-03-04', time: 540, minutes: 120 }, reason: 'Back on' }); expect(back.status).toBe(202)
    const cancels = () => asked().filter((r) => r.kind === 'cancel').length; await retryUnloggedCancels(env); expect(cancels()).toBe(0)
    const requestId = back.body.pending.requestId
    if (answer === 'approved') expect(await rpc().applyApprovedChange({ requestId, boardEventId: job.id, date: '2027-03-04', days: 1, time: 540, minutes: 120, assignee: 'Crew A', service: 'Installation' })).toEqual({ ok: true })
    else await rpc().clearPending({ requestId, status: 'rejected' })
    await retryUnloggedCancels(env); expect(cancels()).toBe(answer === 'approved' ? 0 : 1); expect(count("SELECT COUNT(*) FROM unlogged_cancels WHERE status='waiting'")).toBe(0)
  }
})

it('a proposal Work Orders closed while the board was unreachable stops showing', async () => {
  const job = await booked(); const made = await dispatch('PUT', `/jobs/${job.id}`, { timing: { date: '2027-03-03', time: 540, minutes: 120 }, reason: 'Rain' }); const id = made.body.pending.requestId
  env.WORKORDERS = { ...workOrders(), requestStatus: async (ids: string[]) => ids.map((x) => ({ id: x, status: 'rejected' })) } as never
  expect(await reconcilePending(env)).toEqual({ cleared: 1 }); expect(count(`SELECT COUNT(*) FROM pending_changes WHERE request_id='${id}' AND status='waiting'`)).toBe(0)
})

it('F1 a waiting change is TENTATIVE with its deadline: from the answer, and for older ones from the next status check', async () => {
  const until = Date.UTC(2027, 0, 11, 23, 0); const seen = async () => (await dispatch('GET', '/board?from=2027-03-01&to=2027-03-07')).body.pending as Array<{ holdUntil: number | null }>
  env.WORKORDERS = { ...workOrders(), requestSchedule: async () => ({ id: 'CR-HOLD01', status: 'waiting', message: 'Waiting.', holdUntil: until }) } as never
  expect((await dispatch('POST', '/jobs', { ...install('Reroof Ruiz', '2027-03-02'), reason: 'Customer is ready' })).status).toBe(202)
  expect((await seen())[0].holdUntil).toBe(until); expect(tentative({ holdUntil: until })).toBe('TENTATIVE until Mon 1/11, 3:00 PM'); expect(tentative({ holdUntil: null })).toBe('TENTATIVE')
  // Another deadline (one more day), or one the calendar never got: read with the status. Nonsense is not stored.
  const status = (holdUntil: unknown) => { env.WORKORDERS = { ...workOrders(), requestStatus: async (ids: string[]) => ids.map((id) => ({ id, status: 'waiting', holdUntil })) } as never; return reconcilePending(env) }
  await status(until + 86_400_000); expect((await seen())[0].holdUntil).toBe(until + 86_400_000); await status('soon'); await status(null); expect((await seen())[0].holdUntil).toBe(until + 86_400_000)
})

it('a typed AccuLynx job number links the job, so Work Orders knows which one to approve', async () => {
  const lookup = vi.fn(async (number: string) => (number === '9009' ? { acculynxId: 'acx-9009' } : { error: `Job ${number} is not in Work Orders.` }))
  env.WORKORDERS = { ...workOrders(), jobByNumber: lookup } as never
  const book = (jobNumber: string) => dispatch('POST', '/jobs', { ...install('Reroof Ruiz', '2027-03-02'), jobNumber, reason: 'Customer is ready' })
  const unknown = await book('77'); expect(unknown.status).toBe(409); expect(unknown.body.error).toContain('not in Work Orders'); expect(asked()).toHaveLength(0)
  expect((await book('# 9009')).status).toBe(202); expect(asked()[0].acculynxId).toBe('acx-9009')
  lookup.mockRejectedValueOnce(new Error('down')); expect((await book('9009')).status).toBe(503)
})

describe('AccuLynx sync with the gate on', () => {
  const outbox: OutboxFn = (e, workspaceId, eventId, eventType, payload, now) => e.CALENDAR_DB.prepare("INSERT INTO calendar_webhook_outbox (id,workspace_id,event_id,event_type,payload_json,status,attempts,next_attempt_at,created_at,updated_at) VALUES (?,?,?,?,?,'pending',0,?,?,?)").bind(crypto.randomUUID(), workspaceId, eventId, eventType, JSON.stringify(payload), now, now, now)
  function stub(items: Array<{ id: string; start: string; eventType: string; title?: string; notes?: string; jobId?: string; allDay?: string; end?: string }>) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = new URL(url)
      if (u.pathname.endsWith('/calendars')) return Response.json({ count: 1, items: [{ id: 'c1', name: 'Field Calendar' }] })
      return Response.json({ count: items.length, items: items.map((a) => ({ title: a.title ?? 'Jones, Ann', end: a.start.replace('T17', 'T19'), allDay: 'False', location: '1 Elm St', notes: '', ...a })) })
    }))
  }
  const synced = (extra = {}) => { const on = makeEnv({ ACCULYNX_SYNC: 'true', ACCULYNX_API_KEY: 'k', ACCULYNX_CALENDAR_DEPARTMENTS: JSON.stringify({ 'Field Calendar': 'operations' }), ...extra }); on.CALENDAR_DB.raw.prepare("INSERT INTO acculynx_sync_state (key,value,updated_at) VALUES ('backfill_cursor','2099-01-01','x')").run(); return on }
  // The board is read right after the run, so it lives at the same moment.
  const run = (on: TestEnv, at: string) => { vi.useFakeTimers({ toFake: ['Date'], now: new Date(at) }); return runAccuLynxSync(on, outbox, new Date(at)) }
  afterEach(() => { vi.useRealTimers() })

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

  it('puts a visit on the board at once, whatever the customer wrote in the lead notes (2026-12-28)', async () => {
    const on = synced()
    stub([{ id: 'v1', start: '2027-01-13T17:00:00Z', eventType: 'Appointment', title: 'Kim, Lee', notes: 'Lead Notes: roof leak, wants a repair and a new roof' }, { id: 'v2', start: '2027-01-14T17:00:00Z', eventType: 'Personal', title: 'PATIO LEAK' }])
    expect(await run(on, '2026-12-28T20:00:00Z')).toMatchObject({ ok: true, created: 2, held: 0, refused: 0, requestFailures: 0 })
    expect(asked(on)).toHaveLength(0); expect(count('SELECT COUNT(*) FROM calendar_events', on)).toBe(2)
    // The office can move it on the board without an approval, and a person can still make it a crew job, which needs one.
    const id = String(on.CALENDAR_DB.raw.prepare("SELECT id FROM calendar_events WHERE title='Kim, Lee'").get()!.id)
    expect((await dispatch('PUT', `/jobs/${id}`, { service: 'Inspection', timing: { date: '2027-01-15', time: 540, minutes: 120 } }, on)).status).toBe(200)
    expect((await dispatch('PUT', `/jobs/${id}`, { service: 'Repair', reason: 'Sold: fix the leak' }, on)).status).toBe(202)
  })

  it('places the visits that were stuck since 2026-12-18 on the next run', async () => {
    const on = synced({ WORKORDERS: workOrders(() => { throw new Error('down') }) }); const visit = { id: 'v1', start: '2027-01-13T17:00:00Z', eventType: 'Appointment', title: 'Kim, Lee', notes: 'Lead Notes: roof leak' }
    stub([visit]); await run(on, '2026-12-28T20:00:00Z')
    on.CALENDAR_DB.raw.prepare('DELETE FROM calendar_events').run(); on.CALENDAR_DB.raw.prepare('DELETE FROM acculynx_appointments').run()
    on.CALENDAR_DB.raw.prepare("INSERT INTO acculynx_requests (source_ref,appointment_id,fingerprint,event_id,status,attempts,updated_at) VALUES ('acculynx:v1:x','v1','x','e1','failed',31,'2026-12-28')").run()
    expect(await run(on, '2026-12-29T01:00:00Z')).toMatchObject({ ok: true, created: 1, requestFailures: 0 })
  })

  it('sends the AccuLynx job id, asks a refusal again, and shows it on the board until it is settled', async () => {
    const on = synced({ WORKORDERS: workOrders(() => ({ id: null, status: 'refused', message: 'Job is not in Work Orders.' })) })
    stub([{ id: 'crew-1', jobId: 'job-9', start: '2027-01-13T17:00:00Z', eventType: 'CrewLabor', title: 'Ruiz tear-off' }])
    expect(await run(on, '2026-12-28T20:00:00Z')).toMatchObject({ ok: true, created: 0, refused: 1 })
    expect(asked(on)[0]).toMatchObject({ acculynxId: 'job-9' })
    const board = async () => (await dispatch('GET', '/board?from=2027-01-11&to=2027-01-15', undefined, on)).body.missing
    expect(await board()).toEqual([{ date: '2027-01-13', title: 'Ruiz tear-off', departmentKey: 'operations', message: 'Job is not in Work Orders.' }])
    on.WORKORDERS = workOrders() as never
    expect(await run(on, '2026-12-29T01:00:00Z')).toMatchObject({ ok: true, held: 1, refused: 0 }); expect(await board()).toEqual([])
  })

  // Findings of the independent review, 2026-12-28.
  const crewDay = (extra = {}) => ({ id: 'crew-1', jobId: 'job-9', start: '2027-01-13T17:00:00Z', eventType: 'CrewLabor', title: 'Ruiz tear-off', ...extra })
  const approve = async (on: TestEnv) => { const p = on.CALENDAR_DB.raw.prepare("SELECT request_id, planned_id, proposed_json FROM pending_changes WHERE status='waiting'").get() as { request_id: string; planned_id: string; proposed_json: string }; const v = JSON.parse(p.proposed_json).view
    expect(await rpc(on).applyApprovedChange({ requestId: p.request_id, boardEventId: p.planned_id, date: v.date, days: 1, time: v.time, minutes: v.minutes, assignee: 'Field Calendar', service: 'Installation' })).toEqual({ ok: true }); return p.planned_id }
  const starts = (on: TestEnv) => on.CALENDAR_DB.raw.prepare('SELECT start_at FROM calendar_events').all().map((row) => String(row.start_at).slice(0, 10))

  it('an approved entry keeps its AccuLynx job, so moving it needs no number; removed in AccuLynx, it leaves the board even when Work Orders refuses the cancel', async () => {
    const on = synced(); stub([crewDay()]); await run(on, '2026-12-28T20:00:00Z'); const id = await approve(on)
    expect((await dispatch('PUT', `/jobs/${id}`, { timing: { date: '2027-01-14', time: 540, minutes: 120 }, reason: 'Rain' }, on)).status).toBe(202); expect(asked(on)[1].acculynxId).toBe('job-9')
    on.WORKORDERS = workOrders(() => ({ id: null, status: 'refused', message: 'Unknown job.' })) as never; stub([])
    expect(await run(on, '2026-12-29T01:00:00Z')).toMatchObject({ ok: true, deleted: 1 }); expect(starts(on)).toEqual([])
    expect(asked(on)[0]).toMatchObject({ kind: 'cancel', acculynxId: 'job-9' })
  })

  it('a date AccuLynx goes back to is asked again, never written on the old approval; a rejected one is not asked again', async () => {
    const on = synced(); const a = crewDay(); const b = crewDay({ start: '2027-01-14T17:00:00Z' })
    stub([a]); await run(on, '2026-12-28T20:00:00Z'); await approve(on); stub([b]); await run(on, '2026-12-29T01:00:00Z'); await approve(on); expect(starts(on)).toEqual(['2027-01-14'])
    stub([a]); expect(await run(on, '2026-12-29T14:00:00Z')).toMatchObject({ updated: 0, held: 1 }); expect(asked(on)).toHaveLength(3); expect(starts(on)).toEqual(['2027-01-14'])
    const waiting = on.CALENDAR_DB.raw.prepare("SELECT request_id FROM pending_changes WHERE status='waiting'").get() as { request_id: string }
    await rpc(on).clearPending({ requestId: waiting.request_id }); await run(on, '2026-12-29T20:00:00Z'); expect(asked(on)).toHaveLength(3)
    // Only waiting (never approved) and overtaken: asked again too.
    const two = synced(); stub([a]); await run(two, '2026-12-28T20:00:00Z'); stub([b]); await run(two, '2026-12-29T01:00:00Z'); stub([a]); await run(two, '2026-12-29T14:00:00Z')
    expect(asked(two)).toHaveLength(3); expect(count("SELECT COUNT(*) FROM pending_changes WHERE status='waiting'", two)).toBe(1)
  })

  it('an entry without a type, or on a crew\'s own calendar, is crew work when its notes say so', async () => {
    const notes = 'Tear-off and install'; const plain = synced(); stub([crewDay({ eventType: '', title: 'Ruiz', notes })])
    expect(await run(plain, '2026-12-28T20:00:00Z')).toMatchObject({ created: 0, held: 1 })
    const own = synced({ CREW: { catalog: async () => ({ crews: [{ name: 'field calendar' }] }) } }); stub([crewDay({ eventType: 'Appointment', title: 'Ruiz', notes })])
    expect(await run(own, '2026-12-28T20:00:00Z')).toMatchObject({ created: 0, held: 1 })
  })

  it('a visit on a crew\'s calendar is asked for as the work in its notes, so a later move is held too', async () => {
    const own = synced({ CREW: { catalog: async () => ({ crews: [{ name: 'Field Calendar' }] }) } }); const visit = (start: string) => crewDay({ eventType: 'Appointment', title: 'Ruiz', notes: 'Tear-off and install', start })
    stub([visit('2027-01-13T17:00:00Z')]); await run(own, '2026-12-28T20:00:00Z'); expect(asked(own)[0].service).toBe('Installation'); await approve(own)
    stub([visit('2027-01-14T17:00:00Z')]); expect(await run(own, '2026-12-29T01:00:00Z')).toMatchObject({ updated: 0, held: 1 }); expect(starts(own)).toEqual(['2027-01-13'])
    // The crew app is down: nobody can say whose calendar it is, so it waits and is listed; a plain visit goes on.
    const down = synced({ CREW: { catalog: async () => { throw new Error('down') } } }); stub([visit('2027-01-13T17:00:00Z'), crewDay({ id: 'v', eventType: 'Appointment', title: 'Meet Ann', notes: '' })])
    expect(await run(down, '2026-12-28T20:00:00Z')).toMatchObject({ created: 1, deferred: 1 }); expect((await dispatch('GET', '/board?from=2027-01-11&to=2027-01-15', undefined, down)).body.missing).toHaveLength(1)
  })

  it('an entry removed, put back, approved and removed again tells Work Orders both times', async () => {
    const on = synced(); const cancels = () => asked(on).filter((r) => r.kind === 'cancel').length
    stub([crewDay()]); await run(on, '2026-12-28T20:00:00Z'); await approve(on); stub([]); await run(on, '2026-12-29T01:00:00Z'); expect(cancels()).toBe(1)
    stub([crewDay()]); await run(on, '2026-12-29T14:00:00Z'); await approve(on); stub([]); expect(await run(on, '2026-12-29T20:00:00Z')).toMatchObject({ deleted: 1 }); expect(cancels()).toBe(2)
  })

  it('a person\'s newer change stands over AccuLynx\'s; once that is rejected, AccuLynx\'s date is asked again', async () => {
    const on = synced(); stub([crewDay()]); await run(on, '2026-12-28T20:00:00Z'); const id = await approve(on)
    stub([crewDay({ start: '2027-01-14T17:00:00Z' })]); await run(on, '2026-12-29T01:00:00Z')
    const old = on.CALENDAR_DB.raw.prepare("SELECT request_id FROM pending_changes WHERE status='waiting'").get() as { request_id: string }
    await rpc(on).clearPending({ requestId: old.request_id, status: 'replaced' }) // Work Orders does this while it takes the person's request
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-29T02:00:00Z') }) // the sync runs above are on this clock too
    const mine = await dispatch('PUT', `/jobs/${id}`, { timing: { date: '2027-01-15', time: 540, minutes: 120 }, reason: 'Other day' }, on); expect(mine.status).toBe(202)
    const n = asked(on).length; expect(await run(on, '2026-12-29T14:00:00Z')).toMatchObject({ held: 1 }); expect(asked(on)).toHaveLength(n)
    await rpc(on).clearPending({ requestId: mine.body.pending.requestId, status: 'rejected' }); await run(on, '2026-12-29T20:00:00Z'); expect(asked(on)).toHaveLength(n + 1); expect(asked(on)[n].date).toBe('2027-01-14')
  })

  it('refused moves cannot keep a new entry waiting', async () => {
    const on = synced({ SCHEDULE_APPROVAL: 'off' }); const many = (start: string) => Array.from({ length: 40 }, (_, i) => crewDay({ id: `u${i}`, title: `Move ${i}`, start })); stub(many('2027-01-13T17:00:00Z')); await run(on, '2026-12-28T20:00:00Z')
    on.SCHEDULE_APPROVAL = 'on'; on.WORKORDERS = workOrders((r) => (r.date === '2027-01-14' ? { id: null, status: 'refused', message: 'No.' } : { id: 'CR-GOOD', status: 'waiting', message: '' })) as never; stub(many('2027-01-14T17:00:00Z')); await run(on, '2026-12-29T01:00:00Z')
    stub([...many('2027-01-14T17:00:00Z'), crewDay({ id: 'new', title: 'New', start: '2027-01-12T17:00:00Z' })]); expect(await run(on, '2026-12-29T14:00:00Z')).toMatchObject({ held: 1, refused: 1, deferred: 39 })
  })

  it('refused entries cannot use up the calls of a new one, and what did not fit is shown', async () => {
    const on = synced({ WORKORDERS: workOrders(() => ({ id: null, status: 'refused', message: 'No.' })) }); const many = Array.from({ length: 41 }, (_, i) => crewDay({ id: `r${i}`, title: `Refused ${i}` }))
    stub(many); expect(await run(on, '2026-12-28T20:00:00Z')).toMatchObject({ refused: 2, deferred: 39, waitingTurn: 39 })
    expect((await dispatch('GET', '/board?from=2027-01-11&to=2027-01-15', undefined, on)).body.missing).toHaveLength(41)
    on.WORKORDERS = workOrders((r) => (r.sourceRef.includes(':good:') ? { id: 'CR-GOOD', status: 'waiting', message: '' } : { id: null, status: 'refused', message: 'No.' })) as never
    stub([...many.slice(0, 2), crewDay({ id: 'good', title: 'New' })]); expect(await run(on, '2026-12-29T01:00:00Z')).toMatchObject({ held: 1 })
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
    const moved = await signed('PUT', job.id, { title: 'Reroof Ruiz', start: '2027-03-02T13:00-08:00[America/Los_Angeles]', end: '2027-03-02T15:00-08:00[America/Los_Angeles]', calendarId: 'team', revision: Number(env.CALENDAR_DB.raw.prepare('SELECT revision FROM calendar_events WHERE id=?').get(job.id)!.revision) })
    expect(moved.status).toBe(409); expect(moved.body).toMatchObject({ error: 'approval_required', pending: 'CR-000101' })
    expect(asked()[0]).toMatchObject({ source: 'api', kind: 'move', time: 780, requester: { name: 'CRM' } }); expect(startOf(job.id)).toBe('2027-03-02T09:00-08:00[America/Los_Angeles]')
  })
})

describe('a crew job left on "Inspection"', () => {
  it('is refused with the way out, unless its name says inspection; the approval is never skipped by a label', async () => {
    env.CALENDAR_DB.raw.prepare("INSERT INTO calendar_events (workspace_id,id,title,start_at,end_at,is_all_day,calendar_id,description,location,source,revision,created_at,updated_at,department_key) VALUES (?,'old','Old roof',?,?,0,'team','','','calendar',1,'x','x','operations')").run(WS, `${new Date(Date.now() - 5 * 864e5).toISOString().slice(0, 10)}T09:00-08:00[America/Los_Angeles]`, `${new Date(Date.now() - 5 * 864e5).toISOString().slice(0, 10)}T10:00-08:00[America/Los_Angeles]`)
    env.CALENDAR_DB.raw.prepare("INSERT INTO dispatch_jobs (workspace_id,id,is_request,department_key,service,assignee,status,created_at,updated_at) VALUES (?,'old',0,'operations','Installation','Crew A','Complete','x','x')").run(WS)
    const book = (title: string, extra = {}) => dispatch('POST', '/jobs', { title, location: '12 Oak St', departmentKey: 'operations', timing: { date: '2027-03-02', time: title.startsWith('Re') ? 540 : 780, minutes: 60 }, service: 'Inspection', assignee: 'Crew A', ...extra })
    const no = await book('Tear-off and re-roof'); expect(no.status).toBe(409); expect(no.body.error).toContain('Choose Installation or Repair')
    expect((await book('Leak inspection')).status).toBe(201); expect((await book('Re-roof Diaz', { assignee: 'Pat Sales' })).status).toBe(201)
  })
})

describe('tenants without the gate', () => {
  it('book production jobs directly, exactly as before', async () => {
    for (const on of [makeEnv({ SCHEDULE_APPROVAL: undefined }), makeEnv({ SCHEDULE_APPROVAL: 'off', WORKORDERS: undefined })]) {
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

it.each([false, true])('requires fresh confirmation when approved duration changes (all day %s)', async (allDay) => {
  const date = '2027-03-02'
  const job = await booked(env, { status: 'Confirmed', ...(allDay ? { timing: { date, time: null } } : {}) })
  const status = () => env.CALENDAR_DB.raw.prepare('SELECT status FROM dispatch_jobs WHERE id=?').get(job.id)?.status
  expect(status()).toBe('Confirmed')
  expect(await rpc().applyApprovedChange({ requestId: 'duration1', boardEventId: job.id, date, days: allDay ? 2 : 1, time: allDay ? null : 540, minutes: allDay ? 0 : 180, assignee: 'Crew A', service: 'Installation' })).toMatchObject({ ok: true })
  expect(status()).toBe('Scheduled')
})

it('refuses a conflicting move even when the original job was written in the same millisecond', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { id } = await booked()
  await booked(env, { timing: { date: '2027-03-03', time: 540, minutes: 120 } })
  const result = await rpc().applyApprovedChange({ requestId: 'collision1', boardEventId: id, date: '2027-03-03', days: 1, time: 540, minutes: 120, assignee: 'Crew A', service: 'Installation' })
  expect(result.ok).toBe(false)
  expect(count("SELECT COUNT(*) FROM pending_changes WHERE status='applied'")).toBe(0)
})
