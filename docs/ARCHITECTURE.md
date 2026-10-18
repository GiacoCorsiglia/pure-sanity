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
and grow-only buffers can pin memory forever. `pnpm bench:memory`
(`bench/memory.ts`) measures it; numbers below are Node 22.22, Linux x64.
Ours is only the tokenizer so far; `parseFragment` and `sanitize` join every
table automatically once they stop throwing `NotImplementedError`.

**Allocated per call** (bytes; × input size):

| | plain text, 66 B | rich text, 5.1 KB | messy, 6.3 KB | large rich text, 509 KB |
|---|---|---|---|---|
| ours: tokenize | 0 | 0 | 0 | 0 |
| htmlparser2 tokenize | 931 B (14×) | 30 KB (5.9×) | 39 KB (6.2×) | 2.9 MB (5.7×) |
| parse5 parseFragment | 5.3 KB (83×) | 302 KB (59×) | 345 KB (55×) | 29.7 MB (60×) |
| sanitize-html | 5.3 KB (82×) | 355 KB (70×) | 325 KB (52×) | 34.1 MB (69×) |
| isomorphic-dompurify | 4.7 KB (73×) | 2.1 MB (423×) | 2.8 MB (460×) | ≈ 206 MB (415×) |

(An earlier "parse5 ≥ 136 KB" here came from a window with GCs in it; the
current method gets a GC-free window or corrects for the GCs.)

**Leaks** across 100,000 varied calls (corpus + 2,000 generated documents),
heap growth after GC excluding JIT code, per 1,000 calls: ours 0.45 KB
(noise), htmlparser2 0.76 KB, sanitize-html 1.2 KB, parse5 5.1 KB,
isomorphic-dompurify 9.9 KB (67k calls in the 20 s box). parse5's and
jsdom's growth is steady, ~0.5 MB over the run: small, but a longer run
would tell a slow leak from a cache warming up.

**Peak heap during one call** (V8 heap + external, × input; time):

| | ours: tokenize | htmlparser2 | parse5 | sanitize-html | isomorphic-dompurify |
|---|---|---|---|---|---|
| large rich text, 509 KB | 0 · 7 ms | 2.0 MB (4×) · 31 ms | 15.8 MB (32×) · 176 ms | 16.2 MB (33×) · 111 ms | 63 MB (126×) · 615 ms |
| deep nesting, 100k `<div>`, 488 KB | 0 · 6 ms | 5.1 MB (11×) · **4.1 s** | **> 30 s** (81 s with a 120 s limit) | 51 MB (108×) · **2.5 s** | **> 30 s** |
| attribute flood, 100k attrs, 868 KB | 12.3 MB (15×) · 41 ms | 4.6 MB (5×) · 22 ms | **> 30 s** (29 s with a 120 s limit) | 19 MB (22×) · 112 ms | **> 30 s** |
| char refs, text + 1 attribute, 2.1 MB | 6.1 MB (3×) · 49 ms | 8.0 MB (4×) · 90 ms | 25 MB (12×) · 129 ms | 28 MB (13×) · 256 ms | skipped (> 2 MB) |
| unclosed formatting (adoption agency), 527 KB | 0 · 17 ms | 2.8 MB (5×) · **2.4 s** | 29 MB (56×) · 115 ms | 35 MB (68×) · **3.2 s** | **> 30 s** |
| huge table (foster parenting), 1.1 MB | 0 · 19 ms | 3.9 MB (4×) · 67 ms | 42 MB (40×) · **4.5 s** | 30 MB (28×) · 302 ms | 232 MB (219×) · 2.0 s |
| rich text, 50 MB | 0 · 540 ms | 4.0 MB · 1.2 s | **> 30 s** | 507 MB (10×) · 8.8 s | skipped (> 2 MB) |

Bold: superlinear blowups in other libraries. **Retained after the call and
a GC**: 0 for every library except isomorphic-dompurify (46.6 MB after the
509 KB input: jsdom holds on to the last document) and ours:

- attribute flood: **7.3 MB**: `attrs` (`Int32Array`, grown to fit 100k
  attributes) plus `dupSet` (a `Set` of the 100k attribute names, cleared
  only by the next tag with as many attributes);
- char refs: **4.0 MB**: `buf` (`Uint16Array`) grown to hold the decoded
  1 MB attribute value.

The tokenizer has no shrink-back yet; policy 2 below makes the tree builder
responsible for it.

**Fixed footprint** (fresh process each):

| | bundle, min + gzip | import time | heap after import | first call, rich text |
|---|---|---|---|---|
| ours: tokenize | 26.8 KB (53 KB min) | 4 ms | 0.45 MB | 2.1 ms |
| htmlparser2 | — | 21 ms | 1.2 MB | 4.2 ms |
| parse5 | — | 22 ms | 1.2 MB | 10 ms |
| sanitize-html | — | 48 ms | 2.4 MB | 14 ms |
| isomorphic-dompurify | — | 736 ms | 34 MB | 39 ms |

`dist/index.js` is still the stub (689 B min + gzip); the tokenizer isn't
exported yet, so the benchmark bundles it separately with rolldown.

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

```sh
pnpm bench:memory                       # all four, every implementation (~10 min)
pnpm bench:memory --only ours           # substring match on implementation name
pnpm bench:memory --sections alloc,leak # any of alloc, leak, peak, footprint
pnpm bench:memory --check               # CI: ours only, alloc+leak+peak (~20 s), exit 1 on violation
pnpm bench:memory --json [path]         # also write bench/results/memory.json (gitignored)
```

Every measurement runs in a forked process (`bench/memory-probe.ts`) that
loads only the implementation under test, with `--expose-gc`, a 4 GB heap
cap and a time limit, so one library's retained state or crash never
pollutes another's numbers. "Heap" is V8's `used_heap_size` plus
`external_memory`: typed array backing stores (our buffers) are external.

1. **Allocation per call** for every corpus case. Warm up (≤ 1 s), then run
   N calls between two heap readings, with a 128 MB young generation and
   `v8.GCProfiler` watching. A window with any GC is discarded and N halved;
   the result is the median of 3 GC-free windows ÷ N. If even one call GCs
   (isomorphic-dompurify on 509 KB), it adds back what each GC freed (the
   profiler gives heap size before and after every GC) and is shown as "≈".
   Validated every run against calibrators of known size (no allocation,
   `Array(1000)`, a 64 KiB `Uint8Array`, 8 MB per call, and 8 MB per call
   with GCs forced to check the correction): all within 0.3%. A window has a
   fixed overhead of a few KB (JIT code, bookkeeping), so a few bytes per
   call on large inputs (few calls per window) is noise.
2. **Retention**: up to 100,000 calls round-robin over the corpus under
   100 KB plus 2,000 generated documents (`test/support/html-arbitrary.ts`,
   fixed seed), time-boxed at 20 s per implementation, after up to 5
   warm-up passes. Heap after a full GC is compared with the post-warm-up
   baseline at ¼, ½, ¾ and the end. Growth of the code and trusted spaces
   (JIT code; V8 keeps optimizing new paths) is reported separately and
   excluded from the check. A control that retains a 48-byte object per call
   must read back as calls × 48 B (it does, within 0.4%).
3. **Peak and retained** for the 509 KB corpus case and `ADVERSARIAL` in
   `bench/corpus.ts`, one fresh process per implementation × input (30 s
   limit, `--peak-timeout-s`). Peak = highest heap during the call: the heap
   only grows between GCs, so the maximum of `GCProfiler`'s before-GC
   readings and the end reading is the peak at that granularity (it includes
   the result, e.g. parse5's tree). Also the rise in the process's max RSS,
   which is coarse (page granularity, young-generation reservation, 0 when
   under an earlier peak). Retained = heap after dropping the result and a
   full GC, minus the baseline before the call. JIT code compiled during the
   call is excluded from both. isomorphic-dompurify skips inputs over 2 MB.
4. **Fixed footprint**: `pnpm build`, then bundle sizes (raw, minified,
   minified + gzip, via rolldown), and per implementation in a fresh
   process: import time and heap growth (including setup such as
   `new Tokenizer()`; ours imported from the bundle), first-call time on rich
   text, and the mean of the next ≤ 1,000 calls.

`--check` enforces `THRESHOLDS` in `bench/memory.ts`, for ours only:

- calibrations and the leak control within 5% (else the method is broken);
- allocation per call: tokenizer ≤ 256 B; `sanitize` ≤ 2 × output length +
  4 KB (TODO: tighten when it lands); `parseFragment` not enforced (it
  returns a DOM; TODO once the arena tree lands);
- leak run: growth excluding JIT code ≤ 256 KB (ours: ~45 KB);
- retained after each large/adversarial call ≤ the 4 MB retain limit +
  256 KB, for `parseFragment` and `sanitize` (policy 2). Skipped, with a
  message, for the bare tokenizer, which retains up to 7.3 MB today.

For those checks to pass once the tree builder lands, after any call that
grew buffers past the retain limit it must reset the tokenizer's `buf` and
`attrs` (and clear `dupSet`) as well as its own arena arrays and stacks, and
`parseFragment`/`sanitize` must not allocate per token or per node beyond
what they return.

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
