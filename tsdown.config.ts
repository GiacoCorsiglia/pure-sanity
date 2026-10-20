import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: { index: 'src/index.ts', parser: 'src/parser-entry.ts' },
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  dts: true,
  sourcemap: true,
  exports: true,
})
