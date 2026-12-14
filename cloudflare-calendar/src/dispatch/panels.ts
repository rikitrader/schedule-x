import { api, openPanel, panelError, type Draft } from './client'
import { clock, cityOf, shortDate, type Job } from './rules'
import { esc, icon, plural } from './view'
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

type Systems = { acculynx: { ok: boolean | null; ranAt: string | null } | null; crm: { configured: boolean; delivered: number; pending: number; failed: number }; crewApp: number | null; assistant: boolean }
type Line = [state: 'on' | 'warn' | 'off', name: string, detail: string]
export async function systemsPanel() {
  const root = openPanel('Workflow & setup', '<p class="muted">Checking connections…</p>', true)
  try {
    const now = await api<Systems>('/api/dispatch/systems'); const ran = now.acculynx?.ranAt ? new Date(now.acculynx.ranAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/Los_Angeles' }) : 'never'
    const sections: Array<[string, Line[]]> = [
      ['1 · Intake and triage', [['on', 'Requests queue', 'Anyone with edit access adds a request. Urgent leaks go to the top, and a customer or address that is already here is caught.'], ['on', 'Alesia on WCPR Chat', 'Answers customers first and files a request here when someone wants a visit or has an active leak. A person still books it.'], ['off', 'WhatsApp, Instagram, SMS and email', 'Not customer channels yet. Paste the message into Draft from a message.']]],
      ['2 · AI review', [[now.assistant ? 'on' : 'off', 'Message reader', 'Reads a pasted message into a draft. Customer text is treated as untrusted, and a person checks and saves it.'], ['on', 'Next opening', 'Fixed rules, not AI: weekdays 8 to 5 with 30 minutes between jobs. Weather, travel and crew skills are still your call.']]],
      ['3 · Confirm and sync', [['on', 'Slot lock', 'Two people cannot book the same crew at the same time. Canceling frees the slot.'], [now.acculynx ? (now.acculynx.ok ? 'on' : 'warn') : 'off', 'AccuLynx', now.acculynx ? `Comes in three times a day. Last run ${ran}${now.acculynx.ok ? '' : ', which failed'}. Nothing is written back.` : 'Not connected.'], [now.crm.configured ? (now.crm.failed ? 'warn' : 'on') : 'off', 'CRM', `${now.crm.delivered.toLocaleString('en-US')} updates delivered, ${now.crm.pending} waiting, ${now.crm.failed} being retried.`], ['off', 'Google Calendar', 'Not connected.'], ['warn', 'Customer confirmations', 'Draft only. Draft update writes the message and you send it.']]],
      ['4 · Field and closeout', [['on', 'Check in', 'The next-step button on a job moves it from Confirmed to En route, On site and Complete.'], ['on', 'Closeout checklist', 'Photos, signed scope changes, supervisor check, billing release and warranty follow-up, with who and when. Managers sign the last check and billing.'], [now.crewApp === null ? 'warn' : 'on', 'Crew app', now.crewApp === null ? 'The crew list did not answer just now.' : `${plural(now.crewApp, 'active crew')} in the Assigned to list. Time clock, photos and work orders open in their own apps.`]]],
      ['5 · Deployment', [['on', 'Sign-in and roles', 'Through the WCPR Hub. Viewers read, operators edit, managers sign off.'], ['on', 'Shared storage and audit log', 'One database for everyone, with every edit in Activity.'], ['on', 'Retry queue', 'CRM updates that fail are sent again until they land.'], ['off', 'Offline use', 'Needs a connection. Print the schedule before going somewhere without signal.']]],
    ]
    const label = { on: 'Working', warn: 'Partly', off: 'Not connected' }
    root.innerHTML = `<p class="muted">Checked just now.</p>${sections.map(([title, lines], index) => `<details${index === 2 ? ' open' : ''}><summary>${title}</summary><ul class="systems">${lines.map(([state, name, detail]) => `<li><span class="light light-${state}">${label[state]}</span><div><b>${name}</b><p>${esc(detail)}</p></div></li>`).join('')}</ul></details>`).join('')}`
  } catch (caught) { panelError((caught as Error).message) }
}
