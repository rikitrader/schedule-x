import { describe, expect, it } from 'vitest'
import { systemsHtml, type Systems } from './systems'

const good: Systems = { acculynx: { ok: true, ranAt: '2026-12-29T15:00:00Z' }, crm: { configured: true, delivered: 3055, pending: 0, failed: 0 }, crewApp: 4, assistant: true }
/** The status shown on one line. */
const status = (html: string, name: string) => { const row = html.split('<li>').find((part) => part.includes(`<b>${name}</b>`))!; return /class="pill pill-(\w+)">([^<]+)</u.exec(row)!.slice(1) }

describe('Workflow & setup screen', () => {
  it('shows five numbered cards with only the first one open', () => {
    const html = systemsHtml(good)
    expect([...html.matchAll(/<span class="num"[^>]*>(\d+)<\/span><h3>([^<]+)/gu)].map((m) => `${m[1]} ${m[2]}`)).toEqual(['01 Intake and triage', '02 AI review', '03 Confirm and sync', '04 Field and closeout', '05 Deployment'])
    expect(html.match(/<details open>/gu)).toHaveLength(1); expect(html.indexOf('<details open>')).toBe(html.indexOf('<details'))
  })
  it('gives every line an icon and a status', () => {
    for (const row of systemsHtml(good).split('<li>').slice(1)) { expect(row).toMatch(/^<svg/u); expect(row).toContain('class="pill') }
  })
  it('reports live connections as they are', () => {
    expect(status(systemsHtml(good), 'AccuLynx')).toEqual(['on', 'Working'])
    const bad = systemsHtml({ acculynx: { ok: false, ranAt: null }, crm: { configured: true, delivered: 1, pending: 2, failed: 3 }, crewApp: null, assistant: false })
    expect(status(bad, 'AccuLynx')).toEqual(['bad', 'Last run failed']); expect(status(bad, 'CRM')).toEqual(['bad', 'Partly working'])
    expect(status(bad, 'Crew app')).toEqual(['bad', 'No answer']); expect(status(bad, 'Message reader')).toEqual(['off', 'Disconnected'])
    const never = systemsHtml({ ...good, acculynx: { ok: null, ranAt: null } }); expect(status(never, 'AccuLynx')).toEqual(['warn', 'Not run yet']); expect(never).not.toContain('failed.')
    expect(status(systemsHtml({ ...good, acculynx: null }), 'AccuLynx')).toEqual(['off', 'Disconnected'])
  })
})
