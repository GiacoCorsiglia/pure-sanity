# Architecture and plan

## Goal

A zero-dependency TypeScript HTML sanitizer that is **exactly** WHATWG
spec-compliant (that's what makes it safe) and **as fast as possible** (that's
what makes it interesting). HTML parsing is a solved problem; doing it with
near-zero allocation in JavaScript is not.

## Baseline (what we're beating)

Node 22.22, this repo's `pnpm bench` (`bench/corpus.ts`), 700 ms budget per case:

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
- Conformance: 100% of `vendor/html5lib-tests/tokenizer/*.test` (7,049 runs;
  `xmlViolation.test` excluded, it tests XML infoset coercion), parse errors
  not compared. Plus a fast-check differential test against parse5's
  tokenizer (`test/tokenizer-differential.test.ts`).

#### API contract (for the tree builder)

`src/tokenizer/index.ts`. One `Tokenizer` instance is reused across inputs
(`reset(input, state?, lastStartTag?)`); `next()` returns a `TokenKind`:
`EOF`, `CHARACTERS`, `NULL`, `START_TAG`, `END_TAG`, `COMMENT`, `DOCTYPE`,
`PROCESSING_INSTRUCTION`. Token data lives in fields and is **only valid
until the next `next()`**; copy what you keep.

- **Strings** are `(start, end, inBuf)`: a range of `tok.input`, or of
  `tok.buf` (a `Uint16Array`, reset by every `next()`) when `inBuf`.
  Off the hot path, `text()`, `name()`, `attrName(i)`, `attrValue(i)`,
  `publicId()`, `systemId()` and `str(start, end, inBuf)` materialize them.
  Strings are fully preprocessed: CR/CRLF → LF, NUL → U+FFFD where the spec
  says, character references decoded, tag/attribute/DOCTYPE names
  ASCII-lowercased.
- **Text**: `textStart/textEnd/textInBuf`. `CHARACTERS` runs are maximal
  only within a state and may be split anywhere (at markup, at decoding
  points, at an appropriate end tag), so treat consecutive runs as one
  stream. `textWsLen` = count of leading tab/LF/FF/space; the run is
  whitespace-only iff `textWsLen === textEnd - textStart`. U+0000 in the
  data and CDATA section states is emitted as-is as separate `NULL` runs
  (tree construction ignores them in body, replaces them in foreign
  content); `CHARACTERS` never contains U+0000 in those states. Other
  states already replaced NUL with U+FFFD.
- **Tags**: `tagId` (`TagId.*`, 0 = unknown; then use `name()`),
  `nameStart/nameEnd/nameInBuf`, `selfClosing`, `attrCount`, and
  `attrs: Int32Array` with `ATTR_STRIDE` slots per attribute: name
  start/end, value start/end, flags (`ATTR_NAME_IN_BUF`,
  `ATTR_VALUE_IN_BUF`). Duplicate attributes are already dropped. End tags
  carry attributes too (the spec keeps them; tree construction ignores them).
  `src/tokenizer/tag-ids.ts` also has `TAG_NAMES`, `SVG_TAG_ADJUST` (by ID)
  and `tagIdOf(name)`.
- **Comments**: data in the text fields. **DOCTYPE**: name in the name
  fields (`nameStart < 0` = missing), `publicStart/End/InBuf`,
  `systemStart/End/InBuf` (`start < 0` = missing), `forceQuirks`.
- **Processing instructions** (`<?target data?>`, in the current spec and
  `dom.ts`): target in the name fields, data in the text fields. `<?xml…`
  and `<?xml-stylesheet…` targets become bogus comments, per spec.
- **State control**, between tokens: `setState(State.RCDATA | RAWTEXT |
  SCRIPT_DATA | PLAINTEXT | DATA)` right after processing the start tag that
  requires it (a start tag's own emission already set the state to DATA and
  recorded it as the last start tag); `setLastStartTag(name)` for fragment
  parsing contexts; `cdataAllowed = true` while there is an adjusted
  current node not in the HTML namespace (must be current before the
  `next()` that would reach `<![CDATA[`).
- Every markup construct is tokenized to completion within one `next()`;
  between calls the tokenizer is always in one of the `State` text states.
- Parse errors are not reported. The tree builder must still do its own
  token-level checks (e.g. acknowledging the self-closing flag).

Generated files (commit generator and output together):
`scripts/gen-tag-ids.ts` → `src/tokenizer/tag-ids.ts`;
`scripts/gen-named-refs.ts` (from `scripts/data/entities.json`, the spec's
`entities.json`) → `src/tokenizer/named-refs.ts`.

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

## Memory

Speed on one call is not enough: a busy server feels allocation as GC pauses,
and grow-only buffers can pin memory forever. Measured per call on the 5.1 KB
rich-text input (heap growth across a GC-free window, Node 22):

| | Allocated per call |
|---|---|
| ours: tokenize | 0.00 KB |
| htmlparser2 tokenize | 34 KB |
| parse5 parseFragment | ≥ 136 KB |
| sanitize-html | 371 KB (≈ 73× the input) |

### Policy (all phases must follow it)

1. **Allocation per call ≈ output string only.** No per-node, per-token or
   per-attribute objects; strings materialized only where the design already
   says so (decoded text the output needs, unknown names, URL checks).
2. **Buffers are owned by a reusable instance, grow on demand, and shrink
   back.** After a call that grew any buffer (tree arrays, stacks, side
   buffers) beyond a retain limit, reallocate it to its initial capacity
   before returning. Default retain limit: about 4 MB of buffers in total;
   configurable. So a single 50 MB input never pins memory after it returns.
3. **Bounded bytes per node.** The arena should cost at most ~48 bytes per
   node (about a dozen 32-bit fields). Track "arena bytes per input byte".
4. **Nesting depth limit, without breaking parsing.** Real browsers deviate
   from the spec on very deep trees (Chromium's tree builder has a maximum
   DOM depth, 512 as far as I know — verify with the browser oracle), and
   nesting-based mXSS against DOMPurify has exploited exactly that gap. So:
   - the tree builder parses the full input exactly per spec, at any depth;
   - the sanitizer drops (with descendants) any node deeper than `maxDepth`
     (default well under browser limits, e.g. 256), so output never contains
     nesting a browser would parse differently.
   This also bounds the serializer's work and the output size per level.
5. **Optional input size limit.** `maxInputLength` (default: none) rejects
   oversized input up front with a `RangeError`, before allocating.
6. **Adversarial inputs are benchmarked**: deep nesting, attribute floods,
   long runs of `&` references, unclosed formatting elements (the adoption
   agency's worst case), huge tables (foster parenting).

### What `pnpm bench:memory` measures

1. Allocation per call (bytes, from a GC-free window) for every corpus case.
2. Retention and leaks: heap after GC is flat across ~100k varied calls.
3. Peak and post-call retained memory for large and adversarial inputs, and
   that buffers shrink back under the retain limit.
4. Fixed footprint: bundle size, heap growth on `import`, first-call time.

`--check` mode enforces thresholds for (1) and (2) and exits non-zero on a
regression, for CI.

## Verification

| Tier | Oracle | Where |
|---|---|---|
| 0 | html5lib tokenizer suite | `vendor/html5lib-tests/tokenizer` |
| 1 | WPT tree construction, ratchet baseline | `test/conformance.test.ts` |
| 2 | Differential vs parse5 (fast-check) | `test/differential.test.ts` |
| 3 | Browser oracle: tree equality in Chromium/Firefox/WebKit | `fuzz/browser-oracle.ts` |
| 4 | Browser oracle: sanitized output never executes (todo) | `fuzz/` |
| — | Benchmarks, regression-gated in CI (todo) | `bench/` |
| — | Memory: allocation per call, leaks, retention, footprint | `bench/memory.ts` |

Profiling: `node --cpu-prof`, `--trace-deopt`, `--trace-opt`.

## Phases

1. **Tokenizer** to 100% of the html5lib tokenizer suite, with a tokenizer-only
   benchmark. ✅ *done*: 7,049/7,049 html5lib runs, parse5 differential
   green; `ours: tokenize` runs at about 2× htmlparser2's (non-spec) tokenizer
   on every corpus case (≈90–100 MB/s on rich text, Node 22).
   Future work, not done:
   - Per-token overhead (~40–50 ns) dominates tag-heavy input: tag-name
     hashing plus verification is ~30% of the messy case. Ideas: verify short
     names by exact packed keys, a trie walk instead of hash and verify.
   - Attribute names → integer IDs (for sanitizer allow lists), computed
     while scanning like tag IDs.
   - Decoded attribute values cost ~2 ns/unit to copy into `buf`
     (`Uint16Array` stores are slow in V8); JS string slices + concat were
     ~10× cheaper per unit in a micro-benchmark, at the cost of allocation.
   - Optional parse-error reporting (codes and positions) for html5lib
     `errors` coverage.
   - The bench harness caps iterations at 2,000, so tiny inputs (plain text)
     are measured mostly before full JIT optimization.
2. **Tree builder** on the arena, driving the WPT ratchet to zero (except
   spec-pending cases, if any), plus differential tests green.
3. **Serializer** + public `parseFragment` / round-trip property tests.
4. **Sanitizer**: config compiler, WPT Sanitizer API suite, then DOMPurify /
   sanitize-html compatibility presets and their test suites.
5. **Hardening and speed**: execution oracle, fast paths, profiling, CI bench
   gate, nightly multi-browser fuzzing.
