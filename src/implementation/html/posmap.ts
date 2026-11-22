// Node → position, for the nodes on the stack of open elements or in the
// list of active formatting elements: an open-addressing table sized by its
// entries, not by the tree, so what it keeps between parses stays small
// (docs/DESIGN.md, "Memory"). Keys are node indices (> 0), mixed with a
// per-process seed so no input chooses collisions.

const SEED = (Math.random() * 0x7fffffff) | 0

export class PosMap {
  private keys = new Int32Array(64)
  private vals = new Int32Array(64)
  private mask = 63
  private count = 0

  private home(n: number): number {
    const h = Math.imul(n ^ SEED, 0x9e3779b1)
    return (h ^ (h >>> 16)) & this.mask
  }

  /** The value for node `n`, or 0. */
  get(n: number): number {
    const keys = this.keys
    for (let i = this.home(n); ; i = (i + 1) & this.mask) {
      const k = keys[i]!
      if (k === n) return this.vals[i]!
      if (k === 0) return 0
    }
  }

  /** Sets node `n`'s value (non-zero). */
  set(n: number, v: number): void {
    const keys = this.keys
    let i = this.home(n)
    for (; ; i = (i + 1) & this.mask) {
      const k = keys[i]!
      if (k === n) {
        this.vals[i] = v
        return
      }
      if (k === 0) break
    }
    if ((this.count + 1) * 2 > keys.length) {
      this.rehash(keys.length * 2)
      this.set(n, v)
      return
    }
    keys[i] = n
    this.vals[i] = v
    this.count++
  }

  /** Removes node `n`, if present (backward-shift deletion, so lookups stop at the first empty slot). */
  delete(n: number): void {
    const keys = this.keys
    const vals = this.vals
    const mask = this.mask
    let i = this.home(n)
    for (; ; i = (i + 1) & mask) {
      const k = keys[i]!
      if (k === 0) return
      if (k === n) break
    }
    this.count--
    for (let j = (i + 1) & mask; ; j = (j + 1) & mask) {
      const k = keys[j]!
      if (k === 0) break
      const h = this.home(k)
      // Move k back to the hole unless its home lies cyclically in (i, j].
      if (((j - h) & mask) >= ((j - i) & mask)) {
        keys[i] = k
        vals[i] = vals[j]!
        i = j
      }
    }
    keys[i] = 0
    vals[i] = 0
  }

  /** Empties it; a table grown past 4096 slots is dropped. */
  clear(): void {
    if (this.count === 0 && this.keys.length <= 4096) return
    if (this.keys.length > 4096) {
      this.keys = new Int32Array(64)
      this.vals = new Int32Array(64)
      this.mask = 63
    } else {
      this.keys.fill(0)
      this.vals.fill(0)
    }
    this.count = 0
  }

  private rehash(size: number): void {
    const keys = this.keys
    const vals = this.vals
    this.keys = new Int32Array(size)
    this.vals = new Int32Array(size)
    this.mask = size - 1
    this.count = 0
    for (let i = 0; i < keys.length; i++) if (keys[i] !== 0) this.set(keys[i]!, vals[i]!)
  }
}
