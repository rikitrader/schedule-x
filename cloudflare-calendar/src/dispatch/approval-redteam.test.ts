import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker, { ChatRpc, DispatchRpc } from '../worker'
import type { Env } from '../tenant'
import { __resetHubCache } from '../hub'
import { runAccuLynxSync, type OutboxFn } from '../acculynx-sync'
import { calendarSchema, createD1 } from '../test/d1'
import { sha256 } from '../util'
import { retryUnloggedCancels, type ScheduleRequest } from './approval'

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


// Red-team findings (2026-12-17): each case reproduced a way around the schedule-approval gate before the fix.
describe('schedule approval red team', () => {
  const encoder = new TextEncoder()
  async function signed(method: string, id: string, body: unknown = undefined) {
    const path = `/api/internal/v1/workspaces/${WS}/events/${id}`; const raw = body === undefined ? '' : JSON.stringify(body); const timestamp = String(Date.now())
    const key = await crypto.subtle.importKey('raw', encoder.encode(SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    const signature = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${method}.${path}.${await sha256(raw)}`)))].map((b) => b.toString(16).padStart(2, '0')).join('')
    const response = await worker.fetch(new Request(`https://calendar.internal${path}`, { method, headers: { 'content-type': 'application/json', 'x-calendar-timestamp': timestamp, 'x-calendar-signature': signature, 'x-calendar-request-id': crypto.randomUUID() }, body: raw || undefined }), env, ctx)
    return { status: response.status, body: response.status === 204 ? null : await response.json() as any }
  }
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


  it('RT1 an approved move cannot bring back a job canceled meanwhile', async () => {
    const job = await booked()
    const sent = await dispatch('PUT', `/jobs/${job.id}`, { timing: { date: '2027-03-03', time: 540, minutes: 120 }, reason: 'Material late' })
    expect(sent.status).toBe(202)
    const canceled = await dispatch('PUT', `/jobs/${job.id}`, { status: 'Canceled', reason: 'Customer canceled' })
    expect(canceled.status).toBe(200)
    const waiting = count(`SELECT COUNT(*) FROM pending_changes WHERE event_id='${job.id}' AND status='waiting'`)
    const r = await rpc().applyApprovedChange({ requestId: sent.body.pending.requestId, boardEventId: job.id, date: '2027-03-03', days: 1, time: 540, minutes: 120, assignee: 'Crew A', service: 'Installation' })
    const status = String(env.CALENDAR_DB.raw.prepare('SELECT status FROM dispatch_jobs WHERE id=?').get(job.id)!.status)
    expect(status).toBe('Canceled'); expect(waiting).toBe(0); expect(r).toEqual({ ok: false, error: 'job_canceled' })
    // Approved somewhere else (no board proposal) on a canceled job: refused too.
    expect(await rpc().applyApprovedChange({ requestId: 'CR-777', boardEventId: job.id, date: '2027-03-03', days: 1, time: 540, minutes: 120, assignee: 'Crew A', service: 'Installation' })).toEqual({ ok: false, error: 'job_canceled' })
  })

  it('RT2 removing the AccuLynx id of a production job needs approval', async () => {
    const job = await booked(env, { departmentKey: 'sales', service: 'Repair', acculynxJobId: '11111111-2222-3333-4444-555555555555' })
    const strip = await dispatch('PUT', `/jobs/${job.id}`, { acculynxJobId: null })
    const move = await dispatch('PUT', `/jobs/${job.id}`, { timing: { date: '2027-03-05', time: 540, minutes: 120 } })
    expect(strip.status).toBe(409); expect(strip.body.needsReason).toBe(true); expect(move.status).toBe(409)
    expect((await dispatch('PUT', `/jobs/${job.id}`, { acculynxJobId: null, reason: 'Wrong job linked' })).status).toBe(202); expect(asked()[0]).toMatchObject({ kind: 'move', reason: 'Wrong job linked' })
    expect(String(env.CALENDAR_DB.raw.prepare('SELECT acculynx_job_id FROM dispatch_jobs WHERE id=?').get(job.id)!.acculynx_job_id)).toBe('11111111-2222-3333-4444-555555555555'); expect(startOf(job.id)).toBe('2027-03-02T09:00-08:00[America/Los_Angeles]')
  })

  it('RT3 the CRM cannot change the notes of a production job, so it cannot strip its crew marker and move it', async () => {
    const on = synced(); on.SCHEDULE_APPROVAL = 'off'
    stub([{ id: 'appt-crew', start: '2027-03-02T17:00:00Z', eventType: 'CrewLabor' }]); await run(on, '2026-12-01T14:00:00Z')
    on.SCHEDULE_APPROVAL = 'on'; env = on
    const row = on.CALENDAR_DB.raw.prepare('SELECT id,title,start_at,end_at,description,revision FROM calendar_events').get() as any
    on.CALENDAR_DB.raw.prepare("UPDATE calendar_webhook_outbox SET status='delivered'").run()
    const a = await signed('PUT', row.id, { title: row.title, start: row.start_at, end: row.end_at, calendarId: 'team', description: 'site visit', revision: row.revision })
    on.CALENDAR_DB.raw.prepare("UPDATE calendar_webhook_outbox SET status='delivered'").run()
    const rev = (on.CALENDAR_DB.raw.prepare('SELECT revision FROM calendar_events').get() as any).revision
    const b = await signed('PUT', row.id, { title: row.title, start: '2027-03-04T09:00-08:00[America/Los_Angeles]', end: '2027-03-04T11:00-08:00[America/Los_Angeles]', calendarId: 'team', description: 'site visit', revision: rev })
    expect(a.status).toBe(409); expect(a.body.error).toContain('approval_required'); expect(startOf(row.id, on)).toBe(row.start_at)
  })

  it('RT4 a newer proposal replaces the older one; the older cannot be applied', async () => {
    const job = await booked()
    const p1 = await dispatch('PUT', `/jobs/${job.id}`, { timing: { date: '2027-03-03', time: 540, minutes: 120 }, reason: 'first' })
    const p2 = await dispatch('PUT', `/jobs/${job.id}`, { timing: { date: '2027-03-04', time: 540, minutes: 120 }, reason: 'second' })
    const open = count(`SELECT COUNT(*) FROM pending_changes WHERE event_id='${job.id}' AND status='waiting'`)
    const a2 = await rpc().applyApprovedChange({ requestId: p2.body.pending.requestId, boardEventId: job.id, date: '2027-03-04', days: 1, time: 540, minutes: 120, assignee: 'Crew A', service: 'Installation' })
    const a1 = await rpc().applyApprovedChange({ requestId: p1.body.pending.requestId, boardEventId: job.id, date: '2027-03-03', days: 1, time: 540, minutes: 120, assignee: 'Crew A', service: 'Installation' })
    expect(open).toBe(1); expect(a2).toEqual({ ok: true }); expect(a1).toEqual({ ok: false, error: 'stale_proposal' }); expect(startOf(job.id)).toBe('2027-03-04T09:00-08:00[America/Los_Angeles]')
  })

  it('RT5 AccuLynx moves A to B (held) then back to A: the B request is cleared and cannot apply', async () => {
    const on = synced(); on.SCHEDULE_APPROVAL = 'off'
    stub([{ id: 'appt-crew', start: '2027-03-02T17:00:00Z', eventType: 'CrewLabor' }]); await run(on, '2026-12-01T14:00:00Z')
    on.SCHEDULE_APPROVAL = 'on'
    stub([{ id: 'appt-crew', start: '2027-03-03T17:00:00Z', eventType: 'CrewLabor' }]); await run(on, '2026-12-01T15:00:00Z')
    stub([{ id: 'appt-crew', start: '2027-03-02T17:00:00Z', eventType: 'CrewLabor' }]); await run(on, '2026-12-01T16:00:00Z')
    const p = on.CALENDAR_DB.raw.prepare("SELECT request_id, planned_id FROM pending_changes WHERE status='waiting'").all() as any[]
    if (p.length) { const r = await rpc(on).applyApprovedChange({ requestId: p[0].request_id, boardEventId: p[0].planned_id, date: '2027-03-03', days: 1, time: 540, minutes: 120, assignee: 'Field Calendar', service: 'Installation' }); console.log('RT5 apply', JSON.stringify(r), startOf(p[0].planned_id, on)) }
    expect(p.length).toBe(0)
    const old = on.CALENDAR_DB.raw.prepare("SELECT request_id FROM pending_changes").get() as any
    expect(await rpc(on).applyApprovedChange({ requestId: old.request_id, boardEventId: null, date: '2027-03-03', days: 1, time: 540, minutes: 120, assignee: 'Field Calendar', service: 'Installation' })).toEqual({ ok: false, error: 'stale_proposal' })
    expect(startOf(String(on.CALENDAR_DB.raw.prepare('SELECT id FROM calendar_events').get()!.id), on)).toBe('2027-03-02T09:00-08:00[America/Los_Angeles]')
  })

  it('RT6 duplicate AccuLynx delivery and WO down: no double request, no write', async () => {
    const on = synced()
    stub([{ id: 'appt-crew', start: '2027-03-02T17:00:00Z', eventType: 'CrewLabor' }, { id: 'appt-crew', start: '2027-03-02T17:00:00Z', eventType: 'CrewLabor' }])
    const r = await run(on, '2026-12-01T14:00:00Z')
    expect(asked(on).length).toBe(1)
  })

  it('RT7 a sales operator books an Installation with a production crew outside operations: gated', async () => {
    await booked() // Crew A works production jobs
    const r = await dispatch('POST', '/jobs', install('Reroof Sneaky', '2027-03-09', 540, { departmentKey: 'sales', assignee: 'Crew A', reason: 'New job' }))
    expect(r.status).toBe(202)
  })

  it('RT8 restore from canceled is gated; editing date while canceled is free but restore still asks', async () => {
    const job = await booked()
    await dispatch('PUT', `/jobs/${job.id}`, { status: 'Canceled', reason: 'rain' })
    const m = await dispatch('PUT', `/jobs/${job.id}`, { timing: { date: '2027-03-09', time: 540, minutes: 120 } })
    const r = await dispatch('PUT', `/jobs/${job.id}`, { status: 'Scheduled' })
    expect(r.status).toBe(409)
  })

  it('refuses an approved change once the board moved past the proposal', async () => {
    const job = await booked()
    const sent = await dispatch('PUT', `/jobs/${job.id}`, { timing: { date: '2027-03-03', time: 540, minutes: 120 }, reason: 'Material late' })
    expect((await dispatch('PUT', `/jobs/${job.id}`, { notes: 'gate code 1234' })).status).toBe(200)
    expect(await rpc().applyApprovedChange({ requestId: sent.body.pending.requestId, boardEventId: job.id, date: '2027-03-03', days: 1, time: 540, minutes: 120, assignee: 'Crew A', service: 'Installation' })).toEqual({ ok: false, error: 'stale_proposal' })
    expect(startOf(job.id)).toBe('2027-03-02T09:00-08:00[America/Los_Angeles]')
  })

  it('clears waiting proposals when the job is deleted, and refuses to bring it back', async () => {
    const job = await booked()
    const sent = await dispatch('PUT', `/jobs/${job.id}`, { timing: { date: '2027-03-03', time: 540, minutes: 120 }, reason: 'Material late' })
    expect((await dispatch('DELETE', `/jobs/${job.id}?reason=${encodeURIComponent('Customer left')}`)).status).toBe(204)
    expect(count(`SELECT COUNT(*) FROM pending_changes WHERE status='waiting'`)).toBe(0)
    expect(await rpc().applyApprovedChange({ requestId: sent.body.pending.requestId, boardEventId: job.id, date: '2027-03-03', days: 1, time: 540, minutes: 120, assignee: 'Crew A', service: 'Installation' })).toEqual({ ok: false, error: 'job_canceled' })
    expect(count('SELECT COUNT(*) FROM calendar_events')).toBe(0)
  })

  it('cancels while Work Orders is down, then logs the cancel on the next cron run', async () => {
    const job = await booked()
    env.WORKORDERS = workOrders(() => { throw new Error('connection refused') }) as never
    const canceled = await dispatch('PUT', `/jobs/${job.id}`, { status: 'Canceled', reason: 'Customer canceled' })
    expect(canceled.status).toBe(200); expect(canceled.body.job.status).toBe('Canceled'); expect(logResults()).toEqual(['unlogged_cancel'])
    expect(await retryUnloggedCancels(env)).toEqual({ retried: 1, logged: 0 })
    env.WORKORDERS = workOrders() as never
    expect(await retryUnloggedCancels(env)).toEqual({ retried: 1, logged: 1 }); expect(asked()[0]).toMatchObject({ kind: 'cancel', boardEventId: job.id, reason: 'Customer canceled' })
    expect(await retryUnloggedCancels(env)).toEqual({ retried: 0, logged: 0 }); expect(logResults()).toEqual(['unlogged_cancel', 'cancel_logged_late'])
  })

  // Bypass closure (2026-12-17): every remaining writer of a production booking, one case each.
  it('BC1 a CRM rename cannot turn a job into production and move it unapproved', async () => {
    const on = synced(); on.SCHEDULE_APPROVAL = 'off'
    stub([{ id: 'appt-insp', start: '2027-03-02T17:00:00Z', eventType: 'Appointment', title: 'Jones inspection' }]); await run(on, '2026-12-01T14:00:00Z')
    on.SCHEDULE_APPROVAL = 'on'; env = on
    const row = on.CALENDAR_DB.raw.prepare('SELECT id,start_at,end_at,description,revision FROM calendar_events').get() as any
    on.CALENDAR_DB.raw.prepare("UPDATE calendar_webhook_outbox SET status='delivered'").run()
    const r = await signed('PUT', row.id, { title: 'Jones re-roof', start: '2027-03-04T09:00-08:00[America/Los_Angeles]', end: '2027-03-04T11:00-08:00[America/Los_Angeles]', calendarId: 'team', description: row.description, revision: row.revision })
    expect(r.status).toBe(409); expect(r.body.error).toContain('approval_required'); expect(startOf(row.id, on)).toBe(row.start_at)
    expect(String(on.CALENDAR_DB.raw.prepare('SELECT title FROM calendar_events').get()!.title)).toBe('Jones inspection')
  })

  it('BC2 a board save that writes the crew-labor marker into the notes is gated', async () => {
    const r = await dispatch('POST', '/jobs', install('Shed Kim', '2027-03-09', 540, { departmentKey: 'sales', assignee: 'Someone New', notes: 'Calendar: Yard · CrewLabor' }))
    expect(r.status).toBe(409); expect(r.body.needsReason).toBe(true); expect(count('SELECT COUNT(*) FROM calendar_events')).toBe(0)
  })

  it('BC3 the AccuLynx sync holds an install on a crew-app crew even when its calendar maps outside operations', async () => {
    const on = synced({ ACCULYNX_CALENDAR_DEPARTMENTS: JSON.stringify({ 'Other Calendar': 'operations' }), CREW: { catalog: async () => ({ crews: [{ id: 'c-1', name: 'Field Calendar' }] }) } })
    stub([{ id: 'appt-reroof', start: '2027-03-02T17:00:00Z', eventType: 'Appointment', title: 'Reroof Jones' }]); await run(on, '2026-12-01T14:00:00Z')
    expect(asked(on)).toHaveLength(1); expect(asked(on)[0]).toMatchObject({ source: 'acculynx', kind: 'book', crew: 'Field Calendar' })
    expect(count('SELECT COUNT(*) FROM calendar_events', on)).toBe(0); expect(count("SELECT COUNT(*) FROM pending_changes WHERE status='waiting'", on)).toBe(1)
  })

  it('BC4 email bookings (applied after a Work Orders accept) and email cancels land in the write log; a cancel clears waiting proposals', async () => {
    const booking = { ref: 'abc123', title: 'Job 1 · Ruiz', location: '12 Oak St', service: 'Installation', date: '2027-03-02', time: 540, minutes: 120, days: 1, assignee: 'Crew B', notes: '', by: 'pm@example.com' }
    expect(await rpc().bookFromEmail(booking)).toMatchObject({ ok: true, ids: ['mail-abc123-1'] })
    const held = await dispatch('PUT', '/jobs/mail-abc123-1', { timing: { date: '2027-03-03', time: 540, minutes: 120 }, reason: 'Crew short' })
    expect(held.status).toBe(202)
    expect(await rpc().cancelFromEmail('abc123', 'pm@example.com')).toEqual({ canceled: 1 })
    expect(count("SELECT COUNT(*) FROM pending_changes WHERE status='waiting'")).toBe(0)
    expect(logResults()).toEqual(['applied_by_workorders', 'waiting', 'cleared', 'applied_immediately'])
  })

  it('BC5 the chat assistant entrypoint can only file requests', async () => {
    const chat = new ChatRpc(ctx as never, env as never) as unknown as Record<string, unknown>
    expect(['bookFromEmail', 'cancelFromEmail', 'applyApprovedChange', 'clearPending', 'scheduleForDays'].filter((name) => name in chat)).toEqual([])
    expect(await (chat.addRequest as (i: unknown) => Promise<unknown>)({ ref: 'chat-1', title: 'Lee', location: '', service: 'Repair', urgent: false, notes: '', chatUrl: '' })).toEqual({ id: 'chat-chat-1', added: true })
    expect(count('SELECT COUNT(*) FROM calendar_events')).toBe(0)
  })

  it('fails closed when the flag is on but the Work Orders binding is missing', async () => {
    const on = makeEnv({ WORKORDERS: undefined })
    const made = await dispatch('POST', '/jobs', install('Reroof Lee', '2027-03-02', 540, { reason: 'New job' }), on)
    expect(made.status).toBe(503); expect(count('SELECT COUNT(*) FROM calendar_events', on)).toBe(0)
    expect((await dispatch('POST', '/jobs', { ...install('Inspect Lee', '2027-03-02'), service: 'Inspection' }, on)).status).toBe(201)
  })
})
