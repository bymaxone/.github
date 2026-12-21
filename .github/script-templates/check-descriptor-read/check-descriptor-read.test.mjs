/**
 * @fileoverview Tests of the descriptor-read report: the reads it lists off a `getOwnPropertyDescriptor`
 * result, the own-field tests that clear a read, what it leaves alone, and the command run on a
 * throwaway source tree.
 * @layer scripts
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { descriptorReads } from './check-descriptor-read.mjs'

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

const SCRIPT = fileURLToPath(new URL('./check-descriptor-read.mjs', import.meta.url))
const roots = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** The reports for a function `f` whose body is `body`, as `line 'field'`, line 1 being the first line of it. */
const found = (body, before = '') =>
  descriptorReads('g.ts', `${before}\nexport function f(o: object, k: string) {\n${body}\n}\n`).map(
    (f) => `${f.line - before.split('\n').length - 1} ${f.detail.split(' ')[0]}`
  )

/** A temporary directory holding the files, with the command run in it. */
function run(files, ...args) {
  const root = mkdtempSync(join(tmpdir(), 'descriptor-read-'))
  roots.push(root)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, dirname(path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return checked(
    spawnSync(process.execPath, [SCRIPT, '--root', root, ...args], {
      ...CHILD_LIMITS,
      encoding: 'utf8'
    })
  )
}

describe('a read of value, get or set', () => {
  /** A read off the call itself has no variable to test first, so every spelling of it (optional chain, non-null, cast, bracket, through globalThis) is listed. */
  it('is listed when it is taken straight off the call', () => {
    assert.deepEqual(found('return Object.getOwnPropertyDescriptor(o, k)?.value'), ["1 'value'"])
    assert.deepEqual(found('return Reflect.getOwnPropertyDescriptor(o, k)!.get'), ["1 'get'"])
    assert.deepEqual(
      found('return (Object.getOwnPropertyDescriptor(o, k) as { set?: unknown }).set'),
      ["1 'set'"]
    )
    assert.deepEqual(found("return globalThis.Object.getOwnPropertyDescriptor(o, k)?.['value']"), [
      "1 'value'"
    ])
  })

  /** A `const` or `let` that holds the result carries the descriptor to its reads, which are listed unless tested. */
  it('is listed when it is taken off a variable that holds the result', () => {
    const lines = ['const d = Object.getOwnPropertyDescriptor(o, k)', 'return d?.value ?? d?.get']
    assert.deepEqual(found(lines.join('\n')), ["2 'value'", "2 'get'"])
    assert.deepEqual(found("let d = Reflect.getOwnPropertyDescriptor(o, k)\nreturn d!['set']"), [
      "2 'set'"
    ])
  })

  /** Destructuring `value`, `get` or `set` reads them as a property access does, so each is listed, from the call or from the variable, with or without a fallback. */
  it('is listed when it is destructured from the call or from the variable', () => {
    assert.deepEqual(
      found('const { value, writable } = Object.getOwnPropertyDescriptor(o, k) ?? {}'),
      ["1 'value'"]
    )
    assert.deepEqual(
      found('const { get: read } = Object.getOwnPropertyDescriptor(o, k)!\nreturn read'),
      ["1 'get'"]
    )
    assert.deepEqual(
      found(
        'const d = Object.getOwnPropertyDescriptor(o, k)!\nconst { value, set } = d\nreturn [value, set]'
      ),
      ["2 'value'", "2 'set'"]
    )
  })

  /** A library captures the built-in at load, so a name bound to either built-in or destructured out of `Object` or `Reflect` is a descriptor call too. */
  it('is listed when the call is reached through a captured name', () => {
    const before = [
      'const descriptorOf = Object.getOwnPropertyDescriptor',
      'const { getOwnPropertyDescriptor: reflectDescriptor } = Reflect'
    ].join('\n')
    assert.deepEqual(found('return descriptorOf(o, k)?.value', before), ["1 'value'"])
    assert.deepEqual(found('const d = reflectDescriptor(o, k)\nreturn d?.get', before), ["2 'get'"])
  })

  /** A read at module level runs at load, where capturing happens, so the finding says so and a read inside a function does not. */
  it('says when it is read at module level, where it runs at load', () => {
    const [finding] = descriptorReads(
      'g.ts',
      "const GET = Reflect.getOwnPropertyDescriptor(Array.prototype, 'length')?.get\n"
    )
    assert.equal(finding.rule, 'descriptor-read')
    assert.match(finding.detail, /\(module level, runs at load\)$/)
    assert.doesNotMatch(
      descriptorReads(
        'g.ts',
        'export const f = () => Object.getOwnPropertyDescriptor({}, "a")?.value'
      )[0].detail,
      /module level/
    )
  })
})

describe('an own-field test of the field on the variable, in the same function', () => {
  /** The descriptor owning the field, tested with `Object.hasOwn` or `hasOwnProperty.call` in the same function, is what makes the read safe. */
  it('clears the read', () => {
    const own = ['Object.hasOwn(d, "value")', 'Object.prototype.hasOwnProperty.call(d, "value")']
    for (const test of own) {
      const body = `const d = Object.getOwnPropertyDescriptor(o, k)\nreturn d !== undefined && ${test} ? d.value : undefined`
      assert.deepEqual(found(body), [], test)
    }
  })

  /** A library captures `hasOwn` at load, as a constant, a destructuring or an uncurried `hasOwnProperty`, and a call of that name is the same test. */
  it('clears the read through a captured hasOwn, however it was captured', () => {
    const captures = [
      'const hasOwn = Object.hasOwn',
      'const { hasOwn } = Object',
      'const own = uncurryThis(Object.prototype.hasOwnProperty)',
      'const own = Function.prototype.call.bind(Object.prototype.hasOwnProperty)'
    ]
    for (const capture of captures) {
      const name = capture.includes('const own') ? 'own' : 'hasOwn'
      const body = `const d = Object.getOwnPropertyDescriptor(o, k)\nreturn d !== undefined && ${name}(d, 'value') ? d.value : undefined`
      assert.deepEqual(found(body, capture), [], capture)
    }
  })

  /** A capture bound to another receiver asks about that receiver, not about the descriptor passed, so it is no own-field test. */
  it('does not clear a read through a hasOwnProperty bound to another receiver', () => {
    const before = 'const d0 = {}\nconst own = Object.prototype.hasOwnProperty.bind(d0)'
    const body =
      "const d = Object.getOwnPropertyDescriptor(o, k)\nreturn own(d, 'value') ? d?.value : 0"
    assert.deepEqual(found(body, before), ["2 'value'"])
  })

  /** A wrapper that only returns a function never runs the test, so its truthy result clears nothing; a function nested in a wrapper is not the wrapper's own test. */
  it('does not clear a read through a wrapper that returns a function holding the test', () => {
    const body =
      "const d = Object.getOwnPropertyDescriptor(o, k)\nreturn own(d, 'value') ? d?.value : 0"
    for (const capture of [
      'const own = (x: object, key: string) => () => Object.hasOwn(x, key)',
      'const own = (x: object, key: string) => { const t = () => Object.hasOwn(x, key); return t }'
    ])
      assert.deepEqual(found(body, capture), ["2 'value'"], capture)
  })

  /** `.call` hands the object over as the receiver of an unbound `hasOwnProperty` and as the first argument after the receiver for `hasOwn` and a wrapper. */
  it('reads the object of a captured test through `.call` by its calling convention', () => {
    const read = (call) =>
      `const d = Object.getOwnPropertyDescriptor(o, k)\nreturn ${call} ? d?.value : 0`
    for (const [capture, call] of [
      ['const own = Object.hasOwn', "own.call(null, d, 'value')"],
      [
        'const own = (x: object, key: string) => Object.hasOwn(x, key)',
        "own.call(null, d, 'value')"
      ],
      ['const own = Object.prototype.hasOwnProperty', "own.call(d, 'value')"]
    ])
      assert.deepEqual(found(read(call), capture), [], call)
    for (const [capture, call] of [
      ['const own = Object.hasOwn', "own.call(d, 'value')"],
      ['const own = (x: object, key: string) => Object.hasOwn(x, key)', "own.call(d, 'value')"],
      ['const own = Object.prototype.hasOwnProperty', "own.call(null, d, 'value')"]
    ])
      assert.deepEqual(found(read(call), capture), ["2 'value'"], call)
  })

  /** An alias of a captured test is the same test with the same calling convention, however long the chain and whether it is called, called through `.call` or bound. */
  it('follows a chain of aliases of a captured own-field test', () => {
    const read = (call) =>
      `const d = Object.getOwnPropertyDescriptor(o, k)\nreturn ${call} ? d?.value : 0`
    const direct = "own(d, 'value')"
    const viaReceiver = "own.call(d, 'value')"
    const viaFunction = "own.call(null, d, 'value')"
    for (const [capture, call] of [
      ['const hop = Object.prototype.hasOwnProperty\nconst own = hop', viaReceiver],
      [
        'const a = Object.prototype.hasOwnProperty\nconst b = a\nconst own = (b as object)',
        viaReceiver
      ],
      ['const h = Object.hasOwn\nconst own = h', direct],
      ['const h = Object.hasOwn\nconst own = h', viaFunction],
      ['const a = Object.hasOwn\nconst b = a\nconst own = b!', viaFunction],
      ['const w = (x: object, key: string) => Object.hasOwn(x, key)\nconst own = w', direct],
      ['const h = Object.hasOwn\nconst own = h.bind(null)', direct]
    ])
      assert.deepEqual(found(read(call), capture), [], `${capture} ${call}`)
    for (const [capture, call] of [
      ['const hop = Object.prototype.hasOwnProperty\nconst own = hop', viaFunction],
      ['const h = Object.hasOwn\nconst own = h', viaReceiver],
      ['const hop = Object.prototype.hasOwnProperty\nconst own = hop.bind(o)', direct],
      ['const other = (x: object) => x\nconst own = other', direct]
    ])
      assert.deepEqual(found(read(call), capture), ["2 'value'"], `${capture} ${call}`)
  })

  /** A wrapper is an own-field test when what it calls is one, by any alias and either calling convention, and a bare `hasOwnProperty` called directly has no object to ask about. */
  it('classifies a wrapper by what it calls, through the same calling convention', () => {
    const body =
      "const d = Object.getOwnPropertyDescriptor(o, k)\nreturn own(d, 'value') ? d?.value : 0"
    const alias = 'const h = Object.hasOwn\nconst hop = Object.prototype.hasOwnProperty\n'
    for (const capture of [
      `${alias}const own = (x: object, key: string) => h(x, key)`,
      `${alias}const own = (x: object, key: string) => Object.hasOwn.call(null, x, key)`,
      `${alias}const own = (x: object, key: string) => hop.call(x, key)`,
      `${alias}const w = (x: object, key: string) => Object.hasOwn(x, key)\nconst own = (x: object, key: string) => w(x, key)`
    ])
      assert.deepEqual(found(body, capture), [], capture)
    for (const capture of [
      'const own = (x: object, key: string) => Object.hasOwn.call(x, key)',
      'const own = Object.prototype.hasOwnProperty'
    ])
      assert.deepEqual(found(body, capture), ["2 'value'"], capture)
  })

  /** A bound function is an own-field test only when the bound function is one; what is bound as its receiver or as a function matters only for `call.bind`, which turns a receiver-style test into a first-argument one. */
  it('classifies a bound function by what is bound, and by the argument only for call.bind', () => {
    const body =
      "const d = Object.getOwnPropertyDescriptor(o, k)\nreturn own(d, 'value') ? d?.value : 0"
    const alias = 'const h = Object.hasOwn\nconst hop = Object.prototype.hasOwnProperty\n'
    for (const capture of [
      `${alias}const own = Function.prototype.call.bind(Object.prototype.hasOwnProperty)`,
      `${alias}const own = Function.prototype.call.bind(hop)`,
      `${alias}const own = Object.hasOwn.bind(Object.prototype.hasOwnProperty)`,
      `${alias}const own = h.bind(null)`
    ])
      assert.deepEqual(found(body, capture), [], capture)
    for (const capture of [
      'const own = Object.prototype.hasOwnProperty.bind(Object.hasOwn)',
      `${alias}const own = Object.prototype.hasOwnProperty.bind(h)`,
      'const own = Object.prototype.hasOwnProperty.bind((x: object, key: string) => Object.hasOwn(x, key))',
      'const own = Function.prototype.call.bind(Object.hasOwn)'
    ])
      assert.deepEqual(found(body, capture), ["2 'value'"], capture)
  })

  /** A property name written as `'value'` or `['value']` is as static as `value`, in a destructuring of a descriptor and in a destructuring that captures a built-in; one computed at run time is not known and reports nothing. */
  it('reads a quoted or computed literal property name in a destructuring like an identifier', () => {
    const head = 'const d = Object.getOwnPropertyDescriptor(o, k)!\n'
    assert.deepEqual(found(`${head}const { ['value']: v } = d\nreturn v`), ["2 'value'"])
    assert.deepEqual(found(`${head}const { [('value')]: v } = d\nreturn v`), ["2 'value'"])
    assert.deepEqual(found(`${head}const { 'value': v } = d\nreturn v`), ["2 'value'"])
    assert.deepEqual(found(`${head}const { [k]: v } = d\nreturn v`), [])
    assert.deepEqual(found(`${head}const { ['other']: v } = d\nreturn v`), [])
    for (const capture of [
      "const { 'getOwnPropertyDescriptor': descriptorOf } = Object",
      "const { ['getOwnPropertyDescriptor']: descriptorOf } = Object"
    ])
      assert.deepEqual(found('return descriptorOf(o, k)?.value', capture), ["1 'value'"], capture)
    const guarded = `${head}return own(d, 'value') ? d.value : 0`
    for (const capture of [
      "const { 'hasOwn': own } = Object",
      "const { ['hasOwn']: own } = Object"
    ])
      assert.deepEqual(found(guarded, capture), [], capture)
    assert.deepEqual(found(guarded, "const { 'keys': own } = Object"), ["2 'value'"])
  })

  /** A field picked out of a descriptor reads it whether the pattern declares a variable, assigns to existing ones or is a parameter with the descriptor as its default; a field that is not a descriptor field, a name computed at run time and a rest pick nothing, and a test before the pick clears it. */
  it('reports a field picked by a destructuring assignment or a parameter default', () => {
    const head = 'const d = Object.getOwnPropertyDescriptor(o, k)!\n'
    for (const pick of [
      'let value\n;({ value } = d)',
      'let v\n;({ value: v } = d)',
      "let v\n;({ 'value': v } = d)",
      "let v\n;({ ['value']: v } = d)",
      'let v\n;({ value: v = 1 } = d)'
    ])
      assert.deepEqual(found(`${head}${pick}`), ["3 'value'"], pick)
    for (const pick of ['({ value } = d) => value', '({ value: v } = d) => v'])
      assert.deepEqual(found(`${head}const g = ${pick}`), ["2 'value'"], pick)
    for (const pick of [
      'let v\n;({ other: v } = d)',
      'let v\n;({ [k]: v } = d)',
      'let r\n;({ ...r } = d)',
      'const g = ({ value }: PropertyDescriptor) => value'
    ])
      assert.deepEqual(found(`${head}${pick}`), [], pick)
    assert.deepEqual(found(`${head}let value\nif (Object.hasOwn(d, 'value')) ({ value } = d)`), [])
  })

  /** A descriptor member that is the target of a write, in a plain assignment, a destructuring pattern, a spread or a for-of head, is not a read, while a read in the value of the same statement, in a default, in a call or in a compound assignment still is, and a pick from the descriptor is reported once. */
  it('does not count a descriptor member written through a pattern as a read', () => {
    const head = 'const d = Object.getOwnPropertyDescriptor(o, k)!\nlet x: any\n'
    for (const write of [
      '[d.value] = [1]',
      '({ a: [d.value] } = x)',
      '[...d.value] = x',
      'for (d.value of x) {}',
      'd.value = 1',
      'g({ a: d.value = 1 })',
      'x = [d.value = 1]',
      '({ a: d.value = 1 } = x)'
    ])
      assert.deepEqual(found(`${head}${write}`), [], write)
    assert.deepEqual(found(`${head};({ value: d.value } = d)`), ["3 'value'"])
    for (const read of [
      'x = { a: d.value }',
      'x = [...d.value]',
      'x = g(d.value)',
      'd.value += 1',
      ';({ a: x = d.value } = y)'
    ])
      assert.deepEqual(found(`${head}${read}`), ["3 'value'"], read)
  })

  /** Only the uncurrying helpers of a hardened library return an own-field test, and only for an unbound `hasOwnProperty`; any other call may return anything, so what it is given clears nothing. */
  it('takes the result of a call as an own-field test only for an uncurrying helper', () => {
    const body =
      "const d = Object.getOwnPropertyDescriptor(o, k)\nreturn own(d, 'value') ? d?.value : 0"
    const hop = 'Object.prototype.hasOwnProperty'
    for (const capture of [
      `const own = uncurryThis(${hop})`,
      `const own = callBind(${hop})`,
      `const own = primordials.uncurryThis(${hop})`
    ])
      assert.deepEqual(found(body, capture), [], capture)
    for (const capture of [
      'const defer = (fn: any) => (a: any, b: any) => () => fn(a, b)\nconst own = defer(Object.hasOwn)',
      `const own = wrap(${hop})`,
      'const own = uncurryThis(Object.hasOwn)',
      `const own = uncurryThis(${hop}, 1)`
    ])
      assert.deepEqual(found(body, capture), ["2 'value'"], capture)
  })

  /** `delete d.value` removes the field and reads nothing, so it needs no own-field test; a read beside it still does. */
  it('does not report a delete of a descriptor field as a read', () => {
    const head = 'const d = Object.getOwnPropertyDescriptor(o, k)!\n'
    assert.deepEqual(found(`${head}delete d.value`), [])
    assert.deepEqual(found(`${head}delete d['value']`), [])
    assert.deepEqual(found(`${head}delete d.value\nreturn d.value`), ["3 'value'"])
  })

  /** A generator returns an iterator and an async function a promise, so a captured wrapper of either runs no test at its call and clears nothing, whether called directly or through a bind. */
  it('does not take a generator or an async wrapper as an own-field test', () => {
    const body =
      "const d = Object.getOwnPropertyDescriptor(o, k)\nreturn own(d, 'value') ? d?.value : 0"
    for (const capture of [
      'const own = function* (a, b) { return Object.hasOwn(a, b) }',
      'const own = async function (a, b) { return Object.hasOwn(a, b) }',
      'const own = async (a, b) => Object.hasOwn(a, b)',
      'const own = async function* (a, b) { return Object.hasOwn(a, b) }',
      'const own = (function* (a, b) { return Object.hasOwn(a, b) }).bind(null)'
    ])
      assert.deepEqual(found(body, capture), ["2 'value'"], capture)
    for (const capture of [
      'const own = function (a, b) { return Object.hasOwn(a, b) }',
      'const own = (a, b) => Object.hasOwn(a, b)'
    ])
      assert.deepEqual(found(body, capture), [], capture)
  })

  /** Only `Function.prototype.call` turns a receiver into an argument, so a `call` of another object, or a bare one, makes the bound function no own-field test. */
  it('takes call.bind as turning the receiver into an argument only for Function.prototype.call', () => {
    const body =
      "const d = Object.getOwnPropertyDescriptor(o, k)\nreturn own(d, 'value') ? d?.value : 0"
    const hop = 'Object.prototype.hasOwnProperty'
    for (const capture of [
      `const own = Function.prototype.call.bind(${hop})`,
      `const own = (Function.prototype.call as Function).bind(${hop})`
    ])
      assert.deepEqual(found(body, capture), [], capture)
    for (const capture of [
      `const call = { call: () => false }\nconst own = call.call.bind(${hop})`,
      `const own = x.call.bind(${hop})`,
      `const own = call.bind(${hop})`,
      `const own = Foo.prototype.call.bind(${hop})`
    ])
      assert.deepEqual(found(body, capture), ["2 'value'"], capture)
  })

  /** `hasOwn` ignores its receiver, so binding it to any receiver is still an own-field test; only a bound `hasOwnProperty` asks about the receiver. */
  it('clears the read through a hasOwn bound to any receiver', () => {
    const body =
      "const d = Object.getOwnPropertyDescriptor(o, k)\nreturn own(d, 'value') ? d?.value : 0"
    for (const capture of [
      'const own = Object.hasOwn.bind(Object)',
      'const own = Object.hasOwn.bind(null)',
      'const own = hasOwn.bind(undefined)',
      'const own = (x: object, key: string) => Object.hasOwn(x, key)',
      'const own = function (x: object, key: string) { return Object.prototype.hasOwnProperty.call(x, key) }',
      'const own = (x: object, key: string) => Object.hasOwn(x!, (key as string))',
      'const own = (x: object, key: string) => Object.hasOwn((x as object), key)'
    ])
      assert.deepEqual(found(body, capture), [], capture)
    for (const capture of [
      'const own = Object.prototype.hasOwnProperty.bind(o)',
      'const own = hasOwnProperty.bind(o)',
      'const own = ({}).hasOwnProperty.bind(o)',
      'const own = Object.hasOwn.bind(null, o)',
      'const own = (key: string) => Object.hasOwn(o, key)',
      'const own = (x: object, key: string) => Object.hasOwn(o, key)',
      "const own = (x: object, key: string) => Object.hasOwn(x, 'enumerable')",
      'const own = (x: object, key: string) => Object.hasOwn(x, x as string)'
    ])
      assert.deepEqual(found(body, capture), ["2 'value'"], capture)
  })

  /** A test of `value` says nothing of `get`, and a test of one descriptor says nothing of another. */
  it('clears only the field it names, and only on that variable', () => {
    const head =
      'const d = Object.getOwnPropertyDescriptor(o, k)\nconst e = Object.getOwnPropertyDescriptor(o, k)\n'
    assert.deepEqual(found(`${head}return Object.hasOwn(d, 'value') ? [d.value, d.get] : 0`), [
      "3 'get'"
    ])
    assert.deepEqual(found(`${head}return Object.hasOwn(d, 'value') ? e.value : 0`), ["3 'value'"])
  })

  /** A test inside a nested function does not guard a read outside it, so the read is still listed. */
  it('does not clear a read from another function', () => {
    const body = [
      'const d = Object.getOwnPropertyDescriptor(o, k)',
      "const own = () => Object.hasOwn(d, 'value')",
      'return own() ? d.value : undefined'
    ].join('\n')
    assert.deepEqual(found(body), ["3 'value'"])
  })

  /** `in` walks the prototype chain, `d.hasOwnProperty` is itself looked up on the descriptor, and a comparison reads the field: none is an own-field test. */
  it('is not an `in` test, a prototype lookup of hasOwnProperty, or a comparison', () => {
    const head = 'const d = Object.getOwnPropertyDescriptor(o, k)\n'
    assert.deepEqual(found(`${head}return d !== undefined && 'value' in d ? d.value : 0`), [
      "2 'value'"
    ])
    assert.deepEqual(found(`${head}return d?.hasOwnProperty('value') ? d.value : 0`), ["2 'value'"])
    assert.deepEqual(found(`${head}return d?.value === undefined ? 0 : 1`), ["2 'value'"])
  })
})

describe('what it leaves alone', () => {
  /** Only the three fields the engine reads through the prototype for an accessor are listed; `enumerable` and `writable` are not. */
  it('does not list a field other than value, get and set', () => {
    assert.deepEqual(found('return Object.getOwnPropertyDescriptor(o, k)?.enumerable'), [])
    assert.deepEqual(
      found('const d = Object.getOwnPropertyDescriptor(o, k)\nreturn d?.writable'),
      []
    )
  })

  /** An object literal, another property named `value` and `getOwnPropertyDescriptors` (a map of descriptors) are not a descriptor call. */
  it('does not list a value that is no descriptor', () => {
    assert.deepEqual(
      found('const d = { value: 1 }\nreturn d.value + (o as { get: number }).get'),
      []
    )
    assert.deepEqual(found('return Object.getOwnPropertyDescriptors(o).value'), [])
  })

  /** Assigning a field does not read it. */
  it('does not list a write to a field', () => {
    assert.deepEqual(found('const d = Object.getOwnPropertyDescriptor(o, k)!\nd.value = 1'), [])
  })

  /** A method of the same name on another object is not the built-in, so its result is not followed. */
  it('does not list a descriptor that was never read through a name it knows', () => {
    assert.deepEqual(found('return other.getOwnPropertyDescriptor(o, k)?.value'), [])
  })
})

describe('the command', () => {
  const FILES = {
    'src/a.ts': 'export const f = (o: object) => Object.getOwnPropertyDescriptor(o, "a")?.value\n',
    'src/a.spec.ts':
      'export const g = (o: object) => Object.getOwnPropertyDescriptor(o, "a")?.value\n',
    'src/b.d.ts': 'export declare const h: number\n',
    'src/__tests__/c.ts':
      'export const i = (o: object) => Object.getOwnPropertyDescriptor(o, "a")?.value\n',
    'src/node_modules/x/index.ts':
      'export const j = (o: object) => Object.getOwnPropertyDescriptor(o, "a")?.value\n'
  }

  /** The command scans `src/` without specs, tests, declaration files or `node_modules`, prints `path:line rule: detail` for each finding and exits 0. */
  it('reads shipped sources only, prints one line per finding and exits 0', () => {
    const result = run(FILES)
    assert.equal(result.status, 0)
    assert.match(
      result.stdout,
      /^src\/a\.ts:1 descriptor-read: 'value' read straight off the call/m
    )
    assert.equal(result.stdout.match(/descriptor-read/g).length, 1)
    assert.match(result.stdout, /1 descriptor read\(s\) without an own-field test\./)
  })

  /** `--json` prints the findings as data and nothing else. */
  it('prints the findings as JSON with --json', () => {
    const { findings } = JSON.parse(run(FILES, '--json').stdout)
    assert.deepEqual(
      findings.map((f) => [f.path, f.line, f.rule]),
      [['src/a.ts', 1, 'descriptor-read']]
    )
  })

  /** A clean tree reports zero findings and exits 0. */
  it('exits 0 on a tree with nothing to report', () => {
    const result = run({ 'src/a.ts': 'export const a = 1\n' })
    assert.equal(result.status, 0)
    assert.match(result.stdout, /^0 descriptor read\(s\)/m)
  })

  /** A root with no `src` is a scan that cannot run, which must not read as a clean one. */
  it('exits 2 when the root has no src directory', () => {
    const result = run({ 'lib/a.ts': 'export const a = 1\n' })
    assert.equal(result.status, 2)
    assert.match(result.stderr, /There is no src directory/)
  })
})
