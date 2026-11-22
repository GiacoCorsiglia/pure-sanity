// `pnpm oracle:probe` (docs/TESTING.md, "Debugging a case"): one input
// through the oracles' browser side, next to ours.
//   pnpm oracle:probe [--browsers chromium,firefox] [--context td] '<table><b>x'
//       the browser's tree (innerHTML in a context element) next to parseHtmlFragment's
//   pnpm oracle:probe --execution [--context td] '<img src=x onerror=__x(1)>'
//       which `__x(…)` calls run, for the raw input and for sanitize()'s output, in each insertion mode
import { parseArgs } from 'node:util'
import { chromium, firefox, webkit } from 'playwright'
import { sanitize, type SanitizeOptions } from '../src/index.ts'
import { parseHtmlFragment } from '../src/parser.ts'
import type { Context } from '../test/support/contexts.ts'
import { freshPage, type Engine } from './support/harness.ts'
import { prepare, run } from './support/execution.ts'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    browsers: { type: 'string', default: 'chromium' },
    context: { type: 'string', default: 'body' },
    execution: { type: 'boolean', default: false },
  },
})
if (positionals.length !== 1) {
  console.error("usage: pnpm oracle:probe [--browsers chromium,firefox,webkit] [--context <element>] [--execution] '<html>'")
  process.exit(2)
}
const html = positionals[0]!
const context = values.context as Context
const LAUNCHERS = { chromium, firefox, webkit }

for (const name of values.browsers.split(',')) {
  const engine = name.trim() as Engine
  if (!(engine in LAUNCHERS)) throw new Error(`--browsers: unknown browser ${JSON.stringify(name)}`)
  const browser = await LAUNCHERS[engine].launch()
  try {
    const page = await freshPage(browser, engine)
    console.log(`\n## ${engine} ${browser.version()}, context ${context}`)
    if (values.execution) {
      await prepare(page)
      const out = sanitize(html, { context } as SanitizeOptions)
      console.log(`sanitized: ${JSON.stringify(out)}`)
      for (const [label, h] of [['raw', html], ['sanitized', out]] as const) {
        console.log(`${label}, innerHTML in <${context}>: ${JSON.stringify(await run(page, h, context, 'innerHTML'))}`)
      }
      for (const [label, h] of [['raw', html], ['sanitized', sanitize(html)]] as const) {
        console.log(`${label}, as page source: ${JSON.stringify(await run(page, h, 'body', 'source'))}`)
      }
    } else {
      const theirs = await page.evaluate(([h, c]) => (window as unknown as { __parse(h: string, c: string): string }).__parse(h, c), [html, context] as [string, string])
      const ours = parseHtmlFragment(html, context, { scripting: true })
      console.log(theirs === ours ? 'same tree:' : 'browser:')
      console.log(theirs)
      if (theirs !== ours) console.log(`ours:\n${ours}`)
    }
  } finally {
    await browser.close()
  }
}
