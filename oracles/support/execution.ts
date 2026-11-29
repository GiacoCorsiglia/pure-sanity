// The execution oracle's page side (docs/TESTING.md, "Oracles"), shared
// with `pnpm oracle:probe --execution`: a vector calls `__x(<category>)`
// when it runs; `run` inserts markup and reports which calls happened.
import type { Page } from 'playwright'
import type { Context } from '../../test/support/contexts.ts'

export type Mode = 'innerHTML' | 'source'

/** Contexts whose content can run: text-only and inert ones (template contents, html's head/body swap) are left out. */
export const CONTEXTS: Context[] = ['body', 'td', 'th', 'caption', 'form', 'table', 'tbody', 'thead', 'tfoot', 'tr', 'colgroup', 'select']

export const IN_PAGE = String.raw`
window.__hits = []
window.__x = (c) => { window.__hits.push(c) }
const isJs = (url) => { try { return new URL(url, document.baseURI).protocol === 'javascript:' } catch { return false } }
const hrefOf = (el) => el.getAttribute('href') ?? el.getAttributeNS('http://www.w3.org/1999/xlink', 'href')
// Only javascript: navigations may happen: any other link or form submission is cancelled, so the page stays.
document.addEventListener('click', (e) => { const a = e.target.closest?.('a, area'); if (a && !isJs(hrefOf(a) ?? '')) e.preventDefault() }, true)
document.addEventListener('submit', (e) => { const action = e.submitter?.getAttribute('formaction') ?? e.target.getAttribute('action'); if (!isJs(action ?? '')) e.preventDefault() }, true)
const EVENTS = ['click', 'dblclick', 'mousedown', 'mouseup', 'mouseover', 'mouseenter', 'mousemove', 'focus', 'focusin', 'blur', 'input', 'change', 'toggle', 'load', 'error', 'animationstart', 'transitionend', 'begin', 'pointerdown']
window.__activate = async (root) => {
  for (const el of [root, ...root.querySelectorAll('*')]) {
    for (const type of EVENTS) el.dispatchEvent(type === 'click' ? new MouseEvent('click', { bubbles: true, cancelable: true }) : new Event(type, { bubbles: true }))
    if (el instanceof HTMLFormElement && isJs(el.getAttribute('action') ?? '')) el.requestSubmit()
    if (el instanceof HTMLButtonElement && isJs(el.getAttribute('formaction') ?? '')) el.click()
  }
  await new Promise((r) => setTimeout(r, 60))
  return window.__hits.splice(0)
}
window.__insert = async (html, context) => {
  document.body.replaceChildren()
  window.__hits.length = 0
  const el = document.createElement(context)
  document.body.append(el)
  el.innerHTML = html
  return window.__activate(el)
}
`

const PAGE = (body: string): string => `<!DOCTYPE html><html><head><title>oracle</title></head><body>${body}</body></html>`

/** Inserts `html` (innerHTML into a `context` element, or as the page's source) and returns the `__x` calls that ran. */
export async function run(page: Page, html: string, context: Context, mode: Mode): Promise<string[]> {
  if (mode === 'innerHTML')
    return page.evaluate(([h, c]) => (window as unknown as { __insert(h: string, c: string): Promise<string[]> }).__insert(h, c), [html, context] as [
      string,
      string,
    ])
  await page.route('https://oracle.invalid/source', (route) => route.fulfill({ contentType: 'text/html', body: PAGE(html) }), { times: 1 })
  await page.goto('https://oracle.invalid/source')
  return page.evaluate(() => (window as unknown as { __activate(r: Element): Promise<string[]> }).__activate(document.body))
}

/** Adds the helpers to every document the page loads (the `source` mode navigates). */
export async function prepare(page: Page): Promise<void> {
  await page.addInitScript({ content: IN_PAGE })
  await page.reload()
}
