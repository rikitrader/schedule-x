-- WCPR dispatch gates. Additive: other tenants share the schema but never read these objects.
-- acculynx_job_id: the AccuLynx job the work-orders material check runs against (NULL = no check).
-- material_check: last answer for the booked date: 'ok', 'exception' (approved exception), 'unverified' (work orders could not answer).
ALTER TABLE dispatch_jobs ADD COLUMN acculynx_job_id TEXT;
ALTER TABLE dispatch_jobs ADD COLUMN material_check TEXT;

-- Same view as 0006, plus the two columns, and all-day entries now start at local midnight in America/Los_Angeles on
-- both sides of the clock change (0006 used a fixed +8h, an hour off from March to November). Midnight of date d is
-- PDT (UTC-7) when d is after the second Sunday of March and on or before the first Sunday of November (the change
-- happens at 2 AM), else PST (UTC-8). dispatch.test.ts checks this against Temporal for every day of 2024-2035.
DROP VIEW IF EXISTS dispatch_schedule;
CREATE VIEW dispatch_schedule AS
SELECT x.workspace_id, x.id, x.department_key, x.title, x.start_at, x.end_at, x.is_all_day, x.description, x.location, x.revision, x.updated_at,
  d.service, d.assignee AS own_assignee, COALESCE(d.status, 'Scheduled') AS status, COALESCE(d.notes, '') AS notes, COALESCE(d.urgent, 0) AS urgent,
  COALESCE(d.closeout_json, '{}') AS closeout_json, d.acculynx_job_id, d.material_check,
  COALESCE(d.assignee, CASE WHEN x.mark > 0 THEN substr(x.description, x.mark + 10, instr(substr(x.description, x.mark + 10), ' · ') - 1) ELSE '' END) AS assignee,
  CASE WHEN x.is_all_day = 1
    THEN unixepoch(x.start_at) + 28800 - 3600 * (date(x.start_at) > date(substr(x.start_at, 1, 4) || '-03-08', 'weekday 0') AND date(x.start_at) <= date(substr(x.start_at, 1, 4) || '-11-01', 'weekday 0'))
    ELSE unixepoch(CASE WHEN instr(x.start_at, '[') > 0 THEN substr(x.start_at, 1, instr(x.start_at, '[') - 1) ELSE x.start_at END) END AS start_ts,
  CASE WHEN x.is_all_day = 1
    THEN unixepoch(x.end_at) + 28800 - 3600 * (date(x.end_at) > date(substr(x.end_at, 1, 4) || '-03-08', 'weekday 0') AND date(x.end_at) <= date(substr(x.end_at, 1, 4) || '-11-01', 'weekday 0'))
    ELSE unixepoch(CASE WHEN instr(x.end_at, '[') > 0 THEN substr(x.end_at, 1, instr(x.end_at, '[') - 1) ELSE x.end_at END) END AS end_ts
FROM (SELECT e.*, instr(char(10) || e.description, char(10) || 'Calendar: ') AS mark FROM calendar_events e) x
LEFT JOIN dispatch_jobs d ON d.workspace_id = x.workspace_id AND d.id = x.id AND d.is_request = 0;
