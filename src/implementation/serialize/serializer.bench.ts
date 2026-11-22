// Serializing on top of parsing (an implementation benchmark; ../stage-bench.ts).
// The difference from tree/builder.bench.ts is the serializer's cost.
import { HTML_INPUTS, runStages } from '../stage-bench.ts'
import { TreeBuilder } from '../tree/index.ts'
import { Serializer } from './index.ts'

const builder = new TreeBuilder()
const serializer = new Serializer()
runStages('serializer', {
  'parseFragment + serialize': (s) => serializer.serialize(builder.parseFragment(s), { context: 'div' }),
  'parseFragment + serialize (sanitize mode)': (s) => serializer.serialize(builder.parseFragment(s), { context: 'div', sanitize: true }),
}, HTML_INPUTS)
