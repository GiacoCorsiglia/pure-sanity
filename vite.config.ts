// Vite+ (https://viteplus.dev) configures the build (`vp pack`), the formatter
// and the linter here. Tests and benchmarks run on Node alone.
import { defineConfig } from 'vite-plus'

export default defineConfig({
  pack: [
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
  ],
  fmt: {
    semi: false,
    singleQuote: true,
    printWidth: 160,
    sortPackageJson: false,
    // TypeScript and JavaScript only: tests and scripts read or write the JSON
    // and docs/SPEC.md, and entities.ts is generated (scripts/gen-entities.ts).
    ignorePatterns: ['**/*.json', '**/*.md', '**/*.yml', '**/*.yaml', 'src/implementation/html/entities.ts'],
  },
  lint: {
    options: { typeAware: true, typeCheck: true, denyWarnings: true },
    rules: {
      // node:test's test() and describe() return promises the runner awaits.
      'typescript/no-floating-promises': ['error', { allowForKnownSafeCalls: [{ from: 'package', package: 'node:test', name: ['test', 'describe'] }] }],
    },
    overrides: [
      // Benchmarks: comma expressions in timed loops, deliberate allocations, and a character-range test.
      { files: ['bench/**'], rules: { 'no-unused-expressions': 'off', 'unicorn/no-new-array': 'off', 'no-control-regex': 'off' } },
      // The shims that run the upstream suites evaluate their code.
      { files: ['test/support/**'], rules: { 'typescript/no-implied-eval': 'off' } },
      // Type-level assertions are declared and never used.
      { files: ['**/*.test-d.ts'], rules: { 'no-unused-vars': 'off' } },
      // `declare class` with `#private` makes the type nominal.
      { files: ['src/interfaces/**'], rules: { 'no-unused-private-class-members': 'off' } },
    ],
  },
})
