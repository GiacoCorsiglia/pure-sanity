// SPEC "The specs" and "Platform".
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe } from 'node:test'
import { fileURLToPath } from 'node:url'
import { sanitize, sanitizeUnsafe } from '../../src/index.ts'
import { reachable } from '../support/imports.ts'
import { assertFormatting, specTest } from '../support/spec.ts'

const test = specTest(import.meta.url)
const INDEX = fileURLToPath(new URL('../../src/index.ts', import.meta.url))

describe('The specs', () => {
  test('URL checks use the runtime URL parser: what it reads as javascript: is javascript:', () => {
    for (const href of [
      'javascript:x',
      'JavaScript:x',
      ' javascript:x',
      'java&#9;script:x',
      'java&#10;scr&#13;ipt:x',
      '&#1;javascript:x',
      'javascript&colon;x',
    ]) {
      assertFormatting(sanitize(`<a href="${href}">x</a>`), '<a>x</a>', href)
    }
    assertFormatting(sanitize('<a href="javascripts:x">x</a>'), '<a href="javascripts:x">x</a>')
  })

  test('$urls goes by the scheme the runtime URL parser reads', () => {
    const c = { sanitizer: { $urls: { schemes: { https: true } } } }
    // The value is kept as written.
    assertFormatting(sanitizeUnsafe('<a href="HTTPS://a.example/">x</a>', c), '<a href="HTTPS://a.example/">x</a>')
    assertFormatting(sanitizeUnsafe('<a href="ht&#9;tp://a.example/">x</a>', c), '<a>x</a>')
  })
})

describe('Platform', () => {
  test('the published code imports nothing outside src and uses no Node.js or DOM globals', () => {
    const graph = reachable(INDEX)
    assert.ok(graph.size > 1)
    for (const [file, imports] of graph) {
      assert.deepEqual(imports.bare, [], file)
      const code = readFileSync(file, 'utf8').replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, '')
      for (const name of ['process', 'Buffer', 'require', 'document', 'window', 'setTimeout', 'queueMicrotask', '__dirname', 'TextEncoder']) {
        assert.equal(new RegExp(`(^|[^\\w.$'"\`])${name}\\b(?!['"\`:])`, 'm').test(code), false, `${file}: ${name}`)
      }
    }
  })
})
