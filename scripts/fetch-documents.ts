// Makes each real document in bench/documents.json available at
// .cache/bench/<sha256>.html (docs/BENCHMARKING.md, "Inputs"): fetched once,
// checked against its pinned SHA-256, never committed. A mismatch fails.
//
//   node scripts/fetch-documents.ts                    # fetch what's missing
//   node scripts/fetch-documents.ts --pin <name> <url> <description…>
//                                                      # add a document, pinning its hash
//
// Behind a proxy, Node's fetch needs NODE_USE_ENV_PROXY=1 (Node ≥ 22.21).
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export interface DocumentPin {
  /** Fixed content: a URL at a pinned commit or revision. */
  url: string
  sha256: string
  description: string
}

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const MANIFEST = `${ROOT}bench/documents.json`
const CACHE = `${ROOT}.cache/bench/`

export function readDocumentPins(): Record<string, DocumentPin> {
  return JSON.parse(readFileSync(MANIFEST, 'utf8')) as Record<string, DocumentPin>
}

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')
const cachePath = (pin: DocumentPin) => `${CACHE}${pin.sha256}.html`

async function download(url: string): Promise<Uint8Array> {
  const r = await fetch(url)
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`)
  return new Uint8Array(await r.arrayBuffer())
}

export async function fetchDocuments(): Promise<void> {
  mkdirSync(CACHE, { recursive: true })
  for (const [name, pin] of Object.entries(readDocumentPins())) {
    const path = cachePath(pin)
    if (existsSync(path) && sha256(readFileSync(path)) === pin.sha256) continue
    const body = await download(pin.url)
    const got = sha256(body)
    if (got !== pin.sha256) throw new Error(`bench document "${name}": SHA-256 ${got}, pinned ${pin.sha256} (${pin.url})`)
    writeFileSync(`${path}.tmp-${process.pid}`, body)
    renameSync(`${path}.tmp-${process.pid}`, path)
  }
}

/** The fetched documents as UTF-8 text, in manifest order. Call fetchDocuments() first. */
export function loadDocuments(): { name: string; html: string }[] {
  return Object.entries(readDocumentPins()).map(([name, pin]) => {
    const path = cachePath(pin)
    if (!existsSync(path)) throw new Error(`bench document "${name}" is not fetched; run node scripts/fetch-documents.ts`)
    return { name: `document: ${name}`, html: readFileSync(path, 'utf8') }
  })
}

async function pin(name: string, url: string, description: string): Promise<void> {
  const pins = readDocumentPins()
  if (pins[name]) throw new Error(`a document named ${name} is already pinned; documents never change`)
  const body = await download(url)
  pins[name] = { url, sha256: sha256(body), description }
  writeFileSync(MANIFEST, `${JSON.stringify(pins, null, 2)}\n`)
  await fetchDocuments()
  console.log(`${name}: ${body.length} bytes, sha256 ${pins[name].sha256}`)
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args[0] === '--pin') await pin(args[1]!, args[2]!, args.slice(3).join(' '))
  else await fetchDocuments()
}
