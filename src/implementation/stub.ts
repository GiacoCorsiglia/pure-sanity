// M0 (docs/REWRITE.md): what an entry not yet rewritten does. Deleted once
// every entry is implemented.

/** Throws "not implemented"; the arguments are only there so stubs use their parameters. */
export function notImplemented(what: string, ..._args: unknown[]): never {
  throw new Error(`${what} is not implemented yet (docs/REWRITE.md)`)
}
