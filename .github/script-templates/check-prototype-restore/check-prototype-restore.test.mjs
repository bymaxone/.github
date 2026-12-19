/**
 * @fileoverview Tests of the prototype-restore report: the plants it lists in a spec, the restores that clear
 * one, what it leaves alone, and the command run on a throwaway source tree.
 * @layer scripts
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { prototypeRestores } from './check-prototype-restore.mjs'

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

const SCRIPT = fileURLToPath(new URL('./check-prototype-restore.mjs', import.meta.url))
const roots = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** The lines the report names for a spec whose text is `text`, line 1 being its first line. */
const found = (text) => prototypeRestores('a.spec.ts', text).map((f) => f.line)

/** A temporary directory holding the files, with the command run in it. */
function run(files, ...args) {
  const root = mkdtempSync(join(tmpdir(), 'prototype-restore-'))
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

describe('a plant on a prototype', () => {
  /** The planted breach: nothing in the spec puts any of these back, so each is listed. */
  it('is listed when nothing restores it', () => {
    assert.deepEqual(found("it('a', () => {\n  Object.prototype.polluted = 1\n})"), [2])
    assert.deepEqual(
      found("it('a', () => {\n  Foo.prototype['x'] = 1\n  Array.prototype.at ??= f\n})"),
      [2, 3]
    )
    assert.deepEqual(
      found("it('a', () => {\n  Object.defineProperty(Object.prototype, 'x', { value: 1 })\n})"),
      [2]
    )
    assert.deepEqual(found("it('a', () => {\n  Reflect.set(Foo.prototype, 'x', 1)\n})"), [2])
    assert.deepEqual(found("it('a', () => {\n  Object.assign(Object.prototype, { x: 1 })\n})"), [2])
  })

  /** The exemption: a restore in an after hook of the block, or in a `finally` of the `try` holding the plant, clears it. */
  it('is not listed when an after hook or a finally restores it', () => {
    const hook =
      "describe('d', () => {\n  afterEach(() => {\n    delete Object.prototype.polluted\n  })\n  it('a', () => {\n    Object.prototype.polluted = 1\n  })\n})"
    assert.deepEqual(found(hook), [])
    const guarded =
      "it('a', () => {\n  try {\n    Object.prototype.polluted = 1\n  } finally {\n    delete Object.prototype.polluted\n  }\n})"
    assert.deepEqual(found(guarded), [])
    const hooked =
      "afterAll(() => {\n  Foo.prototype.x = saved\n})\nit('a', () => {\n  Foo.prototype.x = 1\n})"
    assert.deepEqual(found(hooked), [])
  })

  /** The usual helper shape plants first and guards the run after it: the `finally` of a `try` that follows in the same block restores. */
  it('is not listed when a try that follows it has a finally that restores it', () => {
    const after =
      'function w(run) {\n  Object.prototype.x = 1\n  try {\n    return run()\n  } finally {\n    delete Object.prototype.x\n  }\n}'
    assert.deepEqual(found(after), [])
    const before =
      'function w(run) {\n  try {\n    run()\n  } finally {\n    delete Object.prototype.x\n  }\n  Object.prototype.x = 1\n}'
    assert.deepEqual(found(before), [7])
  })

  /** `Reflect.deleteProperty` removes a plant as `delete` does, so it restores. */
  it('is not listed when Reflect.deleteProperty restores it in a finally', () => {
    const text =
      "it('a', () => {\n  try {\n    Object.prototype.x = 1\n  } finally {\n    Reflect.deleteProperty(Object.prototype, 'x')\n  }\n})"
    assert.deepEqual(found(text), [])
  })

  /** A restore of another prototype or another property is not this plant's restore. */
  it('is still listed when the restore names another prototype or property', () => {
    const other =
      "afterEach(() => {\n  delete Array.prototype.x\n})\nit('a', () => {\n  Object.prototype.x = 1\n})"
    assert.deepEqual(found(other), [5])
    const property =
      "afterEach(() => {\n  delete Object.prototype.y\n})\nit('a', () => {\n  Object.prototype.x = 1\n})"
    assert.deepEqual(found(property), [5])
  })

  /** An index written as a number is a property that is written out, so a restore of another index does not clear it. */
  it('is still listed when the restore names another numeric index', () => {
    const text = 'afterEach(() => {\n  delete Array.prototype[2]\n})\nArray.prototype[1] = 1'
    assert.deepEqual(found(text), [4])
    assert.deepEqual(
      found('afterEach(() => {\n  delete Array.prototype[1]\n})\nArray.prototype[1] = 1'),
      []
    )
  })

  /** A member call whose receiver is named like an inherited `Object.prototype` method (`hasOwnProperty.call`, `toString.call`) is an ordinary call and must not stop the scan. */
  it('does not stop on a call through a name inherited from Object.prototype', () => {
    const text =
      "const { hasOwnProperty } = Object.prototype\nhasOwnProperty.call(o, 'x')\ntoString.call(1)\nconstructor.call(1)"
    assert.deepEqual(found(text), [])
  })

  /** A `finally` around where a test is registered runs before the test does, so it restores nothing the test plants; the same holds for a `try` that follows the registration. */
  it('is still listed when the try only surrounds or follows the registration of the test', () => {
    const around =
      "try {\n  it('a', () => {\n    Object.prototype.x = 1\n  })\n} finally {\n  delete Object.prototype.x\n}"
    assert.deepEqual(found(around), [3])
    const after =
      "it('a', () => {\n  Object.prototype.x = 1\n})\ntry {\n  it('b', () => {})\n} finally {\n  delete Object.prototype.x\n}"
    assert.deepEqual(found(after), [2])
  })

  /** A callback that is not a test registration may run inside the `try` that follows it, so that `finally` still restores what the callback plants. */
  it('is not listed when a plain callback plants and the test restores it in a finally', () => {
    const text =
      "it('a', async () => {\n  const spy = mock(() => {\n    Object.prototype.x = 1\n  })\n  try {\n    await run()\n  } finally {\n    delete Object.prototype.x\n  }\n})"
    assert.deepEqual(found(text), [])
  })

  /** A `test.step` callback runs inside the test that awaits it, so the `finally` around the step restores what the step plants; a tagged `it.each` template is still a registration. */
  it('treats test.step as part of the running test and a tagged it.each as a registration', () => {
    const step =
      "test('a', async () => {\n  try {\n    await test.step('s', () => {\n      Object.prototype.x = 1\n    })\n  } finally {\n    delete Object.prototype.x\n  }\n})"
    assert.deepEqual(found(step), [])
    const tagged =
      "try {\n  it.each`a`('x', () => {\n    Object.prototype.x = 1\n  })\n} finally {\n  delete Object.prototype.x\n}"
    assert.deepEqual(found(tagged), [3])
  })

  /** One table of call chains: a registration runs its callback after the code around it, so a `try/finally` that wraps it restores nothing; a chain with an unknown or computed word is an ordinary call, and the `finally` around it still counts. */
  it('reads a call chain as a registration only when every word is a registrar or a modifier', () => {
    const wrap = (head) =>
      `try {\n  ${head}() => {\n    Object.prototype.x = 1\n  })\n} finally {\n  delete Object.prototype.x\n}`
    const registrations = [
      "it('a', ",
      "it.only('a', ",
      "it.skip('a', ",
      "it['only']('a', ",
      "it.each([1])('a', ",
      "describe.each([1])('a', ",
      "test.describe('a', ",
      "test.describe.serial('a', ",
      'test.beforeEach(',
      "test.fixme('a', ",
      "it.skipIf(false)('a', ",
      "it.runIf(true)('a', ",
      "it.for([1])('a', ",
      "test.fail('a', ",
      "test.slow('a', ",
      "it.concurrent.skipIf(false)('a', ",
      'beforeAll('
    ]
    for (const head of registrations) assert.deepEqual(found(wrap(head)), [3], head)
    const inline = [
      "test.step('s', ",
      "test.info('s', ",
      "it.custom('a', ",
      "it[name]('a', ",
      'mock('
    ]
    for (const head of inline) assert.deepEqual(found(wrap(head)), [], head)
  })

  /** A suite callback holds its hooks, so a hook outside the function that holds the plant still restores it. */
  it('is not listed when a hook of the suite callback restores a plant made in a test', () => {
    const text =
      "describe('d', () => {\n  afterEach(() => {\n    delete Object.prototype.x\n  })\n  it('a', () => {\n    Object.prototype.x = 1\n  })\n})"
    assert.deepEqual(found(text), [])
  })

  /** A restore that sits in the `try` body, or before the plant, does not run when the test fails. */
  it('is still listed when the restore is in the try body and not in a finally', () => {
    const body =
      "it('a', () => {\n  try {\n    Object.prototype.x = 1\n    delete Object.prototype.x\n  } catch {}\n})"
    assert.deepEqual(found(body), [3])
  })

  /** The restore itself is a write on the prototype and must never be reported as a plant. */
  it('does not report the restore as a plant', () => {
    const text =
      "afterEach(() => {\n  Object.prototype.x = saved\n  Object.defineProperty(Foo.prototype, 'y', d)\n})"
    assert.deepEqual(found(text), [])
  })

  /** Reads, a write on an ordinary object, and a `delete` alone are not plants. */
  it('leaves reads, other objects and a bare delete alone', () => {
    assert.deepEqual(found("it('a', () => {\n  const v = Object.prototype.x\n  obj.x = 1\n})"), [])
    assert.deepEqual(found("it('a', () => {\n  delete Object.prototype.x\n})"), [])
    assert.deepEqual(found("it('a', () => {\n  Object.defineProperty(obj, 'x', d)\n})"), [])
  })
})

describe('the command', () => {
  /** Specs under src and test are read and shipped sources are not; the report is per plant and the exit is 0. */
  it('reports the specs under src and test and exits 0', () => {
    const plant = "it('a', () => {\n  Object.prototype.x = 1\n})\n"
    const result = run({
      'src/a.spec.ts': plant,
      'test/b.ts': plant,
      'src/shipped.ts': 'Object.prototype.x = 1\n'
    })
    assert.equal(result.status, 0)
    assert.match(result.stdout, /^src\/a\.spec\.ts:2 prototype-restore: /m)
    assert.match(result.stdout, /^test\/b\.ts:2 prototype-restore: /m)
    assert.doesNotMatch(result.stdout, /shipped/)
  })

  /** `--json` prints the findings as one object. */
  it('prints json with --json', () => {
    const result = run(
      { 'src/a.spec.ts': "it('a', () => {\n  Object.prototype.x = 1\n})\n" },
      '--json'
    )
    const { findings } = JSON.parse(result.stdout)
    assert.equal(findings.length, 1)
    assert.equal(findings[0].rule, 'prototype-restore')
  })

  /** A root with no src and no test directory cannot be scanned: exit 2. */
  it('exits 2 when there is nothing to scan', () => {
    assert.equal(run({ 'README.md': 'x' }).status, 2)
  })
})
