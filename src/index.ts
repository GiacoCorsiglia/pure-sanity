// pure-sanity: the sanitizer API (docs/ARCHITECTURE.md, section 7), the
// package's only entry point: the Sanitizer class, sanitize() ≙ setHTML and
// sanitizeUnsafe() ≙ setHTMLUnsafe. The other config types (ValueRule,
// UrlPolicy, …) are reachable as SanitizerConfig[...].
export { Sanitizer, sanitize, sanitizeUnsafe } from './sanitizer.ts'
export type { SanitizerConfig, SanitizeOptions } from './sanitizer.ts'
