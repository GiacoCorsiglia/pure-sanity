// The baseline files' format (docs/TESTING.md, "Baselines"): every entry has
// a known category other than `unclassified`, matches the category's
// mechanical membership test where it has one, and pins an output.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { baselinesDir, readBaseline } from '../support/baseline.ts'

interface Category {
  section: string | null
  justification: string
  idPattern: string | null
}
const categories = JSON.parse(readFileSync(join(baselinesDir, 'categories.json'), 'utf8')) as Record<string, Category>

test('every category is justified', () => {
  for (const [name, c] of Object.entries(categories)) assert.ok(c.justification.length > 0, name)
})

for (const file of readdirSync(baselinesDir).filter((f) => f.endsWith('.json') && f !== 'categories.json')) {
  test(`${file}: entries are classified`, () => {
    const b = readBaseline(file.slice(0, -'.json'.length))
    for (const [id, entry] of Object.entries(b.cases)) {
      const c = categories[entry.category]
      assert.ok(c, `${id}: unknown category ${entry.category}`)
      assert.notEqual(entry.category, 'unclassified', `${id}: assign a category`)
      assert.equal(typeof entry.output, 'string', `${id}: output`)
      if (c.idPattern) assert.match(id, new RegExp(c.idPattern), `${id}: not in category ${entry.category}`)
    }
  })
}
