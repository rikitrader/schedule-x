// The board is drawn as one piece of HTML every minute and after every save. Drawing it again would take the keyboard focus
// away from the button somebody is on, so the same HTML is left alone, and otherwise the same button gets the focus back.
const drawn = new WeakMap<Element, string>()
const KEYS = ['data-job', 'data-date', 'data-add', 'data-found', 'data-view', 'data-draft', 'data-print']

/** A selector that finds this button again after a redraw, inside its own part of the page. */
export function selectorOf(button: Element, root: Element) {
  const key = KEYS.find((name) => button.hasAttribute(name)); if (!key) return null
  const column = button.closest('.col'); const nth = column ? [...root.children].indexOf(column) + 1 : 0
  return `${nth ? `.col:nth-child(${nth}) ` : ''}${button.classList.contains('date') ? '.date' : ''}[${key}=${JSON.stringify(button.getAttribute(key))}]`
}
const focusOn = (root: Element, selector: string | null) => { if (selector) root.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true }) }

export function draw(root: HTMLElement, html: string) {
  if (drawn.get(root) === html) return
  const active = document.activeElement; const again = active && active !== root && root.contains?.(active) ? selectorOf(active, root) : null
  root.innerHTML = html; drawn.set(root, html); focusOn(root, again)
}
/** Something else wrote into this part: the next draw writes it again. */
export const forget = (root: Element) => { drawn.delete(root) }

let last: { root: string; selector: string } | null = null
/** The button that opens a dialog; the board may be drawn again before the dialog closes. */
export function markFocus(button: Element) { const root = button.closest('#board,#side,#legend,#found'); const selector = root && selectorOf(button, root); last = root && selector ? { root: root.id, selector } : null }
/** Only when the focus went nowhere: at this moment it can still sit on a button of the dialog that just closed. */
export function focusAgain() { const active = document.activeElement; if (last && (!active || active === document.body || active.closest('dialog:not([open])'))) focusOn(document.getElementById(last.root)!, last.selector) }
