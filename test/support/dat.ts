// Reader for the html5lib-tests / WPT ".dat" format. Mirrors the WPT runner
// (html/syntax/parsing/resources/test.js), which in turn mirrors
// html5lib-python's TestData: every "#heading" starts a section, a new
// "#data" (or "#description") starts a new test, and the blank separator
// line before it is clipped.

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export type DatCase = Record<string, string>

export function parseDat(text: string): DatCase[] {
  if (text.endsWith('\n')) text = text.slice(0, -1)
  const fileLines = text.split('\n')
  const cases: DatCase[] = []
  let data: DatCase | null = null
  let key: string | null = null

  const normalise = (obj: DatCase): DatCase => {
    const out: DatCase = {}
    for (const [k, v] of Object.entries(obj)) out[k] = v.endsWith('\n') ? v.slice(0, -1) : v
    return out
  }

  for (let i = 0; i < fileLines.length; i++) {
    const line = fileLines[i] + (i === fileLines.length - 1 ? '' : '\n')
    const heading = line.startsWith('#') ? line.slice(1).trim() || null : null
    if (heading) {
      if (data && (heading === 'description' || (heading === 'data' && key !== 'description'))) {
        if (key !== null && data[key]!.length > 0) data[key] = data[key]!.slice(0, -1)
        cases.push(normalise(data))
        data = null
      }
      data ??= {}
      key = heading
      data[key] = ''
    } else if (data && key !== null) {
      data[key] += line
    }
  }
  if (data) cases.push(normalise(data))
  return cases
}

export const VENDOR_DIR = new URL('../../vendor/wpt/', import.meta.url).pathname

export interface SuiteCase {
  /** Stable id, e.g. "tests1.dat#12". */
  id: string
  file: string
  index: number
  fields: DatCase
}

export function loadSuite(subdir: 'tree-construction' | 'sanitizer-api'): SuiteCase[] {
  const dir = join(VENDOR_DIR, subdir)
  const out: SuiteCase[] = []
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.dat')).sort()) {
    parseDat(readFileSync(join(dir, file), 'utf8')).forEach((fields, index) => {
      out.push({ id: `${file}#${index}`, file, index, fields })
    })
  }
  return out
}
