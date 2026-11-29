// The shared buffer's string reader (./units.ts): text keeps every code
// unit, a U+FEFF at the start of a piece too (TextDecoder drops one by
// default, which turned `\uFEFFcolor: red` into `color: red`).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { text } from './units.ts'

const units = (s: string): Uint16Array => Uint16Array.from(s, (c) => c.charCodeAt(0))

test('text keeps a leading U+FEFF, through TextDecoder and by chunks', () => {
  for (const s of ['﻿color: red', '﻿', '﻿﻿x', 'a﻿b', '﻿'.repeat(9000) + 'x']) {
    const b = units(s)
    assert.equal(text(b, 0, b.length, true), s, `${JSON.stringify(s.slice(0, 20))}, well-formed`)
    assert.equal(text(b, 0, b.length, false), s, `${JSON.stringify(s.slice(0, 20))}, by chunks`)
  }
  const b = units('x﻿y')
  assert.equal(text(b, 1, 3, true), '﻿y', 'a piece that starts at a U+FEFF')
})
