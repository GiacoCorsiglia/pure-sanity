// What only holds with exactOptionalPropertyTypes on (tsconfig.json; left
// out of tsconfig.loose.json). docs/TESTING.md, "Type tests".
import { Sanitizer, sanitize } from '../../src/index.ts'

// The options accept an explicit undefined either way.
sanitize('x', { sanitizer: undefined, context: undefined })
// @ts-expect-error Config members don't: an absent member and undefined differ there.
new Sanitizer({ comments: undefined })
// @ts-expect-error
new Sanitizer({ $urls: { schemes: undefined } })
