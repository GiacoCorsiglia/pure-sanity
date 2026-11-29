// Assertion helpers for the spec tests (docs/TESTING.md, "Spec tests"),
// which say how stable an expected string is (SPEC "Output stability").
import assert from 'node:assert/strict'
import { basename } from 'node:path'
import { test as nodeTest, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Baseline } from './baseline.ts'

/**
 * The `test` of a spec test file: node:test's, with the file's baseline
 * (`test/baselines/spec-<file>.json`), which lists only proof-of-concept
 * bugs (docs/TESTING.md, "Baselines"). A listed test must still fail with
 * the same message; any other test must pass.
 *
 *     const test = specTest(import.meta.url)
 */
export function specTest(fileUrl: string): (name: string, fn: (t: TestContext) => unknown) => void {
  const file = fileURLToPath(fileUrl)
  const baseline = new Baseline(`spec-${basename(file, '.test.ts')}`)
  const run = async (t: TestContext, fn: (t: TestContext) => unknown): Promise<void> => {
    let outcome = 'pass'
    try {
      await fn(t)
    } catch (e) {
      outcome = `${(e as Error)?.name}: ${(e as Error)?.message}`.slice(0, 2000)
    }
    baseline.check(t.fullName, outcome, 'pass')
  }
  // node:test records the file of the code calling test(), which
  // scripts/test.ts counts tests by: compiled with the spec file's URL, the
  // call is located there rather than here.
  const make = new Function('test', 'run', `return (name, fn) => test(name, (t) => run(t, fn))\n//# sourceURL=${fileUrl}`)
  return make(nodeTest, run) as (name: string, fn: (t: TestContext) => unknown) => void
}

/**
 * Output the specs define byte for byte, or a CSS canonical value (part of
 * a config's meaning). Changing one changes config meaning or accepted
 * content.
 */
export function assertStable(actual: string, expected: string, message?: string): void {
  assert.equal(actual, expected, message)
}

/**
 * Output shaped by the serializer rules SPEC adds on top of the specs. It
 * may change, with the reason in the commit, while the output stays safe
 * and every check passes.
 */
export function assertFormatting(actual: string, expected: string, message?: string): void {
  assert.equal(actual, expected, message)
}

/** Asserts `f` throws a `TypeError` (the library's only rejection, SPEC "API"). */
export function assertTypeError(f: () => unknown, message?: string): void {
  assert.throws(f, TypeError, message)
}

/**
 * `T` with the string shorthand dropped from every list of entries: what
 * `get()` returns at run time (it canonicalizes every entry to an object),
 * which its declared type doesn't say.
 */
export type Canonical<T> = T extends readonly (infer E)[]
  ? [Exclude<E, string>] extends [never]
    ? T
    : Canonical<Exclude<E, string>>[]
  : T extends object
    ? { [K in keyof T]: Canonical<T[K]> }
    : T

/** `s.get()`, typed as {@link Canonical}. */
export function got<S extends { get(): object }>(s: S): Canonical<ReturnType<S['get']>> {
  return s.get() as Canonical<ReturnType<S['get']>>
}
