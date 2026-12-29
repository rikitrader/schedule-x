-- The CRM's reconcile stamped updated_at on every AccuLynx entry without changing it, so the sync took them all for edited by
-- hand and ignored AccuLynx (2026-12-29). Entries nobody touched since their last sync count as untouched again. Safe to run twice.
-- Run it AFTER the Worker that stops the stamping is live.
UPDATE calendar_events SET updated_at = (SELECT a.synced_at FROM acculynx_appointments a WHERE a.event_id = calendar_events.id)
WHERE source = 'crm' AND id IN (SELECT a.event_id FROM acculynx_appointments a WHERE a.synced_at < calendar_events.updated_at)
  AND id NOT IN (SELECT l.target FROM calendar_audit_log l JOIN acculynx_appointments a ON a.event_id = l.target WHERE l.actor <> 'sync:acculynx' AND l.created_at > a.synced_at);
-- The versions that were ignored are read again at the next sync.
UPDATE acculynx_appointments SET fingerprint = '' WHERE event_id IN (SELECT target FROM calendar_audit_log WHERE action = 'event.sync_conflict' AND actor = 'sync:acculynx')
  AND event_id NOT IN (SELECT l.target FROM calendar_audit_log l JOIN acculynx_appointments a ON a.event_id = l.target WHERE l.actor <> 'sync:acculynx' AND l.created_at > a.synced_at);
