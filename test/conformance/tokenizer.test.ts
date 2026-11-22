// html5lib-tests tokenizer/*.test through tokenizeHtml (docs/TESTING.md,
// "How each suite runs"): every test, in each of its initialStates,
// honoring doubleEscaped and lastStartTag. Parse errors are not compared.
import { describe, test } from 'node:test'
import { tokenizeHtml, type HtmlTokenizerState } from '../../src/parser.ts'
import { Baseline } from '../support/baseline.ts'
import { claimFiles } from '../support/suite-files.ts'
import { SuiteFiles } from '../support/suites.ts'

interface Case {
  description: string
  input: string
  output: unknown[]
  initialStates?: HtmlTokenizerState[]
  lastStartTag?: string
  doubleEscaped?: boolean
}

const suite = new SuiteFiles('html5lib-tests')
const baseline = new Baseline('html5lib-tokenizer')
const files = claimFiles(suite, 'tokenizer')

const unescape = (s: string): string => s.replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
function deepUnescape(v: unknown): unknown {
  if (typeof v === 'string') return unescape(v)
  if (Array.isArray(v)) return v.map(deepUnescape)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [unescape(k), deepUnescape(x)]))
  return v
}
function coalesce(tokens: unknown[]): unknown[] {
  const out: unknown[] = []
  for (const t of tokens) {
    const prev = out[out.length - 1]
    if (Array.isArray(t) && t[0] === 'Character' && Array.isArray(prev) && prev[0] === 'Character') out[out.length - 1] = ['Character', prev[1] + t[1]]
    else out.push(t)
  }
  return out
}

for (const file of files) {
  const text = suite.readCounted(file, (t) => (JSON.parse(t) as { tests?: unknown[] }).tests?.length ?? 0)
  const cases = (JSON.parse(text) as { tests?: Case[] }).tests ?? []
  describe(file, () => {
    cases.forEach((c, i) => {
      const input = c.doubleEscaped ? unescape(c.input) : c.input
      const expected = JSON.stringify(coalesce((c.doubleEscaped ? deepUnescape(c.output) : c.output) as unknown[]))
      for (const initialState of c.initialStates ?? ['Data state']) {
        const id = `${file}#${i} ${initialState}`
        test(`${i}: ${c.description} [${initialState}]`, () => {
          baseline.checkThrows(id, () => JSON.stringify(tokenizeHtml(input, { initialState, lastStartTag: c.lastStartTag })), expected)
        })
      }
    })
  })
}
