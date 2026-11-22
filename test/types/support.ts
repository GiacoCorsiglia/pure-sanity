// Type-level helpers for test/types/*.test-d.ts.

/** True iff A and B are identical types (not just mutually assignable). */
export type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

/** Compiles only for `true`. */
export type Assert<T extends true> = T
