// One reused buffer of UTF-16 code units (docs/DESIGN.md, "Output"),
// shared by the passes that build a large string unit by unit: the
// serializer's output, the CSS filter's output and the decoding of a long
// attribute value. They never overlap: values are decoded and filtered
// while the tree is built, and the serializer runs after; while it runs
// (`busy`), a value it decodes is built by concatenation instead. It grows
// to at most KEPT units, which stay between calls; a pass that needs more
// uses a buffer of its own.

/** The most units kept between calls. */
export const KEPT = 1 << 18 // 512 KB

let shared = new Uint16Array(4096)
let busy = false

/** The shared buffer, with room for `n` units (at most KEPT) and its first `keep` units kept. */
export function units(n: number, keep: number): Uint16Array {
  if (n <= shared.length) return shared
  let size = shared.length * 2
  while (size < n) size *= 2
  const g = new Uint16Array(Math.min(size, KEPT))
  g.set(shared.subarray(0, keep))
  shared = g
  return g
}

/** Marks the buffer as the serializer's until `release`, or returns false when it is busy already. */
export function acquire(): boolean {
  if (busy) return false
  busy = true
  return true
}

export function release(): void {
  busy = false
}

/** Whether the buffer is free for a pass (the serializer does not hold it). */
export const free = (): boolean => !busy

// ignoreBOM: a U+FEFF at the start of a piece is content (by default TextDecoder drops it).
const decoder = typeof TextDecoder === 'function' ? new TextDecoder('utf-16le', { ignoreBOM: true }) : null
const CHUNK = 8192

/** `b[from, to)` as a flat string; `wellFormed`: it has no lone surrogate (only then TextDecoder, which would replace them). */
export function text(b: Uint16Array, from: number, to: number, wellFormed: boolean): string {
  if (from === to) return ''
  if (wellFormed && decoder !== null) return decoder.decode(b.subarray(from, to))
  let s = ''
  for (let i = from; i < to; i += CHUNK) s += String.fromCharCode.apply(null, b.subarray(i, Math.min(to, i + CHUNK)) as unknown as number[])
  return s
}

/**
 * A builder of one flat string in the shared buffer, for a decoding of at
 * most `max` units, or null when the buffer is busy or `max` is short (a
 * concatenation of few pieces is cheaper then) or more than KEPT.
 */
export function flatBuilder(max: number): Uint16Array | null {
  if (busy || max < 512 || max > KEPT) return null
  return units(max, 0)
}
