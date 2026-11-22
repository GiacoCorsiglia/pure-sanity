// Name ids (docs/DESIGN.md, "Name ids"): a name, ASCII-lowercased (and with
// U+0000 as U+FFFD), maps to a small integer. Known names have fixed ids
// from a list; any other name is interned per parse, from `known` up. The
// tokenizer hashes a name while it scans it and looks it up by input range,
// so a known name, or an unknown one seen before in the parse, costs no
// string.

/** The hash the tokenizer computes over a name's lowercased code units: h = imul(h, 31) + c. */
export const hashStep = (h: number, c: number): number => (Math.imul(h, 31) + c) | 0

/** The lowercased code unit a name holds for `c` (ASCII upper to lower, U+0000 to U+FFFD). */
export const nameUnit = (c: number): number => (c >= 0x41 && c <= 0x5a ? c + 0x20 : c === 0 ? 0xfffd : c)

export function hashString(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = hashStep(h, s.charCodeAt(i))
  return h
}

/** A per-process random seed mixed into slots, so no input can choose collisions in the per-parse table. */
const SEED = (Math.random() * 0x7fffffff) | 0
/** `h` mixed with the per-process seed. */
export const mix = (h: number): number => {
  h = Math.imul(h ^ SEED, 0x9e3779b1)
  return h ^ (h >>> 15)
}

/**
 * An open-addressing table from names to ids: the known names, fixed, and
 * the names interned since the last reset().
 */
export class NameTable {
  /** Names by id. Ids below `known` are the known names. */
  readonly names: string[]
  readonly known: number
  private slots: Int32Array
  private hashes: Int32Array
  private mask: number

  constructor(known: readonly string[]) {
    this.names = [...known]
    this.known = known.length
    let size = 64
    while (size < known.length * 4) size *= 2
    this.mask = size - 1
    this.slots = new Int32Array(size).fill(-1)
    this.hashes = new Int32Array(size)
    for (let id = 0; id < known.length; id++) {
      if (this.lookupString(known[id]!) !== -1) throw new Error(`duplicate name ${known[id]}`)
      this.insert(id, hashString(known[id]!))
    }
  }

  /** Forgets the interned names, keeping the known ones. */
  reset(): void {
    if (this.names.length === this.known) return
    for (let id = this.known; id < this.names.length; id++) this.remove(id)
    this.names.length = this.known
    // A table grown by a flood of names shrinks back.
    if (this.slots.length > 4096 && this.slots.length > this.known * 16) {
      let size = 64
      while (size < this.known * 4) size *= 2
      this.rebuild(size)
    }
  }

  /**
   * The id of the name in `input[start, end)` (lowercased, U+0000 as U+FFFD)
   * whose hash is `h`; interned if new. `fold`: the range holds an ASCII
   * upper case letter or U+0000 (else it is compared as it is).
   */
  idOf(input: string, start: number, end: number, h: number, fold: boolean): number {
    const mask = this.mask
    let i = mix(h) & mask
    for (;;) {
      const id = this.slots[i]!
      if (id === -1) break
      if (this.hashes[i] === h) {
        const name = this.names[id]!
        if (name.length === end - start && (fold ? this.matches(name, input, start) : input.startsWith(name, start))) return id
      }
      i = (i + 1) & mask
    }
    // A slice, not a string built a code unit at a time: a long name stays one flat string.
    const raw = input.slice(start, end)
    return this.add(fold ? raw.replace(/[A-Z\0]/g, (c) => String.fromCharCode(nameUnit(c.charCodeAt(0)))) : raw, h)
  }

  /** The id of `name` (already lowercased), interned if new. */
  idOfString(name: string): number {
    const id = this.lookupString(name)
    return id !== -1 ? id : this.add(name, hashString(name))
  }

  /** The id of `name` (already lowercased), or -1; interns nothing. */
  lookupString(name: string): number {
    const h = hashString(name)
    const mask = this.mask
    let i = mix(h) & mask
    for (;;) {
      const id = this.slots[i]!
      if (id === -1) return -1
      if (this.hashes[i] === h && this.names[id] === name) return id
      i = (i + 1) & mask
    }
  }

  private add(name: string, h: number): number {
    const id = this.names.length
    this.names.push(name)
    if ((id + 1) * 2 > this.slots.length) this.rebuild(this.slots.length * 2)
    else this.insert(id, h)
    return id
  }

  private matches(name: string, input: string, start: number): boolean {
    for (let k = 0; k < name.length; k++) if (name.charCodeAt(k) !== nameUnit(input.charCodeAt(start + k))) return false
    return true
  }

  private insert(id: number, h: number): void {
    let i = mix(h) & this.mask
    while (this.slots[i] !== -1) i = (i + 1) & this.mask
    this.slots[i] = id
    this.hashes[i] = h
  }

  private remove(id: number): void {
    // Linear probing: delete by rebuilding the cluster after the slot.
    const mask = this.mask
    let i = mix(hashString(this.names[id]!)) & mask
    while (this.slots[i] !== id) i = (i + 1) & mask
    this.slots[i] = -1
    for (let j = (i + 1) & mask; this.slots[j] !== -1; j = (j + 1) & mask) {
      const moved = this.slots[j]!
      const h = this.hashes[j]!
      this.slots[j] = -1
      this.insert(moved, h)
    }
  }

  /** `size` must be a power of two: slots are `mix(h) & (size - 1)`. */
  private rebuild(size: number): void {
    this.mask = size - 1
    this.slots = new Int32Array(size).fill(-1)
    this.hashes = new Int32Array(size)
    for (let id = 0; id < this.names.length; id++) this.insert(id, hashString(this.names[id]!))
  }
}
