// Talking to the Worker, and the few shared bits of page state.
import type { Job } from './rules'
export type Role = 'viewer' | 'operator' | 'manager'
export type Department = { key: string; name: string; role: Role }
export type Session = { hubUrl: string; user: { name: string; admin: boolean }; departments: Department[] }
export type Draft = { title: string; location: string; service: Job['service']; urgent: boolean; notes: string; missing: string[] }

export class ApiError extends Error { constructor(message: string, readonly status: number, readonly duplicate?: string, readonly offDay?: string, readonly needsReason?: boolean, readonly changed?: boolean) { super(message) } }

export async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  let response: Response
  try { response = await fetch(path, { method, redirect: 'manual', headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }) }
  catch { throw new ApiError('No connection. Check your signal and try again.', 0) }
  // A signed-out GET answers with a redirect to the hub.
  if (response.type === 'opaqueredirect' || response.status === 401) throw new ApiError('You have been signed out.', 401)
  if (response.status === 204 && method === 'DELETE') return undefined as T
  const data = await response.json().catch(() => null) as { job?: Job; pending?: { requestId?: string }; error?: string; duplicate?: string; offDay?: string; needsReason?: boolean; changed?: boolean }
  if (!response.ok) throw new ApiError(data?.error || 'Something went wrong. Try again.', response.status, data?.duplicate, data?.offDay, data?.needsReason === true, data?.changed === true)
  const save = method !== 'GET' && path.startsWith('/api/dispatch/jobs')
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      (save && !(response.status === 202 ? data.pending?.requestId : data.job?.id))) {
    throw new ApiError(save ? 'Could not confirm the save. Check the board before trying again.' : 'Could not confirm the calendar response. Please refresh.', response.status)
  }
  return data as T
}

// Worker and DOM typings overlap in this project, so the bound stays on Element, not HTMLElement.
export const $ = <T = HTMLElement>(id: string) => document.getElementById(id) as unknown as T

let toastTimer = 0
// An open dialog covers everything outside it, so the message moves into the dialog while one is open.
const placeToast = () => { const node = $('toast'); const modal = $<HTMLDialogElement>('modal'); const home = modal?.open ? modal : document.body; if (node.parentElement !== home) home.insertAdjacentElement('beforeend', node); return node }
export function toast(message: string) { const node = placeToast(); node.textContent = message; node.hidden = false; clearTimeout(toastTimer); toastTimer = window.setTimeout(() => { node.hidden = true }, 4000) }

// Closing: a panel that holds typed text says so here, and nobody loses it to Escape, the X, Back or a reload without a question.
let unsaved: () => boolean = () => false
export const holdText = (check: () => boolean) => { unsaved = check }
export const hasUnsaved = () => $<HTMLDialogElement>('modal').open && unsaved()
export function askToClose() { if (hasUnsaved() && !window.confirm('You have not saved this. Close it and lose what you typed?')) return false; closePanel(); return true }
/** Escape, the browser's Back (also the phone's back gesture) and leaving the page. Once, when the page starts. */
export function guardPanel() {
  const modal = $<HTMLDialogElement>('modal'); $('modal-close').onclick = () => { askToClose() }
  // The key is caught before the dialog sees it: a browser lets a second Escape through whatever the page says.
  modal.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.preventDefault(); askToClose() } })
  modal.addEventListener('cancel', (event) => { event.preventDefault(); askToClose() })
  modal.addEventListener('close', () => { placeToast(); if (history.state?.panel) history.back() })
  window.addEventListener('popstate', () => { if (modal.open && !askToClose()) history.pushState({ panel: true }, '') })
  window.addEventListener('beforeunload', (event) => { if (hasUnsaved()) event.preventDefault() })
}

// One dialog element hosts every panel; `openPanel` swaps its content.
export function openPanel(title: string, html: string, wide = false) {
  unsaved = () => false
  const modal = $<HTMLDialogElement>('modal'); $('modal-title').textContent = title; $('modal-body').innerHTML = html; modal.classList.toggle('wide', wide); panelError('')
  if (!modal.open) { modal.showModal(); if (!history.state?.panel) history.pushState({ panel: true }, '') } modal.scrollTop = 0; return $('modal-body')
}
export const closePanel = () => { unsaved = () => false; $<HTMLDialogElement>('modal').close(); placeToast() }
export function panelError(message: string) { const node = $('modal-error'); node.textContent = message; if (message) node.scrollIntoView({ block: 'center' }) } // 'nearest' left it behind the fixed title
