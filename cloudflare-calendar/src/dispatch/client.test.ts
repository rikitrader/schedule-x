import { afterEach, expect, it, vi } from 'vitest'
import { api } from './client'

afterEach(() => { vi.unstubAllGlobals() })
it.each(['<html>offline</html>', 'null', '{}', '[]'])('does not report a successful save for %s', async body => {
  vi.stubGlobal('fetch', async () => new Response(body))
  await expect(api('/api/dispatch/jobs', 'POST', {})).rejects.toThrow(/confirm/i)
})
it('only accepts no content for a delete', async () => {
  vi.stubGlobal('fetch', async () => new Response(null, { status: 204 }))
  await expect(api('/api/dispatch/jobs/a', 'DELETE')).resolves.toBeUndefined()
  await expect(api('/api/dispatch/jobs/a', 'PUT', {})).rejects.toThrow(/confirm/i)
})

it('accepts a saved job and a pending approval and preserves a 409 reason prompt', async () => {
  const saved = { job: { id: 'job-1' } }
  const pending = { pending: { requestId: 'CR-123' }, job: null }
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json(saved, { status: 201 }))
    .mockResolvedValueOnce(Response.json(pending, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ error: 'Explain', needsReason: true }, { status: 409 })))
  const save = () => api('/api/dispatch/jobs', 'POST', {})
  await expect(save()).resolves.toEqual(saved)
  await expect(save()).resolves.toEqual(pending)
  await expect(save()).rejects.toMatchObject({ status: 409, needsReason: true })
})
