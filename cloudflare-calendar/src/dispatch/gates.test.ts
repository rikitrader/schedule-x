import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Temporal } from 'temporal-polyfill'
import worker, { drainWebhookOutbox } from '../worker'
import type { Env } from '../tenant'
import { __resetHubCache } from '../hub'
import { runAccuLynxSync, type OutboxFn } from '../acculynx-sync'
import { calendarSchema, createD1 } from '../test/d1'
import { sha256 } from '../util'
import { bookFromEmail, cancelFromEmail, takeOff, scheduleForDays, type EmailBooking } from './email-booking'
import { nextOpening, redactMoney } from './rules'
import { holidaysIn, offDayReason, workingDays } from './work-calendar'

const seeds = import.meta.glob('../../seeds/*.sql', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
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
const mail: EmailBooking = { ref: 'cal-gate01', title: 'Job 1591 · Ana Ruiz', location: '12 Pine Ave, Sunland', service: 'Installation', date: '2027-12-23', time: 420, minutes: 480, days: 3, assignee: 'Crew A', notes: 'Tear off', by: 'office@example.com', acculynxId: 'acx-1591' }

describe('working days', () => {
  it('knows the federal holidays with their observed dates', () => {
    expect(Object.fromEntries(holidaysIn(2027))).toMatchObject({ '2027-01-01': "New Year's Day", '2027-01-18': 'Martin Luther King Jr. Day', '2027-05-31': 'Memorial Day', '2027-06-18': 'Juneteenth (observed)', '2027-07-05': 'Independence Day (observed)', '2027-11-25': 'Thanksgiving Day', '2027-12-24': 'Christmas Day (observed)', '2027-12-31': "New Year's Day (observed)" })
    expect(holidaysIn(2027).size).toBe(12); expect(holidaysIn(2026).size).toBe(11)
    expect([offDayReason('2027-03-06'), offDayReason('2027-03-07'), offDayReason('2027-03-08')]).toEqual(['Saturday', 'Sunday', null])
    expect(workingDays('2027-12-23', 4)).toEqual(['2027-12-23', '2027-12-27', '2027-12-28', '2027-12-29'])
  })
  it('the next opening skips an observed holiday', () => {
    expect(nextOpening([], 60, Date.parse('2027-07-02T16:10:00-07:00') / 1000, TZ)).toEqual({ date: '2027-07-06', time: 480 })
  })
})

describe('board saves', () => {
  it('needs a reason for a weekend or holiday date, and logs it', async () => {
    const refused = await dispatch('office', 'POST', '/jobs', job('Storm tarp', '2027-03-06'))
    expect(refused.status).toBe(409); expect(refused.body).toMatchObject({ offDay: 'Saturday' }); expect(refused.body.error).toContain('Mar 6 is a Saturday')
    expect((await dispatch('office', 'POST', '/jobs', job('Storm tarp', '2027-12-24'))).body.offDay).toBe('Christmas Day (observed)')
    expect((await dispatch('office', 'POST', '/jobs', job('Storm tarp', '2027-03-06', 540, { offDay: { reason: 'x' } }))).status).toBe(400)
    const made = await dispatch('office', 'POST', '/jobs', job('Storm tarp', '2027-03-06', 540, { offDay: { reason: 'Water coming in' } }))
    expect(made.status).toBe(201)
    expect(JSON.parse(String(env.CALENDAR_DB.raw.prepare("SELECT detail_json FROM calendar_audit_log WHERE action='job.created'").get()!.detail_json)).changes).toContain('Off-day override (Saturday): Water coming in')
    // Editing it without moving it needs no new reason.
    expect((await dispatch('office', 'PUT', `/jobs/${made.body.job.id}`, { notes: 'Bring tarps' })).status).toBe(200)
  })

  it('refuses a time the clock skips', async () => {
    const r = await dispatch('office', 'POST', '/jobs', job('Night', '2027-03-15', 150, { offDay: { reason: 'test only' } }))
    expect(r.status).toBe(201) // 2:30 AM exists on a normal Monday
    const skipped = await dispatch('office', 'POST', '/jobs', job('Night', '2027-03-14', 150, { assignee: 'Crew B', offDay: { reason: 'test only' } }))
    expect(skipped.status).toBe(400); expect(skipped.body.error).toContain('does not exist on Mar 14')
  })

  it('treats one crew typed two ways as the same crew', async () => {
    expect((await dispatch('office', 'POST', '/jobs', job('First', '2027-03-02'))).status).toBe(201)
    const clash = await dispatch('office', 'POST', '/jobs', job('Second', '2027-03-02', 600, { assignee: '  crew   a ' }))
    expect(clash.status).toBe(409); expect(clash.body.error).toContain('already has First')
  })

  it('shows a long reason to the end, not cut in the middle of a word', async () => {
    const why = `No work order is scheduled for this day (${'WO-9009-1 starts another day with Crew A, '.repeat(6)}). Book that crew here`
    const r = await dispatch('office', 'POST', '/jobs', job('Reroof', '2027-03-02', 540, { service: 'Installation', acculynxJobId: 'acx-9' }), makeEnv(readiness({ ok: false, needsMaterial: true, reasons: [why], earliest: null, exception: null, workOrders: ['WO-9'] })))
    expect(r.status).toBe(409); expect(r.body.error).toContain('Book that crew here')
  })

  it('blocks a dated install when material is not ready, with the earliest date', async () => {
    const blocked = makeEnv(readiness({ ok: false, needsMaterial: true, reasons: ['PO-77 not delivered'], earliest: '2027-03-09', exception: null, workOrders: ['WO-9'] }))
    const r = await dispatch('office', 'POST', '/jobs', job('Reroof', '2027-03-02', 540, { service: 'Installation', acculynxJobId: 'acx-9' }), blocked)
    expect(r.status).toBe(409); expect(r.body).toMatchObject({ reasons: ['PO-77 not delivered'], earliest: '2027-03-09' }); expect(r.body.error).toContain('Earliest compliant date: Mar 9')
    expect(count('SELECT COUNT(*) FROM calendar_events', blocked)).toBe(0)
    expect(blocked.WORKORDERS!.readiness).toHaveBeenCalledWith({ acculynxId: 'acx-9', date: '2027-03-02', stage: 'dispatch', moving: { from: null, crew: 'Crew A' } })
    // No AccuLynx job id, or an inspection: no check.
    expect((await dispatch('office', 'POST', '/jobs', job('Reroof', '2027-03-03', 540, { service: 'Installation' }), blocked)).status).toBe(201)
    expect((await dispatch('office', 'POST', '/jobs', job('Look', '2027-03-04', 540, { service: 'Inspection', acculynxJobId: 'acx-9' }), blocked)).status).toBe(201)
  })

  it('books anyway when work orders cannot answer, marked unverified', async () => {
    const old = makeEnv({ WORKORDERS: {} }) // an older work-orders build without readiness()
    const r = await dispatch('office', 'POST', '/jobs', job('Reroof', '2027-03-02', 540, { service: 'Installation', acculynxJobId: 'acx-9' }), old)
    expect(r.status).toBe(201); expect(r.body.job).toMatchObject({ materialCheck: 'unverified', acculynxJobId: 'acx-9' })
    expect(String(old.CALENDAR_DB.raw.prepare("SELECT detail_json FROM calendar_audit_log WHERE action='job.created'").get()!.detail_json)).toContain('Material not verified')
    const ok = makeEnv(readiness({ ...READY, exception: { id: 'EX-1', expiresAt: '2027-03-05' } }))
    expect((await dispatch('office', 'POST', '/jobs', job('Reroof', '2027-03-02', 540, { service: 'Repair', acculynxJobId: 'acx-9' }), ok)).body.job.materialCheck).toBe('exception')
  })

  it('will not delete an emailed day', async () => {
    await bookFromEmail(env, { ...mail, service: 'Inspection', days: 1, date: '2027-03-02' })
    expect((await dispatch('office', 'DELETE', '/jobs/mail-cal-gate01-1')).status).toBe(409)
  })
})

describe('events API on the dispatch board', () => {
  it('is read-only for people and agents; other tenants are unchanged', async () => {
    const event = { title: 'Direct', start: '2027-03-02T09:00-08:00[America/Los_Angeles]', end: '2027-03-02T10:00-08:00[America/Los_Angeles]', calendarId: 'team', departmentKey: 'operations' }
    const posted = await call('/api/events', 'POST', event); expect(posted.status).toBe(405); expect(posted.body.error).toContain('dispatch board')
    expect((await call('/api/events/x1', 'PUT', event)).status).toBe(405); expect((await call('/api/events/x1', 'DELETE')).status).toBe(405)
    expect((await call('/api/events')).status).toBe(200)
    const token = `calagt_${'a'.repeat(40)}`
    env.CALENDAR_DB.raw.prepare("INSERT INTO calendar_agent_tokens (id, department_key, agent_key, token_hash, created_at) VALUES ('t1','operations','wcpr-operations-agent',?,'2026-10-26T00:00:00Z')").run(await sha256(token))
    const agent = { authorization: `Bearer ${token}` }
    expect((await call('/api/events', 'POST', event, agent)).status).toBe(401)
    expect((await call('/api/events', 'GET', undefined, agent)).status).toBe(200)
    expect((await call('/api/dispatch/jobs', 'POST', { ...job('Agent request', '2027-03-02'), timing: null }, agent)).status).toBe(201)
    expect((await call('/api/events', 'POST', event, { cookie: 'hub_session=office' }, makeEnv({ BRAND_KIT: '' }))).status).toBe(201)
  })
})

describe('bookings by email', () => {
  it('books working days only, all in one go', async () => {
    const r = await bookFromEmail(env, mail)
    expect(r).toMatchObject({ ok: true, ids: ['mail-cal-gate01-1', 'mail-cal-gate01-2', 'mail-cal-gate01-3'], material: 'unverified' })
    expect(env.CALENDAR_DB.raw.prepare("SELECT substr(start_at,1,10) AS d FROM calendar_events ORDER BY id").all().map((row) => row.d)).toEqual(['2027-12-23', '2027-12-27', '2027-12-28'])
    expect(count("SELECT COUNT(*) FROM dispatch_jobs WHERE material_check='unverified'")).toBe(3)
    // The crew app's own days are taken as they are: Monday to Saturday, and the next Monday stays free for the next week.
    const crew = { ...mail, ref: 'cal-gate0c', service: 'Inspection', assignee: 'Crew Six', days: 6, consecutive: true }
    const one = await bookFromEmail(env, { ...crew, date: '2027-03-01' }); expect(one).toMatchObject({ ok: true }); expect(await bookFromEmail(env, { ...crew, ref: 'cal-gate0d', date: '2027-03-08' })).toMatchObject({ ok: true })
    const live = async () => (await scheduleForDays(env, '2027-03-01', '2027-03-14')).filter((row) => row.assignee === 'Crew Six').map((row) => row.date)
    expect(await live()).toEqual(['01', '02', '03', '04', '05', '06', '08', '09', '10', '11', '12', '13'].map((d) => `2027-03-${d}`))
    // The crew app starts one day later: the old entry is no clash and goes with it. Without `replaces` it is one.
    const later = { ...crew, ref: 'cal-gate0e', date: '2027-03-02', days: 1, time: mail.time + 60 }
    expect(await bookFromEmail(env, later)).toMatchObject({ ok: false }); expect(await bookFromEmail(env, { ...later, replaces: ['mail-cal-gate0c-2'] })).toMatchObject({ ok: true }); expect((await live()).filter((d) => d === '2027-03-02')).toHaveLength(1); expect(await live()).toHaveLength(12)
    expect(await bookFromEmail(env, { ...mail, ref: 'cal-gate02', date: '2027-12-25' })).toMatchObject({ ok: false, error: expect.stringContaining('not a working day') })
  })

  it('writes nothing when another job takes a later day at the last moment', async () => {
    const batch = env.CALENDAR_DB.batch.bind(env.CALENDAR_DB); let raced = false
    env.CALENDAR_DB.batch = (async (statements: D1PreparedStatement[]) => {
      if (!raced) { raced = true; env.CALENDAR_DB.raw.prepare("INSERT INTO calendar_events (workspace_id,id,title,start_at,end_at,calendar_id,description,location,department_key) VALUES (?,'other','Other roof','2027-12-27T10:00-08:00[America/Los_Angeles]','2027-12-27T11:00-08:00[America/Los_Angeles]','team','','x','operations')").run(WS); env.CALENDAR_DB.raw.prepare("INSERT INTO dispatch_jobs (workspace_id,id,department_key,assignee,created_at,updated_at) VALUES (?,'other','operations','Crew A','x','x')").run(WS) }
      return batch(statements as never)
    }) as typeof env.CALENDAR_DB.batch
    const r = await bookFromEmail(env, { ...mail, acculynxId: undefined })
    expect(r.ok).toBe(false); expect((r as { error: string }).error).toContain('Crew A already has Other roof')
    expect(count("SELECT COUNT(*) FROM calendar_events WHERE id LIKE 'mail-%'")).toBe(0); expect(count("SELECT COUNT(*) FROM dispatch_jobs WHERE id LIKE 'mail-%'")).toBe(0)
    expect(count('SELECT COUNT(*) FROM calendar_webhook_outbox')).toBe(0); expect(count("SELECT COUNT(*) FROM calendar_audit_log WHERE actor LIKE 'email:%'")).toBe(0)
  })

  it('refuses when material is not ready, and passes the AccuLynx job to work orders', async () => {
    const blocked = makeEnv(readiness({ ok: false, needsMaterial: true, reasons: ['Shingles back-ordered'], earliest: '2028-01-10', exception: null, workOrders: [] }))
    const r = await bookFromEmail(blocked, mail)
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('Earliest compliant date: Jan 10') }); expect(count('SELECT COUNT(*) FROM calendar_events', blocked)).toBe(0)
    expect(blocked.WORKORDERS!.readiness).toHaveBeenCalledWith({ acculynxId: 'acx-1591', date: '2027-12-23', stage: 'dispatch', moving: { from: null, crew: 'Crew A' } })
    const ready = makeEnv(readiness(READY)); expect(await bookFromEmail(ready, mail)).toMatchObject({ ok: true, material: 'ok' })
    const broken = makeEnv(readiness(new Error('no such method'))); expect(await bookFromEmail(broken, mail)).toMatchObject({ ok: true, material: 'unverified' })
  })

  it('cancels and shrinks past a day that was removed by hand', async () => {
    await bookFromEmail(env, mail)
    for (const sql of ["DELETE FROM calendar_events WHERE id='mail-cal-gate01-2'", "DELETE FROM dispatch_jobs WHERE id='mail-cal-gate01-2'"]) env.CALENDAR_DB.raw.prepare(sql).run()
    expect(await bookFromEmail(env, { ...mail, days: 1 })).toMatchObject({ ok: true, moved: true })
    expect(count("SELECT COUNT(*) FROM dispatch_jobs WHERE id='mail-cal-gate01-3' AND status='Canceled'")).toBe(1)
    await bookFromEmail(env, mail) // back to three days; day 2 is booked again
    for (const sql of ["DELETE FROM calendar_events WHERE id='mail-cal-gate01-1'", "DELETE FROM dispatch_jobs WHERE id='mail-cal-gate01-1'"]) env.CALENDAR_DB.raw.prepare(sql).run()
    expect(await cancelFromEmail(env, 'cal-gate01', 'office@example.com')).toEqual({ canceled: 2 })
  })
})

describe('all-day entries and the clock change', () => {
  it('start at local midnight on every day of 2024-2035', () => {
    const insert = env.CALENDAR_DB.raw.prepare("INSERT INTO calendar_events (workspace_id,id,title,start_at,end_at,is_all_day,calendar_id,description,location) VALUES (?,?,'x',?,?,1,'team','','')")
    const wrong: string[] = []
    env.CALENDAR_DB.raw.exec('BEGIN')
    for (let day = Temporal.PlainDate.from('2024-01-01'); day.year < 2036; day = day.add({ days: 1 })) insert.run(WS, day.toString(), day.toString(), day.add({ days: 1 }).toString())
    env.CALENDAR_DB.raw.exec('COMMIT')
    for (const row of env.CALENDAR_DB.raw.prepare('SELECT id, start_ts, end_ts FROM dispatch_schedule').all() as Array<{ id: string; start_ts: number; end_ts: number }>) {
      const day = Temporal.PlainDate.from(row.id); const midnight = (d: Temporal.PlainDate) => d.toZonedDateTime({ timeZone: TZ }).epochMilliseconds / 1000
      if (row.start_ts !== midnight(day) || row.end_ts !== midnight(day.add({ days: 1 }))) wrong.push(row.id)
    }
    expect(wrong).toEqual([]); expect(count('SELECT COUNT(*) FROM dispatch_schedule')).toBe(4383)
  })
})

describe('money on the board', () => {
  it('is hidden from Limited staff and shown to the office', async () => {
    expect(redactMoney('Contract total: $12,500.00, margin 38%, precio 9800, pago: 4,000. Job 1591 at 12 Oak St')).toBe('Contract total: $•••, margin ••%, precio •••, pago: •••. Job 1591 at 12 Oak St')
    expect(redactMoney('Cost was 2.5k, price 3,100 for 3 days')).toBe('Cost was •••k, price ••• for 3 days')
    await dispatch('office', 'POST', '/jobs', job('Reroof $18,900', '2027-03-02', 540, { notes: 'Contract 18900, deposit $5,000' }))
    const seen = (user: string) => dispatch(user, 'GET', '/board?from=2027-03-02&to=2027-03-02').then((r) => r.body.jobs[0])
    expect(await seen('viewer')).toMatchObject({ title: 'Reroof $•••', notes: 'Contract •••, deposit $•••' })
    expect(await seen('office')).toMatchObject({ title: 'Reroof $18,900', notes: 'Contract 18900, deposit $5,000' })
    expect((await call('/api/events', 'GET', undefined, { cookie: 'hub_session=viewer' })).body.events[0].title).toBe('Reroof $•••')
    expect((await dispatch('viewer', 'GET', '/activity')).body.activity[0].title).toBe('Reroof $•••')
  })
})

describe('AccuLynx sync and person edits', () => {
  const outbox: OutboxFn = (e, workspaceId, eventId, eventType, payload, now) => e.CALENDAR_DB.prepare("INSERT INTO calendar_webhook_outbox (id,workspace_id,event_id,event_type,payload_json,status,attempts,next_attempt_at,created_at,updated_at) VALUES (?,?,?,?,?,'pending',0,?,?,?)").bind(crypto.randomUUID(), workspaceId, eventId, eventType, JSON.stringify(payload), now, now, now)
  function stub(start: string) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = new URL(url)
      if (u.pathname.endsWith('/calendars')) return Response.json({ count: 1, items: [{ id: 'c1', name: 'Field Calendar' }] })
      return Response.json({ count: 1, items: [{ id: 'appt-1', title: 'Jones, Ann', start, end: start.replace('T17', 'T18'), allDay: 'False', location: '1 Elm St', notes: '', eventType: 'Appointment' }] })
    }))
  }
  const synced = () => makeEnv({ ACCULYNX_SYNC: 'true', ACCULYNX_API_KEY: 'k', ACCULYNX_CALENDAR_DEPARTMENTS: JSON.stringify({ 'Field Calendar': 'operations' }) })
  const audits = (on: TestEnv, action: string) => on.CALENDAR_DB.raw.prepare('SELECT detail_json FROM calendar_audit_log WHERE action=? ORDER BY created_at').all(action).map((row) => JSON.parse(String(row.detail_json)))

  it('updates an untouched event with a before/after audit, and keeps a person\'s edit with a conflict row', async () => {
    const on = synced(); on.CALENDAR_DB.raw.prepare("INSERT INTO acculynx_sync_state (key,value,updated_at) VALUES ('backfill_cursor','2099-01-01','x')").run()
    stub('2027-03-02T17:00:00Z'); expect(await runAccuLynxSync(on, outbox, new Date('2026-12-01T14:00:00Z'))).toMatchObject({ ok: true, created: 1 })
    expect(audits(on, 'sync.created')).toHaveLength(1)
    stub('2027-03-03T17:00:00Z'); expect(await runAccuLynxSync(on, outbox, new Date('2026-12-01T20:00:00Z'))).toMatchObject({ ok: true, updated: 1, conflicts: 0 })
    expect(audits(on, 'sync.updated')[0]).toMatchObject({ before: { start: '2027-03-02T09:00-08:00[America/Los_Angeles]' }, after: { start: '2027-03-03T09:00-08:00[America/Los_Angeles]' } })
    // A dispatcher moves it on the board (now, after the last sync run).
    const id = String(on.CALENDAR_DB.raw.prepare('SELECT event_id FROM acculynx_appointments').get()!.event_id)
    const moved = await dispatch('office', 'PUT', `/jobs/${id}`, { timing: { date: '2027-03-04', time: 600, minutes: 60 } }, on)
    expect(moved.status).toBe(200)
    stub('2027-03-05T17:00:00Z'); expect(await runAccuLynxSync(on, outbox, new Date('2026-12-02T01:00:00Z'))).toMatchObject({ ok: true, updated: 0, conflicts: 1 })
    expect(on.CALENDAR_DB.raw.prepare('SELECT start_at FROM calendar_events').get()!.start_at).toBe('2027-03-04T10:00-08:00[America/Los_Angeles]')
    expect(audits(on, 'event.sync_conflict')[0]).toMatchObject({ before: { start: '2027-03-04T10:00-08:00[America/Los_Angeles]' }, after: { start: '2027-03-05T09:00-08:00[America/Los_Angeles]' } })
    // The same AccuLynx version is reported once, not on every run.
    expect(await runAccuLynxSync(on, outbox, new Date('2026-12-02T14:00:00Z'))).toMatchObject({ conflicts: 0 }); expect(audits(on, 'event.sync_conflict')).toHaveLength(1)
  })
})

describe('CRM writes to the board', () => {
  const encoder = new TextEncoder()
  async function signed(on: TestEnv, method: string, id: string, body: unknown = undefined, query = '') {
    const path = `/api/internal/v1/workspaces/${WS}/events/${id}`; const raw = body === undefined ? '' : JSON.stringify(body); const timestamp = String(Date.now())
    const key = await crypto.subtle.importKey('raw', encoder.encode(SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    const signature = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${method}.${path}.${await sha256(raw)}`)))].map((b) => b.toString(16).padStart(2, '0')).join('')
    const response = await worker.fetch(new Request(`https://calendar.internal${path}${query}`, { method, headers: { 'content-type': 'application/json', 'x-calendar-timestamp': timestamp, 'x-calendar-signature': signature, 'x-calendar-request-id': crypto.randomUUID() }, body: raw || undefined }), on, ctx)
    return { status: response.status, body: response.status === 204 ? null : await response.json() as any }
  }
  const crmEvent = (start: string, revision: number) => ({ title: 'First', start: `2027-03-02T${start}-08:00[America/Los_Angeles]`, end: `2027-03-02T${start.replace(/^(\d\d)/u, (h) => String(Number(h) + 1).padStart(2, '0'))}-08:00[America/Los_Angeles]`, calendarId: 'team', revision })
  const revisionOf = (id: string) => Number(env.CALENDAR_DB.raw.prepare('SELECT revision FROM calendar_events WHERE id=?').get(id)!.revision)

  it('keeps the board copy when the CRM has not seen it, refuses clashes, and audits what it applies', async () => {
    const first = (await dispatch('office', 'POST', '/jobs', job('First', '2027-03-02'))).body.job
    await dispatch('office', 'POST', '/jobs', job('Second', '2027-03-02', 720)); const r = revisionOf(first.id)
    // The board's own change is still in the outbox: the CRM write is not applied.
    expect((await signed(env, 'PUT', first.id, crmEvent('11:00', r + 1))).body.conflict).toBe(true)
    expect(count("SELECT COUNT(*) FROM calendar_audit_log WHERE action='event.sync_conflict'")).toBe(1)
    env.CALENDAR_DB.raw.prepare("UPDATE calendar_webhook_outbox SET status='delivered'").run()
    const applied = await signed(env, 'PUT', first.id, crmEvent('10:00', r + 1)); expect(applied.status).toBe(200); expect(applied.body.event.revision).toBe(r + 1)
    expect(JSON.parse(String(env.CALENDAR_DB.raw.prepare("SELECT detail_json FROM calendar_audit_log WHERE action='event.updated' AND actor='crm:sync'").get()!.detail_json))).toMatchObject({ before: { start: '2027-03-02T09:00-08:00[America/Los_Angeles]' }, after: { start: '2027-03-02T10:00-08:00[America/Los_Angeles]' } })
    expect((await signed(env, 'PUT', first.id, crmEvent('11:00', r))).body.conflict).toBe(true) // an older revision
    const clash = await signed(env, 'PUT', first.id, crmEvent('11:00', r + 2)); expect(clash.status).toBe(409); expect(clash.body.error).toContain('Crew A already has Second')
    expect(env.CALENDAR_DB.raw.prepare('SELECT start_at FROM calendar_events WHERE id=?').get(first.id)!.start_at).toBe('2027-03-02T10:00-08:00[America/Los_Angeles]')
    expect((await signed(env, 'DELETE', first.id, undefined, `?revision=${r}`)).status).toBe(409)
    expect((await signed(env, 'DELETE', first.id, undefined, `?revision=${r + 1}`)).status).toBe(204)
    expect(count("SELECT COUNT(*) FROM calendar_audit_log WHERE action='event.deleted' AND actor='crm:sync'")).toBe(1)
  })
  it('the same copy sent again changes nothing: not the entry, not its time stamp, not the log', async () => {
    const first = (await dispatch('office', 'POST', '/jobs', job('First', '2027-03-02'))).body.job; env.CALENDAR_DB.raw.exec("UPDATE calendar_webhook_outbox SET status='delivered'; UPDATE calendar_events SET updated_at='2026-01-01'")
    const row = env.CALENDAR_DB.raw.prepare('SELECT * FROM calendar_events').get()!; const same = { title: row.title, start: row.start_at, end: row.end_at, isAllDay: false, calendarId: 'public', description: row.description, location: row.location, revision: row.revision }; const logged = count('SELECT COUNT(*) FROM calendar_audit_log')
    expect((await signed(env, 'PUT', first.id, same)).status).toBe(200); expect(env.CALENDAR_DB.raw.prepare('SELECT * FROM calendar_events').get()).toEqual(row)
    expect((await signed(env, 'PUT', first.id, { ...same, revision: Number(row.revision) + 1 })).status).toBe(200); expect(env.CALENDAR_DB.raw.prepare('SELECT revision, updated_at FROM calendar_events').get()).toEqual({ revision: Number(row.revision) + 1, updated_at: '2026-01-01' })
    expect(count('SELECT COUNT(*) FROM calendar_audit_log')).toBe(logged)
  })
  it('a job whose date is cleared and given again tells the CRM a newer revision, or the CRM would delete it', async () => {
    const first = (await dispatch('office', 'POST', '/jobs', job('First', '2027-03-02'))).body.job
    await dispatch('office', 'PUT', `/jobs/${first.id}`, { timing: null }); await new Promise((r) => setTimeout(r, 1100)); expect((await dispatch('office', 'PUT', `/jobs/${first.id}`, { timing: { date: '2027-03-03', time: 540, minutes: 60 } })).status).toBe(200)
    const sent = env.CALENDAR_DB.raw.prepare('SELECT event_type AS t, payload_json AS p FROM calendar_webhook_outbox ORDER BY rowid').all().map((x) => [String(x.t).split('.')[2], JSON.parse(String(x.p)).event.revision]) as Array<[string, number]>
    expect(sent.map((x) => x[0])).toEqual(['created', 'deleted', 'created']); expect(sent[2][1]).toBeGreaterThanOrEqual(sent[1][1]); expect(revisionOf(first.id)).toBe(sent[2][1])
  })
  it('a CRM message left half sent is taken over after 15 minutes, not before', async () => {
    const first = (await dispatch('office', 'POST', '/jobs', job('First', '2027-03-02'))).body.job; const got: string[] = []
    const on = { ...env, CRM_HOST: 'crm.wcpr.pro', CRM_WEBHOOK_URL: 'https://crm.wcpr.pro/api/integrations/calendar/webhook', CRM_SERVICE: { fetch: async (r: Request) => { got.push(String(r.headers.get('x-calendar-request-id'))); return new Response(null, { status: 204 }) } } } as unknown as TestEnv
    const stuck = (minutes: number) => env.CALENDAR_DB.raw.prepare("UPDATE calendar_webhook_outbox SET status='delivering',updated_at=? WHERE event_id=?").run(new Date(Date.now() - minutes * 60_000).toISOString(), first.id)
    stuck(5); await drainWebhookOutbox(on); expect(got).toHaveLength(0); stuck(16); await drainWebhookOutbox(on); expect(got).toHaveLength(1); expect(count("SELECT COUNT(*) FROM calendar_webhook_outbox WHERE status='delivered'")).toBe(1)
  })
})

it('distinguishes references sharing a prefix when checking crew availability', async () => {
  expect((await bookFromEmail(env, { ...mail, ref: mail.ref + '-extra' })).ok).toBe(true)
  expect((await bookFromEmail(env, mail)).ok).toBe(false)
  expect(count('SELECT COUNT(*) FROM calendar_events')).toBe(3)
})

it('does not schedule email work past midnight', async () => {
  expect(await bookFromEmail(env, { ...mail, time: 1380 })).toMatchObject({ ok: false })
  expect(count('SELECT COUNT(*) FROM calendar_events')).toBe(0)
  expect((await bookFromEmail(env, { ...mail, time: 1380, minutes: 60 })).ok).toBe(true)
})

it('rejects impossible email dates with the documented error', async () => {
  await expect(bookFromEmail(env, { ...mail, date: '2027-02-29' })).rejects.toThrow('bad_date')
})

it('supports the Work Orders 31-day lookahead and rejects reversed removals before writing', async () => {
  await expect(scheduleForDays(env, '2027-03-01', '2027-03-31')).resolves.toEqual([])
  await expect(scheduleForDays(env, '2027-03-01', '2027-04-01')).resolves.toEqual([])
  await expect(scheduleForDays(env, '2027-03-01', '2027-04-02')).rejects.toThrow('bad_range')
  await expect(takeOff(env, { ids: ['one'], from: '2027-03-02', to: '2027-03-01', by: mail.by })).rejects.toThrow('bad_range')
})

it('rolls back a cancellation if its audit record cannot be saved', async () => {
  await bookFromEmail(env, mail)
  env.CALENDAR_DB.raw.exec("CREATE TRIGGER stop_log BEFORE INSERT ON calendar_audit_log BEGIN SELECT RAISE(ABORT, 'audit offline'); END")
  await expect(cancelFromEmail(env, mail.ref, mail.by)).rejects.toThrow('audit offline')
  expect(count("SELECT COUNT(*) FROM dispatch_jobs WHERE status='Canceled'")).toBe(0)
})

it('does not drop a concurrently edited day when shortening a booking', async () => {
  await bookFromEmail(env, mail)
  const batch = env.CALENDAR_DB.batch.bind(env.CALENDAR_DB)
  env.CALENDAR_DB.batch = (async (statements: D1PreparedStatement[]) => {
    env.CALENDAR_DB.raw.exec("UPDATE calendar_events SET revision=revision+1 WHERE id='mail-cal-gate01-3'")
    return batch(statements as never)
  }) as typeof env.CALENDAR_DB.batch
  expect((await bookFromEmail(env, { ...mail, days: 1 })).ok).toBe(false)
  expect(count("SELECT COUNT(*) FROM dispatch_jobs WHERE status='Canceled'")).toBe(0)
})

it.each(['crew', 'email'])('refuses a stale %s cancellation without logging a success', async source => {
  await bookFromEmail(env, mail)
  const batch = env.CALENDAR_DB.batch.bind(env.CALENDAR_DB)
  env.CALENDAR_DB.batch = (async (statements: D1PreparedStatement[]) => {
    env.CALENDAR_DB.raw.exec("UPDATE dispatch_jobs SET assignee='Crew B' WHERE id='mail-cal-gate01-1'")
    return batch(statements as never)
  }) as typeof env.CALENDAR_DB.batch
  const result = source === 'crew'
    ? takeOff(env, { ids: ['mail-cal-gate01-1'], from: mail.date, to: mail.date, by: mail.by })
    : cancelFromEmail(env, mail.ref, mail.by)
  await expect(result).rejects.toThrow('board_changed')
  expect(count("SELECT COUNT(*) FROM dispatch_jobs WHERE status='Canceled'")).toBe(0)
  expect(count("SELECT COUNT(*) FROM calendar_audit_log WHERE action='job.updated'")).toBe(0)
})

it('returns every booked day in a busy month', async () => {
  env.CALENDAR_DB.raw.prepare(`INSERT INTO calendar_events (workspace_id,id,title,start_at,end_at,is_all_day,calendar_id,description,location,department_key)
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<301)
    SELECT ?, 'entry-'||i, 'Job', '2027-03-02','2027-03-03',1,'team','','','operations' FROM n`).run(WS)
  expect(await scheduleForDays(env, '2027-03-01', '2027-03-31')).toHaveLength(301)
  env.CALENDAR_DB.raw.prepare(`INSERT INTO calendar_events (workspace_id,id,title,start_at,end_at,is_all_day,calendar_id,description,location,department_key)
    WITH RECURSIVE n(i) AS (SELECT 302 UNION ALL SELECT i+1 FROM n WHERE i<2001)
    SELECT ?, 'entry-'||i, 'Job', '2027-03-02','2027-03-03',1,'team','','','operations' FROM n`).run(WS)
  await expect(scheduleForDays(env, '2027-03-01', '2027-03-31')).rejects.toThrow('schedule_too_large')
  expect((await call('/api/dispatch/board?from=2027-03-01&to=2027-03-31', 'GET', undefined, { cookie: 'hub_session=office' })).status).toBe(422)
})

it('rejects oversized replacements and removals without partial work', async () => {
  const ids = Array.from({ length: 61 }, (_, i) => 'entry-' + i)
  await expect(bookFromEmail(env, { ...mail, replaces: ids.slice(0, 15) })).rejects.toThrow('bad_replacements')
  await expect(takeOff(env, { ids, from: mail.date, to: mail.date, by: mail.by })).rejects.toThrow('bad_ids')
  expect(count('SELECT COUNT(*) FROM calendar_events')).toBe(0)
  expect(count('SELECT COUNT(*) FROM calendar_audit_log')).toBe(0)
})
