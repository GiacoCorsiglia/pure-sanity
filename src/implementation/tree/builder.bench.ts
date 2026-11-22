// Tree construction without sanitizing (an implementation benchmark; ../stage-bench.ts).
import { parseFragment } from '../parser-entry.ts'
import { HTML_INPUTS, runStages } from '../stage-bench.ts'
import { TreeBuilder } from './index.ts'

const builder = new TreeBuilder()
runStages('tree builder', {
  'TreeBuilder.parseFragment (tokenize + tree construction)': (s) => builder.parseFragment(s),
  'parseFragment, parser entry (with the node budget)': (s) => parseFragment(s),
}, HTML_INPUTS)
