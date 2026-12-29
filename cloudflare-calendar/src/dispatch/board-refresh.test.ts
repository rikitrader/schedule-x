import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules() })

it.each([true, false])('a failed refresh keeps the schedule and says how old it is; signed out clears it (phone %s)', async phone => {
  let retry: (() => void) | undefined
  let refresh: (() => void) | undefined
  const element = () => ({
    hidden: false, value: '', innerHTML: '', textContent: '', addEventListener: vi.fn(),
    replaceChildren() { this.innerHTML = '' }, insertAdjacentElement: vi.fn(), classList: { toggle: vi.fn() },
    firstElementChild: { insertAdjacentElement: (_where: string, button: { onclick: () => void }) => { retry = button.onclick } },
  })
  const elements = new Map<string, ReturnType<typeof element>>()
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, element())
    return elements.get(id)!
  }
  vi.stubGlobal('document', {
    body: { dataset: {} }, createElement: element, getElementById: get,
    addEventListener: vi.fn(), querySelectorAll: () => [],
  })
  vi.stubGlobal('window', { addEventListener: vi.fn() })
  vi.stubGlobal('matchMedia', () => ({ matches: phone }))
  vi.stubGlobal('setInterval', (fn: () => void) => { refresh = fn })
  const board = { jobs: [], requests: [], crews: [] }
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ departments: [{ key: 'operations', role: 'operator' }], user: { admin: false } }))
    .mockResolvedValueOnce(Response.json(board))
    .mockResolvedValueOnce(phone ? Response.json({ jobs: [] }) : Response.json({ error: 'Unavailable' }, { status: 503 }))
    .mockResolvedValueOnce(Response.json(board))
    .mockResolvedValueOnce(Response.json({ error: 'Sign in again' }, { status: 401 }))
    .mockResolvedValueOnce(Response.json(board))
  vi.stubGlobal('fetch', fetch)
  await import('./main')
  await vi.waitFor(() => expect(get('stats').textContent).toContain('in view'))
  expect(get('side').innerHTML).toContain('Scheduling assistant')
  refresh!()
  await vi.waitFor(() => expect(get('notice').textContent).toMatch(/^Not updated since \d/u))
  expect(get('side').innerHTML).toContain('Scheduling assistant'); expect(get('board').innerHTML).not.toContain('could not be loaded'); expect(get('stats').textContent).toContain('in view')
  refresh!()
  await vi.waitFor(() => expect(get('notice').hidden).toBe(true))
  refresh!()
  await vi.waitFor(() => expect(get('board').innerHTML).toContain('could not be loaded'))
  expect(get('side').innerHTML).toBe('')
  expect(get('stats').textContent).toBe('')
  retry!()
  await vi.waitFor(() => expect(get('stats').textContent).toContain('in view'))
  expect(get('notice').hidden).toBe(true)
})

it('changing week without signal and coming back still shows the schedule; an old copy says its day', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-03-02T20:00:00Z') })
  const element = () => ({ hidden: false, value: '', innerHTML: '', textContent: '', disabled: false, onclick: null as null | (() => void), addEventListener: vi.fn(), replaceChildren() { this.innerHTML = '' }, insertAdjacentElement: vi.fn(), classList: { toggle: vi.fn() }, firstElementChild: { insertAdjacentElement: vi.fn() } })
  const elements = new Map<string, ReturnType<typeof element>>(); const get = (id: string) => { if (!elements.has(id)) elements.set(id, element()); return elements.get(id)! }
  vi.stubGlobal('document', { body: { dataset: {} }, createElement: element, getElementById: get, addEventListener: vi.fn(), querySelectorAll: () => [] })
  vi.stubGlobal('window', { addEventListener: vi.fn() }); vi.stubGlobal('matchMedia', () => ({ matches: false })); vi.stubGlobal('setInterval', vi.fn())
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ departments: [{ key: 'operations', role: 'operator' }], user: { admin: false } })).mockResolvedValueOnce(Response.json({ jobs: [], requests: [], crews: [] })).mockRejectedValue(new TypeError('Failed to fetch')))
  await import('./main'); await vi.waitFor(() => expect(get('stats').textContent).toContain('in view'))
  vi.setSystemTime(new Date('2027-03-03T20:00:00Z'))
  get('next').onclick!(); await vi.waitFor(() => expect(get('board').innerHTML).toContain('could not be loaded'))
  get('previous').onclick!(); await vi.waitFor(() => expect(get('notice').textContent).toMatch(/^Not updated since Tue, Mar 2/u))
  expect(get('stats').textContent).toContain('in view'); expect(get('board').innerHTML).not.toContain('could not be loaded'); vi.useRealTimers()
})
