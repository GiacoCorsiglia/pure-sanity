// Sanitize, serialize and verify (docs/SPEC.md, "Deviations" §1, "The
// round-trip check"): parse in the context with the parser sanitizer,
// serialize what is emitted, and reparse the output without one to
// compare; on a mismatch, sanitize the output again, up to 4 passes. The
// reparse is skipped for plain output, which can't differ. Over the node
// budget (§3), on any pass, the result is ''.

import { type ParserSanitizer, TreeBuilder } from './html/builder.ts'
import { T } from './html/tags.ts'
import { NodeBudgetError, NS_HTML } from './html/tree.ts'
import { Comparer } from './serialize/compare.ts'
import { Serializer } from './serialize/serializer.ts'
import type { Context } from './serialize/walk.ts'

const PASSES = 4

/** The supported contexts (docs/SPEC.md, "Context"), by name. */
export const CONTEXT_NAMES: readonly string[] = [
  'body',
  'html',
  'form',
  'table',
  'caption',
  'colgroup',
  'tbody',
  'thead',
  'tfoot',
  'tr',
  'td',
  'th',
  'select',
  'template',
  'textarea',
  'title',
  'script',
]

let main: TreeBuilder | undefined
let check: TreeBuilder | undefined
const serializer = new Serializer()
const comparer = new Comparer()
const contexts = new Map<string, Context>(CONTEXT_NAMES.map((n) => [n, { id: T[n.toUpperCase()]! }]))

/** The verified output for `html` in context `name` (a CONTEXT_NAMES entry), filtered by `san` (null: none). */
export function run(html: string, name: string, san: ParserSanitizer | null): string {
  main ??= new TreeBuilder()
  // The reparse keeps less between calls: the memory budget covers both (docs/FINDINGS.md §6).
  check ??= new TreeBuilder(1 << 18)
  const ctx = contexts.get(name)!
  let input = html
  try {
    for (let pass = 0; pass < PASSES; pass++) {
      const t = main.parseFragment(input, NS_HTML, name, { scripting: true, sanitizer: san })
      const out = serializer.serialize(t, ctx)
      if (serializer.plain) return out
      // A pass that returns its input unchanged after a mismatch would repeat it.
      if (pass > 0 && out === input) return ''
      const r = check.parseFragment(out, NS_HTML, name, { scripting: true })
      const same = comparer.equal(t, ctx, r, serializer.log, serializer.logLen)
      check.release()
      if (same) return out
      main.release()
      input = out
    }
    return ''
  } catch (e) {
    if (e instanceof NodeBudgetError) return ''
    throw e
  } finally {
    main.release()
    check.release()
  }
}
