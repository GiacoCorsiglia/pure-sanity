# Rewrite brief

For an agent rewriting pure-sanity from scratch for concision. Keep the
architecture, the public API and every gate; change how the code says it.
[`ARCHITECTURE.md`](ARCHITECTURE.md) is the full record (decisions,
findings, numbers); section numbers below refer to it. Read the specs
(whatwg/html at `de953a7`, CSS Syntax 3), not the old code.

**`src/api.ts` is the one thing the rewrite must not change.** It is the
hand-written public interface, normative together with
[`SPEC.md`](SPEC.md): every exported signature, entry shape, nested type
and doc comment. Keep it byte for byte; the rewritten implementation
imports its public types from it, `src/index.ts` keeps its compile-time
conformance check (exact type identity of the exported class and
functions with the declarations), and `dist/index.d.ts` stays generated
from it alone (`tsdown.config.ts`).

## What to build

One pass, no DOM: tokenizer → tree builder (sanitizing inside the parser) →
serializer, plus a round-trip check. Output is a string; no node objects.

1. **Tokenizer** (§1). WHATWG §13.2.5, pull-based (`next()` returns an
   integer kind; token data in reusable fields and an `Int32Array` of
   attribute ranges). Known tag names → `TagId` while scanning; strings are
   ranges into the input, decoded text goes to a side buffer only when it
   differs (references, CR/LF, NUL). The tree builder switches its state
   (RCDATA, RAWTEXT, script data, PLAINTEXT, CDATA allowed).
2. **Tree builder** (§2). Tree construction §13.2.6 and fragment parsing
   §13.4, including processing instructions, customizable `<select>`,
   `selectedcontent`, content patching (`<template for>`). Builds a real
   tree because the spec reparents (adoption agency, foster parenting,
   templates, patching).
3. **Sanitizer inside the parser** (§3). The spec's parser sanitizer
   configuration: removed and replaced-with-children elements are still
   created and pushed (so the parse continues identically) but never
   inserted; insertions into a replaced element go through the insertion
   target redirection map; the adoption agency has extra steps; attributes
   are filtered at creation (Noah's Ark compares the parsed ones). Parsing
   first and unwrapping after gives different trees: not allowed.
4. **Config compilation** (§3, §7). `SanitizerConfig` (WebIDL conversion,
   canonicalization, validity → `TypeError`, "remove unsafe") plus the `$`
   extensions, validated once by `new Sanitizer` (a dictionary passed as
   the `sanitizer` option: per call, as the spec does) and compiled per
   Sanitizer and method on first use (cached until a modifier changes the
   configuration; the default config's tables once, module-wide) into
   typed-array tables:
   element action by (namespace, `TagId`) and a hashed table for unknown
   names, attribute ids, global and per-element flags, URL policies
   (`UrlChecker`), linear glob patterns, CSS policies. Per call, only table
   reads; values are materialized only for attributes that need a look.
5. **Serializer** (§4). Spec fragment serialization, plus sanitize mode:
   always escape `&` in attributes, CR as `&#13;`, the extra LF after
   `pre`/`textarea`/`listing`, PIs and `template for` dropped,
   `selectedcontent` empty, text-only elements' rules, `plaintext` ends the
   output, non-round-tripping comments dropped, `maxDepth` (256: deeper
   nodes dropped with descendants). Computes the sound **plain** flag.
6. **Round trip** (§3 "Round-trip guarantee"). Plain → return. Else
   reparse the output with a second builder and compare with the emitted
   log (`TreeMatcher`, ranges only); mismatch → sanitize the output again,
   at most 4 passes, a round equal to its input gives up; give up → `''`.
7. **CSS** (§6). Spec-exact CSS Syntax 3 tokenizer and "parse a list of
   declarations" over the decoded `style` value; allowlists match the parsed
   form; output is a canonical re-serialization; every `url()`/`image-set()`
   through the URL policy.
8. **Public API** (§7, exactly; declared in `src/api.ts`, unchanged): a
   clone of the browser's HTML Sanitizer API. The only exports of
   `pure-sanity` (ESM, its only entry point; the parser is internal, no
   parser subpath):
   - `Sanitizer`: `constructor(config? | 'default')` ("set a configuration"
     with the permissive defaults; no argument or `'default'` = the built-in
     safe default config), `get()`, `allowElement`, `removeElement`,
     `replaceElementWithChildren`, `allowAttribute`, `removeAttribute`,
     `allowProcessingInstruction`, `removeProcessingInstruction`,
     `setComments`, `setDataAttributes`, `setJavascriptURLs`,
     `removeUnsafe`: each the spec's algorithm and return value, arguments
     in the config's entry shapes with their `$` members.
   - `sanitize(html, options?)` ≙ `setHTML`, `sanitizeUnsafe(html,
     options?)` ≙ `setHTMLUnsafe`, both running "get a sanitizer instance
     from options".
   - Types `SanitizerConfig`, `SanitizeOptions = { sanitizer?: Sanitizer |
     SanitizerConfig | 'default'; context?: … }`. `sanitizer`: a Sanitizer
     (private-field brand check), a plain dictionary (the spec's defaults
     for the method: restrictive for `sanitize`, permissive for
     `sanitizeUnsafe`; a Sanitizer object was canonicalized with the
     permissive ones) or `'default'` (the built-in config in both methods);
     absent = the default config (`sanitize`) or no sanitizing
     (`sanitizeUnsafe`); anything else, other strings included, throws.
     `context` is a closed list of 17: `body`, `html`, `form`, `table`,
     `caption`, `colgroup`, `tbody`, `thead`, `tfoot`, `tr`, `td`, `th`,
     `select`, `template`, `textarea`, `title`, `script` (`script`, per
     spec: `sanitize` gives `''`, `sanitizeUnsafe` the script text).
   - **Caching**: compiled tables per Sanitizer and per method, built on
     first use, dropped by a modifier that changes the config; the default
     config's once, module-wide; a plain dictionary is validated and
     compiled on every call. Safety is per call; there is no `isSafe`.
   - **Extensions** (`$` keys, §7): `$urls` (default URL policy),
     `$value` on an attribute entry (`exact`, `tokens`, `url`, `style`),
     `$setAttributes` on an element entry (author-trusted; `sanitize`
     silently skips unsafe values), `$onAttributes` (false drops `on*`
     attributes no list names; `TypeError` with a global `attributes`
     list). Extension data belongs to its entry: modifiers replace or
     remove it with the entry, never touch `$urls` (§7 rule 14).
     `removeUnsafe()` also sets `$onAttributes: false` (remove-list mode),
     deletes the `javascript` key from every `schemes` map and deletes
     unsafe `$setAttributes`, so afterwards `sanitizeUnsafe` ≡ `sanitize`
     (except the `script` context). `UrlPolicy.schemes` maps each scheme
     to `true` or a host list (`false` = absent) (ports compared; a host list on a host-less
     scheme such as `mailto` throws); `schemeRelative` is a boolean or a
     host list. Lists take any iterable (a string throws); name → value
     maps (`$setAttributes`, `schemes`, `properties` as an object) take
     plain objects only; scalars are strict.
   - **Unknown keys are ignored** everywhere, as WebIDL does (config at
     every level, unknown `$` keys, options; §7 rule 4).
   - **[stricter]** `sanitize` also drops URL values the URL parser fails
     on that start with `javascript:` as the parser reads them (§3).
   - **Failure modes**: `''` silently on round-trip non-convergence and on
     the node budget (see "Hostile input" below); the methods
     throw (`TypeError`) only for a non-string `html` or invalid
     option/config values.
   - §7's rules and its "Resolved in implementation" list are part of the
     contract.

   **Output contract** (§7 rule 12): where the spec defines the output
   (fragment serialization), it must match byte for byte; tests of that
   stay byte-exact. The sanitize-mode extras (item 5 above) and the CSS
   canonical form of `style` values are a degree of freedom: a test that
   pins the exact string of an extra may get its expected string updated,
   with the reason stated in the commit, as long as the output stays safe
   and every gate (round trip, oracles, ratchets) passes.

   **Platform** (§7 rule 13): ESM only, `engines` node `>=22.12`, ES2022;
   the only globals required are `URL` and `TextDecoder`.

   **Spec features, not deviations**: the `script` context; an allowed
   `<style>` keeping its content unchanged in both methods (the default
   config doesn't allow it); unicode-range retokenizing (the current CSS
   Syntax draft; our one interpretation: retokenize the final value after
   `!important` removal, since the literal wording would bring
   `!important` back). Callbacks/hooks, parser options and stylesheet
   sanitizing are other libraries' features, not in the spec, and not
   offered. Processing instructions: the current HTML spec parses them
   (content patching, 2025), no browser ships it; we always drop them
   (patching neutralized, and today's browsers would not round-trip them).

## Constraints to keep

- **The public interface**: `src/api.ts` unchanged, the implementation
  checked against it by `pnpm typecheck` (see the top of this brief).
- **Struct-of-arrays arena**: a node is an index into typed arrays (§2
  "Arena layout"); reparenting is integer writes; ≤ ~48 B per node; strings
  are ranges into the input or the side buffer; attribute records shared by
  clones are immutable. Iterative walks only (100k-deep input is tested).
- **Zero allocation in steady state** (§"Memory", policy): reusable,
  grow-only buffers owned by reusable instances; allocation per call ≈ the
  output string; buffers over the retain limit (4 MiB per builder, 2 MiB
  serializer) are dropped after the call; no per-token or per-node objects;
  monomorphic hot loops over integers.
- **Decided defaults** (§3): `maxDepth` 256; content patching neutralized
  (`for` removed from `<template>`, PIs never output); `selectedcontent`
  emitted empty; hostile-input work bounded (next section).
- **Hostile input, built in from the start**: §8. Indexed stack of open
  elements (key and category chains with order labels; every scope check,
  "any other end tag", `li` loop, reset of the insertion mode and foreign
  end tag O(1)), linked AFE with per-tag and Noah's Ark class tails, name
  interning, growable `html`/`body` attributes, select bookkeeping off in
  sanitize mode and cached in the parser API. Reconstruction amplification
  (N² nodes from linear input) is inherent to the spec, so a node budget
  bounds it: arena nodes ≤ 16 × input length + 1,024, else the methods
  return `''` (the internal parser entry throws `RangeError`). Built:
  `Tree.alloc`'s one bound check (ARCHITECTURE §8, "Not linear while
  spec-exact"), tested in `test/node-budget.test.ts` (an R10 input over the
  budget gives `''`, one under it the spec's output); keep it.
- **Exactness first**: never trade conformance for speed or brevity. A
  "simplification" that changes any gate result is a bug.

## Gate checklist

All must pass on every commit (CI runs the first eight on every push and
PR; the oracles with fixed seeds, nightly with random ones).

| Command | Proves |
|---|---|
| `pnpm typecheck` | strict types; the code matches `src/api.ts` exactly (`src/index.ts`, `test/api-types.test.ts`) |
| `pnpm test` | everything below marked (test) |
| `pnpm build` | the code bundles, and `dist/index.d.ts` is `src/api.ts` (tsdown) |
| (test) `test/tokenizer.test.ts` | html5lib tokenizer suite: 7,049 runs, all pass |
| (test) `test/conformance.test.ts` | WPT tree construction, ratchet: 3,898 / 3,904 |
| (test) `test/reference.test.ts` | the harness: parse5 against WPT, its own ratchet |
| (test) `test/differential.test.ts`, `tokenizer-differential.test.ts` | parse5 differential over generated input (filters: §"parse5 as an oracle") |
| (test) `test/tree.test.ts`, `serialize.test.ts` | arena dump = DOM dump on all WPT inputs; serializer rules, WPT round trips |
| (test) `test/sanitizer-wpt.test.ts` | every WPT sanitizer-api case through the builder hooks: all pass |
| (test) `test/sanitizer-api-wpt.test.ts`, `sanitizer-api-html.test.ts` | the same through the public API, ratchet: 994 / 1,016 runs, 134 / 142 class tests |
| (test) `test/sanitize*.test.ts`, `api*.test.ts` | config conversion, round-trip properties, 72 mXSS patterns, extensions, idempotence |
| (test) `test/css*.test.ts` | css-parsing-tests and WPT css-syntax ratchets, CSS properties |
| `pnpm bench:memory --check` | allocation per call ≈ output, no leak, retention ≤ limits |
| `pnpm bench --check` | speed: each corpus case ≤ 2× its reference score |
| `pnpm bench:complexity --check` | hostile inputs scale linearly; known list only shrinks |
| `pnpm fuzz:browser --browsers chromium,firefox,webkit --skip-known --runs 5000 --seed 1` | our trees = the browsers' (minus documented deviations) |
| `pnpm fuzz:css … --skip-known --runs 5000 --seed 1` | our CSS parse and filter output = `element.style` |
| `pnpm fuzz:xss … --runs 1000 --seed 1` | no sanitized output executes, `innerHTML` or page source |

Ratchets: a listed failure must still fail (fix it, then remove it);
anything unlisted must pass. `pnpm baseline` rewrites the test baselines:
use it only for an intended, reasoned change.

## Known failures and skips: intended behavior

These encode decisions or spec gaps, not bugs. Keep them; never "fix" or
drop one silently. Changing one needs a reason in the same commit.

| List | Entries | Reason |
|---|---|---|
| `test/baseline/pure-sanity.tree-construction.json` | 6 | `scripted_*.dat` with scripting on: they run JavaScript during parsing |
| `test/baseline/parse5.tree-construction.json` | 267 | where parse5 lags the spec (the reference harness, not ours) |
| `test/baseline/sanitizer-api.json` | 30 | 11 processing-instruction runs (the current spec parses PIs; no browser does yet; we never output them, decided default 2); 11 unrepresentable expected trees (no markup reparses to them: 10 table-structure cases, an HTML element directly in `svg`; outputs pinned); 8 `Sanitizer` class tests: `Document.parseHTML` (2) and `appendHTML()` and friends (5) (DOM methods, §7 rule 8), and the default config (whatwg/html lists a MathML `a` this WPT copy does not) |
| `test/baseline/css-parsing-tests.json` | 20 | the suite predates the current draft (unicode-range tokens, match tokens, U+0080/81, trimming, "consume a declaration") |
| `test/baseline/css-wpt.json` | 6 | unicode-range values split by comments in the current draft |
| `test/tokenizer.test.ts` `EXCLUDED_FILES` | 1 file | `xmlViolation.test`: XML infoset coercion, not HTML tokenization |
| `test/css-parsing-tests.test.ts` `OUT_OF_SCOPE` | 6 files | stylesheets, rules, byte decoding, An+B: out of scope |
| `test/css-wpt.test.ts` `NOT_PORTED_TESTS` | 7 | `var()` substitution not modeled; comments dropped by design |
| `test/differential.test.ts` input filters | 7 rules | parse5 deviations where Chromium agrees with us (§"parse5 as an oracle") |
| `fuzz/browser-oracle.ts` `KNOWN_DEVIATIONS`, `KNOWN_MINIMIZED` | per engine | Chromium, Firefox and WebKit deviations from the current spec (§"Browser oracle findings") |
| `fuzz/css-oracle.ts` `KNOWN_DEVIATIONS` | per engine | engine CSS parsing deviations (§6 "Browser oracle") |
| `bench/complexity-known.json` | 19 | super-linear today, causes R1–R10 in §8; after the rewrite only the inherent reconstruction case may stay |

## After the rewrite

Phase 5b, profiling and fast paths (§5: no-markup input at `indexOf`
speed, already-clean input returned as is; tokenizer per-token cost; arena
packing), comes after the rewrite and must keep every gate above green.
