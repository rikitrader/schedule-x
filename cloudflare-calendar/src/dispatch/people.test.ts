import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyApprovedChange } from './approved'
import { bookFromEmail } from './email-booking'
import { crmPut } from './crm-guard'
import { peopleIn } from './people'
import { as, between, count, makeEnv, type TestEnv } from '../test/dispatch-world'

// A person may be on several crews and has one day (owner rule 2026-12-31). The write itself counts, for the crew and for each of its people.
afterEach(() => { vi.unstubAllGlobals() })
const WED = '2027-03-03'; const THU = '2027-03-04'; const FRI = '2027-03-05'
const JESUS = { id: 'u1', name: 'Jesus Garcia' }; const ONE = '1579 Team'; const TWO = 'Crew 2 - Jesus & Roman'
const CREWS = [{ id: 'c1', name: ONE, members: [JESUS, { id: 'u2', name: 'Kevin Lopez' }] }, { id: 'c2', name: TWO, members: [JESUS, { id: 'u3', name: 'Román Pérez' }] }, { id: 'c3', name: 'Crew 3', members: [{ id: 'u4', name: 'Angel Diaz' }] }]
const READY = { ok: true, needsMaterial: true, reasons: [], earliest: null, exception: null, workOrders: ['WO-1'] }
function world(o: { crews?: any[]; limit?: number | null } = {}) {
  const requests: any[] = []; const st: { down: boolean; retired?: any[] } = { down: false }
  const on = makeEnv({ SCHEDULE_APPROVAL: 'on', CREW: { catalog: async () => { if (st.down) throw new Error('down'); return st.retired ? { crews: CREWS.filter((c) => !st.retired!.includes(c)), retired: st.retired } : { crews: o.crews ?? CREWS } } }, WORKORDERS: { readiness: async () => READY, requestSchedule: async (r: any) => { requests.push(r); return { id: `CR-${100 + requests.length}`, status: 'waiting', message: '' } }, ...(o.limit === null ? {} : { repairDays: async () => ({ ok: true, repairsPerDay: o.limit ?? 2 }) }) } }) as TestEnv
  const ask = (job: string, date: string, crew: string, more: any = {}) => as(on, 'office')('POST', '/api/dispatch/jobs', { title: `Job ${job}`, location: `${job} Oak St`, service: 'Installation', assignee: crew, departmentKey: 'operations', acculynxJobId: `acx-${job}`, reason: 'Customer called', timing: { date, lastDate: date, time: null }, allowDuplicate: true, ...more })
  const apply = (n: number) => { const r = requests[n - 1]; return applyApprovedChange(on, { requestId: `CR-${100 + n}`, boardEventId: r.boardEventId, date: r.date, days: r.days, time: r.time, minutes: r.minutes, assignee: r.crew, service: r.service, ...(o.limit === null ? {} : { repairsPerDay: o.limit ?? 2 }) }) }
  const book = async (job: string, date: string, crew: string, more: any = {}) => { const a = await ask(job, date, crew, more); if (a.status !== 202) throw new Error(JSON.stringify(a.body)); const r = await apply(requests.length); if (!r.ok) throw new Error(r.error) }
  const mail = (job: string, date: string, crew: string, more: any = {}) => bookFromEmail(on, { ref: `ref-${job}-x`, title: `Job ${job}`, location: '', service: 'Installation', date, time: 420, minutes: 480, days: 1, assignee: crew, notes: '', by: 'a@example.com', acculynxId: `acx-${job}`, materialChecked: true, consecutive: true, repairsPerDay: 2, ...more })
  return { on, st, requests, ask, apply, book, mail, booked: (date: string) => count(on, "SELECT COUNT(*) FROM dispatch_schedule WHERE status<>'Canceled' AND substr(start_at,1,10)=?", date) }
}
const REPAIR = { service: 'Repair' }

it('whose names count: every other crew of each person and their own name; none for an older crew app', () => {
  expect(peopleIn(CREWS, ' crew 2 -  Jesus & Roman')).toEqual([{ name: 'Jesus Garcia', others: ['jesus garcia', '1579 team'], all: ['jesus garcia', '1579 team', 'crew 2 - jesus & roman'] }, { name: 'Román Pérez', others: ['roman perez'], all: ['roman perez', 'crew 2 - jesus & roman'] }])
  expect(peopleIn(CREWS, 'Jesus Garcia')[0].others).toEqual(['1579 team', 'crew 2 - jesus & roman']); expect(peopleIn(CREWS.map(({ id, name }) => ({ id, name })), TWO)).toEqual([]); expect(peopleIn(CREWS, 'AAA Roofing')).toEqual([])
})

describe('one person, one day', () => {
  it('an installation with the other crew is refused when asked, and says who, where and when; other crews and days are free', async () => {
    const w = world(); await w.book('1579', WED, ONE)
    const no = await w.ask('1666', WED, TWO); expect(no.status).toBe(409); expect(no.body.error).toBe("Jesus Garcia is already on Job 1579 with 1579 Team on Wed 3/3. Somebody on two crews can't be on two jobs the same day. Pick another day or crew.")
    for (const [date, crew] of [[THU, TWO], [WED, 'Crew 3']]) expect((await w.ask('1666', date, crew)).status).toBe(202)
    const span = await w.ask('1700', '2027-03-02', TWO, { timing: { date: '2027-03-02', lastDate: THU, time: null } }); expect(span.body.error).toContain('Wed 3/3')
  })
  it('booked by their own name, in both orders', async () => {
    const w = world(); await w.book('1', WED, 'Jesús Garcia'); expect((await w.ask('2', WED, TWO)).body.error).toContain('Jesus Garcia is already on Job 1 on Wed 3/3')
    const v = world(); await v.book('1', WED, TWO); expect((await v.ask('2', WED, 'Jesus Garcia')).body.error).toContain(`Jesus Garcia is already on Job 1 with ${TWO}`)
  })
  it('a start time does not make room: the installation takes the whole day', async () => {
    const at = (time: number) => ({ timing: { date: WED, time, minutes: 60 } }); const w = world(); await w.book('1', WED, ONE, at(420)); expect((await w.ask('2', WED, TWO, at(900))).status).toBe(409)
  })
  it('the same job through two crews is one job', async () => {
    const w = world(); await w.book('1', WED, ONE); await w.book('1', WED, TWO); expect(w.booked(WED)).toBe(2); expect((await w.ask('2', WED, TWO)).status).toBe(409)
  })
  it('two repairs a day for the person over all their crews, never next to an installation', async () => {
    const w = world(); await w.book('1', WED, ONE, REPAIR); await w.book('2', WED, TWO, REPAIR)
    const third = await w.ask('3', WED, TWO, REPAIR); expect(third.status).toBe(409); expect(third.body.error).toContain('One person can have 2 repairs a day'); expect((await w.ask('4', WED, 'Crew 3', REPAIR)).status).toBe(202)
    const v = world(); await v.book('1', WED, ONE); expect((await v.ask('2', WED, TWO, REPAIR)).body.error).toContain('Jesus Garcia is already on Job 1'); await v.book('5', THU, ONE, REPAIR); expect((await v.ask('6', THU, TWO)).status).toBe(409)
  })
  it('a visit only needs the hour', async () => {
    const visit = (time: number) => ({ service: 'Inspection', timing: { date: WED, time, minutes: 60 } }); const w = world()
    expect((await w.ask('1', WED, 'Jesus Garcia', { ...visit(540), acculynxJobId: null })).status).toBeLessThan(300)
    expect((await w.ask('2', WED, 'Jesus Garcia', { ...visit(660), acculynxJobId: null })).status).toBeLessThan(300)
  })
  it('no visit on a day with crew work, whatever hour that is written for; the job itself may be visited', async () => {
    const visit = (time: number, job: string | null = null) => ({ service: 'Inspection', timing: { date: WED, time, minutes: 60 }, acculynxJobId: job }); const w = world()
    await w.book('1', WED, TWO, { timing: { date: WED, time: 420, minutes: 60 } }); const no = await w.ask('2', WED, 'Jesus Garcia', visit(900))
    expect(no.status).toBe(409); expect(no.body.error).toContain(`Jesus Garcia is already on Job 1 with ${TWO} on Wed 3/3.`); expect((await w.ask('1', WED, 'Jesus Garcia', visit(900, 'acx-1'))).status).toBeLessThan(300)
    expect((await w.ask('3', WED, 'Angel Diaz', visit(900))).status).toBeLessThan(300)
    const v = world(); await v.book('1', '2027-03-02', TWO, { timing: { date: '2027-03-02', lastDate: THU, time: null } }); expect((await v.ask('2', WED, 'Jesus Garcia', visit(900))).body.error).toContain('on Wed 3/3.')
  })
  it('a person written next to a crew, and a retired crew that still has days', async () => {
    const w = world(); await w.book('1', WED, ONE); expect((await w.ask('2', WED, 'Crew 3, Jesus Garcia')).body.error).toContain('Jesus Garcia is already on Job 1')
    w.st.retired = [CREWS[0]]; expect((await w.ask('3', WED, TWO)).body.error).toContain('Jesus Garcia is already on Job 1')
  })
  it('a canceled entry frees the person', async () => {
    const w = world(); await w.book('1', WED, ONE); w.on.CALENDAR_DB.raw.exec("UPDATE dispatch_jobs SET status='Canceled'"); expect((await w.ask('2', WED, TWO)).status).toBe(202)
  })
})

describe('at the write', () => {
  it('two accepts at the same moment for two crews of one person: one lands', async () => {
    const w = world(); await w.ask('1', WED, ONE); await w.ask('2', WED, TWO); let other: any
    between(w.on, async () => { other = await w.apply(1) }); const late = await w.apply(2)
    expect(other).toEqual({ ok: true }); expect(late.ok).toBe(false); expect(late.error).toContain('Jesus Garcia is already on Job 1'); expect(w.booked(WED)).toBe(1)
  })
  it('the same for a booking Work Orders writes, on any of its days', async () => {
    const w = world(); await w.ask('1', THU, ONE); let other: any
    between(w.on, async () => { other = await w.apply(1) }); const late = await w.mail('2', WED, TWO, { days: 3 }); expect(other).toEqual({ ok: true }); expect(late).toMatchObject({ ok: false }); expect(w.booked(WED) + w.booked(FRI)).toBe(0)
    expect(await w.mail('3', THU, TWO)).toMatchObject({ ok: false, error: expect.stringContaining('Jesus Garcia is already on Job 1') })
  })
  it('who is on the crew can not be read: crew work is refused everywhere', async () => {
    const w = world(); await w.ask('1', WED, TWO); w.st.down = true
    expect((await w.ask('2', THU, TWO)).body.error).toContain('did not say who is on this crew'); expect((await w.apply(1)).error).toContain('did not say who is on this crew'); expect(await w.mail('3', FRI, TWO)).toMatchObject({ ok: false }); expect(w.booked(WED)).toBe(0)
  })
  it('then nobody on a crew gets a visit either, and a salesperson can be booked', async () => {
    const w = world(); await w.book('1', WED, TWO); w.st.down = true; const visit = { service: 'Inspection', acculynxJobId: null }
    expect((await w.ask('2', THU, 'Jesus Garcia', visit)).body.error).toContain('did not say who is on this crew'); expect((await w.ask('3', WED, 'Bryan', visit)).status).toBeLessThan(300)
  })
  it('an older crew app (no members) and an older Work Orders (no limit): the crew itself is counted as before', async () => {
    const w = world({ crews: CREWS.map(({ id, name }) => ({ id, name })), limit: null }); await w.book('1', WED, ONE); expect((await w.ask('2', WED, TWO)).status).toBe(202); expect((await w.ask('3', WED, ONE)).status).toBe(409)
    const v = world({ limit: null }); await v.book('1', WED, ONE, REPAIR); expect((await v.ask('2', WED, TWO, REPAIR)).body.error).toContain('1 repair a day')
  })
})

describe('drivers and held days', () => {
  const HECTOR = { id: 'd1', name: 'Hector Sample' }; const crews = [...CREWS, { id: 'c4', name: 'Hector y Cia', members: [HECTOR] }]
  const driving = (roleDrivers: any = [HECTOR]) => { const w = world({ crews }); (w.on as any).CREW = { catalog: async () => ({ crews, roleDrivers }) }; return w }
  it('D4: a driver, or a crew with only drivers, is refused for crew work at every door, and may be on a visit', async () => {
    const w = driving(); for (const who of ['Hector Sample', 'Hector y Cia', 'Crew 3, Hector Sample']) { const no = await w.ask('1', WED, who); expect(no.status).toBe(409); expect(no.body.error).toContain('Hector Sample: driver') }
    expect(await w.mail('2', WED, 'Hector y Cia')).toMatchObject({ ok: false, error: expect.stringContaining('never a roofing crew') })
    const late = driving([]); await late.ask('3', WED, 'Hector y Cia'); (late.on as any).CREW = driving().on.CREW; expect(await late.apply(1)).toMatchObject({ ok: false, error: expect.stringContaining('driver') }) // became a driver while it waited
    expect(w.requests).toHaveLength(0); expect((await w.ask('4', WED, 'Hector Sample', { service: 'Inspection', acculynxJobId: null, timing: { date: WED, time: 540, minutes: 60 } })).status).toBeLessThan(300)
    expect((await driving(undefined).ask('5', WED, 'Crew 3')).status).toBe(202); const old = world({ crews }); expect((await old.ask('6', WED, 'Hector y Cia')).status).toBe(202) // an older crew app says nothing about drivers
  })
  it('F2: no visit for somebody a waiting request holds; a salesperson is not asked about, and no answer is not "free"', async () => {
    const w = world(); const asked: any[] = []; const wo = w.on.WORKORDERS as any; wo.heldDay = async (q: any) => { asked.push(q); return { held: q.days.includes(WED) ? 'Jesus Garcia is held (TENTATIVE) on Wed 3/3.' : null } }
    const visit = (date: string) => ({ service: 'Inspection', acculynxJobId: null, timing: { date, time: 540, minutes: 60 } })
    const no = await w.ask('1', WED, 'Jesus Garcia', visit(WED)); expect(no.status).toBe(409); expect(no.body.error).toContain('TENTATIVE'); expect(asked[0]).toEqual({ crew: 'Jesus Garcia', acculynxId: null, days: [WED] })
    expect((await w.ask('2', THU, 'Jesus Garcia', visit(THU))).status).toBeLessThan(300); const n = asked.length; expect((await w.ask('3', WED, 'Bryan', visit(WED))).status).toBeLessThan(300); expect(asked).toHaveLength(n)
    wo.heldDay = async () => { throw new Error('down') }; const away = await w.ask('4', WED, 'Jesus Garcia', visit(WED)); expect(away.status).toBe(409); expect(away.body.error).toContain('did not say if these days are held') // no answer is never "free"
    wo.heldDay = async () => { throw new TypeError('The RPC receiver does not implement the method "heldDay".') }; expect((await w.ask('4', WED, 'Jesus Garcia', visit(WED))).status).toBeLessThan(300) // Work Orders from before holds
  })
  it('F2: the CRM may not move a visit onto a held day either; a nickname is the crew', async () => {
    const named = CREWS.map((c) => (c.id === 'c2' ? { ...c, nicknames: ['Los Primos'] } : c)); const w = world({ crews: named }); (w.on.WORKORDERS as any).heldDay = async (q: any) => ({ held: q.crew === TWO && q.days.includes(WED) ? 'held (TENTATIVE)' : null }) // knows only the crew's own name
    const visit = (date: string) => ({ service: 'Inspection', acculynxJobId: null, timing: { date, time: 540, minutes: 60 } }); expect((await w.ask('1', WED, 'Los Primos', visit(WED))).body.error).toContain('TENTATIVE')
    expect((await w.ask('2', THU, 'Los Primos', visit(THU))).status).toBeLessThan(300); await w.on.CALENDAR_DB.prepare('DELETE FROM calendar_webhook_outbox').run(); const e = await w.on.CALENDAR_DB.prepare('SELECT * FROM calendar_events').first<any>()
    const no = await crmPut(w.on, e.workspace_id, e.id, { title: e.title, description: e.description, location: e.location, start: e.start_at.replace(THU, WED), end: e.end_at.replace(THU, WED), isAllDay: false } as any, e.revision + 1, new Date().toISOString()); expect(no).toMatchObject({ status: 409, body: { error: 'held (TENTATIVE)' } })
    const night = await crmPut(w.on, e.workspace_id, e.id, { title: e.title, description: e.description, location: e.location, start: '2027-03-03T06:00:00.000Z', end: '2027-03-03T16:00:00.000Z', isAllDay: false } as any, e.revision + 1, new Date().toISOString()); expect(night.status).toBe(409) // Tuesday 10 PM to Wednesday morning
    expect(peopleIn(named, 'los primos').map((x) => x.name)).toEqual(['Jesus Garcia', 'Román Pérez']); await w.book('7', FRI, ONE); expect((await w.ask('8', FRI, 'Los Primos')).body.error).toContain('Jesus Garcia is already on Job 7')
  })
})
