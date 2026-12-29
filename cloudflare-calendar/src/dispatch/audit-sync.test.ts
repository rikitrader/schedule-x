// Calendar audit 2026-12-29, items C1, C5 and C11 (a, b): what the AccuLynx sync does when something goes wrong, and says so.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { catchUp, missedByLastSync } from '../acculynx-sync'
import { __resetHubCache } from '../hub'
import { as, at, between, call, outbox, rows, syncWorld } from '../test/dispatch-world'
import { applyApprovedChange } from './approved'
import { systemsHtml } from './systems'

beforeEach(() => { __resetHubCache(); vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-28T14:00:00Z') }) })
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })
const visit = (day: string, extra = {}) => at('v1', day, { eventType: 'Appointment', title: 'Inspection', ...extra })
const text = async (on: any) => (await missedByLastSync(on)).map((m) => m.message).join(' | ')

it('C1 a failed AccuLynx sync is tried again after minutes, less and less often, and brings the entries in', async () => {
  const w = syncWorld(); w.down(true); expect(await w.sync('2026-12-28T14:00:00Z')).toMatchObject({ ok: false })
  const tryAt = (time: string) => { vi.setSystemTime(new Date(time)); return catchUp(w.on, outbox) }
  expect(await tryAt('2026-12-28T14:02:00Z')).toEqual({ skipped: true })
  expect(await tryAt('2026-12-28T14:05:00Z')).toMatchObject({ ok: false })
  expect(await tryAt('2026-12-28T14:10:00Z')).toEqual({ skipped: true }) // now after 10 minutes
  w.down(false); w.set(visit('2027-01-13'))
  expect(await tryAt('2026-12-28T14:15:00Z')).toMatchObject({ ok: true }); expect(rows(w.on, 'SELECT id FROM calendar_events')).toHaveLength(1)
  expect(await tryAt('2026-12-28T14:30:00Z')).toEqual({ skipped: true })
})

it('C1 the board says when AccuLynx has not come in, keeps the earlier lines, and stops saying it once it works', async () => {
  const w = syncWorld(); w.set({ ...visit('2027-01-13'), id: 'broken', end: undefined }); await w.sync('2026-12-28T14:00:00Z')
  expect(await text(w.on)).toContain('no usable start or end time'); expect(await text(w.on)).not.toContain('has not come in')
  w.down(true); await w.sync('2026-12-28T20:00:00Z')
  expect(await text(w.on)).toContain('AccuLynx has not come in since Dec 28, 6:00 AM.'); expect(await text(w.on)).toContain('no usable start or end time')
  for (const user of ['office', 'sales', 'viewer']) expect(JSON.stringify((await as(w.on, user)('GET', '/api/dispatch/board?from=2026-12-28&to=2027-01-03')).body.missing)).toContain('has not come in')
  expect((await call(w.on, '/api/health')).body).toMatchObject({ acculynxSync: { ok: false } })
  w.down(false); await w.sync('2026-12-28T20:05:00Z'); expect(await text(w.on)).not.toContain('has not come in')
  // Runs that die without a word (the Worker is stopped) leave the old "ok" behind: the clock tells.
  vi.setSystemTime(new Date('2026-12-29T14:00:00Z')); expect(await text(w.on)).toContain('has not come in since Dec 28, 12:05 PM')
  expect((await call(w.on, '/api/health')).body).toMatchObject({ acculynxSync: { ok: false } })
})

it('C1 a missing AccuLynx key or calendar list is said on the board, on the Systems page and by the health check', async () => {
  for (const extra of [{ ACCULYNX_API_KEY: undefined }, { ACCULYNX_CALENDAR_DEPARTMENTS: 'not json' }]) {
    const w = syncWorld(extra); expect(await text(w.on)).toContain('AccuLynx is not connected')
    expect((await call(w.on, '/api/health')).body).toMatchObject({ ok: true, acculynxSync: { ok: false } })
    expect(systemsHtml((await as(w.on, 'owner')('GET', '/api/dispatch/systems')).body)).toMatch(/<b>AccuLynx<\/b><\/div><span class="pill pill-off">Disconnected/u)
  }
  const off = syncWorld({ ACCULYNX_SYNC: undefined }); expect(await text(off.on)).toBe(''); expect((await call(off.on, '/api/health')).body).not.toHaveProperty('acculynxSync')
})

it('C5 names a new or renamed AccuLynx calendar whose entries went to General; the company calendar is not one', async () => {
  const w = syncWorld({}, ['Crew A', 'New Crew', 'West Coast Precision Roofing', 'Old Crew'])
  w.set(visit('2027-01-13'), visit('2027-01-14', { id: 'v2', calendar: 'New Crew' }), visit('2027-01-15', { id: 'v3', calendar: 'New Crew' }), visit('2027-01-15', { id: 'v4', calendar: 'West Coast Precision Roofing' }), visit('2026-12-10', { id: 'v5', calendar: 'Old Crew' }))
  await w.sync('2026-12-28T14:00:00Z')
  expect(rows(w.on, "SELECT id FROM calendar_events WHERE department_key='general'")).toHaveLength(4) // still shown, never dropped
  expect(await text(w.on)).toContain('New Crew (2)'); expect(await text(w.on)).not.toMatch(/Old Crew|West Coast|Crew A/u)
  w.on.ACCULYNX_CALENDAR_DEPARTMENTS = JSON.stringify({ 'Crew A': 'operations', 'New Crew': 'operations' }); await w.sync('2026-12-28T20:00:00Z'); expect(await text(w.on)).toBe('')
})

const move = async () => {
  const w = syncWorld(); w.set(at('a1', '2027-01-12')); await w.sync('2026-12-28T14:00:00Z')
  const approve = (requestId: string, date: string) => applyApprovedChange(w.on, { requestId, boardEventId: null, date, days: 1, time: 540, minutes: 120, assignee: 'Crew A', service: 'Installation' })
  expect(await approve('CR-T1', '2027-01-12')).toEqual({ ok: true })
  w.set(at('a1', '2027-01-14')); await w.sync('2026-12-28T20:00:00Z'); expect(w.asked.at(-1)).toMatchObject({ kind: 'move', date: '2027-01-14' })
  return { ...w, approve, days: () => rows(w.on, 'SELECT start_at FROM calendar_events').map((r) => String(r.start_at).slice(0, 10)) }
}
it('C11 an entry gone from AccuLynx whose removal is refused: the older move can no longer be approved', async () => {
  const w = await move(); w.answer.cancel = { id: null, status: 'refused', message: 'keep it', keep: true }
  w.set(at('other', '2027-02-20')); await w.sync('2026-12-29T02:00:00Z')
  expect(await w.approve('CR-T2', '2027-01-14')).toEqual({ ok: false, error: 'stale_proposal' }); expect(w.days()).toEqual(['2027-01-12'])
})
it('C11 an entry whose time broke in AccuLynx: the older move is off, and is asked again once the time is right', async () => {
  const w = await move(); w.set({ ...at('a1', '2027-01-14'), end: undefined }); await w.sync('2026-12-29T02:00:00Z')
  expect(await w.approve('CR-T2', '2027-01-14')).toEqual({ ok: false, error: 'stale_proposal' }); expect(w.days()).toEqual(['2027-01-12'])
  w.set(at('a1', '2027-01-14')); await w.sync('2026-12-29T14:00:00Z'); expect(await w.approve('CR-T3', '2027-01-14')).toEqual({ ok: true }); expect(w.days()).toEqual(['2027-01-14'])
})

it('review 2: a failing AccuLynx is asked at longer and longer gaps, also while entries wait their turn', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-28T14:00:00Z') })
  const w = syncWorld(); w.set(...Array.from({ length: 8 }, (_, i) => at(`a${i}`, `2027-01-${11 + i}`))); await w.sync('2026-12-28T14:00:00Z'); w.down(true); let runs = 0
  for (let m = 3; m < 600; m += 5) { vi.setSystemTime(new Date(Date.parse('2026-12-28T14:00:00Z') + m * 60000)); const r = await catchUp(w.on, outbox) as { skipped?: boolean }; if (!r.skipped) runs += 1 }
  expect(runs).toBeGreaterThan(2); expect(runs).toBeLessThan(12)
})
it('review 6: a job somebody saves while the sync removes it stays', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-28T14:00:00Z') })
  const visit = at('v', '2027-01-12', { eventType: 'Appointment', title: 'Visit' }); const keep = at('k', '2027-01-13', { eventType: 'Appointment', title: 'Keep' }); const w = syncWorld(); w.set(visit, keep); await w.sync('2026-12-28T14:00:00Z')
  const id = String((rows(w.on, "SELECT id FROM calendar_events WHERE title='Visit'")[0] as { id: string }).id); const titles = () => rows(w.on, 'SELECT title FROM calendar_events ORDER BY title').map((r) => r.title)
  vi.setSystemTime(new Date('2026-12-28T20:00:00Z')); w.set(keep); between(w.on, async () => { expect((await as(w.on, 'office')('PUT', `/api/dispatch/jobs/${id}`, { title: 'Visit still on' })).status).toBe(200) })
  await w.sync('2026-12-28T20:00:00Z'); expect(titles()).toEqual(['Keep', 'Visit still on']); expect(rows(w.on, "SELECT id FROM calendar_webhook_outbox WHERE event_type='calendar.event.deleted'")).toEqual([])
  w.set(visit); await w.sync('2026-12-29T02:00:00Z'); await w.sync('2026-12-29T14:00:00Z'); expect(titles()).toEqual(['Visit still on'])
})
