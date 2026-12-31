import './dispatch.css'
import { $, ApiError, api, guardPanel, toast, type Role, type Session } from './client'
import { jobDialog, type DialogContext, type Prefill } from './job-dialog'
import { activityPanel, messagePanel, requestsPanel, systemsPanel } from './panels'
import { SERVICES, addDays, shortDate, weekday, type Job, type PendingView, type RepairCard } from './rules'
import { draw, focusAgain, forget, markFocus } from './redraw'
import { UNASSIGNED, applyFilters, applyToPending, applyToRepairs, boardHtml, esc, foundHtml, legendHtml, onDay, period, plural, sideHtml, stepDay, type Mode } from './view'

const timezone = document.body.dataset.timezone || 'America/Los_Angeles'
const todayIs = () => new Date().toLocaleDateString('sv-SE', { timeZone: timezone })
const phone = matchMedia('(max-width: 760px)')
const REFRESH_MS = 60_000

let session: Session; let jobs: Job[] = []; let requests: Job[] = []; let crews: string[] = []; let pending: PendingView[] = []; let repairs: RepairCard[] = []
// At the weekend the board opens on the coming Monday, because that is the week being planned.
let day = weekday(todayIs()) > 4 ? addDays(todayIs(), 7 - weekday(todayIs())) : todayIs(); let mode: Mode = phone.matches ? 'Day' : 'Week'; let loading = 0

const roleIn = (key: string): Role | undefined => session.departments.find((d) => d.key === key)?.role
const canEdit = (key: string) => ['operator', 'manager'].includes(roleIn(key) ?? '')
const canAdd = () => session.departments.some((d) => canEdit(d.key))
const ctx = (): DialogContext => ({ departments: session.departments, crews, canEdit, canLead: (key) => roleIn(key) === 'manager', onSaved, latest })

function fill(id: string, all: string, values: Array<[string, string]>) {
  const select = $<HTMLSelectElement>(id); const before = select.value
  select.innerHTML = `<option value="">${all}</option>${values.map(([value, label]) => `<option value="${esc(value)}">${esc(label)}</option>`).join('')}`; if (values.some(([value]) => value === before)) select.value = before
}

/** The dates the jobs in memory belong to. Until those of the dates on screen are here, the board says so: an empty day looks like a free one. */
let loadedView = ''; let failed = ''; let loadedAt = new Date(0)
const since = () => loadedAt.toLocaleString('en-US', { ...(loadedAt.toDateString() === new Date().toDateString() ? {} : { weekday: 'short', month: 'short', day: 'numeric' }), hour: 'numeric', minute: '2-digit' })
let found: Job[] = []; let foundMore = false; let foundFor = '' // jobs on other dates for the words in the search box
const viewKey = () => { const view = period(mode, day); return `${view.from}:${view.to}` }
function boardNote(message: string, retry?: () => void) {
  forget($('side')); $('side').replaceChildren(); $('badge').hidden = true; $('found').hidden = true
  const board = $('board'); forget(board); forget($('legend')); board.className = 'grid'; board.innerHTML = `<p class="board-note" role="status">${esc(message)}</p>`; $('stats').textContent = ''; $('legend').innerHTML = ''
  if (retry) { const button = document.createElement('button'); button.type = 'button'; button.textContent = 'Try again'; button.onclick = retry; board.firstElementChild!.insertAdjacentElement('beforeend', button) }
}

function render() {
  if (loadedView !== viewKey()) {
    $('period').textContent = period(mode, day).title; document.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.mode === mode)))
    return failed ? boardNote(`These dates could not be loaded: ${failed}`, () => { failed = ''; render(); void load() }) : boardNote('Loading…')
  }
  const view = period(mode, day); const filters = { text: $<HTMLInputElement>('find').value, service: $<HTMLSelectElement>('service').value, crew: $<HTMLSelectElement>('crew').value, department: $<HTMLSelectElement>('department').value, canceled: $<HTMLInputElement>('canceled').checked }
  const matching = applyFilters(jobs, filters); const last = addDays(view.from, view.days - 1); const visible = matching.filter((job) => job.date <= last && job.lastDate >= view.from)
  const live = visible.filter((job) => job.status !== 'Canceled'); const proposed = applyToPending(pending, filters); const preparing = applyToRepairs(repairs, filters)
  const saturday = addDays(view.from, 5); const on = (date: string) => matching.filter((job) => job.status !== 'Canceled' && onDay(job, date)).length + proposed.filter((p) => p.date <= date && p.lastDate >= date).length
  $('period').textContent = view.title; const board = $('board'); board.className = `grid ${mode.toLowerCase()}`; draw(board, boardHtml(mode, day, todayIs(), visible, canAdd(), proposed, preparing))
  $('stats').textContent = `${plural(live.length, 'job')} in view · ${live.filter((job) => job.status === 'Confirmed').length} confirmed · ${live.filter((job) => job.status === 'Complete').length} complete${visible.length > live.length ? ` · ${visible.length - live.length} canceled` : ''}`
  draw($('legend'), legendHtml(mode, saturday, { saturday: on(saturday), sunday: on(addDays(saturday, 1)) })); draw($('side'), sideHtml(requests, live, canAdd(), preparing))
  // Search results that are not on screen already; the other filters count for them too, "Show canceled" does not: a canceled job must be findable.
  const other = applyFilters(found, { ...filters, canceled: true }).filter((job) => !visible.some((here) => here.id === job.id)); const words = filters.text.trim()
  $('found').hidden = !words; if (words) draw($('found'), foundFor === words ? foundHtml(shownFound = other, foundMore) : '<p class="muted">Looking on other dates…</p>')
  document.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.mode === mode)))
  const badge = $('badge'); badge.hidden = !requests.length; badge.textContent = String(requests.length); badge.classList.toggle('hot', requests.some((job) => job.urgent))
}

let shownFound: Job[] = []; let searchTimer = 0
/** The board holds the days on screen; the server looks through all of them. */
function searchAll() {
  clearTimeout(searchTimer); const words = $<HTMLInputElement>('find').value.trim(); if (!words) { found = []; foundFor = ''; return }
  searchTimer = window.setTimeout(async () => {
    try { const answer = await api<{ jobs: Job[]; more: boolean }>(`/api/dispatch/search?q=${encodeURIComponent(words)}`); if ($<HTMLInputElement>('find').value.trim() !== words) return; found = answer.jobs; foundMore = answer.more; foundFor = words; render() }
    catch (caught) { if ($<HTMLInputElement>('find').value.trim() === words) draw($('found'), `<p class="muted">The other dates could not be searched: ${esc((caught as Error).message)}</p>`) }
  }, 300)
}
async function latest(job: Job) {
  const read = async (from: string, to: string) => api<{ jobs: Job[]; requests: Job[] }>(`/api/dispatch/board?from=${from}&to=${to}`)
  const pick = (data: { jobs: Job[]; requests: Job[] }) => [...data.requests, ...data.jobs].find((item) => item.id === job.id) ?? null
  const here = pick(await read(job.date || day, job.date || day)); if (here) return here
  // Moved to another day meanwhile: found by its name.
  return (await api<{ jobs: Job[] }>(`/api/dispatch/search?q=${encodeURIComponent(job.title)}`)).jobs.find((item) => item.id === job.id) ?? null
}

function notice(message: string, signIn = false) { const node = $('notice'); node.hidden = !message; node.textContent = message; if (signIn) { const link = document.createElement('a'); link.href = '/'; link.textContent = ' Sign in again'; node.insertAdjacentElement('beforeend', link) } }

/** Jobs the last AccuLynx sync could not put here: said out loud, because an empty day looks the same as a free one. */
type Missing = { date: string; title: string; message: string; status?: boolean }
export function missingText(list: Missing[]) {
  const jobs = list.filter((m) => !m.status)
  return [...list.filter((m) => m.status).map((m) => m.message), ...(jobs.length ? [`AccuLynx changes not on this calendar yet: ${jobs.map((m) => `${m.title}, ${shortDate(m.date)} (${m.message})`).join('; ')}`] : [])].join(' ')
}

const NO_DEPARTMENT = 'You do not have a department yet. Ask an administrator for calendar access.'
async function load() {
  const turn = ++loading; const view = period(mode, day)
  try {
    const data = await api<{ jobs: Job[]; requests: Job[]; crews: string[]; pending?: PendingView[]; missing?: Missing[]; repairs?: RepairCard[] }>(`/api/dispatch/board?from=${view.from}&to=${view.to}`)
    if (turn !== loading) return // a newer view was asked for while this one was on its way
    if (![data.jobs, data.requests, data.crews, data.pending ?? [], data.missing ?? [], data.repairs ?? []].every(Array.isArray)) throw new Error('Incomplete schedule. Please retry.')
    loadedView = `${view.from}:${view.to}`; failed = ''; loadedAt = new Date()
    ;({ jobs, requests, crews } = data); pending = data.pending ?? []; repairs = data.repairs ?? []; fill('crew', 'All crews', [...crews.map((name): [string, string] => [name, name]), [UNASSIGNED, 'Unassigned']]); notice(session.departments.length ? missingText(data.missing ?? []) : NO_DEPARTMENT); $<HTMLButtonElement>('new-job').disabled = false; render(); if ($<HTMLInputElement>('find').value.trim()) searchAll()
  } catch (caught) { if (turn !== loading) return
    // No signal on a roof: the schedule already here stays, and says how old it is. Signed out or no longer allowed: it goes.
    const denied = caught instanceof ApiError && (caught.status === 401 || caught.status === 403)
    if (loadedView === viewKey() && !denied) return notice(`Not updated since ${since()}: the calendar could not be reached. Check again before you change a day. It tries again every minute.`)
    // Other dates without signal: the ones already here stay in memory, so going back to them still shows them.
    if (denied || !loadedView) { loadedView = ''; jobs = []; requests = []; crews = []; pending = []; repairs = []; $<HTMLButtonElement>('new-job').disabled = true }
    failed = (caught as Error).message; render(); notice((caught as Error).message, caught instanceof ApiError && caught.status === 401) }
}
function go(nextDay: string, nextMode = mode) { day = nextDay; mode = nextMode; failed = ''; render(); void load() }

function open(job: Job | null, prefill?: Prefill) { jobDialog(ctx(), job, prefill) }
async function onSaved(saved: Job | null, openJob?: string) {
  if (saved && !saved.request) { const view = period(mode, day); if (saved.date > addDays(view.from, view.days - 1) || saved.lastDate < view.from) day = saved.date }
  await load()
  if (openJob && loadedView === viewKey()) {
    const found = [...requests, ...jobs].find((job) => job.id === openJob); if (found) return open(found)
    toast('That job is on another day. Type its name in the search box.')
  }
}

const views: Record<string, () => void> = {
  schedule: () => { window.scrollTo({ top: 0, behavior: 'smooth' }) }, requests: () => (loadedView ? requestsPanel(requests, canAdd(), open) : toast('Still loading the schedule. Try again in a moment.')), activity: () => void activityPanel(), systems: () => void systemsPanel(),
}
function bind() {
  document.addEventListener('click', (event) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>('[data-view],[data-found],[data-job],[data-date],[data-add],[data-mode],[data-draft],[data-print]'); if (!target) return; const data = target.dataset
    if (!target.closest('dialog')) markFocus(target)
    if (data.view) views[data.view]()
    else if (data.found) open(shownFound[Number(data.found)])
    else if (data.job) { const job = jobs.find((item) => item.id === data.job); if (job) open(job) }
    else if (data.add) open(null, { date: data.add })
    else if (data.date) { go(data.date, 'Day'); $('board').focus({ preventScroll: true }) }
    else if (data.mode) go(day, data.mode as Mode)
    else if ('draft' in data) messagePanel(open)
    else if ('print' in data) window.print()
  })
  $('today').onclick = () => go(todayIs()); $('previous').onclick = () => go(stepDay(mode, day, -1)); $('next').onclick = () => go(stepDay(mode, day, 1)); $('new-job').onclick = () => open(null, { date: mode === 'Month' ? todayIs() : day })
  for (const id of ['find', 'service', 'crew', 'department', 'canceled']) $(id).addEventListener('input', render)
  $('find').addEventListener('input', searchAll); guardPanel(); $('modal').addEventListener('close', focusAgain)
  setInterval(() => { if (!document.hidden) void load() }, REFRESH_MS); document.addEventListener('visibilitychange', () => { if (!document.hidden) void load() })
}

async function start() {
  try { session = await api<Session>('/api/auth/session') }
  catch (caught) { boardNote('The calendar could not be loaded.', () => location.reload()); return notice((caught as Error).message, caught instanceof ApiError && caught.status === 401) }
  fill('service', 'All services', SERVICES.map((name) => [name, name])); fill('department', 'All departments', session.departments.map((d) => [d.key, d.name])); $('department-filter').hidden = session.departments.length < 2
  $<HTMLAnchorElement>('hub-link').href = session.hubUrl; $('admin-link').hidden = !session.user.admin && !session.departments.some((d) => d.role === 'manager'); $('new-job').hidden = !canAdd()
  bind(); render(); await load()
}
void start()
