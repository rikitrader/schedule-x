import './dispatch.css'
import { $, ApiError, api, toast, type Role, type Session } from './client'
import { jobDialog, type DialogContext, type Prefill } from './job-dialog'
import { activityPanel, messagePanel, requestsPanel, systemsPanel } from './panels'
import { SERVICES, addDays, shortDate, weekday, type Job, type PendingView } from './rules'
import { UNASSIGNED, applyFilters, boardHtml, esc, legendHtml, onDay, period, plural, sideHtml, stepDay, type Mode } from './view'

const timezone = document.body.dataset.timezone || 'America/Los_Angeles'
const todayIs = () => new Date().toLocaleDateString('sv-SE', { timeZone: timezone })
const phone = matchMedia('(max-width: 760px)')
const REFRESH_MS = 60_000

let session: Session; let jobs: Job[] = []; let requests: Job[] = []; let crews: string[] = []; let pending: PendingView[] = []
// At the weekend the board opens on the coming Monday, because that is the week being planned.
let day = weekday(todayIs()) > 4 ? addDays(todayIs(), 7 - weekday(todayIs())) : todayIs(); let mode: Mode = phone.matches ? 'Day' : 'Week'; let loading = 0

const roleIn = (key: string): Role | undefined => session.departments.find((d) => d.key === key)?.role
const canEdit = (key: string) => ['operator', 'manager'].includes(roleIn(key) ?? '')
const canAdd = () => session.departments.some((d) => canEdit(d.key))
const ctx = (): DialogContext => ({ departments: session.departments, crews, canEdit, canLead: (key) => roleIn(key) === 'manager', onSaved })

function fill(id: string, all: string, values: Array<[string, string]>) {
  const select = $<HTMLSelectElement>(id); const before = select.value
  select.innerHTML = `<option value="">${all}</option>${values.map(([value, label]) => `<option value="${esc(value)}">${esc(label)}</option>`).join('')}`; if (values.some(([value]) => value === before)) select.value = before
}

/** The dates the jobs in memory belong to. Until those of the dates on screen are here, the board says so: an empty day looks like a free one. */
let loadedView = ''; let failed = ''
const viewKey = () => { const view = period(mode, day); return `${view.from}:${view.to}` }
function boardNote(message: string, retry?: () => void) {
  $('side').replaceChildren(); $('badge').hidden = true
  const board = $('board'); board.className = 'grid'; board.innerHTML = `<p class="board-note" role="status">${esc(message)}</p>`; $('stats').textContent = ''; $('legend').innerHTML = ''
  if (retry) { const button = document.createElement('button'); button.type = 'button'; button.textContent = 'Try again'; button.onclick = retry; board.firstElementChild!.insertAdjacentElement('beforeend', button) }
}

function render() {
  if (loadedView !== viewKey()) {
    $('period').textContent = period(mode, day).title; document.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.mode === mode)))
    return failed ? boardNote(`These dates could not be loaded: ${failed}`, () => { failed = ''; render(); void load() }) : boardNote('Loading…')
  }
  const view = period(mode, day); const filters = { text: $<HTMLInputElement>('find').value, service: $<HTMLSelectElement>('service').value, crew: $<HTMLSelectElement>('crew').value, department: $<HTMLSelectElement>('department').value }
  const matching = applyFilters(jobs, filters); const last = addDays(view.from, view.days - 1); const visible = matching.filter((job) => job.date <= last && job.lastDate >= view.from)
  const saturday = addDays(view.from, 5); const weekend = mode === 'Week' ? matching.filter((job) => onDay(job, saturday) || onDay(job, addDays(saturday, 1))).length : 0
  $('period').textContent = view.title; const board = $('board'); board.className = `grid ${mode.toLowerCase()}`; board.innerHTML = boardHtml(mode, day, todayIs(), visible, canAdd(), pending)
  $('stats').textContent = `${plural(visible.length, 'job')} in view · ${visible.filter((job) => job.status === 'Confirmed').length} confirmed · ${visible.filter((job) => job.status === 'Complete').length} complete`
  $('legend').innerHTML = legendHtml(mode, saturday, weekend); $('side').innerHTML = sideHtml(requests, visible, canAdd())
  document.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.mode === mode)))
  const badge = $('badge'); badge.hidden = !requests.length; badge.textContent = String(requests.length); badge.classList.toggle('hot', requests.some((job) => job.urgent))
}

function notice(message: string, signIn = false) { const node = $('notice'); node.hidden = !message; node.textContent = message; if (signIn) { const link = document.createElement('a'); link.href = '/'; link.textContent = ' Sign in again'; node.insertAdjacentElement('beforeend', link) } }

/** Jobs the last AccuLynx sync could not put here: said out loud, because an empty day looks the same as a free one. */
type Missing = { date: string; title: string; message: string; status?: boolean }
export function missingText(list: Missing[]) {
  const jobs = list.filter((m) => !m.status)
  return [...list.filter((m) => m.status).map((m) => m.message), ...(jobs.length ? [`AccuLynx changes not on this calendar yet: ${jobs.map((m) => `${m.title}, ${shortDate(m.date)} (${m.message})`).join('; ')}`] : [])].join(' ')
}

async function load() {
  const turn = ++loading; const view = period(mode, day)
  try {
    const data = await api<{ jobs: Job[]; requests: Job[]; crews: string[]; pending?: PendingView[]; missing?: Missing[] }>(`/api/dispatch/board?from=${view.from}&to=${view.to}`)
    if (turn !== loading) return // a newer view was asked for while this one was on its way
    if (![data.jobs, data.requests, data.crews, data.pending ?? [], data.missing ?? []].every(Array.isArray)) throw new Error('Incomplete schedule. Please retry.')
    loadedView = `${view.from}:${view.to}`; failed = ''
    ;({ jobs, requests, crews } = data); pending = data.pending ?? []; fill('crew', 'All crews', [...crews.map((name): [string, string] => [name, name]), [UNASSIGNED, 'Unassigned']]); notice(missingText(data.missing ?? [])); render()
  } catch (caught) { if (turn !== loading) return
    loadedView = ''; jobs = []; requests = []; crews = []; pending = []
    failed = (caught as Error).message; render(); notice((caught as Error).message, caught instanceof ApiError && caught.status === 401) }
}
function go(nextDay: string, nextMode = mode) { day = nextDay; mode = nextMode; failed = ''; render(); void load() }

function open(job: Job | null, prefill?: Prefill) { jobDialog(ctx(), job, prefill) }
async function onSaved(saved: Job | null, openJob?: string) {
  if (saved && !saved.request) { const view = period(mode, day); if (saved.date > addDays(view.from, view.days - 1) || saved.lastDate < view.from) day = saved.date }
  await load()
  if (openJob && loadedView === viewKey()) {
    const found = [...requests, ...jobs].find((job) => job.id === openJob); if (found) return open(found)
    toast('That job is on another day. Search for it in Month view.')
  }
}

const views: Record<string, () => void> = {
  schedule: () => { window.scrollTo({ top: 0, behavior: 'smooth' }) }, requests: () => requestsPanel(requests, canAdd(), open), activity: () => void activityPanel(), systems: () => void systemsPanel(),
}
function bind() {
  document.addEventListener('click', (event) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>('[data-view],[data-job],[data-date],[data-add],[data-mode],[data-draft],[data-print]'); if (!target) return; const data = target.dataset
    if (data.view) views[data.view]()
    else if (data.job) { const job = jobs.find((item) => item.id === data.job); if (job) open(job) }
    else if (data.add) open(null, { date: data.add })
    else if (data.date) go(data.date, 'Day')
    else if (data.mode) go(day, data.mode as Mode)
    else if ('draft' in data) messagePanel(open)
    else if ('print' in data) window.print()
  })
  $('today').onclick = () => go(todayIs()); $('previous').onclick = () => go(stepDay(mode, day, -1)); $('next').onclick = () => go(stepDay(mode, day, 1)); $('new-job').onclick = () => open(null, { date: mode === 'Month' ? todayIs() : day })
  for (const id of ['find', 'service', 'crew', 'department']) $(id).addEventListener('input', render)
  const modal = $<HTMLDialogElement>('modal'); $('modal-close').onclick = () => modal.close()
  setInterval(() => { if (!document.hidden) void load() }, REFRESH_MS); document.addEventListener('visibilitychange', () => { if (!document.hidden) void load() })
}

async function start() {
  try { session = await api<Session>('/api/auth/session') }
  catch (caught) { boardNote('The calendar could not be loaded.', () => location.reload()); return notice((caught as Error).message, caught instanceof ApiError && caught.status === 401) }
  fill('service', 'All services', SERVICES.map((name) => [name, name])); fill('department', 'All departments', session.departments.map((d) => [d.key, d.name])); $('department-filter').hidden = session.departments.length < 2
  $<HTMLAnchorElement>('hub-link').href = session.hubUrl; $('admin-link').hidden = !session.user.admin && !session.departments.some((d) => d.role === 'manager'); $('new-job').hidden = !canAdd()
  bind(); render(); await load()
  if (!session.departments.length) notice('You do not have a department yet. Ask an administrator for calendar access.')
}
void start()
