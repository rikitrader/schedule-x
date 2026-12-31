import { employeeMode, employeeWorkspace, wcprKit, type Env } from '../tenant'
import type { RepairCard } from './rules'

// Repairs that Work Orders is still preparing: a card on the board, never a booking (Work Orders, src/repairproposal.ts).
const ID = /^RP-[A-Z0-9]{6}$/u; const JOB = /^\d{3,6}$/u; const DATE = /^\d{4}-\d{2}-\d{2}$/u
const POINTS = ['contract', 'labor', 'material', 'day']
/** Work Orders closes a proposal after 14 days; a card it could not take off stops showing by itself. */
const KEEP_MS = 16 * 86_400_000
type Input = { id: string; clear: true } | { id: string; jobNumber: string; done: number; open: string[]; date: string | null }

/** Shows, changes or takes off one card. Anything it does not know is refused, so no other words can get on the board. */
export async function proposalCard(env: Env, input: Input): Promise<{ ok: boolean }> {
  if (!wcprKit(env) || !employeeMode(env) || !input || !ID.test(String(input.id))) return { ok: false }
  if ('clear' in input) { await env.CALENDAR_DB.prepare('DELETE FROM repair_cards WHERE id=?').bind(input.id).run(); return { ok: true } }
  const { jobNumber, done, open, date } = input
  if (!JOB.test(String(jobNumber)) || !Number.isInteger(done) || done < 0 || done > 4 || !Array.isArray(open) || !open.every((point) => POINTS.includes(point)) || (date !== null && !DATE.test(String(date)))) return { ok: false }
  await env.CALENDAR_DB.prepare('INSERT INTO repair_cards (id,workspace_id,job_number,done,open_json,date,updated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET job_number=excluded.job_number,done=excluded.done,open_json=excluded.open_json,date=excluded.date,updated_at=excluded.updated_at')
    .bind(input.id, employeeWorkspace(env), String(jobNumber), done, JSON.stringify(open), date, new Date().toISOString()).run()
  return { ok: true }
}

export async function repairCards(env: Env): Promise<RepairCard[]> {
  try {
    const rows = await env.CALENDAR_DB.prepare('SELECT id,job_number,done,open_json,date FROM repair_cards WHERE workspace_id=? AND updated_at>? ORDER BY date IS NULL, date, job_number LIMIT 50').bind(employeeWorkspace(env), new Date(Date.now() - KEEP_MS).toISOString()).all<{ id: string; job_number: string; done: number; open_json: string; date: string | null }>()
    return rows.results.map((row) => ({ id: row.id, jobNumber: row.job_number, done: row.done, open: JSON.parse(row.open_json) as RepairCard['open'], date: row.date }))
  } catch (caught) { console.error('repair_cards_failed', String(caught).slice(0, 200)); return [] } // the schedule itself still shows
}
