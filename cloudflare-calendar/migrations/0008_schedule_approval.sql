-- Schedule approval gate (WCPR: SCHEDULE_APPROVAL="on" + the WORKORDERS binding). Additive: other tenants never write these.
-- A production change is not saved on the board: it is sent to Work Orders (requestSchedule) and kept here until Work
-- Orders applies it (DispatchRpc.applyApprovedChange) or clears it (DispatchRpc.clearPending). The live event stays as is.
CREATE TABLE pending_changes (
  request_id TEXT PRIMARY KEY,          -- the Work Orders calendar request id (CR-XXXXXX)
  workspace_id TEXT NOT NULL,
  event_id TEXT,                        -- the board event it changes; NULL = a new booking (planned_id is the id it will get)
  planned_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('board', 'bulk', 'api', 'acculynx', 'external')),
  source_ref TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('book', 'move', 'cancel')),
  proposed_json TEXT NOT NULL,
  original_json TEXT,
  requester TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'applied', 'cleared')),
  apply_token TEXT,
  created_at TEXT NOT NULL,
  cleared_at TEXT
);
CREATE INDEX idx_pending_changes_open ON pending_changes(workspace_id, status, event_id);

-- AccuLynx production appointments become requests. One row per AccuLynx version (source_ref = appointment id + content
-- fingerprint), so the same version is requested once however often it is seen. status 'failed' = Work Orders did not
-- answer; the next sync asks again.
CREATE TABLE acculynx_requests (
  source_ref TEXT PRIMARY KEY,
  appointment_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  event_id TEXT NOT NULL,               -- the board event (or the id a new one will get)
  request_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('waiting', 'failed', 'refused', 'applied', 'cleared')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_acculynx_requests_appointment ON acculynx_requests(appointment_id);

-- Append-only record of every production write attempt (who, what it was, what was asked, why, from where, what happened).
CREATE TABLE schedule_write_log (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  source TEXT NOT NULL,
  source_ref TEXT,
  kind TEXT,
  event_id TEXT,
  requester TEXT NOT NULL,
  original_json TEXT,
  proposed_json TEXT,
  reason TEXT,
  result TEXT NOT NULL,
  request_id TEXT,
  message TEXT
);
CREATE INDEX idx_schedule_write_log_created ON schedule_write_log(created_at);
CREATE TRIGGER schedule_write_log_no_update BEFORE UPDATE ON schedule_write_log BEGIN SELECT RAISE(ABORT, 'schedule_write_log is append-only'); END;
CREATE TRIGGER schedule_write_log_no_delete BEFORE DELETE ON schedule_write_log BEGIN SELECT RAISE(ABORT, 'schedule_write_log is append-only'); END;
