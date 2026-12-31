import { ApiError, api, closePanel, holdText, openPanel, panelError, toast, type Department } from './client'
import { CLOSEOUT, SERVICES, STATUSES, clock, shortDate, tentative, type Job, type Opening, type Status } from './rules'
import { esc, icon } from './view'

export type DialogContext = { departments: Department[]; crews: string[]; canEdit(department: string): boolean; canLead(department: string): boolean; onSaved(job: Job | null, openJob?: string): void; /** The job as it is now, from the server. null = it is gone. */ latest(job: Job): Promise<Job | null> }
export type Prefill = Partial<Pick<Job, 'title' | 'location' | 'service' | 'urgent' | 'notes' | 'date' | 'time' | 'assignee'>> & { hint?: string }

const NEXT: Partial<Record<Status, { to: Status; label: string }>> = {
  Scheduled: { to: 'Confirmed', label: 'Confirm with customer' }, Confirmed: { to: 'En route', label: 'Start driving' }, 'En route': { to: 'On site', label: 'Check in on site' }, 'On site': { to: 'Complete', label: 'Mark complete' },
}
const NEEDS_JOB = ['Installation', 'Repair']
const options = (values: Array<[string, string]>, selected: string) => values.map(([value, label]) => `<option value="${esc(value)}"${value === selected ? ' selected' : ''}>${esc(label)}</option>`).join('')
const same = (values: readonly string[]): Array<[string, string]> => values.map((value) => [value, value])
const toTime = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
const fromTime = (value: string) => (/^\d\d:\d\d$/u.test(value) ? Number(value.slice(0, 2)) * 60 + Number(value.slice(3)) : null)
/** First US phone number in the job's text, as digits. */
export function phoneIn(text: string) { const match = text.match(/(?:\+?1[ .-]?)?\(?([2-9]\d{2})\)?[ .-]?(\d{3})[ .-]?(\d{4})(?!\d)/u); return match ? `+1${match[1]}${match[2]}${match[3]}` : '' }

export function updateText(job: { service: string; location: string; status: string; date: string; time: number | null }) {
  const where = job.location || 'your property'; const when = job.date ? ` (${shortDate(job.date)}${job.time === null ? '' : `, ${clock(job.time)}`} PT)` : ''
  const state = job.status === 'Canceled' ? 'canceled' : job.date ? `${job.status.toLowerCase()}${when}` : 'waiting for a date'
  return `WCPR: ${job.service} at ${where} is ${state}. Please reply with any questions.`
}

type Typed = Record<string, string>
const FIELD: Record<string, string> = { title: 'Job', location: 'Address', service: 'Service', assignee: 'Assigned to', jobNumber: 'Job number', date: 'First day', lastDate: 'Last day', time: 'Start', minutes: 'Minutes', status: 'Status', departmentKey: 'Department', urgent: 'Urgent', notes: 'Field notes' }
/** The fields somebody changed since the form opened, in words: "Status: Confirmed; Field notes: call first". */
export const typedText = (now: Typed, before: Typed) => Object.keys(now).filter((name) => now[name] !== before[name]).map((name) => `${FIELD[name] ?? name}: ${now[name] || '(empty)'}`).join('; ')

export function jobDialog(ctx: DialogContext, job: Job | null, prefill: Prefill = {}) {
  const writable = ctx.departments.filter((d) => ctx.canEdit(d.key)); const department = job?.departmentKey ?? (writable.find((d) => d.key === 'operations') ?? writable[0])?.key ?? ''
  const edit = job ? ctx.canEdit(job.departmentKey) : true; const lead = job ? ctx.canLead(job.departmentKey) : false
  const value = { title: '', location: '', service: '' as Job['service'] | '', urgent: false, notes: '', assignee: '', date: '', time: 540, ...(job ?? {}), ...prefill }
  const noTime = Boolean(job?.allDay && prefill.time === undefined); const minutes = job && !job.allDay ? job.minutes : job ? '' : 60
  const status = prefill.date && job?.request ? 'Scheduled' : job?.status ?? 'Scheduled'
  const next = job && !job.request && edit ? NEXT[job.status] : undefined
  const chat = job?.notes.match(/https:\/\/chat\.wcpr\.pro\/[\w/-]+/u)?.[0] ?? ''
  const phone = job ? phoneIn(`${job.notes}\n${job.details}`) : ''; const spoken = job?.allDay ? `All day ${shortDate(job.date)}${job.lastDate > job.date ? ` to ${shortDate(job.lastDate)}` : ''}. To give one day a time, leave the last day blank and fill in start and minutes.` : ''
  const crews = [...new Set([...ctx.crews, ...(value.assignee ? [value.assignee] : [])])]
  const root = openPanel(!job ? (prefill.date === '' ? 'New request' : 'New job') : prefill.date ? 'Review proposed slot' : job.request ? 'Request details' : 'Job details', `
    ${job ? `<div class="quick">${phone ? `<a class="button" href="tel:${phone}">Call</a>` : ''}${job.location ? `<a class="button" target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(job.location)}">${icon('pin')} Directions</a>` : ''}${chat ? `<a class="button" target="_blank" rel="noopener" href="${esc(chat)}">Open chat</a>` : ''}${next ? `<button type="button" class="primary" id="next-step">${next.label}</button>` : ''}</div>` : ''}
    ${prefill.hint ? `<p class="hint">${esc(prefill.hint)}</p>` : ''}
    ${job?.pending?.length ? job.pending.map((p) => `<p class="hint pending-hint"><b>${p.kind === 'cancel' ? 'Pending approval' : esc(tentative(p))} · ${esc(p.label)}</b>: ${p.kind === 'cancel' ? 'cancel' : `${esc(shortDate(p.date))}${p.allDay ? ', all day' : `, ${clock(p.time)}`}${p.assignee ? `, ${esc(p.assignee)}` : ''}`}. Asked by ${esc(p.requester)}: ${esc(p.reason)}. The schedule below stays as it is until Work Orders approves.</p>`).join('') : ''}
    <form id="job-form" novalidate><fieldset${edit ? '' : ' disabled'}>
      <label>Job or customer<input name="title" maxlength="200" autocomplete="off" value="${esc(value.title)}"></label>
      <label>City or address<input name="location" maxlength="300" autocomplete="off" value="${esc(value.location)}"></label>
      <div class="pair"><label>Service<select name="service">${options([...(value.service ? [] : [['', 'Choose…'] as [string, string]]), ...same(SERVICES)], value.service)}</select></label><label>Assigned to<select name="assignee">${options([['', 'Nobody yet'], ...same(crews)], value.assignee)}</select></label></div>
      ${job?.serviceGuessed ? '<p class="hint">AccuLynx does not send a service, so this one is read from the notes. Saving settles it.</p>' : ''}
      <label id="job-number"${NEEDS_JOB.includes(value.service) ? '' : ' hidden'}>AccuLynx job number <span class="muted">${job?.acculynxJobId ? '(already linked, leave blank to keep it)' : '(crew work needs it for approval)'}</span><input name="jobNumber" inputmode="numeric" maxlength="12" autocomplete="off"></label>
      <div class="pair"><label>First day <span class="muted">(blank = request)</span><input name="date" type="date" value="${value.date}"></label><label>Last day <span class="muted">(blank = one day)</span><input name="lastDate" type="date" value="${job?.allDay && prefill.date === undefined && job.lastDate > job.date ? job.lastDate : ''}"></label></div>
      <p class="hint" id="days-hint" hidden></p>
      <div class="pair"><label>Start, Pacific time<input name="time" type="time" value="${noTime ? '' : toTime(value.time)}"></label><label>Minutes<input name="minutes" type="number" inputmode="numeric" min="15" max="720" step="15" value="${minutes}"></label></div>
      ${spoken ? `<p class="hint">${spoken}</p>` : ''}
      <button type="button" class="link" id="find-opening">Find this crew's next opening</button>
      <div class="pair"><label>Status<select name="status">${options(same(STATUSES), status)}</select></label><label>Department<select name="departmentKey">${options((edit ? writable : ctx.departments).map((d) => [d.key, d.name]), department)}</select></label></div>
      <label class="check"><input type="checkbox" name="urgent"${value.urgent ? ' checked' : ''}> Urgent: water coming in now</label>
      <label>Field notes<textarea name="notes" rows="4" maxlength="4000">${esc(value.notes)}</textarea></label>
    </fieldset>
    ${job?.details ? `<details><summary>From AccuLynx</summary><p class="hint">Changes here stay in dispatch and the CRM. AccuLynx itself is not changed. If the appointment moves there, it moves here, unless it was changed on the board: then the board copy is kept and the clash is logged.</p><pre>${esc(job.details)}</pre></details>` : ''}
    ${job && !job.request ? `<details${job.status === 'On site' || job.status === 'Complete' ? ' open' : ''}><summary>Closeout</summary><div class="closeout">${CLOSEOUT.map((step) => { const done = job.closeout[step.key]; return `<label class="check"><input type="checkbox" data-closeout="${step.key}"${done ? ' checked' : ''}${edit && (!step.lead || lead) ? '' : ' disabled'}><span>${step.label}${done ? `<small>${esc(done.by)}, ${new Date(done.at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</small>` : step.lead && !lead ? '<small>Manager only</small>' : ''}</span></label>` }).join('')}
      <p class="links"><a href="https://photos.wcpr.pro" target="_blank" rel="noopener">Job photos</a><a href="https://workorders.wcpr.pro" target="_blank" rel="noopener">Work orders</a><a href="https://crew.wcpr.pro" target="_blank" rel="noopener">Crew time clock</a></p></div></details>` : ''}
    <div id="draft-box" class="draft" hidden></div>
    <div class="actions">${edit ? `<button class="primary" id="save">${job ? 'Save' : 'Add'}</button>` : '<p class="hint">You can look at this department but not change it.</p>'}<button type="button" id="draft">Draft update</button>${job && edit && !job.fromAccuLynx && !job.id.startsWith('mail-') ? '<button type="button" class="danger" id="delete">Delete</button>' : ''}</div></form>`)
  const form = root.querySelector<HTMLFormElement>('#job-form')!; const field = <T extends HTMLInputElement>(name: string) => form.elements.namedItem(name) as T
  const started = { date: value.date, time: field('time').value, minutes: field('minutes').value, last: field('lastDate').value }
  const on = (selector: string, run: () => unknown) => root.querySelector(selector)?.addEventListener('click', run)
  // The version this dialog last saw; its own closeout and next-step saves move it forward.
  let version = job?.version

  async function send(method: string, path: string, body: unknown, message: string) {
    panelError(''); const buttons = [...root.querySelectorAll<HTMLButtonElement>('button')]; buttons.forEach((button) => { button.disabled = true })
    try {
      const saved = await api<{ job: Job | null; pending?: { label: string; message: string } } | undefined>(`/api/dispatch${path}`, method, body)
      // Production change: Work Orders holds it for approval; the board keeps the current schedule meanwhile.
      if (saved?.pending) { toast(saved.pending.message || `Sent for approval as ${saved.pending.label}.`); return { job: null } }
      if (job && saved?.job?.id === job.id && saved.job.version) version = saved.job.version
      toast(message); return { job: saved?.job ?? null }
    }
    catch (caught) { if (caught instanceof ApiError && caught.changed && job) offerLatest(caught); else if (caught instanceof ApiError && caught.duplicate) offerDuplicate(caught); else if (caught instanceof ApiError && caught.needsReason) offerReason(caught, method, path, body, message); else if (caught instanceof ApiError && caught.offDay && method !== 'DELETE') offerOffDay(caught, method, path, body, message); else panelError((caught as Error).message); return null }
    finally { buttons.forEach((button) => { button.disabled = false }) }
  }
  // Somebody saved this job first. Nothing typed here is lost: it comes along, as a note above the newest copy.
  function offerLatest(found: ApiError) {
    panelError(found.message); const box = document.createElement('span'); box.className = 'choice'; box.innerHTML = '<button type="button">Show the job as it is now</button>'; document.getElementById('modal-error')!.insertAdjacentElement('beforeend', box)
    const button = box.querySelector('button')!; button.onclick = async () => {
      button.disabled = true; const mine = typedText(values(), opened)
      try { const now = await ctx.latest(job!); if (!now) return panelError('This job is not on the calendar any more. Copy what you typed before you close this.'); ctx.onSaved(null); jobDialog(ctx, now, mine ? { hint: `Not saved yet. You typed: ${mine}` } : {}) }
      catch (caught) { panelError((caught as Error).message) }
    }
  }
  function offerDuplicate(found: ApiError) {
    panelError(found.message); const box = document.createElement('span'); box.className = 'choice'; box.innerHTML = '<button type="button">Open that one</button><button type="button">Add anyway</button>'; document.getElementById('modal-error')!.insertAdjacentElement('beforeend', box)
    const [open, anyway] = box.querySelectorAll('button'); open.onclick = () => ctx.onSaved(null, found.duplicate); anyway.onclick = () => void submit(true)
  }
  // A weekend or holiday date needs a reason; it goes to the audit log with the save.
  function offerOffDay(found: ApiError, method: string, path: string, body: unknown, message: string) {
    panelError(found.message); const box = document.createElement('span'); box.className = 'choice'; box.innerHTML = '<input type="text" maxlength="200" placeholder="Why this day (e.g. customer asked, storm)" aria-label="Reason to work this day"><button type="button">Save with this reason</button>'; document.getElementById('modal-error')!.insertAdjacentElement('beforeend', box)
    const input = box.querySelector('input')!; input.focus()
    box.querySelector('button')!.onclick = async () => { const reason = input.value.trim(); if (reason.length < 3) return input.focus(); const result = await send(method, path, { ...(body as Record<string, unknown>), offDay: { reason } }, message); if (result) { closePanel(); ctx.onSaved(result.job) } }
  }
  // A production schedule change needs a reason for the approver in Work Orders.
  function offerReason(found: ApiError, method: string, path: string, body: unknown, message: string) {
    panelError(found.message); const box = document.createElement('span'); box.className = 'choice'; box.innerHTML = '<input type="text" maxlength="300" placeholder="Why (e.g. material late, customer asked)" aria-label="Reason for this change"><button type="button">Send with this reason</button>'; document.getElementById('modal-error')!.insertAdjacentElement('beforeend', box)
    const input = box.querySelector('input')!; input.focus()
    box.querySelector('button')!.onclick = async () => {
      const reason = input.value.trim(); if (reason.length < 3) return input.focus()
      const result = method === 'DELETE' ? await send(method, `${path}${path.includes('?') ? '&' : '?'}reason=${encodeURIComponent(reason)}`, body, message) : await send(method, path, { ...(body as Record<string, unknown>), reason }, message)
      if (result) { closePanel(); ctx.onSaved(result.job) }
    }
  }
  async function submit(allowDuplicate = false) {
    const date = field('date').value; const last = field('lastDate').value; const time = fromTime(field('time').value); const length = Number(field('minutes').value)
    const body: Record<string, unknown> = { title: field('title').value.trim(), location: field('location').value, service: field('service').value, assignee: field('assignee').value, status: field('status').value, departmentKey: field('departmentKey').value, urgent: field('urgent').checked, notes: field('notes').value }
    if (!body.title) return panelError('Add the job or customer name.')
    if (!body.service) return panelError('Choose the service.') // no default: a tear-off left on Inspection would skip the approval
    const moved = !job || prefill.date !== undefined || date !== started.date || field('time').value !== started.time || field('minutes').value !== started.minutes || last !== started.last
    if (last && !date) return panelError('Pick the first day too.')
    if (last && last < date) return panelError('The last day is before the first day.')
    if (!date) { body.timing = null; if (length) body.minutes = length }
    else if (moved && (last > date || (noTime && time === null))) body.timing = { date, lastDate: last || date, time: null }
    else if (moved) {
      if (time === null) return panelError('Pick a start time.'); if (!Number.isInteger(length) || length < 15 || length > 720) return panelError('Minutes must be between 15 and 720.')
      body.timing = { date, time, minutes: length }
    }
    const jobNumber = field('jobNumber').value.trim(); if (jobNumber && NEEDS_JOB.includes(String(body.service))) body.jobNumber = jobNumber
    if (allowDuplicate) body.allowDuplicate = true
    if (version) body.baseVersion = version // refused (409) if someone saved this job since it was opened
    const result = await send(job ? 'PUT' : 'POST', job ? `/jobs/${encodeURIComponent(job.id)}` : '/jobs', body, job ? 'Saved.' : date ? 'Job added.' : 'Request added.')
    if (result) { closePanel(); ctx.onSaved(result.job) }
  }
  // Several days = one all-day entry; moving the first day moves the last one with it.
  const day = (value: string) => Date.parse(`${value}T12:00:00Z`); let first = field('date').value
  const several = () => { const from = field('date').value; const to = field('lastDate').value; const many = Boolean(from && to > from); const hint = root.querySelector<HTMLElement>('#days-hint')!; hint.hidden = !many; if (many) hint.textContent = `All day, ${Math.round((day(to) - day(from)) / 86_400_000) + 1} days in a row: ${shortDate(from)} to ${shortDate(to)}. The start time is not used; the crew app shows 7:00 AM.`; field('time').disabled = field('minutes').disabled = many; field('time').closest<HTMLElement>('.pair')!.style.display = many ? 'none' : '' }
  field('date').addEventListener('change', () => { const to = field('lastDate').value; const from = field('date').value; if (first && from && to > first) field('lastDate').value = new Date(day(to) + day(from) - day(first)).toISOString().slice(0, 10); first = from; several() })
  field('lastDate').addEventListener('change', several); several()
  field('service').addEventListener('change', () => { root.querySelector<HTMLElement>('#job-number')!.hidden = !NEEDS_JOB.includes(field('service').value) })
  form.onsubmit = (event) => { event.preventDefault(); void submit() }
  // Closeout ticks save by themselves; everything else typed here waits for Save.
  const values = (): Typed => Object.fromEntries([...form.querySelectorAll<HTMLInputElement>('input[name],select[name],textarea[name]')].map((input) => [input.name, input.type === 'checkbox' ? (input.checked ? 'yes' : 'no') : input.value]))
  const opened = values(); const typed = () => typedText(values(), opened) !== ''
  // A draft read from a message, or a note about text not saved yet, is worth keeping too.
  holdText(() => edit && (typed() || (!job && Boolean(prefill.title)) || Boolean(job && prefill.hint)))
  on('#next-step', async () => {
    if (prefill.date !== undefined || typed()) return panelError('Save your changes first. This button saves only the status.')
    const result = await send('PUT', `/jobs/${encodeURIComponent(job!.id)}`, { status: next!.to, ...(version ? { baseVersion: version } : {}) }, `${job!.title}: ${next!.to}`); if (result?.job) { ctx.onSaved(result.job); jobDialog(ctx, result.job) }
  })
  root.querySelectorAll<HTMLInputElement>('[data-closeout]').forEach((box) => { box.onchange = async () => { const result = await send('PUT', `/jobs/${encodeURIComponent(job!.id)}`, { closeout: { [box.dataset.closeout!]: box.checked }, ...(version ? { baseVersion: version } : {}) }, 'Closeout updated.'); if (result) ctx.onSaved(result.job); else box.checked = !box.checked } })
  on('#find-opening', async () => {
    const who = field('assignee').value; if (!who) return panelError('Pick who is going first.')
    const length = Number(field('minutes').value) || 60; panelError('')
    try {
      const { opening, crewDays } = await api<{ opening: Opening | null; crewDays?: boolean }>(`/api/dispatch/opening?assignee=${encodeURIComponent(who)}&minutes=${length}&service=${encodeURIComponent(field('service').value)}${job?.acculynxJobId ? `&job=${encodeURIComponent(job.acculynxJobId)}` : ''}`)
      if (!opening) return panelError(`${who} has no ${length}-minute opening in the next ${crewDays ? 'four weeks of days for this kind of work' : '14 days'}.`)
      field('date').value = first = opening.date; field('lastDate').value = ''; several(); field('time').value = toTime(opening.time); field('minutes').value = String(length); toast(`${who} is open ${shortDate(opening.date)} at ${clock(opening.time)}.`)
    } catch (caught) { panelError((caught as Error).message) }
  })
  on('#draft', () => {
    // Only the saved date is a date: not the one typed in the form, nor one still waiting for approval.
    if (!job || job.request) return panelError('Save the job with a date first.')
    if (job.pending?.length) return panelError('A change of this date is waiting for approval. Tell the customer once it is approved.')
    const message = updateText({ service: job.service, location: job.location, status: job.status, date: job.date, time: job.time }); const box = root.querySelector<HTMLElement>('#draft-box')!
    box.hidden = false; box.innerHTML = `<b>Customer update</b><p>${esc(message)}</p><small class="muted">Nothing is sent from here. Read it, then send it yourself.</small><span class="choice"><button type="button">Copy</button>${phone ? `<a class="button" href="sms:${phone}?&body=${encodeURIComponent(message)}">Open in Messages</a>` : ''}</span>`
    box.querySelector('button')!.onclick = () => navigator.clipboard.writeText(message).then(() => toast('Copied.'), () => panelError('Could not copy. Select the text instead.')); box.scrollIntoView({ block: 'nearest' })
  })
  on('#delete', async () => {
    const button = root.querySelector<HTMLButtonElement>('#delete')!; if (button.dataset.sure !== 'yes') { button.dataset.sure = 'yes'; button.textContent = 'Delete for good?'; return }
    if (await send('DELETE', `/jobs/${encodeURIComponent(job!.id)}${version ? `?version=${encodeURIComponent(version)}` : ''}`, undefined, 'Deleted.')) { closePanel(); ctx.onSaved(null) }
  })
}
