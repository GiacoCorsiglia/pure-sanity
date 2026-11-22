// Shared by the gates: options, the environment every result records,
// JSON output and formatting (docs/BENCHMARKING.md, "Running").

import { mkdirSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { libraryVersions } from './libraries.ts'

export const ROOT = fileURLToPath(new URL('..', import.meta.url))
export const RESULTS = `${ROOT}bench/results/`
export const KB = 1024
export const MB = 1024 * KB

export interface GateOptions {
  check: boolean
  only: string | undefined
  updateBaseline: boolean
  /** Where to write JSON results, or undefined for none. */
  json: string | undefined
  /** Gates (or `complexity:<target>`) that run and report but never fail. */
  reportOnly: string[]
}

/** The options bench/run.ts passes to each gate's process. */
export function gateOptions(argv = process.argv.slice(2)): GateOptions {
  const { values } = parseArgs({
    args: argv,
    options: {
      check: { type: 'boolean', default: false },
      only: { type: 'string' },
      'update-baseline': { type: 'boolean', default: false },
      json: { type: 'string' },
      'report-only': { type: 'string', default: '' },
    },
    strict: true,
  })
  return {
    check: values.check,
    only: values.only,
    updateBaseline: values['update-baseline'],
    json: values.json,
    reportOnly: values['report-only'].split(',').filter(Boolean),
  }
}

/** Node, CPU and the measured libraries' versions, recorded with every result. */
export function environment(): Record<string, unknown> {
  return {
    node: process.version,
    v8: process.versions.v8,
    cpu: cpus()[0]?.model ?? 'unknown',
    cpus: cpus().length,
    platform: `${process.platform} ${process.arch}`,
    date: new Date().toISOString(),
    libraries: libraryVersions(),
  }
}

/** Writes `data` with the environment to `<dir>/<gate>.json` (or to `json` if it names a .json file). */
export function writeResults(json: string | undefined, gate: string, data: unknown): void {
  if (json === undefined) return
  const dir = json === '' ? RESULTS : json
  const path = dir.endsWith('.json') ? dir : `${dir.replace(/\/?$/, '/')}${gate}.json`
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify({ gate, environment: environment(), ...(data as object) }, null, 2)}\n`)
  console.log(`\nWrote ${relative(process.cwd(), path)}`)
}

export function bytes(n: number | null | undefined): string {
  if (n == null || Number.isNaN(n)) return '—'
  const a = Math.abs(n)
  if (a < 1) return '0 B'
  if (a < KB) return `${n.toFixed(a < 10 ? 1 : 0)} B`
  if (a < MB) return `${(n / KB).toFixed(a < 10 * KB ? 2 : 1)} KB`
  if (a < 1024 * MB) return `${(n / MB).toFixed(a < 10 * MB ? 2 : 1)} MB`
  return `${(n / 1024 / MB).toFixed(2)} GB`
}

export const ms = (n: number): string => (n < 1 ? `${(n * 1000).toFixed(1)} µs` : n < 1000 ? `${n.toFixed(1)} ms` : `${(n / 1000).toFixed(2)} s`)

/** A Markdown table, first column left-aligned. */
export function table(head: string[], rows: string[][]): string {
  const w = head.map((h, i) => Math.max(2, h.length, ...rows.map((r) => (r[i] ?? '').length)))
  const line = (cells: string[]) => `| ${cells.map((c, i) => (i === 0 ? c.padEnd(w[i]!) : c.padStart(w[i]!))).join(' | ')} |`
  return [line(head), `|${w.map((n, i) => (i === 0 ? ` ${'-'.repeat(n)} ` : ` ${'-'.repeat(n - 1)}: `)).join('|')}|`, ...rows.map(line)].join('\n')
}

// Results land here so V8 can't optimize the calls away.
export let sink: unknown
export const keep = (x: unknown): void => {
  sink = x
}

/**
 * Strings built by `repeat()` and concatenation are ropes until first read;
 * flatten one before it is measured, so no call pays for it.
 */
export function flatten(s: string): string {
  keep(s.indexOf('\u0001'))
  return s
}

/**
 * Ends a gate: prints its failures and sets the exit code when checking.
 * Failures under a report-only name are printed but don't fail.
 */
export function finish(gate: string, opts: GateOptions, failures: { what: string; reportOnly?: boolean }[], hint: string): void {
  const reportOnly = opts.reportOnly.includes(gate)
  const blocking = failures.filter((f) => !f.reportOnly && !reportOnly)
  if (failures.length === 0) {
    console.log(`\n${gate}: passed.`)
    return
  }
  console.log(`\n${gate}: ${failures.length} failure(s)${blocking.length < failures.length ? ` (${failures.length - blocking.length} report-only)` : ''}:`)
  for (const f of failures) console.log(`  ${f.reportOnly || reportOnly ? '(report-only) ' : ''}${f.what}`)
  console.log(hint)
  if (opts.check && blocking.length) process.exitCode = 1
}
