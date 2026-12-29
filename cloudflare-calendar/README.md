# MiPolitico Cloudflare Calendar

A Schedule-X deployment for `calendar.mipolitico.com` with workspace-isolated synchronization to the MiPolitico CRM.

## Architecture

- Cloudflare Worker: API, secure administrator session, security headers.
- Workers Static Assets: Vite/Schedule-X frontend.
- D1: calendar event persistence.
- Custom domain: `calendar.mipolitico.com`.
- CRM service API: private Cloudflare service binding authenticated with an HMAC service signature.
- CRM webhook: signed private Worker-to-Worker delivery with a durable D1 outbox and scheduled retry. The public URL remains a validated fallback for non-production environments.

Public visitors can view the calendar. Event creation, editing, drag/resize updates, and deletion require the administrator password. Password and session keys are Cloudflare secrets and are never committed.

CRM-connected events use `(workspace_id, event_id)` as their identity. Browser administrators select a workspace explicitly; events, request receipts, and webhook deliveries never fall back across workspaces.

## Local setup

```bash
npm install
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run build
npm run preview
```

## Cloudflare provisioning

```bash
npx wrangler d1 create mipolitico-calendar
# Put the returned database_id in wrangler.jsonc.
npx wrangler d1 migrations apply CALENDAR_DB --remote
npx wrangler secret put CALENDAR_ADMIN_PASSWORD
npx wrangler secret put SESSION_SECRET
npx wrangler secret put CALENDAR_SYNC_SECRET
npm run deploy
```

Health check: `https://calendar.mipolitico.com/api/health`.

The included GitHub Actions workflow is manual until the repository has `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets. This prevents an unconfigured push from reporting a false deployment failure.

## Operations

- Rotate the administrator password with `npx wrangler secret put CALENDAR_ADMIN_PASSWORD`.
- Rotate `SESSION_SECRET` to invalidate all administrator sessions.
- Rotate `CALENDAR_SYNC_SECRET` in both the calendar and CRM Workers in one maintenance window. A mismatch safely retains pending deliveries for retry.
- Use `npx wrangler d1 export mipolitico-calendar --remote --output backup.sql` for an operator-initiated backup.
- Inspect `calendar_webhook_outbox` for failed deliveries and `calendar_service_requests` for signed request receipts.
- Deployment logs and traces are enabled in `wrangler.jsonc`.

## CRM synchronization contract

The private service API is available only through the CRM Worker service binding:

- `GET /api/internal/v1/workspaces/:workspaceId/events`
- `PUT /api/internal/v1/workspaces/:workspaceId/events/:eventId`
- `DELETE /api/internal/v1/workspaces/:workspaceId/events/:eventId`

Requests include `x-calendar-timestamp`, `x-calendar-request-id`, and `x-calendar-signature`. The signature is HMAC-SHA256 over `timestamp.method.pathname.sha256(body)`, expires after five minutes, and mutation request IDs are idempotent.

Calendar-originated changes are delivered through the `CRM_SERVICE` Cloudflare service binding to `/api/integrations/calendar/webhook` with the same signature scheme. This avoids exposing an Access bypass on the public CRM hostname. `CRM_WEBHOOK_URL` is still validated and supplies the canonical signing path; public delivery is used only when the private binding is absent. Failed deliveries remain durable and are retried with bounded exponential backoff by the minute cron. The CRM performs a complete workspace reconciliation every 15 minutes and exposes an authenticated manual reconciliation endpoint at `POST /api/integrations/calendar/reconcile`.

## Tenants

One codebase, one Worker + D1 + CRM per project. Tenant behavior is configuration only; every var defaults to the original MiPolitico setup (`wrangler.jsonc`: Spanish UI, shared administrator password, `crm.mipolitico.com`).

| Config | Worker | Domain | D1 | CRM service | Sign-in |
|---|---|---|---|---|---|
| `wrangler.jsonc` | `mipolitico-calendar` | `calendar.mipolitico.com` | `mipolitico-calendar` | `twenty-crm` | hub.mipolitico.com, admin password fallback until `HUB_REQUIRED=true` |
| `wrangler.wcpr.jsonc` | `wcpr-calendar` | `calendar.wcpr.pro` | `wcpr-calendar` | `wcpr-crm` | hub.wcpr.pro only |
| `wrangler.mozaico.jsonc` | `mozaico-calendar` | `calendar.mozaico.xyz` | `mozaico-calendar` | `mozaico-crm` | hub.mozaico.xyz only |

Vars: `BRAND_NAME`, `SERVICE_NAME`, `LOCALE` (`es`/`en`), `TIMEZONE`, `CRM_HOST` (must be in the code allowlist and match `CRM_WEBHOOK_URL`), `AUTH_MODE` (`password`/`employee`), `HUB` (service binding), `HUB_PROJECT`, `HUB_LOGIN_URL`, `HUB_REQUIRED` (MiPolitico), and for employee mode `WORKSPACE_ID` (the one CRM workspace this calendar serves) and `ADMIN_EMAILS`.

### Department calendars (employee mode)

Departments work like shared inboxes. Every event has a `department_key`; employees see only departments they hold a grant on (deny by default). Roles: `viewer` (read), `operator` (create/edit/delete), `manager` (operator + manage grants for that department). A grant subject of `*` applies to every signed-in employee. `ADMIN_EMAILS` see everything and use `/admin` for grants, agent assignment, and the audit log.

- Each department agent gets its own bearer token (`calagt_…`, SHA-256 stored) scoped to its department as operator. Reassigning or disabling a department invalidates its token. Issue with `node scripts/issue-agent-tokens.mjs seeds/<project>.sql <vault>/Credentials.local.md <out.sql>` and apply the SQL with `wrangler d1 execute`.
- CRM upserts never change an event's department; new CRM-origin events land in `general`.

### Project-hub SSO

The calendar has no login of its own on WCPR and Mozaico. Every request hands the browser's whole `Cookie` header to `HUB.verify(cookie, "calendar")` over the service binding (`<project>-hub`, entrypoint `HubRpc`), cached 15 seconds per isolate. Sessions from another project's hub are refused.

- No hub session: GET requests get a 302 to the hub login and come back to the original page afterwards (via a short-lived return cookie). Writes get a 401. Only `/api/health` and the signed internal CRM sync API answer without a hub session. Department agents may use their bearer token on `/api/events` and `/api/departments` only.
- Hub levels map to roles: Owner → admin, Manager → manager on every department, Staff → operator on their hub departments, Limited → viewer on their hub departments. Explicit calendar grants can only raise access.
- Every response sends `Strict-Transport-Security: max-age=63072000; includeSubDomains; preload`, and plain HTTP gets a 301 to HTTPS.
- MiPolitico: hub Owner/Manager/Staff count as administrators. The shared admin password fallback is throttled in fixed 15-minute windows (5 failures per IP, 50 globally, then 429) and its sessions are 1-hour server-side rows in `calendar_admin_sessions` (logout revokes; delete rows to end all). Public viewing and the shared admin password remain until `HUB_REQUIRED=true`, after which the gate applies to every page there too.

### Schedule approval (WCPR)

On when the tenant has `SCHEDULE_APPROVAL="on"`; it needs the `WORKORDERS` service binding (`wcpr-workorders`, entrypoint `WorkOrdersRpc`), and without it every production change fails closed (503). Only `wrangler.wcpr.jsonc` sets it. Every other tenant saves as before.

- **Production job** = service Installation or Repair (AccuLynx CrewLabor and MaterialDelivery read as Installation) **and** crew work: the operations department, a linked AccuLynx job, an AccuLynx CrewLabor appointment, or a crew that works production jobs (a crew-app crew, or one on an operations or AccuLynx-linked job in the last 120 days). A change is gated when the job is production before or after it, and so is any change that turns a production job into a non-production one.
- **Two repairs a day.** Work Orders holds the day rule. For a repair the board asks `WORKORDERS.repairDays` (which days, how many a day, whether a written reason would help); no answer means one job a day and a reason for a Saturday, as for any job. The limit comes back with `applyApprovedChange` / `bookFromEmail` as `repairsPerDay`, for installations too, and the count is part of the write (`store.ts` `shareOf`, `fullDays`), so two accepts at the same moment cannot both take the last place. An installation the same day (in either order, at any hour), a repair with no AccuLynx link, or two written start times that meet are still a clash; a length an app filled in (1, 4 or 8 hours) never blocks another repair. An entry for "Crew A, Crew B" counts for each. The next opening for an install or repair comes from the days `WORKORDERS.openDays` returns, one call for all waiting jobs; no answer means the old search. `allDay: true` on `bookFromEmail` books a job that has no start time.
- **Days that differ from the Crew app** come from `WORKORDERS.crewDifferences` and show in the notice line above the board. Nothing is moved from here.
- **AccuLynx visits are not production.** An Appointment or Personal entry on somebody's own AccuLynx calendar (estimate, leak check) goes straight onto the board: its service is a guess from the title only, never from the lead notes. It becomes production when a person sets Installation or Repair on the board. On a calendar that belongs to a crew-app crew the notes count too, so an "Appointment" there with a tear-off in its notes needs approval; if the crew app does not answer, such an entry waits for the next sync and is listed on the board. An entry without a type is not a visit.
- **Job number.** Work Orders approves a change on a known job. The job form asks for the AccuLynx job number on an install or repair and sends it as `jobNumber`; `WORKORDERS.jobByNumber` turns it into the AccuLynx job id (409 when unknown or doubled, 503 when Work Orders does not answer). The AccuLynx sync sends the appointment's own job id.
- **Call binding methods directly** (`env.WORKORDERS.requestSchedule(x)`). A binding method has no `.call()`: the runtime sends that to the other Worker as a method name and it throws. This stopped every approval from 2026-12-17 to the fix.
- Gated changes (new dated booking, date/time/length, crew, service, department, AccuLynx link, restore from Canceled) from the board, the CRM API and the AccuLynx sync are not saved. They go to `WORKORDERS.requestSchedule` with a reason (the board asks for one; the sync sends `AccuLynx sync`). The live job stays as it is; the proposal is stored in `pending_changes` and shown as a "Pending approval CR-…" badge plus a dashed card where it would go. Notes, status progress and closeout save directly.
- Cancel and delete are never held: logged with `requestSchedule` (kind `cancel`), then applied. If Work Orders is down the cancel is applied anyway (`schedule_write_log` result `unlogged_cancel`) and its log entry is sent again on the next minute cron (`unlogged_cancels`). A cancel, delete or send-back clears every proposal still waiting for that job. A cancel Work Orders refuses is applied and logged the same way. The late log entry waits while a newer request for that job is open, and is dropped once one was approved, so it cannot take off new crew days.
- A change that was answered (rejected, expired) can be asked again; two clicks while it waits are one request. `clearPending` carries the reason (`rejected`, `expired`, `withdrawn`, `replaced`, `superseded`), kept in `pending_changes.cleared_reason`; every 10 minutes the board also asks Work Orders about its open proposals (`requestStatus`).
- Fail closed otherwise: if Work Orders is unreachable or refuses, nothing is written (503 / 409 with its message).
- One waiting proposal per job: a newer one replaces the older. Each proposal records the job version it was made on; `applyApprovedChange` refuses `stale_proposal` once the board moved past it (or it was replaced), and `job_canceled` for a job that was canceled or deleted (only an approved restore, kind `book`, brings a canceled job back).
- The CRM may not rename or change the notes of a job that is production before the edit, or that its new name or notes would make production (a guessed service, the crew-labor marker): 409 `approval_required`.
- A save or delete sent with an older `baseVersion` / `?version=` than the job now has is refused with 409.
- The shared calendar (`/api/events`) does the same with an optional `revision` in the PUT body or `?revision=` on DELETE: 409 `{changed:true}`.
- Event lists stop at 5,000 and then carry `next`; the same address with `&after=<next>` gives the rest (`/api/events` and the internal list the CRM reads).
- `GET /api/dispatch/search?q=` looks through all dates, canceled jobs and requests included, in the caller's departments.
- `PRUNE_REQUEST_LOG="on"` lets the minute cron delete CRM request ids older than 30 days, 500 a run. It is off everywhere: the rows are gone for good.
- Work Orders answers through `DispatchRpc.applyApprovedChange` (applies once per request id, same crew-clash rule as any save) and `DispatchRpc.clearPending` (reject, expire, withdraw). They are service-binding methods only; no HTTP route reaches them. `bookFromEmail` takes `consecutive` for crew-app requests (days in a row, Saturdays included, as the crew app writes them) and `replaces`, the entries a crew-app move takes the place of (canceled in the same transaction).
- AccuLynx sync: production appointments dated today or later become requests, one per appointment and content fingerprint (`acculynx_requests` remembers the answer); a call Work Orders did not answer, or refused, is retried next run (at most 40 calls per run), and the board names every entry the last run could not place ("Not on this calendar yet"). When AccuLynx moves on to a newer version, or back to what the board has, the older waiting request is cleared and can no longer be applied. Past appointments and non-production ones sync as before. Cancels go first, then entries never refused, then refusals (longest ago first); what did not fit is logged `deferred` and listed. A version AccuLynx goes back to is asked again under `:again<n>`, unless it was rejected or a newer change made by a person is waiting or approved.
- Every production write attempt is appended to `schedule_write_log` (triggers block update and delete).
- Email bookings (`DispatchRpc.bookFromEmail`) are written only after a decider accepts the calendar@ request in Work Orders; the write is logged as `applied_by_workorders`. An email cancel (`cancelFromEmail`) is logged and clears what still waits for those days.
- The AccuLynx sync uses the board's production test, crew included: an install or repair on a crew that works production jobs is held even when its AccuLynx calendar maps outside operations.
- The WCPR Chat assistant binds to entrypoint `ChatRpc` (requests only). `DispatchRpc` also carries the approved-change methods, so only Work Orders should bind to it.
- Turn it on only after Work Orders ships `requestSchedule`: until then every production change fails closed.

Provision a tenant:

```bash
npx wrangler d1 migrations apply CALENDAR_DB --remote -c wrangler.wcpr.jsonc
npx wrangler d1 execute wcpr-calendar --remote -c wrangler.wcpr.jsonc --file seeds/wcpr.sql
npx wrangler secret put CALENDAR_SYNC_SECRET -c wrangler.wcpr.jsonc   # same value on wcpr-crm, never shared across projects
npm run build && npx wrangler deploy -c wrangler.wcpr.jsonc
```

Schedule-X remains under its upstream MIT license. The deployment layer in this directory uses the same repository license.
