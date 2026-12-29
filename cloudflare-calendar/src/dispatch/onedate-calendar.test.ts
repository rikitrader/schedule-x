// One date per job (red team 2026-12-28): what the calendar does so AccuLynx, Work Orders and the Crew app stay on it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Temporal } from 'temporal-polyfill'
import worker from '../worker'
import type { Env } from '../tenant'
import { __resetHubCache } from '../hub'
import { catchUp, missedByLastSync, runAccuLynxSync, versionOf, type OutboxFn } from '../acculynx-sync'
import { calendarSchema, createD1 } from '../test/d1'
import { sha256 } from '../util'
import { jobDays, takeOff } from './email-booking'
import { applyApprovedChange, clearPending } from './approved'
import { isProduction } from './approval'

const seeds = import.meta.glob('../../seeds/*.sql', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
const repair = (import.meta.glob('../../migrations/0010*.sql', { query: '?raw', import: 'default', eager: true }) as Record<string, string>)['../../migrations/0010_acculynx_not_edited.sql']
const ORIGIN = 'https://calendar.example'; const WS = 'workspace-test-1'; const TZ = 'America/Los_Angeles'; const SECRET = 'calendar-sync-secret-that-is-at-least-32-bytes'
const LEVELS: Record<string, { level: number; departments: string[] }> = { owner: { level: 1, departments: [] }, office: { level: 3, departments: ['operations', 'sales'] }, viewer: { level: 4, departments: ['operations'] } }
type TestEnv = Env & { CALENDAR_DB: ReturnType<typeof createD1> }
const ctx = { waitUntil: (promise: Promise<unknown>) => void promise.catch(() => undefined) } as unknown as ExecutionContext

function makeEnv(extra: Record<string, unknown> = {}) {
  const db = createD1(...calendarSchema, seeds['../../seeds/wcpr.sql'])
  db.raw.prepare("INSERT INTO calendar_workspaces (id,name,source,created_at,updated_at) VALUES (?,'WCPR','crm','2026-01-01','2026-01-01')").run(WS)
  return { CALENDAR_DB: db, AUTH_MODE: 'employee', BRAND_KIT: 'wcpr', WORKSPACE_ID: WS, LOCALE: 'en', TIMEZONE: TZ, BRAND_NAME: 'WCPR', HUB_PROJECT: 'wcpr', HUB_LOGIN_URL: 'https://hub.example/login', CALENDAR_SYNC_SECRET: SECRET,
    HUB: { verify: async (cookie: string) => { const name = cookie.split('=')[1]; const user = LEVELS[name]; return user ? { ok: true, project: 'wcpr', sessionId: name, userId: name, email: `${name}@example.com`, name, allowed: true, levelName: '', ...user } : { ok: false, project: 'wcpr', reason: 'no_session' } }, sessionActive: async () => true }, ...extra } as unknown as TestEnv
}
let env: TestEnv
beforeEach(() => { __resetHubCache(); env = makeEnv() })
afterEach(() => vi.unstubAllGlobals())

async function call(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = { cookie: 'hub_session=office' }, on: TestEnv = env) {
  const response = await worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers: { origin: ORIGIN, 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }), on, ctx)
  return { status: response.status, body: response.status === 204 ? null : await response.json() as any }
}
const dispatch = (user: string, method: string, path: string, body?: unknown, on: TestEnv = env) => call(`/api/dispatch${path}`, method, body, { cookie: `hub_session=${user}` }, on)
const job = (title: string, date: string, time = 540, extra = {}) => ({ title, location: '12 Oak St, Glendale, CA 91206', service: 'Repair', assignee: 'Crew A', departmentKey: 'operations', timing: { date, time, minutes: 60 }, ...extra })
const count = (sql: string, on: TestEnv = env) => Number(Object.values(on.CALENDAR_DB.raw.prepare(sql).get() as object)[0])
const readiness = (answer: unknown) => ({ WORKORDERS: { readiness: vi.fn(async () => { if (answer instanceof Error) throw answer; return answer }) } })
const READY = { ok: true, needsMaterial: true, reasons: [], earliest: null, exception: null, workOrders: ['WO-1'] }

const outbox: OutboxFn = (e, workspaceId, eventId, type, payload, now) => e.CALENDAR_DB.prepare("INSERT INTO calendar_webhook_outbox (id,workspace_id,event_id,event_type,payload_json,status,attempts,next_attempt_at,created_at,updated_at) VALUES (?,?,?,?,?,'pending',0,?,?,?)").bind(crypto.randomUUID(), workspaceId, eventId, type, JSON.stringify(payload), now, now, now)
type Appt = { id: string; start: string; end: string; allDay?: string; eventType?: string; jobId?: string | null; title?: string }
/** The sync with approval on, a Work Orders double that puts everything on the waiting list, and one AccuLynx crew calendar. */
function world() {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-28T14:00:00Z') })
  let n = 0; let off = false; const breaks = new Set<string>(); const asked: any[] = []; const list: Appt[] = []
  const on = makeEnv({ SCHEDULE_APPROVAL: 'on', ACCULYNX_SYNC: 'true', ACCULYNX_API_KEY: 'k', ACCULYNX_CALENDAR_DEPARTMENTS: JSON.stringify({ 'Crew A': 'operations' }), CREW: { catalog: async () => ({ crews: [{ id: 'ca', name: 'Crew A' }] }) },
    WORKORDERS: { readiness: async () => READY, requestSchedule: async (q: any) => { if (breaks.has(q.date)) throw new Error('down'); asked.push(q); return q.kind === 'cancel' ? { id: null, status: 'applied_immediately', message: '' } : { id: `CR-T${++n}`, status: 'waiting', message: '' } } } })
  on.CALENDAR_DB.raw.prepare("INSERT INTO acculynx_sync_state (key,value,updated_at) VALUES ('backfill_cursor','2099-01-01','x')").run()
  vi.stubGlobal('fetch', async (input: string) => { if (off) return new Response('x', { status: 500 }); const url = new URL(input); if (url.pathname.endsWith('/calendars')) return Response.json({ count: 1, items: [{ id: 'A', name: 'Crew A' }] }); const from = url.searchParams.get('startDate')!; const to = url.searchParams.get('endDate')!; const items = list.filter((a) => a.start.slice(0, 10) >= from && a.start.slice(0, 10) <= to).map((a) => ({ title: 'Reroof', location: '1 Elm St', notes: '', allDay: 'False', eventType: 'CrewLabor', jobId: 'job-9', ...a })); return Response.json({ count: items.length, items }) })
  const later = (time: string) => vi.setSystemTime(new Date(time))
  const sync = async (time: string) => { later(time); return await runAccuLynxSync(on, outbox, new Date()) as any }
  const set = (...a: Appt[]) => { list.splice(0, list.length, ...a) }
  const approve = (id: string, date: string, days = 1, time: number | null = 540) => applyApprovedChange(on, { requestId: id, boardEventId: null, date, days, time, minutes: time === null ? 0 : 120, assignee: 'Crew A', service: 'Installation' })
  const board = () => on.CALENDAR_DB.raw.prepare('SELECT id, start_at, end_at, status FROM dispatch_schedule ORDER BY start_at').all().map((r) => `${String(r.start_at).slice(0, 10)} ${r.status}`)
  const id = () => String(on.CALENDAR_DB.raw.prepare('SELECT id FROM calendar_events').get()!.id)
  const banner = async () => (await missedByLastSync(on)).map((m) => m.message).join(' | ')
  const count = () => Number(on.CALENDAR_DB.raw.prepare('SELECT COUNT(*) AS n FROM calendar_events').get()!.n); const down = (v: boolean) => { off = v }
  return { count, breaks, down, on, asked, set, sync, later, approve, board, id, banner }
}
const at = (day: string, x: Partial<Appt> = {}): Appt => ({ id: 'a1', start: `${day}T17:00:00Z`, end: `${day}T19:00:00Z`, ...x })
const allDay = (from: string, until: string): Appt => ({ id: 'a1', start: `${from}T08:00:00Z`, end: `${until}T08:00:00Z`, allDay: 'True' })
afterEach(() => vi.useRealTimers())

describe('one date per job', () => {
  it('two syncs at once add a visit once; a failed run keeps the line; entries that always fail do not block the others', async () => {
    const visit = world(); visit.set(at('2027-01-13', { id: 'v1', eventType: 'Appointment', title: 'Inspection', start: '2027-01-13T17:00:00Z' })); visit.later('2026-12-28T14:00:00Z')
    const both = await Promise.all([runAccuLynxSync(visit.on, outbox), runAccuLynxSync(visit.on, outbox)]); expect(both.filter((r) => 'skipped' in r)).toHaveLength(1)
    expect(await visit.count()).toBe(1); expect(await runAccuLynxSync(visit.on, outbox)).toMatchObject({ ok: true })
    const w = world(); w.set(...[11, 12, 13, 14].map((d) => at(`2027-01-${d}`, { id: `n${d}`, title: `Job ${d}` }))); w.breaks.add('2027-01-11').add('2027-01-12')
    await w.sync('2026-12-28T14:00:00Z'); w.down(true); w.later('2026-12-28T14:03:00Z'); expect(await catchUp(w.on, outbox)).toMatchObject({ ok: false, waitingTurn: 2 }); w.down(false)
    w.later('2026-12-28T14:08:00Z'); await catchUp(w.on, outbox); expect(w.asked.map((q) => q.date)).toEqual(expect.arrayContaining(['2027-01-13', '2027-01-14']))
  })
  it('AccuLynx drops a crew date: a refusal that says keep leaves the entry here and on the banner; any other cancel answer removes it', async () => {
    for (const keep of [true, false]) {
      const w = world(); w.set(at('2027-01-12', { title: 'Job 12' })); await w.sync('2026-12-28T14:00:00Z'); await w.approve('CR-T1', '2027-01-12'); await w.sync('2026-12-28T14:30:00Z'); expect(w.board()).toEqual(['2027-01-12 Scheduled'])
      ;(w.on as any).WORKORDERS.requestSchedule = async (q: any) => q.kind === 'cancel' ? { id: null, status: 'refused', message: 'Gone from AccuLynx, nothing changed here.', ...(keep ? { keep: true } : {}) } : { id: null, status: 'refused', message: 'no' }
      w.set(at('2027-02-20', { id: 'other', title: 'Other' })); for (const time of ['2026-12-28T20:00:00Z', '2026-12-29T02:00:00Z']) await w.sync(time)
      expect(w.board()).toEqual(keep ? ['2027-01-12 Scheduled'] : []); if (keep) expect(await w.banner()).toContain('Gone from AccuLynx')
    }
  })
  it('Work Orders down: a crew date gone from AccuLynx stays here until it answers', async () => {
    const w = world(); w.set(at('2027-01-12', { title: 'Job 12' })); await w.sync('2026-12-28T14:00:00Z'); await w.approve('CR-T1', '2027-01-12'); await w.sync('2026-12-28T14:30:00Z')
    const wo = (w.on as any).WORKORDERS; const answers = wo.requestSchedule; wo.requestSchedule = async () => { throw new Error('down') }; w.set(at('2027-02-20', { id: 'other', title: 'Other' })); await w.sync('2026-12-28T20:00:00Z')
    expect(w.board()).toEqual(['2027-01-12 Scheduled']); expect(Number(w.on.CALENDAR_DB.raw.prepare('SELECT COUNT(*) AS n FROM unlogged_cancels').get()!.n)).toBe(0)
    wo.requestSchedule = answers; await w.sync('2026-12-29T02:00:00Z'); expect(w.board()).toEqual([])
  })
  it('one AccuLynx calendar that comes back empty removes nothing; a visit without an end time does not stop the others', async () => {
    const w = world(); const visits = Array.from({ length: 8 }, (_, i) => at(`2027-01-${11 + i}`, { id: `v${i}`, eventType: 'Appointment', title: `Inspection ${i}` })); w.set(...visits); await w.sync('2026-12-28T14:00:00Z'); expect(w.count()).toBe(8)
    w.set(); await w.sync('2026-12-28T20:00:00Z'); expect(w.count()).toBe(8); expect(await w.banner()).toContain('gone from AccuLynx all at once')
    w.set(...visits.slice(1)); await w.sync('2026-12-29T02:00:00Z'); expect(w.count()).toBe(8); expect(await w.banner()).toContain('gone from AccuLynx all at once') // the one that did not come back stays, listed, until a person cancels it
    const left = w.on.CALENDAR_DB.raw.prepare("SELECT event_id AS id FROM acculynx_appointments WHERE appointment_id='v0'").get()!.id; expect((await dispatch('office', 'PUT', `/jobs/${left}`, { status: 'Canceled', reason: 'off' }, w.on)).status).toBe(200)
    w.set(...visits.slice(1), at('2027-01-20', { id: 'bad', end: null as never, title: 'No end' }), at('2027-01-21', { id: 'good', eventType: 'Appointment', title: 'Inspection good' })); expect(await w.sync('2026-12-29T14:00:00Z')).toMatchObject({ ok: true, created: 1 }); expect(await w.banner()).toContain('no usable start or end time')
  })
  it('entries the CRM only re-stamped follow AccuLynx again after the repair; one a person changed does not', async () => {
    const w = world(); const visit = (id: string, hour: number) => at('2027-01-13', { id, eventType: 'Appointment', title: `Inspection ${id}`, start: `2027-01-13T${hour}:00:00Z`, end: `2027-01-13T${hour + 1}:00:00Z` })
    w.set(visit('a', 17), visit('b', 17), visit('c', 17)); await w.sync('2026-12-28T14:00:00Z'); const db = w.on.CALENDAR_DB.raw, start = (id: string) => String(db.prepare('SELECT e.start_at AS s FROM calendar_events e JOIN acculynx_appointments a ON a.event_id=e.id WHERE a.appointment_id=?').get(id)!.s).slice(11, 13)
    db.exec("UPDATE calendar_events SET source='crm', updated_at='2026-12-28T15:00:00.000Z'"); db.exec("INSERT INTO calendar_audit_log (id,actor,action,department_key,target,created_at) SELECT 'p','user:x','job.updated','general',event_id,'2026-12-28T14:30:00.000Z' FROM acculynx_appointments WHERE appointment_id='b'")
    w.set(visit('a', 19), visit('b', 19), visit('c', 17)); await w.sync('2026-12-28T20:00:00Z'); expect([start('a'), start('b')]).toEqual(['09', '09']) // both taken for edited
    db.exec(repair); db.exec(repair); await w.sync('2026-12-29T02:00:00Z'); expect([start('a'), start('b'), start('c')]).toEqual(['11', '09', '09'])
  })
  it('the crew app down: an old crew visit gone from AccuLynx waits instead of being removed without asking', async () => {
    const w = world(); w.set(at('2027-01-12', { id: 'v', eventType: 'Appointment', title: 'Install shingles', jobId: null })); (w.on as any).SCHEDULE_APPROVAL = 'off'; await w.sync('2026-12-28T14:00:00Z'); (w.on as any).SCHEDULE_APPROVAL = 'on'
    const crew = (w.on as any).CREW; (w.on as any).CREW = { catalog: async () => { throw new Error('down') } }; w.set(at('2027-02-20', { id: 'o', eventType: 'Appointment', title: 'Inspection' })); await w.sync('2026-12-28T20:00:00Z')
    expect(w.board()).toContain('2027-01-12 Scheduled'); expect(w.asked).toHaveLength(0); expect(await w.banner()).toContain('the Crew app did not answer')
    ;(w.on as any).CREW = crew; await w.sync('2026-12-29T02:00:00Z'); expect(w.asked.map((q: any) => q.kind)).toEqual(['cancel']); expect(w.board()).not.toContain('2027-01-12 Scheduled')
  })
  it('an entry already here whose AccuLynx time breaks stays as it is; the others follow', async () => {
    const w = world(); const v = (d: string, id: string, extra = {}) => at(d, { id, eventType: 'Appointment', title: 'Inspection', ...extra }); w.set(v('2027-01-11', 'x'), v('2027-01-12', 'y')); await w.sync('2026-12-28T14:00:00Z')
    w.set(v('2027-01-11', 'x', { end: null }), v('2027-01-15', 'y')); expect(await w.sync('2026-12-28T20:00:00Z')).toMatchObject({ ok: true }); expect(w.board()).toEqual(['2027-01-11 Scheduled', '2027-01-15 Scheduled']); expect(await w.banner()).toContain('no usable start or end time')
  })
  it('removals Work Orders refuses every time do not keep a new date or a third removal from being asked', async () => {
    const w = world(); const days = ['2027-01-11', '2027-01-12', '2027-01-13']; w.set(...days.map((d) => at(d, { id: d, title: `Job ${d}` }))); await w.sync('2026-12-28T14:00:00Z'); w.later('2026-12-28T14:10:00Z'); await catchUp(w.on, outbox)
    for (const [i, d] of days.entries()) await w.approve(`CR-T${i + 1}`, d); await w.sync('2026-12-28T15:00:00Z'); expect(w.board()).toHaveLength(3); w.asked.length = 0
    ;(w.on as any).WORKORDERS.requestSchedule = async (q: any) => { w.asked.push(q); return { id: null, status: 'refused', keep: true, message: 'nothing changed here' } }
    w.set(at('2027-01-20', { id: 'new', title: 'Job new' })); await w.sync('2026-12-28T20:00:00Z'); let ran = 0
    for (let m = 5; m <= 120; m += 5) { w.later(new Date(Date.parse('2026-12-28T20:00:00Z') + m * 60_000).toISOString()); if (!(await catchUp(w.on, outbox) as any).skipped) ran += 1 }
    expect(new Set(w.asked.map((q: any) => `${q.kind} ${q.date}`)).size).toBe(4); expect(ran).toBeLessThanOrEqual(2); expect(w.board()).toHaveLength(3)
  })
  it('the warning about an empty AccuLynx calendar goes away once its entries are canceled here', async () => {
    const w = world(); const v = (d: string, id: string) => at(d, { id, eventType: 'Appointment', title: `Inspection ${id}` }); w.set(...Array.from({ length: 8 }, (_, i) => v(`2027-01-${11 + i}`, `v${i}`))); await w.sync('2026-12-28T14:00:00Z'); w.set(); await w.sync('2026-12-28T20:00:00Z'); expect(await w.banner()).toContain('all at once')
    for (const r of w.on.CALENDAR_DB.raw.prepare('SELECT id FROM calendar_events').all()) expect((await dispatch('office', 'PUT', `/jobs/${r.id}`, { status: 'Canceled', reason: 'off' }, w.on)).status).toBe(200)
    w.set(v('2027-02-01', 'n1'), v('2027-02-02', 'n2')); await w.sync('2026-12-29T02:00:00Z'); expect(await w.banner()).not.toContain('all at once'); w.set(v('2027-02-01', 'n1')); await w.sync('2026-12-29T14:00:00Z'); expect(w.board()).not.toContain('2027-02-02 Scheduled')
  })
  it('canceling some entries of an empty AccuLynx calendar never removes the others, however many; when it recovers, all are the same entries', async () => {
    const v = (i: number, prefix = 'v') => at(new Date(Date.UTC(2027, 0, 11 + i)).toISOString().slice(0, 10), { id: `${prefix}${i}`, eventType: 'Appointment', title: `Inspection ${i}` })
    for (const [total, left, off] of [[8, 0, 3], [8, 0, 7], [12, 3, 6], [20, 9, 2], [30, 0, 12]]) {
      const w = world(); const visits = Array.from({ length: total }, (_, i) => v(i)); w.set(...visits); await w.sync('2026-12-28T14:00:00Z'); w.set(...visits.slice(0, left)); await w.sync('2026-12-28T20:00:00Z')
      const ids = () => w.on.CALENDAR_DB.raw.prepare('SELECT id FROM dispatch_schedule ORDER BY start_at').all().map((r) => String(r.id)); const first = ids(); expect(first).toHaveLength(total)
      for (const id of first.slice(left, left + off)) expect((await dispatch('office', 'PUT', `/jobs/${id}`, { status: 'Canceled', reason: 'off' }, w.on)).status).toBe(200)
      const live = () => w.board().filter((x) => !x.endsWith('Canceled')).length
      for (const time of ['2026-12-29T02:00:00Z', '2026-12-29T14:00:00Z']) { await w.sync(time); expect(live()).toBe(total - off); expect(await w.banner()).toContain('all at once') }
      w.set(...visits); await w.sync('2026-12-29T20:00:00Z'); expect(ids()).toEqual(first); expect(live()).toBe(total - off); expect(await w.banner()).not.toContain('all at once')
      w.set(...visits.slice(0, -1)); await w.sync('2026-12-30T02:00:00Z'); expect(live()).toBe(total - off - 1) // a normal removal works again
    }
  })
  it('an outage that grows holds the further losses too; once the held entries are settled, removals work again', async () => {
    const v = (i: number) => at(new Date(Date.UTC(2027, 0, 11 + i)).toISOString().slice(0, 10), { id: `v${i}`, eventType: 'Appointment', title: `Inspection ${i}` }); const day = (n: number) => new Date(Date.parse('2026-12-28T14:00:00Z') + n * 6 * 3_600_000).toISOString()
    for (const [total, ...runs] of [[20, 9, 4], [12, 4, 2], [8, 0, 5, 1]]) {
      const w = world(); const visits = Array.from({ length: total }, (_, i) => v(i)); let n = 0; w.set(...visits); await w.sync(day(n++)); for (const left of runs) { w.set(...visits.slice(0, left)); await w.sync(day(n++)); expect(w.count()).toBe(total) }
      w.set(...visits); await w.sync(day(n++)); w.set(...visits.slice(1)); await w.sync(day(n++)); expect(w.count()).toBe(total - 1)
    }
  })
  it('an entry that always fails is asked again less and less often', async () => {
    const w = world(); w.set(at('2027-01-11', { id: 'n1', title: 'Job 11' })); w.breaks.add('2027-01-11'); await w.sync('2026-12-28T14:00:00Z'); let runs = 0
    for (let m = 3; m <= 600; m += 5) { w.later(new Date(Date.parse('2026-12-28T14:00:00Z') + m * 60_000).toISOString()); if (!('skipped' in await catchUp(w.on, outbox))) runs++ }
    expect(runs).toBeGreaterThan(3); expect(runs).toBeLessThan(10)
    w.breaks.clear(); w.later('2026-12-29T04:00:00Z'); await catchUp(w.on, outbox); w.later('2026-12-29T04:05:00Z'); expect(await catchUp(w.on, outbox)).toEqual({ skipped: true }); expect(w.asked.map((q) => q.date)).toContain('2027-01-11')
  })
  it('asks two at a time and takes the rest a few minutes later; an old entry without a type is not rewritten', async () => {
    const w = world(); w.set(...[11, 12, 13].map((d) => at(`2027-01-${d}`, { id: `n${d}`, title: `Job ${d}` }))); expect(await w.sync('2026-12-28T14:00:00Z')).toMatchObject({ held: 2, waitingTurn: 1 }); expect(w.asked.map((q) => q.date)).toEqual(['2027-01-11', '2027-01-12']); expect(await w.banner()).toContain('Waiting its turn')
    w.later('2026-12-28T14:03:00Z'); expect(await catchUp(w.on, outbox)).toMatchObject({ waitingTurn: 0 }); expect(w.asked).toHaveLength(3); expect(await catchUp(w.on, outbox)).toEqual({ skipped: true })
    const event = (type: string) => ({ title: 'x', start: 'a', end: 'b', isAllDay: false, calendarId: 'team' as const, description: `Calendar: Ana · ${type}\nAccuLynx #1`, location: '', departmentKey: 'sales' }); expect(versionOf(event('Untyped'))).toBe(versionOf(event('Appointment'))); expect(versionOf(event('CrewLabor'))).not.toBe(versionOf(event('Appointment')))
  })
  it('asks for approval when AccuLynx changes a day the board already moved, and lists the difference after a no', async () => {
    const w = world(); w.set(at('2027-01-13')); await w.sync('2026-12-28T14:00:00Z'); await w.approve('CR-T1', '2027-01-13')
    w.later('2026-12-28T15:00:00Z'); const moved = await dispatch('owner', 'PUT', `/jobs/${w.id()}`, { timing: { date: '2027-01-15', time: 540, minutes: 120 }, reason: 'Rain' }, w.on); expect(moved.status).toBe(202)
    await w.approve('CR-T2', '2027-01-15'); w.set(at('2027-01-20')); expect(await w.sync('2026-12-28T20:00:00Z')).toMatchObject({ held: 1, conflicts: 0 })
    expect(w.asked.at(-1)).toMatchObject({ source: 'acculynx', kind: 'move', date: '2027-01-20', original: { date: '2027-01-15' } }); expect(w.board()).toEqual(['2027-01-15 Scheduled'])
    await clearPending(w.on, { requestId: 'CR-T3', status: 'rejected' }); await w.sync('2026-12-29T01:00:00Z'); expect(w.asked).toHaveLength(3); expect(await w.banner()).toContain('AccuLynx says Jan 20, this calendar says Jan 15')
    w.set(); await w.sync('2026-12-29T14:00:00Z'); expect(w.board()).toEqual(['2027-01-15 Scheduled']); expect(await w.banner()).toContain('AccuLynx no longer has it')
  })
  it('a date in AccuLynx changes nothing here; the reminder stops once the job is entered for those days', async () => {
    const w = world(); const ask = vi.fn(async (q: any) => (q.source === 'acculynx' ? { id: null, status: 'refused', message: 'If it is right, enter it on this calendar.' } : { id: null, status: 'applied_immediately', message: '' })); w.on.WORKORDERS!.requestSchedule = ask as never
    w.set(at('2027-01-13', { jobId: 'job-1' })); expect(await w.sync('2026-12-28T14:00:00Z')).toMatchObject({ refused: 1 }); expect(w.board()).toEqual([]); expect(await w.banner()).toContain('enter it on this calendar')
    const booked = await dispatch('owner', 'POST', '/jobs', { ...job('Install', '2027-01-13'), service: 'Installation', acculynxJobId: 'job-1', reason: 'Customer ready' }, w.on); expect(booked.status).toBe(201)
    const calls = ask.mock.calls.length; await w.sync('2026-12-28T20:00:00Z'); expect(ask.mock.calls.length).toBe(calls); expect(await w.banner()).toBe(''); expect(w.board()).toEqual(['2027-01-13 Scheduled'])
    w.set(at('2027-01-20', { jobId: 'job-1' })); await w.sync('2026-12-29T14:00:00Z'); expect(w.board()).toEqual(['2027-01-13 Scheduled']); expect(await w.banner()).toContain('enter it on this calendar')
  })
  it('a roof of several days is one entry on the board, and the next morning stays free', async () => {
    const w = world(); const ask = vi.fn(async (_q: any) => ({ id: null, status: 'applied_immediately', message: '' })); w.on.WORKORDERS!.requestSchedule = ask as never
    const send = (timing: unknown, x = {}, path = '/jobs', method = 'POST') => dispatch('owner', method, path, { ...job('Install', '2027-01-12'), service: 'Installation', acculynxJobId: 'job-1', reason: 'Customer ready', timing, ...x }, w.on)
    expect((await send({ date: '2027-01-12', lastDate: '2027-01-11', time: null })).status).toBe(400); expect((await send({ date: '2027-01-12', lastDate: '2027-02-12', time: null })).status).toBe(400); expect((await send({ date: '2027-01-12', lastDate: '2027-02-31', time: null })).status).toBe(400)
    const weekend = await send({ date: '2027-01-14', lastDate: '2027-01-18', time: null }); expect(weekend.status).toBe(409); expect(JSON.stringify(weekend.body)).toContain('add a second one'); expect(w.board()).toEqual([])
    const made = await send({ date: '2027-01-12', lastDate: '2027-01-14', time: null }); expect(made.status).toBe(201); const { job: saved } = made.body as { job: { id: string; date: string; lastDate: string; allDay: boolean } }
    expect(saved).toMatchObject({ date: '2027-01-12', lastDate: '2027-01-14', allDay: true }); expect(ask.mock.calls.at(-1)![0]).toMatchObject({ kind: 'book', date: '2027-01-12', days: 3, time: null })
    expect((await send({ date: '2027-01-14', time: 540, minutes: 60 }, { title: 'Other', allowDuplicate: true })).status).toBe(409)
    expect((await send({ date: '2027-01-15', time: null }, { title: 'Next', allowDuplicate: true })).status).toBe(201)
    expect((await send({ date: '2027-01-13', lastDate: '2027-01-15', time: null }, {}, `/jobs/${saved.id}`, 'PUT')).status).toBe(409)
    expect((await send({ date: '2027-01-12', lastDate: '2027-01-13', time: null }, {}, `/jobs/${saved.id}`, 'PUT')).status).toBe(200); expect(ask.mock.calls.at(-1)![0]).toMatchObject({ kind: 'move', date: '2027-01-12', days: 2 })
  })
  it('a job canceled here that AccuLynx gives a new day is asked for again', async () => {
    const w = world(); w.set(at('2027-01-13')); await w.sync('2026-12-28T14:00:00Z'); await w.approve('CR-T1', '2027-01-13'); w.later('2026-12-28T15:00:00Z')
    expect((await dispatch('owner', 'PUT', `/jobs/${w.id()}`, { status: 'Canceled', reason: 'Rain' }, w.on)).status).toBe(200)
    w.set(at('2027-01-20')); await w.sync('2026-12-28T20:00:00Z'); expect(w.asked.at(-1)).toMatchObject({ kind: 'book', date: '2027-01-20', original: null })
    expect(await w.approve('CR-T2', '2027-01-20')).toEqual({ ok: true }); expect(w.board()).toEqual(['2027-01-20 Scheduled'])
  })
  it('crew work nobody approved is not written once its day passed; a job under way still asks', async () => {
    const w = world(); w.set(allDay('2027-01-04', '2027-01-09')); await w.sync('2026-12-28T14:00:00Z'); await clearPending(w.on, { requestId: 'CR-T1', status: 'expired' })
    for (const day of ['05', '10', '12']) await w.sync(`2027-01-${day}T14:00:00Z`); expect(w.board()).toEqual([])
    const v = world(); v.set(allDay('2027-01-04', '2027-01-09')); await v.sync('2026-12-28T14:00:00Z'); await v.approve('CR-T1', '2027-01-04', 5, null)
    v.set(allDay('2027-01-04', '2027-01-07')); expect(await v.sync('2027-01-05T14:00:00Z')).toMatchObject({ held: 1, updated: 0 }); expect(v.asked.at(-1)).toMatchObject({ kind: 'move', days: 3 })
  })
  it('a visit moved in AccuLynx after somebody edited it here follows AccuLynx, keeps the board text and is no longer Confirmed', async () => {
    const w = world(); const visit = (day: string) => at(day, { eventType: 'Appointment', jobId: null }); w.on.CREW = { catalog: async () => ({ crews: [] }) } as any; w.set(visit('2027-01-13')); await w.sync('2026-12-28T14:00:00Z'); expect(w.board()).toEqual(['2027-01-13 Scheduled'])
    w.later('2026-12-28T15:00:00Z'); expect((await dispatch('owner', 'PUT', `/jobs/${w.id()}`, { title: 'Better title', status: 'Confirmed' }, w.on)).status).toBe(200)
    w.set(visit('2027-01-14')); await w.sync('2026-12-28T20:00:00Z'); expect(w.board()).toEqual(['2027-01-14 Scheduled']); expect(w.on.CALENDAR_DB.raw.prepare('SELECT title FROM calendar_events').get()!.title).toBe('Better title')
  })
  it('jobDays lists only live entries of the job; takeOff shortens, splits or cancels', async () => {
    const w = world(); w.set(allDay('2027-01-11', '2027-01-16')); await w.sync('2026-12-28T14:00:00Z'); await w.approve('CR-T1', '2027-01-11', 5, null)
    const days = async () => (await jobDays(w.on, 'job-9', '2027-01-01', '2027-02-01')).map((d) => `${d.date}..${d.lastDate}`); expect(await days()).toEqual(['2027-01-11..2027-01-15'])
    const off = (from: string, to: string) => jobDays(w.on, 'job-9', from, to).then((l) => takeOff(w.on, { ids: l.map((d) => d.id), from, to, by: 'boss@example.com' }))
    expect(await off('2027-01-13', '2027-01-13')).toEqual({ changed: 1 }); expect(await days()).toEqual(['2027-01-11..2027-01-12', '2027-01-14..2027-01-15'])
    await off('2027-01-11', '2027-01-11'); await off('2027-01-14', '2027-01-20'); expect(await days()).toEqual(['2027-01-12..2027-01-12']); expect(await jobDays(w.on, 'other', '2027-01-01', '2027-02-01')).toEqual([])
    await expect(jobDays(w.on, 'job-9', 'x', '2027-02-01')).rejects.toThrow('bad_range')
  })
  it('naming who does an installation or repair makes it crew work in any department', () => {
    expect(isProduction({ departmentKey: 'sales', service: 'Repair', serviceGuessed: false, assignee: 'Crew Z' })).toBe(true); expect(isProduction({ departmentKey: 'sales', service: 'Repair', serviceGuessed: false, assignee: ' ' })).toBe(false); expect(isProduction({ departmentKey: 'sales', service: 'Inspection', serviceGuessed: false, assignee: 'Crew Z' })).toBe(false)
  })
})
