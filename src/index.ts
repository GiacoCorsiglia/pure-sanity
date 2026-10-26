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
// cast is checked by the exact comparison in ./index.test-d.ts instead.
export const Sanitizer = Impl.Sanitizer as unknown as typeof Api.Sanitizer
export type Sanitizer = Api.Sanitizer
export const sanitize: typeof Api.sanitize = Impl.sanitize
export const sanitizeUnsafe: typeof Api.sanitizeUnsafe = Impl.sanitizeUnsafe
export type { SanitizerConfig, SanitizeOptions } from './interfaces/public.ts'
