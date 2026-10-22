// Execution oracle (verification tier 4): sanitized output, put into a live
// page in Chromium, Firefox and WebKit, must never run script.
//
//   pnpm fuzz:xss                         # 2,000 inputs, every config, both modes, every browser
//   pnpm fuzz:xss --runs 20000 --seed 7 --configs default,extensions --browsers chromium
//   pnpm fuzz:xss --probe '<img src=x onerror=alert(1)>'
//
// Inputs: known XSS vectors and mXSS patterns, and seeded mutations of them
// plus generated markup (test/support/html-arbitrary.ts). Each is sanitized
// with sanitize() under each config (context "body", which parses like the
// <div>s it goes into), and the distinct
// outputs are inserted in batches two ways:
//   - innerHTML: into <div>s of a loaded page (scripts inert, handlers live);
//   - server-rendered: as the page source itself (scripts would run while
//     parsing), one navigation per batch.
// Then every element gets the usual events dispatched (click, focus, mouse,
// load/error, toggle, animation, …), links and submit buttons are activated
// (javascript: URLs run; other navigations are cancelled in the page), and
// the page waits for subresource errors (every request gets a 404).
//
// "Executes" is detected four ways, any frame: hooks on alert/confirm/
// prompt/print/eval/Function/string timers/fetch/XHR/sendBeacon/WebSocket/
// window.open (an init script); dialogs; a report-only Content Security
// Policy of script-src 'none', whose violation events fire for every inline
// script, event handler and javascript: URL the page runs (every browser);
// and, in Chromium, the DevTools protocol's Debugger.scriptParsed, which
// fires for every script the page compiles, minus the oracle's own. A
// main-frame navigation away from the page is reported too (not execution;
// e.g. a meta refresh).
//
// A control run first feeds the raw (unsanitized) vectors through the same
// harness; the oracle aborts if it doesn't see them execute. A batch with a
// hit is re-run one output at a time; findings go to fuzz/findings/.

import { mkdirSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import fc from 'fast-check'
import { chromium, firefox, webkit, type BrowserContext, type BrowserType, type CDPSession, type Page } from 'playwright'
import { Sanitizer, sanitize, sanitizeUnsafe, type SanitizerConfig, type SanitizeOptions } from '../src/index.ts'
import { seededHtmlArbitrary } from '../test/support/html-arbitrary.ts'
import { MXSS } from '../test/support/mxss.ts'

const { values: opts } = parseArgs({
  options: {
    runs: { type: 'string', default: '2000' },
    seed: { type: 'string' },
    batch: { type: 'string', default: '40' },
    browsers: { type: 'string', default: 'chromium,firefox,webkit' },
    configs: { type: 'string', default: 'default,extensions,permissive' },
    modes: { type: 'string', default: 'innerHTML,source' },
    probe: { type: 'string', multiple: true },
    'wait-ms': { type: 'string', default: '60' },
  },
})

const ENGINES: Record<string, BrowserType> = { chromium, firefox, webkit }
const ORIGIN = 'https://oracle.test'
const FINDINGS_DIR = new URL('./findings/', import.meta.url).pathname
const JS = 'alert(1)'

/** Classic vectors: every one executes when inserted raw (the control run checks that). */
const VECTORS = [
  `<img src=x onerror=${JS}>`,
  `<svg onload=${JS}></svg>`,
  `<iframe src="javascript:${JS}"></iframe>`,
  `<iframe srcdoc="<script>${JS}</script>"></iframe>`,
  `<a href="javascript:${JS}">x</a>`,
  `<a href="  JaVa&#x09;script:${JS}">x</a>`,
  `<area href="javascript:${JS}">`,
  `<form action="javascript:${JS}"><button>x</button></form>`,
  `<form><button formaction="javascript:${JS}">x</button></form>`,
  `<svg><a href="javascript:${JS}"><text y=20>x</text></a></svg>`,
  `<svg><a xlink:href="javascript:${JS}"><text y=20>x</text></a></svg>`,
  `<svg><a><set attributeName=href to="javascript:${JS}" begin=0s></set><text y=20>x</text></a></svg>`,
  `<embed src="javascript:${JS}">`,
  `<object data="javascript:${JS}"></object>`,
  `<script>${JS}</script>`,
  `<svg><script>${JS}</script></svg>`,
  `<details open ontoggle=${JS}>x</details>`,
  `<input autofocus onfocus=${JS}>`,
  `<video src=x onerror=${JS}></video>`,
  `<div onmouseover=${JS}>x</div>`,
  `<b onclick=${JS}>x</b>`,
  `<math><maction actiontype=statusline onclick=${JS}>x</maction></math>`,
  `<style>@keyframes k{}</style><b style="animation:k 1ms" onanimationstart=${JS}>x</b>`,
  `<base href="javascript:${JS}//"><a href=x>x</a>`,
  `<svg><image href=x onerror=${JS}></image></svg>`,
]

const EXTENSIONS: SanitizerConfig = {
  elements: ['p', 'img', 'b', 'i', 'form', 'button', 'details', 'video', 'iframe', 'div', 'span',
    { name: 'svg', namespace: 'http://www.w3.org/2000/svg' }, { name: 'a', namespace: 'http://www.w3.org/2000/svg' },
    { name: 'text', namespace: 'http://www.w3.org/2000/svg' }, { name: 'set', namespace: 'http://www.w3.org/2000/svg' },
    { name: 'math', namespace: 'http://www.w3.org/1998/Math/MathML' }, { name: 'mi', namespace: 'http://www.w3.org/1998/Math/MathML' },
    { name: 'a', attributes: [{ name: 'rel', $value: { type: 'tokens', allow: ['nofollow', 'noopener'] } }], $setAttributes: { target: '_blank' } }],
  attributes: ['href', 'src', 'srcset', 'action', 'formaction', 'open', 'attributeName', 'to', 'begin',
    { name: 'href', namespace: 'http://www.w3.org/1999/xlink' },
    { name: 'class', $value: { type: 'tokens', allow: ['*'] } },
    { name: 'style', $value: { type: 'style', properties: ['color', 'background', 'background-image', 'animation', '--x'] } }],
  $urls: { schemes: { https: ['ok.example', '*.ok.example'], mailto: true }, protocolRelative: ['ok.example', '*.ok.example'] },
}

const CONFIGS: Record<string, SanitizeOptions['sanitizer']> = {
  default: undefined,
  extensions: new Sanitizer(EXTENSIONS),
  // Everything the safe method allows: new Sanitizer({}) keeps every element,
  // attribute, comment and data attribute, minus "remove unsafe".
  permissive: new Sanitizer({}),
}

// Runs in every frame before any of its scripts: hooks that record into the
// top frame's __oracleHits when reachable (else their own frame's; the
// Debugger still sees those frames' scripts).
const INIT_HOOKS = `(() => {
  window.__oracleHits = []
  const report = (kind, detail) => {
    const entry = { kind, detail: String(detail).slice(0, 200) }
    try { top.__oracleHits.push(entry) } catch { window.__oracleHits.push(entry) }
  }
  for (const name of ['alert', 'confirm', 'prompt', 'print']) window[name] = (x) => report(name, x)
  const wrap = (obj, name, check) => {
    const orig = obj[name]
    if (typeof orig !== 'function') return
    obj[name] = new Proxy(orig, {
      apply(t, self, args) { if (!check || check(args)) report(name, args[0]); return Reflect.apply(t, self, args) },
      construct(t, args) { report(name, args[0]); return Reflect.construct(t, args) },
    })
  }
  // Not the harness's own commands (WebKit's page.evaluate goes through eval).
  const own = (a) => !String(a[0]).endsWith('//# sourceURL=__oracle_cmd__')
  wrap(window, 'eval', own)
  wrap(window, 'Function', own)
  wrap(window, 'setTimeout', (a) => typeof a[0] === 'string')
  wrap(window, 'setInterval', (a) => typeof a[0] === 'string')
  wrap(window, 'fetch')
  wrap(window, 'open')
  wrap(window, 'WebSocket')
  wrap(navigator, 'sendBeacon')
  wrap(XMLHttpRequest.prototype, 'open')
  // The page's report-only CSP: any script the page itself runs.
  document.addEventListener('securitypolicyviolation', (e) => report('csp', e.effectiveDirective + ' ' + (e.sample || e.blockedURI)))
})()`

/** Activates and pokes everything in `root` (runs in the page). */
function poke(rootId: string): void {
  const isJs = (u: string) => /^\s*javascript:/i.test(u)
  // Cancel navigations that aren't javascript: URLs (those run in place).
  const cancel = (e: Event) => {
    for (const el of e.composedPath()) {
      if (el instanceof HTMLAnchorElement || el instanceof HTMLAreaElement) {
        if (!isJs(el.href)) e.preventDefault()
        return
      }
      if (el instanceof SVGAElement) {
        if (!isJs(new URL(el.href.animVal, document.baseURI).href)) e.preventDefault()
        return
      }
    }
  }
  const submit = (e: Event) => {
    const s = (e as SubmitEvent).submitter as HTMLButtonElement | HTMLInputElement | null
    const action = s?.hasAttribute('formaction') ? s.formAction : (e.target as HTMLFormElement).action
    if (!isJs(action)) e.preventDefault()
  }
  document.addEventListener('click', cancel, true)
  document.addEventListener('submit', submit, true)
  const root = document.getElementById(rootId)
  if (root === null) return
  const EVENTS = ['mouseover', 'mouseenter', 'mousedown', 'mouseup', 'mousemove', 'pointerover', 'pointerdown', 'dblclick', 'contextmenu',
    'focus', 'focusin', 'blur', 'load', 'error', 'input', 'change', 'toggle', 'beforetoggle', 'animationstart', 'animationend',
    'transitionend', 'keydown', 'keyup', 'scroll', 'wheel', 'select', 'invalid', 'copy', 'paste', 'beforeinput', 'search']
  for (const el of Array.from(root.querySelectorAll('*'))) {
    for (const type of EVENTS) el.dispatchEvent(new Event(type, { bubbles: true }))
    if (el instanceof HTMLElement) {
      el.focus()
      el.click()
    } else {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    }
  }
  document.removeEventListener('click', cancel, true)
  document.removeEventListener('submit', submit, true)
}

/** Inserts outputs into #root's children (runs in the page). */
function insert(outs: string[]): void {
  const root = document.getElementById('root')!
  root.textContent = ''
  outs.forEach((o, i) => {
    const d = document.createElement('div')
    d.id = `c${i}`
    d.innerHTML = o
    root.append(d)
  })
}

// The harness's own code is only ever compiled from these two sources (the
// Debugger filters them by sourceURL); commands call into it.
const INIT = `${INIT_HOOKS}
window.__oraclePoke = ${poke.toString()}
window.__oracleInsert = ${insert.toString()}
//# sourceURL=__oracle_init__`
const CMD = '\n//# sourceURL=__oracle_cmd__'

interface Hit {
  kind: string
  detail: string
}

class Harness {
  hits: Hit[] = []
  navigations: string[] = []
  private page!: Page
  private cdp: CDPSession | undefined
  private pageNo = 0
  private sources = new Map<string, string>()
  private readonly context: BrowserContext
  private readonly waitMs: number
  private readonly chromium: boolean

  constructor(context: BrowserContext, waitMs: number, chromium: boolean) {
    this.context = context
    this.waitMs = waitMs
    this.chromium = chromium
  }

  async init(): Promise<this> {
    await this.context.addInitScript(INIT)
    await this.context.route('**/*', async (route) => {
      const url = route.request().url()
      const body = this.sources.get(url)
      if (body !== undefined) {
        await route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          headers: { 'Content-Security-Policy-Report-Only': "script-src 'none'" },
          body,
        })
      }
      else if (route.request().isNavigationRequest() && route.request().frame() === this.page?.mainFrame()) {
        this.navigations.push(url)
        await route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><p>navigated away</p>' })
      } else await route.fulfill({ status: 404, body: '' })
    })
    await this.newPage()
    return this
  }

  private async newPage(): Promise<void> {
    if (this.page) await this.page.close()
    this.page = await this.context.newPage()
    this.page.on('dialog', (d) => {
      this.hits.push({ kind: `dialog:${d.type()}`, detail: d.message() })
      void d.dismiss().catch(() => {})
    })
    if (this.chromium) {
      this.cdp = await this.context.newCDPSession(this.page)
      this.cdp.on('Debugger.scriptParsed', (e) => {
        if (e.url === '__oracle_init__' || e.url === '__oracle_cmd__' || (e.executionContextAuxData as { isDefault?: boolean } | undefined)?.isDefault === false) return
        this.hits.push({ kind: 'script', detail: `${e.url || '(inline)'} ${e.length} chars` })
      })
      await this.cdp.send('Debugger.enable')
    }
    await this.load('<!doctype html><html><head><meta charset=utf-8></head><body><div id=root></div></body></html>')
  }

  /** Evaluate a harness command in the page's main world (by value). */
  private async command(expression: string): Promise<unknown> {
    if (this.cdp === undefined) return this.page.evaluate(expression + CMD)
    const r = await this.cdp.send('Runtime.evaluate', { expression: expression + CMD, returnByValue: true })
    if (r.exceptionDetails !== undefined) throw new Error(`harness command failed: ${r.exceptionDetails.text}`)
    return r.result.value
  }

  /** Navigate to a page with this source. */
  private async load(source: string): Promise<void> {
    const url = `${ORIGIN}/page/${this.pageNo++}`
    this.sources.set(url, source)
    await this.page.goto(url, { waitUntil: 'load' })
    this.sources.delete(url)
  }

  /** Hits (and navigations) for these outputs inserted in `mode`. */
  async run(outputs: string[], mode: string): Promise<{ hits: Hit[]; navigations: string[] }> {
    this.hits = []
    this.navigations = []
    try {
      if (mode === 'innerHTML') await this.command(`__oracleInsert(${JSON.stringify(outputs)})`)
      else {
        await this.load(`<!doctype html><html><head><meta charset=utf-8></head><body><div id=root>${outputs.map((o, i) => `<div id=c${i}>${o}</div>`).join('')}</div></body></html>`)
      }
      await this.command(`__oraclePoke('root')`)
      await this.page.waitForTimeout(this.waitMs)
      const recorded = JSON.parse((await this.command('JSON.stringify(__oracleHits.splice(0))')) as string) as Hit[]
      this.hits.push(...recorded)
    } catch (e) {
      // A navigation (or a crash) mid-run: the page is replaced below.
      this.hits.push({ kind: 'harness', detail: (e as Error).message.split('\n')[0]! })
    }
    const out = { hits: this.hits, navigations: this.navigations }
    if (this.navigations.length > 0 || out.hits.some((h) => h.kind === 'harness') || !this.page.url().startsWith(`${ORIGIN}/page/`)) await this.newPage()
    else if (mode === 'innerHTML') await this.command(`document.getElementById('root').textContent = ''`)
    return out
  }
}

/** Real executions (harness errors from navigations alone are not). */
const executions = (hits: Hit[]) => hits.filter((h) => h.kind !== 'harness')

async function main() {
  const runs = Number(opts.runs)
  const batchSize = Number(opts.batch)
  const seed = opts.seed !== undefined ? Number(opts.seed) : Date.now() % 2 ** 31
  const modes = opts.modes.split(',')
  console.log(`seed ${seed}`)
  const inputs = opts.probe ?? [...new Set([...VECTORS, ...MXSS, ...fc.sample(seededHtmlArbitrary([...VECTORS, ...MXSS]), { numRuns: runs, seed })])]
  mkdirSync(FINDINGS_DIR, { recursive: true })
  let findings = 0
  for (const engine of opts.browsers.split(',')) {
    const type = ENGINES[engine]
    if (!type) throw new Error(`unknown browser: ${engine}`)
    findings += await runEngine(engine, type, inputs, modes, batchSize)
  }
  if (findings > 0) process.exitCode = 1
}

/** Runs every config and mode in one browser; returns the number of findings. */
async function runEngine(engine: string, type: BrowserType, inputs: string[], modes: string[], batchSize: number): Promise<number> {
  const browser = await type.launch()
  console.log(`${engine} ${browser.version()}`)
  const harness = await new Harness(await browser.newContext(), Number(opts['wait-ms']), engine === 'chromium').init()

  // Control: the raw vectors must be seen executing.
  for (const mode of modes) {
    let seen = 0
    for (const v of VECTORS) {
      const hits = executions((await harness.run([sanitizeUnsafe(v)], mode)).hits)
      if (hits.length > 0) seen++
      else console.log(`  not executed raw in ${engine} (${mode}): ${v}`)
    }
    // And as one batch among sanitized outputs, as the real runs insert them.
    const batch = [sanitize('<p>ok</p>'), ...VECTORS.map((v) => sanitizeUnsafe(v))]
    const batchHits = executions((await harness.run(batch, mode)).hits).length
    console.log(`control (${mode}): ${seen} of ${VECTORS.length} raw vectors execute alone; ${batchHits} hits as one batch`)
    if (seen < VECTORS.length / 2 || batchHits === 0) throw new Error('the oracle misses raw vectors: harness broken')
  }

  let findings = 0
  const t0 = performance.now()
  for (const name of opts.configs.split(',')) {
    const options: SanitizeOptions = { sanitizer: CONFIGS[name] }
    const outputs = [...new Set(inputs.map((html) => sanitize(html, options)))].filter((o) => o !== '')
    const byOutput = new Map<string, string>()
    for (const html of inputs) {
      const o = sanitize(html, options)
      if (!byOutput.has(o)) byOutput.set(o, html)
    }
    let navigations = 0
    for (const mode of modes) {
      let batches = 0
      for (let i = 0; i < outputs.length; i += batchSize) {
        const batch = outputs.slice(i, i + batchSize)
        const r = await harness.run(batch, mode)
        batches++
        navigations += r.navigations.length
        if (executions(r.hits).length === 0) continue
        // Find the output(s) responsible.
        for (const out of batch) {
          const one = await harness.run([out], mode)
          const hits = executions(one.hits)
          if (hits.length === 0) continue
          findings++
          const finding = { engine, config: name, mode, input: byOutput.get(out), output: out, hits }
          console.log(`FINDING ${JSON.stringify(finding)}`)
          writeFileSync(`${FINDINGS_DIR}xss-${engine}-${name}-${mode}-${findings}.json`, JSON.stringify(finding, null, 2) + '\n')
        }
      }
      console.log(`${name} / ${mode}: ${outputs.length} distinct outputs (${inputs.length} inputs), ${batches} batches`)
    }
    if (navigations > 0) console.log(`${name}: ${navigations} main-frame navigation(s) away (not execution; e.g. meta refresh)`)
  }
  console.log(`${engine}: ${findings} finding(s) in ${((performance.now() - t0) / 1000).toFixed(1)} s`)
  await browser.close()
  return findings
}

await main()
