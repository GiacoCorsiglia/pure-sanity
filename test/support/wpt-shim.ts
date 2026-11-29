// Runs WPT testharness .html files as written, in Node, against a small shim
// (docs/TESTING.md, "How each suite runs"). The shim provides:
//
// - `test`, `promise_test`, `async_test` and the `assert_*` functions;
// - `Sanitizer` (ours);
// - a read-only `document` for the test page's own elements, so
//   `document.querySelector("script[type=…]").textContent` reads a test's
//   data as in a browser;
// - `document.createElement(name)`, whose element maps `setHTML` and
//   `setHTMLUnsafe` to sanitize() and sanitizeUnsafe() with the element as
//   the context, and whose children are our output reparsed (what the
//   browser's DOM would hold);
// - the page's support scripts, with the three helpers of
//   support/html5lib-testcase-support.js that build and compare DOM trees
//   replaced: those compare our output, reparsed, with the expected tree
//   normalized by SPEC's rules (test/support/spec-normalize.ts).
//
// Nothing more: a test that needs a live DOM (mutation, events, form owners,
// shadow roots, custom elements), another document, `Document.parseHTML` or
// Trusted Types fails, and its baseline entry says why.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Sanitizer, sanitize, sanitizeUnsafe } from '../../src/index.ts'
import { parseHtmlFragment, tokenizeHtml } from '../../src/parser.ts'
import { mapContext, type Context } from './contexts.ts'
import { parseDump, type DumpNode, type ElementNode } from './dump.ts'
import { attrName, serializeDump } from './serialize-dump.ts'
import { expectedTree, outputTree } from './wpt-dump.ts'

export interface WptTest {
  name: string
  run: () => Promise<void>
}

export class AssertionError extends Error {
  override name = 'AssertionError'
}

function check(ok: boolean, description: string | undefined, message: string): void {
  if (!ok) throw new AssertionError(`${description ? `${description}: ` : ''}${message}`)
}

const show = (v: unknown): string => {
  if (v instanceof ShimNode) return String(v)
  try {
    return JSON.stringify(v) ?? String(v)
  } catch {
    return String(v)
  }
}

const ASSERTS = {
  assert_true: (v: unknown, d?: string) => check(v === true, d, `expected true, got ${show(v)}`),
  assert_false: (v: unknown, d?: string) => check(v === false, d, `expected false, got ${show(v)}`),
  assert_equals: (a: unknown, b: unknown, d?: string) => check(Object.is(a, b), d, `expected ${show(b)}, got ${show(a)}`),
  assert_not_equals: (a: unknown, b: unknown, d?: string) => check(!Object.is(a, b), d, `got the disallowed value ${show(b)}`),
  assert_in_array: (v: unknown, list: unknown[], d?: string) => check(list.includes(v), d, `${show(v)} not in ${show(list)}`),
  assert_own_property: (o: object, p: string, d?: string) => check(Object.hasOwn(o, p), d, `expected own property ${p}`),
  assert_greater_than: (a: number, b: number, d?: string) => check(a > b, d, `expected ${a} > ${b}`),
  // testharness.js compares own properties recursively, in any order.
  assert_object_equals: (a: unknown, b: unknown, d?: string) => check(isDeepStrictEqual(a, b), d, `expected ${show(b)}, got ${show(a)}`),
  assert_array_equals: (a: unknown[], b: unknown[], d?: string) =>
    check(Array.isArray(a) && a.length === b.length && a.every((x, i) => Object.is(x, b[i])), d, `expected ${show(b)}, got ${show(a)}`),
  assert_throws_js: (type: new () => Error, f: () => void, d?: string) => {
    try {
      f()
    } catch (e) {
      check(e instanceof type, d, `threw ${String(e)}, expected a ${type.name}`)
      return
    }
    check(false, d, `did not throw (expected a ${type.name})`)
  },
  assert_unreached: (d?: string) => check(false, d, 'reached unreachable code'),
}

// ---- Nodes: read-only views of a dump tree ----

const NS_URI = { html: 'http://www.w3.org/1999/xhtml', svg: 'http://www.w3.org/2000/svg', math: 'http://www.w3.org/1998/Math/MathML' }
const ATTR_NS: Record<string, string> = {
  xlink: 'http://www.w3.org/1999/xlink',
  xml: 'http://www.w3.org/XML/1998/namespace',
  xmlns: 'http://www.w3.org/2000/xmlns/',
}

/** One wrapper per dump node, so that `a.firstChild === a.firstChild`. */
const wrappers = new WeakMap<DumpNode, ShimNode>()
const wrap = (n: DumpNode, parent: ShimNode | null): ShimNode => {
  let w = wrappers.get(n)
  if (!w) wrappers.set(n, (w = new ShimNode(n, parent)))
  return w
}

class ShimNode {
  readonly #node: DumpNode | null
  readonly parentNode: ShimNode | null
  constructor(node: DumpNode | null, parent: ShimNode | null) {
    this.#node = node
    this.parentNode = parent
  }
  /** The node this wraps (a created element computes its own). */
  protected get dump(): DumpNode {
    return this.#node!
  }
  get nodeType(): number {
    return { element: 1, text: 3, pi: 7, comment: 8, doctype: 10 }[this.dump.type]
  }
  get nodeName(): string {
    const d = this.dump
    switch (d.type) {
      case 'element':
        return d.ns === 'html' ? d.name.toUpperCase() : d.name
      case 'pi':
        return d.target
      case 'doctype':
        return d.raw.split(' ')[0]!
      default:
        return `#${d.type}`
    }
  }
  get tagName(): string | undefined {
    return this.dump.type === 'element' ? this.nodeName : undefined
  }
  get localName(): string | null {
    const d = this.dump
    return d.type === 'element' ? d.name : null
  }
  get namespaceURI(): string | null {
    const d = this.dump
    return d.type === 'element' ? NS_URI[d.ns] : null
  }
  get data(): string | undefined {
    const d = this.dump
    return d.type === 'text' || d.type === 'comment' || d.type === 'pi' ? d.data : undefined
  }
  get nodeValue(): string | null {
    return this.data ?? null
  }
  get target(): string | undefined {
    const d = this.dump
    return d.type === 'pi' ? d.target : undefined
  }
  get childNodes(): ShimNode[] {
    const d = this.dump
    return d.type === 'element' ? d.children.map((c) => wrap(c, this)) : []
  }
  get firstChild(): ShimNode | null {
    return this.childNodes[0] ?? null
  }
  get lastChild(): ShimNode | null {
    return this.childNodes.at(-1) ?? null
  }
  get children(): ShimNode[] {
    return this.childNodes.filter((c) => c.nodeType === 1)
  }
  get firstElementChild(): ShimNode | null {
    return this.children[0] ?? null
  }
  get childElementCount(): number {
    return this.children.length
  }
  /** A template's contents, as a node whose children they are. */
  get content(): ShimNode | undefined {
    const d = this.dump
    if (d.type !== 'element' || d.ns !== 'html' || d.name !== 'template') return undefined
    d.content ??= []
    return wrap({ type: 'element', ns: 'html', name: '#document-fragment', attrs: [], children: d.content }, null)
  }
  get textContent(): string | null {
    const d = this.dump
    if (d.type === 'doctype') return null
    if (d.type !== 'element') return d.data
    const text = (nodes: DumpNode[]): string => nodes.map((n) => (n.type === 'text' ? n.data : n.type === 'element' ? text(n.children) : '')).join('')
    return text(d.children)
  }
  get innerHTML(): string | undefined {
    const d = this.dump
    if (d.type !== 'element') return undefined
    const children = d.ns === 'html' && d.name === 'template' ? (d.content ?? []) : d.children
    return serializeDump(children, d.ns === 'html' ? d.name : null, { scripting: true })
  }
  get outerHTML(): string | undefined {
    return this.dump.type === 'element' ? serializeDump([this.dump], null, { scripting: true }) : undefined
  }
  get attributes(): { name: string; localName: string; value: string; namespaceURI: string | null }[] {
    const d = this.dump
    if (d.type !== 'element') return []
    return d.attrs.map(([k, value]) => {
      const sp = k.indexOf(' ')
      const localName = sp < 0 ? k : k.slice(sp + 1)
      const namespaceURI = sp < 0 ? (k === 'xmlns' ? ATTR_NS.xmlns! : null) : (ATTR_NS[k.slice(0, sp)] ?? null)
      return { name: attrName(k), localName, value, namespaceURI }
    })
  }
  getAttributeNames(): string[] {
    return this.attributes.map((a) => a.name)
  }
  getAttribute(name: string): string | null {
    const d = this.dump
    if (d.type !== 'element') return null
    const want = d.ns === 'html' ? name.toLowerCase() : name
    return d.attrs.find(([k]) => attrName(k) === want)?.[1] ?? null
  }
  hasAttribute(name: string): boolean {
    return this.getAttribute(name) !== null
  }
  get id(): string {
    return this.getAttribute('id') ?? ''
  }
  /** The element's inline style (a minimal CSSOM; see ShimStyle). */
  get style(): ShimStyle | undefined {
    const d = this.dump
    if (d.type !== 'element') return undefined
    let style = styles.get(d)
    if (!style) styles.set(d, (style = new ShimStyle(this.getAttribute('style') ?? '')))
    return style
  }
  set style(cssText: string) {
    this.style!.cssText = String(cssText)
  }
  querySelectorAll(selector: string): ShimNode[] {
    const matches = compileSelector(selector)
    const out: ShimNode[] = []
    // Descendants in tree order; like the DOM, not into template contents.
    const walk = (node: ShimNode, ancestors: ShimNode[]): void => {
      for (const c of node.children) {
        if (matches(c, ancestors)) out.push(c)
        walk(c, [c, ...ancestors])
      }
    }
    walk(this, [])
    return out
  }
  querySelector(selector: string): ShimNode | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
  // A detached element and one attached to the page sanitize alike, so
  // attaching records nothing; a test that looks for its effects (events,
  // loads, navigation) fails on those.
  appendChild<T>(child: T): T {
    return child
  }
  append(): void {}
  remove(): void {}
  toString(): string {
    return this.nodeType === 1 ? `<${this.localName}>` : `[${this.nodeName}]`
  }
}

/** The inline styles of the elements, by node (created on first use). */
const styles = new WeakMap<DumpNode, ShimStyle>()
/** The inline styles read or written while the page being loaded runs its scripts (for CSS crash tests). */
let styleLog: string[] = []

const STYLE_PROXY: ProxyHandler<ShimStyle> = {
  get(target, key, receiver) {
    if (typeof key === 'string' && !(key in target) && /^[a-z][a-zA-Z]*$/.test(key)) {
      return target.getPropertyValue(key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`))
    }
    return Reflect.get(target, key, receiver)
  },
}

/**
 * A minimal CSSOM `CSSStyleDeclaration` (docs/TESTING.md, "How each suite
 * runs", CSS WPT): it holds the declarations' source, and reads a property
 * back as SPEC §4's canonical value, through `sanitize()` with a `style`
 * rule allowing that property. No property grammar is checked and no
 * shorthand is expanded, so tests that rely on those fail.
 */
class ShimStyle {
  cssText: string
  constructor(cssText: string) {
    this.cssText = cssText
    styleLog.push(cssText)
    // A proxy, for the camelCase property reads (`style.backgroundImage`).
    return new Proxy(this, STYLE_PROXY)
  }
  setProperty(name: string, value: string, priority = ''): void {
    this.cssText += `; ${name}: ${value}${priority === 'important' ? ' !important' : ''}`
    styleLog.push(this.cssText)
  }
  getPropertyValue(name: string): string {
    return canonicalStyleValue(this.cssText, name) ?? ''
  }
}

/** The canonical value of `name` in a style attribute holding `cssText`, or null when it is dropped. */
export function canonicalStyleValue(cssText: string, name: string): string | null {
  const attr = cssText.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
  const sanitizer = { elements: [{ name: 'div', attributes: [{ name: 'style', $value: { type: 'style' as const, properties: [name] } }] }] }
  let out: string
  try {
    out = sanitize(`<div style="${attr}"></div>`, { sanitizer, context: 'body' })
  } catch {
    return null // a name the style rule doesn't accept
  }
  const value = new ShimElement('body')
  value.html = out
  const decl = value.firstElementChild?.getAttribute('style') ?? ''
  // The kept declaration: `name: value;` or `name: value !important;`.
  const m = /^[^:]*: (.*?)(?: !important)?;$/.exec(decl)
  return m ? m[1]! : null
}

/** An element made by `document.createElement`: an HTML element of a SPEC context. */
class ShimElement extends ShimNode {
  readonly name: string
  readonly context: Context
  /** The markup our sanitizer returned (or that `innerHTML` was set to). */
  html = ''
  #tree: { html: string; node: ElementNode } | null = null
  constructor(name: string) {
    super(null, null)
    const mapped = mapContext(name.toLowerCase())
    if ('skip' in mapped) throw new AssertionError(`the shim has no element <${name}>: ${mapped.skip}`)
    this.name = name.toLowerCase()
    this.context = mapped.context
  }
  protected override get dump(): ElementNode {
    if (this.#tree?.html !== this.html) {
      const children = parseDump(parseHtmlFragment(this.html, this.context, { scripting: true }))
      this.#tree = { html: this.html, node: { type: 'element', ns: 'html', name: this.name, attrs: [], children } }
    }
    return this.#tree.node
  }
  override get innerHTML(): string {
    return this.html
  }
  override set innerHTML(html: string) {
    this.html = html
  }
  setHTML(html: string, options?: unknown): void {
    this.html = sanitize(html, { ...(options as object), context: this.context })
  }
  setHTMLUnsafe(html: string, options?: unknown): void {
    this.html = sanitizeUnsafe(html, { ...(options as object), context: this.context })
  }
}

/** The tree `build_node_tree` would have built under a created element. */
class ExpectedTree {
  readonly context: Context
  readonly document: string
  constructor(context: Context, document: string) {
    this.context = context
    this.document = document
  }
}

// ---- Selectors: compound selectors, descendant combinators and lists ----

function compileSelector(selector: string): (el: ShimNode, ancestors: ShimNode[]) => boolean {
  const unsupported = (): never => {
    throw new AssertionError(`the shim's selectors don't support ${JSON.stringify(selector)}`)
  }
  const compound = (source: string): ((el: ShimNode) => boolean) => {
    const tests: ((el: ShimNode) => boolean)[] = []
    let rest = source
    const tag = /^(\*|[a-zA-Z][\w-]*)/.exec(rest)?.[1]
    if (tag !== undefined) {
      if (tag !== '*') tests.push((el) => el.localName === (el.namespaceURI === NS_URI.html ? tag.toLowerCase() : tag))
      rest = rest.slice(tag.length)
    }
    while (rest) {
      let m: RegExpExecArray | null
      if ((m = /^#([\w-]+)/.exec(rest))) {
        const id = m[1]!
        tests.push((el) => el.getAttribute('id') === id)
      } else if ((m = /^\.([\w-]+)/.exec(rest))) {
        const cls = m[1]!
        tests.push((el) => (el.getAttribute('class') ?? '').split(/\s+/).includes(cls))
      } else if ((m = /^\[\s*([\w:-]+)\s*(?:=\s*("[^"]*"|'[^']*'|[^\]\s]+)\s*)?\]/.exec(rest))) {
        const name = m[1]!
        const raw = m[2]
        const value = raw === undefined ? undefined : /^["']/.test(raw) ? raw.slice(1, -1) : raw
        tests.push((el) => {
          const v = el.getAttribute(name)
          return v !== null && (value === undefined || v === value)
        })
      } else {
        return unsupported()
      }
      rest = rest.slice(m[0].length)
    }
    if (!source) unsupported()
    return (el) => tests.every((t) => t(el))
  }
  const groups = selector.split(',').map((group) => group.trim().split(/\s+/).map(compound))
  return (el, ancestors) =>
    groups.some((compounds) => {
      if (!compounds.at(-1)!(el)) return false
      let i = compounds.length - 2
      for (const a of ancestors) if (i >= 0 && compounds[i]!(a)) i--
      return i < 0
    })
}

// ---- The test page ----

/**
 * The test page's elements, flat, in source order: a raw-text element
 * (`<script>`, `<style>`, …) holds its text, and others hold nothing. Enough
 * for `getElementById` and `querySelector(All)` over a page's own data and
 * containers; a whole-document parse can't serve here, because the dump
 * format is ambiguous for text holding dump lines, which is what WPT pages
 * keep in their scripts. Script data escapes (`<!--<script>`) are not
 * followed: no page in the suite uses them.
 */
function pageElements(html: string): ElementNode[] {
  const out: ElementNode[] = []
  let i = 0
  while (i < html.length) {
    const lt = html.indexOf('<', i)
    if (lt < 0) break
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4)
      i = end < 0 ? html.length : end + 3
      continue
    }
    if (!/[a-zA-Z]/.test(html[lt + 1] ?? '')) {
      i = lt + 1
      continue
    }
    // The start tag, to its `>` outside quotes, read by our tokenizer.
    let j = lt + 1
    for (let quote = ''; j < html.length; j++) {
      const c = html[j]!
      if (quote) quote = c === quote ? '' : quote
      else if (c === '"' || c === "'") quote = c
      else if (c === '>') break
    }
    const token = tokenizeHtml(html.slice(lt, j + 1), { initialState: 'Data state' })[0]
    i = j + 1
    if (token?.[0] !== 'StartTag') continue
    const name = token[1]
    const el: ElementNode = { type: 'element', ns: 'html', name, attrs: Object.entries(token[2]), children: [] }
    out.push(el)
    if (RAW_TEXT_PAGE.has(name)) {
      const end = html.toLowerCase().indexOf(`</${name}`, i)
      const text = html.slice(i, end < 0 ? html.length : end)
      if (text) el.children.push({ type: 'text', data: text })
      i = end < 0 ? html.length : end
    }
  }
  return out
}
const RAW_TEXT_PAGE = new Set(['script', 'style', 'textarea', 'title', 'xmp'])

function pageDocument(html: string) {
  const elements = pageElements(html)
  for (const name of ['html', 'head', 'body']) {
    if (!elements.some((e) => e.name === name)) elements.push({ type: 'element', ns: 'html', name, attrs: [], children: [] })
  }
  const root = wrap({ type: 'element', ns: 'html', name: '#document', attrs: [], children: elements }, null)
  const document = {
    createElement: (name: string) => new ShimElement(name),
    querySelector: (s: string) => root.querySelector(s),
    querySelectorAll: (s: string) => root.querySelectorAll(s),
    getElementById: (id: string) => root.querySelectorAll('*').find((el) => el.getAttribute('id') === id) ?? null,
    get documentElement() {
      return root.querySelector('html')
    },
    get head() {
      return root.querySelector('head')
    },
    get body() {
      return root.querySelector('body')
    },
  }
  return { root, document }
}

/** Support scripts the shim loads from the suite, by `src`. The others (testharness.js, …) are the shim. */
const SUPPORT = new Set(['support/util.js', 'support/html5lib-testcase-support.js', '/mathml/support/mathml-fragments.js'])

/**
 * Runs one test: `'pass'`, or the error it failed with. A test that never
 * finishes (an async_test waiting on an event the shim doesn't fire) times
 * out; the timer is not unref'd, so it keeps the process alive until then.
 */
export async function runWptTest(t: WptTest): Promise<string> {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([t.run(), new Promise((_, rej) => (timer = setTimeout(() => rej(new Error('timed out after 5 s')), 5000)))])
    return 'pass'
  } catch (e) {
    return `${(e as Error)?.name ?? 'Error'}: ${(e as Error)?.message ?? String(e)}`.slice(0, 2000)
  } finally {
    clearTimeout(timer)
  }
}

export interface WptPage {
  tests: WptTest[]
  /** The CSS the page holds or set while loading: `<style>` contents, and inline styles as read or written. */
  css: () => string[]
}

/** The testharness tests of one .html file, after its scripts ran. */
export function loadWptPage(path: string): WptPage {
  const dir = dirname(path)
  const log: string[] = (styleLog = [])
  const { root, document } = pageDocument(readFileSync(path, 'utf8'))
  let code = ''
  // The page's classic scripts, in order, as the browser would run them.
  for (const script of root.querySelectorAll('script')) {
    const type = script.getAttribute('type')
    if (type !== null && type !== '' && !/^(text|application)\/javascript$/i.test(type)) continue
    const src = script.getAttribute('src')?.replace(/^\.\//, '')
    if (src === undefined) {
      code += `${script.textContent}\n`
      continue
    }
    if (!SUPPORT.has(src)) continue
    // A root-relative `src` is under the suite's root, the page's directory's parent.
    code += `${readFileSync(src.startsWith('/') ? join(dir, '..', src) : join(dir, src), 'utf8')}\n`
    // Our versions of the helpers that build and compare DOM trees. The
    // assignments run after the file's function declarations, so they win.
    if (src === 'support/html5lib-testcase-support.js') {
      code += 'build_node_tree = __build_node_tree; assert_subtree_equals = __assert_subtree_equals; assert_testcase = __assert_testcase;\n'
    }
  }
  const tests: WptTest[] = []
  const add = (name: string, body: (t: TestHandle) => unknown): void => {
    tests.push({
      name,
      run: async () => {
        const t = new TestHandle()
        try {
          await body(t)
          await t.finished
        } finally {
          for (const fn of t.cleanups) fn()
        }
      },
    })
  }
  const treeOf = (x: unknown): string => {
    if (x instanceof ShimElement) return outputTree(x.html, x.context)
    if (x instanceof ExpectedTree) return expectedTree(x.document, x.context)
    throw new AssertionError(`the shim compares only the children of elements it created (got ${show(x)})`)
  }
  const buildNodeTree = (node: unknown, documentString: string | undefined): ExpectedTree => {
    if (!(node instanceof ShimElement) || node.html !== '') {
      throw new AssertionError('the shim builds expected trees only under empty created elements')
    }
    return new ExpectedTree(node.context, documentString ?? '')
  }
  const assertSubtreeEquals = (a: unknown, b: unknown): void => {
    const [got, want] = [treeOf(a), treeOf(b)]
    check(got === want, undefined, `expected\n${want}\ngot\n${got}`)
  }
  const globals: Record<string, unknown> = {
    ...ASSERTS,
    test: (f: (t: TestHandle) => void, name: string) => add(name, (t) => (f(t), t.done())),
    promise_test: (f: (t: TestHandle) => Promise<unknown>, name: string) => add(name, async (t) => (await f(t), t.done())),
    async_test: (f: (t: TestHandle) => void, name: string) => add(name, (t) => f(t)),
    setup: () => {},
    Sanitizer,
    document,
    Node: {
      ELEMENT_NODE: 1,
      ATTRIBUTE_NODE: 2,
      TEXT_NODE: 3,
      PROCESSING_INSTRUCTION_NODE: 7,
      COMMENT_NODE: 8,
      DOCUMENT_NODE: 9,
      DOCUMENT_TYPE_NODE: 10,
      DOCUMENT_FRAGMENT_NODE: 11,
    },
    // No server: a test that fetches fails, instead of reaching Node's fetch.
    fetch: () => {
      throw new AssertionError('the shim has no server to fetch from')
    },
    __build_node_tree: buildNodeTree,
    __assert_subtree_equals: assertSubtreeEquals,
    __assert_testcase: (node: unknown, testcase: Record<string, string>) => {
      assertSubtreeEquals(node, buildNodeTree(new ShimElement(testcase['document-fragment'] ?? 'div'), testcase.document))
    },
  }
  // Sloppy mode, as a classic script (some files assign undeclared variables).
  new Function(...Object.keys(globals), code)(...Object.values(globals))
  const sheets = root.querySelectorAll('style').map((el) => el.textContent ?? '')
  return { tests, css: () => [...sheets, ...log] }
}

class TestHandle {
  readonly cleanups: (() => void)[] = []
  private resolve!: () => void
  private reject!: (e: unknown) => void
  readonly finished = new Promise<void>((res, rej) => {
    this.resolve = res
    this.reject = rej
  })
  add_cleanup(fn: () => void): void {
    this.cleanups.push(fn)
  }
  done(): void {
    this.resolve()
  }
  step<T>(f: () => T): T | undefined {
    try {
      return f()
    } catch (e) {
      this.reject(e)
      return undefined
    }
  }
  step_func(f: (...a: unknown[]) => unknown): (...a: unknown[]) => unknown {
    return (...a) => this.step(() => f(...a))
  }
  step_func_done(f?: (...a: unknown[]) => void): (...a: unknown[]) => void {
    return (...a) => {
      try {
        f?.(...a)
        this.resolve()
      } catch (e) {
        this.reject(e)
      }
    }
  }
  unreached_func(d?: string): () => void {
    return () => this.reject(new AssertionError(d ?? 'reached unreachable code'))
  }
}
