# Benchmarking

How we measure an implementation's speed, memory and complexity, and which
of those measurements must pass on every commit (the gates). This document
is normative for `bench/`, as [`TESTING.md`](TESTING.md) is for `test/` and
[`SPEC.md`](SPEC.md) is for the library: the benchmarks are written from
it, and a change to what is measured or gated changes this document first.

What the library does is SPEC.md; how conformance is checked is
TESTING.md. Neither sets performance requirements. This document does,
and only through the gates below. How an implementation meets them is its
own choice; the numbers the proof of concept measured, and design ideas
that worked, are in [`FINDINGS.md`](FINDINGS.md).

## Principles

1. **Measured from the outside.** Gated benchmarks reach the code only
   through the locked interfaces, as the contract tests do: `src/index.ts`
   (the public API), the built `dist/` (size and import cost), and, for the
   complexity gate only, `src/parser.ts` (the parser interface,
   TESTING.md). Nothing under `src/implementation/` is imported by a file
   in `bench/`. A rewrite is measured by what users call, and passes the
   gates without touching `bench/`.
2. **Gates catch regressions in kind, not in percent.** A quadratic step,
   a per-node allocation, a leak, a retained buffer, a deopt that doubles
   a case. Their margins are wide so that they never flake on a shared CI
   runner.
3. **Small changes are visible without failing.** Every pull request gets
   a head-vs-base report (see "CI"). It never fails.
4. **Comparisons are fair or labelled.** Other libraries are measured at
   an equivalent config where one can be written; where they are not, the
   report says what differs.
5. **Every allowance is a ratchet, and pins what it allows** (as in
   TESTING.md). A reference score, a known super-linear case or a size
   reference that no longer matches what it records fails the run until it
   is reviewed.
6. **Nothing passes by measuring nothing.** Each gate checks the number of
   cases it records; a reference with no case, or a case with no
   reference, fails. The memory method validates itself against
   calibrators of known size on every run.
7. **Reproducible.** Inputs are fixed and only grow (a case is added,
   never changed, so numbers stay comparable). Generated inputs take a
   fixed seed. Every result records the Node version, CPU model and the
   versions of the libraries measured.

## Contract and implementation benchmarks

As with tests, there are two kinds, with different owners.

- **Contract benchmarks** (`bench/`) are what this document specifies.
  They hold the gates and the library comparison, and import only what
  principle 1 allows.
- **Implementation benchmarks** (`src/implementation/**/*.bench.ts`, beside
  the code) time internal stages: the tokenizer alone, the serializer
  alone, the CSS filter alone, parsing without sanitizing, MB/s per stage.
  The implementer writes them, they may import anything in
  `src/implementation/`, `pnpm bench:impl` runs them, and they are never
  gated. A rewrite replaces or deletes them with the code.

The parser interface's functions return dump strings, so timing them
would time the dump. That is fine for the complexity gate (a dump is
linear in the nodes) but not for speed or allocation, so parser-only speed
and memory are implementation benchmarks. Parsing is still gated through
`sanitize()`, which runs it.

## The gates

| Gate | Through | Passes when |
|---|---|---|
| Speed | `sanitize()`, `sanitizeUnsafe()` | Each case's calibrated score ≤ 2 × its reference in `bench/speed-baseline.json` |
| Complexity | `sanitize()`, `parseHtmlFragment()` | Each hostile case scales linearly (exponent ≤ 1.4), except the cases listed in `bench/complexity-known.json`, which must still be super-linear (≥ 1.7) |
| Allocation | `sanitize()` | Bytes allocated per call ≤ 2 × output length + 4 KB, on every corpus case |
| Leaks | `sanitize()` | Heap growth after a full GC, JIT code excluded, ≤ 256 KB over up to 100,000 varied calls |
| Retained memory | `sanitize()` | Heap retained after a large or adversarial call and a full GC ≤ 6 MB + 256 KB |
| Bundle size | `dist/index.js` | Minified + gzipped size ≤ 1.05 × the reference in `bench/size-baseline.json` |

The memory limits are requirements on any implementation, not properties
of one design: allocation per call about the size of the output, nothing
that grows with the number of calls, and no more than a bounded amount
kept after a call however large its input (6 MB: the 4 MB a parser may
keep for reuse plus the 2 MB a serializer may keep, as FINDINGS.md
"The memory budget" records it).

### Speed

Absolute times vary 2–3× between CI machines and with load on one
machine, so each case is scored against a calibration workload run in the
same process: a fixed pure-JS scanner (string scanning, typed-array
writes, `Map` lookups, string building) that shares no code with the
library. Samples of about 40 ms alternate case and calibration; the score
is the median of nine per-sample ratios (time per call ÷ calibration time
per call). A machine twice as slow is about twice as slow on both, though
CPUs differ in more than speed, so a ratio still moves by up to ~30%
between machines. Hence the 2× limit.

The gated cases are the corpus (below) through:

- `sanitize()` with the default config;
- `sanitize()` with a reused `Sanitizer` using the extensions (the
  "extensions" config);
- `sanitize()` with a dictionary config passed on every call (validated
  and compiled each time, as SPEC says), since that is what many callers
  will write;
- `sanitize()` with a `style` rule, on the CSS corpus inside `<p style>`;
- `sanitizeUnsafe()` with no sanitizer (parse and serialize only);
- one case each in the `table` and `select` contexts, which take other
  parser paths.

After an intended change in speed, `pnpm bench --check --update-baseline`
rewrites the references; commit the file with the reason. References are
anchored on CI's machine (see "CI"), not a laptop.

### Complexity

A ratio test, so the machine's speed cancels out: each hostile input is
run at sizes N, 2N and 4N, each time the fastest of 5 runs after a full
GC; the exponent is log2(t(4N) / t(N)) / 2 (1 linear, 2 quadratic). N
doubles from the case's size until a call takes ≥ 4 ms. A case is linear
at ≤ 1.4 and super-linear at ≥ 1.7; noise only makes a run slower, so a
case gets up to 3 measurements to land on its expected side.

The cases cover every way the spec's parser can walk a structure that
grows with the input (scope checks under deep nesting, "any other end
tag", the adoption agency, Noah's Ark, reconstruction, foster parenting,
foreign content, `<select>`, attribute merging, templates), long tokens
(comments, attribute floods, character references, raw text), the node
budget's fail-closed path, and each linear-time claim SPEC makes:

- glob patterns, at most proportional to pattern length × value length
  (SPEC "Extensions"), with the pattern fixed and the value growing;
- `style` values (declaration floods, deep blocks, `url()`, escapes,
  comments);
- many URL-valued attributes, and long `srcset` lists, under `$urls`;
- the node budget bounding processing time (SPEC "Deviations" §3);
- compiling a large config: `new Sanitizer(config)` and its first use,
  with the allowlist growing.

`bench/complexity-known.json` maps each known super-linear case to its
cause. A listed case must still be super-linear; fixing one removes it
in the same commit, with the reason.

### Memory

Every measurement runs in its own forked process with `--expose-gc`, a
4 GB heap cap and a time limit, so one measurement's retained state never
reaches another's. "Heap" is V8's used heap size plus external memory
(typed array backing stores are external).

- **Allocation per call**: after warm-up, N calls between two heap
  readings with `v8.GCProfiler` watching and a large young generation. A
  window with a GC is discarded and N halved; the result is the median of
  3 GC-free windows ÷ N. Calibrators of known size (no allocation,
  `Array(1000)`, a 64 KiB `Uint8Array`, 8 MB per call with and without
  forced GCs) must read back within 5%, or the method is broken and the
  run fails.
- **Leaks**: up to 100,000 calls round-robin over the corpus and 2,000
  generated documents (fixed seed), time-boxed, after warm-up. Heap after a
  full GC is compared with the post-warm-up heap; JIT code and trusted
  space are reported separately and excluded. A control that retains 48
  bytes per call must read back within 5%.
- **Retained**: one fresh process per large or adversarial input; heap
  after dropping the result and a full GC, minus the heap before the
  call.

### Bundle size

`pnpm build`, then `dist/index.js` minified and gzipped (rolldown, the
entry alone). The reference is `bench/size-baseline.json`. A size over
1.05 × the reference fails; a size under 0.95 × also fails until the
reference is lowered, so the ratchet keeps the saving. `--update-baseline`
rewrites it; commit it with the reason.

## Reported, not gated

- **Peak memory during a call**, on the large and adversarial inputs, and
  the rise in max RSS.
- **Import time, heap after import, first call** and the mean of the next
  calls, in a fresh process each, importing `dist/`.
- **Bundle size** raw and minified, besides the gated figure.
- **The targets** in FINDINGS.md (rich text at 50–100 MB/s, plain text
  near `indexOf`), printed next to the measured values. They are goals,
  not gates.

## Comparisons

`pnpm bench:compare` measures, report only:

| Row | What it is |
|---|---|
| `indexOf('<')` scan | The floor: touching every byte once |
| htmlparser2 | Tokenizing only, not spec-exact |
| parse5 | Spec parsing only, no sanitizing |
| sanitize-html | Sanitizing, not spec-exact |
| DOMPurify (isomorphic-dompurify) | Sanitizing on jsdom, labelled as such: not DOMPurify's speed in a browser |

Each row is measured on the corpus in its own process, for throughput
and for every memory measurement above. Versions come from the lockfile
and are printed with the results.

Two configs are compared:

- **Each library's default.** Not like for like (the allowlists differ),
  and labelled so.
- **A shared rich-text policy**, written once for each library: the same
  elements, attributes and URL schemes, `style` with the same properties
  where the library supports it. This is the headline comparison. The
  report prints our ratio to each library.

No comparison is gated: another library's speed moves when it releases,
and our aims against them are targets.

## Inputs

`bench/corpus.ts` holds the fixed inputs. Existing cases never change;
new ones are added.

- **Synthetic corpus**: plain text (66 B), rich text (5 KB), messy and
  adversarial markup (6 KB), large rich text (509 KB), and four `style`
  values from short to large.
- **Size sweep**: the rich-text case at about 100 B, 1 KB, 10 KB, 100 KB
  and 1 MB. Most server calls are comment-sized, where per-call overhead
  (option conversion, config lookup) dominates, so the small sizes get
  scores of their own.
- **Real documents**, pinned and fetched like the test suites, never
  committed: `bench/documents.json` holds a URL and SHA-256 per document,
  and `scripts/fetch-documents.ts` caches them in `.cache/bench/`
  (git-ignored), failing on a hash mismatch. At least: a Wikipedia article
  at a fixed revision (`oldid`), a rendered GitHub README, an HTML
  newsletter email and a page of user comments.
- **Large and adversarial inputs** for the memory measurements: deep
  nesting, attribute floods, character reference floods, unclosed
  formatting elements, a huge table, rich text at 50 MB, and the CSS
  equivalents.
- **Hostile inputs** for the complexity gate, in `bench/complexity.ts`.
- **Generated documents** for the leak run, from TESTING.md's generators
  (`test/support/`) with a fixed seed.

## Running

| Command | Runs |
|---|---|
| `pnpm bench` | Every gate, with a report |
| `pnpm bench --check` | Every gate; exit 1 on a violation (CI) |
| `pnpm bench --only <text>` | Cases whose name contains the text |
| `pnpm bench --gates speed,memory` | Some gates: any of `speed`, `complexity`, `memory`, `size` |
| `pnpm bench --check --update-baseline` | Re-measure and rewrite the references |
| `pnpm bench --json [path]` | Also write results (default `bench/results/`, git-ignored) |
| `pnpm bench:compare` | The library comparison |
| `pnpm bench:impl` | The implementation benchmarks |

Each gate runs in its own process, and each memory measurement in its own
process within that. Speed and complexity run with `--expose-gc` and no
other V8 flags. Results in JSON carry the Node version, CPU model and the
measured libraries' versions, so two runs can be diffed.

For profiling: `node --cpu-prof`, `--trace-deopt`, `--trace-opt`.

## CI

`.github/workflows/ci.yml`:

| Job | When | Runs |
|---|---|---|
| `gates` | Every pull request and push to `main` | `pnpm build`, `pnpm bench --check` |
| `bench-diff` | Every pull request | Builds head and base side by side and runs the speed cases of both, interleaved, in one job; a table of every case that changed by more than 5% goes to the job summary. Never fails |
| `bench-nightly` | Nightly | `pnpm bench:compare` and the full memory report, uploaded as an artifact |
| `bench-reference` | `workflow_dispatch` | `pnpm bench --check --update-baseline` on CI's machine; uploads the reference files as an artifact, to commit by hand |

- The gate is wide (2×) so it never flakes. The diff job is where a 10%
  regression shows up: it compares head with base on the same machine in
  the same minute, which is far more precise than a reference file.
- The `gates` job uses the same pinned Node version as `check`, and a
  `timeout-minutes` of 60 as a backstop only.
- No history dashboard: the nightly artifacts are enough until trends are
  wanted.

## The rewrite

Today's `bench/` is the proof of concept's: it imports
`src/implementation/` and has none of the additions above. It is replaced
in this order:

1. The new `bench/` is built against the proof of concept, with its
   numbers as the references, anchored on CI. The proof of concept's
   per-stage benchmarks move beside its code as implementation
   benchmarks.
2. The rewrite must pass the same gates. When it lands, its references
   are re-measured in the same pull request, with the before and after in
   its description.
3. After the rewrite, `bench/complexity-known.json` lists only the
   reconstruction amplification that the spec makes inherent (R10 in
   FINDINGS.md §5), bounded by the node budget.

Until step 1, the `gates` job runs the proof of concept's three commands
(`pnpm bench:memory --check`, `pnpm bench --check`,
`pnpm bench:complexity --check`).

## Known exceptions

| Where | Category | Reason |
|---|---|---|
| `bench/complexity-known.json` | Super-linear hostile inputs | The stack walks and rescans R1–R10 (FINDINGS.md §5); the rewrite must remove them, after which only R10 may stay |
