// pure-sanity: the sanitizer API (docs/ARCHITECTURE.md, section 7), the
// package's only entry point.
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
