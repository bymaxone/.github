/**
 * @fileoverview Tests of the guard-shape report: what it lists in the code that runs when the guard
 * checks, what it leaves to load time, the key-count and jest-key rules, code Stryker instrumented,
 * and the command run on a throwaway source tree.
 * @layer scripts
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { guardShape } from './check-guard-shape.mjs'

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

const SCRIPT = fileURLToPath(new URL('./check-guard-shape.mjs', import.meta.url))
const roots = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** The captures a clean guard takes at load, so only the line a case adds is reported. */
const CAPTURES = [
  'const ROOT = Object.prototype',
  'const namesOf = Object.getOwnPropertyNames',
  'const symbolsOf = Object.getOwnPropertySymbols',
  'const descriptorOf = Object.getOwnPropertyDescriptor',
  "const JEST = Symbol.for('$$jest-protect-from-deletion')",
  'const same = Object.is',
  'const protects = (d: PropertyDescriptor | undefined): boolean => d?.enumerable === false'
].join('\n')

/** The findings for a guard whose entry `check` has `body`, as `line rule: detail`. */
const found = (body, options = {}) =>
  guardShape(
    'g.ts',
    `${CAPTURES}\nexport function check(): number {\n${body}\n}\n`,
    options
  ).findings.map((f) => `${f.line - 8} ${f.rule}: ${f.detail}`)

/** A temporary directory holding the files, with the command run in it. */
function run(files, ...args) {
  const root = mkdtempSync(join(tmpdir(), 'guard-shape-'))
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

describe('the code that runs when the guard checks', () => {
  /** A guard that only calls its captures, walks by index and reads the descriptor's own flag is clean. */
  it('passes a guard made only of captures and indexed loops', () => {
    const body = [
      '  const names = namesOf(ROOT)',
      '  let count = 0',
      '  for (let at = 0; at < names.length; at += 1) count += 1',
      '  const symbols = symbolsOf(ROOT)',
      '  for (let at = 0; at < symbols.length; at += 1) {',
      '    const d = descriptorOf(ROOT, symbols[at] as symbol)',
      '    if (!same(symbols[at], JEST) || d?.enumerable !== false) count += 1',
      '  }',
      '  return count === undefined ? NaN : count'
    ].join('\n')
    assert.deepEqual(found(body), [])
  })

  /** Every member call looks its method up at the call, `fn.call(x)` included, so each is listed. */
  it('lists each member call', () => {
    const body = [
      '  const a = namesOf(ROOT).filter(Boolean)',
      "  const b = descriptorOf['call'](null, ROOT, 'x')",
      '  const c = new ROOT.constructor()',
      '  return same.call(null, a, b) ? 1 : (c as number)'
    ].join('\n')
    assert.deepEqual(found(body), [
      '1 member-call: namesOf(ROOT).filter',
      '1 global-read: Boolean',
      "2 member-call: descriptorOf['call']",
      '3 member-call: ROOT.constructor',
      '4 member-call: same.call'
    ])
  })

  /** A name the module never declares is a global, read when the check runs; types and property names are not. */
  it('lists a global read by name and skips types, names and the values that are not looked up', () => {
    const body = [
      '  const g = globalThis as unknown as Record<string, number>',
      '  const o: Map<string, number> | undefined = undefined',
      '  const p = { Object: 1, value: arguments.length }',
      '  if (ROOT instanceof Error) throw new TypeError()',
      '  return g.x + p.Object + (o === undefined ? Infinity : 0)'
    ].join('\n')
    assert.deepEqual(found(body), [
      '1 global-read: globalThis',
      '4 global-read: Error',
      '4 global-read: TypeError'
    ])
  })

  /** Each shape that calls an iterator's `next` or enumerates keys live is listed by its syntax. */
  it('lists every loop or copy that is not indexed', () => {
    const body = [
      '  const names = namesOf(ROOT)',
      '  for (const n of names) void n',
      '  for (const k in ROOT) void k',
      '  const copy = [...names]',
      '  const flat = { ...ROOT }',
      '  const [first] = names',
      '  let second',
      '  ;[second] = names',
      '  return copy.length + (first ? 1 : 0) + (second ? 1 : 0) + (flat ? 1 : 0)',
      '}',
      'export async function later(list: AsyncIterable<number>): Promise<void> {',
      '  for await (const x of list) void x'
    ].join('\n')
    assert.deepEqual(found(body), [
      '2 iteration: for...of',
      '3 iteration: for...in',
      '4 iteration: spread',
      '5 iteration: object spread',
      '6 iteration: array destructuring',
      '8 iteration: array destructuring',
      '12 iteration: for await...of'
    ])
  })

  /** Object rest copies the live enumerable keys as `{ ...ROOT }` does, in every place a pattern can stand. */
  it('lists object rest in a declaration, a parameter, a nested pattern and an assignment', () => {
    const body = [
      '  const { ...copy } = ROOT',
      '  const { a, ...rest } = ROOT',
      '  const { inner: { ...deep } } = { inner: ROOT }',
      '  let assigned',
      '  ;({ ...assigned } = ROOT)',
      '  const pick = ({ ...param }: object): number => Object.keys(param).length',
      '  return Object.keys(copy).length + Object.keys(rest).length + Object.keys(deep).length + (a ? 1 : 0)',
      '}',
      'export function declared({ b, ...others }: Record<string, number>): number {',
      '  return b + others.length'
    ].join('\n')
    const lines = found(body).filter((l) => l.includes('iteration'))
    assert.deepEqual(lines, [
      '1 iteration: object rest',
      '2 iteration: object rest',
      '3 iteration: object rest',
      '5 iteration: object spread',
      '6 iteration: object rest',
      '9 iteration: object rest'
    ])
  })

  /** A destructuring pattern with no rest, and an array rest, are not object rest. */
  it('does not list a pattern that picks named keys', () => {
    const body = ['  const { a, b: c } = { a: 1, b: 2 }', '  return a + c'].join('\n')
    assert.deepEqual(
      found(body).filter((l) => l.includes('object rest')),
      []
    )
  })

  /** A helper the entry calls by name runs when the guard checks, at any depth; one only load calls does not. */
  it('follows the functions an entry reaches, and leaves load-time code alone', () => {
    const source = [
      CAPTURES,
      'const LOADED = namesOf(ROOT).map((n) => n.length)',
      'function atLoad(): number { return Object.keys(ROOT).length }',
      'const ALSO = atLoad()',
      'function deep(): number { return Reflect.ownKeys(ROOT).length }',
      'const middle = (): number => deep()',
      'export function check(): number { return middle() + LOADED.length + ALSO }'
    ].join('\n')
    const lines = guardShape('g.ts', source).findings.map((f) => `${f.line} ${f.rule}: ${f.detail}`)
    assert.deepEqual(lines, ['11 member-call: Reflect.ownKeys', '11 global-read: Reflect'])
  })

  /** `entries` replaces the exported functions: an exported helper only load calls stops being read. */
  it('reads only the configured entries when they are given', () => {
    const source = [
      CAPTURES,
      'export function loadHelper(): number { return Object.keys(ROOT).length }',
      'export function check(): number { return namesOf(ROOT).length }'
    ].join('\n')
    const all = guardShape('g.ts', source).findings.length
    const { findings, entries } = guardShape('g.ts', source, { entries: ['check', 'missing'] })
    assert.equal(all, 2)
    assert.deepEqual(findings, [])
    assert.deepEqual(entries, ['check'])
  })
})

describe('the guard as a whole', () => {
  /** A count that lists only string keys, or only symbol keys, misses the other kind of plant. */
  it('lists a missing string or symbol key listing, and accepts Reflect.ownKeys or a reflective capture', () => {
    const rules = (source) =>
      guardShape('g.ts', source).findings.map((f) => `${f.rule}: ${f.detail.split(':')[0]}`)
    assert.deepEqual(
      rules('const a = Object.getOwnPropertyNames\nexport function c() { return a }'),
      ['key-count: no Object.getOwnPropertySymbols or Reflect.ownKeys']
    )
    assert.deepEqual(rules('const a = Object.keys\nexport function c() { return a }'), [
      'key-count: no Object.getOwnPropertyNames or Reflect.ownKeys',
      'key-count: no Object.getOwnPropertySymbols or Reflect.ownKeys'
    ])
    assert.deepEqual(rules('const a = Reflect.ownKeys\nexport function c() { return a }'), [])
    assert.deepEqual(
      rules(
        "const g = Reflect.get\nconst a = g(Object, 'getOwnPropertyNames')\nconst b = g(Object, 'getOwnPropertySymbols')\nexport function c() { return a ?? b }"
      ),
      []
    )
  })

  /** A method captured by destructuring counts as read, renamed or not, in a declaration or an assignment. */
  it('accepts a key listing captured by destructuring, and only from the object that owns it', () => {
    const rules = (source) =>
      guardShape('g.ts', source).findings.map((f) => `${f.rule}: ${f.detail.split(':')[0]}`)
    const body = 'export function c() { return 0 }'
    const both = [
      `const { ownKeys } = Reflect\n${body}`,
      `const { ownKeys: keysOf } = Reflect\n${body}`,
      `const { getOwnPropertyNames, getOwnPropertySymbols } = Object\n${body}`,
      `const { getOwnPropertyNames: n, getOwnPropertySymbols: s } = Object\n${body}`,
      `let ownKeys\n;({ ownKeys } = Reflect)\n${body}`,
      `let k\n;({ ownKeys: k } = Reflect)\n${body}`,
      `const { 'ownKeys': k } = Reflect\n${body}`,
      `const { ['ownKeys']: k } = Reflect\n${body}`,
      `let k\n;({ 'ownKeys': k } = Reflect)\n${body}`
    ]
    for (const source of both) assert.deepEqual(rules(source), [], source)
    assert.deepEqual(rules(`const { getOwnPropertyNames } = Object\n${body}`), [
      'key-count: no Object.getOwnPropertySymbols or Reflect.ownKeys'
    ])
    // Another object's method of that name, or a method that is not a key listing, counts for nothing.
    assert.deepEqual(rules(`const { ownKeys } = other\n${body}`), [
      'key-count: no Object.getOwnPropertyNames or Reflect.ownKeys',
      'key-count: no Object.getOwnPropertySymbols or Reflect.ownKeys'
    ])
    // A parameter default reads `Reflect` when the guard checks, which is its own finding; the count is met.
    const param = 'export function c({ ownKeys } = Reflect) { return ownKeys }'
    assert.deepEqual(
      guardShape('g.ts', param).findings.filter((f) => f.rule === 'key-count'),
      []
    )
    // A computed key that is not a literal is unknown, so it counts for nothing.
    assert.deepEqual(
      rules(`const n = ['own', 'Keys'].join('')\nconst { [n]: k } = Reflect\n${body}`),
      [
        'key-count: no Object.getOwnPropertyNames or Reflect.ownKeys',
        'key-count: no Object.getOwnPropertySymbols or Reflect.ownKeys'
      ]
    )
    assert.deepEqual(rules(`const { keys } = Object\n${body}`), [
      'key-count: no Object.getOwnPropertyNames or Reflect.ownKeys',
      'key-count: no Object.getOwnPropertySymbols or Reflect.ownKeys'
    ])
  })

  /** The jest key is exempt by identity: its text anywhere but in the call that makes the symbol is listed. */
  it('lists the jest key read as text, and an exemption that never reads `enumerable`', () => {
    const lines = (source) =>
      guardShape('g.ts', source).findings.map((f) => `${f.rule}: ${f.detail}`)
    const keys = 'const a = Reflect.ownKeys\n'
    assert.deepEqual(
      lines(
        `${keys}export function c(s: symbol) { return s.description === '$$jest-protect-from-deletion' }`
      ),
      ['jest-key: read as text, not as the symbol `Symbol.for` returns for it']
    )
    assert.deepEqual(
      lines(
        `${keys}const J = Symbol.for('$$jest-protect-from-deletion')\nexport function c(s: symbol) { return s === J }`
      ),
      ['jest-key: exempt with no read of `enumerable`, so it is exempt even when enumerable']
    )
    assert.deepEqual(
      lines(
        `${keys}const f = Symbol.for\nconst J = f('$$jest-protect-from-deletion')\nexport function c(s: symbol, d: { enumerable?: boolean }) { return s === J && d.enumerable === false }`
      ),
      []
    )
  })

  /** The scope that decides a capture is the module's own, so the configured path's spelling cannot change it. */
  it('resolves names by scope however the module path is written', () => {
    const lines = (path, source) =>
      guardShape(
        path,
        `const a = Reflect.ownKeys\n${source}\nexport function c(d: PropertyDescriptor) { return a && d.enumerable }`
      ).findings.map((f) => `${f.rule}: ${f.detail}`)
    const text = ['jest-key: read as text, not as the symbol `Symbol.for` returns for it']
    const capture =
      "const registered = Symbol.for\nconst J = registered('$$jest-protect-from-deletion')"
    const local =
      "const Symbol = { for: (s: string) => s }\nconst J = Symbol.for('$$jest-protect-from-deletion')"
    for (const path of ['g.ts', './g.ts', 'src//g.ts', 'a/../g.ts', '/abs/src/g.ts', './g.tsx']) {
      assert.deepEqual(lines(path, capture), [], path)
      assert.deepEqual(lines(path, local), text, path)
    }
  })

  /** Only the call that makes the symbol takes the key by identity; any other call reads its text. */
  it('accepts the jest key only as the argument of `Symbol.for`, however it is reached', () => {
    const lines = (source) =>
      guardShape(
        'g.ts',
        `const a = Reflect.ownKeys\n${source}\nexport function c(d: PropertyDescriptor) { return a && d.enumerable }`
      ).findings.map((f) => `${f.rule}: ${f.detail}`)
    const text = ['jest-key: read as text, not as the symbol `Symbol.for` returns for it']
    assert.deepEqual(
      lines("const log = (s: string) => s\nconst J = log('$$jest-protect-from-deletion')"),
      text
    )
    assert.deepEqual(lines("const J = Symbol.keyFor('$$jest-protect-from-deletion')"), text)
    assert.deepEqual(
      lines(
        "const f = Symbol.for\nexport function x() { const f = (s: string) => s; return f('$$jest-protect-from-deletion') }"
      ),
      text
    )
    assert.deepEqual(lines("let f = Symbol.for\nconst J = f('$$jest-protect-from-deletion')"), text)
    assert.deepEqual(
      lines(
        "const Symbol = { for: (s: string) => s }\nconst J = Symbol.for('$$jest-protect-from-deletion')"
      ),
      text
    )
    assert.deepEqual(
      lines(
        "function x(Symbol: { for(s: string): string }) { return Symbol['for']('$$jest-protect-from-deletion') }"
      ),
      text
    )
    assert.deepEqual(lines("const J = Symbol.for('$$jest-protect-from-deletion')"), [])
    assert.deepEqual(
      lines(
        "const f = Symbol.for\nconst J = f('$$jest-protect-from-deletion')\nexport function x() { const f = 1; return f }"
      ),
      []
    )
    assert.deepEqual(lines("const J = Symbol['for']('$$jest-protect-from-deletion')"), [])
    assert.deepEqual(lines("const f = Symbol.for\nconst J = f('$$jest-protect-from-deletion')"), [])
    assert.deepEqual(
      lines(
        "const get = Reflect.get\nconst f = get(Symbol, 'for') as (key: string) => symbol\nconst J = f('$$jest-protect-from-deletion')"
      ),
      []
    )
  })
})

describe('code Stryker instrumented', () => {
  /** The mutant side of a switch and Stryker's helpers are not the library's code, so none is listed. */
  it('reads the original side of each switch and skips the helpers', () => {
    const source = [
      'function stryNS_9fa48() { return globalThis.__stryker__ ?? Object.create(null) }',
      'function stryCov_9fa48(...ids: string[]) { stryNS_9fa48().cov = ids }',
      'function stryMutAct_9fa48(id: string) { return stryNS_9fa48().active === id }',
      CAPTURES,
      'export function check(): number {',
      '  if (stryMutAct_9fa48("0")) { for (const n of namesOf(ROOT)) void n; return 0 } else {',
      '    stryCov_9fa48("0")',
      '    return stryMutAct_9fa48("1") ? [...namesOf(ROOT)].length : (stryCov_9fa48("1"), namesOf(ROOT).length)',
      '  }',
      '}'
    ].join('\n')
    assert.deepEqual(guardShape('g.ts', source).findings, [])
  })

  /** Stryker wraps the jest key's text in a switch; the original side is still the argument of `Symbol.for`. */
  it('reads the jest key inside a string-literal switch as the original argument', () => {
    const source = [
      'function stryCov_9fa48(...ids: string[]) { return ids }',
      'function stryMutAct_9fa48(id: string) { return id === "" }',
      'const keys = Reflect.ownKeys',
      'const J = Symbol.for(stryMutAct_9fa48("3") ? "" : (stryCov_9fa48("3"), \'$$jest-protect-from-deletion\'))',
      'export function check(d: PropertyDescriptor) { return keys && J && d.enumerable }'
    ].join('\n')
    assert.deepEqual(guardShape('g.ts', source).findings, [])
  })
})

describe('the command', () => {
  /** It prints each finding and a total, and exits 0 whatever it found. */
  it('reports and exits 0, as text or as JSON', () => {
    const files = {
      'scripts/guard-shape.json': JSON.stringify({ guard: 'src/g.ts' }),
      'src/g.ts': `${CAPTURES}\nexport function check(): number { return Object.keys(ROOT).length }\n`
    }
    const text = run(files)
    assert.equal(text.status, 0, text.stderr)
    assert.match(text.stdout, /^src\/g\.ts:8 member-call: Object\.keys$/m)
    assert.match(text.stdout, /^src\/g\.ts:8 global-read: Object$/m)
    assert.match(text.stdout, /2 finding\(s\) in the guard's shape\./)
    const json = run(files, '--json')
    assert.equal(json.status, 0, json.stderr)
    assert.equal(JSON.parse(json.stdout).findings.length, 2)
  })

  /** Modules listed together are one guard; an entry no module has is stale. */
  it('judges several modules as one guard and reports a stale entry', () => {
    const result = run(
      {
        'cfg.json': JSON.stringify({ guard: ['src/a.ts', 'src/b.ts'], entries: ['check', 'gone'] }),
        'src/a.ts': 'const n = Object.getOwnPropertyNames\nexport function check() { return n }\n',
        'src/b.ts': 'const s = Object.getOwnPropertySymbols\nexport function other() { return s }\n'
      },
      'cfg.json',
      '--json'
    )
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout).findings, [
      {
        path: 'cfg.json',
        line: 1,
        rule: 'stale-entry',
        detail: 'gone is no function of a guard module'
      }
    ])
  })

  /** With entries configured, a helper an entry imports from another listed module runs at check time too. */
  it('follows an import from one listed module into another', () => {
    const result = run(
      {
        'cfg.json': JSON.stringify({ guard: ['src/a.ts', 'src/b.ts'], entries: ['check'] }),
        'src/a.ts':
          "import { helper } from './b.js'\nconst n = Reflect.ownKeys\nexport function check() { return n && helper() }\n",
        'src/b.ts':
          'const ROOT = Object.prototype\nexport function helper() { return deeper() }\nfunction deeper() { return Object.keys(ROOT) }\nexport function unused() { return Object.keys(ROOT) }\n'
      },
      'cfg.json',
      '--json'
    )
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(
      JSON.parse(result.stdout).findings.map((f) => `${f.path}:${f.line} ${f.rule}: ${f.detail}`),
      ['src/b.ts:3 member-call: Object.keys', 'src/b.ts:3 global-read: Object']
    )
  })

  /** An import names what the other module exports, which may be a local function under another name. */
  it('follows an import of a function the other module exports under an alias', () => {
    const result = run(
      {
        'cfg.json': JSON.stringify({ guard: ['src/a.ts', 'src/b.ts'], entries: ['check'] }),
        'src/a.ts':
          "import { aliased } from './b.js'\nconst n = Reflect.ownKeys\nexport function check() { return n && aliased() }\n",
        'src/b.ts':
          'const ROOT = Object.prototype\nfunction helper() { return Object.keys(ROOT) }\nfunction aliased() { return 0 }\nexport { helper as aliased }\n'
      },
      'cfg.json',
      '--json'
    )
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(
      JSON.parse(result.stdout).findings.map((f) => `${f.path}:${f.line} ${f.rule}: ${f.detail}`),
      ['src/b.ts:2 member-call: Object.keys', 'src/b.ts:2 global-read: Object']
    )
  })

  const READS = 'const ROOT = Object.prototype\n'
  const CHECKS = (imported, call) =>
    `${imported}\nconst n = Reflect.ownKeys\nexport function check() { return n && ${call}() }\n`
  const KEYS_AT_2 = (path) => [
    `${path}:2 member-call: Object.keys`,
    `${path}:2 global-read: Object`
  ]
  const REACHED = [
    {
      shape: 'a default export of a local function',
      a: CHECKS("import helper from './b.js'", 'helper'),
      b: `${READS}function local() { return Object.keys(ROOT) }\nfunction helper() { return 0 }\nexport default local\n`,
      expected: KEYS_AT_2('src/b.ts')
    },
    {
      shape: 'a default-exported function declaration',
      a: CHECKS("import helper from './b.js'", 'helper'),
      b: `${READS}export default function local() { return Object.keys(ROOT) }\n`,
      expected: KEYS_AT_2('src/b.ts')
    },
    {
      shape: 'an anonymous default-exported function',
      a: CHECKS("import helper from './b.js'", 'helper'),
      b: `${READS}export default function () { return Object.keys(ROOT) }\n`,
      expected: KEYS_AT_2('src/b.ts')
    },
    {
      shape: 'a default-exported arrow function',
      a: CHECKS("import helper from './b.js'", 'helper'),
      b: `${READS}export default () => Object.keys(ROOT)\n`,
      expected: KEYS_AT_2('src/b.ts')
    },
    {
      shape: 'an exported arrow function',
      a: CHECKS("import { helper } from './b.js'", 'helper'),
      b: `${READS}export const helper = () => Object.keys(ROOT)\n`,
      expected: KEYS_AT_2('src/b.ts')
    },
    {
      shape: 'a named import of the default export',
      a: CHECKS("import { default as helper } from './b.js'", 'helper'),
      b: `${READS}function local() { return Object.keys(ROOT) }\nexport default local\n`,
      expected: KEYS_AT_2('src/b.ts')
    },
    {
      shape: 'a re-export from another listed module',
      a: CHECKS("import { helper } from './b.js'", 'helper'),
      b: "function helper() { return 0 }\nexport { helper } from './c.js'\n",
      c: `${READS}export function helper() { return Object.keys(ROOT) }\n`,
      expected: KEYS_AT_2('src/c.ts')
    },
    {
      shape: 'an aliased re-export from another listed module',
      a: CHECKS("import { aliased } from './b.js'", 'aliased'),
      b: "export { helper as aliased } from './c.js'\n",
      c: `${READS}export function helper() { return Object.keys(ROOT) }\n`,
      expected: KEYS_AT_2('src/c.ts')
    },
    {
      shape: 'a re-export of another module’s default',
      a: CHECKS("import { helper } from './b.js'", 'helper'),
      b: "export { default as helper } from './c.js'\n",
      c: `${READS}export default function () { return Object.keys(ROOT) }\n`,
      expected: KEYS_AT_2('src/c.ts')
    },
    {
      shape: 'an `export *` from another listed module',
      a: CHECKS("import { helper } from './b.js'", 'helper'),
      b: "export * from './c.js'\n",
      c: `${READS}export function helper() { return Object.keys(ROOT) }\n`,
      expected: KEYS_AT_2('src/c.ts')
    },
    {
      shape: 'an `export *` beside a same-named local function the module does not export',
      a: CHECKS("import { helper } from './b.js'", 'helper'),
      b: "function helper() { return 0 }\nexport * from './c.js'\n",
      c: `${READS}export function helper() { return Object.keys(ROOT) }\n`,
      expected: KEYS_AT_2('src/c.ts')
    },
    {
      shape: 'a default export of an imported function',
      a: CHECKS("import helper from './b.js'", 'helper'),
      b: "import { helper } from './c.js'\nexport default helper\n",
      c: `${READS}export function helper() { return Object.keys(ROOT) }\n`,
      expected: KEYS_AT_2('src/c.ts')
    },
    {
      shape: 'a named export of an imported function',
      a: CHECKS("import { aliased } from './b.js'", 'aliased'),
      b: "import { helper } from './c.js'\nexport { helper as aliased }\n",
      c: `${READS}export function helper() { return Object.keys(ROOT) }\n`,
      expected: KEYS_AT_2('src/c.ts')
    },
    {
      shape: 'a function the module exports itself, which an `export *` does not override',
      a: CHECKS("import { helper } from './b.js'", 'helper'),
      b: "export function helper() { return 0 }\nexport * from './c.js'\n",
      c: `${READS}export function helper() { return Object.keys(ROOT) }\n`,
      expected: []
    }
  ]
  for (const { shape, a, b, c, expected } of REACHED) {
    /** An import names what the other module exports, however that module came to export it. */
    it(`follows an import of ${shape}`, () => {
      const modules = { 'src/a.ts': a, 'src/b.ts': b, ...(c ? { 'src/c.ts': c } : {}) }
      const result = run(
        {
          'cfg.json': JSON.stringify({
            guard: Object.keys(modules),
            entries: ['check']
          }),
          ...modules
        },
        'cfg.json',
        '--json'
      )
      assert.equal(result.status, 0, result.stderr)
      assert.deepEqual(
        JSON.parse(result.stdout).findings.map((f) => `${f.path}:${f.line} ${f.rule}: ${f.detail}`),
        expected
      )
    })
  }

  /** Without configured entries, a function exported as the default runs when the guard checks. */
  it('counts a default export of a local function as an entry', () => {
    const result = run(
      {
        'cfg.json': JSON.stringify({ guard: 'src/a.ts' }),
        'src/a.ts': `${READS}function local() { return Object.keys(ROOT) }\nexport default local\n`
      },
      'cfg.json',
      '--json'
    )
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(
      JSON.parse(result.stdout)
        .findings.filter((f) => f.rule !== 'key-count')
        .map((f) => `${f.path}:${f.line} ${f.rule}: ${f.detail}`),
      KEYS_AT_2('src/a.ts')
    )
  })

  /** A scan that cannot run says why and exits 2, so it never reads as a clean guard. */
  it('exits 2 on a configuration it cannot use', () => {
    assert.equal(run({}).status, 2)
    const bad = run({ 'scripts/guard-shape.json': '{"guard": 1}' })
    assert.equal(bad.status, 2)
    assert.match(bad.stderr, /"guard" must name the guard module/)
    assert.equal(run({ 'scripts/guard-shape.json': '{"guard": "src/none.ts"}' }).status, 2)
  })
})
