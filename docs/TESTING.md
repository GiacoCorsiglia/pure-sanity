# Testing

How we check that an implementation meets [`SPEC.md`](SPEC.md) and the
public interface ([`src/interfaces/public.ts`](../src/interfaces/public.ts)
and the files it re-exports). This document is normative for the test
suite, as SPEC.md is for the library: the tests are written from it, and
a change to how conformance is checked changes this document first.

The tests are written from SPEC.md and the declarations in
`src/interfaces/` (the public interface, and
[`parser.ts`](../src/interfaces/parser.ts), the parser interface below),
never from an implementation. Any implementation that meets them passes without
touching a test. Speed, memory and complexity are not covered here; they
are measured separately (`bench/`, [`GATES.md`](GATES.md)).

Sanitizers fail when their parser disagrees with the browser that later
renders the output (mutation XSS). So parser conformance comes first, and
real browsers are the final judge.

## Source layout

```
src/
  index.ts            the package entry: the implementation's values, typed by interfaces/public.ts
  index.test-d.ts     type-level check that index.ts matches interfaces/public.ts exactly
  parser.ts           the test-only entry: the implementation's parsers, typed by interfaces/parser.ts
  parser.test-d.ts    the same check for parser.ts
  interfaces/         NORMATIVE declarations, no runtime code
    public.ts         the barrel of what the package exports
    sanitizer.ts      the Sanitizer class and the config types
    sanitize.ts       sanitize(), sanitizeUnsafe() and their options
    parser.ts         the internal parser interface
  implementation/     everything else; replaceable, with its own *.test.ts beside the code
test/                 contract tests (from the outside)
oracles/              browser oracles (from the outside)
```

Each entry has a `.test-d.ts` beside it that checks at compile time that
its exports match its interface exactly (identical types, not just
assignable), so a change to an interface without the implementation (or
the reverse) fails `pnpm typecheck`. These are the only files outside
`src/implementation/` that import from it.

## Testing from the outside and from the inside

There are two kinds of tests, with different owners and different rules.

- **Contract tests** (`test/`, `oracles/`) test from the outside. They are
  written from SPEC.md and `src/interfaces/`, they are what this document
  specifies, and they decide whether an implementation conforms. A
  rewrite must pass them unchanged.
- **Implementation tests** (`src/implementation/**/*.test.ts`, beside the
  code they test) test from the inside. The implementer writes them for
  internal functions (a tokenizer state, a table lookup, an arena
  invariant), they may import anything in `src/implementation/`, and they
  belong to the implementation: a rewrite replaces or deletes them with
  the code. This document sets no rules for what they cover. They use the
  same runner, and `pnpm test` runs them alongside the contract tests, so
  they must pass too.

Nothing proves conformance only through an implementation test: if a rule
in SPEC.md matters, a contract test checks it. The principles below are
for contract tests.

## Principles

1. **Black box.** Contract tests import two modules only: `src/index.ts`
   (the public API) and `src/parser.ts` (the parser interface, below).
   Nothing under `src/implementation/` is imported by a contract test, a
   property, an oracle or a test script.
2. **Every hand-written test cites what it checks.** Its top-level
   `describe` names a SPEC.md heading (see "Spec tests"). Cases taken from
   elsewhere (an oracle finding, a known mXSS vector) also say where they
   came from.
3. **External suites run as published.** They are pinned by commit, not
   vendored, and run with as little porting as possible. A case we
   don't pass is listed with the SPEC rule that makes it fail.
4. **Every allowance is a ratchet.** A listed failure must still fail and
   an unlisted case must pass, so a change in either direction fails the
   build until the list is reviewed.
5. **Reproducible.** Every randomized test takes a seed and prints it on
   failure. Runs on pull requests use fixed seeds.

## The parser interface

The public API reaches the HTML parser only through fragment parsing in
17 contexts with scripting on, and the CSS parser only through `style`
filtering. That covers about a tenth of the tree-construction suite and
none of the tokenizer or CSS parsing suites. So the tests reach the
parsers through one internal seam, declared in `src/interfaces/parser.ts`:

| Function | Returns | Suite |
|---|---|---|
| `tokenizeHtml(input, { initialState, lastStartTag })` | html5lib tokenizer-test tokens | html5lib-tests `tokenizer/` |
| `parseHtmlDocument(html, { scripting })` | html5lib tree dump | WPT tree construction, `#document` cases |
| `parseHtmlFragment(html, context, { scripting })` | html5lib tree dump | WPT tree construction, `#document-fragment` cases |
| `parseCssComponentValueList(input)` and three more | css-parsing-tests JSON | css-parsing-tests |

Every return value is in a format the suite defines, so the seam fixes
what the parsers compute and nothing about how they are built. It is
locked like `src/interfaces/public.ts`. The implementation provides it in
`src/parser.ts`, the test-only counterpart of `src/index.ts`, checked by
`src/parser.test-d.ts`. It is not built or published.

## External suites

| Suite | Paths used | Run by |
|---|---|---|
| [web-platform-tests](https://github.com/web-platform-tests/wpt) | `html/syntax/parsing/resources/*.dat`, `sanitizer-api/`, `css/css-syntax/` | tree construction, Sanitizer API, CSS |
| [html5lib-tests](https://github.com/html5lib/html5lib-tests) | `tokenizer/` | tokenizer |
| [css-parsing-tests](https://github.com/SimonSapin/css-parsing-tests) | the component value and declaration JSON files | CSS |

### Pinning and fetching

`test/suites.json` is the only record of the suites in the repository:
for each, the git URL, the full commit SHA we test against, and the paths
we use.

```json
{
  "wpt": {
    "repo": "https://github.com/web-platform-tests/wpt.git",
    "commit": "<40-character SHA>",
    "paths": ["html/syntax/parsing/resources", "sanitizer-api", "css/css-syntax"]
  }
}
```

`scripts/fetch-suites.ts` makes each suite available at
`.cache/suites/<name>/<commit>/` (git-ignored). It does a partial, sparse
clone (`--filter=blob:none --sparse`) of just those paths at that commit,
so only the needed files are downloaded, and the commit hash verifies
their content. A suite already in the cache isn't fetched again, so after
the first run the tests work offline. `pnpm test` runs it first, and
tests read the suites only through a helper that resolves the path from
the manifest.

`pnpm suites:update <name> [sha]` sets a suite's commit (default: the
upstream default branch's head) and fetches it. A suite bump is then a
one-line diff to `test/suites.json` plus whatever baseline changes the new
cases bring. Licenses stay with the fetched copies; nothing third-party is
committed.

### How each suite runs

- **Tokenizer** (`*.test` files): every test, in each of its
  `initialStates`, honoring `doubleEscaped` and `lastStartTag`, compared
  to `tokenizeHtml`. Parse errors are not compared (SPEC requires none).
  `xmlViolation.test` is skipped: it tests XML infoset coercion, not
  HTML tokenization.
- **Tree construction** (`.dat` files): every case, with scripting on
  and off unless the case says `#script-on` or `#script-off`, through
  `parseHtmlDocument` or `parseHtmlFragment`, compared to `#document`
  exactly. The `#document-fragment` cases also run through
  `sanitizeUnsafe()` when their context is one of SPEC's 17: the output
  must parse back, through `parseHtmlFragment`, to the expected tree,
  unless SPEC "Deviations" §1 says the tree can't be written as markup.
- **Sanitizer API, `.dat` files**: every case through `sanitize()` or
  `sanitizeUnsafe()` as the file says, with the config and context it
  gives.
- **Sanitizer API, `.html` files**: their testharness scripts run as
  written, in Node, against a small shim (`test/support/wpt-shim.ts`)
  that provides `test`, `assert_*` and `Sanitizer`, and maps
  `element.setHTML(html, options)` and `setHTMLUnsafe` to `sanitize()` and
  `sanitizeUnsafe()` with the element as the context. A test the shim
  can't run (it needs a live DOM, a document or Trusted Types) fails, and
  is listed in the baseline with its reason. No WPT test is ported by
  hand; what such a test checks is covered by a spec test instead,
  which names the WPT file.
- **CSS**: css-parsing-tests' `component_value_list`,
  `one_component_value`, `declaration_list` and `one_declaration` through
  the CSS parser functions. The stylesheet, rule, byte-decoding and An+B
  files are out of scope (SPEC "Deviations" §4: only `style` values are
  parsed). WPT `css/css-syntax` is fetched but not run in Node: its
  tests observe CSSOM in a live page, so the CSS oracle covers the same
  ground against real browsers.

### Following upstream

A nightly job (below) runs the conformance layer against each suite's
latest commit and reports, without failing, which cases would change
state. Bumping the pin stays a deliberate pull request.

## The layers

| Layer | Where | Checks |
|---|---|---|
| Conformance | `test/conformance/` | The external suites, as above |
| Spec | `test/spec/` | Hand-written cases for every rule in SPEC.md |
| Types | `test/types/` | The public interface as users see it |
| Properties | `test/properties/` | SPEC's invariants over generated input |
| Differential | `test/differential/` | The parsers against parse5 on generated input |
| Package | `test/package/` | The built package |
| Oracles | `oracles/` | Real browsers |

All of them except the oracles, plus the implementation tests, run with
`pnpm test`, which uses Node's
built-in test runner (`node --test`) on the `.ts` files directly, with
`node:assert/strict`. Development needs Node 22.18 or later, where
TypeScript runs without flags; the package itself still supports
Node 22.12.

### Spec tests

One file per SPEC.md section, and one top-level `describe` per heading,
named by its path (`'Extensions > $urls: a URL policy'`). Each rule,
example and numbered deviation gets at least one case, and SPEC's own
examples are tests verbatim. Expected outputs are exact strings: SPEC
"Output stability" says which outputs are fixed byte for byte, and where
it leaves freedom (the serializer rules SPEC adds, CSS serialization) a
case's expected string may change, with the reason in the commit, as long
as the output stays safe and every check passes.

`test/spec/coverage.test.ts` reads SPEC.md's headings and fails on any
heading that no `describe` names, apart from a short, commented list of
headings with nothing to test (the informative "Ecosystem compatibility",
for example). So a new SPEC rule without a test is a failing test, not a
gap someone has to notice.

### Type tests

Files under `test/types/` are type-checked by `pnpm typecheck` and never
run. They use `@ts-expect-error` for what must not compile, and an exact
type-equality helper for what must: the `readonly` and `as const` list
rules, `exactOptionalPropertyTypes`, `get()` returning mutable arrays,
the exported names, and the nominal `Sanitizer` brand.

### Properties

[fast-check](https://fast-check.dev/) generates inputs (markup with the
edge cases mXSS lives in, configs, contexts, CSS values) and checks the
invariants SPEC states, each test citing its section. These include:

- **Round trip:** parsing the output with `parseHtmlFragment` in its
  context gives a tree whose serialization is the output.
- **Idempotence:** sanitizing the output again, with the same config and
  context, returns it unchanged.
- **Within the config:** every element, attribute and comment in the
  output is one the config allows, and no URL attribute holds a URL the
  config rejects.
- **Hostile input:** depth never exceeds 256 and the node budget gives
  `''` exactly when SPEC says it does (SPEC "Deviations" §3).
- **CSS:** filtered `style` values satisfy SPEC "Deviations" §4's round
  trip and idempotence invariants.

`FC_SEED` and `FC_RUNS` set the seed and the number of runs. Pull
requests use a fixed seed and the default run count; the nightly job uses
a random seed (printed) and more runs. A shrunk counterexample that
exposed a real bug is added to the spec tests as a plain case.

### Differential

`parseHtmlDocument`, `parseHtmlFragment` and `tokenizeHtml` against
parse5 on generated input. parse5 is a fast first filter, not the judge:
where it lags the spec, its known gaps are listed (one file, each with a
reason and the browser behavior that confirms it), and generated inputs
in them are left out. parse5 is also run through the tree-construction
suite with its own baseline, so its gaps are known rather than guessed.

### Package

Builds the package and imports `dist/` as a user would: exactly the five
names SPEC lists are exported, `require()` of the ES module works on the
oldest supported Node, `dist/index.d.ts` is the public interface with the
internal export stripped, and nothing else is published.

### Oracles

Real browsers (Chromium, Firefox and WebKit, through Playwright) judge
what Node can't:

- **Tree oracle:** a generated input parsed by the browser
  (`template.innerHTML` in each of SPEC's contexts) gives the same tree
  as `parseHtmlFragment`.
- **CSS oracle:** the browser reads a filtered `style` value the way our
  parser does, where syntax alone decides (SPEC "Deviations" §4,
  invariant 3).
- **Execution oracle:** sanitized output, inserted with `innerHTML` and as
  page source, with events dispatched and links activated, never runs
  script. A control run first checks that the raw vectors do execute in
  the same harness, so the oracle can't silently go blind.

Where a browser deviates from the spec, the case is listed per engine
with the reason, confirmed by a probe that shows the browser's tree next
to ours. Findings (input, seed, engine, minimized case) are written to
`oracles/findings/` and uploaded by CI.

## Baselines

`test/baselines/<suite>.json` maps each case ID that is expected to fail
to its reason, and nothing else is allowed to fail. Every reason starts
with the SPEC section that justifies it (`"Deviations §1: …"`, or
`"Known test differences: …"` where the suite lags the spec), and a test
checks the format, so a failure can't be listed without a rule behind it.
`pnpm baseline` rewrites the files from the current results, keeping the
existing reasons and writing `unclassified` for new entries, which the
format check then rejects until someone writes the reason. Use it only for
an intended change, with the reason in the commit, never to make a red
run green. Skips (whole files or suites out of scope) live in the runner
that skips them, each with its reason, and are printed by `pnpm test`.

## CI

`.github/workflows/ci.yml`:

| Job | When | Runs |
|---|---|---|
| `check` | Every pull request and push to `main` | `pnpm typecheck`, `pnpm build`, `pnpm test` |
| `oracles` | Every pull request and push to `main`; nightly | The three oracles in all three browsers. Fixed seeds and small budgets on pull requests; random seeds (printed) and large budgets nightly |
| `suites-latest` | Nightly | The conformance layer against each suite's latest commit; reports, never fails |
| `gates` | Every pull request and push to `main` | The benchmark gates (`GATES.md`), until the benchmarking rewrite replaces them |

- The fetched suites are cached, keyed on the hash of `test/suites.json`,
  so a run downloads them only when the pins change.
- The `oracles` job runs in Microsoft's Playwright container image at
  the version `package.json` pins (`mcr.microsoft.com/playwright:v<version>-noble`),
  which ships the browsers and their system libraries. Nothing is
  installed at run time, so nothing can hang there. A check fails the job
  if the image tag and the pinned `playwright` version differ.
- Every job has a `timeout-minutes` of 60, only as a backstop: no job is
  expected to come near it, and one that does has a bug to fix.

## Debugging a case

- `pnpm case <suite case ID>` prints a conformance case: its input, the
  expected result, ours, and the baseline entry if any.
- `pnpm oracle:probe --browsers chromium '<table><b>x'` shows a browser's
  tree next to ours; `pnpm oracle:probe --execution '<img src=x
  onerror=alert(1)>'` reports whether the sanitized output runs.
- `node --test --test-name-pattern '<name>' <file>` runs one test.
