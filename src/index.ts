// pure-sanity: the sanitizer API (docs/ARCHITECTURE.md, section 7), the
// package's only entry point. The other config types (ValueRule, UrlPolicy,
// …) are reachable as PureSanitizerConfig[...].
export { createSanitizer } from './sanitizer.ts'
export type { PureSanitizerConfig, SanitizeOptions, Sanitizer } from './sanitizer.ts'
