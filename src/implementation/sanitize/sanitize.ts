// The sanitizer end to end (internal entry point until the public API):
// parse with the parser sanitizer configuration, serialize in sanitize mode,
// and guarantee that the output reparses to the tree that was vetted.
//
// Round-trip guarantee (docs/SPEC.md, "The round-trip check"; the plain flag: docs/FINDINGS.md §7): the serializer
// says when its output is plain, i.e. certain to reparse to what it emitted
// (common rich text); that output is returned as is. Anything else is
// reparsed (same context and scripting flag, no sanitizer) and compared with
// the emitted tree on the arenas (TreeMatcher). On a mismatch the output
// itself is sanitized again and checked again, up to MAX_ROUNDS sanitize
// passes in all; if no round's output is stable, the result is ''. A round
// whose output equals its input gives up at once: the next would be the same.
//
// Two tree builders: the vetted tree must stay valid while the output is
// reparsed (see the constructor for how they share the retain limit). Everything is reused across calls; per call, the allocations
// are the output string of each round (plus what parsing and serializing
// already allocate: decoded text the output needs, URL checks).
//
// Node budget (docs/SPEC.md, "Hostile input protection"): every parse, the
// sanitize passes and the reparses alike, may create at most
// 16 × its input's length + 1,024 nodes (Tree.limitNodes, set by the tree
// builder); past that the builder throws a NodeBudgetError, resets itself,
// and the result is ''.

import type { ParserSanitizer, ParseOptions } from '../tree/builder.ts'
import { TreeBuilder } from '../tree/builder.ts'
import { NodeBudgetError } from '../tree/arena.ts'
import { Serializer, type SerializeOptions } from '../serialize/serializer.ts'
import { TreeMatcher } from '../serialize/match.ts'
import { parserSanitizer } from './parser-sanitizer.ts'

export interface SanitizeOptions {
  /**
   * The parser sanitizer configuration (parserSanitizer(config, safe)).
   * Default: the safe default, as setHTML() with no sanitizer option. null:
   * no configuration, only the serializer's sanitize-mode rules.
   */
  sanitizer?: ParserSanitizer | null
  /** Fragment parsing context, html5lib format. Default "body". */
  context?: string
  /**
   * setHTML's "parse HTML for insertion" step: do nothing (give '') on a
   * script element ("script", "svg script" contexts). Default true; false
   * (setHTMLUnsafe) parses them like any other context, as script data.
   */
  safe?: boolean
  /** Scripting flag, for parsing and reparsing (noscript). Default true. */
  scripting?: boolean
  /** Drop nodes nested deeper than this below the root. Default 256. */
  maxDepth?: number
}

/** Sanitize passes (parse with the configuration, serialize) before giving up with ''. */
export const MAX_ROUNDS = 4

let defaultSanitizer: ParserSanitizer | undefined

export class SanitizeEngine {
  /** Sanitize passes the last call made (0: none, e.g. a script context). */
  rounds = 0
  /** Did the last call give up (no stable output within MAX_ROUNDS) and return ''? */
  gaveUp = false
  /** Did the last call return '' because a parse exceeded the node budget? */
  overBudget = false
  /** Did the last call's output skip the reparse (the serializer's plain flag)? */
  plain = false
  /**
   * sanitizeChecked only: does the output reparse to the tree it was
   * serialized from? (Always reparsed, plain or not.)
   */
  verified = false

  private readonly builder: TreeBuilder
  private checker: TreeBuilder
  private readonly serializer = new Serializer()
  private readonly matcher = new TreeMatcher()
  // Reused option objects.
  private readonly parseOpts: ParseOptions = { sanitizer: null, scripting: true }
  private readonly checkOpts: ParseOptions = { scripting: true }
  private readonly serOpts: SerializeOptions = { sanitize: true, context: 'body', scripting: true, maxDepth: 256 }

  private readonly retainBytes: number

  /**
   * `retainBytes` (default 4 MiB): buffers kept between calls, about. Each
   * builder may keep that much on its own; after a call where the two
   * together exceed it, the checker (only used for non-plain output) is
   * dropped for a fresh one, so the parser keeps its warm buffers.
   */
  constructor(opts: { retainBytes?: number } = {}) {
    this.retainBytes = opts.retainBytes ?? 4 * 1024 * 1024
    this.builder = new TreeBuilder({ retainBytes: this.retainBytes })
    this.checker = new TreeBuilder({ retainBytes: this.retainBytes })
  }

  sanitize(html: string, opts: SanitizeOptions = {}): string {
    return this.run(html, opts, false)
  }

  /** As sanitize, but always reparses the output, and sets `verified` (for tests). */
  sanitizeChecked(html: string, opts: SanitizeOptions = {}): string {
    return this.run(html, opts, true)
  }

  private run(html: string, opts: SanitizeOptions, check: boolean): string {
    const context = opts.context ?? 'body'
    this.rounds = 0
    this.gaveUp = false
    this.overBudget = false
    this.plain = false
    this.verified = true
    // "Parse HTML for insertion": the safe methods do nothing on a script element.
    if ((context === 'script' || context === 'svg script') && opts.safe !== false) return ''
    const scripting = opts.scripting ?? true
    const p = this.parseOpts
    p.sanitizer = opts.sanitizer === undefined ? (defaultSanitizer ??= parserSanitizer(undefined, true)!) : opts.sanitizer
    p.scripting = scripting
    this.checkOpts.scripting = scripting
    const so = this.serOpts
    so.context = context
    so.scripting = scripting
    so.maxDepth = opts.maxDepth ?? 256

    let out: string
    try {
      out = this.passes(html, context, check)
    } catch (e) {
      if (!(e instanceof NodeBudgetError)) throw e
      // The builder that threw has reset itself; drop the other's tree.
      this.builder.release()
      this.checker.release()
      out = ''
      this.overBudget = true
    }
    p.sanitizer = null
    this.serializer.releaseLog()
    if (this.builder.byteSize() + this.checker.byteSize() > this.retainBytes) {
      this.checker = new TreeBuilder({ retainBytes: this.retainBytes })
    }
    return out
  }

  /** The sanitize passes (parse, serialize, reparse and compare) until the output is stable or MAX_ROUNDS. */
  private passes(html: string, context: string, check: boolean): string {
    const p = this.parseOpts
    const so = this.serOpts
    const ser = this.serializer
    let input = html
    let out = ''
    for (;;) {
      if (this.rounds === MAX_ROUNDS) {
        out = ''
        this.gaveUp = true
        break
      }
      this.rounds++
      const tree = this.builder.parseFragment(input, context, p)
      out = ser.serialize(tree, so)
      if (ser.plain && !check) {
        this.plain = true
        tree.release(false)
        break
      }
      const reparsed = this.checker.parseFragment(out, context, this.checkOpts)
      const same = this.matcher.matches(tree, ser.log, ser.logLen, reparsed)
      tree.release(false)
      reparsed.release(false)
      if (check && ser.plain) {
        this.plain = true
        this.verified = same
        break
      }
      if (same) break
      // Stuck: this output sanitizes to itself, so every later round would
      // repeat this one (parsing and serializing are deterministic).
      if (this.rounds > 1 && out === input) {
        out = ''
        this.gaveUp = true
        break
      }
      input = out
    }
    return out
  }
}

let shared: SanitizeEngine | undefined

/** Sanitize `html` with a shared engine (see SanitizeEngine). */
export function sanitize(html: string, opts: SanitizeOptions = {}): string {
  return (shared ??= new SanitizeEngine()).sanitize(html, opts)
}
