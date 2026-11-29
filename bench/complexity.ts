// The complexity gate (docs/BENCHMARKING.md, "Complexity", and
// docs/FINDINGS.md §5): hostile inputs at sizes N, 2N and 4N must take about
// linear time, through sanitize() and, for the parser alone,
// parseHtmlFragment() from the parser interface. Run by bench/run.ts in its
// own process with --expose-gc; `node --expose-gc bench/complexity.ts` runs it alone.
//
// A ratio test, so the machine's speed cancels out: the exponent is
// log2(t(4N) / t(N)) / 2 (1 = linear, 2 = quadratic), each t the fastest of
// `REPS` runs after a full GC. N starts at the case's size and doubles until
// a call takes `MIN_MS`. A case is linear when the exponent is ≤ `LINEAR_MAX`
// and super-linear when it is ≥ `SUPERLINEAR_MIN`. A ratchet: a case in
// bench/complexity-known.json must still be super-linear (fix it, then remove
// it), and any other case must stay linear.

import { readFileSync } from 'node:fs'
import { Sanitizer, sanitize } from '../src/index.ts'
import { parseHtmlFragment } from '../src/parser.ts'
import type { SanitizerConfig } from '../src/index.ts'
import { lazy } from './cases.ts'
import { finish, gateOptions, writeResults } from './support.ts'

const REPS = 5
const ATTEMPTS = 3
const MIN_MS = 4
// A full GC before each run keeps one size's garbage from being collected during the next.
const gc = (globalThis as { gc?: () => void }).gc
const LINEAR_MAX = 1.4
const SUPERLINEAR_MIN = 1.7
/** A parseHtmlFragment case's dump must grow at most this fast for the case to measure the parser. */
const DUMP_LINEAR_MAX = 1.1
/** A listed case fails if its exponent rises more than this above the highest recorded in complexity-known.json (quadratic cases measure 1.9–2.6 run to run). */
const KNOWN_SLACK = 0.5

// Built on first use, so a constructor that throws fails the cases using it, not the gate.
const styled = lazy(
  () =>
    new Sanitizer({
      elements: ['p', 'div', 'span', 'b', 'a'],
      attributes: [{ name: 'style', $value: { type: 'style', properties: ['color', 'margin', 'background', 'font-family'] } }],
      comments: false,
      dataAttributes: false,
    }),
)
const globbed = lazy(
  () =>
    new Sanitizer({
      elements: [
        { name: 'a', attributes: [{ name: 'title', $value: { type: 'exact', allow: ['*a*a*a*a*a*a*b'] } }] },
        { name: 'p', attributes: [{ name: 'class', $value: { type: 'tokens', allow: ['lead', 'lang-*', '*-x*y'] } }] },
      ],
    }),
)
const urls = lazy(
  () =>
    new Sanitizer({
      elements: [
        { name: 'a', attributes: ['href'] },
        { name: 'img', attributes: ['src', 'srcset'] },
      ],
      $urls: { schemes: { https: true, mailto: true }, relative: true },
    }),
)

/** A config allowing `n` custom elements and `n` attributes. */
function bigConfig(n: number): SanitizerConfig {
  return {
    elements: Array.from({ length: n }, (_, i) => `x-e${i}`),
    attributes: Array.from({ length: n }, (_, i) => `a${i}`),
  }
}

/** R10: `<div>`, N distinct `<b>`, `</div>`, then N × `<div>x</div>` (N² nodes in the spec's tree). */
// The shared attributes before c=i make each Noah's Ark comparison cost more
// than the reconstruction, which otherwise dilutes the exponent into the
// 1.4–1.7 gap (CI measured 1.58 on the proof of concept's earlier bench).
function reconstruction(n: number): string {
  return '<div>' + Array.from({ length: n }, (_, i) => `<b d e f g h c=${i}>`).join('') + '</div>' + rep('<div>x</div>', n)
}

const TARGETS = {
  sanitize: (s: string) => sanitize(s),
  'sanitize (style rule)': (s: string) => sanitize(s, { sanitizer: styled() }),
  'sanitize (glob rule)': (s: string) => sanitize(s, { sanitizer: globbed() }),
  'sanitize ($urls)': (s: string) => sanitize(s, { sanitizer: urls() }),
  'new Sanitizer + first use': (c: SanitizerConfig) => sanitize('<p>x</p>', { sanitizer: new Sanitizer(c) }),
  'sanitize (dictionary)': (c: SanitizerConfig) => sanitize('<p>x</p>', { sanitizer: c }),
  parseHtmlFragment: (s: string) => parseHtmlFragment(s, 'body', { scripting: true }),
} satisfies Record<string, (x: never) => unknown>
type Target = keyof typeof TARGETS

const rep = (s: string, n: number) => s.repeat(n)
const attrs = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i)).join(' ')
const style = (css: string) => `<p style="${css.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">x</p>`

/**
 * Hostile inputs of size about `n` units. Deep nesting comes first
 * (`depth` ancestors), then `n` constructs whose scope checks walk the
 * whole stack of open elements in a naive implementation.
 */
// parseHtmlFragment returns the tree-construction dump, which indents each
// line by its node's depth, so a tree of depth D dumps in Θ(D²) characters
// whatever the parser does. The parser target therefore runs only on inputs
// whose dump grows linearly (the gate checks this: `dumpExponent`), and the
// deep inputs run through sanitize() only (docs/BENCHMARKING.md, "Complexity").
// `quadraticOutput` marks R10, whose spec tree itself has N² nodes.
export const CASES: { name: string; n: number; maxN?: number; quadraticOutput?: boolean; make: (n: number) => any; targets: Target[] }[] = [
  // Scope checks under deep nesting. <div> is special but transparent to the
  // list item and button scopes; <span> is not special, so "any other end
  // tag" walks past it.
  { name: '<li></li> under N <div>', n: 4_000, make: (n) => rep('<div>', n) + rep('<li></li>', n), targets: ['sanitize'] },
  { name: '<p></p> under N <div>', n: 4_000, make: (n) => rep('<div>', n) + rep('<p></p>', n), targets: ['sanitize'] },
  { name: '</p> (no p) under N <div>', n: 4_000, make: (n) => rep('<div>', n) + rep('</p>', n), targets: ['sanitize'] },
  { name: '</li> (no li) under N <div>', n: 4_000, make: (n) => rep('<div>', n) + rep('</li>', n), targets: ['sanitize'] },
  { name: '<button></button> under N <div>', n: 4_000, make: (n) => rep('<div>', n) + rep('<button></button>', n), targets: ['sanitize'] },
  { name: '<h1></h1> under N <div>', n: 4_000, make: (n) => rep('<div>', n) + rep('<h1></h1>', n), targets: ['sanitize'] },
  { name: '</h2> (no heading) under N <div>', n: 1_000, make: (n) => rep('<div>', n) + rep('</h2>', n), targets: ['sanitize'] },
  { name: '</x> under N <span>', n: 1_000, make: (n) => rep('<span>', n) + rep('</x>', n), targets: ['sanitize'] },
  { name: '<p></p> under <p><button> and N <div>', n: 1_000, make: (n) => '<p><button>' + rep('<div>', n) + rep('<p></p>', n), targets: ['sanitize'] },
  { name: '<li></li> under <li><ul> and N <div>', n: 1_000, make: (n) => '<li><ul>' + rep('<div>', n) + rep('<li></li>', n), targets: ['sanitize'] },
  { name: '<table></table> under N <div>', n: 1_000, make: (n) => rep('<div>', n) + rep('<table></table>', n), targets: ['sanitize'] },
  { name: '</thead> in a cell under N <div>', n: 4_000, make: (n) => '<table><tr><td>' + rep('<div>', n) + rep('</thead>', n), targets: ['sanitize'] },
  { name: '<td> in N nested tables', n: 2_000, make: (n) => rep('<table><tr><td>', n) + rep('<td>x', n), targets: ['sanitize'] },
  { name: 'deep nesting, N <div>', n: 20_000, make: (n) => rep('<div>', n) + 'x', targets: ['sanitize'] },
  { name: 'deep nesting, N <div> closed', n: 20_000, make: (n) => rep('<div>', n) + 'x' + rep('</div>', n), targets: ['sanitize'] },
  // Formatting elements: the adoption agency, Noah's Ark, reconstruction.
  {
    name: 'unclosed formatting (adoption agency)',
    n: 1_000,
    make: (n) => rep('<b><i><u><s><em><strong><font><code>', n) + rep('<p>x</b>y</i>z</u>', 4 * n),
    targets: ['sanitize'],
  },
  { name: 'N <a> (each closes the last)', n: 4_000, make: (n) => rep('<a href=x>t', n), targets: ['sanitize', 'parseHtmlFragment'] },
  { name: 'N <nobr>', n: 4_000, make: (n) => rep('<nobr>t', n), targets: ['sanitize', 'parseHtmlFragment'] },
  { name: "Noah's Ark: N distinct <b>", n: 600, make: (n) => Array.from({ length: n }, (_, i) => `<b c=${i}>`).join('') + 'x', targets: ['sanitize'] },
  { name: "Noah's Ark: N identical <b>", n: 4_000, make: (n) => rep('<b>', n) + 'x', targets: ['sanitize'] },
  {
    name: 'misnested </b> with N block children',
    n: 4_000,
    make: (n) => '<b>' + rep('<div>x</div>', n) + '<div>y</b>z',
    targets: ['sanitize', 'parseHtmlFragment'],
  },
  // Tables and foster parenting.
  {
    name: 'huge table (foster parenting)',
    n: 3_000,
    make: (n) => '<table>' + rep('<tr><td>c</td>foster <b>text</b></tr>', n) + '</table>',
    targets: ['sanitize', 'parseHtmlFragment'],
  },
  { name: 'foster-parented text runs', n: 4_000, make: (n) => '<table>' + rep('a<tr>', n), targets: ['sanitize', 'parseHtmlFragment'] },
  { name: 'foster-parented elements under N <div>', n: 2_000, make: (n) => rep('<div>', n) + '<table>' + rep('<span>x', n), targets: ['sanitize'] },
  // Foreign content.
  { name: 'deep SVG, N <g>', n: 10_000, make: (n) => '<svg>' + rep('<g>', n) + 'x', targets: ['sanitize'] },
  { name: 'deep MathML, N <mrow>', n: 10_000, make: (n) => '<math>' + rep('<mrow>', n) + 'x', targets: ['sanitize'] },
  { name: '</x> in SVG under N <g>', n: 800, make: (n) => '<svg>' + rep('<g>', n) + rep('</x>', n), targets: ['sanitize'] },
  { name: 'N HTML breakouts from SVG', n: 4_000, make: (n) => rep('<svg><g><b>x', n), targets: ['sanitize'] },
  // Tokenizer-level floods.
  { name: 'attribute flood, N attrs', n: 20_000, make: (n) => `<div ${attrs(n, (i) => `a${i}=x`)}>x</div>`, targets: ['sanitize', 'parseHtmlFragment'] },
  { name: 'duplicate attributes, N', n: 20_000, make: (n) => `<div ${attrs(n, () => 'a=x')}>x</div>`, targets: ['sanitize', 'parseHtmlFragment'] },
  { name: 'N tags with 50 attrs each', n: 2_000, make: (n) => rep(`<span ${attrs(50, (i) => `a${i}=x`)}>x</span>`, n), targets: ['sanitize'] },
  { name: 'long comment', n: 200_000, make: (n) => '<!--' + rep('a-', n) + '-->', targets: ['sanitize', 'parseHtmlFragment'] },
  { name: 'unterminated comment with --!', n: 100_000, make: (n) => '<!--' + rep('--!a', n), targets: ['sanitize', 'parseHtmlFragment'] },
  { name: 'char refs in text', n: 50_000, make: (n) => '<p>' + rep('&amp;&notin;&notit;&#x41;&lt', n), targets: ['sanitize', 'parseHtmlFragment'] },
  {
    name: 'char refs in one attribute',
    n: 50_000,
    make: (n) => `<a title="${rep('&amp;&notin;&notit;&#x41;&lt', n)}">x</a>`,
    targets: ['sanitize', 'parseHtmlFragment'],
  },
  { name: 'unmatched ampersands', n: 200_000, make: (n) => rep('&a', n), targets: ['sanitize'] },
  { name: 'long named-reference prefix', n: 50_000, make: (n) => rep('&CounterClockwiseContourIntegra', n), targets: ['sanitize'] },
  { name: 'N bogus comments', n: 50_000, make: (n) => rep('<!x>', n), targets: ['sanitize', 'parseHtmlFragment'] },
  { name: 'N processing instructions', n: 50_000, make: (n) => rep('<?x y>', n), targets: ['sanitize', 'parseHtmlFragment'] },
  { name: 'N bare "<"', n: 200_000, make: (n) => rep('< ', n), targets: ['sanitize', 'parseHtmlFragment'] },
  { name: 'long tag name', n: 200_000, make: (n) => '<' + rep('a', n) + '>x', targets: ['sanitize'] },
  { name: 'long unquoted attribute value', n: 200_000, make: (n) => '<a href=' + rep('x', n) + '>x', targets: ['sanitize'] },
  // Raw text, templates, select.
  { name: 'N <template> nested', n: 4_000, make: (n) => rep('<template>', n) + 'x', targets: ['sanitize'] },
  { name: 'N "</scrip" in <script>', n: 50_000, make: (n) => '<script>' + rep('</scrip', n), targets: ['sanitize'] },
  { name: 'N <option> in <select>', n: 10_000, make: (n) => '<select>' + rep('<option>x', n), targets: ['sanitize'] },
  { name: 'N <option> in <select>', n: 1_000, make: (n) => '<select>' + rep('<option>x', n), targets: ['parseHtmlFragment'] },
  { name: 'N <option selected> in <select>', n: 1_000, make: (n) => '<select>' + rep('<option selected>x', n), targets: ['parseHtmlFragment'] },
  // Inherent to the spec (R10): every <div>x reconstructs all N formatting
  // elements, so the tree has N² nodes (and its dump N³ characters). The
  // parser interface has no node budget, so it stays super-linear (hence maxN).
  {
    name: 'reconstruction: N <b c=i> reopened in N <div>s (inherent)',
    n: 100,
    maxN: 400,
    quadraticOutput: true,
    make: (n) => reconstruction(n),
    targets: ['parseHtmlFragment'],
  },
  // Deep cases go through sanitize() only: the parser interface's dump of a
  // tree N deep is N² characters.
  { name: '<option> under <select> and N <div>', n: 1_000, make: (n) => '<select>' + rep('<div>', n) + rep('<option>x', n), targets: ['sanitize'] },
  {
    name: 'N <option selected> with a <selectedcontent>',
    n: 1_000,
    make: (n) => '<select><button><selectedcontent></selectedcontent></button>' + rep('<option selected>x', n),
    targets: ['parseHtmlFragment'],
  },
  {
    name: 'N <option selected> with a <selectedcontent>, under N <div>',
    n: 1_000,
    make: (n) => '<select><button><selectedcontent></selectedcontent></button>' + rep('<div>', n) + rep('<option selected>x', n),
    targets: ['sanitize'],
  },
  { name: 'N misnested <a> in <option>s', n: 1_000, make: (n) => '<select>' + rep('<option><a><p></a>x', n), targets: ['parseHtmlFragment'] },
  {
    name: 'N misnested <a> in <option>s under N <div>',
    n: 1_000,
    make: (n) => '<select>' + rep('<div>', n) + rep('<option><a><p></a>', n),
    targets: ['sanitize'],
  },
  { name: 'N <template for> and no marker', n: 4_000, make: (n) => rep('<p>x</p>', n) + rep('<template for=a></template>', n), targets: ['parseHtmlFragment'] },
  {
    name: 'N <template for> and N markers after N <p>',
    n: 4_000,
    make: (n) => rep('<p>x</p>', n) + rep('<?start name=a><b>y</b><?end>', n) + rep('<template for=a></template>', n),
    targets: ['parseHtmlFragment'],
  },
  { name: 'N distinct tag names', n: 2_000, make: (n) => Array.from({ length: n }, (_, i) => `<x${i.toString(36)}>`).join(''), targets: ['parseHtmlFragment'] },
  {
    name: 'N <html a_i> (attribute merge)',
    n: 1_000,
    make: (n) => Array.from({ length: n }, (_, i) => `<html a${i}=x>`).join(''),
    targets: ['sanitize', 'parseHtmlFragment'],
  },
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
  // The node budget (SPEC "Deviations" §3): the same input through
  // sanitize(), which stops past 16 × length + 1,024 nodes and returns ''.
  { name: 'node budget: reconstruction amplification', n: 200, make: (n) => reconstruction(n), targets: ['sanitize'] },
  // Patterns (SPEC "Extensions"): the pattern fixed, the value growing.
  { name: 'glob: "*a*a*a*a*a*a*b" on N "a"s', n: 50_000, make: (n) => `<a title="${rep('a', n)}">x</a>`, targets: ['sanitize (glob rule)'] },
  {
    name: 'glob: tokens rule on N class tokens',
    n: 20_000,
    make: (n) => `<p class="${rep('lang-x lead other ', n)}">x</p>`,
    targets: ['sanitize (glob rule)'],
  },
  // URL policies.
  { name: '$urls: N <a href>', n: 4_000, make: (n) => rep('<a href="https://example.com/a?b=1">x</a>', n), targets: ['sanitize ($urls)'] },
  { name: '$urls: N disallowed <a href>', n: 4_000, make: (n) => rep('<a href="  JaVa\tScRiPt:alert(1)">x</a>', n), targets: ['sanitize ($urls)'] },
  {
    name: '$urls: srcset with N candidates',
    n: 10_000,
    make: (n) => `<img srcset="${rep('https://example.com/a.png 1x, ', n)}b.png 2x">`,
    targets: ['sanitize ($urls)'],
  },
  // Compiling a large config, with the allowlist growing.
  { name: 'config: new Sanitizer with N elements and attributes, then first use', n: 4_000, make: (n) => bigConfig(n), targets: ['new Sanitizer + first use'] },
  { name: 'config: dictionary with N elements and attributes', n: 4_000, make: (n) => bigConfig(n), targets: ['sanitize (dictionary)'] },
]

type Fn = (x: any) => unknown

function fastest(fn: Fn, input: unknown, reps: number): number {
  let best = Infinity
  for (let i = 0; i < reps; i++) {
    gc?.()
    const t0 = performance.now()
    fn(input)
    best = Math.min(best, performance.now() - t0)
  }
  return best
}

/**
 * Doubles `n` until one call takes at least `MIN_MS`, so timer and GC noise
 * stay small; `fast` when it stopped short (six doublings, or `maxN`).
 */
function scale(fn: Fn, make: (n: number) => unknown, n: number, maxN: number): { n: number; fast: boolean } {
  fn(make(n)) // warm-up
  let t = fastest(fn, make(n), 2)
  for (let i = 0; i < 6 && 2 * n <= maxN && t < MIN_MS; i++) {
    n *= 2
    t = fastest(fn, make(n), 2)
  }
  return { n, fast: t < MIN_MS }
}

function measure(fn: Fn, make: (n: number) => unknown, n: number): { times: number[]; exponent: number } {
  const inputs = [n, 2 * n, 4 * n].map(make)
  const times = inputs.map((input) => fastest(fn, input, REPS))
  return { times, exponent: Math.log2(times[2]! / times[0]!) / 2 }
}

if (import.meta.main) {
  const opts = gateOptions()
  const known = JSON.parse(readFileSync(new URL('complexity-known.json', import.meta.url), 'utf8')) as Record<string, { exponent: number; reason: string }>
  const failures: { what: string; reportOnly: boolean }[] = []
  const results: Record<string, { n: number; times: number[]; exponent: number; known: boolean; verdict: string; dumpExponent?: number }> = {}
  const seen = new Set<string>()

  console.log(`# Complexity: exponent = log2(t(4N) / t(N)) / 2; linear ≤ ${LINEAR_MAX}, super-linear ≥ ${SUPERLINEAR_MIN}\n`)
  for (const { name, n, maxN = Infinity, quadraticOutput, make, targets } of CASES) {
    for (const target of targets) {
      const key = `${name} / ${target}`
      if (seen.has(key)) throw new Error(`duplicate complexity case: ${key}`)
      seen.add(key)
      if (opts.only && !key.includes(opts.only)) continue
      const fn = TARGETS[target] as Fn
      const listed = key in known
      let size: number
      let fast: boolean
      try {
        ;({ n: size, fast } = scale(fn, make, n, maxN / 4))
      } catch (e) {
        // A case that throws (a stub, a bug) fails on its own; the others still run.
        const message = e instanceof Error ? e.message : String(e)
        console.log(`${key.padEnd(72)} threw: ${message}`)
        failures.push({ what: `${key}: threw: ${message}`, reportOnly: opts.reportOnly.includes(`complexity:${target}`) })
        continue
      }
      if (fast) console.log(`${key}: warning: a call at N=${size} still takes under ${MIN_MS} ms, so timer noise weighs on the exponent`)
      // Noise only ever makes a run look slower, so a case gets up to
      // `ATTEMPTS` measurements to show its expected side of the line: the
      // lowest exponent counts for an unlisted case, the highest for a listed one.
      let r = measure(fn, make, size)
      for (let i = 1; i < ATTEMPTS && (listed ? r.exponent < SUPERLINEAR_MIN : r.exponent > LINEAR_MAX); i++) {
        const again = measure(fn, make, size)
        if (listed ? again.exponent > r.exponent : again.exponent < r.exponent) r = again
      }
      const verdict = listed
        ? r.exponent < SUPERLINEAR_MIN
          ? 'FAIL: listed but not super-linear'
          : r.exponent > known[key]!.exponent + KNOWN_SLACK
            ? `FAIL: worse than the recorded exponent ${known[key]!.exponent}`
            : 'known super-linear'
        : r.exponent <= LINEAR_MAX
          ? 'ok'
          : 'FAIL: super-linear'
      // Through the parser interface the result is a dump; a case only
      // measures the parser if its dump grows linearly.
      let dumpExponent: number | undefined
      if (target === 'parseHtmlFragment' && !quadraticOutput) {
        const [a, b] = [size, 4 * size].map((k) => String(fn(make(k))).length)
        dumpExponent = Math.log2(b! / a!) / 2
        if (dumpExponent > DUMP_LINEAR_MAX)
          failures.push({
            what: `${key}: the dump grows with exponent ${dumpExponent.toFixed(2)}, so the case can't measure the parser; run it through sanitize() only`,
            reportOnly: false,
          })
      }
      results[key] = { n: size, times: r.times, exponent: r.exponent, known: listed, verdict, ...(dumpExponent === undefined ? {} : { dumpExponent }) }
      if (verdict.startsWith('FAIL'))
        failures.push({ what: `${key}: ${verdict.slice(6)} (exponent ${r.exponent.toFixed(2)})`, reportOnly: opts.reportOnly.includes(`complexity:${target}`) })
      const ms = r.times.map((t) => t.toFixed(1).padStart(8)).join(' ')
      console.log(`${key.padEnd(72)} N=${String(size).padEnd(7)} ${ms} ms  ${r.exponent.toFixed(2)}  ${verdict}`)
    }
  }
  for (const key of Object.keys(known))
    if (!seen.has(key)) failures.push({ what: `${key}: listed in bench/complexity-known.json but no such case`, reportOnly: false })
  console.log(`\n${Object.keys(results).length} of ${seen.size} cases measured; ${Object.keys(known).length} listed as known super-linear.`)
  finish('complexity', opts, failures, 'Fixed a listed case? Remove it from bench/complexity-known.json, with the reason (the list only shrinks).')
  writeResults(opts.json, 'complexity', { linearMax: LINEAR_MAX, superlinearMin: SUPERLINEAR_MIN, results })
}
