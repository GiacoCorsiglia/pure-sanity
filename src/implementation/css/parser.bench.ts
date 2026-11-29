// The CSS tokenizer and parser, by stage (an implementation benchmark; ../stage-bench.ts).
import { CSS_INPUTS, runStages } from '../stage-bench.ts'
import { Parser } from './parser.ts'
import { EOF, Tokenizer } from './tokenizer.ts'

const tokenizer = new Tokenizer()
const parser = new Parser()
runStages(
  'css',
  {
    'css tokenize': (s) => {
      tokenizer.reset(s)
      let n = 0
      while (tokenizer.next() !== EOF) n++
      return n
    },
    'css parse (declaration list)': (s) => {
      parser.parseDeclarationList(s)
      return parser.items.count
    },
  },
  CSS_INPUTS,
)
