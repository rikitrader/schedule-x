// A list of events stops at 5,000. It says so with `next`, and the same address with ?after=<next> gives the rest:
// without it the newest events are the ones that go missing, and nobody can tell.
export const EVENT_PAGE = 5000
/** The SQL that continues after the last event of the page before, and null for a value that is not one of ours. */
export function eventPage(after: string | null) {
  if (!after) return { sql: '', values: [] as string[] }
  const cut = after.indexOf('~'); const start = after.slice(0, cut); const id = after.slice(cut + 1)
  if (cut < 1 || start.length > 90 || !/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,191}$/u.test(id)) return null
  return { sql: ' AND (start_at>? OR (start_at=? AND id>?))', values: [start, start, id] }
}
export const EVENT_ORDER = ` ORDER BY start_at,id LIMIT ${EVENT_PAGE + 1}`
export function pageOf<T extends Record<string, unknown>>(rows: T[]) {
  if (rows.length <= EVENT_PAGE) return { rows }
  const page = rows.slice(0, EVENT_PAGE); const last = page[page.length - 1]; return { rows: page, next: `${last.start_at}~${last.id}` }
}
