/// <reference types="@cloudflare/workers-types" />
// The WCPR board with made-up people and jobs, for tests: the real Worker and SQL, stand-ins for the hub, Work Orders and AccuLynx.
import { vi } from 'vitest'
import worker from '../worker'
import type { Env } from '../tenant'
import { runAccuLynxSync, type OutboxFn } from '../acculynx-sync'
import { hex, hmacBytes, sha256 } from '../util'
import { calendarSchema, createD1 } from './d1'

const seeds = import.meta.glob('../../seeds/*.sql', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
export const ORIGIN = 'https://calendar.example'; export const WS = 'workspace-test-1'; export const SECRET = 'calendar-sync-secret-that-is-at-least-32-bytes' // pragma: allowlist secret
const LEVELS: Record<string, { level: number; departments: string[] }> = { owner: { level: 1, departments: [] }, office: { level: 3, departments: ['operations', 'sales'] }, sales: { level: 3, departments: ['sales'] }, viewer: { level: 4, departments: ['operations'] } }
export type TestEnv = Env & { CALENDAR_DB: ReturnType<typeof createD1> }
export const ctx = { waitUntil: (promise: Promise<unknown>) => void promise.catch(() => undefined) } as unknown as ExecutionContext

export function makeEnv(extra: Record<string, unknown> = {}) {
  const db = createD1(...calendarSchema, seeds['../../seeds/wcpr.sql'])
  db.raw.prepare("INSERT INTO calendar_workspaces (id,name,source,created_at,updated_at) VALUES (?,'WCPR','crm','2026-01-01','2026-01-01')").run(WS)
  return { CALENDAR_DB: db, AUTH_MODE: 'employee', BRAND_KIT: 'wcpr', WORKSPACE_ID: WS, LOCALE: 'en', TIMEZONE: 'America/Los_Angeles', BRAND_NAME: 'WCPR', HUB_PROJECT: 'wcpr', HUB_LOGIN_URL: 'https://hub.example/login', CRM_HOST: 'crm.wcpr.pro', CALENDAR_SYNC_SECRET: SECRET,
    HUB: { verify: async (cookie: string) => { const name = cookie.split('=')[1]; const user = LEVELS[name]; return user ? { ok: true, project: extra.HUB_PROJECT ?? 'wcpr', sessionId: name, userId: name, email: `${name}@example.com`, name, allowed: true, levelName: '', ...user } : { ok: false, project: 'wcpr', reason: 'no_session' } }, sessionActive: async () => true }, ...extra } as unknown as TestEnv
}

export async function call(on: TestEnv, path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
  const response = await worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers: { origin: ORIGIN, 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }), on, ctx)
  const text = await response.text(); let parsed: any = null; try { parsed = JSON.parse(text) } catch { parsed = text || null }
  return { status: response.status, body: parsed }
}
export const as = (on: TestEnv, user: string) => (method: string, path: string, body?: unknown) => call(on, path, method, body, { cookie: `hub_session=${user}` })
/** The CRM's signed internal calls. */
export async function crm(on: TestEnv, method: string, id: string, body?: Record<string, unknown>, query = '') {
  const path = `/api/internal/v1/workspaces/${on.WORKSPACE_ID ?? WS}/events${id ? `/${id}` : ''}`; const raw = body ? JSON.stringify(body) : ''; const at = String(Date.now())
  return call(on, `${path}${query}`, method, body, { 'x-calendar-timestamp': at, 'x-calendar-request-id': crypto.randomUUID(), 'x-calendar-signature': hex(await hmacBytes(`${at}.${method}.${path}.${await sha256(raw)}`, SECRET)) })
}
export const job = (title: string, date: string, extra: Record<string, unknown> = {}) => ({ title, location: '12 Oak St, Glendale, CA 91206', service: 'Inspection', assignee: 'Crew A', departmentKey: 'operations', timing: { date, time: 540, minutes: 60 }, ...extra })
/** Runs `other` in the gap between the next save's reading and its writing: the moment two people collide. */
export function between(on: TestEnv, other: () => Promise<unknown>) {
  const db = on.CALENDAR_DB as any; const batch = db.batch
  db.batch = async (statements: unknown[]) => { db.batch = batch; await other(); return batch.call(db, statements) }
}
export const rows = (on: TestEnv, sql: string, ...values: Array<string | number>) => on.CALENDAR_DB.raw.prepare(sql).all(...values)
export const count = (on: TestEnv, sql: string, ...values: Array<string | number>) => Number(Object.values(on.CALENDAR_DB.raw.prepare(sql).get(...values) as object)[0])

export const outbox: OutboxFn = (e, workspaceId, eventId, type, payload, now, when = { sql: '1=1', values: [] }) => e.CALENDAR_DB.prepare(`INSERT INTO calendar_webhook_outbox (id,workspace_id,event_id,event_type,payload_json,status,attempts,next_attempt_at,created_at,updated_at) SELECT ?,?,?,?,?,'pending',0,?,?,? WHERE ${when.sql}`).bind(crypto.randomUUID(), workspaceId, eventId, type, JSON.stringify(payload), now, now, now, ...when.values)
export type Appt = { id: string; start: string; end?: string; allDay?: string; eventType?: string; jobId?: string | null; title?: string; calendar?: string }
/** Approval on, AccuLynx answering from `set`, and a Work Orders stand-in that puts everything on its waiting list. */
export function syncWorld(extra: Record<string, unknown> = {}, calendars = ['Crew A']) {
  let n = 0; let off = false; const asked: any[] = []; const list: Appt[] = []
  const answer = { cancel: { id: null, status: 'applied_immediately', message: '' } as Record<string, unknown> }
  const on = makeEnv({ SCHEDULE_APPROVAL: 'on', ACCULYNX_SYNC: 'true', ACCULYNX_API_KEY: 'k', ACCULYNX_CALENDAR_DEPARTMENTS: JSON.stringify({ 'Crew A': 'operations' }), CREW: { catalog: async () => ({ crews: [{ id: 'ca', name: 'Crew A' }] }) },
    WORKORDERS: { readiness: async () => ({ ok: true, needsMaterial: true, reasons: [], earliest: null, exception: null, workOrders: ['WO-1'] }), requestSchedule: async (q: any) => { asked.push(q); return q.kind === 'cancel' ? answer.cancel : { id: `CR-T${++n}`, status: 'waiting', message: '' } } }, ...extra })
  on.CALENDAR_DB.raw.prepare("INSERT INTO acculynx_sync_state (key,value,updated_at) VALUES ('backfill_cursor','2099-01-01','x')").run()
  vi.stubGlobal('fetch', async (input: string) => {
    if (off) return new Response('x', { status: 500 })
    const url = new URL(input); if (url.pathname.endsWith('/calendars')) return Response.json({ count: calendars.length, items: calendars.map((name) => ({ id: encodeURIComponent(name), name })) })
    const name = decodeURIComponent(decodeURIComponent(url.pathname.split('/').at(-2)!)); const from = url.searchParams.get('startDate')!; const to = url.searchParams.get('endDate')!
    const items = list.filter((a) => (a.calendar ?? 'Crew A') === name && a.start.slice(0, 10) >= from && a.start.slice(0, 10) <= to).map((a) => ({ title: 'Reroof', location: '1 Elm St', notes: '', allDay: 'False', eventType: 'CrewLabor', jobId: 'job-9', ...a })); return Response.json({ count: items.length, items })
  })
  return { on, asked, answer, down: (value: boolean) => { off = value }, set: (...a: Appt[]) => { list.splice(0, list.length, ...a) }, sync: async (time: string) => { vi.setSystemTime(new Date(time)); return await runAccuLynxSync(on, outbox, new Date()) as any } }
}
export const at = (id: string, day: string, extra: Partial<Appt> = {}): Appt => ({ id, start: `${day}T17:00:00Z`, end: `${day}T19:00:00Z`, ...extra })
