# Gates

How we know pure-sanity works: the commands that must pass, what each one
proves, and the lists of known failures and skips the gates allow, with
their reasons. What the library must do is [`SPEC.md`](SPEC.md) (with
[`src/api.ts`](../src/api.ts)); how it is built, and the measurements and
findings behind the gates, is [`ARCHITECTURE.md`](ARCHITECTURE.md).

Sanitizers fail when their parser disagrees with the browser that later
renders the output (mutation XSS). So parser conformance comes first, and
real browsers are the final judge.

## The checklist

Every gate must pass on every commit.

| Command | Proves |
|---|---|
| `pnpm typecheck` | Strict types; the implementation matches `src/api.ts` exactly (`src/index.ts`'s compile-time check, `test/api-types.test.ts`) |
| `pnpm test` | Everything marked (test) below |
| `pnpm build` | The code bundles, and `dist/index.d.ts` is generated from `src/api.ts` alone (`tsdown.config.ts`) |
| (test) `test/tokenizer.test.ts`, `tokenizer-differential.test.ts` | The html5lib tokenizer suite, all of it; the tokenizer agrees with parse5's on generated input |
| (test) `test/conformance.test.ts` | WPT tree construction (html5lib `.dat` files, scripting on and off), ratchet |
| (test) `test/reference.test.ts` | The harness itself: parse5 through the same WPT suite, its own ratchet |
| (test) `test/differential.test.ts` | Our tree = parse5's on generated input (input filters below) |
| (test) `test/tree.test.ts`, `serialize.test.ts` | Arena dump = DOM dump on every WPT input; the serializer's rules, WPT round trips, a parse5 differential |
| (test) `test/sanitizer-wpt.test.ts` | Every WPT `sanitizer-api` case through the parser's sanitizer hooks: all pass |
| (test) `test/sanitizer-api-wpt.test.ts`, `sanitizer-api-html.test.ts` | The same cases, and the `Sanitizer` class tests run as written, through the public API, ratchet; the DOM-free `.html` tests ported by hand |
| (test) `test/sanitize*.test.ts`, `api*.test.ts`, `native-sanitizer.test.ts` | Config conversion and validity, round-trip and idempotence properties over generated inputs × configs × contexts, the mXSS patterns, every extension, recognizing other copies' and the browser's `Sanitizer` |
| (test) `test/node-budget.test.ts` | The node budget (SPEC "Deviations" §3): over it `''`, at it the spec's output, the builder reusable after an abort |
| (test) `test/css*.test.ts` | css-parsing-tests and WPT `css/css-syntax` ratchets; CSS properties (re-tokenization round trip, filter idempotence, URL schemes by the WHATWG `URL` parser) |
| `pnpm bench:memory --check` | Allocation per call ≈ the output, no leak, retained memory within `THRESHOLDS` (`bench/memory.ts`) |
| `pnpm bench --check` | Speed: each corpus case through the public API within 2× its reference score (`bench/speed-baseline.json`), timed against an in-process calibration workload |
| `pnpm bench:complexity --check` | Hostile inputs at N, 2N, 4N scale linearly; known super-linear cases only shrink |
| `pnpm fuzz:browser --browsers chromium,firefox,webkit --skip-known --runs 5000 --seed 1` | Our trees = the browsers' trees, minus documented engine deviations |
| `pnpm fuzz:css --browsers chromium,firefox,webkit --skip-known --runs 5000 --seed 1` | Our CSS parse = `element.style`; our filter output reads back as vetted |
| `pnpm fuzz:xss --browsers chromium,firefox,webkit --runs 1000 --seed 1` | No sanitized output executes, inserted with `innerHTML` or as page source |

`FC_RUNS=50000 pnpm test` runs the property tests longer. How the speed and
complexity gates measure, and their noise margins: ARCHITECTURE.md, "Speed
and complexity gates".

### CI

`.github/workflows/ci.yml`, on every pull request and push to `main`: all
of the checklist, with the commands exactly as above. The oracles
(`fuzz:*`) use **fixed seeds** there, so a failure reproduces. **Nightly**,
the oracles alone run with **random seeds** (printed in the log) and longer
budgets (`--runs 100000`, `100000` and `10000`); findings are uploaded as
an artifact (`fuzz/findings/`).

## The ratchet rule

Every list below is a ratchet:

- A **listed** case must still fail (or still be skipped, or still be
  super-linear). When you fix one, remove it from the list in the same
  commit.
- An **unlisted** case must pass.
- `pnpm baseline` rewrites the test baselines (`test/baseline/*.json`)
  from the current results. Use it only for an intended change, with the
  reason stated in the commit; never to make a red run green.

These lists encode decisions and spec gaps, not bugs. Never "fix" or drop
an entry silently; changing one needs its reason in the same commit.

Output strings pinned by tests are byte-exact where the spec defines the
output. Where SPEC.md's "Output stability" leaves a degree of freedom (the
serializer rules it adds, the CSS serialization), a test's expected string
may be updated, with the reason in the commit, as long as the output stays
safe and every gate passes.

## Known failures and skips

By category. The files named hold the exact cases, each with its reason;
counts change when suites are re-vendored, so read them there (`pnpm test`
prints the skips, and `node -e "console.log(Object.keys(require('./test/baseline/sanitizer-api.json')).length)"`
counts a baseline).

### Test baselines (`test/baseline/`)

| File | Category | Reason |
|---|---|---|
| `pure-sanity.tree-construction.json` | `scripted_*.dat`, scripting on | They run JavaScript during parsing; the parser has no script engine (SPEC "Deviations" §1) |
| `parse5.tree-construction.json` | Where parse5 lags the spec | The reference harness's own ratchet, not ours (processing instructions, customizable `<select>`, …) |
| `sanitizer-api.json` | Processing instructions | The current spec parses them; we never output them (SPEC "Deviations" §2) |
| | Trees no markup can produce | Table parts the config moved out of their table, an HTML element directly in `svg`: the round-trip check converges to other content or gives `''` (SPEC "Deviations" §1); outputs pinned in `UNREPRESENTABLE` (`test/sanitizer-api-wpt.test.ts`) |
| | `Document.parseHTML`, `appendHTML()` and friends | DOM-only methods, not provided (SPEC "Deviations" §1) |
| | The built-in default config | whatwg/html `de953a7`, which we follow, lists a MathML `a` the vendored WPT copy does not |
| `css-parsing-tests.json` | Tokenization and parsing cases | The suite predates the current CSS Syntax draft (unicode-range and match tokens, U+0080/81, trimming, "consume a declaration") |
| `css-wpt.json` | `unicode-range` split by comments | WPT tests the older grammar; the current draft retokenizes the value |

### Skips and filters in the test code

| Where | Category | Reason |
|---|---|---|
| `test/tokenizer.test.ts` `EXCLUDED_FILES` | `xmlViolation.test` | XML infoset coercion, not HTML tokenization |
| `test/css-parsing-tests.test.ts` `OUT_OF_SCOPE` | Whole suites | Stylesheets, rules, byte decoding, An+B: out of scope |
| `test/css-wpt.test.ts` `NOT_PORTED_TESTS` | Individual tests | `var()` substitution is not modeled; comments are dropped by design |
| `test/support/parse5-input.ts` `PARSE5_BLIND_SPOTS`, `PARSE5_BUGS` | Generated inputs left out of the parse5 differentials | parse5 8.0.1 lags the spec there, or deviates where Chromium agrees with us (ARCHITECTURE "parse5 as an oracle"); the browser oracle covers them |

### Oracles and benchmarks

| Where | Category | Reason |
|---|---|---|
| `fuzz/browser-oracle.ts` `KNOWN_DEVIATIONS`, `KNOWN_MINIMIZED` | Per engine | Chromium, Firefox and WebKit deviations from the current spec, each confirmed with `--probe` (ARCHITECTURE "Browser oracle findings"); `--skip-known` applies them |
| `fuzz/css-oracle.ts` `KNOWN_DEVIATIONS` | Per engine | Engine CSS parsing deviations (ARCHITECTURE §6, "Browser oracle") |
| `bench/complexity-known.json` | Super-linear hostile inputs | The stack walks and rescans R1–R10 (ARCHITECTURE §8); the rewrite's D1–D5 remove them, after which only the inherent reconstruction amplification (R10, bounded by the node budget) may stay |

## Debugging a case

```sh
node --experimental-strip-types scripts/show-case.ts 'tests1.dat#12'
node --experimental-strip-types scripts/show-case.ts --impl parse5 'template.dat#3 script-off'
node --experimental-strip-types scripts/show-case.ts --html '<table><b>x' --context div
pnpm fuzz:browser --browsers chromium --probe '<table><b>x'   # Chromium vs ours
pnpm fuzz:xss --probe '<img src=x onerror=alert(1)>'          # does the sanitized output execute?
```

`fuzz/depth-probe.ts` compares the browsers' deep-nesting behavior with
ours (the basis of the 256 depth limit). Profiling: `node --cpu-prof`,
`--trace-deopt`, `--trace-opt`.

## Test data

`vendor/wpt/` holds files from
[web-platform-tests](https://github.com/web-platform-tests/wpt) (3-Clause
BSD, see `vendor/wpt/LICENSE.md`), pinned to the commit in
`vendor/wpt/REVISION`: the tree-construction `.dat` files, `css/css-syntax`
(`vendor/wpt/css-syntax/`) and `sanitizer-api/`. Refresh with `pnpm
update-wpt [sha]`. `vendor/html5lib-tests/` holds the tokenizer suite.
`vendor/css-parsing-tests/` holds the CSS Syntax JSON suites of
[SimonSapin/css-parsing-tests](https://github.com/SimonSapin/css-parsing-tests)
(CC0, see its `LICENSE`), pinned in `vendor/css-parsing-tests/REVISION`;
refresh with `pnpm update-css-parsing-tests [sha]`. After re-vendoring, a
new failure fails the ratchet: fix it, or list it with its reason.
