// Calendar audit 2026-12-29, the attacks D4 (two email changes at once, a stop halfway) and D6 (very long lists of entries).
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { __resetHubCache } from '../hub'
import { as, between, count, job, makeEnv, rows, type TestEnv } from '../test/dispatch-world'
import { bookFromEmail, cancelFromEmail, takeOff, type EmailBooking } from './email-booking'

beforeEach(() => { __resetHubCache() }); afterEach(() => { vi.restoreAllMocks() })
const booking = (extra: Partial<EmailBooking> = {}): EmailBooking => ({ ref: 'cal-attack1', title: 'Job 1', location: '1 Elm St', service: 'Installation', date: '2027-03-01', time: 480, minutes: 480, days: 2, assignee: 'Crew A', notes: '', by: 'pm@example.com', acculynxId: '0f8fad5b-d9cb-469f-a165-70867728950e', materialChecked: true, ...extra })
const live = (on: TestEnv) => rows(on, "SELECT id FROM dispatch_schedule WHERE status<>'Canceled' ORDER BY id").map((row: any) => row.id)
const everything = (on: TestEnv) => JSON.stringify(['calendar_events', 'dispatch_jobs', 'calendar_webhook_outbox', 'calendar_audit_log', 'schedule_write_log'].map((table) => rows(on, `SELECT * FROM ${table} ORDER BY id`)))
/** Whole-day entries come from AccuLynx, not from the board's form. */
async function allDay(on: TestEnv, title: string, start: string, end: string) {
  const made = await as(on, 'office')('POST', '/api/dispatch/jobs', job(title, start, { assignee: `Crew ${title}` })); expect(made.status, JSON.stringify(made.body)).toBe(201)
  on.CALENDAR_DB.raw.prepare('UPDATE calendar_events SET start_at=?, end_at=?, is_all_day=1 WHERE id=?').run(start, end, made.body.job.id); return made.body.job.id as string
}

it('D4 a booking is made longer while its cancel is on the way: the cancel is refused whole, no day is left over', async () => {
  const on = makeEnv(); await bookFromEmail(on, booking()); let after = ''
  between(on, async () => { expect(await bookFromEmail(on, booking({ days: 4 }))).toMatchObject({ ok: true }); after = everything(on) })
  await expect(cancelFromEmail(on, 'cal-attack1', 'pm@example.com')).rejects.toThrow('board_changed'); expect(everything(on)).toBe(after); expect(live(on)).toHaveLength(4)
  expect(await cancelFromEmail(on, 'cal-attack1', 'pm@example.com')).toEqual({ canceled: 4 }); expect(live(on)).toEqual([])
})

it('D4 the other way round: a cancel lands while the booking is being made longer, and no new day appears', async () => {
  const on = makeEnv(); await bookFromEmail(on, booking()); let after = ''
  between(on, async () => { expect(await cancelFromEmail(on, 'cal-attack1', 'pm@example.com')).toEqual({ canceled: 2 }); after = everything(on) })
  expect(await bookFromEmail(on, booking({ days: 4 }))).toMatchObject({ ok: false }); expect(everything(on)).toBe(after); expect(live(on)).toEqual([])
})

it('D4 a removal that stops between two entries is finished by the retry, and nothing is done twice', async () => {
  const on = makeEnv(); const ids: string[] = []
  for (const [title, start, end] of [['One', '2027-03-02', '2027-03-03'], ['Two', '2027-03-01', '2027-03-06'], ['Three', '2027-03-02', '2027-03-03']]) ids.push(await allDay(on, title, start, end))
  const db = on.CALENDAR_DB as any; const batch = db.batch; const input = { ids, from: '2027-03-02', to: '2027-03-02', by: 'crew-app' }
  for (const stopAt of [2, 2]) { let n = 0; db.batch = async (statements: unknown[]) => { n += 1; if (n === stopAt) throw new Error('stopped'); return batch.call(db, statements) }; await expect(takeOff(on, input)).rejects.toThrow('stopped') }
  db.batch = batch; expect(await takeOff(on, input)).toEqual({ changed: 1 }); const done = everything(on); expect(await takeOff(on, input)).toEqual({ changed: 0 }); expect(everything(on)).toBe(done)
  expect(rows(on, "SELECT start_at, end_at FROM dispatch_schedule WHERE status<>'Canceled' ORDER BY start_at")).toEqual([{ start_at: '2027-03-01', end_at: '2027-03-02' }, { start_at: '2027-03-03', end_at: '2027-03-06' }])
  expect(count(on, "SELECT COUNT(*) FROM schedule_write_log WHERE kind='cancel'")).toBe(3)
})

it('D6 the longest lists allowed work within the 100 values one D1 statement may carry; one more is refused before anything is written', async () => {
  const on = makeEnv(); const db = on.CALENDAR_DB as any; const prepare = db.prepare; let most = 0
  db.prepare = (sql: string) => { const statement = prepare.call(db, sql); const bind = statement.bind; statement.bind = (...values: unknown[]) => { most = Math.max(most, values.length); return bind.apply(statement, values) }; return statement }
  const days = (ref: string, n: number, date: string) => bookFromEmail(on, booking({ ref, days: n, date }))
  const old = await days('cal-attack0', 14, '2027-03-01') as { ids: string[] }; expect(old.ids).toHaveLength(14); const before = everything(on)
  await expect(bookFromEmail(on, booking({ days: 14, replaces: [...old.ids, 'one-more'] }))).rejects.toThrow('bad_replacements'); expect(everything(on)).toBe(before)
  expect(await bookFromEmail(on, booking({ days: 14, replaces: old.ids }))).toMatchObject({ ok: true }); expect(live(on)).toHaveLength(14); expect(live(on).every((id) => id.startsWith('mail-cal-attack1-'))).toBe(true)
  const sixty = [...live(on), ...Array.from({ length: 46 }, (_, i) => `gone-${i}`)]; const kept = everything(on)
  await expect(takeOff(on, { ids: [...sixty, 'one-more'], from: '2027-03-01', to: '2027-04-01', by: 'x' })).rejects.toThrow('bad_ids'); expect(everything(on)).toBe(kept)
  expect(await takeOff(on, { ids: sixty, from: '2027-03-01', to: '2027-04-01', by: 'x' })).toEqual({ changed: 14 }); expect(live(on)).toEqual([]); expect(most).toBeGreaterThan(50); expect(most).toBeLessThanOrEqual(100)
})
