// Type-level check, never run: the values src/parser.ts exports match the
// parser interface (./interfaces/parser.ts) exactly, as ./index.test-d.ts
// does for the public interface. `pnpm typecheck` fails on any difference.
import type * as Api from './interfaces/parser.ts'
import type * as Impl from './parser.ts'

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Assert<T extends true> = T

type ValueNames<M> = { [K in keyof M]: M[K] extends (...args: never) => unknown ? K : never }[keyof M]

type Conformance = [
  Assert<Same<ValueNames<typeof Impl>, ValueNames<typeof Api>>>,
  Assert<Same<typeof Impl.tokenizeHtml, typeof Api.tokenizeHtml>>,
  Assert<Same<typeof Impl.parseHtmlDocument, typeof Api.parseHtmlDocument>>,
  Assert<Same<typeof Impl.parseHtmlFragment, typeof Api.parseHtmlFragment>>,
  Assert<Same<typeof Impl.parseCssComponentValueList, typeof Api.parseCssComponentValueList>>,
  Assert<Same<typeof Impl.parseCssComponentValue, typeof Api.parseCssComponentValue>>,
  Assert<Same<typeof Impl.parseCssDeclarationList, typeof Api.parseCssDeclarationList>>,
  Assert<Same<typeof Impl.parseCssDeclaration, typeof Api.parseCssDeclaration>>,
]
export type { Conformance }
