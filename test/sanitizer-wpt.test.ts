// The WPT Sanitizer API tree-construction cases (vendor/wpt/sanitizer-api/
// *.dat, and the html5lib-format cases inlined in the .html runners), run
// through the tree builder's parser sanitizer hooks with the compiled config
// and compared as trees (the expectations describe the parsed fragment, not
// markup). Mirrors the .html runners: `#config` is JSON (unparsable means
// absent), `#method` defaults per file, `#error` names the exception the
// config must throw, and the result is compared with isEqualNode semantics
// (attribute order ignored, adjacent text nodes kept apart).
//
// The same cases end to end, through the public API and a reparse of its
// output, are test/sanitizer-api-wpt.test.ts (with a ratchet baseline).

import { describe, expect, test } from 'vitest'
import { parserSanitizer, removeUnsafe, sanitizerConfiguration } from '../src/sanitize/index.ts'
import { TreeBuilder, dumpArena } from '../src/tree/index.ts'
import { loadSuite, type SuiteCase } from './support/dat.ts'
import { SanitizerSpec, datCase, inlineRuns, normalize } from './support/sanitizer-wpt.ts'

/** A WPT `sanitizer` option for the internal API: a `new Sanitizer(…)` as its configuration. */
function option(sanitizer: unknown): unknown {
  if (!(sanitizer instanceof SanitizerSpec)) return sanitizer
  const c = sanitizerConfiguration(sanitizer.config)
  if (sanitizer.removeUnsafe) removeUnsafe(c)
  return c
}

/**
 * Cases this implementation is known to fail, with the reason. A listed case
 * must still fail (so the list only shrinks).
 */
const KNOWN_FAILURES: Record<string, string> = {}

function run(b: TreeBuilder, c: SuiteCase): { threw?: string; dump?: string } {
  const s = datCase(c)
  let sanitizer
  try {
    sanitizer = parserSanitizer(s.config, s.safe)
  } catch (e) {
    return { threw: (e as Error).name }
  }
  // "Parse HTML for insertion": the safe methods do nothing on a script element.
  if (s.safe && (s.context === 'script' || s.context === 'svg script')) return { dump: '' }
  return { dump: dumpArena(b.parseFragment(s.html, s.context, { sanitizer })) }
}

describe('WPT sanitizer-api tree construction', () => {
  const b = new TreeBuilder()
  for (const c of loadSuite('sanitizer-api')) {
    const f = c.fields
    test(`${c.id} ${JSON.stringify(f.data)} config=${f.config ?? '-'}`, () => {
      const result = run(b, c)
      const { expected } = datCase(c)
      const passed = f.error !== undefined
        ? result.threw === f.error
        : result.threw === undefined && normalize(result.dump!, true) === expected
      if (c.id in KNOWN_FAILURES) {
        expect(passed, `${c.id} now passes: remove it from KNOWN_FAILURES`).toBe(false)
        return
      }
      if (f.error !== undefined) expect(result.threw).toBe(f.error)
      else {
        expect(result.threw, 'threw').toBeUndefined()
        expect(normalize(result.dump!, true)).toBe(expected)
      }
    })
  }
})

describe('WPT sanitizer-api inline testcases', () => {
  const b = new TreeBuilder()
  for (const r of inlineRuns()) {
    test(`${r.id} ${JSON.stringify(r.html)} sanitizer=${(JSON.stringify(r.sanitizer) ?? '-').slice(0, 60)}`, () => {
      const tree = b.parseFragment(r.html, r.context, { sanitizer: parserSanitizer(option(r.sanitizer), r.safe) })
      expect(normalize(dumpArena(tree), true)).toBe(r.expected)
    })
  }
})
