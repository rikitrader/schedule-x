// Calendar audit 2026-12-29, items C2, C4 and C11 (c): two people on one job, and copies the CRM sends.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { __resetHubCache } from '../hub'
import { as, between, count, crm, job, makeEnv, rows, syncWorld, WS } from '../test/dispatch-world'
import { applyApprovedChange } from './approved'

beforeEach(() => { __resetHubCache() })
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })
const DAY = '2027-03-02'

it('C2 two people save the same job at the same moment: one is saved, the other is told to look again', async () => {
  const on = makeEnv(); const office = as(on, 'office'); const made = (await office('POST', '/api/dispatch/jobs', job('Lee', DAY))).body.job; const path = `/api/dispatch/jobs/${made.id}`
  for (const [mine, theirs] of [[{ notes: 'gate code 1' }, { notes: 'dog in yard' }], [{ status: 'Confirmed' }, { notes: 'call first' }], [{ closeout: { photos: true } }, { urgent: true }], [{ title: 'Lee A' }, { notes: 'x' }]]) {
    const version = (await office('GET', `/api/dispatch/board?from=${DAY}&to=${DAY}`)).body.jobs[0].version
    between(on, async () => expect((await as(on, 'owner')('PUT', path, { ...theirs, baseVersion: version })).status).toBe(200)); const before = JSON.stringify(rows(on, 'SELECT * FROM dispatch_schedule'))
    expect(await office('PUT', path, { ...mine, baseVersion: version }), JSON.stringify(mine)).toMatchObject({ status: 409, body: { changed: true, error: expect.stringContaining('Someone else just changed this job') } })
    expect(JSON.stringify(rows(on, 'SELECT * FROM dispatch_schedule'))).not.toBe(before) // the first one's save is there, untouched
  }
})

it('C2 a next-step or closeout click on an old copy changes nothing', async () => {
  const on = makeEnv(); const office = as(on, 'office'); const made = (await office('POST', '/api/dispatch/jobs', job('Lee', DAY))).body.job; const path = `/api/dispatch/jobs/${made.id}`
  await office('PUT', path, { status: 'Canceled', baseVersion: made.version })
  for (const body of [{ status: 'Confirmed' }, { closeout: { photos: true } }]) expect((await office('PUT', path, { ...body, baseVersion: made.version })).status).toBe(409)
  expect(rows(on, 'SELECT status, closeout_json FROM dispatch_jobs')).toEqual([{ status: 'Canceled', closeout_json: '{}' }])
})

it('C2 a request two people work on at once: one date, one note, never an error page', async () => {
  for (const [mine, theirs] of [[{ timing: { date: DAY, time: 540, minutes: 60 } }, { timing: { date: '2027-03-03', time: 540, minutes: 60 } }], [{ notes: 'a' }, { notes: 'b' }], [{ timing: { date: DAY, time: 540, minutes: 60 } }, { notes: 'b' }]]) {
    const on = makeEnv(); const office = as(on, 'office'); const made = (await office('POST', '/api/dispatch/jobs', job('Lee', DAY, { timing: null }))).body.job; const path = `/api/dispatch/jobs/${made.id}`
    between(on, async () => expect((await as(on, 'owner')('PUT', path, { ...theirs, baseVersion: made.version })).status).toBe(200))
    expect((await office('PUT', path, { ...mine, baseVersion: made.version })).status).toBe(409); expect(count(on, 'SELECT COUNT(*) FROM calendar_events')).toBeLessThan(2)
  }
})

it('C2 a delete, or a move back to requests, does not throw away what somebody saved at the same moment', async () => {
  for (const act of ['DELETE', 'request']) for (const timing of [job('x', DAY).timing, null]) {
    if (act === 'request' && !timing) continue
    const on = makeEnv(); const office = as(on, 'office'); const made = (await office('POST', '/api/dispatch/jobs', job('Lee', DAY, { timing }))).body.job; const path = `/api/dispatch/jobs/${made.id}`
    between(on, async () => expect((await as(on, 'owner')('PUT', path, { status: 'Scheduled', urgent: true, closeout: { photos: true }, baseVersion: made.version })).status).toBe(200))
    expect((act === 'DELETE' ? await office('DELETE', `${path}?version=${made.version}`) : await office('PUT', path, { timing: null, baseVersion: made.version })).status).toBe(409)
    expect(rows(on, 'SELECT urgent FROM dispatch_jobs')).toEqual([{ urgent: 1 }]); expect(count(on, 'SELECT COUNT(*) FROM calendar_events')).toBe(timing ? 1 : 0)
  }
})

it('C2 a cancel Work Orders already logged goes through although somebody saved a note meanwhile', async () => {
  for (const act of ['cancel', 'delete', 'request']) {
    let during: (() => Promise<unknown>) | null = null
    const w = syncWorld({ WORKORDERS: { readiness: async () => ({ ok: true, needsMaterial: false, reasons: [], earliest: null, exception: null, workOrders: [] }), requestSchedule: async (q: any) => { await during?.(); return q.kind === 'cancel' ? { id: null, status: 'applied_immediately', message: '' } : { id: 'CR-T1', status: 'waiting', message: '' } } } })
    const office = as(w.on, 'office'); await office('POST', '/api/dispatch/jobs', job('Reroof', DAY, { service: 'Installation', reason: 'new job' }))
    expect(await applyApprovedChange(w.on, { requestId: 'CR-T1', boardEventId: null, date: DAY, days: 1, time: 540, minutes: 60, assignee: 'Crew A', service: 'Installation' })).toEqual({ ok: true })
    const { id, version } = (await office('GET', `/api/dispatch/board?from=${DAY}&to=${DAY}`)).body.jobs[0]; const path = `/api/dispatch/jobs/${id}`
    during = async () => { during = null; expect((await as(w.on, 'owner')('PUT', path, { notes: 'late note' })).status).toBe(200) }
    const answer = act === 'delete' ? await office('DELETE', `${path}?version=${version}&reason=not+needed`) : await office('PUT', path, { ...(act === 'cancel' ? { status: 'Canceled' } : { timing: null }), reason: 'not needed', baseVersion: version })
    expect(answer.status, act).toBeLessThan(300); expect(rows(w.on, "SELECT id FROM dispatch_schedule WHERE status<>'Canceled'")).toEqual([])
  }
})

const event = (extra: Record<string, unknown> = {}) => ({ title: 'Meeting', start: `${DAY}T09:00-08:00[America/Los_Angeles]`, end: `${DAY}T10:00-08:00[America/Los_Angeles]`, calendarId: 'team', description: '', location: '', ...extra })
const mozaico = { BRAND_KIT: undefined, HUB_PROJECT: 'mozaico', CRM_HOST: 'mozaico.xyz' }

it('C2 Mozaico: the second of two people saving one event is told, and nothing is overwritten or sent to the CRM', async () => {
  const on = makeEnv(mozaico); const office = as(on, 'office'); const made = (await office('POST', '/api/events', event({ departmentKey: 'operations' }))).body.event; const path = `/api/events/${made.id}`
  const save = (user: string, title: string, revision?: number) => as(on, user)('PUT', path, event({ departmentKey: 'operations', title, ...(revision ? { revision } : {}) }))
  between(on, async () => expect((await save('owner', 'A', 1)).status).toBe(200)); expect((await save('office', 'B', 1)).status).toBe(409)
  expect(rows(on, 'SELECT title, revision FROM calendar_events')).toEqual([{ title: 'A', revision: 2 }])
  expect(await save('office', 'C', 1)).toMatchObject({ status: 409, body: { changed: true, error: expect.stringContaining('Someone else just changed this event') } })
  expect((await office('DELETE', `${path}?revision=1`)).status).toBe(409)
  expect(count(on, "SELECT COUNT(*) FROM calendar_webhook_outbox WHERE event_type<>'calendar.event.created'")).toBe(1)
  expect((await save('office', 'D')).status).toBe(200) // a department agent that sends no copy number works as before
  expect((await office('DELETE', `${path}?revision=3`)).status).toBe(204)
})

it('C2 in the very same millisecond the refused save leaves nothing behind: no note, no status, no message to the CRM', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-04T18:00:00Z') }); const timing = (date: string) => ({ date, time: 540, minutes: 60 })
  const cases: Array<[unknown, (send: ReturnType<typeof as>, path: string) => Promise<{ status: number }>, (send: ReturnType<typeof as>, path: string) => Promise<{ status: number }>]> = [
    [timing(DAY), (s, p) => s('PUT', p, { title: 'First' }), (s, p) => s('PUT', p, { title: 'Second', status: 'Confirmed' })],
    [null, (s, p) => s('PUT', p, { timing: timing(DAY) }), (s, p) => s('PUT', p, { timing: timing('2027-03-03'), urgent: true })],
    [timing(DAY), (s, p) => s('DELETE', p), (s, p) => s('PUT', p, { timing: null })],
    [timing(DAY), (s, p) => s('DELETE', p), (s, p) => s('DELETE', p)],
  ]
  for (const [i, [start, first, second]] of cases.entries()) {
    const on = makeEnv(); const office = as(on, 'office'); const made = (await office('POST', '/api/dispatch/jobs', job('Lee', DAY, { timing: start }))).body.job; const path = `/api/dispatch/jobs/${made.id}`; let after = ''
    const state = () => JSON.stringify([rows(on, 'SELECT * FROM calendar_events'), rows(on, 'SELECT * FROM dispatch_jobs'), rows(on, 'SELECT id FROM calendar_webhook_outbox ORDER BY id')])
    between(on, async () => { expect((await first(as(on, 'owner'), path)).status).toBeLessThan(300); after = state() }); expect((await second(office, path)).status, String(i)).toBe(409); expect(state(), String(i)).toBe(after)
  }
})

it('C4 a job deleted on the board does not come back with a late CRM copy; a newer one from the CRM does', async () => {
  for (const extra of [{}, mozaico]) {
    const on = makeEnv(extra); const office = as(on, 'office'); const board = !('HUB_PROJECT' in extra)
    const id = board ? (await office('POST', '/api/dispatch/jobs', job('Lee', DAY))).body.job.id : (await office('POST', '/api/events', event({ departmentKey: 'operations' }))).body.event.id
    const revision = Number(rows(on, 'SELECT revision FROM calendar_events')[0].revision)
    expect((await office('DELETE', board ? `/api/dispatch/jobs/${id}` : `/api/events/${id}`)).status).toBe(204)
    for (const step of ['waiting', 'delivered']) {
      if (step === 'delivered') on.CALENDAR_DB.raw.prepare("UPDATE calendar_webhook_outbox SET status='delivered'").run()
      expect(await crm(on, 'PUT', id, event({ revision })), step).toMatchObject({ status: 200, body: { conflict: true } }); expect(count(on, 'SELECT COUNT(*) FROM calendar_events')).toBe(0)
    }
    expect((await crm(on, 'PUT', id, event({ revision: revision + 2, title: 'On again' }))).status).toBe(200); expect(rows(on, 'SELECT title FROM calendar_events')).toEqual([{ title: 'On again' }])
    // And the entry that is back is changed like any other, whatever was deleted before it.
    expect((await crm(on, 'PUT', id, event({ revision: revision + 3, title: 'Edited' }))).status).toBe(200); expect(rows(on, 'SELECT title FROM calendar_events')).toEqual([{ title: 'Edited' }])
  }
})

it('C11 the CRM sending the same copy under a higher number does not make a waiting move stale', async () => {
  const w = syncWorld(); const office = as(w.on, 'office'); await office('POST', '/api/dispatch/jobs', job('Reroof', DAY, { service: 'Installation', reason: 'new job' }))
  const approve = (requestId: string, date: string) => applyApprovedChange(w.on, { requestId, boardEventId: null, date, days: 1, time: 540, minutes: 60, assignee: 'Crew A', service: 'Installation' })
  expect(await approve('CR-T1', DAY)).toEqual({ ok: true }); const row = rows(w.on, 'SELECT * FROM calendar_events')[0] as Record<string, any>
  expect((await office('PUT', `/api/dispatch/jobs/${row.id}`, { timing: { date: '2027-03-04', time: 540, minutes: 60 }, reason: 'rain' })).status).toBe(202)
  w.on.CALENDAR_DB.raw.prepare("UPDATE calendar_webhook_outbox SET status='delivered'").run()
  const same = { title: row.title, start: row.start_at, end: row.end_at, calendarId: row.calendar_id, description: row.description, location: row.location }
  expect((await crm(w.on, 'PUT', row.id, { ...same, revision: row.revision + 4 })).status).toBe(200); expect(rows(w.on, 'SELECT revision FROM calendar_events')).toEqual([{ revision: row.revision + 4 }])
  expect(await approve('CR-T2', '2027-03-04')).toEqual({ ok: true })
  expect(String(rows(w.on, 'SELECT start_at FROM calendar_events WHERE workspace_id=?', WS)[0].start_at)).toContain('2027-03-04')
})

it('review 1: a cancel or a move back to requests keeps what somebody else saved meanwhile, also from the full form', async () => {
  const lates: Array<[Record<string, unknown>, Record<string, unknown>]> = [
    [{ notes: 'gas leak, call owner', urgent: true }, { notes: 'gas leak, call owner', urgent: 1 }], [{ title: 'Reroof NEW', location: '99 New St' }, { title: 'Reroof NEW', location: '99 New St' }], [{ closeout: { photos: true } }, {}]]
  for (const act of ['cancel', 'request']) for (const form of [false, true]) for (const [late, kept] of lates) {
    let during: (() => Promise<unknown>) | null = null
    const w = syncWorld({ WORKORDERS: { readiness: async () => ({ ok: true, needsMaterial: false, reasons: [], earliest: null, exception: null, workOrders: [] }), requestSchedule: async (q: any) => { await during?.(); return q.kind === 'cancel' ? { id: null, status: 'applied_immediately', message: '' } : { id: 'CR-T1', status: 'waiting', message: '' } } } })
    const office = as(w.on, 'office'); await office('POST', '/api/dispatch/jobs', job('Reroof', DAY, { service: 'Installation', reason: 'new job' }))
    await applyApprovedChange(w.on, { requestId: 'CR-T1', boardEventId: null, date: DAY, days: 1, time: 540, minutes: 60, assignee: 'Crew A', service: 'Installation' })
    const was = (await office('GET', `/api/dispatch/board?from=${DAY}&to=${DAY}`)).body.jobs[0]; const path = `/api/dispatch/jobs/${was.id}`
    during = async () => { during = null; expect((await as(w.on, 'owner')('PUT', path, { ...late, reason: 'fix' })).status).toBe(200) }
    const all = form ? { title: was.title, location: was.location, service: was.service, assignee: was.assignee, status: was.status, departmentKey: was.departmentKey, urgent: was.urgent, notes: was.notes } : {}
    expect((await office('PUT', path, { ...all, ...(act === 'cancel' ? { status: 'Canceled' } : { timing: null }), reason: 'not needed', baseVersion: was.version })).status).toBe(200)
    const [saved] = rows(w.on, `SELECT title,location,notes,urgent,closeout_json,status FROM ${act === 'cancel' ? 'dispatch_schedule' : 'dispatch_jobs'}`) as Array<Record<string, unknown>>
    expect(saved, JSON.stringify([act, form, late])).toMatchObject({ ...kept, status: act === 'cancel' ? 'Canceled' : 'Scheduled' }); if (late.closeout) expect(JSON.parse(String(saved.closeout_json))).toHaveProperty('photos')
  }
})

it('review 1: what this person typed with the cancel still wins over the older text', async () => {
  let during: (() => Promise<unknown>) | null = null
  const w = syncWorld({ WORKORDERS: { readiness: async () => ({ ok: true, needsMaterial: false, reasons: [], earliest: null, exception: null, workOrders: [] }), requestSchedule: async (q: any) => { await during?.(); return q.kind === 'cancel' ? { id: null, status: 'applied_immediately', message: '' } : { id: 'CR-T1', status: 'waiting', message: '' } } } })
  const office = as(w.on, 'office'); await office('POST', '/api/dispatch/jobs', job('Reroof', DAY, { service: 'Installation', reason: 'new job' }))
  await applyApprovedChange(w.on, { requestId: 'CR-T1', boardEventId: null, date: DAY, days: 1, time: 540, minutes: 60, assignee: 'Crew A', service: 'Installation' })
  const was = (await office('GET', `/api/dispatch/board?from=${DAY}&to=${DAY}`)).body.jobs[0]; const path = `/api/dispatch/jobs/${was.id}`
  during = async () => { during = null; await as(w.on, 'owner')('PUT', path, { urgent: true, reason: 'fix' }) }
  expect((await office('PUT', path, { status: 'Canceled', notes: 'Customer sold the house', reason: 'not needed', baseVersion: was.version })).status).toBe(200)
  expect(rows(w.on, 'SELECT notes,urgent,status FROM dispatch_schedule')).toEqual([{ notes: 'Customer sold the house', urgent: 1, status: 'Canceled' }])
})

it('review 4+5: approving a date for a waiting request never erases a note saved at that moment', async () => {
  const w = syncWorld(); const office = as(w.on, 'office'); const made = (await office('POST', '/api/dispatch/jobs', job('Reroof', DAY, { service: 'Installation', timing: null }))).body.job
  expect((await office('PUT', `/api/dispatch/jobs/${made.id}`, { timing: { date: DAY, time: 540, minutes: 60 }, reason: 'ready', baseVersion: made.version })).status).toBe(202)
  between(w.on, async () => { expect((await as(w.on, 'owner')('PUT', `/api/dispatch/jobs/${made.id}`, { notes: 'gate code 9' })).status).toBe(200) })
  const approve = () => applyApprovedChange(w.on, { requestId: 'CR-T1', boardEventId: null, date: DAY, days: 1, time: 540, minutes: 60, assignee: 'Crew A', service: 'Installation' })
  expect((await approve()).ok).toBe(false); expect(rows(w.on, 'SELECT notes FROM dispatch_jobs')).toEqual([{ notes: 'gate code 9' }])
})

const asking = (during: () => Promise<unknown> | undefined) => syncWorld({ WORKORDERS: { readiness: async () => ({ ok: true, needsMaterial: false, reasons: [], earliest: null, exception: null, workOrders: [] }), requestSchedule: async (q: any) => { await during(); return q.kind === 'cancel' ? { id: null, status: 'applied_immediately', message: '' } : { id: 'CR-T1', status: 'waiting', message: '' } } } })
const booked = (w: ReturnType<typeof syncWorld>, date = DAY) => applyApprovedChange(w.on, { requestId: 'CR-T1', boardEventId: null, date, days: 1, time: 540, minutes: 60, assignee: 'Crew A', service: 'Installation' })
it('second review: approving a move of a job on the board never erases what somebody saved at that moment', async () => {
  for (const [late, kept] of [[{ notes: 'gate code 9' }, { notes: 'gate code 9' }], [{ urgent: true }, { urgent: 1 }], [{ closeout: { photos: true } }, { closeout_json: expect.stringContaining('photos') }]] as const) {
  const w = asking(() => undefined); const office = as(w.on, 'office'); await office('POST', '/api/dispatch/jobs', job('Reroof', DAY, { service: 'Installation', reason: 'new job' })); expect(await booked(w)).toEqual({ ok: true })
  const [was] = (await office('GET', `/api/dispatch/board?from=${DAY}&to=${DAY}`)).body.jobs; w.on.CALENDAR_DB.raw.exec("UPDATE pending_changes SET request_id='CR-OLD'")
  expect((await office('PUT', `/api/dispatch/jobs/${was.id}`, { timing: { date: '2027-03-04', time: 540, minutes: 60 }, reason: 'rain', baseVersion: was.version })).status).toBe(202)
  expect((await office('GET', '/api/dispatch/search?q=reroof')).body.jobs[0].pending, 'the search says it waits').toBeTruthy()
  between(w.on, async () => { expect((await as(w.on, 'owner')('PUT', `/api/dispatch/jobs/${was.id}`, late)).status).toBe(200) })
  expect((await booked(w, '2027-03-04')).ok, JSON.stringify(late)).toBe(false); expect(rows(w.on, 'SELECT notes,urgent,closeout_json,start_at FROM dispatch_schedule')).toMatchObject([{ ...kept, start_at: expect.stringContaining(DAY) }])
  }
})
it('second review: a cancel goes through without the billing tick this person may no longer set, and line breaks are no change', async () => {
  for (const act of [{ status: 'Canceled' }, { timing: null }]) {
    let during: (() => Promise<unknown>) | null = null; const w = asking(() => during?.()); const office = as(w.on, 'office')
    const grant = w.on.CALENDAR_DB.raw.prepare("INSERT INTO calendar_grants (id,department_key,subject,role,created_by,created_at) VALUES (?,?,'office@example.com',?,'x','x')"); grant.run('g1', 'operations', 'manager'); grant.run('g2', 'sales', 'operator'); __resetHubCache()
    await office('POST', '/api/dispatch/jobs', job('Reroof', DAY, { service: 'Installation', notes: 'a\r\nb', reason: 'new job' })); expect(await booked(w)).toEqual({ ok: true })
    const [was] = (await office('GET', `/api/dispatch/board?from=${DAY}&to=${DAY}`)).body.jobs; const path = `/api/dispatch/jobs/${was.id}`; expect(was.notes).toBe('a\r\nb')
    during = async () => { during = null; expect((await as(w.on, 'owner')('PUT', path, { notes: 'late note', reason: 'fix' })).status).toBe(200); w.on.CALENDAR_DB.raw.exec("UPDATE calendar_events SET department_key='sales'; UPDATE dispatch_jobs SET department_key='sales'") }
    expect(await office('PUT', path, { ...act, notes: 'a\nb', closeout: { billing: true, photos: true }, reason: 'not needed', baseVersion: was.version }), JSON.stringify(act)).toMatchObject({ status: 200 })
    const [saved] = rows(w.on, `SELECT notes,closeout_json,department_key FROM ${act.status ? 'dispatch_schedule' : 'dispatch_jobs'}`) as Array<Record<string, unknown>>
    expect(saved).toMatchObject({ notes: 'late note', department_key: 'sales' }); expect(Object.keys(JSON.parse(String(saved.closeout_json)))).toEqual(['photos'])
  }
})
