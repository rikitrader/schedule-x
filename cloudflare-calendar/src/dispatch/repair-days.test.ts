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
    expect((await w.ask('1', MON)).body).toEqual({ error: 'Repairs go Wednesday to Saturday.', offDay: 'not a repair day' })
    expect((await w.ask('1', WED)).body).toEqual({ error: 'Repairs go Wednesday to Saturday.' }); expect(w.requests).toEqual([])
    expect((await w.ask('1', MON, { offDay: { reason: 'Active leak' } })).status).toBe(202); expect(w.requests[0].offDayReason).toBe('Active leak')
  })
  it('an installation is not asked about and keeps its Saturday reason', async () => {
    const w = world(two); const sat = await w.ask('1', SAT, { service: 'Installation' }); expect(sat.body.offDay).toBe('Saturday'); expect(w.asks).toEqual([])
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

describe('days that differ from the Crew app', () => {
  const missing = async (answer: unknown, user = 'office') => { const w = world(undefined, { crewDifferences: async () => { if (answer instanceof Error) throw answer; return answer } }); return (await as(w.on, user)('GET', `/api/dispatch/board?from=${WED}&to=${THU}`)).body.missing.map((m: any) => m.message).filter((m: string) => m.includes('Crew app')) }
  it('are shown to who works with the schedule, and an old comparison says so', async () => {
    expect(await missing({ checkedAt: Date.now(), days: [{ date: WED, text: 'Job 1: only here' }] })).toEqual([expect.stringContaining('Mar 3: Job 1: only here')])
    expect(await missing({ checkedAt: Date.now(), days: [{ date: WED, text: 'x' }] }, 'sales')).toEqual([]); expect(await missing({ checkedAt: Date.now(), days: [] })).toEqual([])
    expect(await missing({ checkedAt: Date.now() - 3 * 3_600_000, days: [] })).toEqual([expect.stringContaining('not compared')]); expect(await missing(new Error('down'))).toEqual([])
  })
})
