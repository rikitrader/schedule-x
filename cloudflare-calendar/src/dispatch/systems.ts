// Workflow & setup: numbered cards that open and close, one line per connection, drawn from what /api/dispatch/systems reports.
import { esc, icon, plural } from './view'

export type Systems = { acculynx: { ok: boolean | null; ranAt: string | null; connected?: boolean } | null; crm: { configured: boolean; delivered: number; pending: number; failed: number }; crewApp: number | null; assistant: boolean }
type State = 'on' | 'warn' | 'bad' | 'off' // warn = by design, bad = needs a look
type Line = { icon: string; name: string; detail?: string; state: State; label?: string }
const LABEL: Record<State, string> = { on: 'Working', warn: 'Partly working', bad: 'Partly working', off: 'Disconnected' }

// Channel icons the brand kit does not have, drawn on its 24px grid and line weight. The kit itself is never edited here.
const CHANNEL: Record<string, string> = {
  chat: '<path d="M4 4.5h16v12H9.5L5.5 20v-3.5H4z"/><path d="M8.5 10.5h7"/>',
  sms: '<path d="M4 4.5h16v12H9.5L5.5 20v-3.5H4z"/><path d="M8.5 10.5h.01M12 10.5h.01M15.5 10.5h.01"/>',
  whatsapp: '<path d="M3.8 20.2 5 16a8.5 8.5 0 1 1 3.1 3.1z"/><path d="M9 8.3c-.4 3.6 3 7 6.7 6.7l.6-1.7-2-1-1 .8a5 5 0 0 1-2.3-2.3l.8-1-1-2z"/>',
  instagram: '<rect x="3.5" y="3.5" width="17" height="17" rx="4.5"/><circle cx="12" cy="12" r="4"/><path d="M16.8 7.2h.01"/>',
  spark: '<path d="M11 4c.7 4.6 2.4 6.3 7 7-4.6.7-6.3 2.4-7 7-.7-4.6-2.4-6.3-7-7 4.6-.7 6.3-2.4 7-7zM18.5 16v4M16.5 18h4"/>',
  offline: '<path d="M4 4l16 16M8.3 14.8a5.3 5.3 0 0 1 6-.9M5.2 11.5a9.8 9.8 0 0 1 4.2-2.3M13 8.8a9.8 9.8 0 0 1 5.8 2.7M12 18.5h.01"/>',
}
const lineIcon = (name: string) => CHANNEL[name]
  ? `<svg class="wcpr-icon lg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${CHANNEL[name]}</svg>`
  : icon(name).replace('sm', 'lg')

export function systemsHtml(state: Systems) {
  const now = state.acculynx?.connected === false ? { ...state, acculynx: null } : state
  const ran = now.acculynx?.ranAt ? new Date(now.acculynx.ranAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/Los_Angeles' }) : ''
  const sections: Array<[string, Line[]]> = [
    ['Intake and triage', [
      { icon: 'inbox', name: 'Requests queue', detail: 'Editors can add requests. Urgent leaks move to the top. Matching customers and addresses are flagged.', state: 'on' },
      { icon: 'chat', name: 'Alesia on WCPR Chat', detail: 'Alesia creates requests for visits and active leaks. A team member confirms the booking.', state: 'on' },
      { icon: 'whatsapp', name: 'WhatsApp', detail: 'Paste the message into “Draft from a message” for any disconnected channel.', state: 'off' },
      { icon: 'instagram', name: 'Instagram', state: 'off' }, { icon: 'sms', name: 'SMS', state: 'off' }, { icon: 'mail', name: 'Email', detail: 'calendar@wcpr.pro: an email from the office team becomes a request that waits for approval.', state: 'on' }]],
    ['AI review', [
      { icon: 'spark', name: 'Message reader', detail: 'Reads a pasted message into a draft. A team member checks it and saves it.', state: now.assistant ? 'on' : 'off' },
      { icon: 'calendar', name: 'Next opening', detail: 'Fixed rules, not AI: weekdays 8 to 5 with 30 minutes between jobs. Weather, travel and crew skills are still your call.', state: 'on' }]],
    ['Confirm and sync', [
      { icon: 'shield-lock', name: 'Slot lock', detail: 'Two people cannot book the same crew at the same time. Canceling frees the slot.', state: 'on' },
      { icon: 'refresh', name: 'AccuLynx', detail: now.acculynx ? `Comes in three times a day. ${ran ? `Last run ${ran}${now.acculynx.ok === false ? ', which failed' : ''}.` : 'No run to show yet.'} Nothing is written back.` : undefined, state: now.acculynx ? (now.acculynx.ok ? 'on' : now.acculynx.ok === false ? 'bad' : 'warn') : 'off', label: now.acculynx && !now.acculynx.ok ? (now.acculynx.ok === false ? 'Last run failed' : 'Not run yet') : undefined },
      { icon: 'crm', name: 'CRM', detail: `${now.crm.delivered.toLocaleString('en-US')} updates delivered, ${now.crm.pending} waiting, ${now.crm.failed} being retried.`, state: now.crm.configured ? (now.crm.failed ? 'bad' : 'on') : 'off' },
      { icon: 'calendar', name: 'Google Calendar', state: 'off' },
      { icon: 'document', name: 'Customer confirmations', detail: '“Draft update” writes the message and you send it.', state: 'warn', label: 'Draft only' }]],
    ['Field and closeout', [
      { icon: 'pin', name: 'Check in', detail: 'The next-step button on a job moves it from Confirmed to En route, On site and Complete.', state: 'on' },
      { icon: 'workorders', name: 'Closeout checklist', detail: 'Photos, signed scope changes, supervisor check, billing release and warranty follow-up, with who and when. Managers sign the last check and billing.', state: 'on' },
      { icon: 'users', name: 'Crew app', detail: now.crewApp === null ? 'The crew list did not answer just now.' : `${plural(now.crewApp, 'active crew')} in the Assigned to list. Time clock, photos and work orders open in their own apps.`, state: now.crewApp === null ? 'bad' : 'on', label: now.crewApp === null ? 'No answer' : undefined }]],
    ['Deployment', [
      { icon: 'key', name: 'Sign-in and roles', detail: 'Through the WCPR Hub. Viewers read, operators edit, managers sign off.', state: 'on' },
      { icon: 'sheet', name: 'Shared storage and audit log', detail: 'One database for everyone, with every edit in Activity.', state: 'on' },
      { icon: 'automation', name: 'Retry queue', detail: 'CRM updates that fail are sent again until they land.', state: 'on' },
      { icon: 'offline', name: 'Offline use', detail: 'Needs a connection. Print the schedule before going somewhere without signal.', state: 'off', label: 'Not available' }]],
  ]
  const row = (line: Line) => `<li>${lineIcon(line.icon)}<div><b>${line.name}</b>${line.detail ? `<p>${esc(line.detail)}</p>` : ''}</div><span class="pill pill-${line.state}">${line.label ?? LABEL[line.state]}</span></li>`
  return `<div class="setup"><p class="muted">Checked just now.</p>${sections.map(([title, lines], index) => `<details${index === 0 ? ' open' : ''}><summary><span class="num" aria-hidden="true">0${index + 1}</span><h3>${title}</h3>${icon('chevron').replace('sm', 'lg')}</summary><ul>${lines.map(row).join('')}</ul></details>`).join('')}</div>`
}
