# pure-sanity

A zero-dependency HTML sanitizer in TypeScript, built on its own
WHATWG-compliant parser. **Status: tokenizer and tree builder done (WPT tree
construction: all but the 6 cases that execute scripts); the sanitizer's
config handling and in-parser sanitizing work (every WPT Sanitizer API
tree-construction case passes, checked as trees); the serializer works
(spec-exact, plus a sanitize mode); the sanitizer runs end to end with a
round-trip guarantee (output always reparses to the tree that was vetted,
checked by reparsing unless provably unnecessary), internally only: the
public `sanitize()` API is not built yet. A CSS module for style attributes
(`src/css/`: spec-exact tokenizer, declaration-list parser, canonical
serializer, URL-checking filter) is done as an internal module, not yet
wired into the sanitizer.**

## Development

Requires Node ≥ 22.18 (tsdown's minimum) and pnpm (version pinned in
`packageManager`; pnpm ≥ 9.7 or Corepack switches to it automatically).
TypeScript 7 (the native compiler) type-checks; tsdown builds ESM + `.d.ts`
into `dist/`.

```sh
pnpm install          # install from the lockfile
pnpm typecheck        # tsc 7, no emit
pnpm test             # vitest
pnpm build            # tsdown
pnpm bench            # throughput vs. sanitize-html, DOMPurify, parse5
pnpm bench:memory     # allocation per call, leaks, peak/retained memory, footprint
pnpm bench:memory --check   # ours only: fail on memory threshold violations (CI)
pnpm fuzz:css --skip-known  # CSS browser oracle (Chromium)
```

## Testing strategy

Sanitizers fail when their parser disagrees with the browser that later
renders the output (mutation XSS). So parser conformance comes first, and real
browsers are the final judge.

| Tier | What | Command | When |
|---|---|---|---|
| 1 | WPT tree-construction suite (1,870 cases × scripting on/off) with a ratchet baseline | `pnpm test` | Every PR |
| 2 | Property tests: our tree == parse5's tree on generated inputs; sanitizer output is idempotent and reparses to the vetted tree (generated inputs × configs × contexts), plus mXSS regressions | `pnpm test` (`FC_RUNS=50000` for more) | Every PR |
| 3 | Browser oracle: our tree == Chromium/Firefox/WebKit tree; divergences minimized to `fuzz/findings/` | `pnpm fuzz:browser --runs 20000` | Short on PRs, long nightly |
| 1 (CSS) | css-parsing-tests (91 cases) and WPT css-syntax (326 ported tests), each with a ratchet baseline of reasoned exceptions | `pnpm test` | Every PR |
| 2 (CSS) | CSS properties: serialization re-tokenizes identically, filter idempotent, no disallowed URL scheme (checked with the WHATWG `URL` parser), injection regressions | `pnpm test` | Every PR |
| 3 (CSS) | CSS browser oracle: Chromium's `element.style` == our parse, and our filter output reads back as vetted | `pnpm fuzz:css --skip-known --runs 20000` | Short on PRs, long nightly |

### The ratchet baseline

`test/baseline/<impl>.tree-construction.json` lists the WPT cases each
implementation currently fails. A case outside the list must pass; a case in
the list must still fail. When you fix cases, run `pnpm baseline` and commit
the shrunken list — it can only get shorter.
The CSS suites work the same way (`test/baseline/css-parsing-tests.json`,
`test/baseline/css-wpt.json`), mapping each case to the reason it fails
(mostly where the suite predates the current css-syntax-3 draft).

`parse5` runs through the same suite (`test/reference.test.ts`) to validate the
harness. Its baseline shows where parse5 8.0.1 lags the spec (processing
instructions, customizable `<select>`), which is where it is excluded as a
differential oracle.

### Debugging a case

```sh
node --experimental-strip-types scripts/show-case.ts 'tests1.dat#12'
node --experimental-strip-types scripts/show-case.ts --impl parse5 'template.dat#3 script-off'
node --experimental-strip-types scripts/show-case.ts --html '<table><b>x' --context div
pnpm fuzz:browser --browsers chromium --probe '<table><b>x'   # Chromium vs ours
```

### Test data

`vendor/wpt/` holds `.dat` files from
[web-platform-tests](https://github.com/web-platform-tests/wpt) (3-Clause BSD,
see `vendor/wpt/LICENSE.md`), pinned to the commit in `vendor/wpt/REVISION`.
Refresh with `pnpm update-wpt [sha]`; it also vendors `css/css-syntax`
(`vendor/wpt/css-syntax/`). `vendor/css-parsing-tests/` holds the CSS Syntax
JSON suites of [SimonSapin/css-parsing-tests](https://github.com/SimonSapin/css-parsing-tests)
(CC0, see its `LICENSE`), pinned in `vendor/css-parsing-tests/REVISION`;
refresh with `pnpm update-css-parsing-tests [sha]`.

## Not yet built

- The public `sanitize()` API (the WPT Sanitizer API cases in
  `vendor/wpt/sanitizer-api/` run against parsed trees and, end to end,
  against the reparsed output of the internal entry point
  `src/sanitize/sanitize.ts`: `test/sanitizer-wpt.test.ts`), and the
  DOMPurify / sanitize-html compatibility suites
- Browser oracle tier 4: insert sanitized output into a live page and check
  that nothing executes
- Wiring the CSS filter into the sanitizer for `style` attributes, and its
  public options (designed with the public API); `<style>` stylesheets stay
  out of scope
