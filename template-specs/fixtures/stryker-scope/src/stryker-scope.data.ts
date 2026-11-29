/**
 * The scope data of a small library that uses every exclusion kind, so that each check of the
 * template spec has a file to judge.
 */
import type { Exclusion } from './stryker-scope.types'

export const EXCLUSIONS: readonly Exclusion[] = [
  { kind: 'barrel', reason: 'Re-exports only, so there is nothing to mutate.', files: ['src/index.ts'] },
  { kind: 'types', reason: 'Declares types only and compiles to nothing.', files: ['src/types.ts'] },
  {
    kind: 'constants',
    reason: 'Constant data that a script of its own judges.',
    files: ['src/constants.ts'],
    ownedBy: { packageScript: 'check:constants', file: 'scripts/check-constants.mjs' },
  },
  { kind: 'const-table', reason: 'A frozen table and the type read from it.', files: ['src/codes.ts'] },
  { kind: 'e2e-owned', reason: 'Only a real connection can judge the adapter.', files: ['src/adapter.ts'] },
]

export const EXPECTED = { entries: 1, includes: ['src/logic.ts'], shipped: 6 } as const

export const SHIPPED_DATA: readonly { readonly path: string; readonly tsupNeedle: string }[] = [
  { path: 'src/data/countries.json', tsupNeedle: 'src/data/countries.json' },
]

export const E2E_OWNED: { readonly suites: readonly string[]; readonly subpath: string } | null = {
  suites: ['test/adapter.e2e-spec.ts'],
  subpath: './adapter',
}
