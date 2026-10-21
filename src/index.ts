// pure-sanity: the sanitizer API (docs/ARCHITECTURE.md, section 7). The
// parser is an experimental separate entry point, `pure-sanity/parser`
// (src/parser-entry.ts).
export { createSanitizer, createUnsafeSanitizer } from './sanitizer.ts'
export type {
  Pattern,
  PureAttribute,
  PureElementWithAttributes,
  PureSanitizerConfig,
  SanitizeOptions,
  Sanitizer,
  SanitizerAttribute,
  SanitizerElement,
  SanitizerPI,
  StylePolicy,
  UrlPolicy,
  ValueRule,
} from './sanitizer.ts'
