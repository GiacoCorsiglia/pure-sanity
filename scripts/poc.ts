// The proof of concept (docs/REWRITE.md): the last commit before M0 deleted
// it. The overlay job runs head's tests and benchmarks on its src/, and
// `bench/diff.ts --base poc` compares with it. A commit, not a tag, so
// nothing but this branch's history has to be pushed.
import { execFileSync } from 'node:child_process'

export const POC_COMMIT = '9ba767a7584f4ceeb9d3fa50c79c1e93615cb975'

/** Makes the commit available locally (a shallow CI checkout lacks it) and returns it. */
export function fetchPoc(cwd: string): string {
  try {
    execFileSync('git', ['cat-file', '-e', `${POC_COMMIT}^{commit}`], { cwd, stdio: 'ignore' })
  } catch {
    execFileSync('git', ['fetch', '--no-tags', '--depth', '1', 'origin', POC_COMMIT], { cwd, stdio: 'inherit' })
  }
  return POC_COMMIT
}
