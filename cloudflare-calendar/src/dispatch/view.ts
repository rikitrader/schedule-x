// Board rendering: pure functions from state to markup, so the same view draws on screen and on paper.
import { SERVICES, addDays, cityOf, clock, formatDate, shortDate, weekday, type Job, type PendingView } from './rules'

export type Mode = 'Day' | 'Week' | 'Month'
export type Filters = { text: string; service: string; crew: string; department: string }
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
  const words = filters.text.toLowerCase().split(/\s+/u).filter(Boolean)
  return jobs.filter((job) => job.status !== 'Canceled' && (!filters.service || job.service === filters.service) && (!filters.department || job.departmentKey === filters.department)
    && (!filters.crew || (filters.crew === UNASSIGNED ? !job.assignee : job.assignee === filters.crew))
    && words.every((word) => `${job.title} ${job.location}`.toLowerCase().includes(word)))
}

const timeLabel = (job: Job, date: string) => (job.allDay ? 'All day' : job.date < date ? 'Continues' : clock(job.time))
function card(job: Job, date: string) {
  return `<button type="button" class="job ${tone(job)}" data-job="${esc(job.id)}"><span class="job-top">${timeLabel(job, date)} · <span>${job.service}</span></span><b>${esc(job.title)}</b><span class="job-city">${esc(cityOf(job.location) || 'No address')}</span>
    <small><span>${esc(job.assignee || 'Unassigned')}</span><span class="state state-${job.status.replace(' ', '-').toLowerCase()}">${job.status}</span></small>${(job.pending ?? []).map((p) => `<span class="pending-badge">Pending approval ${esc(p.label)}</span>`).join('')}</button>`
}
/** Where a change waiting in Work Orders would put the job: a dashed card, not a booking. */
function ghost(p: PendingView) {
  const inner = `<span class="job-top">${p.allDay ? 'All day' : clock(p.time)} · <span>${p.service}</span></span><b>${esc(p.title)}</b><small><span>${esc(p.assignee || 'Unassigned')}</span></small><span class="pending-badge">Proposed · ${esc(p.label)}</span>`
  return p.eventId ? `<button type="button" class="job ghost" data-job="${esc(p.eventId)}">${inner}</button>` : `<div class="job ghost" title="New booking waiting for approval in Work Orders">${inner}</div>`
}
const chip = (job: Job, date: string) => `<button type="button" class="chip ${tone(job)}" data-job="${esc(job.id)}" title="${esc(`${timeLabel(job, date)} · ${job.title} · ${job.service}`)}">${job.allDay || job.date < date ? '' : `${clock(job.time)} `}${esc(job.title)}</button>`

export function boardHtml(mode: Mode, day: string, today: string, jobs: Job[], canAdd: boolean, pending: PendingView[] = []) {
  const view = period(mode, day); const month = mode === 'Month'
  return Array.from({ length: view.days }, (_, index) => {
    const date = addDays(view.from, index); const list = jobs.filter((job) => onDay(job, date)); const classes = ['col', date === today ? 'is-today' : '', month && date.slice(0, 7) !== day.slice(0, 7) ? 'outside' : ''].filter(Boolean).join(' ')
    const head = `<button type="button" class="date" data-date="${date}" aria-label="${formatDate(date, { weekday: 'long', month: 'long', day: 'numeric' })}, ${plural(list.length, 'job')}"><span>${formatDate(date, { weekday: 'short' })}</span><b>${Number(date.slice(8))}</b>${month ? (list.length ? `<em>${list.length}</em>` : '') : `<i>${plural(list.length, 'job')}</i>`}</button>`
    if (month) return `<div class="${classes}">${head}${list.slice(0, 4).map((job) => chip(job, date)).join('')}${list.length > 4 ? `<button type="button" class="more" data-date="${date}">+${list.length - 4} more</button>` : ''}</div>`
    const empty = list.length || mode === 'Week' ? '' : '<p class="empty">No jobs this day.</p>'
    const proposed = pending.filter((p) => p.kind !== 'cancel' && p.date <= date && p.lastDate >= date)
    return `<div class="${classes}">${head}<div class="jobs">${list.map((job) => card(job, date)).join('')}${proposed.map(ghost).join('')}${empty}</div>${canAdd ? `<button type="button" class="add" data-add="${date}">${icon('plus')} Add job</button>` : ''}</div>`
  }).join('')
}

export function legendHtml(mode: Mode, saturday: string, weekend: number) {
  const key = SERVICES.map((name, index) => `<span class="key tone-${index}">${name}</span>`).join('')
  const note = mode !== 'Week' ? '' : weekend ? `<button type="button" class="link" data-date="${saturday}">${plural(weekend, 'weekend job')}</button>` : '<small>Week shows Mon–Fri</small>'
  return key + note
}

export function sideHtml(requests: Job[], visible: Job[], canAdd: boolean) {
  const urgent = requests.filter((job) => job.urgent).length
  const rows = (['Scheduled', 'En route', 'On site'] as const).map((status) => `<li><span class="state state-${status.replace(' ', '-').toLowerCase()}">${status}</span><b>${visible.filter((job) => job.status === status).length}</b></li>`).join('')
  return `<article class="card dark"><h2>Scheduling assistant</h2><p>${requests.length ? `${plural(requests.length, 'request')} waiting${urgent ? `, ${urgent} urgent` : ''}. Review the next open weekday slot for each assigned crew.` : 'No requests waiting for a date.'}</p>
      <button type="button" data-view="requests">Review requests (${requests.length}) ${icon('arrow-right')}</button>${canAdd ? `<button type="button" class="ghost" data-draft>Draft from a message</button>` : ''}
      <small>The slot comes from fixed rules. AI only reads a pasted message into a draft.</small></article>
    <article class="card"><h2>Dispatch checklist</h2><small class="muted">Current calendar view</small><ul class="checklist">${rows}</ul><button type="button" data-view="systems">Workflow &amp; setup ${icon('arrow-right')}</button></article>
    <article class="card print-card"><h2>Paper copy</h2><p class="muted">Prints the days and filters on screen.</p><button type="button" data-print>Print schedule</button></article>`
}
