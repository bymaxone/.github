/**
 * @fileoverview Tests of the built-in call report: which calls are findings, how an exemption is
 * applied at the grain of a global and of a method name, when it is stale, what Stryker's
 * instrumented code reads as, and the command run on a throwaway source tree.
 * @layer scripts
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  builtinCalls,
  enumerateBuiltIns,
  judge,
  loadExemptions,
  pinnedNode
} from './check-builtin-calls.mjs'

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

const SCRIPT = fileURLToPath(new URL('./check-builtin-calls.mjs', import.meta.url))
const BUILT_INS = enumerateBuiltIns()
const roots = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const calls = (text, path = 'src/a.ts') =>
  builtinCalls(path, text, BUILT_INS).map((c) =>
    c.kind === 'static' ? `${c.line} static ${c.owner}.${c.name}` : `${c.line} method ${c.name}`
  )

/** A temporary repository holding the files, with the command run in it. */
function run(files, ...args) {
  const root = mkdtempSync(join(tmpdir(), 'builtin-calls-'))
  roots.push(root)
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), text)
  }
  const done = checked(
    spawnSync(process.execPath, [SCRIPT, '--root', root, ...args], {
      ...CHILD_LIMITS,
      encoding: 'utf8'
    })
  )
  return { status: done.status, out: done.stdout, err: done.stderr }
}

const exempt = (value) => ({ 'scripts/builtin-calls.exempt.json': JSON.stringify(value) })

describe('what is a finding', () => {
  /** The two finding kinds: a static call on a global and a call of a method name a built-in prototype has are each listed. */
  it('lists a static call on a global and a call of a built-in method name', () => {
    assert.deepEqual(calls('const a = Object.keys(x)\nconst b = xs.map(f)\nJSON.parse(s)'), [
      '1 static Object.keys',
      '2 method map',
      '3 static JSON.parse'
    ])
  })

  /** An optional call and a literal element key ask for the same name as a dot call, so they are listed; a computed key is not seen. */
  it('reads an optional call and a literal element key as the same name', () => {
    assert.deepEqual(calls("xs?.map(f)\nxs['filter'](f)\nxs[key](f)"), [
      '1 method map',
      '2 method filter'
    ])
  })

  /** Wrapping the receiver in parentheses, a type assertion or a non-null assertion does not hide the call. */
  it('reads a call under parentheses, an assertion and a non-null assertion', () => {
    assert.deepEqual(calls('(xs as T[]).map(f);\nxs!.slice(1);\n(Object).keys(x)'), [
      '1 method map',
      '2 method slice',
      '3 static Object.keys'
    ])
  })

  /** A name no built-in has, a plain call and a property read are not calls of a built-in, so nothing is listed. */
  it('does not list a name no built-in prototype has, a plain call or a property read', () => {
    assert.deepEqual(
      calls('service.fetchAll()\nrun()\nconst n = xs.length\nthis.logger.info(x)'),
      []
    )
  })

  /** A call named only inside a type is not run, so it is not listed. */
  it('does not list a call written only in a type', () => {
    assert.deepEqual(
      calls('type T = ReturnType<typeof Object.keys>\ninterface I { map(): void }'),
      []
    )
  })

  /** A lowercase global such as `console` is no static owner, so only a method name it shares with a prototype is listed. */
  it('lists a call through a global that is not capitalised as a method name only', () => {
    assert.deepEqual(calls('console.log(x)\nconsole.toString()'), ['2 method toString'])
  })
})

describe('what Stryker instrumented reads as', () => {
  /** Stryker's instrumented code is read as the original: the mutant side of the switch and the helper calls are skipped, so the sandbox copy lists what the source lists. */
  it('skips the mutant side of a switch and the helper calls', () => {
    const text = [
      'function f(xs) {',
      '  stryCov_9fa48("1");',
      '  return stryMutAct_9fa48("2") ? xs.filter(g) : (stryCov_9fa48("3"), xs.map(g));',
      '}'
    ].join('\n')
    assert.deepEqual(calls(text), ['3 method map'])
  })

  /** The else side of an instrumented `if` holds the original code and is read; the mutant side is not. */
  it('reads the else branch of an instrumented if as the original', () => {
    const text = 'if (stryMutAct_9fa48("1")) { Object.keys(a) } else { Object.values(a) }'
    assert.deepEqual(calls(text), ['1 static Object.values'])
  })

  /** The helper functions Stryker declares in each module are not the module's own code: their bodies list nothing, so instrumenting a library adds no finding and keeps no exemption alive. */
  it('does not list a call inside the helper declarations Stryker adds', () => {
    const text = [
      'function stryNS_9fa48() { return globalThis.__stryker__ ?? Object.create(null) }',
      'function stryCov_9fa48() {',
      '  var ns = stryNS_9fa48()',
      '  function cover() { cover.apply(null, arguments) }',
      '}',
      'function stryMutAct_9fa48(id) { return Object.keys(id) }',
      'export const x = 1'
    ].join('\n')
    assert.deepEqual(calls(text), [])
    assert.deepEqual(calls(`${text}\nxs.map(f)`), ['8 method map'])
  })

  /** Only the functions Stryker declares at the top of a module are skipped, so anything of the library's own that is nested, is a variable, or only starts alike is source and its calls are listed. */
  it('lists a call inside a declaration that is not one of the helpers Stryker adds', () => {
    const own = [
      'function stryCov_user() { return Object.keys(x) }',
      'function stryNS_9fa48x() { return Object.keys(x) }',
      'function mystryCov_9fa48() { return Object.keys(x) }',
      'function stryCov_() { return Object.keys(x) }',
      'const stryMutAct_9fa48 = (o) => Object.keys(o)',
      'function outer() { function stryCov_9fa48() { return Object.keys(x) } }',
      'class A { stryCov_9fa48() { return Object.keys(x) } }'
    ]
    for (const text of own) assert.deepEqual(calls(text), ['1 static Object.keys'], text)
  })

  /** A literal key or an owner Stryker wrapped in its string switch and coverage comma is still the name the original asked for, so the call is listed and not dropped. */
  it('reads a member key and an owner under Stryker switches as the original', () => {
    assert.deepEqual(calls('xs[stryMutAct_9fa48("1") ? "" : (stryCov_9fa48("1"), "map")](f)'), [
      '1 method map'
    ])
    assert.deepEqual(
      calls('(stryCov_9fa48("2"), Object)[stryMutAct_9fa48("3") ? "" : "keys"](x)'),
      ['1 static Object.keys']
    )
    assert.deepEqual(calls('xs[stryMutAct_9fa48("4") ? "" : (stryCov_9fa48("4"), key)](f)'), [])
    // The same shapes written by hand are no instrumentation, so the owner stays what it says.
    assert.deepEqual(calls('(log(), Object).keys(x)'), ['1 method keys'])
    assert.deepEqual(calls('(flag ? other : Object).keys(x)'), ['1 method keys'])
  })
})

describe('exemptions', () => {
  const found = [
    { path: 'src/a.ts', line: 1, kind: 'static', owner: 'Object', name: 'keys' },
    { path: 'src/a.ts', line: 2, kind: 'static', owner: 'Object', name: 'values' },
    { path: 'src/a.ts', line: 3, kind: 'method', name: 'map' },
    { path: 'src/b.ts', line: 1, kind: 'method', name: 'map' }
  ]
  const none = { roots: ['src'], statics: new Map(), methods: new Map() }

  /** With no exemption every call is a finding and nothing is stale. */
  it('lists every call when nothing is exempt', () => {
    const { findings, stale } = judge(found, none)
    assert.equal(findings.length, 4)
    assert.deepEqual(stale, [])
  })

  /** The static grain is the global: one entry clears every call on it. */
  it('exempts a global as a whole, whatever it is called with', () => {
    const { findings } = judge(found, { ...none, statics: new Map([['Object', 'why']]) })
    assert.deepEqual(
      findings.map((f) => f.name),
      ['map', 'map']
    )
  })

  /** The method grain is the name, everywhere without `files` and only in the listed files with them. */
  it('exempts a method name everywhere when no files are given, and only there when they are', () => {
    const everywhere = judge(found, {
      ...none,
      methods: new Map([['map', { reason: 'why', files: undefined }]])
    })
    assert.deepEqual(
      everywhere.findings.map((f) => f.name),
      ['keys', 'values']
    )
    const scoped = judge(found, {
      ...none,
      methods: new Map([['map', { reason: 'why', files: ['src/a.ts'] }]])
    })
    assert.deepEqual(
      scoped.findings.map((f) => `${f.path} ${f.name}`),
      ['src/a.ts keys', 'src/a.ts values', 'src/b.ts map']
    )
  })

  /** A static entry that no call matches is stale, so the list cannot outlive the code. */
  it('lists a global with no call left as stale', () => {
    const { stale } = judge(found, { ...none, statics: new Map([['Reflect', 'why']]) })
    assert.deepEqual(stale, [{ kind: 'static', name: 'Reflect' }])
  })

  /** A method entry that no call matches is stale. */
  it('lists a method name with no call left as stale', () => {
    const { stale } = judge(found, {
      ...none,
      methods: new Map([['flatMap', { reason: 'why', files: undefined }]])
    })
    assert.deepEqual(stale, [{ kind: 'method', name: 'flatMap' }])
  })

  /** A file under `files` that no longer calls the name is stale, though the name is still called elsewhere in the list. */
  it('lists a file under "files" that no longer calls the name as stale', () => {
    const { stale } = judge(found, {
      ...none,
      methods: new Map([['map', { reason: 'why', files: ['src/a.ts', 'src/gone.ts'] }]])
    })
    assert.deepEqual(stale, [{ kind: 'method', name: 'map', file: 'src/gone.ts' }])
  })

  /** A call of the name in a file the entry does not list is a finding and does not keep the entry alive. */
  it('does not read an exemption as used because a call of the same name sits in another file', () => {
    const { stale, findings } = judge(found.slice(3), {
      ...none,
      methods: new Map([['map', { reason: 'why', files: ['src/a.ts'] }]])
    })
    assert.equal(findings.length, 1)
    assert.deepEqual(stale, [{ kind: 'method', name: 'map' }])
  })
})

describe('the exemption file', () => {
  /** A missing exemption file means no exemption, not an error. */
  it('has none when it is missing', () => {
    const loaded = loadExemptions(join(tmpdir(), 'builtin-calls-no-such-file.json'))
    assert.equal(loaded.statics.size + loaded.methods.size, 0)
  })

  /** A reason is required at both grains: an empty, blank, non-string or missing one stops the scan with exit 2. */
  it('refuses an empty or missing reason at each grain', () => {
    for (const value of [
      { static: { Object: '' } },
      { static: { Object: '   ' } },
      { static: { Object: 1 } },
      { methods: { map: {} } },
      { methods: { map: { reason: '' } } },
      { methods: { map: 'why' } }
    ]) {
      const done = run({ 'src/a.ts': 'x', ...exempt(value) })
      assert.equal(done.status, 2, JSON.stringify(value))
      assert.match(done.err, /needs a non-empty reason|must be an object/, JSON.stringify(value))
    }
  })

  /** A malformed `files` or `roots` stops the scan with exit 2 rather than scanning nothing. */
  it('refuses a "files" that is not an array of paths and a "roots" that is empty', () => {
    for (const value of [{ methods: { map: { reason: 'r', files: 'src/a.ts' } } }, { roots: [] }]) {
      const done = run({ 'src/a.ts': 'x', ...exempt(value) })
      assert.equal(done.status, 2, JSON.stringify(value))
    }
  })
})

describe('the command', () => {
  const source = { 'src/a.ts': 'const a = Object.keys(x)\nconst b = xs.map(f)\n' }

  /** The report header names the running Node and the counts, each finding is one line, and the exit status is 0 whatever is found. */
  it('prints the Node version, the counts and each finding, and exits 0', () => {
    const done = run(source)
    assert.equal(done.status, 0)
    const [header, ...rest] = done.out.split('\n')
    assert.equal(
      header,
      `check-builtin-calls: Node ${process.version}, ${BUILT_INS.methods.size} built-in method names, ${BUILT_INS.globals.size} globals, 1 file(s) scanned.`
    )
    assert.ok(rest.includes('src/a.ts:1 static Object.keys'))
    assert.ok(rest.includes('src/a.ts:2 method map'))
    assert.match(
      done.out,
      /2 unlisted call\(s\) of 2 built-in call\(s\): 1 global\(s\) and 1 method name\(s\) to list; 0 stale/
    )
  })

  /** Under `--strict` a listed call or a stale entry exits 1; once everything is exempt it exits 0, and without `--strict` a stale entry only reports. */
  it('exits 1 under --strict while something is listed or stale, and 0 once it is all exempt', () => {
    assert.equal(run(source, '--strict').status, 1)
    const all = {
      ...source,
      ...exempt({ static: { Object: 'r' }, methods: { map: { reason: 'r' } } })
    }
    assert.equal(run(all, '--strict').status, 0)
    const stale = {
      ...all,
      ...exempt({ static: { Object: 'r', JSON: 'r' }, methods: { map: { reason: 'r' } } })
    }
    const done = run(stale, '--strict')
    assert.equal(done.status, 1)
    assert.match(done.out, /stale static exemption: JSON/)
    assert.equal(run(stale).status, 0, 'report-only reports a stale entry and exits 0')
  })

  /** Specs, tests, declarations and `__tests__` directories are not library sources and are not scanned. */
  it('leaves specs, tests, declarations and __tests__ out', () => {
    const done = run({
      'src/a.spec.ts': 'Object.keys(x)',
      'src/a.test.ts': 'Object.keys(x)',
      'src/a.e2e-spec.ts': 'Object.keys(x)',
      'src/a.d.ts': 'declare const x: ReturnType<typeof Object.keys>',
      'src/__tests__/b.ts': 'Object.keys(x)',
      'src/c.ts': 'Object.keys(x)'
    })
    assert.match(done.out, /1 file\(s\) scanned/)
    assert.match(done.out, /src\/c\.ts:1 static Object\.keys/)
  })

  /** `--json` prints the same findings, with the Node version and the counts. */
  it('prints the findings as JSON', () => {
    const done = run(source, '--json')
    const report = JSON.parse(done.out)
    assert.equal(report.node, process.version)
    assert.deepEqual(
      report.findings.map((f) => f.name),
      ['keys', 'map']
    )
    assert.equal(report.counts.methods, BUILT_INS.methods.size)
  })

  /** A scan that cannot run exits 2: a missing root, an unknown argument, a flag without its value. */
  it('exits 2 when a root is missing and when the arguments are wrong', () => {
    assert.equal(run({ 'lib/a.ts': 'x' }).status, 2)
    assert.equal(run(source, '--bogus').status, 2)
    assert.equal(run(source, '--root').status, 2)
  })

  /** A running major that differs from the pin warns and never fails; the same major prints no warning. */
  it('warns, and still exits 0 under --strict, when the running major is not the pinned one', () => {
    const major = Number(process.versions.node.split('.')[0])
    const clean = { 'src/a.ts': 'const a = 1\n' }
    const other = run({ ...clean, '.nvmrc': `${major + 1}\n` }, '--strict')
    assert.equal(other.status, 0)
    assert.match(
      other.out,
      new RegExp(`warning: Node ${major} is running but \\.nvmrc pins ${major + 1}`)
    )
    const same = run({ ...clean, '.nvmrc': `v${major}.1.0\n` }, '--strict')
    assert.doesNotMatch(same.out, /warning/)
  })
})

describe('the pinned Node', () => {
  /** The pin comes from `.nvmrc` first, then `engines.node`, and is absent when neither exists. */
  it('reads .nvmrc first and engines.node otherwise', () => {
    const base = mkdtempSync(join(tmpdir(), 'builtin-calls-pin-'))
    roots.push(base)
    assert.equal(pinnedNode(base), undefined)
    writeFileSync(join(base, 'package.json'), JSON.stringify({ engines: { node: '>=22.12' } }))
    assert.deepEqual(pinnedNode(base), { major: 22, from: 'engines.node' })
    writeFileSync(join(base, '.nvmrc'), 'v20.11.0\n')
    assert.deepEqual(pinnedNode(base), { major: 20, from: '.nvmrc' })
  })
})
