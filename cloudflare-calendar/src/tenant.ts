/// <reference types="@cloudflare/workers-types" />
import type { HubBinding } from './hub'
import type { Locale } from './i18n'

export interface Env {
  CALENDAR_DB: D1Database
  ASSETS: Fetcher
  CRM_SERVICE?: Fetcher
  CALENDAR_ADMIN_PASSWORD: string
  SESSION_SECRET: string
  CALENDAR_SYNC_SECRET?: string
  CRM_WEBHOOK_URL?: string
  // Tenant configuration. Every value defaults to the original MiPolitico behavior.
  BRAND_NAME?: string
  SERVICE_NAME?: string
  CRM_HOST?: string
  LOCALE?: string
  TIMEZONE?: string
  AUTH_MODE?: string
  // Employee mode only.
  WORKSPACE_ID?: string
  ADMIN_EMAILS?: string
  // Project-hub SSO (required in employee mode). HUB is a service binding to this project's own hub (entrypoint HubRpc).
  HUB?: HubBinding
  HUB_PROJECT?: string
  HUB_LOGIN_URL?: string
  // WCPR dispatch board only: the crew app's roster (CrewRpc) and the model that drafts requests from a pasted message.
  CREW?: { catalog(): Promise<{ crews: Array<{ id: string; name: string; /** Other names the office gave it. */ nicknames?: string[]; /** Everybody on the crew; an older crew app does not send it. */ members?: Array<{ id: string; name: string }> }>; /** Retired crews that still have days booked. */ retired?: Array<{ id: string; name: string; members?: Array<{ id: string; name: string }> }>; /** Who has the driver role: never a roofing crew. */ roleDrivers?: Array<{ id: string; name: string }> }> }
  AI?: Ai
  // WCPR dispatch board: the work-orders app's material check (WorkOrdersRpc.readiness). Absent or failing = "unverified".
  // With SCHEDULE_APPROVAL="on" it also takes every production schedule change for approval (requestSchedule, see dispatch/approval.ts).
  WORKORDERS?: { readiness(input: { acculynxId: string; date: string; stage: 'dispatch' | 'start'; moving?: { from: string | null; fromDays?: number; days?: number; crew?: string | null } }): Promise<import('./dispatch/material').Readiness>; requestStatus?(ids: string[]): Promise<Array<{ id: string; status: string; holdUntil?: number | null }>>; openDays?(ask: { from: string; asks: import('./dispatch/approval').OpenDaysAsk[] }): Promise<{ days: Array<string[] | null> }>; repairDays?(ask: { service: 'Repair' | 'Installation'; acculynxId: string | null; crew: string; date: string; days: number; reason: string | null; from: string | null }): Promise<import('./dispatch/approval').RepairDays>; heldDay?(ask: { crew: string; acculynxId: string | null; days: string[] }): Promise<{ held: string | null }>; crewDifferences?(): Promise<{ checkedAt: number | null; days: Array<{ date: string; text: string }> }>; jobByNumber?(number: string): Promise<{ acculynxId: string } | { error: string }>; requestSchedule?(r: import('./dispatch/approval').ScheduleRequest): Promise<import('./dispatch/approval').ScheduleAnswer> }
  // WCPR only: "on" (with WORKORDERS bound) holds production schedule changes for approval in Work Orders.
  SCHEDULE_APPROVAL?: string
  // MiPolitico only: "true" retires the shared admin password and requires the hub for every page.
  HUB_REQUIRED?: string
  // "wcpr" serves the vendored West Coast Precision Roofing kit (public/brand/) on this tenant only.
  BRAND_KIT?: string
  // WCPR only: "true" + the ACCULYNX_API_KEY and ACCULYNX_CALENDAR_DEPARTMENTS secrets turn on the three-times-a-day AccuLynx → calendar sync.
  ACCULYNX_SYNC?: string
  ACCULYNX_API_KEY?: string
  // Secret JSON {"<AccuLynx calendar name>": "<department key>"}; kept out of git because calendar names are staff names.
  ACCULYNX_CALENDAR_DEPARTMENTS?: string
  // "on" deletes CRM request records older than 30 days (request-log.ts). Not set anywhere: turning it on needs the owner's yes.
  PRUNE_REQUEST_LOG?: string
}

// Webhook destinations are pinned to this allowlist so a config typo can never ship events to another project's CRM.
export const ALLOWED_CRM_HOSTS: ReadonlySet<string> = new Set(['crm.mipolitico.com', 'crm.wcpr.pro', 'mozaico.xyz'])

export const brandName = (env: Pick<Env, 'BRAND_NAME'>) => env.BRAND_NAME || 'MiPolitico'
export const serviceName = (env: Pick<Env, 'SERVICE_NAME'>) => env.SERVICE_NAME || 'mipolitico-calendar'
export const locale = (env: Pick<Env, 'LOCALE'>): Locale => (env.LOCALE === 'en' ? 'en' : 'es')
export const timezone = (env: Pick<Env, 'TIMEZONE'>) => env.TIMEZONE || 'America/New_York'
export const wcprKit = (env: Pick<Env, 'BRAND_KIT'>) => env.BRAND_KIT === 'wcpr'
export const employeeMode = (env: Pick<Env, 'AUTH_MODE'>) => env.AUTH_MODE === 'employee'
export const isDefaultTenant = (env: Env) => !employeeMode(env) && locale(env) === 'es' && brandName(env) === 'MiPolitico' && timezone(env) === 'America/New_York'
export function crmHost(env: Pick<Env, 'CRM_HOST'>) { const host = env.CRM_HOST || 'crm.mipolitico.com'; if (!ALLOWED_CRM_HOSTS.has(host)) throw new Error('crm_host_not_allowed'); return host }
export function adminEmails(env: Pick<Env, 'ADMIN_EMAILS'>) { return new Set((env.ADMIN_EMAILS || '').split(',').map((email) => email.trim().toLowerCase()).filter(Boolean)) }
export function employeeWorkspace(env: Pick<Env, 'WORKSPACE_ID'>) { const id = env.WORKSPACE_ID || ''; if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(id)) throw new Error('workspace_not_configured'); return id }
