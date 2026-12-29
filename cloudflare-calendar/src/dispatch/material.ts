/// <reference types="@cloudflare/workers-types" />
// Material gate: an install or repair with an AccuLynx job id is only dispatched on a date the work-orders app says
// the material will be there (WorkOrdersRpc.readiness over the WORKORDERS service binding). When that app cannot answer
// (no binding, an older build without the method, an error), the booking goes ahead marked "unverified".
import type { Env } from '../tenant'
import { shortDate, type Service } from './rules'

export type Readiness = { ok: boolean; needsMaterial: boolean; reasons: string[]; earliest: string | null; exception: { id: string; expiresAt: string } | null; workOrders: string[]; partial?: boolean }
export type MaterialCheck =
  | { state: 'ok' | 'exception' | 'unverified'; note: string }
  | { state: 'blocked'; note: string; reasons: string[]; earliest: string | null }

export const ACCULYNX_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/u
export const needsMaterialCheck = (service: Service | null) => service === 'Installation' || service === 'Repair'

/** `moving.from` = the entry's day before this change, null for a new one: that crew's work order moves with it, so it is checked for the new day. Left out when the crew changes. */
export async function checkMaterial(env: Env, acculynxId: string, date: string, moving?: { from: string | null; fromDays?: number; days?: number; crew: string | null }): Promise<MaterialCheck> {
  if (!env.WORKORDERS) return { state: 'unverified', note: 'Material not verified: the work orders app is not connected.' }
  let answer: Readiness
  try { answer = await env.WORKORDERS.readiness({ acculynxId, date, stage: 'dispatch', ...(moving ? { moving } : {}) }) }
  catch (caught) { console.error('material_check_failed', String(caught).slice(0, 200)); return { state: 'unverified', note: 'Material not verified: the work orders app did not answer.' } }
  if (!answer || typeof answer.ok !== 'boolean') return { state: 'unverified', note: 'Material not verified: the work orders app gave no answer.' }
  if (!answer.ok) {
    const reasons = Array.isArray(answer.reasons) ? answer.reasons.filter((r) => typeof r === 'string').map((r) => r.slice(0, 200)).slice(0, 8) : []
    const earliest = typeof answer.earliest === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(answer.earliest) ? answer.earliest : null
    return { state: 'blocked', reasons, earliest, note: answer.partial && reasons.length ? reasons.join('; ') : `Material is not ready for ${shortDate(date)}${reasons.length ? `: ${reasons.join('; ').replace(/\.+$/u, '')}` : ''}. Earliest compliant date: ${earliest ? shortDate(earliest) : 'none yet'}.` }
  }
  if (answer.exception) return { state: 'exception', note: `Material exception ${String(answer.exception.id).slice(0, 60)} (until ${String(answer.exception.expiresAt).slice(0, 30)}).` }
  return { state: 'ok', note: answer.needsMaterial ? 'Material ready.' : 'No material needed.' }
}
