#!/usr/bin/env node
/**
 * @fileoverview Lists where a spec plants something on a prototype and nothing restores it. Report-only:
 * it prints what it finds and exits 0.
 * @layer scripts
 *
 * A spec that assigns to `Object.prototype.polluted` or to `Array.prototype.at` and does not put it
 * back leaves the plant in place for every later test in the same worker, so a later test passes or
 * fails because of it. A plant is restored when the spec puts it back in a place that runs whether or
 * not the test passed: a `finally` block of the `try` holding the plant or of a `try` that follows it in the same block, or an `afterEach`, `afterAll` or
 * `after` hook of the block holding it (or of a block around that one).
 *
 * It lists, as `prototype-restore`, in the specs under `src/` and `test/`:
 *
 *   - an assignment (`=` or a compound one) to a member of a `.prototype`: `Object.prototype.x = 1`,
 *     `Foo.prototype['x'] = 1`, `Array.prototype.at ??= fn`;
 *   - `Object.defineProperty`, `Object.defineProperties`, `Object.assign`, `Reflect.defineProperty` or
 *     `Reflect.set` called with a `.prototype` as its first argument;
 *
 * unless it is restored. A statement counts as the restore of a plant when it sits in a `finally` block or
 * an after hook of that scope, names the same prototype, and is an assignment, a `delete` or `Reflect.deleteProperty`, or one of the
 * calls above on it. It names the same property when both write the property out; when either does not (a key
 * held in a variable, `defineProperties`, `assign`) the prototype alone is compared. A statement in such a
 * place is a restore and is never a plant itself. A `try` counts only where the plant runs when the `try` does: a `try` around the
 * registration of a test (`it`, `test`, `describe`, a hook, with the modifiers `only`, `skip`, `each`, `serial` and the like) is not read as the
 * restore of a plant made in the callback, since its `finally` has run before the test starts; a hook around it still is.
 *
 * Usage: node scripts/check-prototype-restore.mjs [--root <dir>] [--json]
 *
 * `--json` prints `{ "findings": [{ path, line, rule, detail }] }` instead of lines. The exit status is
 * 0 whatever is found, and 2 when the scan cannot run (no `src` or `test` directory under the root).
 *
 * Known limits: names are matched as text, not resolved, so `Object` or `Reflect` shadowed by a variable
 * is read as the global. A restore counts when it is anywhere in the hook or the `finally` block, even
 * when it is conditional or unreachable; whether it puts the right value back is not proved. A plant made
 * through `Object.setPrototypeOf`, `__proto__`, a spy (`jest.spyOn`, `vi.stubGlobal`), a destructuring
 * target, a replaced `.prototype` itself or an alias of the prototype held in a variable is not a plant
 * here, and a `delete` is a restore but never a plant. A restore that a helper function performs is not seen, nor is a hook handed a function by name (`afterEach(restoreAll)`):
 * only the statements written in the hook or the `finally` block are. Restoration through a mock library's
 * own reset (`jest.restoreAllMocks`) is not seen. A call chain is a registration only when every word after the
 * registrar is a known modifier or registrar, so a runner's registration word that is not in the list is read as
 * an ordinary call, and a `try` around them still counts as a restore; a function passed to `it.each(...)` itself is read as a
 * registered callback.
 */

import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import ts from 'typescript'

/** TypeScript, and not a declaration file. */
const SOURCE = /\.tsx?$/
const DECLARATION = /\.d\.[cm]?ts$/

/** Specs, and the directories that only hold them. */
const SPEC = /\.(?:spec|test|e2e-spec)\.tsx?$|(?:^|\/)(?:__tests__|test)\//

/** The hooks that run after a test whether or not it passed. */
const AFTER_HOOKS = new Set(['afterEach', 'afterAll', 'after'])

/** The calls that define or set a property of their first argument, by the object that holds them. */
const WRITERS = new Map([
  ['Object', new Set(['defineProperty', 'defineProperties', 'assign'])],
  ['Reflect', new Set(['defineProperty', 'set'])]
])

/** The writers that name the property they write as their second argument. */
const KEYED = new Set(['defineProperty', 'set'])

/** The expression without the wrappers that leave its value alone. */
function unwrap(node) {
  const wraps =
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isTypeAssertionExpression(node)
  return wraps ? unwrap(node.expression) : node
}

/** The text of a string or numeric literal, or undefined for anything else. */
function literalText(node) {
  const target = unwrap(node)
  return ts.isStringLiteralLike(target) || ts.isNumericLiteral(target) ? target.text : undefined
}

/** The property a member access names when it is written out (`.x`, `['x']`), or undefined. */
function memberKey(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  return ts.isElementAccessExpression(node) ? literalText(node.argumentExpression) : undefined
}

/** Whether the expression is a `.prototype` of something: `Object.prototype`, `Foo.prototype`, `a.b['prototype']`. */
function isPrototype(node) {
  const target = unwrap(node)
  return (
    (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) &&
    memberKey(target) === 'prototype'
  )
}

/** The source text of an expression without whitespace and wrappers, so two spellings of one prototype compare equal. */
const textOf = (node, sf) => unwrap(node).getText(sf).replace(/\s+/g, '')

/** The name of the function a call names, whether `afterEach(...)` or `test.afterEach(...)`. */
function calleeName(call) {
  const callee = unwrap(call.expression)
  if (ts.isIdentifier(callee)) return callee.text
  return ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined
}

/** What the node writes on a prototype, as `{ object, key, target, kind }`, or undefined when it writes none. `kind` is `delete` for a delete and `write` for the rest. */
function writeOf(node, sf) {
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  ) {
    const left = unwrap(node.left)
    if (
      (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left)) &&
      isPrototype(left.expression)
    ) {
      return {
        object: textOf(left.expression, sf),
        key: memberKey(left),
        target: textOf(left, sf),
        kind: 'write'
      }
    }
    return undefined
  }
  if (ts.isDeleteExpression(node)) {
    const operand = unwrap(node.expression)
    if (
      (ts.isPropertyAccessExpression(operand) || ts.isElementAccessExpression(operand)) &&
      isPrototype(operand.expression)
    ) {
      return {
        object: textOf(operand.expression, sf),
        key: memberKey(operand),
        target: textOf(operand, sf),
        kind: 'delete'
      }
    }
    return undefined
  }
  if (ts.isCallExpression(node)) {
    const callee = unwrap(node.expression)
    if (
      ts.isPropertyAccessExpression(callee) &&
      unwrap(callee.expression).getText(sf) === 'Reflect' &&
      callee.name.text === 'deleteProperty' &&
      node.arguments.length > 0 &&
      isPrototype(node.arguments[0])
    ) {
      const object = textOf(node.arguments[0], sf)
      const key = node.arguments.length > 1 ? literalText(node.arguments[1]) : undefined
      return {
        object,
        key,
        target: key === undefined ? object : `${object}.${key}`,
        kind: 'delete'
      }
    }
    if (
      ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(unwrap(callee.expression)) &&
      WRITERS.get(unwrap(callee.expression).text)?.has(callee.name.text) &&
      node.arguments.length > 0 &&
      isPrototype(node.arguments[0])
    ) {
      const object = textOf(node.arguments[0], sf)
      const key =
        KEYED.has(callee.name.text) && node.arguments.length > 1
          ? literalText(node.arguments[1])
          : undefined
      return { object, key, target: key === undefined ? object : `${object}.${key}`, kind: 'write' }
    }
  }
  return undefined
}

/** Whether a restore of `plant` sits anywhere under `root`. */
function restoresUnder(root, plant, sf) {
  let found = false
  const visit = (node) => {
    if (found) return
    const write = writeOf(node, sf)
    if (
      write !== undefined &&
      write.object === plant.object &&
      (write.key === undefined || plant.key === undefined || write.key === plant.key)
    ) {
      found = true
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(root)
  return found
}

/** Whether the node is a function passed to an after hook. */
function isAfterHookBody(node) {
  return (
    (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
    ts.isCallExpression(node.parent) &&
    node.parent.arguments.includes(node) &&
    AFTER_HOOKS.has(calleeName(node.parent))
  )
}

/** Whether the node sits in a place that runs after a test, so that what it writes is a restore: a `finally` block or an after hook. */
function inRestoringPlace(node) {
  for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (ts.isTryStatement(parent) && parent.finallyBlock === child) return true
    if (isAfterHookBody(parent)) return true
  }
  return false
}

/** The after hooks written directly in a block or a file, as the functions they run. */
function hookBodies(scope) {
  const statements = ts.isBlock(scope) || ts.isSourceFile(scope) ? scope.statements : []
  const bodies = []
  for (const statement of statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue
    if (!AFTER_HOOKS.has(calleeName(statement.expression))) continue
    for (const argument of statement.expression.arguments)
      if (ts.isArrowFunction(argument) || ts.isFunctionExpression(argument)) bodies.push(argument)
  }
  return bodies
}

/** Whether a `try` statement written after the plant in the same block has a `finally` that restores it. */
function followedByRestoringTry(plant, child, scope, sf) {
  const statements = ts.isBlock(scope) || ts.isSourceFile(scope) ? scope.statements : []
  const index = statements.indexOf(child)
  return (
    index !== -1 &&
    statements
      .slice(index + 1)
      .some(
        (statement) =>
          ts.isTryStatement(statement) &&
          statement.finallyBlock !== undefined &&
          restoresUnder(statement.finallyBlock, plant, sf)
      )
  )
}

/** The functions a test runner calls later than the code that registers them. */
const REGISTRARS = new Set([
  'it',
  'test',
  'describe',
  'suite',
  'specify',
  'context',
  'beforeEach',
  'beforeAll',
  'afterEach',
  'afterAll',
  'before',
  'after'
])

/** The words a runner puts between a registrar and its call: `it.only`, `test.describe.serial`, `describe.each(rows)`. A word outside this list and outside REGISTRARS (`test.step`, `test.info`, `test.use`) is not a registration. */
const MODIFIERS = new Set([
  'only',
  'skip',
  'todo',
  'concurrent',
  'sequential',
  'failing',
  'fails',
  'fixme',
  'each',
  'serial',
  'parallel',
  'configure',
  'skipIf',
  'runIf',
  'for',
  'fail',
  'slow',
  'shuffle'
])

/** The names a call chain is written with, root first: `['it', 'each']` for `it.each(rows)(...)` and for a tagged `it.each` template; undefined when a link is not a plain name. */
function chainNames(node) {
  const names = []
  let current = unwrap(node)
  for (;;) {
    if (ts.isCallExpression(current)) current = unwrap(current.expression)
    else if (ts.isTaggedTemplateExpression(current)) current = unwrap(current.tag)
    else if (ts.isPropertyAccessExpression(current)) {
      names.unshift(current.name.text)
      current = unwrap(current.expression)
    } else if (ts.isElementAccessExpression(current)) {
      const key = literalText(unwrap(current.argumentExpression))
      if (key === undefined) return undefined
      names.unshift(key)
      current = unwrap(current.expression)
    } else if (ts.isIdentifier(current)) return [current.text, ...names]
    else return undefined
  }
}

/** Whether a call chain registers a test, a suite or a hook: it starts at a registrar and every later word is a modifier or a registrar. */
function isRegistration(callee) {
  const names = chainNames(callee)
  return (
    names !== undefined &&
    REGISTRARS.has(names[0]) &&
    names.slice(1).every((name) => MODIFIERS.has(name) || REGISTRARS.has(name))
  )
}

/** Whether the node is a function handed to a test registration, which the runner calls after the code around the registration has finished. */
function isRegisteredCallback(node) {
  return (
    (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
    ts.isCallExpression(node.parent) &&
    node.parent.arguments.includes(node) &&
    isRegistration(node.parent.expression)
  )
}

/** Whether a restore of the plant runs after it: a `finally` of an enclosing `try` or of a `try` that follows it in its block, or an after hook of an enclosing block. A `try` stops counting once the walk leaves a test registration's callback, since its `finally` runs when the test is registered and not when the test runs; a hook counts across such callbacks, because a suite callback holds its hooks. */
function isRestored(plant, node, sf) {
  let sameFunction = true
  for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (sameFunction) {
      if (
        ts.isTryStatement(parent) &&
        parent.finallyBlock !== undefined &&
        restoresUnder(parent.finallyBlock, plant, sf)
      ) {
        return true
      }
      if (followedByRestoringTry(plant, child, parent, sf)) return true
    }
    if (hookBodies(parent).some((body) => restoresUnder(body, plant, sf))) return true
    if (isRegisteredCallback(parent)) sameFunction = false
  }
  return false
}

/**
 * The plants in one spec that nothing restores.
 * @param {string} path
 * @param {string} text
 * @returns {{ path: string, line: number, rule: string, detail: string }[]}
 */
export function prototypeRestores(path, text) {
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const findings = []
  const visit = (node) => {
    const plant = writeOf(node, sf)
    if (
      plant !== undefined &&
      plant.kind === 'write' &&
      !inRestoringPlace(node) &&
      !isRestored(plant, node, sf)
    ) {
      findings.push({
        path,
        line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        rule: 'prototype-restore',
        detail: `${plant.target} is planted and no afterEach, afterAll or finally restores it`
      })
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return findings
}

/** Every spec under `<root>/src` and `<root>/test`, as paths relative to the root. */
function specs(root) {
  const found = []
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') walk(full)
        continue
      }
      const path = relative(root, full).split('\\').join('/')
      if (SOURCE.test(path) && !DECLARATION.test(path) && SPEC.test(path)) found.push(path)
    }
  }
  let scanned = 0
  for (const name of ['src', 'test']) {
    try {
      walk(join(root, name))
      scanned += 1
    } catch {
      // A library may keep its specs under `src` only, or under `test` only.
    }
  }
  if (scanned === 0) throw new Error(`There is no src or test directory under ${root}.`)
  return found.sort()
}

/** Reads `--name value` from the arguments, or returns the fallback. */
function option(name, fallback) {
  const index = process.argv.indexOf(name)
  if (index === -1) return fallback
  const value = process.argv[index + 1]
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} needs a value.`)
  return value
}

/** Runs the scan and prints the report. */
function main() {
  const root = resolve(option('--root', '.'))
  const findings = specs(root).flatMap((path) =>
    prototypeRestores(path, readFileSync(join(root, path), 'utf8'))
  )
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ findings }))
    return
  }
  for (const { path, line, rule, detail } of findings)
    console.log(`${path}:${line} ${rule}: ${detail}`)
  console.log(`\n${findings.length} prototype plant(s) without a restore.`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    main()
  } catch (error) {
    console.error(`✖ ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
  }
}
