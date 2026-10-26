// pure-sanity: the public interface.
//
// NORMATIVE. This file and the two it re-exports (./sanitizer.ts and
// ./sanitize.ts), together with docs/SPEC.md, are the specification of the
// package's public interface: every exported name, signature, entry shape
// and doc comment in them is part of the contract. They are hand-written
// and are the source of truth for the implementation's public types:
//
// - The implementation (src/implementation/) imports its public types from
//   here and declares none of its own.
// - src/index.ts checks at compile time that the exported class and
//   functions match these declarations exactly (`pnpm typecheck` fails on
//   any difference), and the type tests check the checks (docs/TESTING.md).
// - The published dist/index.d.ts is generated from these files alone
//   (tsdown.config.ts), doc comments included.
//
// A rewrite must not change it (nor ./parser.ts, the internal parser
// interface). Change it only on purpose, together with docs/SPEC.md.
//
// Declarations only: these modules have no runtime code. Import them with
// `import type`. The package exports exactly five names: `Sanitizer`,
// `sanitize`, `sanitizeUnsafe` and the types `SanitizerConfig` and
// `SanitizeOptions`. The other types are declared in ./sanitizer.ts for the
// implementation and appear in dist/index.d.ts unexported (users reach them
// as `SanitizerConfig['$urls']` and so on); the export marked internal at
// the end keeps them out of the package's exports. (The build strips every
// declaration whose doc comment holds the internal tag, so write that tag
// nowhere else in these files; the type tests check.)

// The declarations live in ./sanitizer.ts (the Sanitizer class and the config
// types) and ./sanitize.ts (sanitize(), sanitizeUnsafe() and their options);
// this file is the barrel that names what the package exports.

export { Sanitizer, type SanitizerConfig } from './sanitizer.ts'
export { sanitize, sanitizeUnsafe, type SanitizeOptions } from './sanitize.ts'

// ---- Types for the implementation ----

/**
 * @internal For the implementation only: the published dist/index.d.ts
 * strips this export (tsdown.config.ts, `stripInternal`), so the package
 * exports only the five names above.
 */
export type {
  HostList, List, Pattern, SanitizerAttribute, SanitizerAttributeNamespace, SanitizerElementWithAttributes, SanitizerElementNamespace, SanitizerElementNamespaceWithAttributes, SanitizerElement, SanitizerPI, StylePolicy,
  UrlPolicy, ValueRule, WithArrays,
} from './sanitizer.ts'
