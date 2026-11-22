// WebIDL's conversions as the config needs them (docs/SPEC.md, "API >
// Sanitizer": dictionaries, sequences, unions with DOMString, booleans),
// and the stricter ones SPEC gives the `$` extensions ("Extensions",
// Types). Every rejection is a TypeError.

/** Throws the library's rejection: a TypeError naming where in the argument it is. */
export function fail(where: string, what: string): never {
  throw new TypeError(`${where}: ${what}`)
}

/** Whether `v` is an object (a function included), as WebIDL's Type(V) is Object. */
export function isObject(v: unknown): v is object {
  return (typeof v === 'object' && v !== null) || typeof v === 'function'
}

/** DOMString: ToString, which throws for a symbol. */
export function toStr(v: unknown): string {
  return `${v as string}`
}

/**
 * A dictionary's member reader: `undefined` and `null` are the empty
 * dictionary; any other object is read by Get (own or inherited
 * members); a primitive is a TypeError.
 */
export function dict(v: unknown, where: string): Record<string, unknown> {
  if (v === undefined || v === null) return {}
  if (!isObject(v)) fail(where, 'expected a dictionary (an object)')
  return v as Record<string, unknown>
}

/** sequence<T>: any iterable object (a string is not one), converted item by item. */
export function seq<T>(v: unknown, where: string, item: (x: unknown, where: string) => T): T[] {
  if (!isObject(v)) fail(where, 'expected an iterable object (a list)')
  const method = (v as { [Symbol.iterator]?: unknown })[Symbol.iterator]
  if (typeof method !== 'function') fail(where, 'expected an iterable object (a list)')
  const it = (method as () => Iterator<unknown>).call(v)
  const out: T[] = []
  for (let r = it.next(); !r.done; r = it.next()) out.push(item(r.value, `${where}[${out.length}]`))
  return out
}

/** An extension's list of strings: an iterable object of strings, no coercion. */
export function strings(v: unknown, where: string): string[] {
  return seq(v, where, (x, w) => (typeof x === 'string' ? x : fail(w, 'expected a string')))
}

/** An extension's flag: a boolean, no coercion. */
export function flag(v: unknown, where: string): boolean {
  return typeof v === 'boolean' ? v : fail(where, 'expected a boolean')
}

/**
 * An extension's name → value map: a plain object (prototype
 * Object.prototype of any realm, or null). Its own enumerable string keys,
 * in its own key order; an own enumerable symbol key is a TypeError.
 */
export function plainEntries(v: unknown, where: string): [string, unknown][] {
  if (!isObject(v) || typeof v === 'function' || Array.isArray(v) || !isPlainPrototype(Object.getPrototypeOf(v))) {
    fail(where, 'expected a plain object')
  }
  const out: [string, unknown][] = []
  for (const key of Reflect.ownKeys(v)) {
    const d = Object.getOwnPropertyDescriptor(v, key)
    if (d === undefined || !d.enumerable) continue
    if (typeof key === 'symbol') fail(where, 'a symbol key')
    out.push([key, (v as Record<string, unknown>)[key]])
  }
  return out
}

/** Object.prototype of some realm (a null-prototype object with Object.prototype's own members), or null. */
function isPlainPrototype(p: unknown): boolean {
  if (p === null) return true
  if (!isObject(p) || Object.getPrototypeOf(p) !== null) return false
  return Object.prototype.hasOwnProperty.call(p, 'hasOwnProperty') && Object.prototype.hasOwnProperty.call(p, 'isPrototypeOf')
}
