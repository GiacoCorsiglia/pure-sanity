// PosMap against a Map, through random sets, deletes and clears (deletion
// shifts entries back, so every lookup must still find what is there).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PosMap } from './posmap.ts'

test('PosMap agrees with a Map through random operations', () => {
  let seed = 7
  const rand = (n: number): number => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8) % n
  for (const range of [8, 100, 5000]) {
    const p = new PosMap()
    const m = new Map<number, number>()
    for (let k = 0; k < 20_000; k++) {
      const n = 1 + rand(range)
      const op = rand(10)
      if (op < 5) {
        const v = 1 + rand(1000)
        p.set(n, v)
        m.set(n, v)
      } else if (op < 9) {
        p.delete(n)
        m.delete(n)
      } else if (rand(50) === 0) {
        p.clear()
        m.clear()
      }
      assert.equal(p.get(n), m.get(n) ?? 0)
    }
    for (let n = 1; n <= range; n++) assert.equal(p.get(n), m.get(n) ?? 0, `node ${n}`)
  }
})
