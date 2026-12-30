import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyApprovedChange } from './approved'
import { bookFromEmail } from './email-booking'
import { as, between, count, makeEnv, rows, type TestEnv } from '../test/dispatch-world'

// Two repairs a day for one crew (owner rule 2026-12-29). Work Orders holds the rule and the limit; the board counts inside its own write.
afterEach(() => { vi.unstubAllGlobals() })
const WED = '2027-03-03'; const THU = '2027-03-04'; const SAT = '2027-03-06'; const MON = '2027-03-08'
const READY = { ok: true, needsMaterial: true, reasons: [], earliest: null, exception: null, workOrders: ['WO-1'] }
function world(rule?: (ask: any) => unknown, more: object = {}) {
  const requests: any[] = []; const asks: any[] = []
  const on = makeEnv({ SCHEDULE_APPROVAL: 'on', WORKORDERS: { readiness: async () => READY, requestSchedule: async (r: any) => { requests.push(r); return { id: `CR-${100 + requests.length}`, status: 'waiting', message: '' } }, ...(rule ? { repairDays: async (a: any) => { asks.push(a); return rule(a) } } : {}), ...more } }) as TestEnv
  const ask = async (job: string, date: string, o: any = {}) => as(on, 'office')('POST', '/api/dispatch/jobs', { title: `Job ${job}`, location: `${job} Oak St`, service: 'Repair', assignee: 'Crew A', departmentKey: 'operations', acculynxJobId: `acx-${job}`, reason: 'Customer called', timing: { date, lastDate: date, time: null }, allowDuplicate: true, ...o })
  const apply = (n: number, repairsPerDay?: number, o: any = {}) => { const r = requests[n - 1]; return applyApprovedChange(on, { requestId: `CR-${100 + n}`, boardEventId: r.boardEventId, date: r.date, days: r.days, time: r.time, minutes: r.minutes, assignee: r.crew, service: r.service, ...(repairsPerDay ? { repairsPerDay } : {}), ...o }) }
  const mail = (job: string, date: string, o: any = {}) => bookFromEmail(on, { ref: `ref-${job}-x`, title: `Job ${job}`, location: '', service: 'Repair', date, time: 420, minutes: 480, days: 1, assignee: 'Crew A', notes: '', by: 'a@example.com', acculynxId: `acx-${job}`, materialChecked: true, consecutive: true, allDay: true, repairsPerDay: 2, ...o })
  return { on, requests, asks, ask, apply, mail, booked: (date: string) => count(on, "SELECT COUNT(*) FROM dispatch_schedule WHERE status<>'Canceled' AND substr(start_at,1,10)=?", date) }
}
const two = () => ({ ok: true, repairsPerDay: 2 })

describe('the board asks Work Orders about a repair day', () => {
  it('a second repair may be asked for and applied, a third not', async () => {
    const w = world(two)
    for (const [i, job] of ['1', '2'].entries()) { expect((await w.ask(job, WED)).status).toBe(202); expect(await w.apply(i + 1, 2)).toEqual({ ok: true }) }
    expect(w.asks[1]).toMatchObject({ acculynxId: 'acx-2', crew: 'Crew A', date: WED, days: 1 })
    const third = await w.ask('3', WED); expect(third.status).toBe(409); expect(third.body.error).toContain('2 repairs a day'); expect(w.booked(WED)).toBe(2)
  })
  it('Saturday needs no reason once Work Orders says yes; without an answer the board asks as today and takes one job a day', async () => {
    expect((await world(two).ask('1', SAT)).status).toBe(202)
    for (const w of [world(), world(() => { throw new Error('no such method') }), world(() => ({ ok: true })), world(() => null)]) {
      const sat = await w.ask('1', SAT); expect(sat.status).toBe(409); expect(sat.body.offDay).toBe('Saturday')
      expect((await w.ask('1', WED)).status).toBe(202); expect(await w.apply(1)).toEqual({ ok: true })
      expect((await w.ask('2', WED)).body.error).toContain('already has')
    }
  })
  it('a refused day says why, and offers the reason only when Work Orders would take one', async () => {
    const w = world((a) => (a.reason ? two() : { ok: false, message: 'Repairs go Wednesday to Saturday.', reason: a.date === MON }))
    expect((await w.ask('1', MON)).body).toEqual({ error: 'Repairs go Wednesday to Saturday.', offDay: 'outside the normal days' })
    expect((await w.ask('1', WED)).body).toEqual({ error: 'Repairs go Wednesday to Saturday.' }); expect(w.requests).toEqual([])
    expect((await w.ask('1', MON, { offDay: { reason: 'Active leak' } })).status).toBe(202); expect(w.requests[0].offDayReason).toBe('Active leak')
  })
  it('an installation before the start date asks for the reason of an emergency, which goes along', async () => {
    const w = world((a) => (a.reason ? two() : { ok: false, message: 'New crew work starts Monday 1/11/2027.', reason: true })); const install = { service: 'Installation' }
    expect((await w.ask('1', WED, install)).body).toEqual({ error: 'New crew work starts Monday 1/11/2027.', offDay: 'outside the normal days' })
    expect((await w.ask('1', WED, { ...install, offDay: { reason: 'Roof is open' } })).status).toBe(202); expect(w.requests).toMatchObject([{ service: 'Installation', offDayReason: 'Roof is open' }])
  })
  it('an installation is asked about too and keeps its Saturday reason', async () => {
    const w = world(two); const sat = await w.ask('1', SAT, { service: 'Installation' }); expect(sat.body.offDay).toBe('Saturday'); expect(w.asks).toMatchObject([{ service: 'Installation' }])
    expect((await w.ask('1', SAT, { service: 'Installation', offDay: { reason: 'Storm' } })).status).toBe(202)
  })
  it('a new crew on the same day is asked about too', async () => {
    const w = world(two); await w.ask('1', WED); await w.apply(1, 2); await w.ask('2', WED, { assignee: 'Crew B' }); await w.apply(2, 2)
    const id = w.requests[1].boardEventId ?? (rows(w.on, "SELECT id FROM dispatch_schedule WHERE assignee='Crew B'")[0] as any).id
    expect((await as(w.on, 'office')('PUT', `/api/dispatch/jobs/${id}`, { assignee: 'Crew A', reason: 'Crew B is out' })).status).toBe(202); expect(w.asks.at(-1)).toMatchObject({ crew: 'Crew A', date: WED, from: WED })
  })
})

describe('the count is made by the write itself', () => {
  it('two accepts at the same moment for a third repair: one lands, the other is told the day is full', async () => {
    const w = world(two); await w.ask('1', WED); await w.apply(1, 2); await w.ask('2', WED); await w.ask('3', WED); let other: unknown
    between(w.on, async () => { other = await w.apply(3, 2) }); const late = await w.apply(2, 2)
    expect(other).toEqual({ ok: true }); expect(late.ok).toBe(false); expect(late.error).toContain('full on'); expect(w.booked(WED)).toBe(2)
  })
  it('the same for a day booked by email against an accept on the board', async () => {
    const w = world(two); await w.ask('1', WED); await w.apply(1, 2); await w.ask('2', WED); let other: any
    between(w.on, async () => { other = await w.mail('3', WED) }); const late = await w.apply(2, 2)
    expect(other.ok).toBe(true); expect(late.ok).toBe(false); expect(w.booked(WED)).toBe(2)
    expect(await w.mail('4', WED)).toMatchObject({ ok: false, error: expect.stringContaining('full on') })
  })
  it('a repair next to an installation clashes, at any hour and in either order', async () => {
    const at = (time: number) => ({ timing: { date: WED, time, minutes: 60 } })
    const w = world(two); await w.ask('1', WED, { service: 'Installation', ...at(420) }); expect(await w.apply(1)).toEqual({ ok: true })
    expect((await w.ask('2', WED)).body.error).toContain('already has'); expect((await w.ask('2', WED, at(840))).body.error).toContain('installation')
    const v = world(two); await v.ask('1', WED); await v.apply(1, 2); expect((await v.ask('2', WED, { service: 'Installation' })).body.error).toContain('already has')
  })
  it('two written start times may share the day but not the hour', async () => {
    const at = (time: number) => ({ timing: { date: WED, time, minutes: 120 } }); const w = world(two)
    await w.ask('1', WED, at(480)); await w.apply(1, 2); expect((await w.ask('2', WED, at(540))).body.error).toContain('already has')
    expect((await w.ask('2', WED, at(780))).status).toBe(202); expect(await w.apply(2, 2)).toEqual({ ok: true }); expect((await w.ask('3', WED, at(1000))).body.error).toContain('full on')
  })
  it('every day of a repair counts, and one job on the day twice is one job', async () => {
    const w = world(two); await w.mail('1', THU); await w.mail('2', THU); expect(await w.mail('3', WED, { days: 2 })).toMatchObject({ ok: false }); expect(w.booked(WED)).toBe(0)
    const v = world(two); await v.mail('1', WED); await v.mail('1', WED, { ref: 'ref-1-again', allDay: false, time: 420, minutes: 60, assignee: 'Crew B' })
    v.on.CALENDAR_DB.raw.prepare("UPDATE dispatch_jobs SET assignee='Crew A'").run(); expect(await v.mail('2', WED)).toMatchObject({ ok: true })
  })
  it('without the limit, or for a job with no AccuLynx link, one job a day as before', async () => {
    const w = world(two); await w.mail('1', WED); expect(await w.mail('2', WED, { repairsPerDay: undefined })).toMatchObject({ ok: false }); expect(await w.mail('2', WED, { acculynxId: undefined })).toMatchObject({ ok: false }); expect(await w.mail('2', WED, { service: 'Installation' })).toMatchObject({ ok: false }); expect(w.booked(WED)).toBe(1)
  })
  it('a repair already there without an AccuLynx link is in the way all day, and counts when the hours are written', async () => {
    const unlink = (w: ReturnType<typeof world>) => w.on.CALENDAR_DB.raw.prepare("UPDATE dispatch_jobs SET acculynx_job_id=NULL WHERE id LIKE 'mail-ref-1%'").run()
    const w = world(two); await w.mail('1', WED); unlink(w); expect(await w.mail('2', WED)).toMatchObject({ ok: false, error: expect.stringContaining('already has') })
    const v = world(two); const at = (time: number) => ({ allDay: false, time, minutes: 60 }); await v.mail('1', WED, at(420)); unlink(v)
    expect(await v.mail('2', WED, at(600))).toMatchObject({ ok: true }); expect(await v.mail('3', WED, at(800))).toMatchObject({ ok: false, error: expect.stringContaining('full on') })
  })
  it('a repair moves inside its own booking, and a canceled one leaves its place', async () => {
    const w = world(two); await w.mail('1', WED); await w.mail('2', WED); expect(await w.mail('2', THU)).toMatchObject({ ok: true, moved: true, when: expect.stringContaining('all day') })
    expect(w.booked(WED)).toBe(1); expect(await w.mail('3', WED)).toMatchObject({ ok: true })
  })
})

describe('an installation and a repair never share a day once Work Orders sends the limit', () => {
  const at = (time: number, minutes = 60) => ({ allDay: false, time, minutes })
  it.each([['timed, timed', at(480), at(840)], ['timed, all day', at(480), {}], ['all day, timed', {}, at(840)], ['all day, all day', {}, {}]])('%s, in either order', async (_, repair, install) => {
    for (const first of ['Repair', 'Installation']) {
      const w = world(two); const put = (service: string) => w.mail(service === 'Repair' ? '1' : '2', WED, { service, ...(service === 'Repair' ? repair : install) })
      expect(await put(first)).toMatchObject({ ok: true }); const late = await put(first === 'Repair' ? 'Installation' : 'Repair'); expect(late).toMatchObject({ ok: false }); expect(w.booked(WED)).toBe(1)
    }
  })
  it('says why, on the board and when it is accepted; the next day and another crew are free; without the limit hours decide as before', async () => {
    const w = world(two); const late = { service: 'Installation', timing: { date: WED, time: 840, minutes: 60 } }
    await w.ask('9', WED, late); await w.mail('1', WED, at(480)); expect(await w.apply(1, 2)).toMatchObject({ ok: false, error: expect.stringContaining('Crew A has a repair on Mar 3') })
    expect((await w.ask('8', WED, late)).body.error).toContain("an installation can't go on the same day")
    expect(await w.mail('2', THU, { service: 'Installation' })).toMatchObject({ ok: true }); expect(await w.mail('3', WED, { service: 'Installation', assignee: 'Crew B' })).toMatchObject({ ok: true })
    const v = world(); await v.mail('1', WED, { ...at(480), repairsPerDay: undefined }); expect(await v.mail('2', WED, { ...at(840), service: 'Installation', repairsPerDay: undefined })).toMatchObject({ ok: true })
  })
  it('several installation days: any one with a repair refuses all', async () => { const w = world(two); await w.mail('1', THU, at(480)); expect(await w.mail('2', WED, { service: 'Installation', days: 3 })).toMatchObject({ ok: false, error: expect.stringContaining('Crew A') }); expect(w.booked(WED)).toBe(0) })
})

describe('who the crew is', () => {
  it('one crew spelled several ways is one crew', async () => {
    for (const names of [['Cuadrilla José', 'Cuadrilla JOSÉ', 'cuadrilla  Jose\u0301'], ['CUADRILLA JOSE\u0301', 'Cuadrilla José', 'Cuadrilla JOSÉ'], ['Peña', 'PEN\u0303A', 'peÑa']]) {
      const w = world(two); for (const i of [0, 1]) expect(await w.mail(String(i), WED, { assignee: names[i] })).toMatchObject({ ok: true })
      expect(await w.mail('2', WED, { assignee: names[2] })).toMatchObject({ ok: false, error: expect.stringContaining('full on') })
      const v = world(); await v.mail('0', WED, { assignee: names[0], repairsPerDay: undefined }); expect(await v.mail('1', WED, { assignee: names[1], repairsPerDay: undefined })).toMatchObject({ ok: false })
    }
  })
  it('"Crew A, Crew B" counts for each of them, there already or being booked', async () => {
    for (const both of ['Crew A, Crew B', 'crew b;Crew A', 'Crew A + Crew B']) {
      const w = world(two); await w.mail('1', WED, { assignee: both }); await w.mail('2', WED, { assignee: 'Crew B' }); expect(await w.mail('3', WED, { assignee: 'Crew A' })).toMatchObject({ ok: true })
      for (const assignee of ['Crew A', 'Crew B', both]) expect(await w.mail('4', WED, { assignee })).toMatchObject({ ok: false, error: expect.stringMatching(/Crew [AB] is full/iu) })
      const v = world(two); await v.mail('1', WED, { service: 'Installation', assignee: 'Crew B' }); expect(await v.mail('2', WED, { assignee: both })).toMatchObject({ ok: false }); expect(await v.mail('3', WED, { assignee: 'Crew A' })).toMatchObject({ ok: true })
    }
  })
  it('a company name with a comma is one crew, and part of a name is not a crew', async () => {
    const w = world(two); await w.mail('1', WED, { service: 'Installation', assignee: 'Oak Roofing, Inc.' }); expect(await w.mail('2', WED, { assignee: 'Elm Roofing, Inc.' })).toMatchObject({ ok: true }); expect(await w.mail('3', WED, { assignee: 'Oak' })).toMatchObject({ ok: true })
    expect(await w.mail('4', WED, { assignee: 'Oak Roofing, Inc.' })).toMatchObject({ ok: false })
    for (const end of ['L.L.C.', 'LLC', 'Inc.', 'Corp.', 'Co.', 'S.A.']) { const x = world(two); await x.mail('1', WED, { service: 'Installation', assignee: `Oak Roofing, ${end}` }); expect([end, await x.mail('2', WED, { assignee: `Elm Roofing, ${end}` })]).toMatchObject([end, { ok: true }]); expect(await x.mail('3', WED, { assignee: `Oak Roofing, ${end}` })).toMatchObject({ ok: false }) }
  })
})

describe('two repairs with a start time', () => {
  const at = (time: number, minutes: number) => ({ allDay: false, time, minutes })
  it.each([
    ['written lengths that meet', at(480, 120), at(540, 120), false], ['one after the other, no gap', at(480, 120), at(600, 120), true],
    ['a length nobody wrote does not block', at(480, 60), at(510, 60), true], ['nor do the 4 or 8 hours Work Orders fills in', at(420, 480), at(600, 240), true],
    ['a start inside a written length', at(480, 180), at(540, 60), false], ['the same start', at(480, 60), at(480, 60), false], ['only one has a start time', at(480, 240), {}, true],
  ])('%s', async (_, a, b, ok) => { for (const [x, y] of [[a, b], [b, a]]) { const w = world(two); await w.mail('1', WED, x); expect(await w.mail('2', WED, y)).toMatchObject(ok ? { ok: true } : { ok: false, error: expect.stringContaining('leave the start time blank') }) } })
})

it('a canceled repair comes back without giving its date again when the day has room, and not when it is full', async () => {
  for (const others of [['2'], ['2', '3']]) {
    const w = world(two); await w.mail('1', WED); const id = (rows(w.on, 'SELECT id FROM dispatch_schedule')[0] as any).id; w.on.CALENDAR_DB.raw.prepare("UPDATE dispatch_jobs SET status='Canceled'").run(); for (const n of others) await w.mail(n, WED)
    const back = await as(w.on, 'office')('PUT', `/api/dispatch/jobs/${id}`, { status: 'Scheduled', reason: 'Customer is back' })
    expect(w.asks.at(-1)).toMatchObject({ service: 'Repair', date: WED, days: 1, from: null })
    if (others.length === 1) { expect(back.status).toBe(202); expect(w.requests).toMatchObject([{ date: WED }]) } else expect(back.body.error).toContain('full on')
  }
})

describe('the next opening', () => {
  const MONDAY = Date.parse('2027-03-01T07:00:00-08:00'); afterEach(() => { vi.useRealTimers() })
  const at = (when: number) => vi.useFakeTimers({ now: when, toFake: ['Date'] })
  const find = async (w: ReturnType<typeof world>, q: string) => (await as(w.on, 'office')('GET', `/api/dispatch/opening?assignee=Crew%20A&minutes=60&${q}`)).body
  it('takes only days Work Orders would take, and what the board itself has', async () => {
    at(MONDAY); const seen: any[] = []; const w = world(two, { openDays: async (a: any) => { seen.push(a); return { days: a.asks.map((x: any) => (x.service === 'Repair' ? [THU, WED, '2027-02-26'] : ['2027-03-02'])) } } })
    expect(await find(w, 'service=Repair&job=acx-9')).toEqual({ opening: { date: WED, time: 480 }, crewDays: true }); expect(seen).toEqual([{ from: '2027-03-01', asks: [{ service: 'Repair', crew: 'Crew A', acculynxId: 'acx-9' }] }])
    expect((await find(w, 'service=Installation')).opening.date).toBe('2027-03-02'); expect((await find(w, 'service=Inspection')).opening.date).toBe('2027-03-01'); expect(seen).toHaveLength(2)
    await w.mail('1', WED); expect((await find(w, 'service=Repair&job=acx-9')).opening.date).toBe(WED); expect((await find(w, 'service=Repair')).opening.date).toBe(THU)
    await w.mail('2', WED, { service: 'Inspection' }); expect(await w.mail('3', WED, { service: 'Inspection', assignee: 'Crew A' })).toMatchObject({ ok: false })
  })
  it('looks as far as Work Orders does (the week of January 4: nothing before the start date), and says when there is none', async () => {
    at(Date.parse('2027-01-04T09:00:00-08:00')); const w = world(two, { openDays: async () => ({ days: [['2027-01-28', '2027-01-29']] }) }); await w.mail('1', '2027-01-28', { service: 'Installation' })
    expect((await find(w, 'service=Repair&job=acx-9')).opening).toEqual({ date: '2027-01-29', time: 480 })
    expect(await find(world(two, { openDays: async () => ({ days: [[]] }) }), 'service=Repair')).toEqual({ opening: null, crewDays: true })
  })
  it('without an answer it looks as before, and a Work Orders without these methods is not an error', async () => {
    at(MONDAY); const log = vi.spyOn(console, 'error').mockImplementation(() => {}); const rpc = (name: string) => async () => { throw new TypeError(`The RPC receiver does not implement the method "${name}".`) }
    const old = world(undefined, { openDays: rpc('openDays'), repairDays: rpc('repairDays'), crewDifferences: rpc('crewDifferences') })
    expect(await find(old, 'service=Repair')).toEqual({ opening: { date: '2027-03-01', time: 480 } }); await old.ask('1', WED); expect((await as(old.on, 'office')('GET', `/api/dispatch/board?from=${WED}&to=${THU}`)).status).toBe(200); expect(log).not.toHaveBeenCalled()
    for (const openDays of [async () => { throw new Error('down') }, async () => null, async () => ({ days: [] }), async () => ({ days: 'x' })]) expect((await find(world(two, { openDays }), 'service=Repair')).opening.date).toBe('2027-03-01')
    expect(log).toHaveBeenCalledTimes(1); log.mockRestore()
  })
  it('jobs that wait for a date are asked about in one call', async () => {
    at(MONDAY); const seen: any[] = []; const w = world(two, { openDays: async (a: any) => { seen.push(a); return { days: a.asks.map((x: any) => (x.service === 'Repair' ? [SAT] : [THU])) } } }); await w.mail('7', SAT)
    for (const [n, o] of [['1', {}], ['2', { service: 'Installation' }], ['3', { service: 'Inspection' }], ['4', { assignee: '' }]] as const) expect((await w.ask(n, WED, { timing: null, ...o })).status).toBeLessThan(300)
    const { requests } = (await as(w.on, 'office')('GET', `/api/dispatch/board?from=${WED}&to=${THU}`)).body; const by = Object.fromEntries(requests.map((r: any) => [r.title, r.opening?.date ?? null]))
    expect(by).toEqual({ 'Job 1': SAT, 'Job 2': THU, 'Job 3': '2027-03-01', 'Job 4': null }); expect(seen).toHaveLength(1); expect(seen[0].asks).toHaveLength(2)
  })
})

describe('days that differ from the Crew app', () => {
  const missing = async (answer: unknown, user = 'office') => { const w = world(undefined, { crewDifferences: async () => { if (answer instanceof Error) throw answer; return answer } }); return (await as(w.on, user)('GET', `/api/dispatch/board?from=${WED}&to=${THU}`)).body.missing.map((m: any) => m.message).filter((m: string) => m.includes('Crew app')) }
  it('are shown to who works with the schedule, and an old comparison says so', async () => {
    expect(await missing({ checkedAt: Date.now(), days: [{ date: WED, text: 'Job 1: only here' }] })).toEqual([expect.stringContaining('Mar 3: Job 1: only here')])
    expect(await missing({ checkedAt: Date.now(), days: [{ date: WED, text: 'x' }] }, 'sales')).toEqual([]); expect(await missing({ checkedAt: Date.now(), days: [] })).toEqual([])
    expect(await missing({ checkedAt: Date.now() - 3 * 3_600_000, days: [] })).toEqual([expect.stringContaining('not compared')]); expect(await missing(new Error('down'))).toEqual([])
  })
})
