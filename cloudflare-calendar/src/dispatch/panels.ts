import { api, holdText, openPanel, panelError, type Draft } from './client'
import { clock, cityOf, shortDate, type Job } from './rules'
import { systemsHtml, type Systems } from './systems'
import { esc, icon } from './view'
import type { Prefill } from './job-dialog'

type OpenJob = (job: Job | null, prefill?: Prefill) => void

export function requestsPanel(requests: Job[], canAdd: boolean, open: OpenJob) {
  const root = openPanel('Scheduling requests', `<p class="muted">Openings are weekdays, 8 AM to 5 PM Pacific, with 30 minutes between a crew's jobs. Check travel and site readiness before you save.</p>
    ${canAdd ? `<div class="choice"><button type="button" id="add-request">${icon('plus')} Add request</button><button type="button" id="from-message">Draft from a message</button></div>` : ''}
    <ul class="rows">${requests.map((job, index) => `<li><div><b>${esc(job.title)}</b>${job.urgent ? ' <span class="urgent">Urgent</span>' : ''}<p>${esc([cityOf(job.location), job.service, job.assignee || 'Nobody assigned'].filter(Boolean).join(' · '))}</p></div>
      ${job.opening ? `<button type="button" class="primary" data-index="${index}" data-slot>Review ${shortDate(job.opening.date)} · ${clock(job.opening.time)}</button>` : `<button type="button" data-index="${index}">${job.assignee ? 'No opening in 14 days' : 'Assign a crew'}</button>`}</li>`).join('') || '<li class="empty">No pending requests.</li>'}</ul>`, true)
  root.querySelectorAll<HTMLButtonElement>('[data-index]').forEach((button) => { button.onclick = () => { const job = requests[Number(button.dataset.index)]; open(job, button.hasAttribute('data-slot') ? { date: job.opening!.date, time: job.opening!.time } : {}) } })
  root.querySelector<HTMLButtonElement>('#add-request')?.addEventListener('click', () => open(null, { date: '' }))
  root.querySelector<HTMLButtonElement>('#from-message')?.addEventListener('click', () => messagePanel(open))
}

export function messagePanel(open: OpenJob) {
  const root = openPanel('Draft from a message', `<p class="muted">Paste a text, DM or email from a customer. The assistant fills in a request for you to check. Nothing is saved until you press Add.</p>
    <form id="message-form"><label>Customer message<textarea name="message" rows="8" maxlength="4000" required></textarea></label><div class="actions"><button class="primary">Draft request</button></div></form>`)
  const form = root.querySelector<HTMLFormElement>('form')!; const button = form.querySelector('button')!
  holdText(() => (form.elements.namedItem('message') as HTMLTextAreaElement).value.trim() !== '')
  form.onsubmit = async (event) => {
    event.preventDefault(); panelError(''); button.disabled = true; button.textContent = 'Reading…'
    try {
      const { draft } = await api<{ draft: Draft }>('/api/dispatch/draft', 'POST', { message: (form.elements.namedItem('message') as HTMLTextAreaElement).value })
      open(null, { ...draft, date: '', hint: draft.missing.length ? `Check every field against the message. Still missing: ${draft.missing.join(', ')}.` : 'Check every field against the message before you add it.' })
    } catch (caught) { panelError((caught as Error).message); button.disabled = false; button.textContent = 'Draft request' }
  }
}

type Entry = { at: string; who: string; title: string; changes: string[] }
export async function activityPanel() {
  const root = openPanel('Activity', '<p class="muted">Loading…</p>', true)
  try {
    const { activity } = await api<{ activity: Entry[] }>('/api/dispatch/activity')
    root.innerHTML = `<p class="muted">Edits made here by people and agents, newest first. AccuLynx updates are not listed.</p><ul class="rows log">${activity.map((entry) => `<li><div><b>${esc(entry.title)}</b><p>${entry.changes.map(esc).join(' · ')}</p></div><small>${esc(entry.who)}<br>${new Date(entry.at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/Los_Angeles' })}</small></li>`).join('') || '<li class="empty">No edits yet.</li>'}</ul>`
  } catch (caught) { panelError((caught as Error).message) }
}

export async function systemsPanel() {
  const root = openPanel('Workflow & setup', '<p class="muted">Checking connections…</p>', true)
  // A slow answer must not land in another dialog opened meanwhile: opening one replaces this line.
  const waiting = root.firstElementChild!
  try { const now = await api<Systems>('/api/dispatch/systems'); if (waiting.isConnected) root.innerHTML = systemsHtml(now) } catch (caught) { if (waiting.isConnected) { waiting.remove(); panelError((caught as Error).message) } }
}
