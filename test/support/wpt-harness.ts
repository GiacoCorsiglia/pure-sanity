// Runs WPT sanitizer-api .html tests as written (their <script> blocks, and
// ./support/util.js when they load it) against the public API, with just
// enough testharness.js and DOM to do it:
// - `Sanitizer` is our class; `new Sanitizer('default')` is `new Sanitizer()`
//   (we have no presets);
// - `document.createElement(…)` gives an element whose setHTML /
//   setHTMLUnsafe call sanitize / sanitizeUnsafe (context 'body', which a div
//   parses like), with `{ sanitizer: 'default' }` mapped to no sanitizer for
//   setHTML and `new Sanitizer()` for setHTMLUnsafe; innerHTML is the output,
//   and querySelector ('tag' or '#id') looks in its parse;
// - nothing else: tests that need more (Document.parseHTML, appendHTML, …)
//   fail with a ReferenceError or TypeError, and the runner's baseline says why.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Sanitizer, sanitize, sanitizeUnsafe, type SanitizeOptions } from '../../src/index.ts'
import type { Element, Node } from '../../src/dom.ts'
import { TreeBuilder, toDom } from '../../src/tree/index.ts'
import { VENDOR_DIR } from './dat.ts'

export interface WptTest {
  name: string
  run: () => void
}

class AssertionError extends Error {
  override name = 'AssertionError'
}

function assert(ok: boolean, description: string | undefined, message: string): void {
  if (!ok) throw new AssertionError(`${description ? `${description}: ` : ''}${message}`)
}

const show = (v: unknown) => {
  try {
    return JSON.stringify(v) ?? String(v)
  } catch {
    return String(v)
  }
}

const HARNESS = {
  assert_true: (v: unknown, d?: string) => assert(v === true, d, `expected true, got ${show(v)}`),
  assert_false: (v: unknown, d?: string) => assert(v === false, d, `expected false, got ${show(v)}`),
  assert_equals: (a: unknown, b: unknown, d?: string) => assert(Object.is(a, b), d, `expected ${show(b)}, got ${show(a)}`),
  assert_not_equals: (a: unknown, b: unknown, d?: string) => assert(!Object.is(a, b), d, `got the disallowed value ${show(b)}`),
  assert_in_array: (v: unknown, list: unknown[], d?: string) => assert(list.includes(v), d, `${show(v)} not in ${show(list)}`),
  assert_own_property: (o: object, p: string, d?: string) => assert(Object.hasOwn(o, p), d, `expected own property ${p}`),
  // testharness.js compares own properties recursively, in any order.
  assert_object_equals: (a: unknown, b: unknown, d?: string) => assert(isDeepStrictEqual(a, b), d, `expected ${show(b)}, got ${show(a)}`),
  assert_throws_js: (type: new () => Error, f: () => void, d?: string) => {
    try {
      f()
    } catch (e) {
      assert(e instanceof type, d, `threw ${String(e)}, expected a ${type.name}`)
      return
    }
    assert(false, d, `did not throw (expected a ${type.name})`)
  },
}

/** The WPT `Sanitizer`: ours, with the 'default' preset read as no argument. */
class WptSanitizer extends Sanitizer {
  constructor(config?: unknown) {
    super(config === 'default' ? undefined : (config as ConstructorParameters<typeof Sanitizer>[0]))
  }
}

/** SetHTMLOptions -> SanitizeOptions. */
function options(o: unknown, safe: boolean): SanitizeOptions {
  const out: SanitizeOptions = {}
  if (o === undefined || o === null) return out
  const sanitizer = (o as { sanitizer?: unknown }).sanitizer
  if (sanitizer === 'default') {
    if (!safe) out.sanitizer = new Sanitizer()
  } else if (sanitizer !== undefined) out.sanitizer = sanitizer as SanitizeOptions['sanitizer']
  return out
}

const builder = new TreeBuilder()

class FakeAttributes {
  private readonly el: Element
  constructor(el: Element) {
    this.el = el
  }
  getAttribute(name: string): string | null {
    return this.el.attrs.find((a) => (a.prefix ? `${a.prefix}:${a.name}` : a.name) === name)?.value ?? null
  }
  hasAttribute(name: string): boolean {
    return this.getAttribute(name) !== null
  }
}

class FakeElement {
  innerHTML = ''
  setHTML(html: string, o?: unknown): void {
    this.innerHTML = sanitize(html, options(o, true))
  }
  setHTMLUnsafe(html: string, o?: unknown): void {
    this.innerHTML = sanitizeUnsafe(html, options(o, false))
  }
  /** 'tag' or '#id', in the parse of innerHTML. */
  querySelector(selector: string): FakeAttributes | null {
    const match = (e: Element) =>
      selector.startsWith('#') ? e.attrs.some((a) => a.name === 'id' && a.value === selector.slice(1)) : e.localName === selector
    const find = (nodes: Node[]): Element | null => {
      for (const n of nodes) {
        if (n.type !== 'element') continue
        if (match(n)) return n
        const found = find(n.children) ?? (n.content ? find(n.content.children) : null)
        if (found !== null) return found
      }
      return null
    }
    const el = find(toDom(builder.parseFragment(this.innerHTML, 'body')).children)
    return el === null ? null : new FakeAttributes(el)
  }
  appendChild(): void {}
  remove(): void {}
}

const document = {
  createElement: () => new FakeElement(),
  querySelector: (selector: string) => (selector === '#container' ? new FakeElement() : null),
}

/** The testharness tests of a vendored sanitizer-api .html file. */
export function loadWptTests(file: string): WptTest[] {
  const dir = join(VENDOR_DIR, 'sanitizer-api')
  const html = readFileSync(join(dir, file), 'utf8')
  let code = ''
  for (const m of html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)) {
    const attrs = m[1]!
    const src = /src="([^"]*)"/.exec(attrs)?.[1]
    if (src === './support/util.js') code += readFileSync(join(dir, 'support/util.js'), 'utf8') + '\n'
    else if (src === undefined && !/type=/.test(attrs)) code += m[2] + '\n'
  }
  const tests: WptTest[] = []
  const test = (f: (t: { add_cleanup(fn: () => void): void }) => void, name: string) => {
    tests.push({
      name,
      run: () => {
        const cleanups: (() => void)[] = []
        try {
          f({ add_cleanup: (fn) => cleanups.push(fn) })
        } finally {
          for (const fn of cleanups) fn()
        }
      },
    })
  }
  const globals: Record<string, unknown> = { ...HARNESS, test, Sanitizer: WptSanitizer, document }
  // Sloppy mode, as a classic script (some files assign undeclared loop variables).
  new Function(...Object.keys(globals), code)(...Object.values(globals))
  return tests
}
