export {
  canonicalizeConfig,
  configure,
  convertSanitizerConfig,
  getSanitizerConfig,
  isValidConfig,
  removeAttribute,
  removeElement,
  removeUnsafe,
  sanitizerConfiguration,
} from './config.ts'
export type {
  CanonicalConfig,
  CanonicalElement,
  CanonicalName,
  CanonicalPI,
  IdlSanitizerConfig,
  SanitizerAttribute,
  SanitizerAttributeNamespace,
  SpecSanitizerConfig,
  SanitizerElement,
  SanitizerElementNamespace,
  SanitizerElementNamespaceWithAttributes,
  SanitizerElementWithAttributes,
  SanitizerPI,
  SanitizerPresets,
  SanitizerProcessingInstruction,
} from './config.ts'
export { CompiledSanitizer, NameTable, containsJavascriptURL } from './compile.ts'
export type { CompileOptions } from './compile.ts'
export { builtinSafeDefaultConfig } from './constants.ts'
export { parserSanitizer } from './parser-sanitizer.ts'
export { MAX_ROUNDS, SanitizeEngine, sanitize } from './sanitize.ts'
export type { SanitizeOptions } from './sanitize.ts'
