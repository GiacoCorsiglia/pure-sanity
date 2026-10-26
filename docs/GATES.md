# Gates

The memory, speed and complexity gates: the benchmark commands that must
pass on every commit. How correctness is checked (tests, external suites,
browser oracles, baselines) is [`TESTING.md`](TESTING.md). What the
library must do is [`SPEC.md`](SPEC.md) (with
[`src/interfaces/public.ts`](../src/interfaces/public.ts)); how the proof of
concept is built, and the measurements behind these gates, is
[`ARCHITECTURE.md`](ARCHITECTURE.md).

This document covers the proof of concept's benchmarks and will be
replaced by the benchmarking rewrite.

## The checklist

| Command | Proves |
|---|---|
| `pnpm bench:memory --check` | Allocation per call ≈ the output, no leak, retained memory within `THRESHOLDS` (`bench/memory.ts`) |
| `pnpm bench --check` | Speed: each corpus case through the public API within 2× its reference score (`bench/speed-baseline.json`), timed against an in-process calibration workload |
| `pnpm bench:complexity --check` | Hostile inputs at N, 2N, 4N scale linearly; known super-linear cases only shrink |

How the speed and complexity gates measure, and their noise margins:
ARCHITECTURE.md, "Speed and complexity gates". CI runs all three on every
pull request and push to `main` (the `gates` job in
`.github/workflows/ci.yml`).

## Known exceptions

| Where | Category | Reason |
|---|---|---|
| `bench/complexity-known.json` | Super-linear hostile inputs | The stack walks and rescans R1–R10 (ARCHITECTURE §8); the rewrite's D1–D5 remove them, after which only the inherent reconstruction amplification (R10, bounded by the node budget) may stay |

These follow the ratchet rule: a listed case must still be super-linear,
and fixing one removes it from the list in the same commit, with the
reason.

## Profiling

`node --cpu-prof`, `--trace-deopt`, `--trace-opt`.
