// The public interface (src/api.ts) and its conformance checks
// (src/index.ts). The type-level part runs under `pnpm typecheck`: a drift
// between the implementation and src/api.ts, or checks too weak to see one,
// fails it. The runtime part checks what the package exports.

import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import type * as Api from '../src/api.ts'
import * as index from '../src/index.ts'
import type { ClassShape, Conformance, Same } from '../src/index.ts'
import * as Impl from '../src/sanitizer.ts'

type Assert<T extends true> = T

// ---- The package entry is the declared interface ----

export type EntryConformance = [
  Assert<Same<Conformance, [true, true, true]>>,
  // The entry's values have exactly the declared types…
  Assert<Same<typeof index.Sanitizer, typeof Api.Sanitizer>>,
  Assert<Same<typeof index.sanitize, typeof Api.sanitize>>,
  Assert<Same<typeof index.sanitizeUnsafe, typeof Api.sanitizeUnsafe>>,
  // …and so do its types.
  Assert<Same<index.Sanitizer, Api.Sanitizer>>,
  Assert<Same<index.SanitizerConfig, Api.SanitizerConfig>>,
  Assert<Same<index.SanitizeOptions, Api.SanitizeOptions>>,
  // The implementation, compared as src/index.ts compares it.
  Assert<Same<ClassShape<typeof Impl.Sanitizer>, ClassShape<typeof Api.Sanitizer>>>,
  Assert<Same<typeof Impl.sanitize, typeof Api.sanitize>>,
]

// ---- The checks catch drift ----

declare class Declared {
  #private
  constructor(config?: { a?: string } | 'default')
  m(x: string): boolean
}
type DeclaredShape = ClassShape<typeof Declared>

export type CatchesDrift = [
  Assert<Same<ClassShape<typeof Exact>, DeclaredShape>>,
  // @ts-expect-error a wider parameter (assignability would accept it: methods are bivariant)
  Assert<Same<ClassShape<typeof WiderParameter>, DeclaredShape>>,
  // @ts-expect-error a narrower parameter
  Assert<Same<ClassShape<typeof NarrowerParameter>, DeclaredShape>>,
  // @ts-expect-error an extra optional parameter
  Assert<Same<ClassShape<typeof ExtraParameter>, DeclaredShape>>,
  // @ts-expect-error a different return type
  Assert<Same<ClassShape<typeof OtherReturn>, DeclaredShape>>,
  // @ts-expect-error an extra public member
  Assert<Same<ClassShape<typeof ExtraMember>, DeclaredShape>>,
  // @ts-expect-error a missing member
  Assert<Same<ClassShape<typeof MissingMember>, DeclaredShape>>,
  // @ts-expect-error a static member
  Assert<Same<ClassShape<typeof ExtraStatic>, DeclaredShape>>,
  // @ts-expect-error a different constructor
  Assert<Same<ClassShape<typeof OtherConstructor>, DeclaredShape>>,
  // @ts-expect-error an optional parameter made required
  Assert<Same<(html: string, options: object) => string, (html: string, options?: object) => string>>,
]

// Private members don't count: the declared class's `#private` brand is
// matched by the implementation's own private fields.
class Exact {
  #state = 0
  constructor(config?: { a?: string } | 'default') { void config }
  m(x: string): boolean { return x.length > this.#state }
}
class WiderParameter extends Exact { override m(x: string | number): boolean { return !!x } }
class NarrowerParameter extends Exact { override m(x: 'a'): boolean { return !!x } }
class ExtraParameter extends Exact { override m(x: string, y?: number): boolean { return !!x || !!y } }
class OtherReturn extends Exact { override m(x: string): true { return !!x || true } }
class ExtraMember extends Exact { n(): void {} }
class MissingMember { constructor(config?: { a?: string } | 'default') { void config } }
class ExtraStatic extends Exact { static s = 1 }
class OtherConstructor extends Exact { constructor(config?: { a?: string } | 'default' | null) { super(config ?? undefined) } }

// ---- What the package exports ----

describe('the public interface', () => {
  test('the entry exports exactly Sanitizer, sanitize and sanitizeUnsafe', () => {
    expect(Object.keys(index).filter((k) => k !== 'default').sort()).toEqual(['Sanitizer', 'sanitize', 'sanitizeUnsafe'])
    expect(index.Sanitizer).toBe(Impl.Sanitizer)
    expect(index.sanitize).toBe(Impl.sanitize)
    expect(index.sanitizeUnsafe).toBe(Impl.sanitizeUnsafe)
  })

  test('src/api.ts publishes exactly the five public names', () => {
    // dist/index.d.ts is src/api.ts with its `@internal` export stripped
    // (tsdown.config.ts): every other export is public.
    const source = readFileSync(new URL('../src/api.ts', import.meta.url), 'utf8')
    const internal = /\/\*\*\s*\n\s*\*\s*@internal[\s\S]*?\*\/\s*\nexport type \{([^}]*)\}/.exec(source)
    expect(internal).not.toBeNull()
    // stripInternal drops any declaration whose leading comments hold the tag.
    expect(source.match(/@internal/g)).toHaveLength(1)
    const publicSource = source.replace(internal![0], '')
    const names = [...publicSource.matchAll(/^export\s+(?:declare\s+)?(?:class|function|interface|type|const)\s+(\w+)/gm)].map((m) => m[1])
    expect(names.sort()).toEqual(['SanitizeOptions', 'Sanitizer', 'SanitizerConfig', 'sanitize', 'sanitizeUnsafe'])
    expect(publicSource).not.toMatch(/^export\s*(?:type\s*)?\{/m)
    expect(publicSource).not.toMatch(/^export\s+(?:\*|default)/m)
  })
})

// ---- Lists: arrays or readonly arrays in, mutable arrays out ----

const readonlyElements = ['p', 'b'] as const
const readonlyConfig: Api.SanitizerConfig = {
  elements: readonlyElements,
  attributes: [{ name: 'class', $value: { type: 'tokens', allow: ['a', 'b'] as const } }] as const,
  $urls: { schemes: { https: ['example.com'] as const } },
}
const fromGet = new index.Sanitizer(readonlyConfig).get()
fromGet.elements?.push('i')
fromGet.attributes?.push('title')
export type Lists = [
  // A mutable array is still a list.
  Assert<string[] extends NonNullable<Api.SanitizerConfig['removeElements']> ? true : false>,
  // get() gives mutable arrays.
  Assert<NonNullable<ReturnType<Api.Sanitizer['get']>['elements']> extends unknown[] ? true : false>,
]
// @ts-expect-error a string is not a list (a TypeError at runtime)
export const stringList: Api.SanitizerConfig = { elements: 'p' }
