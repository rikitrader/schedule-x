// Calendar audit 2026-12-29, items C3, C6, C7, C8 and C9 on the server.
import { beforeEach, expect, it, vi } from 'vitest'
import { __resetHubCache } from '../hub'
import { pruneRequestLog } from '../request-log'
import worker from '../worker'
import { as, call, count, crm, ctx, job, makeEnv, ORIGIN, rows, WS } from '../test/dispatch-world'
import { addChatRequest } from './chat-intake'
import { redactMoney } from './rules'
import * as store from './store'

beforeEach(() => { __resetHubCache() })
const DAY = '2027-03-02'
const mozaico = { BRAND_KIT: undefined, HUB_PROJECT: 'mozaico', CRM_HOST: 'mozaico.xyz' }
type Env = ReturnType<typeof makeEnv>
/** Many events at once, straight into the table. */
function fill(on: Env, n: number, start: (i: number) => string, extra: { title?: string; workspace?: string } = {}) {
  on.CALENDAR_DB.raw.exec('BEGIN'); const add = on.CALENDAR_DB.raw.prepare("INSERT INTO calendar_events (workspace_id,id,title,start_at,end_at,is_all_day,calendar_id,description,location,source,revision,created_at,updated_at,department_key) VALUES (?,?,?,?,?,0,'public','','','calendar',1,'x','x','operations')")
  for (let i = 0; i < n; i += 1) add.run(extra.workspace ?? WS, `e${String(i).padStart(5, '0')}`, `${extra.title ?? 'Job'} ${i}`, start(i), start(i).replace('T09', 'T10'))
  on.CALENDAR_DB.raw.exec('COMMIT')
}

it('C3, C10 search finds jobs on any date, canceled ones and requests too, only in the departments the person sees', async () => {
  const on = makeEnv(); const office = as(on, 'office'); const add = async (title: string, extra = {}) => (await office('POST', '/api/dispatch/jobs', job(title, DAY, extra))).body.job
  const off = await add('Lee, Ann'); await office('PUT', `/api/dispatch/jobs/${off.id}`, { status: 'Canceled' })
  await add('Lee, Bob', { timing: { date: '2028-06-01', time: 540, minutes: 60 } }); await add('Lee waits', { timing: null, location: '9 Elm St' }); await add('Lee price $4,500', { timing: { date: '2027-04-01', time: 540, minutes: 60 }, assignee: '' }); await add('100% Kim', { assignee: '', timing: null, location: '7 Fir St' })
  const find = async (user: string, q: string) => (await as(on, user)('GET', `/api/dispatch/search?q=${encodeURIComponent(q)}`)).body.jobs.map((j: any) => `${j.title}|${j.status}`).sort()
  expect(await find('office', 'LEE')).toEqual(['Lee price $4,500|Scheduled', 'Lee waits|Scheduled', 'Lee, Ann|Canceled', 'Lee, Bob|Scheduled']); expect(await find('office', 'bob glendale')).toEqual(['Lee, Bob|Scheduled'])
  expect(await find('sales', 'lee')).toEqual([]); expect(await find('office', '%')).toEqual(['100% Kim|Scheduled'])
  expect(await find('viewer', 'lee')).toContain('Lee price $•••|Scheduled'); expect(await find('viewer', '4,500')).toEqual([]) // no guessing amounts by searching for them
  expect((await office('GET', '/api/dispatch/search?q=')).status).toBe(400)
})

it('C6 the CRM request log is only pruned where that is switched on, a small batch at a time, never the last 30 days', async () => {
  const on = makeEnv(); const now = Date.parse('2027-03-02T12:00:00Z'); const at = (days: number) => new Date(now - days * 86_400_000).toISOString()
  const add = on.CALENDAR_DB.raw.prepare("INSERT INTO calendar_service_requests (request_id,workspace_id,method,path,response_status,response_json,received_at) VALUES (?,?,'PUT','/x',200,NULL,?)")
  for (let i = 0; i < 1200; i += 1) add.run(`old-${i}`, WS, at(31 + i / 100)); add.run('edge', WS, at(29.9)); add.run('new', WS, at(0))
  const left = () => count(on, 'SELECT COUNT(*) FROM calendar_service_requests')
  for (const value of [undefined, '', 'off', 'true', '30']) { on.PRUNE_REQUEST_LOG = value; expect(await pruneRequestLog(on, now)).toBe(0) } expect(left()).toBe(1202)
  on.PRUNE_REQUEST_LOG = 'on'; expect(await pruneRequestLog(on, now)).toBe(500); expect(left()).toBe(702)
  expect(rows(on, "SELECT request_id FROM calendar_service_requests WHERE request_id='old-1199'")).toEqual([]) // oldest first
  await pruneRequestLog(on, now); await pruneRequestLog(on, now); expect(await pruneRequestLog(on, now)).toBe(0); expect(rows(on, 'SELECT request_id FROM calendar_service_requests ORDER BY request_id')).toEqual([{ request_id: 'edge' }, { request_id: 'new' }])
  // No site has it switched on.
  const configs = import.meta.glob(['../../wrangler*.jsonc'], { query: '?raw', import: 'default', eager: true }) as Record<string, string>; expect(Object.keys(configs).length).toBeGreaterThan(2); for (const text of Object.values(configs)) expect(text).not.toContain('PRUNE_REQUEST_LOG')
})

it('C7 lists of more than 5,000 events say so and give the rest on the next page', async () => {
  const day = (i: number) => `${new Date(Date.UTC(2020, 0, 1 + Math.floor(i / 2))).toISOString().slice(0, 10)}T09:00:00Z` // two events share each start
  const all = async (read: (after: string) => Promise<any>) => { const ids: string[] = []; let after = ''; let pages = 0; do { const body = await read(after); ids.push(...body.events.map((e: any) => e.id)); after = body.next ? `after=${encodeURIComponent(body.next)}` : ''; pages += 1 } while (after && pages < 9); return { pages, ids: new Set(ids).size, n: ids.length } }
  const mz = makeEnv(mozaico); fill(mz, 5003, day)
  expect(await all(async (after) => (await as(mz, 'office')('GET', `/api/events?${after}`)).body)).toEqual({ pages: 2, ids: 5003, n: 5003 })
  const mp = makeEnv({ ...mozaico, AUTH_MODE: undefined, HUB: undefined, HUB_PROJECT: undefined, LOCALE: 'es', CRM_HOST: undefined }); mp.CALENDAR_DB.raw.prepare("INSERT OR IGNORE INTO calendar_workspaces (id,name,source,created_at,updated_at) VALUES ('public','p','local','x','x')").run(); fill(mp, 5003, day, { workspace: 'public' })
  expect(await all(async (after) => (await call(mp, `/api/events?${after}`)).body)).toEqual({ pages: 2, ids: 5003, n: 5003 })
  const crmList = (after: string) => crm(mz, 'GET', '', undefined, after ? `?${after}` : '').then((r) => r.body)
  expect(await all(crmList)).toEqual({ pages: 2, ids: 5003, n: 5003 }); expect((await crmList('')).events).toHaveLength(5000)
  const few = makeEnv(mozaico); fill(few, 5000, day); expect((await as(few, 'office')('GET', '/api/events')).body.next).toBeUndefined()
  expect((await as(few, 'office')('GET', '/api/events?after=nonsense')).status).toBe(400)
})

it('C7 the same-customer check reads past 2,000 jobs, and every waiting request is on the board', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-04T18:00:00Z') })
  try {
    const on = makeEnv(); const office = as(on, 'office'); fill(on, 2100, (i) => `2027-01-${String(5 + (i % 20)).padStart(2, '0')}T09:00:00Z`)
    await office('POST', '/api/dispatch/jobs', job('Zed, Zoe', '2027-11-02', { assignee: '' }))
    expect(await office('POST', '/api/dispatch/jobs', job('Zoe Zed', DAY, { timing: null, location: '' }))).toMatchObject({ status: 409, body: { error: expect.stringContaining('Zed, Zoe') } })
    const many = makeEnv(); for (let i = 0; i < 230; i += 1) await store.saveRequest(many, { id: `r${i}`, departmentKey: 'operations', title: `Request ${i}`, location: '', description: '', notes: '', service: 'Inspection', assignee: '', status: 'Scheduled', urgent: false, closeout: {}, minutes: 60 }, new Date().toISOString())
    expect((await as(many, 'office')('GET', `/api/dispatch/board?from=${DAY}&to=${DAY}`)).body.requests).toHaveLength(230)
  } finally { vi.useRealTimers() }
})

it('C7 the next opening reads only the two weeks it looks at', async () => {
  const on = makeEnv(); const office = as(on, 'office'); const now = Date.parse('2027-03-01T16:00:00Z') / 1000
  for (const date of ['2027-03-02', '2027-03-15', '2027-03-16', '2027-09-01']) await office('POST', '/api/dispatch/jobs', job('Lee', date))
  expect((await store.busyTimes(on, 'crew a', now)).map((b) => new Date(b.start * 1000).toISOString().slice(0, 10)).sort()).toEqual(['2027-03-02', '2027-03-15'])
})

it('C9 amounts in other words are hidden from Limited staff; addresses, phones, times and dates are not', () => {
  for (const text of ['deposit 2500', 'Deposit: 2,500.00', '2500 deposit', 'balance due 900', 'Invoice 4410 sent', 'USD 3500', '3,500 USD', '3500 dollars', 'paid 1200 cash', 'fee 75', 'saldo 900', 'depósito de 500', '500 de depósito', '1500 dólares', 'anticipo 300', 'price is 12k', '4500 cash', 'check for 3200', 'deposit 500 of 1,000', 'cheque de 900', '800 en efectivo', 'paid 2500/5000', 'cost 1200-1500', 'paid 1,200/2,400']) expect(redactMoney(text), text).not.toMatch(/\d/u)
  for (const text of ['12 Oak St, Glendale, CA 91206', 'Call (818) 555-0100', '9:30 AM', 'Mar 2 to Mar 5', '30 squares, 6:12 pitch', 'Job 1584', '2 crews', 'Balance due, call 818-555-0100', 'Job 1584 deposit', 'total 30 squares', 'check 2 vents', 'Payment 5/12', 'Payment 5/12/2027', 'paid 5/12 2 squares', 'paid, 9:30 AM']) expect(redactMoney(text)).toBe(text)
  expect(redactMoney('paid 5/12 2500')).toBe('paid 5/12 •••')
})

it('C9 billing is released only by a manager of the department the job is in, not by moving the job first', async () => {
  const levels = { mover: { sales: 'manager', operations: 'operator' } }; const on = makeEnv(); const office = as(on, 'office')
  const made = (await office('POST', '/api/dispatch/jobs', job('Lee', DAY))).body.job
  const grant = on.CALENDAR_DB.raw.prepare("INSERT INTO calendar_grants (id,department_key,subject,role,created_by,created_at) VALUES (?,?,'office@example.com',?,'x','x')"); for (const [key, role] of Object.entries(levels.mover)) grant.run(key, key, role); __resetHubCache()
  expect((await office('PUT', `/api/dispatch/jobs/${made.id}`, { departmentKey: 'sales', closeout: { billing: true } })).status).toBe(403)
  expect(rows(on, 'SELECT closeout_json, department_key FROM dispatch_jobs')).toEqual([{ closeout_json: '{}', department_key: 'operations' }])
  expect((await office('PUT', `/api/dispatch/jobs/${made.id}`, { departmentKey: 'sales' })).status).toBe(200) // moving it alone stays allowed
})

it('C9 a database error is never shown, on the health check or anywhere else', async () => {
  const on = makeEnv(); on.CALENDAR_DB.prepare = (() => { throw new Error('D1_ERROR: no such table secret_table: SQLITE_ERROR JSON') }) as never
  const health = await call(on, '/api/health'); expect(health).toMatchObject({ status: 503, body: { ok: false } }); expect(JSON.stringify(health.body)).not.toMatch(/D1|secret|SQL/u)
  const board = await as(on, 'owner')('GET', `/api/dispatch/board?from=${DAY}&to=${DAY}`); expect(board.status).toBe(500); expect(JSON.stringify(board.body)).not.toMatch(/D1|secret|SQL/u)
  const broken = await worker.fetch(new Request(`${ORIGIN}/api/dispatch/jobs`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json', cookie: 'hub_session=owner' }, body: '{"a":' }), makeEnv(), ctx); expect(broken.status).toBe(400); expect(await broken.json()).toEqual({ error: 'The request body must be JSON.' })
})

it('C9 a job in another department stays anonymous in a chat request and hides amounts in warnings', async () => {
  const on = makeEnv(); const owner = as(on, 'owner'); await owner('POST', '/api/dispatch/jobs', job('Private Matter', DAY, { departmentKey: 'executive', assignee: '', location: '88 Pine St, Burbank, CA 91501' })); await owner('POST', '/api/dispatch/jobs', job('Visible Vera', DAY, { assignee: '', location: '99 Pine St, Burbank, CA 91501' }))
  const chat = (ref: string, location: string) => addChatRequest(on, { ref, title: `Customer ${ref}`, location, service: 'Repair', urgent: false, notes: 'leak', chatUrl: '' })
  await chat('one-1', '88 Pine St, Burbank'); await chat('two-2', '99 Pine St, Burbank')
  const notes = rows(on, "SELECT notes FROM dispatch_jobs WHERE id LIKE 'chat-%' ORDER BY id").map((r) => String(r.notes)); expect(notes[0]).toContain('May be the same'); expect(notes[0]).not.toContain('Private'); expect(notes[1]).toContain('Visible Vera')
})

it('review 7: a search finds a name with or without its accents', async () => {
  const on = makeEnv(); const office = as(on, 'office'); await office('POST', '/api/dispatch/jobs', job('PEÑA, María', DAY))
  for (const q of ['peña', 'PEÑA', 'pena', 'maría', 'MARÍA', 'maria']) expect((await office('GET', `/api/dispatch/search?q=${encodeURIComponent(q)}`)).body.jobs, q).toHaveLength(1)
})
it('review 12: a day, an hour or a time zone that does not exist, or an end before the start, never gets in', async () => {
  const on = makeEnv(); const put = (start: string, end: string, isAllDay = false) => crm(on, 'PUT', 'e1', { title: 'A', start, end, isAllDay, calendarId: 'team', revision: 1 }).then((r) => r.status)
  expect(await put('2027-02-31', '2027-03-03', true)).toBe(400); expect(await put('2027-02-28T25:00:00Z', '2027-03-01T10:00:00Z')).toBe(400); expect(await put('2027-03-01T09:00:00+00:00', '2027-03-01T09:30:00+05:00')).toBe(400)
  expect(await put('2027-03-01T09:00-08:00[America/Nowhere]', '2027-03-01T10:00-08:00[America/Nowhere]')).toBe(400); expect(await put('2027-03-01T09:00-08:00[America/Los_Angeles]', '2027-03-01T10:00-08:00[America/Los_Angeles]')).toBeLessThan(300); expect(await put('2028-02-29', '2028-03-01', true)).toBeLessThan(300)
  // An offset that is not that zone's, and an hour that the clock change skips.
  expect(await put('2027-03-01T09:00-05:00[America/Los_Angeles]', '2027-03-01T10:00-05:00[America/Los_Angeles]')).toBe(400); expect(await put('2027-03-14T02:30-08:00[America/Los_Angeles]', '2027-03-14T04:00-07:00[America/Los_Angeles]')).toBe(400)
})
