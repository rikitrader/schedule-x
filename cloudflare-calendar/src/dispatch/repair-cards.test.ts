import { beforeEach, expect, it, vi } from 'vitest'
import worker, { DispatchRpc } from '../worker'
import type { Env } from '../tenant'
import { __resetHubCache } from '../hub'
import { calendarSchema, createD1 } from '../test/d1'
import type { RepairCard } from './rules'
import { applyToRepairs, boardHtml, sideHtml } from './view'

// "Pending: 2 of 4": a repair that Work Orders is still preparing. It is on the board, and it is no booking.
const seeds = import.meta.glob('../../seeds/*.sql', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
const DAY = '2027-01-13'; const ORIGIN = 'https://calendar.example'; let departments = ['operations']
type TestEnv = Env & { CALENDAR_DB: ReturnType<typeof createD1> }
let env: TestEnv
const ctx = { waitUntil: (p: Promise<unknown>) => void p.catch(() => undefined) } as unknown as ExecutionContext
beforeEach(() => {
  __resetHubCache(); departments = ['operations']; const db = createD1(...calendarSchema, seeds['../../seeds/wcpr.sql'])
  db.raw.prepare("INSERT INTO calendar_workspaces (id,name,source,created_at,updated_at) VALUES ('ws1','WCPR','crm','2026-01-01','2026-01-01')").run()
  env = { CALENDAR_DB: db, AUTH_MODE: 'employee', BRAND_KIT: 'wcpr', WORKSPACE_ID: 'ws1', LOCALE: 'en', TIMEZONE: 'America/Los_Angeles', BRAND_NAME: 'WCPR', HUB_PROJECT: 'wcpr', HUB_LOGIN_URL: 'https://hub.example/login', CALENDAR_SYNC_SECRET: 'calendar-sync-secret-calendar-sync', SCHEDULE_APPROVAL: 'on', WORKORDERS: { readiness: vi.fn(), requestSchedule: vi.fn() },
    HUB: { verify: async () => ({ ok: true, project: 'wcpr', sessionId: 's', userId: 'u', email: 'office@example.com', name: 'office', allowed: true, levelName: '', level: 3, departments }), sessionActive: async () => true } } as unknown as TestEnv
})
const rpc = () => new DispatchRpc(ctx as never, env as never)
const card = { id: 'RP-AB12CD', jobNumber: '1701', done: 2, open: ['contract', 'material'], date: DAY as string | null }
const board = async () => { const r = await worker.fetch(new Request(`${ORIGIN}/api/dispatch/board?from=2027-01-11&to=2027-01-17`, { headers: { cookie: 'hub_session=x' } }), env, ctx); return { status: r.status, body: await r.json() as { repairs: RepairCard[]; jobs: unknown[]; pending: unknown[] } } }

it('shows, changes and takes off one card, and books nothing', async () => {
  expect(await rpc().proposalCard(card)).toEqual({ ok: true }); expect((await board()).body).toMatchObject({ repairs: [card], jobs: [], pending: [] })
  await rpc().proposalCard({ ...card, done: 3, open: ['contract'], date: null }); expect((await board()).body.repairs).toEqual([{ ...card, done: 3, open: ['contract'], date: null }])
  expect(await rpc().proposalCard({ id: card.id, clear: true })).toEqual({ ok: true }); expect(await rpc().proposalCard({ id: card.id, clear: true })).toEqual({ ok: true }); expect((await board()).body.repairs).toEqual([])
  expect(env.CALENDAR_DB.raw.prepare('SELECT COUNT(*) AS n FROM calendar_events').get()).toEqual({ n: 0 })
})
it('refuses anything else, so no name, price or other words get on the board', async () => {
  for (const bad of [{ id: 'CR-AB12CD' }, { jobNumber: 'Lee $900' }, { done: 5 }, { done: 1.5 }, { open: ['$900'] }, { open: 'contract' }, { date: 'soon' }]) expect(await rpc().proposalCard({ ...card, ...bad } as never)).toEqual({ ok: false })
  expect(await rpc().proposalCard(null as never)).toEqual({ ok: false }); expect((await board()).body.repairs).toEqual([]); env.BRAND_KIT = 'other'; expect(await rpc().proposalCard(card)).toEqual({ ok: false })
})
it('other departments do not get it; a card nobody took off ends by itself; without the table the board still loads', async () => {
  await rpc().proposalCard(card); departments = ['sales']; __resetHubCache(); expect((await board()).body.repairs).toEqual([]); departments = ['operations']; __resetHubCache(); expect((await board()).body.repairs.length).toBe(1)
  env.CALENDAR_DB.raw.exec("UPDATE repair_cards SET updated_at='2020-01-01T00:00:00.000Z'"); expect((await board()).body.repairs).toEqual([]); env.CALENDAR_DB.raw.exec('DROP TABLE repair_cards'); expect(await board()).toMatchObject({ status: 200, body: { repairs: [] } })
})
it('draws "Pending: 2 of 4" with what is open, on its day and in the list, and the filters count for it', () => {
  const list = [card as RepairCard, { ...card, id: 'RP-ZZ99ZZ', jobNumber: '1702', date: null } as RepairCard]
  for (const mode of ['Day', 'Week'] as const) { const html = boardHtml(mode, DAY, DAY, [], true, [], list); expect(html).toContain('Pending: 2 of 4'); expect(html).toContain('Open: signed contract, material'); expect(html).not.toContain('1702'); expect(html).toContain('0 jobs'); expect(html).toContain('/#/repairs/RP-AB12CD') }
  expect(boardHtml('Month', DAY, DAY, [], true, [], list)).toContain('Job 1701: 2 of 4'); const side = sideHtml([], [], true, list); expect(side).toContain('Job 1702'); expect(side).toContain('Not booked yet'); expect(sideHtml([], [], true)).not.toContain('Repairs being prepared')
  const f = { text: '', service: '', crew: '', department: '' }; const n = (o: object) => applyToRepairs(list, { ...f, ...o }).length
  expect([n({}), n({ text: '1702' }), n({ service: 'Repair' }), n({ service: 'Installation' }), n({ crew: 'Crew A' }), n({ department: 'sales' }), n({ department: 'operations' })]).toEqual([2, 1, 2, 0, 0, 0, 2])
})
