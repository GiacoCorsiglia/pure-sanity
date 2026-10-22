// The node budget (docs/SPEC.md, "Hostile input protection"; docs/ARCHITECTURE.md
// §8, "Not linear while spec-exact"): a parse may create at most
// 16 × its input's length + 1,024 nodes. Past it the parser entry throws a
// RangeError and sanitize/sanitizeUnsafe return ''.

import { describe, expect, test } from 'vitest'
import { sanitize, sanitizeUnsafe } from '../src/index.ts'
import { parseDocument, parseFragment } from '../src/parser-entry.ts'
import { SanitizeEngine } from '../src/sanitize/index.ts'
import { NodeBudgetError, TreeBuilder, nodeBudget } from '../src/tree/index.ts'

/** Reconstruction amplification (R10): every `x` reconstructs all n formatting elements, so n² nodes. */
const r10 = (n: number) => '<div>' + Array.from({ length: n }, (_, i) => `<b id=${i}>`).join('') + '</div>' + '<div>x</div>'.repeat(n)

/** A denser variant: `n` formatting elements reopened in `m` paragraphs (about m × (n + 2) nodes), padded with `pad` characters that create no nodes. */
const dense = (n: number, m: number, pad: number) =>
  `<div title="${'p'.repeat(pad)}">` + Array.from({ length: n }, (_, i) => `<b id=${i}>`).join('') + '</div>' + '<p>x'.repeat(m)

describe('node budget', () => {
  test('nodeBudget is 16 × length + 1,024', () => {
    expect(nodeBudget(0)).toBe(1024)
    expect(nodeBudget(1000)).toBe(17_024)
  })

  test('R10 at N = 2,000 (44 KB in, 4M nodes unbounded) gives "" quickly', () => {
    const s = r10(2000)
    const t0 = performance.now()
    expect(sanitize(s)).toBe('')
    expect(sanitizeUnsafe(s)).toBe('')
    // Loose (CI machines vary; unbounded this is seconds per call and 4M nodes):
    // the next test checks that the parse stops at the budget.
    expect(performance.now() - t0).toBeLessThan(5000)
  })

  test('the parse stops at the budget: the arena never grows past it', () => {
    const b = new TreeBuilder({ retainBytes: Infinity })
    const s = r10(2000)
    let err: unknown
    try {
      b.parseFragment(s)
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(RangeError)
    expect(err).toBeInstanceOf(NodeBudgetError)
    expect((err as NodeBudgetError).limit).toBe(nodeBudget(s.length))
    // Grown only up to the budget (+ the null node), not to the 4M nodes the full tree has.
    expect(b.tree.kind.length).toBeLessThanOrEqual(nodeBudget(s.length) + 1)
    // Reset: empty tree, no input held.
    expect(b.tree.count).toBe(1)
    expect(b.tree.input).toBe('')
  })

  test('exact boundary: budget ≥ nodes parses, one character less (16 nodes less budget) gives ""', () => {
    const n = 100
    const m = 600
    const b = new TreeBuilder()
    const nodes = b.parseFragment(dense(n, m, 10_000), 'body').count - 1
    const base = dense(n, m, 0).length
    const pad = Math.ceil((nodes - 1024) / 16) - base
    expect(pad).toBeGreaterThan(0)
    const under = dense(n, m, pad)
    const over = dense(n, m, pad - 1)
    expect(nodeBudget(under.length)).toBeGreaterThanOrEqual(nodes)
    expect(nodeBudget(over.length)).toBeLessThan(nodes)

    expect(b.parseFragment(under, 'body').count - 1).toBe(nodes)
    expect(() => b.parseFragment(over, 'body')).toThrow(RangeError)

    const engine = new SanitizeEngine()
    const out = engine.sanitize(under, { sanitizer: null, safe: false })
    expect(engine.overBudget).toBe(false)
    expect(out.startsWith('<div title="ppp')).toBe(true)
    expect(out.split('<b id=').length - 1).toBe(n + m * n)
    expect(sanitizeUnsafe(under)).toBe(out)
    expect(sanitizeUnsafe(over)).toBe('')
    expect(engine.sanitize(over, { sanitizer: null, safe: false })).toBe('')
    expect(engine.overBudget).toBe(true)
  })

  test('ordinary large documents are unaffected', () => {
    const chunk =
      '<h2 id="s">Section</h2><p>Some <b>bold</b>, <i>italic</i> and <a href="https://example.com/">a link</a>.</p>' +
      '<ul><li>one<li>two</ul><table><tr><td>a<td>b</table><p><b><i>misnested</b> text</i></p><!-- c --><br>'
    const s = chunk.repeat(5000)
    const engine = new SanitizeEngine()
    const out = engine.sanitize(s)
    expect(engine.overBudget).toBe(false)
    expect(out.length).toBeGreaterThan(s.length / 2)
    const t = parseFragment(s)
    expect(t.count).toBeLessThan(s.length)
  })

  test('the engine and parser work normally on the next call after an abort', () => {
    const engine = new SanitizeEngine()
    expect(engine.sanitize(r10(1000))).toBe('')
    expect(engine.overBudget).toBe(true)
    expect(engine.sanitize('<b>ok</b><script>x</script>')).toBe('<b>ok</b>')
    expect(engine.overBudget).toBe(false)

    expect(sanitize(r10(1000))).toBe('')
    expect(sanitize('<p>a<i>b</p>c')).toBe('<p>a<i>b</i></p><i>c</i>')

    expect(() => parseFragment(r10(1000))).toThrow(RangeError)
    expect(parseFragment('<b>x</b>').count).toBe(6)
  })

  test('an abort leaves no oversized buffers beyond the retain limit', () => {
    const b = new TreeBuilder()
    expect(() => b.parseFragment(r10(2000))).toThrow(RangeError)
    expect(b.byteSize()).toBeLessThanOrEqual(4 * 1024 * 1024)
  })

  test('parseDocument and parseFragment throw a RangeError', () => {
    expect(() => parseDocument(r10(1000))).toThrow(RangeError)
    expect(() => parseFragment(r10(1000), 'body')).toThrow(/node budget/)
    expect(parseDocument('<p>x').count).toBeGreaterThan(1)
  })
})
