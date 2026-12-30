/// <reference types="@cloudflare/workers-types" />
import { WorkerEntrypoint } from 'cloudflare:workers'
import { toZoned } from './event-time'
import { addChatRequest, type ChatRequest } from './dispatch/chat-intake'
import { scheduleForDays, bookFromEmail, cancelFromEmail, jobDays, takeOff, type EmailBooking } from './dispatch/email-booking'
import { crmDelete, crmPut, type CrmResult } from './dispatch/crm-guard'
import { applyApprovedChange, clearPending, reconcilePending, type ApprovedChange } from './dispatch/approved'
import { retryUnloggedCancels } from './dispatch/approval'
import { adminPasswordLogin, adminPasswordLogout, adminPasswordSession } from './admin-password'
import { bearerToken, principalFromHub, resolvePrincipal, type Principal } from './auth'
import { brandAsset, WCPR_RED, wcprHead, wcprIcon, wcprLogo } from './brand'
import { EVENT_WRITE_PATH, dispatchBoard, handleAdmin, handleEmployeeApi, type EventDeps } from './departments'
import { hubConfigured, hubDeniedPage, hubFixUrl, hubHome, hubIdentity, hubLoginRedirect, hubRequired, pendingReturn } from './hub'
import { isMessageKey, t, type Locale } from './i18n'
import { changedMeanwhile, outdated, sameCopy } from './same-copy'
import { deletedHere } from './tombstone'
import { brandName, crmHost, employeeMode, employeeWorkspace, isDefaultTenant, locale, serviceName, timezone, wcprKit, type Env } from './tenant'
import { EVENT_ORDER, eventPage, pageOf } from './event-pages'
import { pruneRequestLog } from './request-log'
import { ClientError, encoder, equalBytes, error, hex, hmacBytes, json, requireSameOrigin, sha256 } from './util'

import { askFromEmail, type EmailAsk } from './dispatch/api'
import { proposalCard } from './dispatch/repair-cards'
import { ACCULYNX_SYNC_CRON, catchUp, runAccuLynxSync, syncStatus } from './acculynx-sync'
export type { Env }

type EventInput = { title: string; start: string; end: string; isAllDay?: boolean; calendarId?: string; description?: string; location?: string }
type EventRow = Record<string, unknown>
const SIGNATURE_WINDOW_MS = 5 * 60 * 1000
function validWorkspaceId(value: string | null): value is string { return Boolean(value && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(value)) }
function validEventId(value: string) { return /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,191}$/u.test(value) }

// Password-mode (MiPolitico) administrators: hub Owner/Manager/Staff, or the shared password until HUB_REQUIRED=true.
async function isAdmin(request: Request, env: Env) { const hub = await hubIdentity(request, env); if (hub.status === 'ok' && hub.user.level <= 3) return true; return !hubRequired(env) && adminPasswordSession(request, env) }
async function readJson(request: Request, lang: Locale = 'es') { const type = request.headers.get('content-type') || ''; if (!type.toLowerCase().startsWith('application/json')) throw new ClientError(t(lang, 'mustBeJson')); return request.json() }

function validateEvent(value: unknown, lang: Locale = 'es'): EventInput {
  const invalid = (key: Parameters<typeof t>[1]) => new ClientError(t(lang, key))
  if (!value || typeof value !== 'object') throw invalid('invalidEvent')
  const body = value as Record<string, unknown>; const title = typeof body.title === 'string' ? body.title.trim() : ''; const start = typeof body.start === 'string' ? body.start : ''; const end = typeof body.end === 'string' ? body.end : ''; const calendarId = typeof body.calendarId === 'string' ? body.calendarId : 'public'; const isAllDay = body.isAllDay === true; const description = typeof body.description === 'string' ? body.description.trim() : ''; const location = typeof body.location === 'string' ? body.location.trim() : ''
  if (!title || title.length > 200) throw invalid('invalidTitle')
  if (!start || !end || start >= end) throw invalid('invalidRange')
  if (!['public', 'team', 'private'].includes(calendarId)) throw invalid('invalidCategory')
  if (description.length > 4000 || location.length > 300) throw invalid('tooLong')
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/u; const zoned = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?\[[A-Za-z_]+(?:\/[A-Za-z0-9_+\-]+)+\]$/u; const instant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/u
  if (isAllDay ? !(dateOnly.test(start) && dateOnly.test(end)) : !((zoned.test(start) || instant.test(start)) && (zoned.test(end) || instant.test(end)))) throw invalid('invalidDate')
  if (![start, end].every(realTime)) throw invalid('invalidDate') // "2027-02-31" would break every page that shows that week
  const at = (value: string) => (/(?:Z|[+-]\d{2}:\d{2})(?:\[|$)/u.test(value) ? Date.parse(value.replace(/\[.*$/u, '')) : NaN)
  if (!isAllDay && at(start) >= at(end)) throw invalid('invalidRange')
  return { title, start, end, isAllDay, calendarId, description, location }
}
/** A day, an hour and a time zone that exist. */
function realTime(value: string) {
  const [year, month, day] = value.slice(0, 10).split('-').map(Number); const date = new Date(Date.UTC(year, month - 1, day)); if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return false
  const [hour = 0, minute = 0, second = 0] = value.slice(11, 19).split(/[:.Z+[-]/u).map(Number); if (hour > 23 || minute > 59 || second > 59) return false
  const zone = /\[(.+)\]$/u.exec(value)?.[1]; if (zone) try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); toZoned(value, zone) } catch { return false } // also an offset that is not that zone's, or an hour the clock change skips
  return true
}

function eventFromRow(row: EventRow, withDepartment = false) { return { id: row.id, workspaceId: row.workspace_id, ...(withDepartment ? { departmentKey: row.department_key } : {}), title: row.title, start: row.start_at, end: row.end_at, isAllDay: row.is_all_day === 1, calendarId: row.calendar_id, description: row.description, location: row.location, source: row.source, revision: row.revision, createdAt: row.created_at, updatedAt: row.updated_at } }
function workspaceForRequest(request: Request, admin: boolean) { const requested = new URL(request.url).searchParams.get('workspace'); return admin && validWorkspaceId(requested) ? requested : 'public' }
async function ensureWorkspace(env: Env, workspaceId: string, name = workspaceId, source: 'local' | 'crm' = 'crm') { const now = new Date().toISOString(); await env.CALENDAR_DB.prepare(`INSERT INTO calendar_workspaces (id,name,source,created_at,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,source=excluded.source,updated_at=excluded.updated_at`).bind(workspaceId, name.slice(0, 160), source, now, now).run() }

async function listEvents(request: Request, env: Env) {
  const url = new URL(request.url); const admin = await isAdmin(request, env); const workspaceId = workspaceForRequest(request, admin); const from = url.searchParams.get('from'); const to = url.searchParams.get('to'); let statement = 'SELECT * FROM calendar_events WHERE workspace_id = ?'; const values: string[] = [workspaceId]
  if (!admin) statement += " AND calendar_id = 'public'"
  if (from && to) { statement += ' AND end_at >= ? AND start_at <= ?'; values.push(from, to) }
  const after = eventPage(url.searchParams.get('after')); if (!after) return error(t(locale(env), 'invalidRange'), 400)
  const { rows, next } = pageOf((await env.CALENDAR_DB.prepare(`${statement}${after.sql}${EVENT_ORDER}`).bind(...values, ...after.values).all<EventRow>()).results); return json({ workspaceId, next, events: rows.map((row) => eventFromRow(row)) })
}

/** `when`: the CRM hears of a change only if the change itself was written. */
function outboxStatement(env: Env, workspaceId: string, eventId: string, eventType: string, payload: unknown, now: string, when = { sql: '1=1', values: [] as unknown[] }) { return env.CALENDAR_DB.prepare(`INSERT INTO calendar_webhook_outbox (id,workspace_id,event_id,event_type,payload_json,status,attempts,next_attempt_at,created_at,updated_at) SELECT ?,?,?,?,?,'pending',0,?,?,? WHERE ${when.sql}`).bind(crypto.randomUUID(), workspaceId, eventId, eventType, JSON.stringify(payload), now, now, now, ...when.values) }

async function createEvent(request: Request, env: Env, ctx: ExecutionContext) {
  const input = validateEvent(await readJson(request)); const workspaceId = workspaceForRequest(request, true); const id = crypto.randomUUID(); const now = new Date().toISOString(); const event = { id, workspaceId, ...input, source: 'calendar', revision: 1, createdAt: now, updatedAt: now }
  await ensureWorkspace(env, workspaceId, workspaceId, workspaceId === 'public' ? 'local' : 'crm')
  await env.CALENDAR_DB.batch([env.CALENDAR_DB.prepare(`INSERT INTO calendar_events (workspace_id,id,title,start_at,end_at,is_all_day,calendar_id,description,location,source,revision,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,'calendar',1,?,?)`).bind(workspaceId, id, input.title, input.start, input.end, input.isAllDay ? 1 : 0, input.calendarId, input.description, input.location, now, now), outboxStatement(env, workspaceId, id, 'calendar.event.created', { event }, now)])
  ctx.waitUntil(drainWebhookOutbox(env)); return json({ event }, 201)
}

async function updateEvent(request: Request, env: Env, id: string, ctx: ExecutionContext) {
  const body = await readJson(request); const input = validateEvent(body); const workspaceId = workspaceForRequest(request, true); const existing = await env.CALENDAR_DB.prepare('SELECT revision FROM calendar_events WHERE workspace_id=? AND id=?').bind(workspaceId, id).first<{ revision: number }>(); if (!existing) return error('Evento no encontrado.', 404)
  if (outdated((body as { revision?: unknown }).revision, existing.revision)) return changedMeanwhile(env)
  const revision = Number(existing.revision) + 1; const now = new Date().toISOString(); const event = { id, workspaceId, ...input, source: 'calendar', revision, updatedAt: now }
  const results = await env.CALENDAR_DB.batch([outboxStatement(env, workspaceId, id, 'calendar.event.updated', { event }, now, sameCopy(workspaceId, id, existing.revision)), env.CALENDAR_DB.prepare(`UPDATE calendar_events SET title=?,start_at=?,end_at=?,is_all_day=?,calendar_id=?,description=?,location=?,source='calendar',revision=?,updated_at=? WHERE workspace_id=? AND id=? AND revision=?`).bind(input.title, input.start, input.end, input.isAllDay ? 1 : 0, input.calendarId, input.description, input.location, revision, now, workspaceId, id, existing.revision)])
  if (!Number(results[0].meta.changes)) return changedMeanwhile(env)
  ctx.waitUntil(drainWebhookOutbox(env)); const row = await env.CALENDAR_DB.prepare('SELECT * FROM calendar_events WHERE workspace_id=? AND id=?').bind(workspaceId, id).first(); return json({ event: eventFromRow(row as EventRow) })
}

async function deleteEvent(env: Env, workspaceId: string, id: string, ctx: ExecutionContext, seen: string | null) {
  const existing = await env.CALENDAR_DB.prepare('SELECT revision FROM calendar_events WHERE workspace_id=? AND id=?').bind(workspaceId, id).first<{ revision: number }>(); if (!existing) return error('Evento no encontrado.', 404)
  if (outdated(seen, existing.revision)) return changedMeanwhile(env)
  const now = new Date().toISOString(); const payload = { event: { id, workspaceId, revision: Number(existing.revision) + 1, updatedAt: now } }
  const results = await env.CALENDAR_DB.batch([outboxStatement(env, workspaceId, id, 'calendar.event.deleted', payload, now, sameCopy(workspaceId, id, existing.revision)), env.CALENDAR_DB.prepare('DELETE FROM calendar_events WHERE workspace_id=? AND id=? AND revision=?').bind(workspaceId, id, existing.revision)])
  if (!Number(results[0].meta.changes)) return changedMeanwhile(env)
  ctx.waitUntil(drainWebhookOutbox(env)); return new Response(null, { status: 204 })
}

export async function verifyServiceRequest(request: Request, env: Pick<Env, 'CALENDAR_SYNC_SECRET'>, rawBody: string) {
  if (!env.CALENDAR_SYNC_SECRET || env.CALENDAR_SYNC_SECRET.length < 32) return false
  const timestamp = request.headers.get('x-calendar-timestamp') || ''; const signature = request.headers.get('x-calendar-signature') || ''
  if (!/^\d{13}$/u.test(timestamp) || !/^[a-f0-9]{64}$/u.test(signature) || Math.abs(Date.now() - Number(timestamp)) > SIGNATURE_WINDOW_MS) return false
  const url = new URL(request.url); const canonical = `${timestamp}.${request.method}.${url.pathname}.${await sha256(rawBody)}`; const expected = hex(await hmacBytes(canonical, env.CALENDAR_SYNC_SECRET)); return equalBytes(encoder.encode(signature), encoder.encode(expected))
}

async function handleInternalApi(request: Request, env: Env) {
  const url = new URL(request.url); const match = url.pathname.match(/^\/api\/internal\/v1\/workspaces\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})\/events(?:\/([A-Za-z0-9][A-Za-z0-9_.:@-]{0,191}))?$/u); if (!match) return error('Ruta no encontrada.', 404)
  const rawBody = request.method === 'GET' ? '' : await request.text(); if (!(await verifyServiceRequest(request, env, rawBody))) return error('Firma de servicio inválida.', 401)
  const workspaceId = match[1]; const eventId = match[2]; const requestId = request.headers.get('x-calendar-request-id') || ''
  // An employee-mode calendar serves exactly one CRM workspace; anything else is another tenant's data.
  if (employeeMode(env) && workspaceId !== employeeWorkspace(env)) return error('Ruta no encontrada.', 404)
  if (request.method !== 'GET' && !/^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/u.test(requestId)) return error('Identificador de solicitud inválido.', 400)
  if (request.method !== 'GET') { const replay = await env.CALENDAR_DB.prepare('SELECT response_status as status,response_json as body FROM calendar_service_requests WHERE request_id=? AND workspace_id=?').bind(requestId, workspaceId).first<{ status: number; body: string | null }>(); if (replay) return new Response(replay.body, { status: replay.status, headers: replay.body ? { 'content-type': 'application/json; charset=utf-8' } : {} }) }
  if (request.method === 'GET' && !eventId) {
    const after = eventPage(url.searchParams.get('after')); if (!after) return error('Ruta no encontrada.', 400)
    const { rows, next } = pageOf((await env.CALENDAR_DB.prepare(`SELECT * FROM calendar_events WHERE workspace_id=?${after.sql}${EVENT_ORDER}`).bind(workspaceId, ...after.values).all<EventRow>()).results); return json({ workspaceId, next, events: rows.map((row) => eventFromRow(row)) })
  }
  // The dispatch board guards CRM writes (revision, unsent board changes, crew clashes) and audits each one.
  const remember = async (result: CrmResult, wrap: boolean) => {
    const row = wrap && result.status === 200 ? await env.CALENDAR_DB.prepare('SELECT * FROM calendar_events WHERE workspace_id=? AND id=?').bind(workspaceId, eventId).first() : null
    const responseBody = result.status === 204 ? null : JSON.stringify(row ? { event: eventFromRow(row as EventRow), ...(result.body ?? {}) } : result.body)
    await env.CALENDAR_DB.prepare('INSERT INTO calendar_service_requests (request_id,workspace_id,method,path,response_status,response_json,received_at) VALUES (?,?,?,?,?,?,?)').bind(requestId, workspaceId, request.method, url.pathname, result.status, responseBody, new Date().toISOString()).run()
    return new Response(responseBody, { status: result.status, headers: responseBody ? { 'content-type': 'application/json; charset=utf-8' } : {} })
  }
  if (request.method === 'PUT' && eventId && validEventId(eventId)) {
    const body = JSON.parse(rawBody) as Record<string, unknown>; const input = validateEvent(body); const revision = Math.max(1, Number(body.revision ?? 1)); const now = typeof body.updatedAt === 'string' && !Number.isNaN(Date.parse(body.updatedAt)) ? body.updatedAt : new Date().toISOString()
    await ensureWorkspace(env, workspaceId, typeof body.workspaceName === 'string' ? body.workspaceName : workspaceId, 'crm')
    // Board time, not the CRM's clock: the AccuLynx sync compares it with its own last run to spot a person's edit.
    if (dispatchBoard(env)) return remember(await crmPut(env, workspaceId, eventId, input, revision, new Date().toISOString()), true)
    if (await deletedHere(env, workspaceId, eventId, revision)) return remember({ status: 200, body: { conflict: true } }, false)
    await env.CALENDAR_DB.prepare(`INSERT INTO calendar_events (workspace_id,id,title,start_at,end_at,is_all_day,calendar_id,description,location,source,revision,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,'crm',?,?,?) ON CONFLICT(workspace_id,id) DO UPDATE SET title=excluded.title,start_at=excluded.start_at,end_at=excluded.end_at,is_all_day=excluded.is_all_day,calendar_id=excluded.calendar_id,description=excluded.description,location=excluded.location,source='crm',revision=excluded.revision,updated_at=excluded.updated_at WHERE excluded.revision>=calendar_events.revision`).bind(workspaceId, eventId, input.title, input.start, input.end, input.isAllDay ? 1 : 0, input.calendarId, input.description, input.location, revision, now, now).run()
    const row = await env.CALENDAR_DB.prepare('SELECT * FROM calendar_events WHERE workspace_id=? AND id=?').bind(workspaceId, eventId).first(); const responseBody = JSON.stringify({ event: eventFromRow(row as EventRow) }); await env.CALENDAR_DB.prepare('INSERT INTO calendar_service_requests (request_id,workspace_id,method,path,response_status,response_json,received_at) VALUES (?,?,?,?,200,?,?)').bind(requestId, workspaceId, request.method, url.pathname, responseBody, new Date().toISOString()).run(); return new Response(responseBody, { headers: { 'content-type': 'application/json; charset=utf-8' } })
  }
  if (request.method === 'DELETE' && eventId && validEventId(eventId) && dispatchBoard(env)) return remember(await crmDelete(env, workspaceId, eventId, url.searchParams.get('revision'), new Date().toISOString()), false)
  if (request.method === 'DELETE' && eventId && validEventId(eventId)) { await env.CALENDAR_DB.prepare('DELETE FROM calendar_events WHERE workspace_id=? AND id=?').bind(workspaceId, eventId).run(); await env.CALENDAR_DB.prepare('INSERT INTO calendar_service_requests (request_id,workspace_id,method,path,response_status,response_json,received_at) VALUES (?,?,?,?,204,NULL,?)').bind(requestId, workspaceId, request.method, url.pathname, new Date().toISOString()).run(); return new Response(null, { status: 204 }) }
  return error('Método no permitido.', 405)
}

export async function signedWebhookRequest(env: Env, outbox: Record<string, unknown>) {
  if (!env.CRM_WEBHOOK_URL || !env.CALENDAR_SYNC_SECRET) throw new Error('crm_webhook_not_configured')
  const destination = new URL(env.CRM_WEBHOOK_URL); if (destination.protocol !== 'https:' || destination.hostname !== crmHost(env) || destination.pathname !== '/api/integrations/calendar/webhook') throw new Error('crm_webhook_destination_invalid')
  const body = JSON.stringify({ id: outbox.id, type: outbox.event_type, workspaceId: outbox.workspace_id, occurredAt: outbox.created_at, ...JSON.parse(String(outbox.payload_json)) }); const timestamp = String(Date.now()); const canonical = `${timestamp}.POST.${destination.pathname}.${await sha256(body)}`; const signature = hex(await hmacBytes(canonical, env.CALENDAR_SYNC_SECRET))
  const init: RequestInit = { method: 'POST', headers: { 'content-type': 'application/json', 'x-calendar-timestamp': timestamp, 'x-calendar-signature': signature, 'x-calendar-request-id': String(outbox.id) }, body, redirect: 'manual', signal: AbortSignal.timeout(10_000) }
  if (env.CRM_SERVICE) return env.CRM_SERVICE.fetch(new Request(`https://crm.internal${destination.pathname}`, init))
  return fetch(destination, init)
}

export async function drainWebhookOutbox(env: Env) {
  // A Worker stopped in the middle leaves its row "delivering": taken over after 15 minutes (the CRM ignores a second copy of the same id).
  const now = new Date().toISOString(); const stale = new Date(Date.now() - 15 * 60_000).toISOString(); const rows = await env.CALENDAR_DB.prepare("SELECT * FROM calendar_webhook_outbox WHERE (status IN ('pending','failed') AND next_attempt_at<=?) OR (status='delivering' AND updated_at<?) ORDER BY created_at LIMIT 10").bind(now, stale).all<Record<string, unknown>>()
  for (const row of rows.results) {
    const claimed = await env.CALENDAR_DB.prepare("UPDATE calendar_webhook_outbox SET status='delivering',attempts=attempts+1,updated_at=? WHERE id=? AND (status IN ('pending','failed') OR (status='delivering' AND updated_at<?))").bind(now, row.id, stale).run(); if (Number(claimed.meta.changes) !== 1) continue
    try { const response = await signedWebhookRequest(env, row); if (!response.ok) { const detail = (await response.text()).slice(0, 240); throw new Error(`crm_webhook_http_${response.status}:${detail}`) } await env.CALENDAR_DB.prepare("UPDATE calendar_webhook_outbox SET status='delivered',last_error=NULL,updated_at=? WHERE id=?").bind(new Date().toISOString(), row.id).run() }
    catch (caught) { const attempts = Number(row.attempts ?? 0) + 1; const next = new Date(Date.now() + Math.min(3600, 2 ** Math.min(attempts, 10) * 5) * 1000).toISOString(); await env.CALENDAR_DB.prepare("UPDATE calendar_webhook_outbox SET status='failed',last_error=?,next_attempt_at=?,updated_at=? WHERE id=?").bind(String(caught).slice(0, 500), next, new Date().toISOString(), row.id).run() }
  }
}

function employeeDeps(env: Env): EventDeps {
  const lang = locale(env)
  return { readJson: (request) => readJson(request, lang), validateEvent: (value) => validateEvent(value, lang), eventFromRow: (row) => eventFromRow(row, true), outboxStatement, drainWebhookOutbox, ensureWorkspace }
}

// The built index.html is the Spanish MiPolitico page. Other tenants get their brand, locale, and auth mode
// rewritten at the edge so there is no flash of the wrong language and no per-tenant build.
function tenantHtml(response: Response, env: Env) {
  const lang = locale(env); const brand = brandName(env)
  const rewriter = new HTMLRewriter()
    .on('body', { element(element) { if (hubConfigured(env)) { element.setAttribute('data-hub-url', hubHome(env)); if (hubRequired(env)) element.setAttribute('data-hub-required', 'true') } } })
  if (isDefaultTenant(env)) return rewriter.transform(response)
  rewriter
    .on('html', { element(element) { element.setAttribute('lang', lang) } })
    .on('title', { element(element) { element.setInnerContent(`${t(lang, 'brandSub')} | ${brand}`) } })
    .on('meta[name="description"]', { element(element) { element.setAttribute('content', `${t(lang, 'pageTitle', brand)}.`) } })
    .on('body', { element(element) { element.setAttribute('data-locale', lang); element.setAttribute('data-auth-mode', employeeMode(env) ? 'employee' : 'password'); element.setAttribute('data-timezone', timezone(env)); element.setAttribute('data-brand', brand) } })
    .on('.brand', { element(element) { element.setAttribute('aria-label', `${brand} ${t(lang, 'brandSub')}`) } })
    .on('.brand-mark', { element(element) { element.setInnerContent(brand.slice(0, 1).toUpperCase()) } })
    .on('.brand strong', { element(element) { element.setInnerContent(brand) } })
    .on('[data-i18n]', { element(element) { const key = element.getAttribute('data-i18n') || ''; if (isMessageKey(key)) element.setInnerContent(t(lang, key, brand)) } })
    .on('[data-i18n-aria]', { element(element) { const key = element.getAttribute('data-i18n-aria') || ''; if (isMessageKey(key)) element.setAttribute('aria-label', t(lang, key, brand)) } })
  return (wcprKit(env) ? wcprHtml(rewriter, lang) : rewriter).transform(response)
}

// WCPR chrome: kit tokens before the app CSS, kit favicon/manifest/theme color, the white horizontal logo in the dark
// header, and sprite icons on the header and dialog buttons. Registered after the i18n handlers so these win.
function wcprHtml(rewriter: HTMLRewriter, lang: Locale) {
  return rewriter
    .on('html', { element(element) { element.setAttribute('data-brand-kit', 'wcpr'); element.setAttribute('data-theme', 'light') } })
    .on('meta[name="viewport"]', { element(element) { element.after(wcprHead, { html: true }) } })
    .on('meta[name="theme-color"]', { element(element) { element.setAttribute('content', WCPR_RED) } })
    .on('.brand', { element(element) {
      element.setAttribute('class', 'brand wcpr-logo'); element.setAttribute('aria-label', `West Coast Precision Roofing ${t(lang, 'brandSub')}`)
      element.setInnerContent(wcprLogo('white'), { html: true }); element.after(`<span class="wcpr-appname">${t(lang, 'brandSub')}</span>`, { html: true })
    } })
    .on('#new-event', { element(element) { element.setInnerContent(`${wcprIcon('plus')}<span>${t(lang, 'newEvent')}</span>`, { html: true }) } })
    .on('#admin-link', { element(element) { element.setInnerContent(`${wcprIcon('settings')}<span>${t(lang, 'admin')}</span>`, { html: true }) } })
    .on('.dialog-close', { element(element) { element.setInnerContent(wcprIcon('close'), { html: true }) } })
}

// The dispatch board has its own page (dispatch.html), already written for WCPR; it only needs the kit, the timezone and the logo.
function dispatchHtml(response: Response, env: Env) {
  return new HTMLRewriter()
    .on('html', { element(element) { element.setAttribute('data-brand-kit', 'wcpr'); element.setAttribute('data-theme', 'light') } })
    .on('meta[name="viewport"]', { element(element) { element.after(wcprHead, { html: true }) } })
    .on('body', { element(element) { element.setAttribute('data-timezone', timezone(env)) } })
    .on('.wcpr-logo', { element(element) { element.setInnerContent(wcprLogo('white'), { html: true }) } })
    .transform(response)
}

async function handleApi(request: Request, env: Env, ctx: ExecutionContext) {
  const url = new URL(request.url)
  if (url.pathname.startsWith('/api/internal/')) return handleInternalApi(request, env)
  if (url.pathname === '/api/health' && request.method === 'GET') { const db = await (async () => env.CALENDAR_DB.prepare('SELECT 1 AS ok').first<{ ok: number }>())().catch((caught: unknown) => { console.error('health_database_failed', String(caught).slice(0, 300)); return null }); if (!db) return json({ ok: false, service: serviceName(env) }, 503); return json({ ok: db.ok === 1, service: serviceName(env), crmSyncConfigured: Boolean(env.CALENDAR_SYNC_SECRET && env.CRM_WEBHOOK_URL), ...(await syncStatus(env).then((status) => (status ? { acculynxSync: status } : {}))) }) }
  if (url.pathname === '/api/auth/session' && request.method === 'GET') return json({ authenticated: await isAdmin(request, env) })
  if (url.pathname === '/api/auth/login' && request.method === 'POST') { if (!requireSameOrigin(request)) return error('Origen no autorizado.', 403); if (hubRequired(env)) return error('Inicia sesión desde el hub.', 403); return adminPasswordLogin(request, env, await readJson(request) as { password?: unknown }) }
  if (url.pathname === '/api/auth/logout' && request.method === 'POST') { if (!requireSameOrigin(request)) return error('Origen no autorizado.', 403); return adminPasswordLogout(request, env) }
  if (url.pathname === '/api/workspaces' && request.method === 'GET') { if (!(await isAdmin(request, env))) return error('Autenticación requerida.', 401); const rows = await env.CALENDAR_DB.prepare('SELECT id,name,source,updated_at as updatedAt FROM calendar_workspaces ORDER BY name,id').all(); return json({ workspaces: rows.results }) }
  if (url.pathname === '/api/events' && request.method === 'GET') return listEvents(request, env)
  if (!requireSameOrigin(request)) return error('Origen no autorizado.', 403)
  if (!(await isAdmin(request, env))) return error('Autenticación requerida.', 401)
  if (url.pathname === '/api/events' && request.method === 'POST') return createEvent(request, env, ctx)
  const match = url.pathname.match(/^\/api\/events\/([A-Za-z0-9][A-Za-z0-9_.:@-]{0,191})$/u)
  if (match && request.method === 'PUT') return updateEvent(request, env, match[1], ctx)
  if (match && request.method === 'DELETE') return deleteEvent(env, workspaceForRequest(request, true), match[1], ctx, url.searchParams.get('revision'))
  return error('Ruta no encontrada.', 404)
}

const HSTS = 'max-age=63072000; includeSubDomains; preload'
function securedAsset(response: Response) { const headers = new Headers(response.headers); headers.set('x-content-type-options', 'nosniff'); headers.set('referrer-policy', 'strict-origin-when-cross-origin'); headers.set('permissions-policy', 'camera=(), microphone=(), geolocation=()'); headers.set('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"); return new Response(response.body, { status: response.status, statusText: response.statusText, headers }) }
// HTML is per-user (gated, tenant-rewritten) and must never be reused from a cache; Vite's hashed /assets/* files never change.
async function serveAsset(request: Request, env: Env) {
  // Every tenant's build carries both pages; the tenant decides which one answers, and the other is never reachable by name.
  const url = new URL(request.url); const board = wcprKit(env) && employeeMode(env); if (url.pathname === '/' || /^\/(?:index|dispatch)(?:\.html)?$/u.test(url.pathname)) url.pathname = board ? '/dispatch' : '/'
  const assetResponse = await env.ASSETS.fetch(new Request(url, request)); const html = (assetResponse.headers.get('content-type') || '').includes('text/html')
  const response = securedAsset(html && board ? dispatchHtml(assetResponse, env) : html && (!isDefaultTenant(env) || hubConfigured(env)) ? tenantHtml(assetResponse, env) : assetResponse)
  if (html) { response.headers.set('cache-control', 'no-store'); response.headers.delete('etag') }
  else if (new URL(request.url).pathname.startsWith('/assets/') && response.ok) response.headers.set('cache-control', 'public, max-age=31536000, immutable')
  return response
}
const AGENT_PATHS = /^\/api\/(?:departments|dispatch\/jobs|events(?:\/[A-Za-z0-9][A-Za-z0-9_.:@-]{0,191})?)$/u
/** On the dispatch board an agent token may read events but not write them (it adds requests through /api/dispatch/jobs). */
const agentPath = (env: Env, request: Request, path: string) => AGENT_PATHS.test(path) && !(dispatchBoard(env) && EVENT_WRITE_PATH.test(path) && request.method !== 'GET' && request.method !== 'HEAD')

// The hub gate. When the hub is required, nothing but health and the signed CRM sync API answers without a
// valid hub session (department agents may use their bearer token on the events API only).
async function gate(request: Request, env: Env): Promise<Response | Principal> {
  const url = new URL(request.url)
  if (!hubConfigured(env)) return error('hub sign-in is not configured', 503)
  if (bearerToken(request) && agentPath(env, request, url.pathname)) { const agent = await resolvePrincipal(request, env); return agent ?? error(t(locale(env), 'authRequired'), 401) }
  const hub = await hubIdentity(request, env)
  if (hub.status === 'ok') return principalFromHub(env, hub)
  if (hub.status === 'denied') return url.pathname.startsWith('/api/') ? json({ error: t(locale(env), 'forbidden'), hub: hubFixUrl(env, hub.reason) ?? hubHome(env) }, 403) : hubDeniedPage(env, hub.reason)
  return request.method === 'GET' || request.method === 'HEAD' ? hubLoginRedirect(request, env) : error(t(locale(env), 'authRequired'), 401)
}

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url)
  const brand = await brandAsset(request, env); if (brand) return brand
  if (url.pathname === '/api/health' || url.pathname.startsWith('/api/internal/')) return handleApi(request, env, ctx)
  if (hubRequired(env)) {
    const passed = await gate(request, env); if (passed instanceof Response) return passed
    if (url.pathname === '/api/auth/hub') return new Response(null, { status: 302, headers: { location: '/', 'cache-control': 'no-store' } })
    if (url.pathname === '/' && request.method === 'GET') { const back = pendingReturn(request); if (back) return back }
    if (employeeMode(env)) {
      if (url.pathname.startsWith('/api/')) return handleEmployeeApi(request, env, ctx, employeeDeps(env), passed)
      if (url.pathname === '/admin') return handleAdmin(request, env, passed)
      return serveAsset(request, env)
    }
  } else if (url.pathname === '/api/auth/hub' && hubConfigured(env)) {
    // Optional hub sign-in for MiPolitico while the shared password is still allowed.
    const hub = await hubIdentity(request, env)
    if (hub.status === 'denied') return hubDeniedPage(env, hub.reason)
    return hub.status === 'ok' ? new Response(null, { status: 302, headers: { location: '/', 'cache-control': 'no-store' } }) : hubLoginRedirect(request, env)
  }
  if (url.pathname.startsWith('/api/')) return handleApi(request, env, ctx)
  return serveAsset(request, env)
}

/** Service-binding surface for the WCPR Chat assistant (wcpr-alesia). Not reachable from the internet. */
export class DispatchRpc extends WorkerEntrypoint<Env> {
  addRequest(input: ChatRequest) { return addChatRequest(this.env, input) }
  // Emailed bookings (calendar@, checked by the Work Orders Worker). The CRM outbox drains after each change.
  async bookFromEmail(input: EmailBooking) { const result = await bookFromEmail(this.env, input); this.ctx.waitUntil(drainWebhookOutbox(this.env)); return result }
  // An email that asks for a crew day: the board's own save, always as a request that waits for approval.
  askFromEmail(input: EmailAsk) { return askFromEmail(this.env, this.ctx, employeeDeps(this.env), input) }
  // Read-only: every dated job in a range, for the approval summary of a calendar request (Work Orders Worker).
  scheduleForDays(from: string, to: string) { return scheduleForDays(this.env, from, to) }
  async cancelFromEmail(ref: string, by: string) { const result = await cancelFromEmail(this.env, ref, by); this.ctx.waitUntil(drainWebhookOutbox(this.env)); return result }
  // One job's live entries, and the days the crew app took off (Work Orders, src/settle.ts).
  jobDays(acculynxId: string, from: string, to: string) { return jobDays(this.env, acculynxId, from, to) }
  async takeOff(input: { ids: string[]; from: string; to: string; by: string }) { const result = await takeOff(this.env, input); this.ctx.waitUntil(drainWebhookOutbox(this.env)); return result }
  // Schedule approval (Work Orders only): an accepted calendar request is written once; a rejected one stops showing as pending.
  async applyApprovedChange(input: ApprovedChange) { const result = await applyApprovedChange(this.env, input); if (result.ok) this.ctx.waitUntil(drainWebhookOutbox(this.env)); return result }
  // A repair that Work Orders is still preparing: a card ("Pending: 2 of 4"), never a booking.
  proposalCard(input: Parameters<typeof proposalCard>[1]) { return proposalCard(this.env, input) }
  clearPending(input: { requestId: string; boardEventId?: string | null; status?: string }) { return clearPending(this.env, input) }
}

/** The WCPR Chat assistant's own entrypoint: it can only file requests. A Worker bound to DispatchRpc can also call
 *  bookFromEmail and applyApprovedChange (Work Orders' approved-change path), so the assistant binds here instead. */
export class ChatRpc extends WorkerEntrypoint<Env> {
  addRequest(input: ChatRequest) { return addChatRequest(this.env, input) }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    if (url.protocol === 'http:') { url.protocol = 'https:'; return new Response(null, { status: 301, headers: { location: url.toString(), 'strict-transport-security': HSTS } }) }
    let response: Response
    try { response = await route(request, env, ctx) }
    catch (caught) { console.error('request_failed', caught instanceof Error ? caught.message : 'unknown'); if (url.pathname.startsWith('/api/')) {
      // Only messages written for people go out. Anything else (a database error) stays in the log.
      response = caught instanceof ClientError ? error(caught.message, caught.status) : caught instanceof SyntaxError ? error(t(locale(env), 'mustBeJson'), 400) : error(t(locale(env), 'unexpected'), 500)
    } else response = new Response('Internal Server Error', { status: 500 }) }
    const headers = new Headers(response.headers); headers.set('strict-transport-security', HSTS)
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  },
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) { const minute = new Date(event.scheduledTime).getUTCMinutes(); ctx.waitUntil(event.cron === ACCULYNX_SYNC_CRON ? runAccuLynxSync(env, outboxStatement) : minute % 5 === 3 ? catchUp(env, outboxStatement) : Promise.all([drainWebhookOutbox(env), pruneRequestLog(env).catch((caught) => console.error('request_log_prune_failed', String(caught).slice(0, 200))), retryUnloggedCancels(env).catch((caught) => console.error('unlogged_cancel_retry_failed', String(caught).slice(0, 200))), ...(minute % 10 === 0 ? [reconcilePending(env).catch((caught) => console.error('pending_reconcile_failed', String(caught).slice(0, 200)))] : [])])) },
} satisfies ExportedHandler<Env>
