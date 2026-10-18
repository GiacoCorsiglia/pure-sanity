// Validates the harness itself: parse5 should pass almost all of WPT. Its
// remaining failures (tracked in the baseline) are where parse5 lags the spec,
// and so are cases where parse5 must not be trusted as a differential oracle.
import { reference } from './support/run-tree.ts'
import { defineTreeConstructionSuite } from './support/tree-construction-suite.ts'

defineTreeConstructionSuite('parse5', reference)
