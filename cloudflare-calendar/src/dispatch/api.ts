/// <reference types="@cloudflare/workers-types" />
import { Temporal } from 'temporal-polyfill'
import { syncStatus } from '../acculynx-sync'
import { roleAtLeast, type Principal } from '../auth'
import { audit, requestedDepartment, type EventDeps } from '../departments'
import { brandName, employeeWorkspace, timezone, type Env } from '../tenant'
import { ClientError, error, json } from '../util'
import { draftFromMessage } from './intake'
import { ACCULYNX_JOB_ID, checkMaterial, needsMaterialCheck, type MaterialCheck } from './material'
import { CLOSEOUT, SERVICES, STATUSES, assigneeKey, cleanAssignee, clock, nameKey, nextOpening, redactMoney, shortDate, streetKey, type Busy, type Closeout, type Job, type Opening, type Service, type Status } from './rules'
import { offDayReason } from './work-calendar'
import * as store from './store'

// WCPR dispatch board API (BRAND_KIT=wcpr only). Same department permissions as /api/events.
const DRAFTS_PER_HOUR = 60
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,191}$/u
const DATE = /^\d{4}-\d{2}-\d{2}$/u
const CHANGED = 'Someone else just changed this job. Close it, open it again and redo your change.'

type Timing = { date: string; time: number; minutes: number }
type Input = { title?: string; location?: string; service?: Service; assignee?: string; status?: Status; notes?: string; urgent?: boolean; minutes?: number; departmentKey?: string; closeout?: Record<string, unknown>; timing?: Timing | null; acculynxJobId?: string | null; offDay?: string }

function text(body: Record<string, unknown>, key: string, label: string, max: number) {
  const value = body[key]; if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim().length > max) throw new ClientError(`${label} must be text under ${max} characters.`)
  return value.trim()
}
function oneOf<T extends string>(body: Record<string, unknown>, key: string, label: string, allowed: readonly T[]) {
  if (body[key] === undefined) return undefined
  const value = allowed.find((item) => item === body[key]); if (!value) throw new ClientError(`Pick a ${label} from the list.`); return value
}
function wholeMinutes(value: unknown) { if (!Number.isInteger(value) || Number(value) < 15 || Number(value) > 720) throw new ClientError('Minutes must be between 15 and 720.'); return Number(value) }

/** Absent field = leave as is. `timing: null` = no date (a request). */
function parseInput(env: Env, value: unknown): Input {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ClientError('Invalid job.')
  const body = value as Record<string, unknown>
  const title = text(body, 'title', 'Job or customer', 200); if (title === '') throw new ClientError('Add the job or customer name.')
  let timing: Timing | null | undefined
  if (body.timing === null) timing = null
  else if (body.timing !== undefined) {
    const raw = body.timing as Record<string, unknown>
    let real = typeof raw.date === 'string' && DATE.test(raw.date); if (real) try { Temporal.PlainDate.from(raw.date as string, { overflow: 'reject' }) } catch { real = false }
    if (!real) throw new ClientError('Pick a valid date.')
    if (!Number.isInteger(raw.time) || Number(raw.time) < 0 || Number(raw.time) > 1439) throw new ClientError('Pick a valid start time.')
    timing = { date: raw.date as string, time: Number(raw.time), minutes: wholeMinutes(raw.minutes) }
    if (timing.time + timing.minutes > 1440) throw new ClientError('This job runs past midnight. Start earlier or make it shorter.')
  }
  let acculynxJobId: string | null | undefined
  if (body.acculynxJobId === null || body.acculynxJobId === '') acculynxJobId = null
  else if (body.acculynxJobId !== undefined) { if (typeof body.acculynxJobId !== 'string' || !ACCULYNX_JOB_ID.test(body.acculynxJobId)) throw new ClientError('That AccuLynx job id is not valid.'); acculynxJobId = body.acculynxJobId }
  // Working on a weekend or a holiday takes an explicit reason, kept in the audit log.
  let offDay: string | undefined
  if (body.offDay !== undefined) {
    const reason = (body.offDay as Record<string, unknown> | null)?.reason
    if (typeof reason !== 'string' || reason.trim().length < 3 || reason.trim().length > 200) throw new ClientError('Say in a few words why this job runs on a day off.')
    offDay = reason.trim()
  }
  const assignee = text(body, 'assignee', 'Assigned to', 120)
  return {
    title, timing, acculynxJobId, offDay, location: text(body, 'location', 'City or address', 300), service: oneOf(body, 'service', 'service', SERVICES), status: oneOf(body, 'status', 'status', STATUSES), assignee: assignee === undefined ? undefined : cleanAssignee(assignee), notes: text(body, 'notes', 'Field notes', 4000),
    urgent: typeof body.urgent === 'boolean' ? body.urgent : undefined, minutes: body.minutes === undefined ? undefined : wholeMinutes(body.minutes), departmentKey: body.departmentKey === undefined ? undefined : requestedDepartment(env, body),
    closeout: body.closeout && typeof body.closeout === 'object' ? body.closeout as Record<string, unknown> : undefined,
  }
}

function applyCloseout(current: Closeout, change: Record<string, unknown> | undefined, principal: Principal, departmentKey: string, now: string) {
  const next = { ...current }; const notes: string[] = []
  for (const step of CLOSEOUT) {
    const value = change?.[step.key]; if (typeof value !== 'boolean' || value === Boolean(current[step.key])) continue
    if (step.lead && !roleAtLeast(principal.roles.get(departmentKey), 'manager')) throw new ClientError(`Only a department manager can change "${step.label}".`, 403)
    if (value) next[step.key] = { by: principal.name, at: now }; else delete next[step.key]
    notes.push(`${value ? 'Done' : 'Undone'}: ${step.label}`)
  }
  return { next, notes }
}

const whenText = (job: Pick<Job, 'request' | 'date' | 'time' | 'allDay'>) => (job.request ? 'no date' : `${shortDate(job.date)}${job.allDay ? ', all day' : `, ${clock(job.time)}`}`)
function describe(before: Job, after: Job) {
  const out: string[] = []
  if (whenText(before) !== whenText(after)) out.push(`${before.request ? 'Scheduled for' : after.request ? 'Moved back to requests from' : 'Moved to'} ${after.request ? whenText(before) : whenText(after)}`)
  if (!before.request && !after.request && before.minutes !== after.minutes) out.push(`Length ${after.minutes} min`)
  if (before.status !== after.status) out.push(`${before.status} → ${after.status}`)
  if (before.assignee !== after.assignee) out.push(after.assignee ? `Assigned to ${after.assignee}` : 'Unassigned')
  if ((before.acculynxJobId ?? null) !== (after.acculynxJobId ?? null)) out.push(after.acculynxJobId ? `AccuLynx job ${after.acculynxJobId}` : 'AccuLynx job removed')
  if (before.service !== after.service || before.serviceGuessed !== after.serviceGuessed) out.push(after.service)
  if (before.title !== after.title) out.push(`Renamed from ${before.title}`)
  if (before.location !== after.location) out.push('Address changed')
  if (before.notes !== after.notes) out.push('Notes changed')
  if (before.urgent !== after.urgent) out.push(after.urgent ? 'Marked urgent' : 'No longer urgent')
  if (before.departmentKey !== after.departmentKey) out.push('Moved department')
  return out
}

async function readJob(env: Env, id: string): Promise<Job> {
  const row = await store.findScheduled(env, id); if (row) return store.jobFromRow(row, timezone(env))
  const request = await store.findRequest(env, id); if (request) return store.jobFromRequest(request)
  throw new Error('dispatch_job_missing')
}

async function save(request: Request, env: Env, ctx: ExecutionContext, principal: Principal, deps: EventDeps, id: string | null) {
  const body = await deps.readJson(request); const input = parseInput(env, body); const now = new Date().toISOString(); const workspaceId = employeeWorkspace(env)
  const row = id ? await store.findScheduled(env, id) : null; const waiting = id && !row ? await store.findRequest(env, id) : null
  const from = row?.department_key ?? waiting?.department_key
  if (id && (!from || !principal.roles.has(from))) return error('Job not found.', 404)
  const before = row ? store.jobFromRow(row, timezone(env)) : waiting ? store.jobFromRequest(waiting) : null
  if (!before && (!input.title || input.timing === undefined)) throw new ClientError('Add the job or customer name and a date, or leave the date blank for a request.')
  const departmentKey = input.departmentKey ?? from ?? requestedDepartment(env, body)
  if (!roleAtLeast(principal.roles.get(departmentKey), 'operator') || (from && !roleAtLeast(principal.roles.get(from), 'operator'))) return error('You can look at this department but not change it.', 403)
  if (principal.kind === 'agent' && input.timing) return error('Agents can add requests; a person picks the date.', 403)

  const jobId = id ?? crypto.randomUUID(); const timing = input.timing
  const toRequest = timing === null || (timing === undefined && Boolean(waiting))
  if (toRequest && before?.fromAccuLynx) return error('This job comes from AccuLynx, so it needs a date. Set it to Canceled to free the slot.', 409)
  if (!id && toRequest && (body as Record<string, unknown>).allowDuplicate !== true) {
    const twin = await store.sameCustomer(env, [...principal.roles.keys()], nameKey(input.title!), streetKey(input.location ?? ''))
    if (twin) return json({ error: `Looks like ${twin.title} is already here (${twin.request ? 'waiting for a date' : whenText(twin)}).`, duplicate: twin.id }, 409)
  }
  const closeout = applyCloseout(before?.closeout ?? {}, input.closeout, principal, departmentKey, now)
  const notes = input.notes ?? before?.notes ?? ''; const assignee = input.assignee ?? before?.assignee ?? ''; const asked = input.status ?? before?.status ?? 'Scheduled'
  const status = toRequest && asked !== 'Canceled' ? 'Scheduled' : asked // a job without a date cannot be confirmed or under way
  const job: store.Saved = {
    id: jobId, departmentKey, title: input.title ?? before!.title, location: input.location ?? before?.location ?? '', description: before?.fromAccuLynx ? row!.description : notes, notes,
    service: input.service ?? (row ? row.service as Service | null : before?.service ?? 'Inspection'), status, urgent: input.urgent ?? before?.urgent ?? false, closeout: closeout.next, minutes: timing?.minutes ?? input.minutes ?? (before?.minutes || 60),
    // An untouched assignee keeps following the AccuLynx calendar it came from.
    assignee: row && row.own_assignee === null && assignee === row.assignee ? null : assignee,
    acculynxJobId: input.acculynxJobId !== undefined ? input.acculynxJobId : before?.acculynxJobId ?? null, materialCheck: before?.materialCheck ?? null,
  }
  if (!id) await deps.ensureWorkspace(env, workspaceId, brandName(env), 'crm')

  let ok: boolean; const gates: string[] = []
  if (toRequest) ok = await store.saveRequest(env, job, now, row ?? undefined)
  else {
    const picked = timing ? store.slotFor(env, timing.date, timing.time, timing.minutes) : null
    const slot = picked && row && !before!.allDay && picked.startTs === row.start_ts && picked.endTs === row.end_ts ? null : picked
    // A new date (or a restored job) on a weekend or federal holiday needs a reason; so does the material for an install or repair.
    const dated = timing && status !== 'Canceled' && (slot !== null || before?.status === 'Canceled' || !row) ? timing.date : null
    const offDay = dated ? offDayReason(dated) : null
    if (offDay && !input.offDay) return json({ error: `${shortDate(dated!)} is ${/^(Satur|Sun)day$/u.test(offDay) ? 'a ' : ''}${offDay}. Pick a working day, or give a reason to work that day.`, offDay }, 409)
    if (offDay) gates.push(`Off-day override (${offDay}): ${input.offDay}`)
    const material: MaterialCheck | null = dated && job.acculynxJobId && needsMaterialCheck(job.service) ? await checkMaterial(env, job.acculynxJobId, dated) : null
    if (material?.state === 'blocked') return json({ error: material.note, reasons: material.reasons, earliest: material.earliest }, 409)
    if (material) { job.materialCheck = material.state; gates.push(material.note) }
    const held = slot ?? (row ? { startTs: row.start_ts, endTs: row.end_ts } : null)
    // Old back-to-back bookings stay editable: only a new time, a new person or a restored job has to find room.
    const needsRoom = status !== 'Canceled' && (slot !== null || assignee !== before?.assignee || before?.status === 'Canceled')
    const free = store.slotFree(env, jobId, assignee, needsRoom ? held : null)
    ok = row ? await store.updateEvent(env, row, job, slot, free, now) : await store.createEvent(env, job, slot!, free, now)
    if (!ok && needsRoom && held && assignee) { const clash = await store.clashMessage(env, jobId, assignee, held, (key) => principal.roles.has(key)); if (clash) return error(clash, 409) }
  }
  if (!ok) return error(CHANGED, 409)
  const after = await readJob(env, jobId)
  const changes = [...(before ? [...describe(before, after), ...closeout.notes] : [after.request ? 'New request' : `Booked for ${whenText(after)}`, ...(after.assignee ? [`Assigned to ${after.assignee}`] : []), ...(after.urgent ? ['Urgent'] : [])]), ...gates]
  if (changes.length) await audit(env, principal, before ? 'job.updated' : 'job.created', departmentKey, jobId, { title: after.title, changes })
  ctx.waitUntil(deps.drainWebhookOutbox(env)); return json({ job: after }, id ? 200 : 201)
}

async function remove(env: Env, ctx: ExecutionContext, principal: Principal, deps: EventDeps, id: string) {
  const row = await store.findScheduled(env, id); const waiting = row ? null : await store.findRequest(env, id); const department = row?.department_key ?? waiting?.department_key
  if (!department || !principal.roles.has(department)) return error('Job not found.', 404)
  if (!roleAtLeast(principal.roles.get(department), 'operator')) return error('You can look at this department but not change it.', 403)
  if (row && store.isAccuLynx(row.description)) return error('This job comes from AccuLynx and would come back. Set it to Canceled instead.', 409)
  if (id.startsWith('mail-')) return error('This day was booked by email. Set it to Canceled, or email calendar@ to cancel the whole booking.', 409)
  await store.removeJob(env, id, row, new Date().toISOString())
  await audit(env, principal, 'job.deleted', department, id, { title: row?.title ?? waiting!.title, changes: ['Deleted'] })
  ctx.waitUntil(deps.drainWebhookOutbox(env)); return new Response(null, { status: 204 })
}

/** Limited (viewer) staff never see amounts: prices, costs, contract totals, margins, percentages. */
const redactJob = (job: Job): Job => ({ ...job, title: redactMoney(job.title), location: redactMoney(job.location), notes: redactMoney(job.notes), details: redactMoney(job.details) })
const forViewer = (principal: Principal) => (job: Job) => (principal.roles.get(job.departmentKey) === 'viewer' ? redactJob(job) : job)

async function board(url: URL, env: Env, principal: Principal) {
  const from = url.searchParams.get('from') ?? ''; const to = url.searchParams.get('to') ?? ''
  if (!DATE.test(from) || !DATE.test(to) || from > to) throw new ClientError('Pick a valid date range.')
  const tz = timezone(env); const epoch = (date: string) => Temporal.PlainDate.from(date).toZonedDateTime({ timeZone: tz }).epochMilliseconds / 1000
  const until = epoch(Temporal.PlainDate.from(to).add({ days: 1 }).toString()); if (until - epoch(from) > 62 * 86400) throw new ClientError('Pick a range under two months.')
  const departments = [...principal.roles.keys()]
  const [rows, waiting, crews] = await Promise.all([store.scheduleBetween(env, departments, epoch(from), until), store.openRequests(env, departments), store.assignees(env)])
  const requests = waiting.map(store.jobFromRequest); const now = Math.floor(Date.now() / 1000); const busy = new Map<string, Promise<Busy[]>>()
  for (const job of requests) {
    if (!job.assignee) continue
    const key = assigneeKey(job.assignee); if (!busy.has(key)) busy.set(key, store.busyTimes(env, job.assignee, now))
    job.opening = nextOpening(await busy.get(key)!, job.minutes, now, tz)
  }
  const shown = forViewer(principal)
  return json({ jobs: rows.map((row) => shown(store.jobFromRow(row, tz))), requests: requests.map(shown), crews })
}

async function opening(url: URL, env: Env) {
  const assignee = (url.searchParams.get('assignee') ?? '').trim(); if (!assignee || assignee.length > 120) throw new ClientError('Pick who is going first.')
  const now = Math.floor(Date.now() / 1000); const found: Opening | null = nextOpening(await store.busyTimes(env, assignee, now), wholeMinutes(Number(url.searchParams.get('minutes'))), now, timezone(env))
  return json({ opening: found })
}

async function activity(env: Env, principal: Principal) {
  const departments = [...principal.roles.keys()]; if (!departments.length) return json({ activity: [] })
  const rows = await env.CALENDAR_DB.prepare(`SELECT a.created_at AS at, a.actor, a.action, a.target, a.department_key AS department, a.detail_json AS detail, e.title FROM calendar_audit_log a LEFT JOIN calendar_events e ON e.workspace_id=? AND e.id=a.target WHERE (a.action LIKE 'event.%' OR a.action LIKE 'job.%') AND a.action<>'job.drafted' AND a.department_key IN (${departments.map(() => '?').join(',')}) ORDER BY a.created_at DESC LIMIT 80`)
    .bind(employeeWorkspace(env), ...departments).all<{ at: string; actor: string; action: string; target: string; department: string; detail: string; title: string | null }>()
  const verbs: Record<string, string> = { 'event.created': 'Added', 'event.updated': 'Edited', 'event.deleted': 'Deleted' }
  return json({ activity: rows.results.map((row) => { const detail = JSON.parse(row.detail) as { title?: string; changes?: string[] }; const item = { at: row.at, who: row.actor.replace(/^\w+:/u, '').split('@')[0], title: detail.title ?? row.title ?? 'Deleted job', changes: detail.changes ?? [verbs[row.action] ?? row.action] }; return principal.roles.get(row.department) === 'viewer' ? { ...item, title: redactMoney(item.title), changes: item.changes.map(redactMoney) } : item }) })
}

/** Live connection state for the Systems panel: measured now, never assumed. */
async function systems(env: Env) {
  const [sync, outbox, crews] = await Promise.all([
    syncStatus(env),
    env.CALENDAR_DB.prepare("SELECT SUM(status='delivered') AS delivered, SUM(status IN ('pending','delivering')) AS pending, SUM(status='failed') AS failed FROM calendar_webhook_outbox").first<{ delivered: number | null; pending: number | null; failed: number | null }>(),
    env.CREW ? env.CREW.catalog().then((list) => list.crews.length, () => null) : null,
  ])
  return json({ acculynx: sync, crm: { configured: Boolean(env.CALENDAR_SYNC_SECRET && env.CRM_WEBHOOK_URL), delivered: outbox?.delivered ?? 0, pending: outbox?.pending ?? 0, failed: outbox?.failed ?? 0 }, crewApp: crews, assistant: Boolean(env.AI) })
}

async function draft(request: Request, env: Env, principal: Principal, deps: EventDeps) {
  if (![...principal.roles.values()].some((role) => roleAtLeast(role, 'operator'))) return error('You can look at the schedule but not add to it.', 403)
  const used = await env.CALENDAR_DB.prepare("SELECT COUNT(*) AS n FROM calendar_audit_log WHERE created_at>? AND action='job.drafted' AND actor=?").bind(new Date(Date.now() - 3_600_000).toISOString(), `${principal.kind}:${principal.email}`).first<{ n: number }>()
  if (Number(used?.n) >= DRAFTS_PER_HOUR) return error('That is a lot of drafts for one hour. Fill this one in by hand.', 429)
  const { message } = await deps.readJson(request) as { message?: unknown }
  await audit(env, principal, 'job.drafted', null, null); return json({ draft: await draftFromMessage(env, message) })
}

export async function handleDispatchApi(request: Request, env: Env, ctx: ExecutionContext, deps: EventDeps, principal: Principal): Promise<Response> {
  const url = new URL(request.url); const path = url.pathname.slice('/api/dispatch'.length); const method = request.method
  if (path === '/jobs' && method === 'POST') return save(request, env, ctx, principal, deps, null)
  if (principal.kind !== 'user') return error('Agents can only add requests.', 403)
  if (path === '/board' && method === 'GET') return board(url, env, principal)
  if (path === '/opening' && method === 'GET') return opening(url, env)
  if (path === '/activity' && method === 'GET') return activity(env, principal)
  if (path === '/systems' && method === 'GET') return systems(env)
  if (path === '/draft' && method === 'POST') return draft(request, env, principal, deps)
  const id = path.match(/^\/jobs\/(.+)$/u)?.[1]
  if (id && ID.test(id) && method === 'PUT') return save(request, env, ctx, principal, deps, id)
  if (id && ID.test(id) && method === 'DELETE') return remove(env, ctx, principal, deps, id)
  return error('Route not found.', 404)
}
