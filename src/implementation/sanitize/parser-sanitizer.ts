import { CompiledSanitizer } from './compile.ts'
import { getSanitizerConfig } from './config.ts'
import { removeUnsafeOnAttributes } from './stored.ts'

/**
 * The parser sanitizer configuration for a `sanitizer` option value, as the
 * fragment parsing algorithm gets it: `safe` for the safe methods (setHTML:
 * "default" when absent, and unsafe markup always removed), otherwise the
 * unsafe ones (null, no sanitizing, when absent). Throws a TypeError for an
 * invalid configuration. The safe methods also get "remove unsafe"'s
 * on* rule (removeUnsafeOnAttributes in ./stored.ts), as sanitize() does.
 */
export function parserSanitizer(sanitizer: unknown, safe: boolean): CompiledSanitizer | null {
  const config = getSanitizerConfig(sanitizer, safe)
  if (config === null) return null
  if (safe) removeUnsafeOnAttributes(config)
  return new CompiledSanitizer(config)
}
