// WPT sanitizer-api/*.html: their testharness scripts run as written against
// test/support/wpt-shim.ts (docs/TESTING.md, "How each suite runs"). A test
// the shim can't run fails and is baselined with its reason.
import { describe, test } from 'node:test'
import { Baseline } from '../support/baseline.ts'
import { claimFiles } from '../support/suite-files.ts'
import { SuiteFiles } from '../support/suites.ts'
import { loadWptTests, type WptTest } from '../support/wpt-shim.ts'

const suite = new SuiteFiles('wpt')
const baseline = new Baseline('sanitizer-api-html')

const outcome = async (run: () => Promise<void> | void): Promise<string> => {
  // A test that never finishes (an async_test waiting on an event the shim
  // doesn't fire) times out. The timer is not unref'd: it keeps the process
  // alive until then.
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([run(), new Promise((_, rej) => (timer = setTimeout(() => rej(new Error('timed out after 5 s')), 5000)))])
    return 'pass'
  } catch (e) {
    return `${(e as Error)?.name ?? 'Error'}: ${(e as Error)?.message ?? String(e)}`.slice(0, 2000)
  } finally {
    clearTimeout(timer)
  }
}

for (const file of claimFiles(suite, 'sanitizer-html')) {
  const short = file.slice(file.lastIndexOf('/') + 1)
  let tests: WptTest[] = []
  let loadError: string | undefined
  try {
    tests = loadWptTests(suite.path(file))
  } catch (e) {
    loadError = `${(e as Error)?.name}: ${(e as Error)?.message}`
  }
  describe(short, () => {
    if (loadError !== undefined || tests.length === 0) {
      test('(file)', () => baseline.check(`${short}`, loadError ?? 'no tests', 'pass'))
      return
    }
    const names = new Map<string, number>()
    for (const t of tests) {
      const n = (names.get(t.name) ?? 0) + 1
      names.set(t.name, n)
      const id = `${short}: ${t.name}${n > 1 ? ` (${n})` : ''}`
      test(t.name, async () => baseline.check(id, await outcome(t.run), 'pass'))
    }
  })
}
