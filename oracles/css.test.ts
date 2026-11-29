// The CSS oracle (docs/TESTING.md, "Oracles"; SPEC "Deviations" §4,
// invariant 3): the browser reads a filtered `style` value as our parser
// does where syntax alone decides. It compares custom properties (their
// values and which is !important) and single named colors, modeling
// last-wins and !important.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { sanitizeUnsafe, type SanitizerConfig } from '../src/index.ts'
import { parseCssComponentValueList, parseCssDeclarationList, type CssJson } from '../src/parser.ts'
import { CSS_RULE_PROPERTIES, cssArbitrary, cssListArbitrary } from '../test/support/arbitraries.ts'
import { CSS_DEVIATIONS } from './deviations.ts'
import { check, Deviations, useBrowsers } from './support/harness.ts'

const pages = useBrowsers()
const deviations = new Deviations<string>('css', CSS_DEVIATIONS)

const config: SanitizerConfig = { elements: [{ name: 'div', attributes: [{ name: 'style', $value: { type: 'style', properties: CSS_RULE_PROPERTIES } }] }] }
const unescape = (s: string): string =>
  s.replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&#13;', '\r').replaceAll('&nbsp;', ' ').replaceAll('&amp;', '&')

/** The filtered value, or null when the attribute is removed. */
function filtered(style: string): string | null {
  const out = sanitizeUnsafe(`<div style="${style.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"></div>`, { sanitizer: config })
  const m = /^<div(?: style="([^"]*)")?><\/div>$/.exec(out)
  assert.ok(m, out)
  return m[1] === undefined ? null : unescape(m[1])
}

/** Component values with whitespace runs as one and trimmed, at any depth (SPEC's canonical value). */
const normal = (v: CssJson): CssJson => {
  if (!Array.isArray(v)) return v
  const out = v.filter((x, i) => !(x === ' ' && v[i - 1] === ' ')).map(normal)
  return out
}
const trimmed = (v: CssJson[]): CssJson[] => {
  const out = normal(v) as CssJson[]
  while (out[0] === ' ') out.shift()
  while (out[out.length - 1] === ' ') out.pop()
  return out
}

const NAMED = new Set(['red', 'blue', 'green', 'black', 'white'])

interface Winner {
  value: CssJson[]
  important: boolean
}

/** Per property, the declaration that wins: the last !important one, else the last. */
function winners(out: string): Map<string, Winner> {
  const all = new Map<string, Winner>()
  for (const d of parseCssDeclarationList(out)) {
    if (!Array.isArray(d) || d[0] !== 'declaration') continue
    const [, name, value, important] = d as [string, string, CssJson[], boolean]
    const prev = all.get(name)
    if (!prev || important || !prev.important) all.set(name, { value, important })
  }
  return all
}

test('the browser reads custom properties, !important and named colors as our parser does', async (t) => {
  for (const { engine, page } of pages()) {
    await t.test(engine, async () => {
      const read = (style: string, names: string[]): Promise<[string, string][]> =>
        page.evaluate(
          ([s, ns]) => {
            const el = document.createElement('div')
            el.setAttribute('style', s)
            return ns.map((n) => [el.style.getPropertyValue(n), el.style.getPropertyPriority(n)] as [string, string])
          },
          [style, names] as [string, string[]],
        )
      await deviations.confirmProbes(engine, async (style) => {
        const out = filtered(style)
        assert.ok(out !== null, `css: the probe ${JSON.stringify(style)} must survive the filter`)
        const w = [...winners(out)]
        const got = await read(
          out,
          w.map(([n]) => n),
        )
        return w.some(
          ([n, { value, important }], i) =>
            n.startsWith('--') &&
            (JSON.stringify(parseCssComponentValueList(got[i]![0])) !== JSON.stringify(trimmed(value)) || (got[i]![1] === 'important') !== important),
        )
      })
      let compared = 0
      await check(
        'css',
        engine,
        fc.oneof(cssArbitrary, cssListArbitrary(['--x', '--X', '--a-b', 'color', 'COLOR'])),
        async (style) => {
          const out = filtered(style)
          if (out === null || deviations.covers(engine, out)) return
          const names = [...winners(out)].filter(
            ([name, { value }]) =>
              name.startsWith('--') ||
              (name === 'color' && value.length === 1 && Array.isArray(value[0]) && value[0][0] === 'ident' && NAMED.has(String(value[0][1]).toLowerCase())),
          )
          if (names.length === 0) return
          compared++
          const got = await read(
            out,
            names.map(([n]) => n),
          )
          names.forEach(([name, { value, important }], i) => {
            const [theirs, priority] = got[i]!
            if (name.startsWith('--')) assert.deepEqual(trimmed(parseCssComponentValueList(theirs)), trimmed(value), `${name} in ${JSON.stringify(out)}`)
            else assert.equal(theirs, String((value[0] as CssJson[])[1]).toLowerCase(), `${name} in ${JSON.stringify(out)}`)
            assert.equal(priority === 'important', important, `${name}'s priority in ${JSON.stringify(out)}`)
          })
        },
        300,
      )
      if (process.env.ORACLE_DEVIATIONS_LOG) console.log(`css: ${engine} compared ${compared} values`)
      assert.ok(compared > 0, `css: ${engine} compared nothing`)
    })
  }
})
