// pure-sanity: the package's only entry point. It exports exactly what the
// normative public interface, ./interfaces/public.ts, declares: the Sanitizer class,
// sanitize() ≙ setHTML and sanitizeUnsafe() ≙ setHTMLUnsafe, and the types
// SanitizerConfig and SanitizeOptions. The values are the implementation's
// (./implementation/sanitizer.ts), exported with the declared types; the published
// dist/index.d.ts is generated from ./interfaces/public.ts alone (tsdown.config.ts).

import type * as Api from './interfaces/public.ts'
import * as Impl from './implementation/sanitizer.ts'

// The implementation's class can't be assigned to the declared one: the
// declared class carries its own `#private` brand (so the published type
// is nominal, as the runtime brand check is), which no other class has. The
// cast is checked by the exact comparison below instead.
export const Sanitizer = Impl.Sanitizer as unknown as typeof Api.Sanitizer
export type Sanitizer = Api.Sanitizer
export const sanitize: typeof Api.sanitize = Impl.sanitize
export const sanitizeUnsafe: typeof Api.sanitizeUnsafe = Impl.sanitizeUnsafe
export type { SanitizerConfig, SanitizeOptions } from './interfaces/public.ts'

// ---- Conformance: the implementation matches ./interfaces/public.ts exactly ----
//
// Identity, not assignability: method parameters are compared bivariantly
// by assignability, and optional members, extra members or a wider
// parameter type would slip through. Any difference fails `pnpm typecheck`.
// The type tests (docs/TESTING.md) check that these checks catch drift.

/** True iff A and B are identical types. */
export type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

/** A class's public shape: constructor parameters, public instance members, static members (`prototype` aside). */
export type ClassShape<C extends abstract new (...args: never) => unknown> = {
  constructorParameters: C extends abstract new (...args: infer P) => unknown ? P : never
  instance: { [K in keyof InstanceType<C>]: InstanceType<C>[K] }
  statics: { [K in Exclude<keyof C, 'prototype'>]: C[K] }
}

type Assert<T extends true> = T
export type Conformance = [
  Assert<Same<ClassShape<typeof Impl.Sanitizer>, ClassShape<typeof Api.Sanitizer>>>,
  Assert<Same<typeof Impl.sanitize, typeof Api.sanitize>>,
  Assert<Same<typeof Impl.sanitizeUnsafe, typeof Api.sanitizeUnsafe>>,
]
