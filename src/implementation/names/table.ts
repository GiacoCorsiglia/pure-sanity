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

const KEY = (Math.random() * 0x7fffffff) | 0

/**
 * A keyed hash of `s[start, end)` for tables input fills (Noah's Ark
 * classes): the key enters every step nonlinearly, so equal-length strings
 * that collide for one key don't for another, unlike `hashStep`'s.
 */
export function keyedHash(s: string, start = 0, end = s.length): number {
  let h = KEY ^ (end - start)
  for (let i = start; i < end; i++) {
    h = Math.imul(h ^ s.charCodeAt(i), 0x5bd1e995)
    h ^= h >>> 15
  }
  return h
}

/** keyedHash of the decoding of raw range `s[start, end)` (../html/canon.ts), without building it. */
export function keyedHashRaw(s: string, start: number, end: number, unitAt: (s: string, p: number) => number, lengthAt: (s: string, p: number) => number): number {
  let n = 0
  for (let i = start; i < end; n++) i += s.charCodeAt(i) === 0x26 ? lengthAt(s, i) : 1
  let h = KEY ^ n
  for (let i = start; i < end; ) {
    let c = s.charCodeAt(i)
    if (c === 0x26) {
      c = unitAt(s, i)
      i += lengthAt(s, i)
    } else i++
    h = Math.imul(h ^ c, 0x5bd1e995)
    h ^= h >>> 15
  }
  return h
}

/**
 * Names to ids: the known names in a fixed open-addressing table, looked up
 * by the tokenizer's running hash; names interned since the last reset() in
 * a Map. An input can choose names whose running hashes collide (the hash
 * is unseeded), but only against the fixed known names, so a lookup probes
 * at most a constant cluster; interned names go through the engine's own
 * seeded string hash.
 */
export class NameTable {
  /** Names by id. Ids below `known` are the known names. */
  readonly names: string[]
  readonly known: number
  private readonly slots: Int32Array
  private readonly hashes: Int32Array
  private readonly mask: number
  private readonly interned = new Map<string, number>()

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
      const h = hashString(known[id]!)
      let i = mix(h) & this.mask
      while (this.slots[i] !== -1) i = (i + 1) & this.mask
      this.slots[i] = id
      this.hashes[i] = h
    }
  }

  /** Forgets the interned names, keeping the known ones. */
  reset(): void {
    if (this.names.length === this.known) return
    this.names.length = this.known
    this.interned.clear()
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
    const raw = input.slice(start, end)
    const name = fold ? raw.replace(/[A-Z\0]/g, (c) => String.fromCharCode(nameUnit(c.charCodeAt(0)))) : raw
    return this.internedId(name)
  }

  /** The id of `name` (already lowercased), interned if new. */
  idOfString(name: string): number {
    const id = this.lookupString(name)
    return id !== -1 ? id : this.internedId(name)
  }

  /** The id of `name` (already lowercased), or -1; interns nothing. */
  lookupString(name: string): number {
    const h = hashString(name)
    const mask = this.mask
    let i = mix(h) & mask
    for (;;) {
      const id = this.slots[i]!
      if (id === -1) return this.interned.get(name) ?? -1
      if (this.hashes[i] === h && this.names[id] === name) return id
      i = (i + 1) & mask
    }
  }

  private internedId(name: string): number {
    let id = this.interned.get(name)
    if (id === undefined) {
      id = this.names.length
      this.names.push(name)
      this.interned.set(name, id)
    }
    return id
  }

  private matches(name: string, input: string, start: number): boolean {
    for (let k = 0; k < name.length; k++) if (name.charCodeAt(k) !== nameUnit(input.charCodeAt(start + k))) return false
    return true
  }
}
