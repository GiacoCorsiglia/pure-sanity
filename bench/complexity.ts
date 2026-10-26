// Adversarial complexity gate: hostile inputs at sizes N, 2N and 4N must take
// about linear time. See docs/ARCHITECTURE.md, "Verification" ("Speed and
// complexity gates").
//   pnpm bench:complexity                  # report every case
//   pnpm bench:complexity --check          # CI: exit 1 unless every case matches bench/complexity-known.json
//   pnpm bench:complexity --only table     # substring match on case name
//
// A ratio test, so the machine's speed cancels out: the exponent is
// log2(t(4N) / t(N)) / 2 (1 = linear, 2 = quadratic), each t the fastest of
// `REPS` runs after a full GC. N starts at the case's size and doubles until
// a call takes `MIN_MS`. A case is linear when the exponent is ≤ `LINEAR_MAX`
// and super-linear when it is ≥ `SUPERLINEAR_MIN`. Ratchet, like the WPT baselines: a case in
// bench/complexity-known.json must still be super-linear (fix it, then remove
// it), and any other case must stay linear.

import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { Sanitizer, sanitize } from '../src/index.ts'
import { parseFragment } from '../src/implementation/parser-entry.ts'

const { values: opts } = parseArgs({
  options: {
    check: { type: 'boolean', default: false },
    only: { type: 'string' },
  },
})

const REPS = 5
const ATTEMPTS = 3
const MIN_MS = 4
// Run with --expose-gc (the package script does): a full GC before each run
// keeps one size's garbage from being collected during the next.
const gc = (globalThis as { gc?: () => void }).gc
const LINEAR_MAX = 1.4
const SUPERLINEAR_MIN = 1.7

// The public API's safe default; an extension-heavy config keeping more
// (SVG/MathML links, style attributes with a style rule); and the parser.
const styled = new Sanitizer({
  elements: ['p', 'div', 'span', 'b', 'a'],
  attributes: [{ name: 'style', $value: { type: 'style', properties: ['color', 'margin', 'background', 'font-family'] } }],
  comments: false,
  dataAttributes: false,
})
const TARGETS = {
  sanitize: (s: string) => sanitize(s),
  'sanitize (style rule)': (s: string) => sanitize(s, { sanitizer: styled }),
  // A parse over the node budget throws a RangeError (the fail-closed path,
  // which must be linear too).
  parseFragment: (s: string) => {
    try {
      return parseFragment(s)
    } catch (e) {
      if (e instanceof RangeError) return null
      throw e
    }
  },
}
type Target = keyof typeof TARGETS

const rep = (s: string, n: number) => s.repeat(n)
const attrs = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i)).join(' ')
const style = (css: string) => `<p style="${css.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">x</p>`

/**
 * Hostile inputs of size about `n` units. Deep nesting comes first
 * (`depth` ancestors), then `n` constructs whose scope checks walk the
 * whole stack of open elements in a naive implementation.
 */
const CASES: { name: string; n: number; make: (n: number) => string; targets: Target[] }[] = [
  // Scope checks under deep nesting. <div> is special but transparent to the
  // list item and button scopes; <span> is not special, so "any other end
  // tag" walks past it.
  { name: '<li></li> under N <div>', n: 4_000, make: (n) => rep('<div>', n) + rep('<li></li>', n), targets: ['sanitize', 'parseFragment'] },
  { name: '<p></p> under N <div>', n: 4_000, make: (n) => rep('<div>', n) + rep('<p></p>', n), targets: ['sanitize', 'parseFragment'] },
  { name: '</p> (no p) under N <div>', n: 4_000, make: (n) => rep('<div>', n) + rep('</p>', n), targets: ['sanitize', 'parseFragment'] },
  { name: '</li> (no li) under N <div>', n: 4_000, make: (n) => rep('<div>', n) + rep('</li>', n), targets: ['sanitize', 'parseFragment'] },
  { name: '<button></button> under N <div>', n: 4_000, make: (n) => rep('<div>', n) + rep('<button></button>', n), targets: ['sanitize', 'parseFragment'] },
  { name: '<h1></h1> under N <div>', n: 4_000, make: (n) => rep('<div>', n) + rep('<h1></h1>', n), targets: ['sanitize', 'parseFragment'] },
  { name: '</h2> (no heading) under N <div>', n: 1_000, make: (n) => rep('<div>', n) + rep('</h2>', n), targets: ['sanitize', 'parseFragment'] },
  { name: '</x> under N <span>', n: 1_000, make: (n) => rep('<span>', n) + rep('</x>', n), targets: ['sanitize', 'parseFragment'] },
  { name: '<p></p> under <p><button> and N <div>', n: 1_000, make: (n) => '<p><button>' + rep('<div>', n) + rep('<p></p>', n), targets: ['sanitize', 'parseFragment'] },
  { name: '<li></li> under <li><ul> and N <div>', n: 1_000, make: (n) => '<li><ul>' + rep('<div>', n) + rep('<li></li>', n), targets: ['sanitize', 'parseFragment'] },
  { name: '<table></table> under N <div>', n: 1_000, make: (n) => rep('<div>', n) + rep('<table></table>', n), targets: ['sanitize', 'parseFragment'] },
  { name: '</thead> in a cell under N <div>', n: 4_000, make: (n) => '<table><tr><td>' + rep('<div>', n) + rep('</thead>', n), targets: ['sanitize', 'parseFragment'] },
  { name: '<td> in N nested tables', n: 2_000, make: (n) => rep('<table><tr><td>', n) + rep('<td>x', n), targets: ['sanitize', 'parseFragment'] },
  { name: 'deep nesting, N <div>', n: 20_000, make: (n) => rep('<div>', n) + 'x', targets: ['sanitize', 'parseFragment'] },
  { name: 'deep nesting, N <div> closed', n: 20_000, make: (n) => rep('<div>', n) + 'x' + rep('</div>', n), targets: ['sanitize', 'parseFragment'] },
  // Formatting elements: the adoption agency, Noah's Ark, reconstruction.
  { name: 'unclosed formatting (adoption agency)', n: 1_000, make: (n) => rep('<b><i><u><s><em><strong><font><code>', n) + rep('<p>x</b>y</i>z</u>', 4 * n), targets: ['sanitize', 'parseFragment'] },
  { name: 'N <a> (each closes the last)', n: 4_000, make: (n) => rep('<a href=x>t', n), targets: ['sanitize', 'parseFragment'] },
  { name: 'N <nobr>', n: 4_000, make: (n) => rep('<nobr>t', n), targets: ['sanitize', 'parseFragment'] },
  { name: "Noah's Ark: N distinct <b>", n: 600, make: (n) => Array.from({ length: n }, (_, i) => `<b c=${i}>`).join('') + 'x', targets: ['sanitize', 'parseFragment'] },
  { name: "Noah's Ark: N identical <b>", n: 4_000, make: (n) => rep('<b>', n) + 'x', targets: ['sanitize', 'parseFragment'] },
  { name: 'misnested </b> with N block children', n: 4_000, make: (n) => '<b>' + rep('<div>x</div>', n) + '<div>y</b>z', targets: ['sanitize', 'parseFragment'] },
  // Tables and foster parenting.
  { name: 'huge table (foster parenting)', n: 3_000, make: (n) => '<table>' + rep('<tr><td>c</td>foster <b>text</b></tr>', n) + '</table>', targets: ['sanitize', 'parseFragment'] },
  { name: 'foster-parented text runs', n: 4_000, make: (n) => '<table>' + rep('a<tr>', n), targets: ['sanitize', 'parseFragment'] },
  { name: 'foster-parented elements under N <div>', n: 2_000, make: (n) => rep('<div>', n) + '<table>' + rep('<span>x', n), targets: ['sanitize', 'parseFragment'] },
  // Foreign content.
  { name: 'deep SVG, N <g>', n: 10_000, make: (n) => '<svg>' + rep('<g>', n) + 'x', targets: ['sanitize', 'parseFragment'] },
  { name: 'deep MathML, N <mrow>', n: 10_000, make: (n) => '<math>' + rep('<mrow>', n) + 'x', targets: ['sanitize', 'parseFragment'] },
  { name: '</x> in SVG under N <g>', n: 800, make: (n) => '<svg>' + rep('<g>', n) + rep('</x>', n), targets: ['sanitize', 'parseFragment'] },
  { name: 'N HTML breakouts from SVG', n: 4_000, make: (n) => rep('<svg><g><b>x', n), targets: ['sanitize', 'parseFragment'] },
  // Tokenizer-level floods.
  { name: 'attribute flood, N attrs', n: 20_000, make: (n) => `<div ${attrs(n, (i) => `a${i}=x`)}>x</div>`, targets: ['sanitize', 'parseFragment'] },
  { name: 'duplicate attributes, N', n: 20_000, make: (n) => `<div ${attrs(n, () => 'a=x')}>x</div>`, targets: ['sanitize', 'parseFragment'] },
  { name: 'N tags with 50 attrs each', n: 2_000, make: (n) => rep(`<span ${attrs(50, (i) => `a${i}=x`)}>x</span>`, n), targets: ['sanitize'] },
  { name: 'long comment', n: 200_000, make: (n) => '<!--' + rep('a-', n) + '-->', targets: ['sanitize', 'parseFragment'] },
  { name: 'unterminated comment with --!', n: 100_000, make: (n) => '<!--' + rep('--!a', n), targets: ['sanitize', 'parseFragment'] },
  { name: 'char refs in text', n: 50_000, make: (n) => '<p>' + rep('&amp;&notin;&notit;&#x41;&lt', n), targets: ['sanitize', 'parseFragment'] },
  { name: 'char refs in one attribute', n: 50_000, make: (n) => `<a title="${rep('&amp;&notin;&notit;&#x41;&lt', n)}">x</a>`, targets: ['sanitize', 'parseFragment'] },
  { name: 'unmatched ampersands', n: 200_000, make: (n) => rep('&a', n), targets: ['sanitize'] },
  { name: 'long named-reference prefix', n: 50_000, make: (n) => rep('&CounterClockwiseContourIntegra', n), targets: ['sanitize'] },
  { name: 'N bare "<"', n: 200_000, make: (n) => rep('< ', n), targets: ['sanitize', 'parseFragment'] },
  { name: 'long tag name', n: 200_000, make: (n) => '<' + rep('a', n) + '>x', targets: ['sanitize'] },
  { name: 'long unquoted attribute value', n: 200_000, make: (n) => '<a href=' + rep('x', n) + '>x', targets: ['sanitize'] },
  // Raw text, templates, select.
  { name: 'N <template> nested', n: 4_000, make: (n) => rep('<template>', n) + 'x', targets: ['sanitize', 'parseFragment'] },
  { name: 'N "</scrip" in <script>', n: 50_000, make: (n) => '<script>' + rep('</scrip', n), targets: ['sanitize'] },
  { name: 'N <option> in <select>', n: 10_000, make: (n) => '<select>' + rep('<option>x', n), targets: ['sanitize'] },
  { name: 'N <option> in <select>', n: 1_000, make: (n) => '<select>' + rep('<option>x', n), targets: ['parseFragment'] },
  { name: 'N <option selected> in <select>', n: 1_000, make: (n) => '<select>' + rep('<option selected>x', n), targets: ['parseFragment'] },
  // Inherent to the spec (N² nodes, R10). From N ≈ 350 the node budget stops
  // the parse (RangeError), so the nodes are bounded; what stays super-linear
  // is Noah's Ark's scan on the N distinct <b> pushes (as in "Noah's Ark: N distinct <b>").
  // The shared attributes before c=i make each Noah's Ark comparison cost
  // more than the budget-bounded reconstruction, which otherwise dilutes the
  // exponent into the 1.4–1.7 gap (CI measured 1.58).
  { name: 'reconstruction: N <b c=i> reopened in N <div>s (inherent)', n: 200, make: (n) => '<div>' + Array.from({ length: n }, (_, i) => `<b d e f g h c=${i}>`).join('') + '</div>' + rep('<div>x</div>', n), targets: ['parseFragment'] },
  { name: '<option> under <select> and N <div>', n: 1_000, make: (n) => '<select>' + rep('<div>', n) + rep('<option>x', n), targets: ['parseFragment'] },
  { name: 'N <html a_i> (attribute merge)', n: 1_000, make: (n) => Array.from({ length: n }, (_, i) => `<html a${i}=x>`).join(''), targets: ['sanitize', 'parseFragment'] },
  { name: 'N dropped elements (script/style)', n: 10_000, make: (n) => rep('<script>a</script><style>b</style>t', n), targets: ['sanitize'] },
  // CSS in a style attribute under a style rule.
  { name: 'CSS: declaration flood', n: 20_000, make: (n) => style(rep('color: red; ', n)), targets: ['sanitize (style rule)'] },
  { name: 'CSS: disallowed declaration flood', n: 20_000, make: (n) => style(rep('position: fixed; ', n)), targets: ['sanitize (style rule)'] },
  { name: 'CSS: deep "("', n: 50_000, make: (n) => style('color: ' + rep('(', n)), targets: ['sanitize (style rule)'] },
  { name: 'CSS: deep blocks "{["', n: 50_000, make: (n) => style('margin: ' + rep('{[', n)), targets: ['sanitize (style rule)'] },
  { name: 'CSS: N url()', n: 10_000, make: (n) => style('background: ' + rep('url(https://e.com/a.png) ', n)), targets: ['sanitize (style rule)'] },
  { name: 'CSS: escapes', n: 50_000, make: (n) => style(`font-family: "${rep('\\6a ', n)}"`), targets: ['sanitize (style rule)'] },
  { name: 'CSS: long comment', n: 100_000, make: (n) => style('color: red; /*' + rep('*a', n)), targets: ['sanitize (style rule)'] },
  { name: 'CSS: N style attributes', n: 4_000, make: (n) => rep(`<span style="color: red; margin: 0">x</span>`, n), targets: ['sanitize (style rule)'] },
]

function fastest(fn: (s: string) => unknown, input: string, reps: number): number {
  let best = Infinity
  for (let i = 0; i < reps; i++) {
    gc?.()
    const t0 = performance.now()
    fn(input)
    best = Math.min(best, performance.now() - t0)
  }
  return best
}

/** Doubles `n` until one call takes at least `MIN_MS`, so timer and GC noise stay small. */
function scale(fn: (s: string) => unknown, make: (n: number) => string, n: number): number {
  fn(make(n)) // warm-up
  for (let i = 0; i < 6 && fastest(fn, make(n), 2) < MIN_MS; i++) n *= 2
  return n
}

function measure(fn: (s: string) => unknown, make: (n: number) => string, n: number): { times: number[]; exponent: number } {
  const inputs = [n, 2 * n, 4 * n].map(make)
  const times = inputs.map((input) => fastest(fn, input, REPS))
  return { times, exponent: Math.log2(times[2]! / times[0]!) / 2 }
}

const knownPath = new URL('complexity-known.json', import.meta.url)
const known = JSON.parse(readFileSync(knownPath, 'utf8')) as Record<string, string>
const failures: string[] = []
const seen = new Set<string>()

console.log(`exponent = log2(t(4N) / t(N)) / 2; linear ≤ ${LINEAR_MAX}, super-linear ≥ ${SUPERLINEAR_MIN}\n`)
for (const { name, n, make, targets } of CASES) {
  if (opts.only && !name.includes(opts.only)) continue
  for (const target of targets) {
    const key = `${name} / ${target}`
    seen.add(key)
    const fn = TARGETS[target]
    const listed = key in known
    const size = scale(fn, make, n)
    // Noise only ever makes a run look slower, so a case gets up to
    // `ATTEMPTS` measurements to show its expected side of the line: the
    // lowest exponent counts for an unlisted case, the highest for a listed one.
    let r = measure(fn, make, size)
    for (let i = 1; i < ATTEMPTS && (listed ? r.exponent < SUPERLINEAR_MIN : r.exponent > LINEAR_MAX); i++) {
      const again = measure(fn, make, size)
      if (listed ? again.exponent > r.exponent : again.exponent < r.exponent) r = again
    }
    const linear = r.exponent <= LINEAR_MAX
    const superlinear = r.exponent >= SUPERLINEAR_MIN
    const verdict = listed ? (superlinear ? 'known super-linear' : 'FAIL: listed but not super-linear') : linear ? 'ok' : 'FAIL: super-linear'
    if (verdict.startsWith('FAIL')) failures.push(`${key}: ${verdict.slice(6)} (exponent ${r.exponent.toFixed(2)})`)
    const ms = r.times.map((t) => t.toFixed(1).padStart(8)).join(' ')
    console.log(`${key.padEnd(64)} N=${String(size).padEnd(7)} ${ms} ms  ${r.exponent.toFixed(2)}  ${verdict}`)
  }
}
if (!opts.only) for (const key of Object.keys(known)) if (!seen.has(key)) failures.push(`${key}: listed in bench/complexity-known.json but no such case`)

if (opts.check) {
  if (failures.length) {
    console.log(`\n${failures.length} complexity failure(s):\n${failures.map((f) => `  ${f}`).join('\n')}`)
    console.log('Fixed a listed case? Remove it from bench/complexity-known.json (the list can only shrink).')
    process.exitCode = 1
  } else console.log('\nComplexity check passed.')
}
