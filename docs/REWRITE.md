# The rewrite

The plan for replacing the proof of concept in `src/implementation/`. Not
normative, and deleted when the rewrite lands (M6).

Agreed 2026-11-22 and revised after an adversarial review (the table at
the end says where each finding went). Milestones are
named M0–M6 so they don't collide with FINDINGS §5's loops R1–R10.

## What is fixed, and what the rewrite decides

Fixed, and not changed by the rewrite without raising it first:

- **Behavior**: `docs/SPEC.md` and `src/interfaces/` (the public and
  parser interfaces). A change to either is a decision raised with Giaco
  on its own, never part of a milestone PR.
- **How conformance is judged**: `docs/TESTING.md`. During the rewrite the
  only edits under `test/` and `oracles/` are the ones in "Edits allowed
  during the rewrite".
- **How performance is judged**: `docs/BENCHMARKING.md`'s gates, with
  references measured from the proof of concept. The same rule applies
  to `bench/`.

Decided by the rewrite: everything under `src/implementation/`, plus the
four entry files (`src/index.ts`, `src/index.test-d.ts`, `src/parser.ts`,
`src/parser.test-d.ts`), which are rewritten too. That covers structure,
data representations, module boundaries, and its own implementation tests
and benchmarks beside the code. Every runtime module is rewritten fresh,
including the CSS tokenizer, parser and filter and the config code
(WebIDL conversion, the `$` extensions, the `Sanitizer` methods).

The gates constrain the design more than it looks:

- **Allocation ≤ 2 × output + 4 KB per call** (2.5 × for a two-byte output, decided on PR #30) rules out a tree of JS
  objects, per-token objects and per-node strings. In practice it
  requires a tree in reusable typed arrays, or something equivalent.
  FINDINGS §7's arena is one answer, and the layout is open. Step 4
  settles whether the gate also covers the dictionary-config case. If it
  does, config conversion, validation and compilation must fit that
  budget on a 100 B comment, which constrains M4.
- **Retained ≤ 6 MB + 256 KB** requires buffers that shrink back after a
  large input.
- **Complexity**: every hostile case must be linear except R10 (FINDINGS
  §5). That requires structures that answer scope checks, "any other end
  tag", reset-insertion-mode and Noah's Ark without walking. D1–D5 are
  one design, and the rewrite may find a simpler one, but it goes in the
  first version of the tree builder, not retrofitted. R9 (middle-of-stack
  shifts) is not gated, so D1's simpler first cut is enough; the full
  order-maintenance version is optional.
- **The parser sanitizer lives in tree construction** (FINDINGS §1): it
  creates and pushes elements that are never inserted, keeps the
  redirection map, adds steps to the adoption agency, runs Noah's Ark on
  the parsed attributes, and counts the node budget at allocation. So it
  is part of M2, not M5.
- **Speed and size**: the gates allow ≤ 2 × the proof of concept's speed
  score and ≤ 1.05 × its bundle, but M6 requires no slower and no bigger
  (decided). That makes the proof of concept's own speedups requirements,
  not later fast paths:
  - skipping the round-trip reparse when it can't fail (+54–94% without
    it, FINDINGS §7);
  - compiling a `Sanitizer`'s config once and caching it;
  - an efficient output sink.

## The proof of concept is a reference, nothing more

The repo is private and unpublished, so nothing on main needs protecting
and nothing has to keep shipping. The proof of concept is worth two
things: something for the new tests and benchmarks to run against before
the rewrite exists, and a reference to consult.

- **Its bugs are never fixed.** When a contract test fails on it for a
  reason SPEC doesn't justify, the case is recorded as a
  **proof-of-concept bug**. That is a baseline category with its output
  pinned, as TESTING.md's baselines work, not a plain skip, so the case
  still runs. A recorded case that starts passing fails the run until its
  entry is removed. A plain skip can't do this: a skipped case never
  runs, so its entry could be deleted without anyone seeing the case pass.
- **Generated-input layers** (properties, the parse5 differential, the
  oracles) have no case IDs. A proof-of-concept bug there is an input
  predicate in the same category. It records the share of inputs it
  filters and is ratcheted like the oracles' browser deviations. Each
  minimized counterexample also becomes a spec case.
- Both lists must be empty at M6. Failures that SPEC justifies
  (deviations, suites that lag the spec) stay in the ordinary baselines,
  since the rewrite will have them too.
- **It is kept as a commit (`POC_COMMIT` in `scripts/poc.ts`, called
  `poc` below) and deleted at M0.** The rewrite is built in its
  place, straight on main, with no parallel tree. It stays runnable
  through the **overlay job** below.
- **The old CI doesn't matter.** CI is rebuilt as the steps land.

## Order

1. **Clean up the docs** (PR #9, PR #10).
2. **Plan the rewrite**: this document and its adversarial review (done).
3. **Tests per TESTING.md**, run against the proof of concept, with its
   bugs recorded as above. Then an adversarial review. This step:
   - Writes `src/parser.ts` for the proof of concept: an adapter to the
     suites' formats in `*.observe.ts` modules, with the node budget
     turned off. The parser interface forbids the budget, but the proof
     of concept's `parseFragment` applies it. With the budget off, R10
     through `parseHtmlFragment` is really N² in nodes, which the
     complexity gate's sizing must tolerate.
   - Adds the proof-of-concept-bug baseline category and the predicate
     mechanism, as a TESTING.md change.
   - Checks the "same code" coverage rule on the proof of concept. The
     product never parses a document or runs "parse a component value"
     on its own. An implementation with separate functions for those may
     fail the rule however good it is. If so, step 3 raises an exemption
     list of seam-only spec algorithms as a TESTING.md change.
   - Writes the test jobs of TESTING.md "CI" and drops the old `check`.
   - **Freezes the suite pins and the Node version** until M6. A bump in
     between re-runs the overlay job and re-records the baselines in the
     same PR, so "baselines no larger than the proof of concept's" keeps
     its meaning.
4. **Benchmarks per BENCHMARKING.md**, run against the proof of concept,
   with references anchored on CI. Then an adversarial review. This step:
   - Moves the proof of concept's per-stage benchmarks beside its code,
     as BENCHMARKING.md says, so the `poc` commit holds them. M1 and M2 then
     have tokenizer and tree-builder references on CI's machine.
   - Settles whether the allocation gate covers the dictionary config
     (above), as a BENCHMARKING.md clarification.
   - Raises a BENCHMARKING.md change if the proof of concept fails a
     memory gate, since only the complexity gate has a known list.
   - Writes the bench jobs of BENCHMARKING.md "CI" and drops the old
     `gates`.
   - Needs `src/parser.ts` and the generators in `test/support/` from
     step 3. The rest can be written in parallel with step 3.
5. **The rewrite**, in milestones (below), each one or more PRs to main,
   with adversarial reviews after M2 and at the end (decided).
6. **Ship**.

## CI during the rewrite

- **From M0**, `pnpm typecheck` and `pnpm build` gate. M0 commits stub
  entries that match the interfaces exactly and throw "not implemented".
- **Contract tests gate per test, not per suite.** Spec tests are one
  file per SPEC section, and several suites read their results through
  `sanitize()`, so a list of whole suites can't separate the parts that
  work early. A gating list says what gates: `test/milestones.json`,
  holding test-name patterns, suite case filters and generated layers.
  Each milestone PR extends it. Everything else runs and reports pass
  counts to the job summary. The list is deleted at M6.
- **The wiring and same-code checks gate from M5a.** Before then
  `src/index.ts` doesn't reach the parsers, so the M1–M4 sign-offs on
  parser suites are provisional until those checks pass.
- **Benchmark gates only report until M5b**, except the parser complexity
  cases, which gate from M2. M2 edits `complexity-known.json`, because a
  listed case that turns linear must leave the list or the ratchet fails.
  The `sanitize` entries wait for M5b.
- **The overlay job** runs on every PR and only reports. It checks out
  head, replaces `src/` with `poc:src/` (`git checkout <poc> -- src/`, which
  works because `src/interfaces/` doesn't change), and runs head's
  `test/` and `bench/` against the proof of concept. So tests and cases
  written after M0 are still checked against the proof of concept, and a
  new failure can be told apart as a test bug or a rewrite bug. It is
  also how M6 compares speed.

## Milestones

| # | Milestone | Done when |
|---|---|---|
| M0 | Design, then delete the proof of concept | A design note, in the PR, for: the tree representation; the stack and formatting-list structures; the token interface; the name-id scheme (tag and attribute ids); and the compiled-config interface the parser sanitizer reads. Micro-measurements against budgets: ≤ 48 bytes per node, and per-stage times ≤ the proof of concept's on the tag's stage benchmarks. Then: the `poc` commit recorded, `src/implementation/` emptied, stub entries, the gating list and the overlay job. |
| M1 | HTML tokenizer | The html5lib tokenizer suite through `tokenizeHtml`; the tokenizer differential vs parse5; the tokenizer stage benchmark no slower than the tag's. |
| M2 | Tree builder, with the parser sanitizer and the node budget | WPT tree construction through `parseHtmlFragment` and `parseHtmlDocument`. The `#document-fragment` cases that go through `sanitizeUnsafe()` wait for M5a. The differential; the tree oracle on generated markup (on sanitized output from M5); every complexity case through `parseHtmlFragment` linear except R10; implementation tests for the parser sanitizer and budget counting, written against FINDINGS §1. Then the adversarial review. |
| M3 | CSS parsing | css-parsing-tests through the CSS seam. WPT css-syntax reads values through `sanitize()`, so it waits for M5b. |
| M4 | Config and the `Sanitizer` class | What is visible without `sanitize()`: WebIDL conversion and validation errors, `get()`, the modifiers, copies observed through `get()`, and the WPT Sanitizer class tests that don't call `setHTML`. Within the allocation budget if step 4 says the dictionary case is gated. |
| M5a | Serializer and `sanitizeUnsafe()` | The serializer; the round-trip check and its reparse skip; the content and round-trip properties; the `sanitizeUnsafe` speed case; the `#document-fragment` tree-construction cases; the wiring and same-code checks. |
| M5b | `sanitize()` | The CSS filter and URL policies; every remaining spec test and property; WPT css-syntax and the sanitizer-api suites; the execution, CSS and Sanitizer API oracles, and the tree oracle on sanitized output; every benchmark gate, with the compiled-config cache and the output sink in place. |
| M6 | Done | The acceptance criteria below. Then the adversarial review, then ship. |

M1, M3 and M4 can run in parallel once M0 has fixed the name ids and the
compiled-config interface. M2 needs M1, M5a needs M2, and M5b needs all of
them. Fast paths the proof of concept didn't have (FINDINGS §7, "Fast
paths not yet built") come after M6.

## What carries over

- **Data and generators**: `scripts/data/entities.json`, and the idea of
  generating tag ids and the named-reference trie. The generated tables'
  shape is the rewrite's choice.
- **Findings**: `docs/FINDINGS.md` is the reading list. §5 and §7 for M0;
  §2 and §4 for M1–M2; §1 for M2; §3 for M3 and M5b; §6 for the budgets.
- **Not carried over**: proof-of-concept code. Read the specs (whatwg/html
  at the pinned commit, CSS Syntax 3, the Sanitizer API in the HTML spec),
  not the old code. The `poc` commit is there when a finding needs digging
  into.

## Acceptance criteria (M6)

- Every contract test and oracle passes. The proof-of-concept-bug
  category and predicates are empty, and every other baseline is equal to
  or smaller than the proof of concept's at the frozen pins. A baseline
  entry whose output differs from the proof of concept's needs its reason
  in the PR.
- Every benchmark gate passes against the proof of concept's references,
  and `complexity-known.json` holds only R10. Memory is judged by the
  absolute gates only; the comparison with the proof of concept is only
  reported.
- **No slower than the proof of concept** (decided), measured this way:
  - head and `poc` (through the overlay) run interleaved on one CI
    machine, 5 repeats of every gated speed case;
  - a case blocks M6 when its median is more than 5% slower in at least
    4 of the 5 repeats, and still is on one re-run;
  - the procedure is validated first by running `poc` against `poc`,
    which must pass;
  - where the proof of concept is fast only because of a recorded bug (an
    unsound reparse skip, say), an exception for that case is raised with
    Giaco, not assumed.
- **No bigger**: the bundle is at or below the proof of concept's, and
  the size reference is lowered to match.
- `src/interfaces/` and SPEC.md are unchanged since `poc`, except through
  decisions raised separately.
- The benchmark references are re-measured on the rewrite, with before
  and after in the PR, and the gating list is deleted.

## Edits allowed during the rewrite

These are the only edits under `test/`, `oracles/` and `bench/` from M0
to M6:

- `test/milestones.json` (the gating list), extended per milestone and
  deleted at M6;
- removing proof-of-concept-bug entries and predicates once they pass;
- removing cases from `bench/complexity-known.json` once they are linear;
- re-recording baselines and references after a frozen pin is bumped
  (step 3's procedure), or at M6.

Anything else is a change to the tests or benchmarks, and follows
TESTING.md and BENCHMARKING.md as usual. The overlay job shows its effect
on the proof of concept.

## Locked-doc changes this implies

These are for the threads that build them, not for this plan to make:

- **TESTING.md** (step 3): the proof-of-concept-bug baseline category and
  predicates; the frozen pins; CI gating by the milestone list until M6;
  the overlay job; possibly the same-code exemption list.
- **BENCHMARKING.md** (step 4): whether allocation covers the dictionary
  config; the bench gates only reporting until M5b; the overlay job as
  the M6 speed comparison; possibly memory known lists, if the proof of
  concept fails a memory gate.

## Shipping (step 6), briefly

Version 0.1.0 to npm: update the README's status and "Not yet built"
sections, start the golden corpus in TESTING.md's "Not covered yet" from
the published outputs, and remove `"private": true`. A separate short
plan when we get there.

## Review findings and where they went

| Finding | Resolution |
|---|---|
| 1, 2: skips can't prove the rewrite passes; generated layers have no IDs | A proof-of-concept-bug baseline category plus ratcheted predicates |
| 3: milestone criteria need `sanitize()` | A per-test gating list; M2–M4 restated; the rest moved to M5a/M5b |
| 4: the parser sanitizer belongs to tree construction | Moved into M2, so the M2 review covers it |
| 5: M0 breaks typecheck and build | Stub entries; the entry files rewritten too; wiring checks gate from M5a |
| 6: nothing after M0 is checked against the proof of concept | The overlay job; frozen pins and Node version |
| 7: stage benchmarks deleted before the tag | Moved beside the proof of concept's code in step 4 |
| 8: "no slower" needs the proof of concept's speedups | Required in M5a/M5b; exceptions for recorded bugs raised with Giaco |
| 9: the 5% bar is undefined | A procedure with repeats, a re-run and a `poc` vs `poc` check |
| 10: the memory bar is inconsistent | Absolute gates only; the comparison is reported |
| 11: allocation and the dictionary config | Settled in step 4; noted as a constraint on M4 |
| 12: the same-code check may be impossible | Checked in step 3, with an exemption raised if needed |
| 13: edits to contract files | "Edits allowed during the rewrite"; locked-doc changes listed |
| 14: names collide with R1–R10 | Milestones renamed M0–M6 |
| 15: M1 and M4 in parallel | M0 fixes the name ids and the compiled-config interface |
| 16: M0 has no bar; M5 is too big | M0 budgets; M5 split into M5a and M5b |
| 17: interfaces wording | Unchanged except through a separately raised decision |
| 18: the proof of concept's parser applies the budget | Step 3's adapter turns it off |
| 19: R9 | Not gated; D1's simpler first cut is enough |
