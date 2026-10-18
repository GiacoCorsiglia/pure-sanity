// Show WPT tree-construction cases with expected vs actual output.
//   node --experimental-strip-types scripts/show-case.ts [--impl parse5|ours] 'tests1.dat#12' ['tests1.dat#13 script-off'] ...
import { parseDocument, parseFragment } from '../src/index.ts'
import { loadSuite } from '../test/support/dat.ts'
import { referenceParseDocument, referenceParseFragment } from '../test/support/reference.ts'
import { runTree, type ParserImpl } from '../test/support/run-tree.ts'

const args = process.argv.slice(2)
const implIdx = args.indexOf('--impl')
const implName = implIdx >= 0 ? args.splice(implIdx, 2)[1] : 'ours'
const impl: ParserImpl = implName === 'parse5'
  ? { parseDocument: referenceParseDocument, parseFragment: referenceParseFragment }
  : { parseDocument, parseFragment }

const suite = loadSuite('tree-construction')
for (const arg of args) {
  const [id, mode] = arg.split(' ')
  const c = suite.find((x) => x.id === id)
  if (!c) {
    console.error(`no such case: ${id}`)
    continue
  }
  const scripting = mode !== 'script-off'
  let actual: string
  try {
    actual = runTree(impl, c.fields, scripting)
  } catch (e) {
    actual = String(e)
  }
  const ctx = c.fields['document-fragment']
  console.log(`== ${id} (${implName}, scripting ${scripting ? 'on' : 'off'}${ctx ? `, fragment in ${ctx}` : ''})`)
  console.log(`input: ${JSON.stringify(c.fields.data)}`)
  if (actual === c.fields.document) {
    console.log('PASS\n')
    continue
  }
  console.log(`-- expected\n${c.fields.document}\n-- actual\n${actual}\n`)
}
