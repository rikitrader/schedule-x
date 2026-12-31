// Calendar audit 2026-12-29, items C2, C3 and C10 on the screens. The whole page was also driven in a real browser.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { __resetHubCache } from '../hub'
import { as, count, makeEnv } from '../test/dispatch-world'
import { typedText } from './job-dialog'
import type { Job, PendingView } from './rules'
import { applyFilters, applyToPending, boardHtml, foundHtml, legendHtml } from './view'

beforeEach(() => { __resetHubCache(); vi.resetModules() }); afterEach(() => { vi.unstubAllGlobals() })
const DAY = '2027-03-02'; const all = { text: '', service: '', crew: '', department: '' }
const job = (id: string, extra: Partial<Job> = {}) => ({ id, request: false, departmentKey: 'operations', title: id, location: '', service: 'Repair', serviceGuessed: false, assignee: 'Crew A', status: 'Scheduled', notes: '', urgent: false, closeout: {}, details: '', fromAccuLynx: false, allDay: false, date: DAY, lastDate: DAY, time: 540, minutes: 60, ...extra }) as Job
const proposal = (title: string, extra: Partial<PendingView> = {}) => ({ requestId: 'CR-1', label: 'CR-1', eventId: null, kind: 'book', title, departmentKey: 'operations', date: DAY, lastDate: DAY, allDay: true, time: 0, minutes: 0, assignee: 'Crew A', service: 'Installation', ...extra }) as PendingView

it('C3 canceled jobs show when asked for, marked, and are never counted as booked', () => {
  const jobs = [job('Lee'), job('Kim', { status: 'Canceled' })]
  expect(applyFilters(jobs, all).map((j) => j.id)).toEqual(['Lee']); expect(applyFilters(jobs, { ...all, canceled: true })).toHaveLength(2)
  for (const text of ['pena', 'PEÑA', 'maria', 'María']) expect(applyFilters([job('PEÑA, María'), job('Lee')], { ...all, text }).map((j) => j.id), text).toEqual(['PEÑA, María'])
  for (const mode of ['Day', 'Week', 'Month'] as const) { const html = boardHtml(mode, DAY, DAY, jobs, false); expect(html).toMatch(/is-canceled" data-job="Kim"/u); expect(html).toContain('March 2, 1 job"') }
})

it('C10 proposals are in the month and obey the search and the filters; a removal is not a proposal to draw', () => {
  const pending = [proposal('Pat <b>'), proposal('Sam', { eventId: 'e1' }), proposal('Gone', { kind: 'cancel' })]; const html = boardHtml('Month', DAY, DAY, [], false, pending)
  expect(html).toContain('TENTATIVE: Pat &lt;b&gt;'); expect(html).toContain('data-job="e1"'); expect(html).not.toContain('Gone'); expect(html).toContain('0 jobs, 2 tentative')
  // F1: the asked day says TENTATIVE and until when; the booked day it would leave stays booked and only says a change waits.
  const week = boardHtml('Week', DAY, DAY, [job('Sam', { pending: [proposal('Sam', { eventId: 'Sam', kind: 'move', holdUntil: Date.UTC(2027, 1, 9, 18) })] })], false, [proposal('Sam', { eventId: 'Sam', kind: 'move', holdUntil: Date.UTC(2027, 1, 9, 18) })]); expect(week.match(/TENTATIVE until Tue 2\/9, 10:00 AM · CR-1/gu)).toHaveLength(1); expect(week).toContain('Change waiting · CR-1')
  expect(applyToPending(pending, { ...all, text: 'pat' }).map((p) => p.title)).toEqual(['Pat <b>']); expect(applyToPending(pending, { ...all, service: 'Repair' })).toEqual([]); expect(applyToPending(pending, { ...all, crew: 'Crew B' })).toEqual([]); expect(applyToPending(pending, { ...all, department: 'sales' })).toEqual([])
})

it('C10 Saturday and Sunday jobs each have a link to their own day', () => {
  expect(legendHtml('Week', '2027-03-06', { saturday: 0, sunday: 2 })).toMatch(/data-date="2027-03-07">2 Sunday jobs/u); expect(legendHtml('Week', '2027-03-06', { saturday: 1, sunday: 0 })).not.toContain('Sunday')
  expect(legendHtml('Week', '2027-03-06', { saturday: 0, sunday: 0 })).toContain('Week shows Mon–Fri'); expect(legendHtml('Day', '2027-03-06', { saturday: 1, sunday: 1 })).not.toContain('data-date')
})

it('C10 search results say the date and the status, and that there are more', () => {
  const html = foundHtml([job('Kim', { status: 'Canceled' }), job('Walt', { request: true, date: '' })], true); expect(html).toContain('Tue, Mar 2, 2027'); expect(html).toContain('Canceled'); expect(html).toContain('No date yet'); expect(html).toContain('Add another word'); expect(foundHtml([], false)).toContain('Nothing else')
})

it('C2 what somebody typed is kept in words when the job changed under them', () => {
  expect(typedText({ status: 'Confirmed', notes: 'call first', title: 'Lee', date: '' }, { status: 'Scheduled', notes: '', title: 'Lee', date: DAY })).toBe('Status: Confirmed; Field notes: call first; First day: (empty)'); expect(typedText({ a: '1' }, { a: '1' })).toBe('')
})

it('C10 closing with typed text asks first (Escape, X, Back, leaving the page); messages show inside the open dialog', async () => {
  const on: Record<string, (event: any) => void> = {}; const listen = (name: string, run: (event: any) => void) => { on[name] = run }
  const node = (): any => ({ textContent: '', innerHTML: '', hidden: true, classList: { toggle: vi.fn() }, parentElement: null, insertAdjacentElement(_: string, child: any) { child.parentElement = this } })
  const modal = { ...node(), open: false, showModal() { this.open = true }, close() { this.open = false }, addEventListener: listen }; const nodes: Record<string, any> = { modal }; const body = node()
  const history = { state: null as any, pushState: vi.fn((state: any) => { history.state = state }), back: vi.fn(() => { history.state = null }) }; const confirm = vi.fn(() => false)
  vi.stubGlobal('document', { body, getElementById: (id: string) => (nodes[id] ??= node()) }); vi.stubGlobal('window', { confirm, addEventListener: listen, setTimeout: () => 0 }); vi.stubGlobal('history', history)
  const client = await import('./client'); client.guardPanel(); let typed = false
  const escape = () => { const event = { key: 'Escape', preventDefault: vi.fn() }; on.keydown(event); expect(event.preventDefault).toHaveBeenCalled() }
  client.openPanel('Job', ''); client.holdText(() => typed); expect(history.pushState).toHaveBeenCalledTimes(1); client.toast('Copied.'); expect(nodes.toast.parentElement).toBe(modal)
  escape(); expect(confirm).not.toHaveBeenCalled(); expect(modal.open).toBe(false); expect(nodes.toast.parentElement).toBe(body)
  client.openPanel('Job', ''); client.holdText(() => typed); typed = true
  for (const close of [escape, () => nodes['modal-close'].onclick(), () => on.cancel({ preventDefault: vi.fn() }), () => { history.state = null; on.popstate({}); expect(history.state).toEqual({ panel: true }) }]) { confirm.mockClear(); close(); expect(confirm).toHaveBeenCalledTimes(1); expect(modal.open).toBe(true) }
  const leaving = { preventDefault: vi.fn() }; on.beforeunload(leaving); expect(leaving.preventDefault).toHaveBeenCalled()
  confirm.mockReturnValue(true); escape(); expect(modal.open).toBe(false); on.beforeunload(leaving); expect(leaving.preventDefault).toHaveBeenCalledTimes(1)
  client.openPanel('Activity', ''); confirm.mockClear(); escape(); expect(confirm).not.toHaveBeenCalled() // the next panel holds nothing
})

it('C10 a redraw leaves the same HTML alone and gives the keyboard back to the same button', async () => {
  const { draw, forget } = await import('./redraw'); let writes = 0; const focus = vi.fn(); const column = {}; const button = { hasAttribute: (n: string) => n === 'data-job', getAttribute: () => 'j1', closest: () => column, classList: { contains: () => false } }
  const root = { children: [{}, column], contains: (x: unknown) => x === button, set innerHTML(_: string) { writes += 1 }, querySelector: vi.fn(() => ({ focus })) } as any
  vi.stubGlobal('document', { activeElement: button, body: {} }); draw(root, 'a'); draw(root, 'a'); expect(writes).toBe(1); draw(root, 'b'); expect(writes).toBe(2); expect(root.querySelector).toHaveBeenLastCalledWith('.col:nth-child(2) [data-job="j1"]'); expect(focus).toHaveBeenCalledTimes(2)
  forget(root); draw(root, 'b'); expect(writes).toBe(3)
})

it('C10 taking away access needs a second, named click', async () => {
  const on = makeEnv(); on.CALENDAR_DB.raw.prepare("INSERT INTO calendar_grants (id,department_key,subject,role,created_by,created_at) VALUES ('g1','sales','someone@example.com','viewer','x','x')").run()
  const page = String((await as(on, 'owner')('GET', '/admin')).body); expect(page).toMatch(/<details class="sure"><summary>Remove access<\/summary><p>someone@example\.com will no longer see or change [^<]+<\/p><form method="post">.*?Yes, remove it<\/button><\/form><\/details>/su); expect(count(on, 'SELECT COUNT(*) FROM calendar_grants')).toBe(1)
})
