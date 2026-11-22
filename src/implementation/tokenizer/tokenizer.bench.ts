// The HTML tokenizer alone (an implementation benchmark; ../stage-bench.ts).
import { HTML_INPUTS, runStages } from '../stage-bench.ts'
import { Tokenizer } from './index.ts'

const tokenizer = new Tokenizer()
runStages('tokenizer', {
  tokenize: (s) => {
    tokenizer.reset(s)
    let n = 0
    while (tokenizer.next() !== 0) n++
    return n
  },
}, HTML_INPUTS)
