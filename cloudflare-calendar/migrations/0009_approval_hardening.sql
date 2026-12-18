-- Schedule approval hardening (red team, 2026-12-17). Additive.
-- Why a waiting proposal stopped waiting without being applied: 'replaced' (a newer proposal for the same job),
-- 'superseded' (AccuLynx moved on or back), 'job_canceled' (the job was canceled, deleted or sent back), or NULL (Work Orders).
ALTER TABLE pending_changes ADD COLUMN cleared_reason TEXT;

-- A cancel applied while Work Orders could not be reached. The cancel is never held; its log entry in Work Orders is
-- sent again on the next cron run until Work Orders answers.
CREATE TABLE unlogged_cancels (
  id TEXT PRIMARY KEY,
  request_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'logged')),
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_unlogged_cancels_status ON unlogged_cancels(status, created_at);
