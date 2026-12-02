# Testing

How we check that an implementation meets [`SPEC.md`](SPEC.md) and the
public interface ([`src/interfaces/public.ts`](../src/interfaces/public.ts)
and the files it re-exports). This document is normative for the test
suite, as SPEC.md is for the library: the tests are written from it, and
a change to how conformance is checked changes this document first.

The tests are written from SPEC.md and the declarations in
`src/interfaces/` (the public interface, and
[`parser.ts`](../src/interfaces/parser.ts), the parser interface below),
never from an implementation. Any implementation that meets them passes
without touching a test. Speed, memory and complexity (including SPEC's
claims that patterns match in linear time and that the node budget bounds
processing time) are measured separately (`bench/`, [`BENCHMARKING.md`](BENCHMARKING.md)).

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
  they must pass too. They are also where a failure gets located: a
  contract test says that `sanitize` is wrong, not which part of it.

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
4. **Every allowance is a ratchet, and pins what it allows.** A listed
   failure must still fail *with the same output*, an unlisted case must
   pass, a skip must still match something, and a suite must still have
   the cases we recorded. A change in any direction fails the build until
   the list is reviewed.
5. **Nothing passes by running nothing.** A test file, suite, generator or
   oracle that checks zero cases, or fewer than recorded, fails. `.skip`,
   `.todo` and `.only` are not allowed in contract tests. `pnpm test` uses
   a small custom node:test reporter that counts tests per file and
   enforces both.
6. **Reproducible.** Every randomized test takes a seed and prints it on
   failure. Runs on pull requests use fixed seeds.

## The parser interface

### Which seams exist

The pipeline behind `sanitize()` runs several spec algorithms: argument
conversion and the config algorithms (WebIDL, the Sanitizer API), the
HTML tokenizer and tree construction, CSS parsing for `style` values, the
filter, the HTML fragment serializer and SPEC's round-trip check. Exposing
each as a stage would let the suites test each in isolation, but would
also fix the implementation's structure (it would rule out, say, one
streaming pass that tokenizes, filters and serializes together).

So a seam exists only where both hold:

- it is **a spec algorithm the product itself runs** (so any conformant
  implementation can run it alone, whatever its structure), and
- **the public API can't feed the suite its inputs.**

That gives exactly three, declared in `src/interfaces/parser.ts`:

| Function | Spec algorithm | Why the public API can't reach it | Suite |
|---|---|---|---|
| `tokenizeHtml` | the HTML tokenizer, from a given state | it never starts the tokenizer in an arbitrary state, alone | html5lib-tests `tokenizer/` |
| `parseHtmlFragment`, `parseHtmlDocument` | tree construction (no sanitizer) | it parses fragments in 17 contexts, scripting on, only; never documents | WPT tree construction |
| `parseCssComponentValueList` and three more | CSS Syntax 3 parsing | it shows only the filtered, re-serialized value | css-parsing-tests |

`parseHtmlDocument` is the one stretch: the product never parses a
document. It is the same tree builder started from its initial insertion
mode, and most tree-construction cases are documents, so it stays.

Filtering, serialization and the round-trip check have no seam. Their
conformance is checked through `sanitize()` and `sanitizeUnsafe()`, which
reach them fully. Every return value is in a format the suite defines,
as plain JSON data, so the seam fixes what the parsers compute and nothing
about how they are built.

The interface is locked like `src/interfaces/public.ts`. The
implementation provides it in `src/parser.ts`, the test-only counterpart of
`src/index.ts`, checked by `src/parser.test-d.ts`. It is not built or
published.

### Keeping the seam honest

A seam could be satisfied by code the product never runs (a second
parser, or results patched into the expected shape), so the parser tests
would pass while `sanitize()` is wrong. Two checks rule that out:

- **Wiring.** `test/meta/wiring.test.ts` walks the import graphs: every
  module reachable from `src/parser.ts` is also reachable from
  `src/index.ts`, except modules named `*.observe.ts`, which convert a
  result to a suite's format, are imported only by `src/parser.ts`, and
  themselves import only modules `src/index.ts` reaches. Neither graph
  reaches a package dependency, and no module under `src/` uses dynamic
  `import()`.
- **Same code.** A module reachable from both entries could still hold
  a second parser that only the seam calls. So
  `test/meta/same-code.test.ts` runs the parser suites' inputs twice under
  V8's precise coverage, attributed per call: through the parser
  functions, and through `sanitizeUnsafe()` and `sanitize()` placed where
  the parser would read them (an RCDATA tokenizer input inside a
  `<textarea>`, a CSS input as a `style` value). Every function under
  `src/implementation/` that the first run executes must also be executed
  by the second (the `*.observe.ts` modules aside). The first run is
  limited to what the product itself does: fragments with scripting on,
  and lists of component values and declarations, not documents,
  scripting off, or a single value or declaration.
- **Agreement.** `sanitizeUnsafe(x, { context })` with no sanitizer is the
  product's own parse and serialize. The *content* property (below)
  checks, over generated input, that reparsing that output through
  `parseHtmlFragment` gives the tree `parseHtmlFragment` gives for `x`, so
  a seam that parses differently from the product fails it.

## External suites

| Suite | Paths used | Run by |
|---|---|---|
| [web-platform-tests](https://github.com/web-platform-tests/wpt) | `html/syntax/parsing/resources/*.dat`, `sanitizer-api/`, `css/css-syntax/` | tree construction, Sanitizer API, CSS |
| [html5lib-tests](https://github.com/html5lib/html5lib-tests) | `tokenizer/` | tokenizer |
| [css-parsing-tests](https://github.com/SimonSapin/css-parsing-tests) | the component value and declaration JSON files | CSS |

### Pinning and fetching

`test/suites.json` is the only record of the suites in the repository.
For each suite it holds the git URL, the full commit SHA we test against,
the paths we use, and the number of cases each file we run held at that
commit.

```json
{
  "wpt": {
    "repo": "https://github.com/web-platform-tests/wpt.git",
    "commit": "<40-character SHA>",
    "paths": ["html/syntax/parsing/resources", "sanitizer-api", "css/css-syntax"],
    "cases": { "html/syntax/parsing/resources/tests1.dat": 112 }
  }
}
```

`scripts/fetch-suites.ts` makes each suite available at
`.cache/suites/<name>/<commit>/` (git-ignored): a shallow fetch of that
one commit (`git fetch --depth 1 --filter=blob:none origin <sha>`) with a
non-cone sparse checkout of just those paths, so only the needed files are
downloaded, and the commit hash verifies their content. It fetches into a
temporary directory and renames it into place only when complete, with a
marker file, so an interrupted fetch never looks like a suite; a
directory without the marker is fetched again. After the first run the
tests work offline. `pnpm test` runs it first, and tests read the suites
only through a helper that resolves paths from the manifest.

The runners fail when a file listed in `cases` is missing or holds a
different number of cases, when a file under a used path is neither run
nor skipped with a reason, and when a baselined or skipped case ID no
longer exists. So a wrong path, an upstream rename or a lost file can't
turn into zero cases quietly.

`pnpm suites:update <name> [sha]` sets a suite's commit (default: the
upstream default branch's head), fetches it and rewrites its `cases`. A
suite bump is then a diff to `test/suites.json` plus whatever baseline
changes the new cases bring, all reviewed together. Licenses stay with the
fetched copies; nothing third-party is committed.

### How each suite runs

Comparing trees: an expected tree and ours are compared as dumps
(`parseHtmlFragment`'s format). Where SPEC's output differs from the spec's
on purpose, the **expected** dump goes through one normalizer,
`test/support/spec-normalize.ts`, which applies what SPEC does to output
and cites the rule for each step:

- every §1 and §2 serializer rule: dropped processing instructions,
  comments that wouldn't tokenize back, text-only elements keeping only
  their text, raw text that could end its element, elements in the wrong
  namespace, `<plaintext>` ending the output, raw-text elements under
  `select`, and the rest of §2's elements written their own way;
- §3's depth limit, counting a template's contents as its children (the
  dump's `content` line is not a level).

The **actual** side (our output, reparsed) is never normalized, so an
implementation that skips one of these rules fails. The only differences
allowed there are the ones §1's round-trip equality allows: adjacent text
nodes merged, and the reparsed children of `<selectedcontent>` ignored.

- **Tokenizer** (`*.test` files): every test, in each of its
  `initialStates`, honoring `doubleEscaped` and `lastStartTag`, compared
  to `tokenizeHtml`. Parse errors are not compared (SPEC requires none).
  `xmlViolation.test` is skipped: it tests XML infoset coercion, not HTML
  tokenization. Tokenizer state switches driven by tree construction, and
  CDATA in foreign content, are covered through tree construction.
- **Tree construction** (`.dat` files): every case, with scripting on and
  off unless the case says `#script-on` or `#script-off`, through
  `parseHtmlDocument` or `parseHtmlFragment`, compared to `#document`
  exactly. The `#document-fragment` cases also run through
  `sanitizeUnsafe()`, scripting on only, when their context is one of
  SPEC's 17 or an element SPEC "Context" says parses exactly like `body`
  (which maps to `'body'`). The other contexts are skipped with SPEC's
  reason: SVG and MathML, and the HTML elements SPEC leaves out because
  they don't parse like `body` (`style`, `xmp`, `plaintext`, `frameset`
  and the like). The output, reparsed through `parseHtmlFragment`, must
  equal the normalized `#document`, unless the expected tree is one no
  string can produce (see the content property), where the output must be
  `''` or a fixed point.
- **Sanitizer API, `.dat` files**: every case through the public API,
  read as WPT's own harness reads it:
  - The function is the case's `#method` (`setHTML` → `sanitize()`,
    `setHTMLUnsafe` → `sanitizeUnsafe()`), defaulting by file as WPT's
    harness does.
  - The config is the case's `#config`. When it is absent, or doesn't
    parse as JSON, there is no `sanitizer` option, as in WPT.
  - A case with `#error` must throw that error.
  - The context is the case's `#document-fragment`, mapped as above, and
    `'body'` when there is none (the files' default, `div`, parses like
    `body`).
  - In `.sub.dat` files, `{{host}}` is replaced as WPT's server would.

  The output, reparsed through `parseHtmlFragment`, must equal the
  normalized `#document`.
- **Sanitizer API, `.html` files**: their testharness scripts run as
  written, in Node, against a small shim (`test/support/wpt-shim.ts`)
  that provides `test`, `assert_*` and `Sanitizer`, and maps
  `element.setHTML(html, options)` and `setHTMLUnsafe` to `sanitize()` and
  `sanitizeUnsafe()` with the element as the context. An element's
  children are the output reparsed, read-only. The shim's `document` holds
  the test page's own elements (so a test reads its data from its
  `<script>` blocks as in a browser), and the page's support scripts run
  as written, except the three helpers in
  `support/html5lib-testcase-support.js` that build and compare DOM trees:
  the shim's compare the output, reparsed, with the normalized expected
  tree, read the way the helper reads it. A test the shim can't run (it
  needs a live DOM, a document or Trusted Types) fails, and is listed in
  the baseline with its reason. An `.html` file that only
  loads a `.dat` file into a live DOM is skipped with the reason "run
  through its `.dat` file". No WPT test is ported by hand; what such a
  test checks is covered by a spec test instead, which names the WPT file.
- **CSS, css-parsing-tests**: `component_value_list`,
  `one_component_value`, `declaration_list` and `one_declaration` through
  the CSS parser functions, compared exactly (the suite's own error
  entries included). The block-contents, stylesheet, rule, byte-decoding
  and An+B files are out of scope (SPEC "Deviations" §4: only `style` values are parsed), and
  skipped with that reason.
- **CSS, WPT `css/css-syntax`**: the testharness scripts run through the
  same shim, extended with a minimal CSSOM: an element's `style` holds the
  declarations `parseCssDeclarationList` gives, and reads them back as
  SPEC §4's canonical value, obtained through `sanitize()` with a `style`
  rule. Tests that need stylesheets, selectors, property grammars or
  `var()` substitution fail and are baselined with their reason, as are
  the `serialize-*` tests where CSSOM's serialization differs from our
  canonical value. Files that test only selector parsing (An+B, unclosed
  attribute selectors, whitespace in selectors) are skipped, as their
  css-parsing-tests counterparts are. A crash test (`crashtests/`) has no
  testharness tests: it passes when its page loads and the CSS it holds or
  sets (`<style>` contents, inline styles its scripts write) parses, and
  sanitizes as a `style` attribute, without throwing.

### Following upstream

A weekly job (below) runs the conformance layer against each suite's
latest commit and writes, to the job summary, which cases would change
state and which `cases` counts would change. It fails only when it can't
run (a fetch, a missing path, a crash), so a broken report is visible.
Bumping the pin stays a deliberate pull request.

## The layers

| Layer | Where | Checks |
|---|---|---|
| Conformance | `test/conformance/` | The external suites, as above |
| Spec | `test/spec/` | Hand-written cases for every rule in SPEC.md |
| Types | `test/types/` | The public interface as users see it |
| Properties | `test/properties/` | SPEC's invariants over generated input |
| Differential | `test/differential/` | The parsers against parse5 on generated input |
| Package | `test/package/` | The built package |
| Meta | `test/meta/` | The suite itself: wiring, coverage, baseline and skip formats, the config generator's rejection share |
| Oracles | `oracles/` | Real browsers |

All of them except the type tests and the oracles, plus the implementation
tests, run with `pnpm test`, which uses Node's built-in test runner
(`node --test`, one process per file) on the `.ts` files directly, with
`node:assert/strict`. Development needs Node 22.18 or later, where
TypeScript runs without flags; the package itself still supports
Node 22.12.

### Spec tests

One file per SPEC.md section, and one top-level `describe` per heading,
named by its path (`'Extensions > $urls: a URL policy'`). Each rule,
example and numbered deviation gets at least one case, and SPEC's own
examples are tests verbatim.

Expected outputs are exact strings, asserted with one of two helpers that
say how stable the string is, following SPEC "Output stability":

- `assertStable` for output the spec defines byte for byte, and for CSS
  canonical values, which are part of a config's meaning. Changing one is
  a change of config meaning or accepted content.
- `assertFormatting` for the serializer rules SPEC adds on top. Such a
  string may change, with the reason in the commit, as long as the output
  stays safe and every check passes.

Some rules are checked with hand-built cases rather than generated input:

- **The node budget** (SPEC "Deviations" §3): inputs whose node count is
  easy to work out by hand, at the limit and one over. They include
  formatting-element clones the parser creates and discards, the fragment
  scaffolding of each context, and a re-parse in the round-trip check that
  has its own budget.
- **Recognizing a sanitizer**, step 3 (the browser's `Sanitizer`): a
  dedicated test file installs a fake `globalThis.Sanitizer` before its
  first import of the package and relies on running in its own process.
  The real thing is checked by the Sanitizer API oracle.

`test/meta/coverage.test.ts` reads SPEC.md's headings and fails on any
heading that no `describe` names, apart from a short, commented list of
headings with nothing to test (the informative "Ecosystem compatibility",
for example). It works at heading level: it catches a new section without
tests, not a new rule inside a tested section, which review must catch.

### Type tests

Files `test/types/*.test-d.ts` are type-checked by `pnpm typecheck` and
never run. They use `@ts-expect-error` for what must not compile, and an
exact type-equality helper for what must: the `readonly` and `as const`
list rules, `get()` returning mutable arrays, the exported names, and the
nominal `Sanitizer` brand. They are checked twice, with
`exactOptionalPropertyTypes` on (`tsconfig.json`) and off
(`tsconfig.loose.json`), since users build either way; what holds only
with it on is in `test/types/exact-optional.test-d.ts`, which the second
leaves out.

### Properties

[fast-check](https://fast-check.dev/) generates inputs (markup with the
edge cases mXSS lives in, configs, contexts, CSS values). The generators
and the config model live in `test/support/`. The properties are exactly
these, each citing the SPEC text it checks:

- **Content** (SPEC "`sanitize` and `sanitizeUnsafe`", "Deviations" §1–§3):
  with no sanitizer, reparsing `sanitizeUnsafe(x)` through
  `parseHtmlFragment` gives the normalized tree `parseHtmlFragment` gives
  for `x`. This catches a serializer that loses content, and it ties the
  seam to the product (above). Some parses can't be written as any string
  (`<form><div></form><form><input>` nests forms; `<a><table><a>x`), so
  the property applies when the tree is representable. A test-side
  serializer (`test/support/serialize-dump.ts`, the spec's fragment
  serialization over dumps) writes the expected tree, and the tree is
  representable when that string parses back to it. For unrepresentable
  trees, and inputs over the node budget, the output must be `''` or a
  fixed point, as the round-trip property checks.
- **Round trip** (SPEC "Deviations" §1): for any config, the output `o` of
  `sanitize` or `sanitizeUnsafe` satisfies `sanitizeUnsafe(o) === o` in
  the same context: it parses back to a tree that serializes to itself.
  The exception is `''` in the `html` context, the fallback output, which
  reparses with an implied `<head>` and `<body>`.
- **Within the config**: every element, attribute and comment in the
  output is one the config allows, by an independent model of the config
  in `test/support/`. The exceptions are attributes that `$setAttributes`
  adds (allowed by the element entry, and exempt from `$urls`). No URL
  attribute holds a URL the config rejects.
- **Idempotence** (not stated in SPEC; it follows from the design):
  `sanitize(sanitize(x)) === sanitize(x)` with the same config and context.
- **Safe is unsafe after "remove unsafe"** (SPEC "`sanitize` and
  `sanitizeUnsafe`"): for a `Sanitizer` `s`, `sanitize(h, { sanitizer: s })`
  equals `sanitizeUnsafe(h)` with a copy of `s` after `removeUnsafe()`, in
  every context except `script`.
- **Copies** (SPEC "`Sanitizer`"): `new Sanitizer(s.get())` behaves like `s`,
  also after the config has gone through JSON and `structuredClone`.
- **Equivalent contexts** (SPEC "Context"): `td`, `th` and `caption` give the
  same output as `body`.
- **WebIDL conversion** (SPEC "API", "Types"): equivalent configs give
  the same result, at the positions where SPEC makes them equivalent.
  - Lists can be arrays or other iterables.
  - The config, `$urls` and `$value` dictionaries can be plain objects or
    class instances, with members own or inherited, and `null` counts as
    `{}` for them.
  - The `$` maps (`$setAttributes`, `schemes`, the map form of
    `properties`) are the exception. They read own enumerable keys only,
    and a class instance or `null` there must throw, as SPEC says. Spec
    tests cover these.
- **Depth** (SPEC "Deviations" §3): no node in the output is deeper than
  256.
- **CSS** (SPEC "Deviations" §4): filtered `style` values satisfy
  invariants 1 (round trip) and 2 (idempotence).

`FC_SEED` and `FC_RUNS` set the seed and the number of runs. Pull requests
use a fixed seed and the default run count. The weekly job uses a random
seed (printed) and more runs. A shrunk counterexample that exposed a real
bug is added to the spec tests as a plain case.

### Differential

`parseHtmlDocument`, `parseHtmlFragment` and `tokenizeHtml` against parse5
on generated input (`test/differential/parse5.test.ts`). parse5 is a fast
first filter, not the judge. Where it lags the spec, its known gaps are
listed in one file (`test/differential/parse5-gaps.ts`), each with a
reason, an example and the browser behavior that confirms it, and
generated inputs in them are left out. Each gap records the most of the
inputs it may filter: one that filters nothing, or more than its share,
fails the run (with the default seed and runs). parse5 also runs through
the tree-construction suite with its own baseline
(`parse5-tree-construction.json`, category `parse5 gap`), so its gaps are
known rather than guessed.

### Package

Builds the package and imports `dist/` as a user would. It checks that
exactly the five names SPEC lists are exported, that `require()` of the
ES module works on the oldest supported Node (CI runs this file on
Node 22.12, fetched with `pnpm dlx node@22.12.0`, which `engines` must match), that `dist/index.d.ts` is the public interface with the
internal export stripped, and that nothing else is published.

### Oracles

Real browsers (Chromium, Firefox and WebKit, through Playwright) judge
what Node can't. Chromium runs as the full browser (Playwright's
`chromium` channel), never the headless shell, which can be another
version with other Sanitizer API behavior. Every page is a no-quirks document, and each oracle
asserts `document.compatMode === 'CSS1Compat'` before it starts.

- **Tree oracle**: the browser's parse
  (`document.createElement(context).innerHTML = x`, for each of SPEC's
  contexts) gives the same tree as `parseHtmlFragment`. The inputs are
  generated markup, the outputs of `sanitize` and `sanitizeUnsafe` under
  generated configs, and nesting near the 256 depth limit.
- **CSS oracle**: the browser reads a filtered `style` value the way our
  parser does, where syntax alone decides (SPEC "Deviations" §4,
  invariant 3).
- **Execution oracle**: sanitized output under generated and fixed configs,
  in every context, is inserted into an element of that context with
  `innerHTML`, and as page source. Events are dispatched and links
  activated, and no script may run. A control run first feeds the raw
  vectors through the same harness, and must see at least a recorded
  number execute in each vector category and insertion mode, so the
  oracle can't go blind.
- **Sanitizer API oracle**: in engines that ship the API, `sanitize(x, c)`
  is compared with `setHTML(x, { sanitizer: c })` read back as a tree,
  over generated inputs and configs without `$` keys, where SPEC's
  deviations allow. It also checks recognizing the real native `Sanitizer`.

Where a browser deviates from the spec, or SPEC's own deviations make a
comparison not apply, the case is listed in `oracles/deviations.ts` per
engine, with the reason, a predicate over inputs, the share of inputs it
may filter, and a probe: one input it covers, on which the browser
disagrees with us (`pnpm oracle:probe` shows the two trees). Every run
checks each probe: the predicate must cover it and the browser must still
disagree, so a deviation the browser has fixed fails the run and is
removed. SPEC's own deviations (marked `spec`) stay until SPEC changes, so
only their predicate is checked against the probe. A predicate that filters more than its share fails the run, so a
broad filter can't hide a whole feature. One that filters nothing doesn't
fail: some match one input in a thousand, which a random seed would turn
into a flaky failure, and the probe already shows the predicate covers a
real disagreement. `ORACLE_DEVIATIONS_LOG=1` prints each one's count,
zeros included.

The execution oracle's control counts are recorded per engine in
`oracles/execution-controls.json` (`ORACLE_RECORD=1` rewrites them). The
oracles run in every browser `ORACLE_BROWSERS` names (comma-separated,
default all three), with the seed `FC_SEED` and the runs `FC_RUNS`, as the
properties do. Findings (input, seed, engine, minimized case) are written
to `oracles/findings/` and uploaded by CI. `ORACLE_SURVEY=<n>` runs n
seeds and reports every finding, to calibrate a new browser in one run.

## Baselines

`test/baselines/<suite>.json` lists each case expected to fail. Nothing
else may fail, and each entry pins:

- **its category**, one of a fixed list in `test/baselines/categories.json`.
  Each category names the SPEC section that justifies it (a deviation, or
  "Known test differences" where a suite lags the spec), and the parse5
  baseline has categories of its own. Where it can, a category states a
  mechanical membership test that the meta tests apply to each entry, such
  as "the input contains `<?`" or "the file is `scripted_*.dat`".
- **its output**: our actual result (the output string, or the dump). A
  listed case whose output changes fails, so a baselined case can't drift
  to other output, unsafe or empty, unnoticed.

During the rewrite ([`REWRITE.md`](REWRITE.md)), the baselines also hold the
category **proof-of-concept bug**: a case the proof of concept gets wrong
for a reason SPEC doesn't justify. Its bugs are not fixed, but its cases
still run with their output pinned, so the rewrite has to make each one
pass (and then remove its entry). Where a generated-input layer finds such
a bug, the counterexample becomes a spec case in that category. The
category must be empty when the rewrite lands.

`pnpm baseline` rewrites the files from the current results. It keeps
existing categories and gives new entries the category `unclassified`,
which the meta tests reject until someone assigns one. Use it only for an
intended change, with the reason in the commit, never to make a red run
green.

Skips (whole files or suites out of scope) live in the runner that skips
them, each with its reason. They are ratcheted like baselines: a skip
that matches nothing fails, and `pnpm test` prints them.

`$urls` results depend on the runtime's `URL` parser (SPEC "The specs"),
so the baselines record the Node version they were written with, and a
different major version is reported.

## CI

`.github/workflows/ci.yml`:

| Job | When | Runs |
|---|---|---|
| `plan` | Every run | On a pull request, lists the changed files; when every one is Markdown other than `docs/SPEC.md` (which the tests read), every other job is skipped. A skipped job counts as passing for a required check |
| `check` | Every pull request and push to `main` | `pnpm check` (format, lint, types), `pnpm typecheck`, `pnpm build`, `pnpm test` (gated by `test/milestones.json` during the rewrite: "During the rewrite") |
| `package-oldest-node` | Every pull request and push to `main` | `pnpm build`, then the package tests on Node 22.12 |
| `oracles`, `oracles-weekly` | Every pull request and push to `main`; weekly | `pnpm build`, then the oracles in all three browsers. A fixed seed and small budgets on pull requests; weekly a random seed (printed) and 2,000 runs per property |
| `properties-weekly` | Weekly | The properties with a random seed (printed) and more runs |
| `suites-latest` | Weekly | The conformance layer against each suite's latest commit; reports to the job summary, fails only if it can't run |
| `gates`, `speed-weekly`, `bench-weekly`, `bench-reference` | See [`BENCHMARKING.md`](BENCHMARKING.md), "CI" | The benchmark gates and reports |

- The fetched suites are cached, keyed on the hash of `test/suites.json`,
  so a run downloads them only when the pins change.
- The `oracles` job runs in Microsoft's Playwright container image at the
  version `package.json` pins (`mcr.microsoft.com/playwright:v<version>-noble`),
  which ships the browsers and their system libraries. The job still pins
  Node with `setup-node` and installs the JavaScript dependencies with
  `pnpm install`, but installs no browsers or system packages, which is
  where the old job hung. A check fails the job if the image tag and the
  pinned `playwright` version differ.
- Every job has a `timeout-minutes` of 60, only as a backstop: no job is
  expected to come near it, and one that does has a bug to fix.

### During the rewrite

From M0 to M6 (docs/REWRITE.md) the implementation is rebuilt behind
stubs that throw, so most tests fail until their milestone. Two things
keep CI meaningful meanwhile; both are deleted at M6.

- **The gating list**, `test/milestones.json`: the tests that gate. An
  entry is a file (`test/meta/coverage.test.ts`) or a test by its names
  from the outermost, joined by ` > `
  (`test/spec/api.test.ts > API > exactly the three runtime names, no default export`),
  and gates that test and everything under it. `scripts/test.ts` runs
  every test, prints a pass and fail count per file (and writes it to the
  job summary), and fails only on a gated test, on a problem ("Principles"
  5, or a failure outside any test, such as an `after()` hook) in a file
  the list gates whole, or on an entry that matches no test that ran
  (renamed, a typo, or a file that failed to load). The `check`, `package-oldest-node`,
  `oracles` and `properties-weekly` jobs all run their files this way.
  Each milestone PR extends the list. Without the file, or with
  `PURE_SANITY_GATE=all`, every test gates, as after M6. While the list is
  active, properties report their first counterexample unshrunk
  (`FC_SHRINK=0`, set by `scripts/test.ts`), since shrinking a property
  that fails on a stub takes minutes; set `FC_SHRINK=1` to shrink one.
- **The overlay job** (deleted after M6; it ran on every pull request):
  head's `test/` and `bench/` run against the proof of concept's `src/`,
  in a worktree of `HEAD` with `src/` checked out from the proof of
  concept's commit (`POC_COMMIT` in `scripts/poc.ts`, the last commit
  before M0). Every test gates there (`PURE_SANITY_GATE=all`), and so
  does every benchmark gate, but the job only reports, to the job
  summary: a failure there is a test or benchmark that disagrees with the
  proof of concept, which tells a test bug from a rewrite bug. The
  oracles stayed in their own job.

## Not covered yet

- **Output stability across releases** (SPEC "Output stability"): once a
  version is published, a golden corpus of its outputs is kept, and each
  difference from it is classified as formatting, config meaning or
  accepted content, as SPEC requires a release to say.

## Debugging a case

- `pnpm case <suite case ID>` prints a conformance case: its input, the
  expected result, ours, and the baseline entry if any.
- `pnpm oracle:probe --browsers chromium --context td '<table><b>x'`
  shows a browser's tree next to ours; `pnpm oracle:probe --execution
  '<img src=x onerror=__x(1)>'` reports which `__x(…)` calls run, for the
  raw input and the sanitized output, inserted with `innerHTML` and as page
  source.
- `pnpm oracles` runs the oracles (`pnpm build` first: they load the built
  package).
- `node --test --test-name-pattern '<name>' <file>` runs one test.
