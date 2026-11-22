// The sanitizer end to end, by stage (an implementation benchmark; ../stage-bench.ts).
// "no round trip" skips the reparse; "always verify" reparses every output,
// so the difference between them is the round-trip check's cost.
import { Serializer } from '../serialize/index.ts'
import { HTML_INPUTS, runStages } from '../stage-bench.ts'
import { TreeBuilder } from '../tree/index.ts'
import { parserSanitizer, SanitizeEngine } from './index.ts'

const builder = new TreeBuilder()
const serializer = new Serializer()
const engine = new SanitizeEngine()
const safeDefault = parserSanitizer(undefined, true)
runStages('sanitize', {
  'sanitized parse + serialize, no round trip': (s) =>
    serializer.serialize(builder.parseFragment(s, 'body', { sanitizer: safeDefault }), { context: 'body', sanitize: true }),
  'engine.sanitize (default config)': (s) => engine.sanitize(s),
  'engine.sanitizeChecked (always verify)': (s) => engine.sanitizeChecked(s),
}, HTML_INPUTS)
