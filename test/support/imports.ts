// The static import graph of TypeScript modules (test code), for the meta
// tests: runtime imports only (`import type` and `export type … from` are
// erased and load nothing).
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

export interface ModuleImports {
  /** Resolved paths of relative imports. */
  local: string[]
  /** Bare specifiers (`node:fs`, `parse5`). */
  bare: string[]
  /** Whether the module calls `import(…)`. */
  dynamic: boolean
}

const STATIC = /^\s*(import|export)\s+(type\s+)?([^'";]*?\bfrom\s+)?['"]([^'"]+)['"]/gm

export function importsOf(file: string): ModuleImports {
  const source = readFileSync(file, 'utf8')
  const local: string[] = []
  const bare: string[] = []
  for (const m of source.matchAll(STATIC)) {
    const [, keyword, typeOnly, clause, spec] = m
    if (typeOnly) continue
    // `export { a }` without `from` matched nothing; `export * from` and `import x from` load.
    if (keyword === 'export' && !clause) continue
    if (spec!.startsWith('.')) local.push(resolve(dirname(file), spec!))
    else bare.push(spec!)
  }
  const dynamic = /(^|[^\w.$])import\s*\(/m.test(source.replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, ''))
  return { local, bare, dynamic }
}

/** Every module reachable from `entry` (itself included), with its imports. */
export function reachable(entry: string): Map<string, ModuleImports> {
  const seen = new Map<string, ModuleImports>()
  const visit = (file: string): void => {
    if (seen.has(file)) return
    const imports = importsOf(file)
    seen.set(file, imports)
    for (const f of imports.local) visit(f)
  }
  visit(resolve(entry))
  return seen
}
