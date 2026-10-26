// Type-level check, never run: the values src/index.ts exports match the
// public interface (./interfaces/public.ts) exactly. `pnpm typecheck` fails
// on any difference.
//
// Identity, not assignability: method parameters are compared bivariantly
// by assignability, and optional members, extra members or a wider
// parameter type would slip through.

import type * as Api from './interfaces/public.ts'
import type * as Impl from './implementation/sanitizer.ts'

/** True iff A and B are identical types. */
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

/** A class's public shape: constructor parameters, public instance members, static members (`prototype` aside). */
type ClassShape<C extends abstract new (...args: never) => unknown> = {
  constructorParameters: C extends abstract new (...args: infer P) => unknown ? P : never
  instance: { [K in keyof InstanceType<C>]: InstanceType<C>[K] }
  statics: { [K in Exclude<keyof C, 'prototype'>]: C[K] }
}

type Assert<T extends true> = T
type Conformance = [
  Assert<Same<ClassShape<typeof Impl.Sanitizer>, ClassShape<typeof Api.Sanitizer>>>,
  Assert<Same<typeof Impl.sanitize, typeof Api.sanitize>>,
  Assert<Same<typeof Impl.sanitizeUnsafe, typeof Api.sanitizeUnsafe>>,
]
