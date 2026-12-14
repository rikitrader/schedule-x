-- WCPR dispatch board. Additive: other tenants share the schema but never read these objects.
-- Scheduled jobs stay calendar_events; this table adds what a calendar event has no room for (service, crew, status,
-- field notes, closeout) under the same id. A row with is_request=1 has no calendar event yet: it is waiting for a date.
CREATE TABLE dispatch_jobs (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  is_request INTEGER NOT NULL DEFAULT 0 CHECK (is_request IN (0, 1)),
  department_key TEXT NOT NULL,
  service TEXT,
  assignee TEXT,                       -- NULL = whoever's AccuLynx calendar it came from; '' = nobody
  status TEXT NOT NULL DEFAULT 'Scheduled',
  notes TEXT NOT NULL DEFAULT '',
  urgent INTEGER NOT NULL DEFAULT 0,
  closeout_json TEXT NOT NULL DEFAULT '{}',
  title TEXT NOT NULL DEFAULT '',      -- requests only; a scheduled job's title and place live on its event
  location TEXT NOT NULL DEFAULT '',
  minutes INTEGER NOT NULL DEFAULT 60,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE INDEX idx_dispatch_jobs_requests ON dispatch_jobs(workspace_id, is_request, created_at);

-- One definition of "who is busy when", used by the board, the overlap check and the next-opening search.
-- AccuLynx appointments end their description with "Calendar: <person> · <type>"; all-day dates count from 08:00 UTC (midnight PST).
CREATE VIEW dispatch_schedule AS
SELECT x.workspace_id, x.id, x.department_key, x.title, x.start_at, x.end_at, x.is_all_day, x.description, x.location, x.revision,
  d.service, d.assignee AS own_assignee, COALESCE(d.status, 'Scheduled') AS status, COALESCE(d.notes, '') AS notes, COALESCE(d.urgent, 0) AS urgent,
  COALESCE(d.closeout_json, '{}') AS closeout_json,
  COALESCE(d.assignee, CASE WHEN x.mark > 0 THEN substr(x.description, x.mark + 10, instr(substr(x.description, x.mark + 10), ' · ') - 1) ELSE '' END) AS assignee,
  CASE WHEN x.is_all_day = 1 THEN unixepoch(x.start_at) + 28800 ELSE unixepoch(CASE WHEN instr(x.start_at, '[') > 0 THEN substr(x.start_at, 1, instr(x.start_at, '[') - 1) ELSE x.start_at END) END AS start_ts,
  CASE WHEN x.is_all_day = 1 THEN unixepoch(x.end_at) + 28800 ELSE unixepoch(CASE WHEN instr(x.end_at, '[') > 0 THEN substr(x.end_at, 1, instr(x.end_at, '[') - 1) ELSE x.end_at END) END AS end_ts
FROM (SELECT e.*, instr(char(10) || e.description, char(10) || 'Calendar: ') AS mark FROM calendar_events e) x
LEFT JOIN dispatch_jobs d ON d.workspace_id = x.workspace_id AND d.id = x.id AND d.is_request = 0;
