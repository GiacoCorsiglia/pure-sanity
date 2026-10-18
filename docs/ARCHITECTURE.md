# Architecture and plan

## Goal

A zero-dependency TypeScript HTML sanitizer that is **exactly** WHATWG
spec-compliant (that's what makes it safe) and **as fast as possible** (that's
what makes it interesting). HTML parsing is a solved problem; doing it with
near-zero allocation in JavaScript is not.

## Baseline (what we're beating)

Node 22.22, this repo's `npm run bench` (`bench/corpus.ts`), 700 ms budget per case:

| Input | floor: `indexOf('<')` | htmlparser2 tokenize (not spec) | parse5 (spec parse, no sanitize) | sanitize-html | isomorphic-dompurify |
|---|---|---|---|---|---|
| plain text, 0.1 KB | 0.3 µs | 3.2 µs | 11.7 µs | 6.7 µs | 19.5 µs |
| rich text, 5.1 KB | 5.8 µs | 113 µs | 295 µs | 685 µs (7.6 MB/s) | 6,806 µs (0.8 MB/s) |
| messy/adversarial, 6.3 KB | 9.5 µs | 203 µs | 453 µs | 1,009 µs | 10,910 µs |
| large rich text, 509 KB | 0.38 ms | 12 ms | 140 ms | 80 ms | 711 ms |

isomorphic-dompurify exhausted an 8 GB heap in an uncapped loop on the 509 KB
input, hence the iteration cap in `bench/run.ts`.

**Targets:** parse + sanitize + serialize at ≥ 50–100 MB/s on rich text
(~10× sanitize-html, ~100× DOMPurify/jsdom); plain text at near `indexOf`
speed. These are goals to measure against, not promises.

## Design principles

1. **One pass, no DOM.** Tokenizer → tree builder → sanitizer → serializer.
   The output is a string; no node objects ever exist.
2. **Zero allocation in steady state.** All working memory lives in typed
   arrays that are reused across calls and only grow. The only per-call
   allocation should be the output string.
3. **Strings are offsets.** Tag names, attribute names/values and text are
   `(start, end)` ranges into the input. Strings are materialized only when
   unavoidable (decoded character references, NUL/CR replacement, unknown
   tag names), into a side buffer.
4. **Integers, not strings, on the hot path.** Known tag and attribute names
   map to small integer IDs via a build-time generated lookup. Allow/deny
   decisions are typed-array lookups by ID.
5. **Monomorphic, branch-predictable code.** A single `switch`-in-a-loop
   state machine over `charCodeAt`; no closures, no per-token objects, no
   polymorphic call sites. Bulk-scan runs of text with `indexOf` / sticky
   regexes, which run at native speed.
6. **Correctness gates speed.** Every optimization must keep the WPT ratchet
   green and survive the browser oracle. Never trade conformance for speed.

## Components

### 1. Tokenizer (`src/tokenizer/`)

Pull-based, allocation-free, spec-exact (WHATWG §13.2.5).

- `next(): TokenKind` advances and returns an integer token kind. Token data
  lives in reusable fields on the tokenizer: `tagId`, name range, `selfClosing`,
  attribute ranges in an `Int32Array`, text range, etc.
- The tree builder drives it and may switch the tokenizer state between tokens
  (RCDATA, RAWTEXT, script data, PLAINTEXT), set the "last start tag" for
  appropriate-end-tag checks, and toggle CDATA-allowed for foreign content —
  exactly as the spec's tree construction requires.
- Character tokens are emitted as **runs**, not single characters, with a flag
  saying whether the run is a verbatim slice of the input or was decoded
  (char refs, NUL, CR/LF normalization) into the side buffer. Whitespace-only
  runs are distinguishable cheaply (tree construction cares).
- Input preprocessing (CR/CRLF → LF, NUL handling) is folded into scanning,
  never a separate full-string pass.
- Named character references: a build-time generated compact trie in a typed
  array (≈2,200 entries, including legacy no-semicolon forms and the attribute
  "historical reasons" rule).
- Parse error reporting is **off the hot path**: optional and not needed for
  sanitization.
- Conformance: 100% of `vendor/html5lib-tests/tokenizer/*.test` (excluding
  only cases that test parse-error codes, if we don't implement them), via a
  test-only adapter that converts tokens to the html5lib JSON format.

### 2. Tree builder on an arena (`src/tree/`)

The spec's tree construction can reparent nodes after creation (adoption
agency algorithm, foster parenting, `<html>`/`<body>` attribute merging,
template contents). So we keep a tree, but as a **struct-of-arrays arena**:

- A node is an integer index. `parent`, `firstChild`, `lastChild`,
  `nextSibling`, `kind`, `tagId`, `namespace`, `flags`, `textStart/End`,
  `attrStart/Count` are typed arrays.
- Reparenting is a handful of integer writes, so the rare spec paths stay cheap.
- The stack of open elements and the list of active formatting elements are
  `Int32Array` stacks of node indices.
- `src/tree-dump.ts` gets an arena-aware variant so the existing WPT ratchet
  and differential tests run unchanged.

### 3. Sanitizer during construction (`src/sanitize/`)

- `createSanitizer(config)` compiles config once into typed-array tables
  (per-tag allow/drop/unwrap, per-attribute allow, URL-attribute set). Per-call
  setup cost ≈ 0.
- **Disallowed nodes are still parsed and inserted**, then flagged. A dropped
  `<table>` or `<svg>` still changes how everything after it parses; skipping
  it during parsing is exactly how mXSS bugs are made.
- URL and other value checks only materialize the strings they must inspect.
- Default policy: follow the WHATWG Sanitizer API's safe default config, tested
  by `vendor/wpt/sanitizer-api/*.dat`. DOMPurify- and sanitize-html-compatible
  presets come later, as configs over the same engine.

### 4. Serializer (`src/serialize/`)

- Walks the arena and emits the HTML fragment serialization, skipping or
  unwrapping flagged nodes.
- Verbatim runs are emitted as **slices of the input**, not re-encoded char by
  char. Measure `+=` (V8 ropes) vs. array-join; pick the faster.
- Output must round-trip: parsing the output yields the same tree (checked by
  property tests and the browser oracle).

### 5. Fast paths

- **No `<`, `&`, `\r`, `\0`**: return the input unchanged at `indexOf` speed.
- **Already clean**: if every emitted slice is the input, contiguous and in
  order, return the original string. Re-sanitizing stored content becomes
  nearly free.

### Explicitly rejected

- **WASM**: violates "pure TypeScript", and copying UTF-16 strings into linear
  memory and back costs more than the work itself on typical (≤ 10 KB) inputs.
- **Skipping tree construction** (tokenizer-only sanitizing, as sanitize-html
  does): fast, but cannot match browser parsing, so it's unsafe by design.

## Verification

| Tier | Oracle | Where |
|---|---|---|
| 0 | html5lib tokenizer suite | `vendor/html5lib-tests/tokenizer` |
| 1 | WPT tree construction, ratchet baseline | `test/conformance.test.ts` |
| 2 | Differential vs parse5 (fast-check) | `test/differential.test.ts` |
| 3 | Browser oracle: tree equality in Chromium/Firefox/WebKit | `fuzz/browser-oracle.ts` |
| 4 | Browser oracle: sanitized output never executes (todo) | `fuzz/` |
| — | Benchmarks, regression-gated in CI (todo) | `bench/` |

Profiling: `node --cpu-prof`, `--trace-deopt`, `--trace-opt`.

## Phases

1. **Tokenizer** to 100% of the html5lib tokenizer suite, with a tokenizer-only
   benchmark. ← *in progress*
2. **Tree builder** on the arena, driving the WPT ratchet to zero (except
   spec-pending cases, if any), plus differential tests green.
3. **Serializer** + public `parseFragment` / round-trip property tests.
4. **Sanitizer**: config compiler, WPT Sanitizer API suite, then DOMPurify /
   sanitize-html compatibility presets and their test suites.
5. **Hardening and speed**: execution oracle, fast paths, profiling, CI bench
   gate, nightly multi-browser fuzzing.
