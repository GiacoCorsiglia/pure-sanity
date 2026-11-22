// CSS for style attributes, by stage (an implementation benchmark; ../stage-bench.ts).
import { CSS_BENCH_PROPERTIES } from '../../../bench/corpus.ts'
import { CSS_INPUTS, runStages } from '../stage-bench.ts'
import { CompiledCssPolicy, CssFilter, CssParser, CssTokenizer } from './index.ts'

const tokenizer = new CssTokenizer()
const parser = new CssParser()
const filter = new CssFilter()
const policy = new CompiledCssPolicy({ properties: CSS_BENCH_PROPERTIES })
runStages('css', {
  'css tokenize': (s) => {
    tokenizer.reset(s)
    let n = 0
    while (tokenizer.next() !== 0) n++
    return n
  },
  'css parse (declaration list)': (s) => parser.parseDeclarationList(s),
  'css filter (parse + check + serialize)': (s) => filter.filter(s, policy),
}, CSS_INPUTS)
