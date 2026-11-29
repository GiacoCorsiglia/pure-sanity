// Our parsers against parse5 on generated input (docs/TESTING.md,
// "Differential"): tokenizeHtml, parseHtmlDocument and parseHtmlFragment.
// Inputs a known parse5 gap matches (./parse5-gaps.ts) are left out.
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import fc from 'fast-check'
import { parseHtmlDocument, parseHtmlFragment, tokenizeHtml, type HtmlTokenizerState } from '../../src/parser.ts'
import { contextArbitrary, fcParams, htmlArbitrary } from '../support/arbitraries.ts'
import type { Context } from '../support/contexts.ts'
import { parse5Document, parse5Fragment, parse5Tokens } from '../support/parse5.ts'
import { GAPS } from './parse5-gaps.ts'

type Kind = 'tree' | 'tokenizer'
/** Per kind of input (a tree gap can't match a tokenizer input), how many inputs and how many each gap filtered. */
const seen: Record<Kind, number> = { tree: 0, tokenizer: 0 }
const filtered = new Map(GAPS.map((g) => [g, { tree: 0, tokenizer: 0 } as Record<Kind, number>]))
/** Whether a gap matches; counts the input either way. */
function inGap(html: string, where: { context: Context | null; tokenizer: boolean }): boolean {
  const kind: Kind = where.tokenizer ? 'tokenizer' : 'tree'
  seen[kind]++
  const gap = GAPS.find((g) => g.matches(html, where))
  if (gap) filtered.get(gap)![kind]++
  return gap !== undefined
}

test('parseHtmlDocument matches parse5', () => {
  fc.assert(
    fc.property(htmlArbitrary, fc.boolean(), (html, scripting) => {
      if (inGap(html, { context: null, tokenizer: false })) return
      assert.equal(parseHtmlDocument(html, { scripting }), parse5Document(html, { scripting }))
    }),
    fcParams(500),
  )
})

test('parseHtmlFragment matches parse5 in every context', () => {
  fc.assert(
    fc.property(
      htmlArbitrary,
      contextArbitrary.filter((c) => c !== 'html'),
      fc.boolean(),
      (html, context, scripting) => {
        if (inGap(html, { context, tokenizer: false })) return
        assert.equal(parseHtmlFragment(html, context, { scripting }), parse5Fragment(html, context, { scripting }))
      },
    ),
    fcParams(500),
  )
})

const STATES: [HtmlTokenizerState, string | undefined][] = [
  ['Data state', undefined],
  ['RCDATA state', 'title'],
  ['RAWTEXT state', 'style'],
  ['Script data state', 'script'],
  ['PLAINTEXT state', undefined],
]

test('tokenizeHtml matches parse5 from each initial state', () => {
  fc.assert(
    fc.property(htmlArbitrary, fc.constantFrom(...STATES), (html, [initialState, lastStartTag]) => {
      if (inGap(html, { context: null, tokenizer: true })) return
      const options = { initialState, lastStartTag }
      assert.deepEqual(tokenizeHtml(html, options), parse5Tokens(html, options))
    }),
    fcParams(500),
  )
})

after(() => {
  // A gap that filters nothing has been fixed in parse5 (or its predicate is wrong); one over its share hides too much.
  // PARSE5_GAPS_LOG=1 prints the counts, to recalibrate the shares.
  if (process.env.PARSE5_GAPS_LOG)
    for (const [g, n] of filtered) console.log(`tree ${n.tree}/${seen.tree}, tokenizer ${n.tokenizer}/${seen.tokenizer}: ${g.reason}`)
  if (process.env.FC_RUNS || process.env.FC_SEED) return // shares are calibrated for the default seed and runs
  for (const [gap, n] of filtered) {
    assert.ok(n.tree + n.tokenizer > 0, `parse5 gap filtered nothing: ${gap.reason}`)
    for (const kind of ['tree', 'tokenizer'] as Kind[]) {
      assert.ok(
        n[kind] / seen[kind] <= gap.maxShare,
        `parse5 gap filtered ${n[kind]} of ${seen[kind]} ${kind} inputs, over its share ${gap.maxShare}: ${gap.reason}`,
      )
    }
  }
})
