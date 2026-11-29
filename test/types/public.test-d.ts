// The public interface as users see it (docs/TESTING.md, "Type tests").
// Type-checked by `pnpm typecheck` with exactOptionalPropertyTypes on
// (tsconfig.json) and off (tsconfig.loose.json); never run.
import * as Pkg from '../../src/index.ts'
import { Sanitizer, sanitize, sanitizeUnsafe, type SanitizeOptions, type SanitizerConfig } from '../../src/index.ts'
import type { Assert, Same } from './support.ts'

// ---- Exported names: three values, two types, nothing else ----

export type ValueNames = Assert<Same<keyof typeof Pkg, 'Sanitizer' | 'sanitize' | 'sanitizeUnsafe'>>
// @ts-expect-error The nested types are not exported.
export type NoList = Pkg.List<string>
// @ts-expect-error
export type NoUrlPolicy = Pkg.UrlPolicy
// @ts-expect-error
export type NoWithArrays = Pkg.WithArrays<SanitizerConfig>
// They are reachable through the config type.
export type UrlPolicy = NonNullable<SanitizerConfig['$urls']>
export type Contexts = Assert<
  Same<
    NonNullable<SanitizeOptions['context']>,
    | 'body'
    | 'html'
    | 'form'
    | 'table'
    | 'caption'
    | 'colgroup'
    | 'tbody'
    | 'thead'
    | 'tfoot'
    | 'tr'
    | 'td'
    | 'th'
    | 'select'
    | 'template'
    | 'textarea'
    | 'title'
    | 'script'
  >
>

// ---- Functions ----

export type SanitizeType = Assert<Same<typeof sanitize, (html: string, options?: SanitizeOptions) => string>>
export type SanitizeUnsafeType = Assert<Same<typeof sanitizeUnsafe, (html: string, options?: SanitizeOptions) => string>>
sanitize('x')
sanitize('x', {})
sanitize('x', { sanitizer: 'default', context: 'td' })
sanitize('x', { sanitizer: new Sanitizer() })
sanitize('x', { sanitizer: { elements: ['b'] } })
sanitize('x', { sanitizer: undefined, context: undefined })
// @ts-expect-error html must be a string.
sanitize(42)
// @ts-expect-error
sanitize('x', { context: 'div' })
// @ts-expect-error
sanitize('x', { sanitizer: 'permissive' })
// @ts-expect-error Unknown option.
sanitize('x', { contxt: 'body' })

// ---- Lists: mutable arrays, readonly arrays and `as const` ----

const mutable: string[] = ['p']
const frozen: readonly string[] = ['p']
new Sanitizer({ elements: mutable, removeAttributes: frozen })
new Sanitizer({ elements: ['p', { name: 'a', attributes: ['href'] }] as const })
const asConst = { elements: ['p', { name: 'svg', namespace: 'http://www.w3.org/2000/svg' }], $urls: { schemes: { https: ['a.example'] } } } as const
new Sanitizer(asConst)
sanitize('x', { sanitizer: asConst })
new Sanitizer({ attributes: [{ name: 'class', $value: { type: 'tokens', allow: ['a-*'] as const } }] })
new Sanitizer({ attributes: [{ name: 'style', $value: { type: 'style', properties: { color: ['red'] as const } } }] })
// @ts-expect-error A string is not a list.
new Sanitizer({ elements: 'p' })
// @ts-expect-error A Set is not a list in the types (SPEC "API": runtime iterables are accepted, typed as arrays).
new Sanitizer({ elements: new Set(['p']) })

// ---- Config shapes ----

new Sanitizer()
new Sanitizer('default')
new Sanitizer({})
// @ts-expect-error
new Sanitizer('permissive')
// @ts-expect-error A value rule needs its type.
new Sanitizer({ attributes: [{ name: 'title', $value: { allow: ['x'] } }] })
// @ts-expect-error exact takes allow, not properties.
new Sanitizer({ attributes: [{ name: 'title', $value: { type: 'exact', properties: ['x'] } }] })
new Sanitizer({ attributes: [{ name: 'href', $value: { type: 'url', schemes: { https: true }, relative: false } }] })
new Sanitizer({ elements: [{ name: 'a', $setAttributes: { rel: 'noopener' } }], $safeOnAttributes: ['onboarding'] })
// @ts-expect-error $setAttributes values are strings.
new Sanitizer({ elements: [{ name: 'a', $setAttributes: { tabindex: 0 } }] })
// @ts-expect-error Unknown member.
new Sanitizer({ element: ['p'] })

// ---- get(): mutable arrays ----

const got = new Sanitizer().get()
got.elements?.push('p')
got.removeAttributes?.splice(0)
export type GotLists = Assert<Same<NonNullable<typeof got.elements> extends unknown[] ? true : false, true>>
const tokens = got.attributes?.find((a) => typeof a !== 'string')
if (tokens && typeof tokens !== 'string' && tokens.$value?.type === 'tokens') tokens.$value.allow.push('x')
// A get() result is a config.
new Sanitizer(got)

// ---- The nominal Sanitizer brand ----

export type Instance = Assert<Same<InstanceType<typeof Sanitizer>, Sanitizer>>
const lookalike = { get: () => ({}), allowElement: () => true, removeElement: () => true }
// @ts-expect-error A structural copy of the class is not a Sanitizer.
export const notASanitizer: Sanitizer = lookalike
class Subclass extends Sanitizer {}
export const sub: Sanitizer = new Subclass()
