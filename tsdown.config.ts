import { defineConfig } from 'tsdown'

export default defineConfig([
  // The code: src/index.ts and what it imports.
  {
    entry: { index: 'src/index.ts' },
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    dts: false,
    sourcemap: true,
    exports: true,
  },
  // The types: dist/index.d.ts is the normative public interface,
  // src/interfaces/public.ts, alone, with its doc comments. stripInternal drops its
  // `@internal` export of the nested types (they stay declared, unexported),
  // so the package exports exactly the five public names. src/index.ts
  // checks that the code matches these declarations.
  {
    entry: { index: 'src/interfaces/public.ts' },
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    dts: { emitDtsOnly: true, generator: 'oxc', compilerOptions: { stripInternal: true } },
  },
])
