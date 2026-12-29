/// <reference types="@cloudflare/workers-types" />
import { employeeMode, wcprKit, type Env } from '../tenant'
import { SERVICES, nameKey, shortDate, streetKey, type Service } from './rules'
import * as store from './store'

// Requests filed by the WCPR Chat assistant over a service binding. It can only add to the waiting list:
// no dates, no crews, no reading of the schedule. A person books every one of them.
export type ChatRequest = { ref: string; title: string; location: string; service: string; urgent: boolean; notes: string; chatUrl: string }
const DEPARTMENT = 'operations'
const clip = (value: unknown, max: number) => (typeof value === 'string' ? value.trim().slice(0, max) : '')

export async function addChatRequest(env: Env, input: ChatRequest): Promise<{ id: string; added: boolean }> {
  if (!wcprKit(env) || !employeeMode(env)) throw new Error('dispatch_not_enabled')
  if (!/^[a-z0-9-]{3,80}$/u.test(input.ref)) throw new Error('bad_ref')
  const id = `chat-${input.ref}`
  // The assistant repeats a step after a failure; the same reference must never file a second request or undo a booking.
  if (await store.findRequest(env, id) || await store.findScheduled(env, id)) return { id, added: false }
  const title = clip(input.title, 200) || 'Chat customer'; const location = clip(input.location, 300)
  const twin = await store.sameCustomer(env, [DEPARTMENT, 'sales', 'general', 'executive'], nameKey(title), streetKey(location))
  const notes = [clip(input.notes, 3000), twin ? `May be the same as ${twin.departmentKey === DEPARTMENT ? twin.title : 'a job in another department'} (${twin.request ? 'another request' : shortDate(twin.date)}).` : '' /* the notes are read by this department, not by the other one */, /^https:\/\/chat\.wcpr\.pro\/[\w/-]+$/u.test(input.chatUrl) ? `Chat: ${input.chatUrl}` : ''].filter(Boolean).join('\n')
  const now = new Date().toISOString(); const service = SERVICES.find((name) => name === input.service) ?? ('Inspection' as Service)
  await store.saveRequest(env, { id, departmentKey: DEPARTMENT, title, location, description: notes, notes, service, assignee: '', status: 'Scheduled', urgent: input.urgent === true, closeout: {}, minutes: 60 }, now)
  await env.CALENDAR_DB.prepare('INSERT INTO calendar_audit_log (id, actor, action, department_key, target, detail_json, created_at) VALUES (?,?,?,?,?,?,?)').bind(crypto.randomUUID(), 'agent:alesia', 'job.created', DEPARTMENT, id, JSON.stringify({ title, changes: ['New request from WCPR Chat', ...(input.urgent ? ['Urgent'] : [])] }), now).run()
  return { id, added: true }
}
