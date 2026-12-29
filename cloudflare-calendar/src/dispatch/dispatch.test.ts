import { beforeEach, describe, expect, it } from 'vitest'
import worker from '../worker'
import type { Env } from '../tenant'
import { __resetHubCache } from '../hub'
import { calendarSchema, createD1 } from '../test/d1'
import { addChatRequest } from './chat-intake'
import { cleanDraft, draftFromMessage } from './intake'
import { cityOf, guessService, nameKey, nextOpening, streetKey } from './rules'

const seeds = import.meta.glob('../../seeds/*.sql', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
const ORIGIN = 'https://calendar.example'; const WS = 'workspace-test-1'; const TZ = 'America/Los_Angeles'
const LEVELS: Record<string, { level: number; departments: string[] }> = { owner: { level: 1, departments: [] }, office: { level: 3, departments: ['operations', 'sales'] }, viewer: { level: 4, departments: ['operations'] } }
type TestEnv = Env & { CALENDAR_DB: ReturnType<typeof createD1> }
const ctx = { waitUntil: (promise: Promise<unknown>) => void promise.catch(() => undefined) } as unknown as ExecutionContext

function makeEnv(extra: Record<string, unknown> = {}) {
  const db = createD1(...calendarSchema, seeds['../../seeds/wcpr.sql'])
  db.raw.prepare("INSERT INTO calendar_workspaces (id,name,source,created_at,updated_at) VALUES (?,'WCPR','crm','2026-01-01','2026-01-01')").run(WS)
  return { CALENDAR_DB: db, AUTH_MODE: 'employee', BRAND_KIT: 'wcpr', WORKSPACE_ID: WS, LOCALE: 'en', TIMEZONE: TZ, BRAND_NAME: 'WCPR', HUB_PROJECT: 'wcpr', HUB_LOGIN_URL: 'https://hub.example/login',
    HUB: { verify: async (cookie: string) => { const name = cookie.split('=')[1]; const user = LEVELS[name]; return user ? { ok: true, project: 'wcpr', sessionId: name, userId: name, email: `${name}@example.com`, name, allowed: true, levelName: '', ...user } : { ok: false, project: 'wcpr', reason: 'no_session' } }, sessionActive: async () => true }, ...extra } as unknown as TestEnv
}
let env: TestEnv
beforeEach(() => { __resetHubCache(); env = makeEnv() })

async function api(user: string, method: string, path: string, body?: unknown, on: TestEnv = env) {
  const response = await worker.fetch(new Request(`${ORIGIN}/api/dispatch${path}`, { method, headers: { origin: ORIGIN, cookie: `hub_session=${user}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }), on, ctx)
  return { status: response.status, body: response.status === 204 ? null : await response.json() as any }
}
const at = (time: number, minutes = 60, date = '2027-03-02') => ({ date, time, minutes })
const job = (title: string, timing: unknown, assignee = 'Crew A', extra = {}) => ({ title, location: `${title.length}00 Oak St, Glendale, CA 91206`, service: 'Repair', assignee, departmentKey: 'operations', timing, ...extra })
const synced = (id: string, department = 'operations', person = 'Pat') => env.CALENDAR_DB.raw.prepare("INSERT INTO calendar_events (workspace_id,id,title,start_at,end_at,calendar_id,description,location,department_key) VALUES (?,?,'Jones, Ann','2027-03-02T09:00-08:00[America/Los_Angeles]','2027-03-02T11:00-08:00[America/Los_Angeles]','team',?,'1 Elm St, Burbank, CA, 91505',?)").run(WS, id, `Roof leak in den\nCalendar: ${person} · Appointment\nAccuLynx #abc-1`, department)
const count = (sql: string) => Number(Object.values(env.CALENDAR_DB.raw.prepare(sql).get() as object)[0])

describe('booking', () => {
  it('refuses an overlap or a gap under 30 minutes for the same crew, and nothing is written', async () => {
    expect((await api('office', 'POST', '/jobs', job('First', at(540)))).status).toBe(201)
    const outbox = count('SELECT COUNT(*) FROM calendar_webhook_outbox')
    const clash = await api('office', 'POST', '/jobs', job('Second', at(615)))
    expect(clash.status).toBe(409); expect(clash.body.error).toContain('Crew A already has First on Mar 2, 9:00 AM to 10:00 AM')
    expect(count('SELECT COUNT(*) FROM calendar_events')).toBe(1); expect(count('SELECT COUNT(*) FROM calendar_webhook_outbox')).toBe(outbox); expect(count('SELECT COUNT(*) FROM dispatch_jobs')).toBe(1)
    expect((await api('office', 'POST', '/jobs', job('Second', at(630)))).status).toBe(201)
    expect((await api('office', 'POST', '/jobs', job('Third', at(540), 'Crew B')))?.status).toBe(201)
    expect((await api('office', 'POST', '/jobs', job('Fourth', at(540), '')))?.status).toBe(201)
  })

  it('lets only one of two simultaneous bookings take the slot', async () => {
    const results = await Promise.all(['One', 'Two two'].map((title) => api('office', 'POST', '/jobs', job(title, at(540)))))
    expect(results.map((r) => r.status).sort()).toEqual([201, 409])
  })

  it('canceling frees the slot, and restoring into a taken slot is refused', async () => {
    const first = (await api('office', 'POST', '/jobs', job('First', at(540)))).body.job
    expect((await api('office', 'PUT', `/jobs/${first.id}`, { status: 'Canceled' })).body.job.status).toBe('Canceled')
    expect((await api('office', 'POST', '/jobs', job('Second', at(540)))).status).toBe(201)
    expect((await api('office', 'PUT', `/jobs/${first.id}`, { status: 'Confirmed' })).status).toBe(409)
  })

  it('rejects midnight crossings and bad input', async () => {
    expect((await api('office', 'POST', '/jobs', job('Late', at(1400, 60)))).body.error).toContain('past midnight')
    for (const bad of [job('', at(540)), job('X', at(540, 5)), job('X', { date: '2027-02-31', time: 540, minutes: 60 }), job('X', at(540), 'Crew A', { status: 'Gone' }), job('X', at(540), 'Crew A', { service: 'Magic' })]) expect((await api('office', 'POST', '/jobs', bad)).status).toBe(400)
  })
})

describe('AccuLynx appointments on the board', () => {
  it('shows whose calendar it is, reads a visit as an inspection whatever its notes say, and reserves that person', async () => {
    synced('a1')
    const { jobs, crews } = (await api('office', 'GET', '/board?from=2027-03-02&to=2027-03-02')).body
    expect(jobs).toHaveLength(1); expect(jobs[0]).toMatchObject({ id: 'a1', assignee: 'Pat', service: 'Inspection', serviceGuessed: true, fromAccuLynx: true, date: '2027-03-02', time: 540, minutes: 120, notes: '' })
    expect(crews).toContain('Pat')
    expect((await api('office', 'POST', '/jobs', job('Clash', at(660), 'Pat'))).status).toBe(409)
  })

  it('keeps status, crew and notes off the calendar event so the sync and the CRM see no change', async () => {
    synced('a1')
    const saved = await api('office', 'PUT', '/jobs/a1', { status: 'Confirmed', notes: 'Gate code 12', service: 'Repair', assignee: 'Pat', timing: at(540, 120) })
    expect(saved.body.job).toMatchObject({ status: 'Confirmed', notes: 'Gate code 12', serviceGuessed: false })
    expect(env.CALENDAR_DB.raw.prepare("SELECT revision, start_at, description FROM calendar_events WHERE id='a1'").get()).toMatchObject({ revision: 1, start_at: '2027-03-02T09:00-08:00[America/Los_Angeles]' })
    expect(count('SELECT COUNT(*) FROM calendar_webhook_outbox')).toBe(0)
    expect(count("SELECT COUNT(*) FROM dispatch_jobs WHERE assignee IS NULL")).toBe(1)
  })

  it('cannot be deleted or turned into a request, because the sync would bring it back', async () => {
    synced('a1')
    expect((await api('office', 'DELETE', '/jobs/a1')).status).toBe(409); expect((await api('office', 'PUT', '/jobs/a1', { timing: null })).status).toBe(409)
    expect(count('SELECT COUNT(*) FROM calendar_events')).toBe(1)
  })
})

describe('requests', () => {
  it('waits without a date, gets an opening, is booked under the same id, and can go back', async () => {
    const made = await api('office', 'POST', '/jobs', job('Leaky house', null, 'Crew A', { urgent: true }))
    expect(made.body.job).toMatchObject({ request: true, urgent: true }); expect(count('SELECT COUNT(*) FROM calendar_events')).toBe(0)
    const waiting = (await api('office', 'GET', '/board?from=2027-03-02&to=2027-03-02')).body.requests
    expect(waiting[0].opening).toMatchObject({ date: expect.any(String), time: expect.any(Number) })
    const id = made.body.job.id
    expect((await api('office', 'PUT', `/jobs/${id}`, { timing: at(600) })).body.job).toMatchObject({ id, request: false, time: 600, title: 'Leaky house', assignee: 'Crew A', urgent: true })
    expect((await api('office', 'PUT', `/jobs/${id}`, { timing: null })).body.job).toMatchObject({ id, request: true, title: 'Leaky house' })
    expect(env.CALENDAR_DB.raw.prepare('SELECT event_type FROM calendar_webhook_outbox ORDER BY rowid').all().map((r) => r.event_type)).toEqual(['calendar.event.created', 'calendar.event.deleted'])
    expect((await api('office', 'DELETE', `/jobs/${id}`)).status).toBe(204); expect(count('SELECT COUNT(*) FROM dispatch_jobs')).toBe(0)
  })

  it('warns about a customer who is already here', async () => {
    await api('office', 'POST', '/jobs', job('Smith, John', null))
    const twin = await api('office', 'POST', '/jobs', { ...job('John Smith', null), location: '' })
    expect(twin.status).toBe(409); expect(twin.body.duplicate).toBeTruthy()
    expect((await api('office', 'POST', '/jobs', { ...job('John Smith', null), allowDuplicate: true })).status).toBe(201)
  })
})

describe('permissions', () => {
  it('follows the department grants', async () => {
    synced('exec', 'executive'); synced('ops')
    expect((await api('viewer', 'GET', '/board?from=2027-03-02&to=2027-03-02')).body.jobs.map((j: { id: string }) => j.id)).toEqual(['ops'])
    expect((await api('viewer', 'PUT', '/jobs/ops', { status: 'Confirmed' })).status).toBe(403)
    expect((await api('office', 'PUT', '/jobs/exec', { status: 'Confirmed' })).status).toBe(404)
    expect((await api('office', 'PUT', '/jobs/ops', { departmentKey: 'executive' })).status).toBe(403)
    expect((await api('viewer', 'POST', '/draft', { message: 'hi' })).status).toBe(403)
  })

  it('never names a job the caller cannot see', async () => {
    synced('exec', 'executive')
    const clash = await api('office', 'POST', '/jobs', job('Mine', at(540), 'Pat'))
    expect(clash.status).toBe(409); expect(clash.body.error).toContain('another job'); expect(clash.body.error).not.toContain('Jones')
  })

  it('keeps supervisor and billing steps for managers', async () => {
    synced('ops')
    expect((await api('office', 'PUT', '/jobs/ops', { closeout: { verified: true } })).status).toBe(403)
    expect((await api('office', 'PUT', '/jobs/ops', { closeout: { photos: true } })).body.job.closeout.photos.by).toBe('office')
    expect(Object.keys((await api('owner', 'PUT', '/jobs/ops', { closeout: { verified: true } })).body.job.closeout)).toEqual(['photos', 'verified'])
    const log = (await api('viewer', 'GET', '/activity')).body.activity
    expect(log[0]).toMatchObject({ who: 'owner', title: 'Jones, Ann', changes: ['Done: Supervisor verified the work'] })
  })

  it('does not exist on tenants without the WCPR kit', async () => {
    expect((await api('owner', 'GET', '/systems', undefined, makeEnv({ BRAND_KIT: '' }))).status).toBe(404)
  })
})

describe('message drafting', () => {
  it('keeps only facts the message contains and never stores anything', async () => {
    const drafted = makeEnv({ AI: { run: async () => ({ choices: [{ message: { content: JSON.stringify({ customer: 'Ana Ruiz', address: '12 Pine Ave, Sunland', phone: '818-555-0100', service: 'Repair', urgent: true, window: 'mornings', summary: 'Water by the skylight.' }) } }] }) } })
    const { body } = await api('office', 'POST', '/draft', { message: 'Ana Ruiz, 12 Pine Ave Sunland, (818) 555-0100. Leak by skylight, mornings ok' }, drafted)
    expect(body.draft).toMatchObject({ title: 'Ana Ruiz', service: 'Repair', urgent: true, missing: [] }); expect(body.draft.notes).toContain('818-555-0100')
    expect(Number(Object.values(drafted.CALENDAR_DB.raw.prepare('SELECT COUNT(*) FROM dispatch_jobs').get() as object)[0])).toBe(0)
    expect(cleanDraft({ phone: '999-999-9999', service: 'DROP TABLE', urgent: 'yes' }, 'hello')).toEqual({ title: '', location: '', service: 'Inspection', urgent: false, notes: '', missing: ['customer name', 'address', 'phone number'] })
    expect(cleanDraft({ customer: 'N/A', address: ', ', phone: ', ' }, 'hello')).toMatchObject({ title: '', location: '', missing: ['customer name', 'address', 'phone number'] })
  })
  it('reads the model answer, and says so when there is none', async () => {
    const ai = (content: unknown) => ({ ...env, AI: { run: async () => ({ choices: [{ message: { content } }] }) } }) as unknown as TestEnv
    expect(await draftFromMessage(ai('{"customer":"Ana Ruiz","address":"1 Main St","phone":"818-555-0101","service":"Repair","urgent":true,"window":"","summary":"Drip"}'), 'Ana Ruiz 818-555-0101')).toMatchObject({ title: 'Ana Ruiz', urgent: true, missing: [] })
    await expect(draftFromMessage(ai(null), 'hi')).rejects.toThrow('did not answer')
  })
})

describe('requests from WCPR Chat', () => {
  const input = { ref: '12-345', title: 'Ana Ruiz', location: '12 Pine Ave, Sunland', service: 'Repair', urgent: true, notes: 'Water by the skylight', chatUrl: 'https://chat.wcpr.pro/app/accounts/1/conversations/12' }
  it('files one waiting request per reference, and never a second one after it is booked', async () => {
    expect(await addChatRequest(env, input)).toEqual({ id: 'chat-12-345', added: true }); expect((await addChatRequest(env, input)).added).toBe(false)
    expect((await api('office', 'GET', '/board?from=2027-03-02&to=2027-03-02')).body.requests[0]).toMatchObject({ title: 'Ana Ruiz', urgent: true, service: 'Repair', assignee: '' })
    expect((await api('office', 'PUT', '/jobs/chat-12-345', { timing: at(540), assignee: 'Crew A' })).body.job.request).toBe(false)
    expect((await addChatRequest(env, input)).added).toBe(false); expect(count('SELECT COUNT(*) FROM dispatch_jobs')).toBe(1)
  })
  it('marks a likely repeat instead of dropping it, and refuses other tenants and odd references', async () => {
    await addChatRequest(env, input); await addChatRequest(env, { ...input, ref: '12-400', title: 'Ruiz, Ana', chatUrl: 'https://evil.example/x' })
    const second = env.CALENDAR_DB.raw.prepare("SELECT notes FROM dispatch_jobs WHERE id='chat-12-400'").get()?.notes; expect(second).toContain('May be the same as Ana Ruiz'); expect(second).not.toContain('evil')
    await expect(addChatRequest(makeEnv({ BRAND_KIT: '' }), input)).rejects.toThrow(); await expect(addChatRequest(env, { ...input, ref: "x' OR 1" })).rejects.toThrow()
  })
})

describe('rules', () => {
  const now = Date.parse('2027-03-05T16:10:00-08:00') / 1000 // Friday afternoon
  it('finds the next weekday opening with room on both sides', () => {
    expect(nextOpening([], 60, now, TZ)).toEqual({ date: '2027-03-08', time: 480 })
    expect(nextOpening([], 30, now, TZ)).toEqual({ date: '2027-03-05', time: 990 })
    const monday = Date.parse('2027-03-08T08:00:00-08:00') / 1000
    expect(nextOpening([{ start: monday, end: monday + 3600 }], 60, now, TZ)).toEqual({ date: '2027-03-08', time: 570 })
    expect(nextOpening([], 600, now, TZ)).toBeNull()
  })
  it('keeps 8 AM at 8 AM across the clock change', () => { expect(nextOpening([], 60, Date.parse('2027-03-12T18:00:00-08:00') / 1000, TZ)).toEqual({ date: '2027-03-15', time: 480 }) })
  it('reads names, streets, cities and services', () => {
    expect(nameKey('Smith, John')).toBe(nameKey('john  SMITH')); expect(streetKey('12 Pine Ave., Sunland')).toBe('12 pine ave'); expect(streetKey('Pasadena')).toBe('')
    expect(cityOf('3380 East Chevy Chase Drive, Glendale, CA, 91206')).toBe('Glendale'); expect(cityOf('Sunland')).toBe('Sunland')
    expect(guessService('x\nCalendar: A · CrewLabor')).toBe('Installation'); expect(guessService('Leak at chimney')).toBe('Repair'); expect(guessService('Estimate')).toBe('Inspection')
  })
})

describe('bookings by email (calendar@)', () => {
  const b = { ref: 'cal-abc123', title: 'Job 1591 · Ana Ruiz', location: '12 Pine Ave, Sunland', service: 'Installation', date: '2027-03-02', time: 420, minutes: 480, days: 2, assignee: 'Crew A', notes: 'Tear off and dry in', by: 'office@example.com' }
  it('books one entry per day, moves the same booking, and cancels it', async () => {
    const { bookFromEmail, cancelFromEmail } = await import('./email-booking')
    const first = await bookFromEmail(env, b); expect(first).toMatchObject({ ok: true, ids: ['mail-cal-abc123-1', 'mail-cal-abc123-2'], moved: false })
    const board = (await api('office', 'GET', '/board?from=2027-03-02&to=2027-03-03')).body.jobs.filter((j: any) => j.id.startsWith('mail-'))
    expect(board).toHaveLength(2); expect(board[0]).toMatchObject({ assignee: 'Crew A', service: 'Installation' })
    // Moving by one day overlaps the booking itself, which is not a clash; a move to one day cancels day 2.
    const mv = await bookFromEmail(env, { ...b, date: '2027-03-03', days: 1 }); expect(mv).toMatchObject({ ok: true, moved: true })
    expect(count("SELECT COUNT(*) FROM dispatch_jobs WHERE id='mail-cal-abc123-2' AND status='Canceled'")).toBe(1)
    expect(await cancelFromEmail(env, 'cal-abc123', 'office@example.com')).toEqual({ canceled: 1 })
  })
  it('refuses a clash with another job before writing any day', async () => {
    const { bookFromEmail } = await import('./email-booking')
    expect((await api('office', 'POST', '/jobs', job('Other roof', at(600, 60, '2027-03-03')))).status).toBe(201)
    const r = await bookFromEmail(env, b); expect(r.ok).toBe(false); expect((r as any).error).toContain('Crew A already has')
    expect(count("SELECT COUNT(*) FROM dispatch_jobs WHERE id LIKE 'mail-%'")).toBe(0)
  })
  it('lists the days for an approval summary; bad ranges and other tenants refused', async () => {
    const { bookFromEmail, scheduleForDays } = await import('./email-booking')
    await bookFromEmail(env, { ...b, acculynxId: undefined }); expect((await api('office', 'POST', '/jobs', job('Other roof', at(600, 60, '2027-03-05')))).status).toBe(201)
    const rows = await scheduleForDays(env, '2027-03-01', '2027-03-07')
    expect(rows.map((r) => r.date)).toEqual(['2027-03-02', '2027-03-03', '2027-03-05'])
    expect(rows[0]).toMatchObject({ assignee: 'Crew A', service: 'Installation', time: 420, title: 'Job 1591 · Ana Ruiz' })
    await expect(scheduleForDays(env, '2027-03-07', '2027-03-01')).rejects.toThrow(); await expect(scheduleForDays(env, '2027-01-01', '2027-03-01')).rejects.toThrow()
    await expect(scheduleForDays(makeEnv({ BRAND_KIT: '' }), '2027-03-01', '2027-03-02')).rejects.toThrow()
  })
  it('refuses bad input and other tenants', async () => {
    const { bookFromEmail } = await import('./email-booking')
    await expect(bookFromEmail(env, { ...b, ref: "x' OR 1" })).rejects.toThrow(); await expect(bookFromEmail(env, { ...b, date: '2027-13-40' })).rejects.toThrow()
    await expect(bookFromEmail(makeEnv({ BRAND_KIT: '' }), b)).rejects.toThrow()
  })
})
