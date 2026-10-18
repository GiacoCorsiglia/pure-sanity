import { parseDocument, parseFragment } from '../src/index.ts'
import { defineTreeConstructionSuite } from './support/tree-construction-suite.ts'

defineTreeConstructionSuite('pure-sanitize', { parseDocument, parseFragment })
