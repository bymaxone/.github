/**
 * @fileoverview Tests of the guard live-read report: which positions it reads as a live read, how a
 * load-time exemption is applied and reported stale, and the command run on a throwaway source tree.
 * @layer scripts
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { blankLoadTime, liveReads } from './check-guard-live-reads.mjs'

/**
 * Limits on every child process. A hung one is killed outright, since a child can ignore
 * SIGTERM. A synchronous call then fails with ETIMEDOUT; an asynchronous `spawn` closes with a null
 * code and the signal SIGKILL, and emits no error.
 */
const CHILD_LIMITS = { timeout: 60_000, killSignal: 'SIGKILL' }

/** A finished child run, or its error: a timeout fails the case by name, not as a bare status. */
function checked(result) {
  if (result.error) throw result.error
  return result
}

const SCRIPT = fileURLToPath(new URL('./check-guard-live-reads.mjs', import.meta.url))
const GLOBALS = new Set([
  'Buffer',
  'Error',
  'Uint8Array',
  'Number',
  'String',
  'Map',
  'Set',
  'URL',
  'Object'
])
const roots = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const found = (text, path = 'a.ts') =>
  liveReads(path, text, GLOBALS).map((r) => `${r.line} ${r.name}`)

/** A temporary directory holding the files, with the command run in it. */
function run(files, ...args) {
  const root = mkdtempSync(join(tmpdir(), 'guard-live-reads-'))
  roots.push(root)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, dirname(path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return checked(
    spawnSync(process.execPath, [SCRIPT, ...args], {
      ...CHILD_LIMITS,
      cwd: root,
      encoding: 'utf8'
    })
  )
}

describe('a live read', () => {
  /**
   * Each value position reads the binding at the moment it runs, so each is listed once with its
   * line; the sample is the one the first library to carry this rule checks its own scan with.
   */
  it('is found in each value position', () => {
    const sample = [
      'const a = Buffer.from(x)',
      'const b = new Error(m)',
      'const c = y instanceof Uint8Array',
      'class D extends Error {}',
      'const e = Number.MAX_SAFE_INTEGER',
      'const f = String(z)',
      'const g = { Map }'
    ].join('\n')
    assert.deepEqual(found(sample), [
      '1 Buffer',
      '2 Error',
      '3 Uint8Array',
      '4 Error',
      '5 Number',
      '6 String',
      '7 Map'
    ])
  })

  /** A type, an interface, a property name or a declaration's own name reads nothing at run time. */
  it('is not found in a type, an interface or a name', () => {
    const sample = [
      'let h: Buffer | Error | Map<string, Set<number>>',
      'const i = obj.Buffer',
      'const j = { Number: 1 }',
      'interface K { URL: URL }',
      'type T = typeof Buffer',
      'class C implements Map<string, string> {}',
      'import { Error as E } from "x"',
      'export { Set }'
    ].join('\n')
    assert.deepEqual(found(sample), [])
  })

  /** The global object read by another spelling is the same live read. */
  it('is found through globalThis or global, by member or by quoted key', () => {
    const sample = [
      'const a = globalThis.Buffer',
      'const b = global.Error',
      "const c = globalThis['Map']",
      'const d = globalThis?.URL',
      'const e = globalThis.setTimeout',
      'const f = other.Buffer'
    ].join('\n')
    assert.deepEqual(found(sample), ['1 Buffer', '2 Error', '3 Map', '4 URL'])
  })

  /** A local that shadows a guarded name is listed: for a report, a false positive is the safe side. */
  it('is reported for a shadowing local', () => {
    assert.deepEqual(found('function f(Map: number) { return Map + 1 }'), ['1 Map'])
  })

  /** JSX is parsed in a .tsx file, so a read inside an expression container is found. */
  it('is found in a .tsx file', () => {
    assert.deepEqual(found('export const v = <div>{String(n)}</div>', 'a.tsx'), ['1 String'])
  })
})

describe('a load-time exemption', () => {
  /** The exempt site is blanked in place, so a later read keeps its own line. */
  it('blanks the matched site and keeps the lines of the rest', () => {
    const source = 'const keys = Object.keys.bind(Object)\nconst z = Object.keys(q)\n'
    const { text, unmatched } = blankLoadTime(source, [
      /^const \w+ = Object\.\w+\.bind\(Object\)/gm
    ])
    assert.equal(text.length, source.length)
    assert.deepEqual(unmatched, [])
    assert.deepEqual(found(text), ['2 Object'])
  })

  /** A pattern that no longer matches is returned, so an exemption cannot outlive its code. */
  it('returns a pattern that matches nothing', () => {
    assert.deepEqual(blankLoadTime('const a = 1\n', [/Object\.keys/gm]).unmatched, [
      'Object\\.keys'
    ])
  })
})

describe('the command', () => {
  const tree = {
    'src/utils/guard.ts':
      "const GLOBALS = ['Object', 'Error', 'Buffer']\nexport const objectKeys = Object.keys.bind(Object)\n",
    'src/health.ts':
      'const keys = Object.keys.bind(Object)\nexport const late = (x: object) => Object.keys(x)\n',
    'src/clean.ts':
      "import { objectKeys } from './utils/guard'\nlet e: Error | undefined\nexport const k = objectKeys({ Buffer: 1 })\n",
    'src/live.ts':
      'export class Failure extends Error {}\nexport const isBuf = (v: unknown) => v instanceof Buffer\n',
    'src/live.spec.ts': "export const ignored = new Error('spec')\n",
    'src/types.d.ts': 'declare const x: Error\n'
  }
  const config = {
    guard: 'src/utils/guard.ts',
    globals: 'GLOBALS',
    loadTime: {
      'src/health.ts': ['^const \\w+ = Object\\.\\w+\\.bind\\(Object\\)', 'never-there'],
      'src/gone.ts': ['x']
    }
  }

  /**
   * Lists every read outside the guard, the late call in a file with an exempt load-time line, and
   * each stale exemption; the guard module, types and specs are not read; the exit status is 0.
   */
  it('reports the live reads and the stale exemptions, and exits 0', () => {
    const result = run({ ...tree, 'scripts/guard-live-reads.json': JSON.stringify(config) })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.stdout.trim().split('\n'), [
      'src/health.ts:2 Object',
      'src/live.ts:1 Error',
      'src/live.ts:2 Buffer',
      'stale load-time exemption: src/health.ts: never-there',
      'stale load-time exemption: src/gone.ts: the file is not scanned',
      '',
      '3 live read(s) of a guarded global outside src/utils/guard.ts; 2 stale exemption(s).'
    ])
  })

  /** The names can be given as an array instead of read from the guard. */
  it('takes the guarded names as an array', () => {
    const result = run(
      { ...tree, 'cfg.json': JSON.stringify({ guard: 'src/utils/guard.ts', globals: ['Buffer'] }) },
      'cfg.json'
    )
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^src\/live\.ts:2 Buffer\n\n1 live read/)
  })

  /** A configuration it cannot read is an error, not an empty report. */
  it('exits 2 when the guarded names cannot be read', () => {
    const missing = run({
      ...tree,
      'scripts/guard-live-reads.json': JSON.stringify({ ...config, globals: 'NOPE' })
    })
    assert.equal(missing.status, 2)
    assert.match(missing.stderr, /no `const NOPE = \[\.\.\.\]`/)
    const empty = run({
      ...tree,
      'scripts/guard-live-reads.json': JSON.stringify({ ...config, globals: [] })
    })
    assert.equal(empty.status, 2)
    assert.match(empty.stderr, /no guarded global/)
  })
})
