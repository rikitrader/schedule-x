/// <reference types="@cloudflare/workers-types" />
import { Temporal } from 'temporal-polyfill'
import { missedByLastSync, syncStatus, syncNote } from '../acculynx-sync'
import { roleAtLeast, type Principal } from '../auth'
import { audit, requestedDepartment, type EventDeps } from '../departments'
import { brandName, employeeWorkspace, timezone, type Env } from '../tenant'
import { ClientError, error, json } from '../util'
import { approvalOn, clearForCanceled, crLabel, fnv, gate, isProduction, logStatement, notThere, openDays, openProposals, productionCrew, repairDays, scheduleOf, type GateSource, type OpenDaysAsk, type Schedule } from './approval'
import { draftFromMessage } from './intake'
import { ACCULYNX_JOB_ID, checkMaterial, needsMaterialCheck, type MaterialCheck } from './material'
import { CLOSEOUT, SEARCH_DAYS, SERVICES, STATUSES, assigneeKey, cleanAssignee, clock, guessService, nameKey, nextOpening, redactMoney, shortDate, streetKey, type Busy, type Closeout, type Job, type Opening, type Service, type Status } from './rules'
import { offDayReason } from './work-calendar'
import { heldVisit, PEOPLE_UNREAD, sharedOf, visitDays } from './people'
import * as store from './store'

// WCPR dispatch board API (BRAND_KIT=wcpr only). Same department permissions as /api/events.
const DRAFTS_PER_HOUR = 60
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,191}$/u
const DATE = /^\d{4}-\d{2}-\d{2}$/u
const changed = () => json({ error: 'Someone else just changed this job, so nothing was saved. Look at it again, then redo your change.', changed: true }, 409)

const MAX_DAYS = 14 // Work Orders takes up to 14 days in one request
/** `time: null` = all day, over `days` days in a row (a roof of several days). */
type Timing = { date: string; days: number; time: number | null; minutes: number }
type Input = { title?: string; location?: string; service?: Service; assignee?: string; status?: Status; notes?: string; urgent?: boolean; minutes?: number; departmentKey?: string; closeout?: Record<string, unknown>; timing?: Timing | null; acculynxJobId?: string | null; jobNumber?: string; offDay?: string; reason?: string; baseVersion?: string; source: GateSource }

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
    const last = raw.lastDate === undefined || raw.lastDate === '' ? raw.date as string : raw.lastDate
    let days = NaN; if (typeof last === 'string' && DATE.test(last)) try { days = Temporal.PlainDate.from(raw.date as string).until(Temporal.PlainDate.from(last, { overflow: 'reject' })).days + 1 } catch { /* refused below */ }
    if (!Number.isInteger(days)) throw new ClientError('Pick a valid last day.')
    if (days < 1) throw new ClientError('The last day is before the first day.')
    if (days > MAX_DAYS) throw new ClientError(`One entry can cover up to ${MAX_DAYS} days. Add a second one for the rest.`)
    if (days > 1 || raw.time === null) timing = { date: raw.date as string, days, time: null, minutes: 0 }
    else if (!Number.isInteger(raw.time) || Number(raw.time) < 0 || Number(raw.time) > 1439) throw new ClientError('Pick a valid start time.')
    else timing = { date: raw.date as string, days: 1, time: Number(raw.time), minutes: wholeMinutes(raw.minutes) }
    if (timing.time !== null && timing.time + timing.minutes > 1440) throw new ClientError('This job runs past midnight. Start earlier or make it shorter.')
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
  const jobNumber = text(body, 'jobNumber', 'AccuLynx job number', 12)?.replace(/^#\s*/u, '') || undefined
  // Approval gate: why a production change is wanted (Work Orders needs 3+ characters), and the version the editor saw.
  const reason = text(body, 'reason', 'Reason', 300)
  const baseVersion = typeof body.baseVersion === 'string' ? body.baseVersion.slice(0, 64) : undefined
  return {
    reason, baseVersion, source: body.source === 'bulk' ? 'bulk' : 'board',
    title, timing, acculynxJobId, jobNumber, offDay, location: text(body, 'location', 'City or address', 300), service: oneOf(body, 'service', 'service', SERVICES), status: oneOf(body, 'status', 'status', STATUSES), assignee: assignee === undefined ? undefined : cleanAssignee(assignee), notes: text(body, 'notes', 'Field notes', 4000),
    urgent: typeof body.urgent === 'boolean' ? body.urgent : undefined, minutes: body.minutes === undefined ? undefined : wholeMinutes(body.minutes), departmentKey: body.departmentKey === undefined ? undefined : requestedDepartment(env, body),
    closeout: body.closeout && typeof body.closeout === 'object' ? body.closeout as Record<string, unknown> : undefined,
  }
}

function applyCloseout(current: Closeout, change: Record<string, unknown> | undefined, principal: Principal, departments: string[], now: string) {
  const next = { ...current }; const notes: string[] = []
  for (const step of CLOSEOUT) {
    const value = change?.[step.key]; if (typeof value !== 'boolean' || value === Boolean(current[step.key])) continue
    if (step.lead && !departments.every((key) => roleAtLeast(principal.roles.get(key), 'manager'))) throw new ClientError(`Only a department manager can change "${step.label}".`, 403)
    if (value) next[step.key] = { by: principal.name, at: now }; else delete next[step.key]
    notes.push(`${value ? 'Done' : 'Undone'}: ${step.label}`)
  }
  return { next, notes }
}

const whenText = (job: Pick<Job, 'request' | 'date' | 'lastDate' | 'time' | 'allDay'>) => (job.request ? 'no date' : `${shortDate(job.date)}${job.allDay ? `${job.lastDate > job.date ? ` to ${shortDate(job.lastDate)}` : ''}, all day` : `, ${clock(job.time)}`}`)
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

/** Work Orders took the crew off these days already, so the board has to follow even if somebody saved a note meanwhile: tried again on the job as it is now. */
async function onLatest(env: Env, id: string, write: (latest: store.ScheduleRow) => Promise<boolean>) {
  for (let tries = 0; tries < 3; tries += 1) { const latest = await store.findScheduled(env, id); if (!latest) return false; if (await write(latest)) return true }
  return false
}

async function readJob(env: Env, id: string): Promise<Job> {
  const row = await store.findScheduled(env, id); if (row) return store.jobFromRow(row, timezone(env))
  const request = await store.findRequest(env, id); if (request) return store.jobFromRequest(request)
  throw new Error('dispatch_job_missing')
}

// ---- Approval gate (dispatch/approval.ts): production schedule changes wait for Work Orders. ----

const CHANGE_KEYS = ['title', 'location', 'notes', 'urgent', 'status', 'departmentKey', 'acculynxJobId', 'closeout'] as const
/** Production by the stored job (before) and by the saved one (after); a crew that works production jobs counts too. */
async function productionOf(env: Env, job: { departmentKey: string; service: string | null; serviceGuessed?: boolean; acculynxJobId?: string | null; assignee: string | null }, details: string) {
  return isProduction({ departmentKey: job.departmentKey, service: job.service, serviceGuessed: job.serviceGuessed, acculynxJobId: job.acculynxJobId, details, assignee: job.serviceGuessed === undefined ? null : job.assignee }) || await productionCrew(env, job.service, job.assignee)
}
const afterService = (job: store.Saved) => job.service ?? guessService(`${job.title}\n${job.description}`)
const span = (schedule: Schedule) => ({ date: schedule.date, lastDate: schedule.time === null ? addDaysIso(schedule.date, schedule.days - 1) : schedule.date, allDay: schedule.time === null, time: schedule.time ?? 0, minutes: schedule.minutes })
const addDaysIso = (date: string, days: number) => Temporal.PlainDate.from(date).add({ days }).toString()
const scheduleText = (schedule: Schedule) => `${shortDate(schedule.date)}${schedule.time === null ? `, all day${schedule.days > 1 ? ` (${schedule.days} days)` : ''}` : `, ${clock(schedule.time)}`}`

type HoldInput = { kind: 'book' | 'move' | 'cancel'; before: Job | null; job: store.Saved; schedule: Schedule; source: GateSource; reason?: string; eventId: string | null; gates: string[]; offDay?: string | null }
/** null = Work Orders logged it and it may be written now (a cancel); otherwise the answer to send back. Nothing is written here but the log and the proposal. */
async function hold(env: Env, principal: Principal, h: HoldInput, now: string): Promise<Response | null> {
  const requester = { email: principal.email, name: principal.name }; const who = `${principal.name} <${principal.email}>`
  const assignee = h.job.assignee ?? h.before?.assignee ?? ''; const service = h.job.service ?? h.before?.service ?? 'Installation'
  const original = h.before && !h.before.request ? { ...scheduleOf(h.before), crew: h.before.assignee } : null
  const reason = h.reason ?? ''
  if (reason.length < 3) {
    await logStatement(env, { source: h.source, kind: h.kind, eventId: h.eventId ?? h.job.id, requester: who, original, proposed: { ...h.schedule, crew: assignee, service }, result: 'missing_reason' }, now).run()
    return json({ error: `This is a production job, so ${h.kind === 'cancel' ? 'canceling it is logged in Work Orders' : 'the change goes to Work Orders for approval'}. Say in a few words why.`, needsReason: true }, 409)
  }
  const changed = h.before ? CHANGE_KEYS.filter((key) => JSON.stringify(h.job[key] ?? null) !== JSON.stringify((h.before as Record<string, unknown>)[key] ?? null)) : [...CHANGE_KEYS]
  const view = { title: h.job.title, departmentKey: h.job.departmentKey, ...span(h.schedule), assignee, service }
  const what = fnv(JSON.stringify([h.kind, h.schedule, assignee, service, h.job.title, h.job.location, h.job.departmentKey, h.job.status]))
  const same = h.eventId ? `${h.source}:${h.eventId}:${h.before?.version ?? ''}:${what}` : `${h.source}:new:${fnv(principal.email)}:${h.before?.id ?? ''}:${what}`
  // Two clicks are one request, but the same change asked again after an answer (rejected, expired, applied and undone) is a new one.
  const answered = await env.CALENDAR_DB.prepare("SELECT COUNT(*) AS n FROM pending_changes WHERE substr(source_ref,1,?)=? AND status<>'waiting'").bind(same.length, same).first<{ n: number }>()
  const sourceRef = answered?.n ? `${same}:again${answered.n}` : same
  const open = await env.CALENDAR_DB.prepare("SELECT request_id, proposed_json FROM pending_changes WHERE source_ref=? AND status='waiting'").bind(sourceRef).first<{ request_id: string; proposed_json: string }>()
  if (open) await logStatement(env, { source: h.source, sourceRef, kind: h.kind, eventId: h.eventId ?? h.job.id, requester: who, original, proposed: { ...h.schedule, crew: assignee, service }, reason, result: 'waiting', requestId: open.request_id }, now).run()
  if (open) {
    // The waiting request keeps its own notes: say which of this person's other edits did not get in.
    const kept = (JSON.parse(open.proposed_json) as { job?: Record<string, unknown> }).job ?? {}
    const lost = ([['notes', 'notes'], ['urgent', 'urgent'], ['acculynxJobId', 'job number'], ['closeout', 'closeout']] as const).filter(([key]) => changed.includes(key) && JSON.stringify(h.job[key] ?? null) !== JSON.stringify(kept[key] ?? null)).map(([, name]) => name)
    return json({ pending: { requestId: open.request_id, label: crLabel(open.request_id), message: `This change is already waiting for approval as ${crLabel(open.request_id)}.${lost.length ? ` Not saved: your ${lost.join(', ')}. Add that once the request is answered.` : ''}` }, job: h.before && !h.before.request ? h.before : null }, 202)
  }
  const outcome = await gate(env, { source: h.source, sourceRef, requester, kind: h.kind, eventId: h.eventId, plannedId: h.job.id, schedule: h.schedule, crew: assignee, service, original, reason, acculynxId: h.job.acculynxJobId ?? null, offDayReason: h.offDay ?? null, proposal: { view, job: h.job, changed, fromRequest: Boolean(h.before?.request), gates: h.gates } }, now)
  if (outcome.kind === 'apply') return null
  if (outcome.kind === 'pending') {
    const label = crLabel(outcome.requestId)
    await audit(env, principal, 'job.pending', h.job.departmentKey, h.job.id, { title: h.job.title, changes: [`Sent for approval (${label}): ${h.kind === 'book' ? 'book' : 'move to'} ${scheduleText(h.schedule)}${assignee ? `, ${assignee}` : ''}`, `Reason: ${reason}`] })
    return json({ pending: { requestId: outcome.requestId, label, message: outcome.message || `Sent for approval as ${label}. The board keeps the current schedule until it is approved.` }, job: h.before && !h.before.request ? h.before : null }, 202)
  }
  return json({ error: outcome.message, ...(outcome.kind === 'refused' ? { refused: true } : {}) }, outcome.kind === 'refused' ? 409 : 503)
}

/** An email to calendar@ (Work Orders checked the sender and found the job and the crew): the same save as the board's form. */
export type EmailAsk = { eventId: string | null; by: { email: string; name: string }; acculynxId: string; title: string; location: string; service: string; assignee: string; notes: string; reason: string; date: string; lastDate: string; time: number | null; minutes: number }
export type EmailAnswer = { requestId: string; label: string } | { error: string }
/** What the email adds goes first; what was there stays below it, as far as it fits. */
const withNote = (kept: string, added: string) => `${added}${kept ? `\n\nBefore: ${kept}` : ''}`.slice(0, 4000)
/** Always a request, never a write: an inspection waits for approval here too, because an email has no signed-in person. */
export async function askFromEmail(env: Env, ctx: ExecutionContext, deps: EventDeps, a: EmailAsk): Promise<EmailAnswer> {
  if (!approvalOn(env)) return { error: 'Approvals are off, so an email can\'t ask for a change.' }
  let kept = ''; let department = 'operations' // a move stays in the entry's own department (AccuLynx jobs sit in General)
  if (a.eventId !== null) {
    const row = await store.findScheduled(env, a.eventId)
    if (!row || row.status === 'Canceled' || row.acculynx_job_id !== a.acculynxId) return { error: 'The job changed on the calendar just now. Send the email again.' }
    department = row.department_key; kept = store.jobFromRow(row, timezone(env)).notes
  }
  const timing = { date: a.date, lastDate: a.lastDate, time: a.time, minutes: a.minutes }
  const body = a.eventId !== null ? { timing, reason: a.reason, ...(a.notes && !kept.includes(a.notes) ? { notes: withNote(kept, a.notes) } : {}) } : { timing, reason: a.reason, title: a.title, location: a.location, service: a.service, assignee: a.assignee, notes: a.notes, acculynxJobId: a.acculynxId, departmentKey: department }
  const principal: Principal = { kind: 'user', email: a.by.email, name: a.by.name, admin: false, roles: new Map([[department, 'operator']]) }
  const request = new Request('https://calendar.internal/api/dispatch/jobs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  let answer: { pending?: { requestId: string; label: string }; error?: string; offDay?: string }
  try { answer = await (await save(request, env, ctx, principal, deps, a.eventId, true)).json() } catch (caught) { if (caught instanceof ClientError) return { error: caught.message }; throw caught }
  return answer.pending ? { requestId: answer.pending.requestId, label: answer.pending.label } : { error: `${answer.error ?? 'The calendar did not take it. Nothing changed.'}${answer.offDay ? ' An email can\'t give that reason: enter it on the calendar.' : ''}` }
}

/** `ask`: never written directly, whatever the job is (see askFromEmail). */
async function save(request: Request, env: Env, ctx: ExecutionContext, principal: Principal, deps: EventDeps, id: string | null, ask = false) {
  const body = await deps.readJson(request); const input = parseInput(env, body); const now = new Date().toISOString(); const workspaceId = employeeWorkspace(env)
  const row = id ? await store.findScheduled(env, id) : null; const waiting = id && !row ? await store.findRequest(env, id) : null
  const from = row?.department_key ?? waiting?.department_key
  if (id && (!from || !principal.roles.has(from))) return error('Job not found.', 404)
  const before = row ? store.jobFromRow(row, timezone(env)) : waiting ? store.jobFromRequest(waiting) : null
  // Someone saved this job after the editor opened it: refuse rather than overwrite their change.
  if (before && input.baseVersion !== undefined && input.baseVersion !== before.version) return changed()
  if (!before && (!input.title || input.timing === undefined)) throw new ClientError('Add the job or customer name and a date, or leave the date blank for a request.')
  const departmentKey = input.departmentKey ?? from ?? requestedDepartment(env, body)
  if (!roleAtLeast(principal.roles.get(departmentKey), 'operator') || (from && !roleAtLeast(principal.roles.get(from), 'operator'))) return error('You can look at this department but not change it.', 403)
  if (principal.kind === 'agent' && input.timing) return error('Agents can add requests; a person picks the date.', 403)

  if (input.jobNumber) {
    // Work Orders knows the AccuLynx jobs; it needs to know which one this is before anybody can approve crew work on it.
    const found = await env.WORKORDERS?.jobByNumber?.(input.jobNumber).catch((caught: unknown) => { console.error('job_number_lookup_failed', String(caught).slice(0, 200)); return null })
    if (!found) return error('Work Orders could not be reached to look up that job number. Nothing was saved. Try again in a minute.', 503)
    if ('error' in found) return error(found.error, 409)
    input.acculynxJobId = found.acculynxId
  }

  const jobId = id ?? crypto.randomUUID(); const timing = input.timing
  const toRequest = timing === null || (timing === undefined && Boolean(waiting))
  if (toRequest && before?.fromAccuLynx) return error('This job comes from AccuLynx, so it needs a date. Set it to Canceled to free the slot.', 409)
  if (!id && toRequest && (body as Record<string, unknown>).allowDuplicate !== true) {
    const twin = await store.sameCustomer(env, [...principal.roles.keys()], nameKey(input.title!), streetKey(input.location ?? ''))
    if (twin) return json({ error: `Looks like ${forViewer(principal)(twin).title} is already here (${twin.request ? 'waiting for a date' : whenText(twin)}).`, duplicate: twin.id }, 409)
  }
  const closeout = applyCloseout(before?.closeout ?? {}, input.closeout, principal, [departmentKey, from ?? departmentKey], now) // where it is and where it goes: moving a job is no way around its manager
  const notes = input.notes ?? before?.notes ?? ''; const assignee = input.assignee ?? before?.assignee ?? ''; const asked = input.status ?? before?.status ?? 'Scheduled'
  const status = toRequest && asked !== 'Canceled' ? 'Scheduled' : asked // a job without a date cannot be confirmed or under way
  const job: store.Saved = {
    id: jobId, departmentKey, title: input.title ?? before!.title, location: input.location ?? before?.location ?? '', description: before?.fromAccuLynx ? row!.description : notes, notes,
    service: input.service ?? (row ? row.service as Service | null : before?.service ?? 'Inspection'), status, urgent: input.urgent ?? before?.urgent ?? false, closeout: closeout.next, minutes: timing?.minutes || input.minutes || (before?.minutes || 60),
    // An untouched assignee keeps following the AccuLynx calendar it came from.
    assignee: row && row.own_assignee === null && assignee === row.assignee ? null : assignee,
    acculynxJobId: input.acculynxJobId !== undefined ? input.acculynxJobId : before?.acculynxJobId ?? null, materialCheck: before?.materialCheck ?? null,
  }
  if (!id) await deps.ensureWorkspace(env, workspaceId, brandName(env), 'crm')

  /** The job as somebody saved it meanwhile, with only what this person changed on top: the screen sends every field, also the ones left alone. */
  let base = before
  const onTop = (latest: store.ScheduleRow): store.Saved => {
    const now_ = store.jobFromRow(latest, timezone(env)); base = now_
    const plain = (value: unknown) => (typeof value === 'string' ? value.replace(/\r\n?/gu, '\n') : value) // a form sends its line breaks its own way
    const mine = <K extends 'title' | 'location' | 'notes' | 'service' | 'urgent' | 'departmentKey' | 'acculynxJobId' | 'assignee'>(key: K) => input[key] !== undefined && plain(input[key]) !== plain(before![key])
    const ticks = Object.fromEntries(Object.entries(input.closeout ?? {}).filter(([key, value]) => value !== Boolean((before!.closeout as Record<string, unknown>)[key])))
    // The job may have moved to a department where this person is no manager: that tick is left out, the cancel still goes through.
    for (const step of CLOSEOUT) if (step.lead && !roleAtLeast(principal.roles.get(now_.departmentKey), 'manager')) delete ticks[step.key]
    const kept = mine('notes') ? input.notes! : now_.notes
    return {
      ...job, title: mine('title') ? input.title! : now_.title, location: mine('location') ? input.location! : now_.location, notes: kept, description: now_.fromAccuLynx ? latest.description : kept,
      service: mine('service') ? input.service! : latest.service as Service | null, urgent: mine('urgent') ? input.urgent! : now_.urgent, departmentKey: mine('departmentKey') ? input.departmentKey! : now_.departmentKey,
      acculynxJobId: mine('acculynxJobId') ? input.acculynxJobId! : now_.acculynxJobId ?? null, assignee: mine('assignee') ? job.assignee : latest.own_assignee, materialCheck: now_.materialCheck ?? null,
      closeout: applyCloseout(now_.closeout, ticks, principal, [now_.departmentKey], now).next, minutes: timing?.minutes || (input.minutes && input.minutes !== before!.minutes ? input.minutes : now_.minutes),
    }
  }
  let ok: boolean; const gates: string[] = []; let logged = false // a cancel Work Orders already wrote down and acted on
  const wasProduction = approvalOn(env) && before !== null && await productionOf(env, before, row?.description ?? '')
  const isNowProduction = approvalOn(env) && await productionOf(env, { departmentKey: job.departmentKey, service: afterService(job), serviceGuessed: job.service === null, acculynxJobId: job.acculynxJobId, assignee: job.assignee ?? before?.assignee ?? '' }, job.description)
  const gated = ask || wasProduction || isNowProduction
  // "Inspection" on a tear-off would skip the approval and the material check. An email goes for approval anyway, but not for the check.
  if (approvalOn(env) && !wasProduction && !isNowProduction && !toRequest && ['Scheduled', 'Confirmed'].includes(status) && job.service && ['Installation', 'Repair'].includes(guessService(job.title)) && !/\b(?:inspect\w*|estimates?|quotes?|bids?|check|walk)\b/iu.test(job.title) && await productionCrew(env, 'Installation', assignee))
    return error(`"${job.title}" for ${assignee} sounds like crew work, but the service says ${job.service}. Choose Installation or Repair so it goes for approval. If it really is an inspection, put the word inspection in the name.`, 409)
  if (toRequest) {
    // Taking a production job off the schedule frees its crew: a cancel, logged in Work Orders, then applied.
    if (gated && row && before!.status !== 'Canceled') { const held = await hold(env, principal, { kind: 'cancel', before, job, schedule: scheduleOf(before!), source: input.source, reason: input.reason, eventId: row.id, gates }, now); if (held) return held; logged = true }
    ok = await store.saveRequest(env, job, now, row ?? undefined, waiting)
    if (!ok && logged) ok = await onLatest(env, jobId, (latest) => store.saveRequest(env, onTop(latest), now, latest))
    if (ok && row) await clearForCanceled(env, jobId, now) // off the schedule: nothing still waiting may put it back
  } else {
    const picked = !timing ? null : timing.time === null ? store.allDaySlot(env, timing.date, timing.days) : store.slotFor(env, timing.date, timing.time, timing.minutes)
    const slot = picked && row && before!.allDay === Boolean(picked.allDay) && picked.startTs === row.start_ts && picked.endTs === row.end_ts ? null : picked
    // A new date (or a restored job) on a weekend or federal holiday needs a reason; so does the material for an install or repair.
    const dated = timing && status !== 'Canceled' && (slot !== null || before?.status === 'Canceled' || !row) ? timing.date : null
    const off = dated ? Array.from({ length: timing!.days }, (_, i) => addDaysIso(dated, i)).find((date) => offDayReason(date)) : undefined; const offDay = off ? offDayReason(off) : null
    // The days of crew work are Work Orders' rule. For a repair its answer takes the place of the weekend question; no answer = the question is asked as for any job.
    const on = dated ? { date: dated, days: timing!.days } : !timing && row && status !== 'Canceled' && assigneeKey(assignee) !== assigneeKey(before!.assignee) ? scheduleOf(before!)
      : !timing && row && status !== 'Canceled' && before?.status === 'Canceled' ? scheduleOf(before) : null // a new crew is a new day for that crew; a restored job takes its old day again
    const service = afterService(job); const rule = gated && on && (service === 'Repair' || (service === 'Installation' && assignee)) ? await repairDays(env, { service, acculynxId: job.acculynxJobId ?? null, crew: assignee, date: on.date, days: on.days, reason: input.offDay ?? null, from: before && !before.request && before.status !== 'Canceled' ? before.date : null }) : null
    const repair = service === 'Repair' ? rule : null
    if (rule?.ok === false) return json({ error: rule.message, ...(rule.reason ? { offDay: 'outside the normal days' } : {}) }, 409)
    const share = rule?.ok ? store.shareOf(env, rule.repairsPerDay, service, job.acculynxJobId, Array.from({ length: on!.days }, (_, i) => addDaysIso(on!.date, i))) : undefined
    if (!repair && offDay && !input.offDay) return json({ error: `${shortDate(off!)} is ${/^(Satur|Sun)day$/u.test(offDay) ? 'a ' : ''}${offDay}. ${timing!.days > 1 ? 'If the crew is off that day, end this entry before it and add a second one after it. If they work it, say why.' : 'Pick a working day, or give a reason to work that day.'}`, offDay }, 409)
    if (rule ? input.offDay : offDay) gates.push(`Off-day override (${offDay ?? 'outside the normal days'}): ${input.offDay}`)
    const material: MaterialCheck | null = dated && job.acculynxJobId && needsMaterialCheck(job.service) ? await checkMaterial(env, job.acculynxJobId, dated, before?.assignee && job.assignee && job.assignee !== before.assignee ? undefined : { from: before?.date ?? null, ...(before?.date ? { fromDays: scheduleOf(before).days } : {}), ...(timing!.days > 1 ? { days: timing!.days } : {}), crew: job.assignee || before?.assignee || null }) : null
    if (material?.state === 'blocked') return json({ error: material.note, reasons: material.reasons, earliest: material.earliest }, 409)
    if (material) { job.materialCheck = material.state; gates.push(material.note) }
    if (before?.status === 'Confirmed' && status === 'Confirmed' && slot !== null) job.status = 'Scheduled' // the customer's yes was to the old day
    const held = slot ?? (row ? { startTs: row.start_ts, endTs: row.end_ts, allDay: row.is_all_day === 1 } : null)
    // Old back-to-back bookings stay editable: only a new time, a new person or a restored job has to find room.
    const needsRoom = status !== 'Canceled' && (slot !== null || assignee !== before?.assignee || before?.status === 'Canceled')
    const shared = needsRoom && held && assignee ? await sharedOf(env, assignee, service, job.acculynxJobId, share?.limit) : undefined; if (shared === null) return error(PEOPLE_UNREAD, 503)
    if (shared?.driver) return error(shared.driver, 409)
    if (shared) { const tentative = await heldVisit(env, assignee, service, job.acculynxJobId, visitDays(timing ?? scheduleOf(before!))); if (tentative) return error(tentative, 409) }
    const free = store.both(store.slotFree(env, jobId, assignee, needsRoom ? held : null, share, shared ?? undefined), waiting ? store.requestUnchanged(env, waiting) : store.ALWAYS)
    if (gated) {
      const kind = status === 'Canceled' ? (row && before!.status !== 'Canceled' ? 'cancel' : null) : !row || before!.status === 'Canceled' ? 'book' : 'move'
      // Any change that touches the schedule or what makes the job production (crew, service, department, AccuLynx link),
      // or that turns it from production into not, is a change Work Orders approves.
      const moves = kind === 'move' && (slot !== null || assigneeKey(assignee) !== assigneeKey(before!.assignee) || (job.service ?? before!.service) !== before!.service || departmentKey !== before!.departmentKey
        || (job.acculynxJobId ?? null) !== (before!.acculynxJobId ?? null) || wasProduction !== isNowProduction)
      if (kind === 'cancel' || kind === 'book' || moves) {
        // A crew clash is answered now; Work Orders only sees changes that could be applied.
        if (kind !== 'cancel' && needsRoom && held && assignee) { const clash = await store.clashMessage(env, jobId, assignee, held, (key) => roleAtLeast(principal.roles.get(key), 'operator'), share, shared ?? undefined); if (clash) return error(clash, 409) }
        const schedule = timing && kind !== 'cancel' ? { date: timing.date, days: timing.days, time: timing.time, minutes: timing.minutes } : scheduleOf(before!)
        const answer = await hold(env, principal, { kind: kind!, before, job, schedule, source: input.source, reason: input.reason, eventId: row?.id ?? null, gates, offDay: offDay || rule ? input.offDay ?? null : null }, now); if (answer) return answer; logged = kind === 'cancel'
      }
    }
    if (ask) return error('It is already on the calendar for that day and time, so there is nothing to change.', 409)
    ok = row ? await store.updateEvent(env, row, job, slot, free, now) : await store.createEvent(env, job, slot!, free, now)
    if (!ok && logged) ok = await onLatest(env, jobId, (latest) => store.updateEvent(env, latest, onTop(latest), slot, free, now))
    if (!ok && needsRoom && held && assignee) { const clash = await store.clashMessage(env, jobId, assignee, held, (key) => roleAtLeast(principal.roles.get(key), 'operator'), share, shared ?? undefined); if (clash) return error(clash, 409) }
  }
  if (!ok) return changed()
  if (row && status === 'Canceled' && before!.status !== 'Canceled') await clearForCanceled(env, jobId, now)
  const after = await readJob(env, jobId)
  const changes = [...(before ? [...describe(base ?? before, after), ...closeout.notes] : [after.request ? 'New request' : `Booked for ${whenText(after)}`, ...(after.assignee ? [`Assigned to ${after.assignee}`] : []), ...(after.urgent ? ['Urgent'] : [])]), ...gates]
  if (changes.length) await audit(env, principal, before ? 'job.updated' : 'job.created', departmentKey, jobId, { title: after.title, changes })
  ctx.waitUntil(deps.drainWebhookOutbox(env)); return json({ job: after }, id ? 200 : 201)
}

async function remove(url: URL, env: Env, ctx: ExecutionContext, principal: Principal, deps: EventDeps, id: string) {
  const row = await store.findScheduled(env, id); const waiting = row ? null : await store.findRequest(env, id); const department = row?.department_key ?? waiting?.department_key
  if (!department || !principal.roles.has(department)) return error('Job not found.', 404)
  if (!roleAtLeast(principal.roles.get(department), 'operator')) return error('You can look at this department but not change it.', 403)
  if (row && store.isAccuLynx(row.description)) return error('This job comes from AccuLynx and would come back. Set it to Canceled instead.', 409)
  if (id.startsWith('mail-')) return error('This day was booked by email. Set it to Canceled, or email calendar@ to cancel the whole booking.', 409)
  const before = row ? store.jobFromRow(row, timezone(env)) : store.jobFromRequest(waiting!)
  const version = url.searchParams.get('version'); if (version !== null && version !== before.version) return changed()
  let logged = false
  // Deleting a booked production job is a cancel: logged in Work Orders first, then applied (never held).
  if (row && approvalOn(env) && before.status !== 'Canceled' && await productionOf(env, before, row.description)) {
    const reason = (url.searchParams.get('reason') ?? '').trim().slice(0, 300); const saved: store.Saved = { id, departmentKey: row.department_key, title: row.title, location: row.location, description: row.description, notes: before.notes, service: before.service, assignee: row.assignee, status: 'Canceled', urgent: before.urgent, closeout: before.closeout, minutes: before.minutes, acculynxJobId: row.acculynx_job_id }
    const held = await hold(env, principal, { kind: 'cancel', before, job: saved, schedule: scheduleOf(before), source: 'board', reason, eventId: id, gates: [] }, new Date().toISOString()); if (held) return held; logged = true
  }
  const removedAt = new Date().toISOString(); let gone = await store.removeJob(env, row ? { row } : { request: waiting! }, removedAt)
  if (!gone && logged) gone = await onLatest(env, id, (latest) => store.removeJob(env, { row: latest }, removedAt))
  if (!gone) return changed()
  await clearForCanceled(env, id, removedAt)
  await audit(env, principal, 'job.deleted', department, id, { title: row?.title ?? waiting!.title, changes: ['Deleted'] })
  ctx.waitUntil(deps.drainWebhookOutbox(env)); return new Response(null, { status: 204 })
}

/** Limited (viewer) staff never see amounts: prices, costs, contract totals, margins, percentages. */
const redactJob = (job: Job): Job => ({ ...job, title: redactMoney(job.title), location: redactMoney(job.location), notes: redactMoney(job.notes), details: redactMoney(job.details) })
const forViewer = (principal: Principal) => (job: Job) => (principal.roles.get(job.departmentKey) === 'viewer' ? redactJob(job) : job)

const CREW_WORK: string[] = ['Repair', 'Installation']
const askFor = (job: { service: Service; assignee: string; acculynxJobId?: string | null }): OpenDaysAsk => ({ service: job.service as OpenDaysAsk['service'], crew: job.assignee, acculynxId: job.acculynxJobId ?? null })
const dayOf = (now: number, tz: string) => Temporal.Instant.fromEpochMilliseconds(now * 1000).toZonedDateTimeISO(tz).toPlainDate().toString()
/** How many days of the crew's work to read: up to the last day Work Orders named, else the usual two weeks. */
const searchSpan = (allowed: string[] | null, now: number) => (allowed?.length ? Math.min(90, Math.max(SEARCH_DAYS, Math.ceil((Date.parse(`${[...allowed].sort().at(-1)}T23:59:59Z`) / 1000 - now) / 86400))) : SEARCH_DAYS)
async function board(url: URL, env: Env, principal: Principal) {
  const from = url.searchParams.get('from') ?? ''; const to = url.searchParams.get('to') ?? ''
  if (!DATE.test(from) || !DATE.test(to) || from > to) throw new ClientError('Pick a valid date range.')
  const tz = timezone(env); const epoch = (date: string) => Temporal.PlainDate.from(date).toZonedDateTime({ timeZone: tz }).epochMilliseconds / 1000
  const until = epoch(Temporal.PlainDate.from(to).add({ days: 1 }).toString()); if (until - epoch(from) > 62 * 86400) throw new ClientError('Pick a range under two months.')
  const departments = [...principal.roles.keys()]
  const [rows, waiting, crews] = await Promise.all([store.scheduleBetween(env, departments, epoch(from), until), store.openRequests(env, departments), store.assignees(env)])
  if (rows.length > store.SCHEDULE_LIMIT) return error('Too many jobs to display. Select a shorter date range.', 422)
  const requests = waiting.map(store.jobFromRequest); const now = Math.floor(Date.now() / 1000); const busy = new Map<string, Promise<Busy[]>>()
  const placed = requests.filter((job) => job.assignee); const crewWork = placed.filter((job) => CREW_WORK.includes(job.service)); const days = await openDays(env, crewWork.map(askFor), dayOf(now, tz))
  for (const job of placed) {
    const allowed = days[crewWork.indexOf(job)] ?? null; const beside = allowed && job.service === 'Repair' ? job.acculynxJobId ?? null : null; const span = searchSpan(allowed, now)
    const key = JSON.stringify([assigneeKey(job.assignee), beside, span]); if (!busy.has(key)) busy.set(key, store.busyTimes(env, job.assignee, now, span, beside))
    job.opening = nextOpening(await busy.get(key)!, job.minutes, now, tz, allowed)
  }
  const shown = forViewer(principal)
  // Proposals waiting in Work Orders: a badge on the live job, and a dashed "proposed" card where it would go.
  const { pending, withPending } = await proposalsFor(env, principal)
  const missing = approvalOn(env) ? [...await missedByLastSync(env), ...await crewDifferences(env)].filter((entry) => !entry.departmentKey || principal.roles.has(entry.departmentKey)).map((entry) => (principal.roles.get(entry.departmentKey) === 'viewer' ? { ...entry, title: redactMoney(entry.title) } : entry)) : []
  return json({ jobs: rows.map((row) => withPending(shown(store.jobFromRow(row, tz)))), requests: requests.map((job) => withPending(shown(job))), crews, ...(approvalOn(env) ? { pending, missing } : {}) })
}

/** Days where this calendar and the Crew app do not show the same jobs, as Work Orders last compared them. Nothing is moved from here. */
async function crewDifferences(env: Env) {
  try {
    const found = await env.WORKORDERS?.crewDifferences?.(); if (!found || !Array.isArray(found.days)) return []
    const old = found.checkedAt !== null && Date.now() - found.checkedAt > 2 * 3_600_000
    const lines = found.days.slice(0, 12).map((day) => `${shortDate(day.date)}: ${String(day.text).slice(0, 200)}`)
    return [...(lines.length ? [syncNote(`This calendar and the Crew app do not match: ${lines.join('; ')}${found.days.length > lines.length ? `; and ${found.days.length - lines.length} more` : ''}. The office has a task to correct it.`, 'operations')] : []),
      ...(old ? [syncNote('This calendar and the Crew app were not compared in the last two hours, so a difference may not show here.', 'operations')] : [])]
  } catch (caught) { if (!notThere(caught)) console.error('crew_differences_failed', String(caught).slice(0, 200)); return [] }
}

async function proposalsFor(env: Env, principal: Principal) {
  const pending = approvalOn(env) ? (await openProposals(env, (key) => principal.roles.has(key))).map((view) => (principal.roles.get(view.departmentKey) === 'viewer' ? { ...view, title: redactMoney(view.title), reason: redactMoney(view.reason) } : view)) : []
  return { pending, withPending: (job: Job): Job => { const mine = pending.filter((view) => view.eventId === job.id); return mine.length ? { ...job, pending: mine } : job } }
}

/** Any date, canceled jobs and requests too: the board itself only has the days on screen. */
const FOUND_MAX = 40
async function search(url: URL, env: Env, principal: Principal) {
  const words = (url.searchParams.get('q') ?? '').slice(0, 100).split(/\s+/u).filter(Boolean).slice(0, 8); if (!words.length) throw new ClientError('Type a name, a street or a city.')
  const jobs = await store.searchJobs(env, [...principal.roles.keys()], words, forViewer(principal), FOUND_MAX + 1); const { withPending } = await proposalsFor(env, principal); return json({ jobs: jobs.slice(0, FOUND_MAX).map(withPending), more: jobs.length > FOUND_MAX })
}

async function opening(url: URL, env: Env) {
  const assignee = (url.searchParams.get('assignee') ?? '').trim(); if (!assignee || assignee.length > 120) throw new ClientError('Pick who is going first.')
  const minutes = wholeMinutes(Number(url.searchParams.get('minutes'))); const now = Math.floor(Date.now() / 1000); const tz = timezone(env); const service = url.searchParams.get('service') ?? ''; const acculynxJobId = url.searchParams.get('job')?.slice(0, 80) || null
  const [allowed] = CREW_WORK.includes(service) ? await openDays(env, [askFor({ service: service as Service, assignee, acculynxJobId })], dayOf(now, tz)) : [null]
  const found: Opening | null = nextOpening(await store.busyTimes(env, assignee, now, searchSpan(allowed, now), allowed && service === 'Repair' ? acculynxJobId : null), minutes, now, tz, allowed)
  return json({ opening: found, ...(allowed ? { crewDays: true } : {}) })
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
  if (path === '/search' && method === 'GET') return search(url, env, principal)
  if (path === '/opening' && method === 'GET') return opening(url, env)
  if (path === '/activity' && method === 'GET') return activity(env, principal)
  if (path === '/systems' && method === 'GET') return systems(env)
  if (path === '/draft' && method === 'POST') return draft(request, env, principal, deps)
  const id = path.match(/^\/jobs\/(.+)$/u)?.[1]
  if (id && ID.test(id) && method === 'PUT') return save(request, env, ctx, principal, deps, id)
  if (id && ID.test(id) && method === 'DELETE') return remove(url, env, ctx, principal, deps, id)
  return error('Route not found.', 404)
}
