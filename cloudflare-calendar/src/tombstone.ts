/// <reference types="@cloudflare/workers-types" />
import type { Env } from './tenant'

/** This id was deleted here, and the CRM's copy is not newer than that delete (or the CRM was not told yet): writing it
 *  would bring the entry back until the next clean-up. A copy with a higher number is a new decision and comes in. */
export async function deletedHere(env: Env, workspaceId: string, id: string, revision: number) {
  return Boolean(await env.CALENDAR_DB.prepare(`SELECT 1 FROM calendar_webhook_outbox WHERE workspace_id=? AND event_id=? AND event_type='calendar.event.deleted' AND (status<>'delivered' OR CAST(json_extract(payload_json,'$.event.revision') AS INTEGER)>=?)
    AND NOT EXISTS (SELECT 1 FROM calendar_events e WHERE e.workspace_id=calendar_webhook_outbox.workspace_id AND e.id=calendar_webhook_outbox.event_id) LIMIT 1`).bind(workspaceId, id, revision).first())
}
