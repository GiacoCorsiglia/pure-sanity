// The CSS invariants over generated `style` values (docs/TESTING.md,
// "Properties"; SPEC "Deviations" §4, invariants 1 and 2).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { sanitizeUnsafe, type SanitizerConfig } from '../../src/index.ts'
import { parseCssDeclarationList, type CssJson } from '../../src/parser.ts'
import { CSS_RULE_PROPERTIES, cssArbitrary, fcParams } from '../support/arbitraries.ts'

const escapeAttr = (s: string): string => s.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
const unescapeAttr = (s: string): string =>
  s.replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&#13;', '\r').replaceAll('&nbsp;', ' ').replaceAll('&amp;', '&')

/** The filtered `style` value, or null when the attribute is removed. */
function filter(style: string, config: SanitizerConfig): string | null {
  const out = sanitizeUnsafe(`<div style="${escapeAttr(style)}"></div>`, { sanitizer: config })
  const m = /^<div(?: style="([^"]*)")?><\/div>$/.exec(out)
  assert.ok(m, out)
  return m[1] === undefined ? null : unescapeAttr(m[1])
}

const rule = (important: boolean): SanitizerConfig => ({
  elements: [{ name: 'div', attributes: [{ name: 'style', $value: { type: 'style', properties: CSS_RULE_PROPERTIES, important } }] }],
})
/** `$urls` alone: every property allowed, the URL policy on every URL (SPEC "Where `$urls` applies"). */
const urlsOnly: SanitizerConfig = { $urls: { schemes: { https: true } } }

type Decl = [name: string, value: CssJson, important: boolean]
const declarations = (s: string): Decl[] =>
  parseCssDeclarationList(s).flatMap((d) => (Array.isArray(d) && d[0] === 'declaration' ? [[d[1] as string, d[2]!, d[3] as boolean] as Decl] : []))
const lower = ([name, value, important]: Decl): Decl => [name.startsWith('--') ? name : name.toLowerCase(), value, important]
/**
 * Adjacent whitespace tokens as one, at any depth: what a comment between
 * two of them leaves, and what SPEC's canonical value collapses ("runs of
 * whitespace collapse to one space").
 */
const collapse = (v: CssJson): CssJson => (Array.isArray(v) ? v.filter((x, i) => !(x === ' ' && v[i - 1] === ' ') && !isEofNote(x)).map(collapse) : v)
/**
 * css-parsing-tests' note after a string or URL closed by the end of input:
 * a parse error, not a token, so invariant 1 doesn't compare it (the output
 * closes the string).
 */
const isEofNote = (x: CssJson): boolean => Array.isArray(x) && x[0] === 'error' && (x[1] === 'eof-in-string' || x[1] === 'eof-in-url')
/** An input declaration, whitespace runs collapsed, as the output's must be exactly. */
const same = (d: Decl): string => JSON.stringify([d[0], collapse(d[1]), d[2]])

const configs = fc.constantFrom<[string, SanitizerConfig]>(['rule', rule(true)], ['rule without !important', rule(false)], ['$urls', urlsOnly])

test('invariant 1: the output parses to declarations of the input, in order, with the same component values', () => {
  fc.assert(
    fc.property(cssArbitrary, configs, (style, [label, config]) => {
      const out = filter(style, config)
      if (out === null) return
      const kept = declarations(out)
      assert.ok(kept.length > 0, `${label}: an empty style is removed`)
      // A subsequence of the input's declarations (names lowercased unless custom, !important dropped where the rule says).
      const input = declarations(style).map(lower)
      const noImportant = label === 'rule without !important'
      let i = 0
      for (const d of kept) {
        while (i < input.length && same([input[i]![0], input[i]![1], noImportant ? false : input[i]![2]]) !== JSON.stringify(d)) i++
        assert.ok(i < input.length, `${label}: ${JSON.stringify(out)} has ${JSON.stringify(d)}, not a declaration of ${JSON.stringify(style)}`)
        i++
      }
    }),
    fcParams(300),
  )
})

test('invariant 2: filtering the output again gives it unchanged', () => {
  fc.assert(
    fc.property(cssArbitrary, configs, (style, [, config]) => {
      const out = filter(style, config)
      if (out !== null) assert.equal(filter(out, config), out)
    }),
    fcParams(300),
  )
})
