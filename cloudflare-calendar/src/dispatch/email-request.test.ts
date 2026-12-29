import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker, { DispatchRpc } from '../worker'
import type { Env } from '../tenant'
import { __resetHubCache } from '../hub'
import { calendarSchema, createD1 } from '../test/d1'
import type { EmailAsk } from './api'
import type { ScheduleRequest } from './approval'

// An email to calendar@ (checked by Work Orders) goes through the board's own save and always ends as a waiting request.
const seeds = import.meta.glob('../../seeds/*.sql', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
const ORIGIN = 'https://calendar.example'; const WS = 'workspace-test-1'
type TestEnv = Env & { CALENDAR_DB: ReturnType<typeof createD1> }
const ctx = { waitUntil: (promise: Promise<unknown>) => void promise.catch(() => undefined) } as unknown as ExecutionContext
const READY = { ok: true, needsMaterial: true, reasons: [], earliest: null, exception: null, workOrders: ['WO-1'] }
let env: TestEnv; let requests: ScheduleRequest[]; let ready: unknown; let answer: unknown
beforeEach(() => {
  __resetHubCache(); requests = []; ready = READY; answer = null
  const db = createD1(...calendarSchema, seeds['../../seeds/wcpr.sql'])
  db.raw.prepare("INSERT INTO calendar_workspaces (id,name,source,created_at,updated_at) VALUES (?,'WCPR','crm','2026-01-01','2026-01-01')").run(WS)
  env = { CALENDAR_DB: db, AUTH_MODE: 'employee', BRAND_KIT: 'wcpr', WORKSPACE_ID: WS, LOCALE: 'en', TIMEZONE: 'America/Los_Angeles', BRAND_NAME: 'WCPR', HUB_PROJECT: 'wcpr', HUB_LOGIN_URL: 'https://hub.example/login', CALENDAR_SYNC_SECRET: 'calendar-sync-secret-that-is-at-least-32-bytes', SCHEDULE_APPROVAL: 'on',
    WORKORDERS: { readiness: vi.fn(async () => ready), requestSchedule: vi.fn(async (r: ScheduleRequest) => { requests.push(r); return answer ?? { id: `CR-${String(100 + requests.length).padStart(6, '0')}`, status: 'waiting', message: 'Waiting.' } }) },
    HUB: { verify: async () => ({ ok: true, project: 'wcpr', sessionId: 's', userId: 'u', email: 'office@example.com', name: 'office', allowed: true, levelName: '', level: 3, departments: ['operations', 'sales'] }), sessionActive: async () => true } } as unknown as TestEnv
})
afterEach(() => { vi.unstubAllGlobals() })
const rpc = () => new DispatchRpc(ctx as never, env as never)
const ask = (o: Partial<EmailAsk> = {}): EmailAsk => ({ eventId: null, by: { email: 'sender@example.com', name: 'Sender' }, acculynxId: 'acx-1', title: 'Job 1 · Lee', location: '1 Oak St', service: 'Installation', assignee: 'Crew A', notes: 'Side gate', reason: 'Email: "Job 1"', date: '2027-03-02', lastDate: '2027-03-02', time: 420, minutes: 480, ...o })
const call = async (method: string, path: string, body?: unknown) => { const r = await worker.fetch(new Request(`${ORIGIN}/api/dispatch${path}`, { method, headers: { origin: ORIGIN, 'content-type': 'application/json', cookie: 'hub_session=office' }, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx); return await r.json() as any }
const events = () => env.CALENDAR_DB.raw.prepare('SELECT id, start_at FROM calendar_events').all()
async function booked(extra = {}) { env.SCHEDULE_APPROVAL = 'off'; const made = await call('POST', '/jobs', { title: 'Reroof Lee', location: '1 Oak St', service: 'Installation', assignee: 'Crew A', notes: 'Old note', departmentKey: 'operations', acculynxJobId: 'acx-1', timing: { date: '2027-03-02', time: 540, minutes: 120 }, ...extra }); env.SCHEDULE_APPROVAL = 'on'; return made.job.id as string }

describe('an email asks on the board', () => {
  it('a new job waits as a proposed card with the sender on it, and writes no event; accepting books it', async () => {
    const sent = await rpc().askFromEmail(ask()); expect(sent).toEqual({ requestId: 'CR-000101', label: expect.any(String) })
    expect(requests[0]).toMatchObject({ source: 'board', kind: 'book', requester: { email: 'sender@example.com', name: 'Sender' }, acculynxId: 'acx-1', crew: 'Crew A', date: '2027-03-02', days: 1, time: 420, minutes: 480, original: null })
    expect(events()).toEqual([]); const board = await call('GET', '/board?from=2027-03-01&to=2027-03-07'); expect(board.pending).toMatchObject([{ requestId: 'CR-000101', requester: 'Sender', assignee: 'Crew A', date: '2027-03-02' }])
    expect(await rpc().applyApprovedChange({ requestId: 'CR-000101', boardEventId: requests[0].boardEventId!, date: '2027-03-02', days: 1, time: 420, minutes: 480, assignee: 'Crew A', service: 'Installation' })).toMatchObject({ ok: true })
    const after = await call('GET', '/board?from=2027-03-01&to=2027-03-07'); expect(after.pending).toEqual([]); expect(after.jobs).toMatchObject([{ title: 'Job 1 · Lee', notes: 'Side gate', assignee: 'Crew A' }])
  })
  it('several days are one all-day request', async () => {
    await rpc().askFromEmail(ask({ lastDate: '2027-03-04', time: null, minutes: 0 })); expect(requests[0]).toMatchObject({ days: 3, time: null })
  })
  it('an inspection waits too: an email never writes', async () => {
    expect(await rpc().askFromEmail(ask({ service: 'Inspection', assignee: 'Office Person' }))).toMatchObject({ requestId: expect.any(String) }); expect(events()).toEqual([])
  })
  it('a move adds its note above the old one, says the old day, and stays in the job\'s own department', async () => {
    const id = await booked(); env.CALENDAR_DB.raw.prepare("UPDATE calendar_events SET department_key='general' WHERE id=?").run(id)
    expect(await rpc().askFromEmail(ask({ eventId: id, date: '2027-03-03', lastDate: '2027-03-03', time: 540, minutes: 120 }))).toMatchObject({ requestId: expect.any(String) })
    expect(requests[0]).toMatchObject({ kind: 'move', boardEventId: id, original: { date: '2027-03-02', crew: 'Crew A' } }); expect(String((events()[0] as any).start_at)).toContain('2027-03-02')
    await rpc().applyApprovedChange({ requestId: 'CR-000101', boardEventId: id, date: '2027-03-03', days: 1, time: 540, minutes: 120, assignee: 'Crew A', service: 'Installation' })
    expect(env.CALENDAR_DB.raw.prepare('SELECT department_key FROM calendar_events WHERE id=?').get(id)).toMatchObject({ department_key: 'general' }); expect(JSON.stringify(env.CALENDAR_DB.raw.prepare('SELECT * FROM calendar_events e JOIN dispatch_jobs d ON d.id=e.id').all())).toContain('Side gate\\n\\nBefore: Old note')
    expect(String((events()[0] as any).start_at)).toContain('2027-03-03')
  })
})

describe('refused, with nothing written', () => {
  const refused = async (o: Partial<EmailAsk>, text: string) => { expect(await rpc().askFromEmail(ask(o))).toEqual({ error: expect.stringContaining(text) }); expect(env.CALENDAR_DB.raw.prepare('SELECT * FROM pending_changes').all()).toEqual([]) }
  it('crew work called an inspection, new or moved, as on the board; a real inspection goes on', async () => {
    await booked({ acculynxJobId: 'acx-2' }); await refused({ title: 'Tear-off Lee', service: 'Inspection', date: '2027-03-09', lastDate: '2027-03-09' }, 'sounds like crew work')
    env.SCHEDULE_APPROVAL = 'off'; const made = await call('POST', '/jobs', { title: 'Tear-off Lee', service: 'Inspection', assignee: 'Crew A', departmentKey: 'operations', acculynxJobId: 'acx-1', timing: { date: '2027-03-10', time: 540, minutes: 60 }, allowDuplicate: true }); env.SCHEDULE_APPROVAL = 'on'
    await refused({ eventId: made.job.id, date: '2027-03-11', lastDate: '2027-03-11' }, 'sounds like crew work')
    expect(await rpc().askFromEmail(ask({ title: 'Inspection after tear-off', service: 'Inspection', date: '2027-03-09', lastDate: '2027-03-09' }))).toMatchObject({ requestId: expect.any(String) })
  })
  it('a day that needs a reason says where to give it', async () => { await refused({ date: '2027-03-06', lastDate: '2027-03-06' }, "An email can't give that reason: enter it on the calendar.") })
  it('a busy crew, a day off, material missing, Work Orders saying no', async () => {
    await booked({ acculynxJobId: 'acx-2' }); await refused({ time: 540 }, 'Crew A'); await refused({ date: '2027-03-06', lastDate: '2027-03-06' }, 'Saturday')
    ready = { ok: false, needsMaterial: true, reasons: ['No tiles yet.'], earliest: null, exception: null, workOrders: ['WO-1'] }; await refused({ date: '2027-03-09', lastDate: '2027-03-09' }, 'No tiles yet'); ready = READY
    answer = { id: null, status: 'refused', message: 'Not known.' }; await refused({ date: '2027-03-09', lastDate: '2027-03-09' }, 'Not known')
  })
  it('the same day again, another job\'s entry, a canceled entry, approvals off', async () => {
    const id = await booked(); await refused({ eventId: id, time: 540, minutes: 120 }, 'already on the calendar')
    await refused({ eventId: id, acculynxId: 'acx-9' }, 'changed on the calendar'); await refused({ eventId: 'nope' }, 'changed on the calendar')
    env.CALENDAR_DB.raw.prepare("UPDATE dispatch_jobs SET status='Canceled' WHERE id=?").run(id); await refused({ eventId: id }, 'changed on the calendar')
    env.SCHEDULE_APPROVAL = 'off'; await refused({}, 'Approvals are off'); expect(requests).toEqual([])
  })
  it('can\'t be reached from the internet', async () => {
    const r = await worker.fetch(new Request(`${ORIGIN}/api/dispatch/askFromEmail`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json', cookie: 'hub_session=office' }, body: JSON.stringify(ask()) }), env, ctx); expect(r.status).toBe(404); expect(requests).toEqual([])
  })
})
