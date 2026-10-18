// Differential property test: our tokenizer vs parse5's spec tokenizer,
// both driven by the same toy "tree builder" that switches tokenizer states
// after raw-text start tags and allows CDATA inside <svg>/<math>. Covers what
// the html5lib suite can't: state switches after emitted start tags, CDATA in
// foreign content, and long mixed inputs that exercise the scan caches.

import fc from 'fast-check'
import { Tokenizer as P5Tokenizer, TokenizerMode, type Token } from 'parse5'
import { describe, expect, test } from 'vitest'
import { State, Tokenizer, TokenKind } from '../src/tokenizer/index.ts'
import { htmlArbitrary } from './support/html-arbitrary.ts'
import { coalesce, tokenize } from './support/tokenizer-adapter.ts'

const NUM_RUNS = Number(process.env.FC_RUNS ?? 2000)

const SWITCH: Record<string, State> = {
  title: State.RCDATA,
  textarea: State.RCDATA,
  style: State.RAWTEXT,
  xmp: State.RAWTEXT,
  iframe: State.RAWTEXT,
  noembed: State.RAWTEXT,
  noframes: State.RAWTEXT,
  script: State.SCRIPT_DATA,
  plaintext: State.PLAINTEXT,
}
const P5_MODE: Record<number, number> = {
  [State.RCDATA]: TokenizerMode.RCDATA,
  [State.RAWTEXT]: TokenizerMode.RAWTEXT,
  [State.SCRIPT_DATA]: TokenizerMode.SCRIPT_DATA,
  [State.PLAINTEXT]: TokenizerMode.PLAINTEXT,
}
const FOREIGN = new Set(['svg', 'math'])

function ours(tok: Tokenizer, html: string): unknown[] {
  let depth = 0
  return tokenize(tok, html, State.DATA, '', (t, k) => {
    if (k === TokenKind.START_TAG) {
      const name = t.name()
      if (FOREIGN.has(name) && !t.selfClosing) depth++
      const st = SWITCH[name]
      if (st !== undefined) t.setState(st)
    } else if (k === TokenKind.END_TAG && FOREIGN.has(t.name()) && depth > 0) {
      depth--
    }
    t.cdataAllowed = depth > 0
  })
}

function reference(html: string): unknown[] {
  const out: unknown[] = []
  let depth = 0
  const chars = (t: Token.CharacterToken) => out.push(['Character', t.chars])
  const tok: P5Tokenizer = new P5Tokenizer(
    {},
    {
      onComment: (t) => out.push(['Comment', t.data]),
      onDoctype: (t) => out.push(['DOCTYPE', t.name, t.publicId, t.systemId, !t.forceQuirks]),
      onStartTag: (t) => {
        const attrs: Record<string, string> = {}
        for (const a of t.attrs) attrs[a.name] = a.value
        out.push(t.selfClosing ? ['StartTag', t.tagName, attrs, true] : ['StartTag', t.tagName, attrs])
        if (FOREIGN.has(t.tagName) && !t.selfClosing) depth++
        const st = SWITCH[t.tagName]
        if (st !== undefined) tok.state = P5_MODE[st] as typeof tok.state
        tok.inForeignNode = depth > 0
      },
      onEndTag: (t) => {
        out.push(['EndTag', t.tagName])
        if (FOREIGN.has(t.tagName) && depth > 0) depth--
        tok.inForeignNode = depth > 0
      },
      onEof: () => {},
      onCharacter: chars,
      onNullCharacter: chars,
      onWhitespaceCharacter: chars,
    },
  )
  tok.write(html, true)
  return coalesce(out)
}

// Tokenizer-shaped soup: fragments that sit on state-machine boundaries.
const PIECES = [
  '<', '>', '/', '!', '-', '--', '?', '&', '#', 'x', 'X', ';', '"', "'", '=', ' ', '\t', '\n', '\r', '\r\n',
  '\f', '\0', '`', ']', ']]>', '[CDATA[', 'a', 'A', 'z', '1', 'é', '\ud800', '😀', '�',
  'amp', 'AMP', 'notin', 'not', 'lt', 'gt;', '&amp;', '&amp', '&notit;', '&#x41;', '&#65', '&#x110000;',
  '&#128;', '&#0;', '&#xD800;', '&#xFFFE;', '&NotSquareSubset;', '&nGt;', '&ThickSpace;',
  'script', 'SCRIPT', 'title', 'textarea', 'style', 'xmp', 'plaintext', 'svg', 'math', 'div', 'p',
  '<script>', '</script>', '<title>', '</title>', '<style>', '</style>', '<svg>', '</svg>', '<math>',
  '<!--', '-->', '--!>', '<!-->', '<!DOCTYPE', 'DOCTYPE', 'PUBLIC', 'SYSTEM', ' "x"', " 'y'",
  'a=b', 'a="b"', "a='b'", 'A=1 a=2', '/>', '<![CDATA[', '<svg><![CDATA[', ']]]>', '<math><![cdata[',
]
const soup = fc.array(fc.constantFrom(...PIECES), { maxLength: 40 }).map((p) => p.join(''))

// parse5 8.0.1 predates processing instructions (`<?target ...?>`).
const comparable = (s: string) => !s.includes('<?')

describe('tokenizer differential vs parse5', () => {
  const tok = new Tokenizer()
  test('state-machine soup', () => {
    fc.assert(
      fc.property(soup.filter(comparable), (html) => {
        expect(ours(tok, html), JSON.stringify(html)).toEqual(reference(html))
      }),
      { numRuns: NUM_RUNS * 5 },
    )
  })
  test('structured HTML', () => {
    fc.assert(
      fc.property(htmlArbitrary.filter(comparable), (html) => {
        expect(ours(tok, html), JSON.stringify(html)).toEqual(reference(html))
      }),
      { numRuns: NUM_RUNS },
    )
  })
})
