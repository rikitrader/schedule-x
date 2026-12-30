// Board rendering: pure functions from state to markup, so the same view draws on screen and on paper.
import { SERVICES, addDays, cityOf, clock, formatDate, shortDate, weekday, type Job, type PendingView, type RepairCard } from './rules'

export type Mode = 'Day' | 'Week' | 'Month'
export type Filters = { text: string; service: string; crew: string; department: string; canceled?: boolean }
export const UNASSIGNED = '(unassigned)'

export const esc = (value: unknown) => String(value ?? '').replace(/[&<>"']/gu, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!)
export const icon = (name: string) => `<svg class="wcpr-icon sm" aria-hidden="true"><use href="/brand/icons.svg#i-${name}"/></svg>`
export const tone = (job: Job) => `tone-${SERVICES.indexOf(job.service)}`
export const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

const weekTitle = (from: string, to: string) => `${shortDate(from)} – ${from.slice(0, 7) === to.slice(0, 7) ? Number(to.slice(8)) : shortDate(to)}, ${to.slice(0, 4)}`
/** `from` to `to` is what to fetch; `days` is what to draw. A week draws Monday to Friday but loads the weekend to count it. */
export function period(mode: Mode, day: string) {
  if (mode === 'Day') return { from: day, to: day, days: 1, title: formatDate(day, { weekday: 'long', month: 'short', day: 'numeric' }) }
  if (mode === 'Week') { const from = addDays(day, -weekday(day)); return { from, to: addDays(from, 6), days: 5, title: weekTitle(from, addDays(from, 4)) } }
  const first = `${day.slice(0, 8)}01`; const from = addDays(first, -weekday(first)); const last = addDays(addDays(first, 31).slice(0, 8) + '01', -1)
  const days = Math.ceil((weekday(first) + Number(last.slice(8))) / 7) * 7
  return { from, to: addDays(from, days - 1), days, title: formatDate(day, { month: 'long', year: 'numeric' }) }
}
export function stepDay(mode: Mode, day: string, direction: number) {
  if (mode !== 'Month') return addDays(day, direction * (mode === 'Week' ? 7 : 1))
  const month = new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1 + direction, 1)); return month.toISOString().slice(0, 10)
}

export const onDay = (job: Job, date: string) => job.date <= date && job.lastDate >= date
export function applyFilters(jobs: Job[], filters: Filters) {
  return jobs.filter((job) => (filters.canceled || job.status !== 'Canceled') && matches(job, filters))
}
/** Changes waiting for approval obey the same search and filters as the jobs. */
export const applyToPending = (pending: PendingView[], filters: Filters) => pending.filter((p) => p.kind !== 'cancel' && matches({ ...p, location: '' }, filters))
/** "pena" finds PEÑA here too, as in the server's search (store.ts). */
const plain = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
function matches(job: Pick<Job, 'title' | 'location' | 'service' | 'departmentKey' | 'assignee'>, filters: Filters) {
  const words = plain(filters.text).split(/\s+/u).filter(Boolean)
  return (!filters.service || job.service === filters.service) && (!filters.department || job.departmentKey === filters.department)
    && (!filters.crew || (filters.crew === UNASSIGNED ? !job.assignee : job.assignee === filters.crew))
    && words.every((word) => plain(`${job.title} ${job.location}`).includes(word))
}

const off = (job: Job) => (job.status === 'Canceled' ? ' is-canceled' : '')
const timeLabel = (job: Job, date: string) => (job.allDay ? 'All day' : job.date < date ? 'Continues' : clock(job.time))
function card(job: Job, date: string) {
  return `<button type="button" class="job ${tone(job)}${off(job)}" data-job="${esc(job.id)}"><span class="job-top">${timeLabel(job, date)} · <span>${job.service}</span></span><b>${esc(job.title)}</b><span class="job-city">${esc(cityOf(job.location) || 'No address')}</span>
    <small><span>${esc(job.assignee || 'Unassigned')}</span><span class="state state-${job.status.replace(' ', '-').toLowerCase()}">${job.status}</span></small>${(job.pending ?? []).map((p) => `<span class="pending-badge">Pending approval ${esc(p.label)}</span>`).join('')}</button>`
}
/** Where a change waiting in Work Orders would put the job: a dashed card, not a booking. */
function ghost(p: PendingView) {
  const inner = `<span class="job-top">${p.allDay ? 'All day' : clock(p.time)} · <span>${p.service}</span></span><b>${esc(p.title)}</b><small><span>${esc(p.assignee || 'Unassigned')}</span></small><span class="pending-badge">Proposed · ${esc(p.label)}</span>`
  return p.eventId ? `<button type="button" class="job ghost" data-job="${esc(p.eventId)}">${inner}</button>` : `<div class="job ghost" title="New booking waiting for approval in Work Orders">${inner}</div>`
}
const chip = (job: Job, date: string) => `<button type="button" class="chip ${tone(job)}${off(job)}" data-job="${esc(job.id)}" title="${esc(`${timeLabel(job, date)} · ${job.title} · ${job.service}${job.status === 'Canceled' ? ' · Canceled' : ''}`)}">${job.allDay || job.date < date ? '' : `${clock(job.time)} `}${esc(job.title)}</button>`

function ghostChip(p: PendingView) {
  const text = `Proposed: ${p.allDay ? '' : `${clock(p.time)} `}${esc(p.title)}`; const title = `title="${esc(`${p.title} · waiting for approval, ${p.label}`)}"`
  return p.eventId ? `<button type="button" class="chip ghost" data-job="${esc(p.eventId)}" ${title}>${text}</button>` : `<span class="chip ghost" ${title}>${text}</span>`
}

/** Repairs still being prepared obey the search too; they have no crew or department to filter by. */
export const applyToRepairs = (repairs: RepairCard[], filters: Filters) => (filters.crew || (filters.department && filters.department !== 'operations') ? [] : repairs.filter((r) => matches({ title: `Job ${r.jobNumber}`, location: '', service: 'Repair', departmentKey: '', assignee: '' }, { ...filters, department: '' })))
const POINT = { contract: 'signed contract', labor: 'work order', material: 'material', day: 'crew and day' }
const stillOpen = (r: RepairCard) => (r.open.length ? `Open: ${r.open.map((point) => POINT[point]).join(', ')}` : 'Nothing open')
const repairUrl = (r: RepairCard) => `https://workorders.wcpr.pro/#/repairs/${encodeURIComponent(r.id)}`
/** On the day looked at, dashed: nothing is booked and the crew is not held. */
const repairCard = (r: RepairCard) => `<a class="job ghost repair" href="${repairUrl(r)}" target="_blank" rel="noopener"><span class="job-top">Repair · <span>not booked</span></span><b>Job ${esc(r.jobNumber)}</b><small><span>${esc(stillOpen(r))}</span></small><span class="pending-badge">Pending: ${r.done} of 4</span></a>`
const repairChip = (r: RepairCard) => `<a class="chip ghost" href="${repairUrl(r)}" target="_blank" rel="noopener" title="${esc(`Repair, not booked. ${stillOpen(r)}`)}">Job ${esc(r.jobNumber)}: ${r.done} of 4</a>`

export function boardHtml(mode: Mode, day: string, today: string, jobs: Job[], canAdd: boolean, pending: PendingView[] = [], repairs: RepairCard[] = []) {
  const view = period(mode, day); const month = mode === 'Month'
  return Array.from({ length: view.days }, (_, index) => {
    const date = addDays(view.from, index); const list = jobs.filter((job) => onDay(job, date)); const live = list.filter((job) => job.status !== 'Canceled').length; const proposed = pending.filter((p) => p.kind !== 'cancel' && p.date <= date && p.lastDate >= date); const preparing = repairs.filter((r) => r.date === date); const classes = ['col', date === today ? 'is-today' : '', month && date.slice(0, 7) !== day.slice(0, 7) ? 'outside' : ''].filter(Boolean).join(' ')
    const head = `<button type="button" class="date" data-date="${date}" aria-label="${formatDate(date, { weekday: 'long', month: 'long', day: 'numeric' })}, ${plural(live, 'job')}${proposed.length ? `, ${proposed.length} proposed` : ''}${preparing.length ? `, ${plural(preparing.length, 'repair')} being prepared` : ''}"><span>${formatDate(date, { weekday: 'short' })}</span><b>${Number(date.slice(8))}</b>${month ? (live + proposed.length ? `<em>${live + proposed.length}</em>` : '') : `<i>${plural(live, 'job')}</i>`}</button>`
    const chips = month ? [...list.map((job) => chip(job, date)), ...proposed.map(ghostChip), ...preparing.map(repairChip)] : []
    if (month) return `<div class="${classes}">${head}${chips.slice(0, 4).join('')}${chips.length > 4 ? `<button type="button" class="more" data-date="${date}">+${chips.length - 4} more</button>` : ''}</div>`
    const empty = list.length || proposed.length || preparing.length || mode === 'Week' ? '' : '<p class="empty">No jobs this day.</p>'
    return `<div class="${classes}">${head}<div class="jobs">${list.map((job) => card(job, date)).join('')}${proposed.map(ghost).join('')}${preparing.map(repairCard).join('')}${empty}</div>${canAdd ? `<button type="button" class="add" data-add="${date}">${icon('plus')} Add job</button>` : ''}</div>`
  }).join('')
}

/** The week draws Monday to Friday; Saturday and Sunday each get their own way in when something is on them. */
export function legendHtml(mode: Mode, saturday: string, weekend: { saturday: number; sunday: number }) {
  const key = SERVICES.map((name, index) => `<span class="key tone-${index}">${name}</span>`).join('')
  const link = (date: string, count: number, name: string) => (count ? `<button type="button" class="link" data-date="${date}">${plural(count, `${name} job`)}</button>` : '')
  const note = mode !== 'Week' ? '' : weekend.saturday || weekend.sunday ? `<span class="weekend">${link(saturday, weekend.saturday, 'Saturday')}${link(addDays(saturday, 1), weekend.sunday, 'Sunday')}</span>` : '<small>Week shows Mon–Fri</small>'
  return key + note
}

/** What the search found on days that are not on screen (and requests, which have no day). */
export function foundHtml(jobs: Job[], more: boolean) {
  if (!jobs.length) return '<p class="muted">Nothing else on other dates.</p>'
  const when = (job: Job) => (job.request ? 'No date yet' : `${formatDate(job.date, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}`)
  return `<h3>On other dates</h3><ul>${jobs.map((job, index) => `<li><button type="button" class="${off(job).trim()}" data-found="${index}"><b>${esc(job.title)}</b><span>${when(job)} · ${esc(cityOf(job.location) || 'No address')} · ${esc(job.assignee || 'Unassigned')}</span><span class="state state-${job.status.replace(' ', '-').toLowerCase()}">${job.status}</span></button></li>`).join('')}</ul>${more ? '<p class="muted">There are more. Add another word to narrow it down.</p>' : ''}`
}

export function sideHtml(requests: Job[], visible: Job[], canAdd: boolean, repairs: RepairCard[] = []) {
  const urgent = requests.filter((job) => job.urgent).length
  const rows = (['Scheduled', 'En route', 'On site'] as const).map((status) => `<li><span class="state state-${status.replace(' ', '-').toLowerCase()}">${status}</span><b>${visible.filter((job) => job.status === status).length}</b></li>`).join('')
  return `<article class="card dark"><h2>Scheduling assistant</h2><p>${requests.length ? `${plural(requests.length, 'request')} waiting${urgent ? `, ${urgent} urgent` : ''}. Review the next open weekday slot for each assigned crew.` : 'No requests waiting for a date.'}</p>
      <button type="button" data-view="requests">Review requests (${requests.length}) ${icon('arrow-right')}</button>${canAdd ? `<button type="button" class="ghost" data-draft>Draft from a message</button>` : ''}
      <small>The slot comes from fixed rules. AI only reads a pasted message into a draft.</small></article>
    ${repairs.length ? `<article class="card"><h2>Repairs being prepared</h2><small class="muted">Not booked yet. The crew is not held.</small><ul class="preparing">${repairs.map((r) => `<li><a href="${repairUrl(r)}" target="_blank" rel="noopener">Job ${esc(r.jobNumber)}${r.date ? ` · ${shortDate(r.date)}` : ''}</a><span class="pending-badge">Pending: ${r.done} of 4</span><small>${esc(stillOpen(r))}</small></li>`).join('')}</ul></article>` : ''}
    <article class="card"><h2>Dispatch checklist</h2><small class="muted">Current calendar view</small><ul class="checklist">${rows}</ul><button type="button" data-view="systems">Workflow &amp; setup ${icon('arrow-right')}</button></article>
    <article class="card print-card"><h2>Paper copy</h2><p class="muted">Prints the days and filters on screen.</p><button type="button" data-print>Print schedule</button></article>`
}
