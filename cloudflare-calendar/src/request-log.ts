/// <reference types="@cloudflare/workers-types" />
import type { Env } from './tenant'

// Every write the CRM sends is remembered under its request id, so the same request sent twice is done once. Nothing ever
// removed those rows. The CRM repeats a request within hours, so 30 days is far more than the check needs.
const KEEP_DAYS = 30
const BATCH = 500
/** Off unless PRUNE_REQUEST_LOG="on": the rows are gone for good, so the owner decides when it starts. The minute cron calls it. */
export async function pruneRequestLog(env: Env, now = Date.now()) {
  if (env.PRUNE_REQUEST_LOG !== 'on') return 0
  const result = await env.CALENDAR_DB.prepare('DELETE FROM calendar_service_requests WHERE rowid IN (SELECT rowid FROM calendar_service_requests WHERE received_at<? ORDER BY received_at LIMIT ?)').bind(new Date(now - KEEP_DAYS * 86_400_000).toISOString(), BATCH).run()
  return Number(result.meta.changes)
}
