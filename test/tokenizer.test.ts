// html5lib tokenizer suite (vendor/html5lib-tests/tokenizer) through a
// test-only adapter from our pull tokens to the html5lib JSON token format.
// Parse errors are not compared: the tokenizer doesn't report them.

import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import { State, Tokenizer } from '../src/tokenizer/index.ts'
import { coalesce, tokenize } from './support/tokenizer-adapter.ts'

const DIR = new URL('../vendor/html5lib-tests/tokenizer/', import.meta.url).pathname

// Files excluded wholesale, with the reason.
const EXCLUDED_FILES: Record<string, string> = {
  'xmlViolation.test': 'expects the "coercing an HTML DOM into an infoset" XML tweaks, not HTML tokenization',
}

// Individual cases that cannot pass, keyed "file#index", with the reason.
const KNOWN_EXCEPTIONS: Record<string, string> = {}

const STATES: Record<string, State> = {
  'Data state': State.DATA,
  'PLAINTEXT state': State.PLAINTEXT,
  'RCDATA state': State.RCDATA,
  'RAWTEXT state': State.RAWTEXT,
  'Script data state': State.SCRIPT_DATA,
  'CDATA section state': State.CDATA_SECTION,
}

interface Case {
  description: string
  input: string
  output: unknown[]
  initialStates?: string[]
  lastStartTag?: string
  doubleEscaped?: boolean
}

const unescape = (s: string) => s.replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))

function deepUnescape(v: unknown): unknown {
  if (typeof v === 'string') return unescape(v)
  if (Array.isArray(v)) return v.map(deepUnescape)
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [unescape(k), deepUnescape(x)]))
  }
  return v
}

const tok = new Tokenizer()

for (const file of readdirSync(DIR).filter((f) => f.endsWith('.test')).sort()) {
  if (file in EXCLUDED_FILES) {
    describe.skip(`${file} (${EXCLUDED_FILES[file]})`, () => {})
    continue
  }
  const cases = (JSON.parse(readFileSync(DIR + file, 'utf8')) as { tests?: Case[] }).tests ?? []
  describe(file, () => {
    cases.forEach((c, i) => {
      const key = `${file}#${i}`
      const input = c.doubleEscaped ? unescape(c.input) : c.input
      const expected = coalesce((c.doubleEscaped ? deepUnescape(c.output) : c.output) as unknown[])
      for (const stateName of c.initialStates ?? ['Data state']) {
        const state = STATES[stateName]
        if (state === undefined) throw new Error(`${key}: unknown initial state ${stateName}`)
        const name = `${i}: ${c.description} [${stateName}]`
        const run = () => expect(tokenize(tok, input, state, c.lastStartTag), JSON.stringify(input)).toEqual(expected)
        if (key in KNOWN_EXCEPTIONS) test.fails(`${name} (known exception: ${KNOWN_EXCEPTIONS[key]})`, run)
        else test(name, run)
      }
    })
  })
}
