// Internal: the spec parser and its arena tree, for tests, benchmarks and
// fuzzers. Not part of the package (not a build entry or export).
export { parseDocument, parseFragment, NotImplementedError } from './parser.ts'
export type { ParseOptions, FragmentContext } from './parser.ts'
export * from './tree/index.ts'
export { dumpTree } from './tree-dump.ts'
export * from './dom.ts'
