// Show WPT tree-construction cases with expected vs actual output.
//   node --experimental-strip-types scripts/show-case.ts [--impl parse5|ours] 'tests1.dat#12' ['tests1.dat#13 script-off'] ...
//   node --experimental-strip-types scripts/show-case.ts --html '<p>x' [--context div] [--script-off]
import { loadSuite } from '../test/support/dat.ts'
import { ours, reference, runTree, type ParserImpl } from '../test/support/run-tree.ts'

const args = process.argv.slice(2)
const take = (flag: string): string | undefined => {
  const i = args.indexOf(flag)
  return i >= 0 ? args.splice(i, 2)[1] : undefined
}
const implName = take('--impl') ?? 'ours'
const impl: ParserImpl = implName === 'parse5' ? reference : ours

const html = take('--html')
if (html !== undefined) {
  const context = take('--context')
  const off = args.indexOf('--script-off')
  const scripting = off < 0
  const fields: Record<string, string> = { data: html }
  if (context !== undefined) fields['document-fragment'] = context
  console.log(runTree(impl, fields, scripting))
  process.exit(0)
}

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
    actual = String((e as Error).stack)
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
