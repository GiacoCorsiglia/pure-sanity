// Tree construction alone (an implementation benchmark; ../stage-bench.ts):
// a fragment parse in a body context, tokenizer included.
import { HTML_INPUTS, runStages } from '../stage-bench.ts'
import { TreeBuilder } from './builder.ts'
import { NS_HTML } from './tree.ts'

const builder = new TreeBuilder()
runStages(
  'builder',
  {
    'tree builder': (s) => builder.parseFragment(s, NS_HTML, 'body', { scripting: true }).count,
  },
  HTML_INPUTS,
)
