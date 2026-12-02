#!/usr/bin/env node
/**
 * @fileoverview Lists where shipped source reads `value`, `get` or `set` off the result of
 * `getOwnPropertyDescriptor` without first testing that the descriptor owns that field. Report-only:
 * it prints what it finds and exits 0.
 * @layer scripts
 *
 * A descriptor is an ordinary object. Reading `value`, `get` or `set` off an accessor descriptor (which
 * has no own `value`) resolves through `Object.prototype`, so one planted `Object.prototype.value`
 * turns an accessor into what looks like a data property. A read is safe once the same function tests
 * the field as an own field of that descriptor: `hasOwn(descriptor, 'value')`.
 *
 * It lists, as `descriptor-read`, in shipped TypeScript (`src/`, not specs, tests or declaration files):
 *
 *   - a read of `value`, `get` or `set` (`d.value`, `d?.get`, `d['set']`) off the call itself, or off a
 *     `const` or `let` that holds the call's result, with or without a `?? {}` or `|| {}` after it;
 *   - a destructuring of those names, from the call or from such a variable;
 *
 * unless, for a variable, the same function holds an own-field test of that field on that variable:
 * `Object.hasOwn(d, 'value')`, `Object.prototype.hasOwnProperty.call(d, 'value')`, or a call of a
 * `const` that captures one of them (`hasOwn` bound to anything, an unbound `hasOwnProperty`, or a
 * function passing its first two parameters on as the object and the key) with the variable and the
 * field name as its first two arguments. A read off the call itself has no variable and is always listed. The test
 * is per field: one for `value` does not clear a read of `get`.
 *
 * The call is `Object.getOwnPropertyDescriptor`, `Reflect.getOwnPropertyDescriptor` (also through
 * `globalThis`), or a name a `const` binds to either, directly or by destructuring.
 *
 * Usage: node scripts/check-descriptor-read.mjs [--root <dir>] [--json]
 *
 * `--json` prints `{ "findings": [{ path, line, rule, detail }] }` instead of lines. The exit status is
 * 0 whatever is found, and 2 when the scan cannot run (no `src` directory under the root).
 *
 * Known limits: names are matched as text, not resolved, so a shadowing variable is read as the
 * descriptor. A descriptor that reaches a read through a parameter, a property, a return value or an
 * assignment other than a `const` or `let` initializer is not followed, and neither is a read through
 * a key that is not written out or `Object.getOwnPropertyDescriptors`. An own-field test counts when it
 * is anywhere in the same function as the read, before or after it, and not when it is in a nested
 * function; whether it guards the read is not proved. A call through `reflectApply` or another
 * indirection is not a descriptor call here. `in`, a call of `d.hasOwnProperty` (which is itself
 * looked up on the descriptor) and a comparison are not own-field tests.
 */

import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import ts from 'typescript'

/** Shipped TypeScript, and not a declaration file. */
const SOURCE = /\.tsx?$/
const DECLARATION = /\.d\.[cm]?ts$/

/** Specs, tests and the directories that only hold them. */
const SPEC = /\.(?:spec|test|e2e-spec)\.tsx?$|(?:^|\/)(?:__tests__|__mocks__|test)\//

/** The descriptor fields the engine reads through the prototype chain when they are not own. */
const FIELDS = new Set(['value', 'get', 'set'])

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

/** The expression a `??` or `||` falls back from: `call() ?? {}` holds what `call()` does. */
function fallbackOf(node) {
  const value = unwrap(node)
  const falls =
    ts.isBinaryExpression(value) &&
    (value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      value.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  return falls ? fallbackOf(value.left) : value
}

/** The name a property access or a string-keyed element access reads, or `undefined`. */
function memberName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  const key = ts.isElementAccessExpression(node) ? node.argumentExpression : undefined
  return key !== undefined && ts.isStringLiteralLike(key) ? key.text : undefined
}

/** The text of a property name written as an identifier, a string or `['string']`; anything computed at run time has none. */
function propertyKey(name) {
  if (name === undefined) return undefined
  if (ts.isIdentifier(name)) return name.text
  if (ts.isStringLiteralLike(name)) return name.text
  if (!ts.isComputedPropertyName(name)) return undefined
  const inner = unwrap(name.expression)
  return ts.isStringLiteralLike(inner) ? inner.text : undefined
}

/** Whether an expression is `Object` or `Reflect`, bare or through `globalThis`. */
function isRoot(node) {
  const root = unwrap(node)
  if (ts.isIdentifier(root)) return root.text === 'Object' || root.text === 'Reflect'
  return (
    ts.isPropertyAccessExpression(root) &&
    ts.isIdentifier(root.expression) &&
    root.expression.text === 'globalThis' &&
    (root.name.text === 'Object' || root.name.text === 'Reflect')
  )
}

/** Whether an expression is `Object.<name>` or `Reflect.<name>`. */
function isBuiltin(node, name) {
  const callee = unwrap(node)
  return memberName(callee) === name && isRoot(callee.expression)
}

/** The names `const` declarations bind to `Object.<name>` or `Reflect.<name>`, or destructure out of them. */
function aliasesOf(sf, name) {
  const found = new Set()
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
      if (ts.isIdentifier(node.name) && isBuiltin(node.initializer, name)) found.add(node.name.text)
      if (ts.isObjectBindingPattern(node.name) && isRoot(node.initializer)) {
        for (const element of node.name.elements) {
          if (
            ts.isIdentifier(element.name) &&
            propertyKey(element.propertyName ?? element.name) === name
          ) {
            found.add(element.name.text)
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

/** The name a plain or dotted reference ends in, or undefined for any other expression. */
function referenceName(node) {
  const target = unwrap(node)
  if (ts.isIdentifier(target)) return target.text
  return ts.isPropertyAccessExpression(target) ? target.name.text : undefined
}

/** The names a hardened library gives the helper that turns a method into a function of its receiver. */
const UNCURRYING_HELPERS = new Set(['uncurryThis', 'uncurry', 'callBind'])

/** Whether calling a function leaves its body unrun: a generator returns an iterator and an async function a promise, so neither tests anything at the call. */
function defersItsBody(fn) {
  return (
    fn.asteriskToken !== undefined ||
    (ts.getCombinedModifierFlags(fn) & ts.ModifierFlags.Async) !== 0
  )
}

/** Whether an expression is `Function.prototype.call`, the one `call` that runs its receiver on an object. */
function isFunctionPrototypeCall(node) {
  const target = unwrap(node)
  if (!ts.isPropertyAccessExpression(target) || target.name.text !== 'call') return false
  const prototype = unwrap(target.expression)
  return (
    ts.isPropertyAccessExpression(prototype) &&
    prototype.name.text === 'prototype' &&
    ts.isIdentifier(unwrap(prototype.expression)) &&
    unwrap(prototype.expression).text === 'Function'
  )
}

/**
 * How an expression, taken as an own-field test, is called: `function` when it takes the object as
 * its first argument (`hasOwn`, `hasOwnProperty` made a function by `.call.bind`, a wrapper, any
 * alias of those) and `receiver` when it takes the object as `this` (an unbound `hasOwnProperty`);
 * `undefined` when it is no own-field test. `known` maps the names already classified, so an alias
 * has the class of what it aliases. `hasOwn` bound to anything is a test, `hasOwnProperty` bound to
 * anything is not, and a wrapper counts only when it passes both its parameters on.
 */
function kindOf(node, known = new Map()) {
  const value = unwrap(node)
  if (isBuiltin(value, 'hasOwn') || referenceName(value) === 'hasOwn') return 'function'
  if (referenceName(value) === 'hasOwnProperty') return 'receiver'
  if (ts.isIdentifier(value)) return known.get(value.text)
  if (ts.isArrowFunction(value) || ts.isFunctionExpression(value))
    return !defersItsBody(value) && wrapsOwnTest(value, known) ? 'function' : undefined
  if (!ts.isCallExpression(value)) return undefined
  const callee = unwrap(value.expression)
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'bind') {
    if (value.arguments.length !== 1) return undefined
    const bound = unwrap(callee.expression)
    if (kindOf(bound, known) === 'function') return 'function'
    // `call.bind(hasOwnProperty)` turns the receiver into the first argument.
    return isFunctionPrototypeCall(bound) && kindOf(value.arguments[0], known) === 'receiver'
      ? 'function'
      : undefined
  }
  // An uncurrying helper, as in `uncurryThis(hasOwnProperty)`, makes the receiver the first argument.
  // Any other call may return anything, so what it is given says nothing about what it returns.
  return UNCURRYING_HELPERS.has(referenceName(callee)) &&
    value.arguments.length === 1 &&
    kindOf(value.arguments[0], known) === 'receiver'
    ? 'function'
    : undefined
}

/**
 * The object and the key a call asks an own-field test about, or an empty pair when the call is no
 * such test. The calling convention of the callee says where they are: after the receiver for a
 * `function` test called through `.call`, first for one called directly, and for a `receiver` test
 * the object is the receiver, so it is a test only through `.call`.
 */
function testedPair(call, known) {
  const callee = unwrap(call.expression)
  const viaCall = ts.isPropertyAccessExpression(callee) && callee.name.text === 'call'
  const kind = kindOf(viaCall ? callee.expression : callee, known)
  if (kind === 'function') return viaCall ? call.arguments.slice(1) : call.arguments
  return kind === 'receiver' && viaCall ? call.arguments : []
}

/** Whether `node` is, wrappers aside, the identifier `name`. */
function isIdentifierNamed(node, name) {
  if (node === undefined) return false
  const target = unwrap(node)
  return ts.isIdentifier(target) && target.text === name
}

/** Whether a function passes its first two parameters on as the object and the key of an own-field test. */
function wrapsOwnTest(fn, known) {
  const [object, key] = fn.parameters.map((p) => p.name)
  if (!object || !key || !ts.isIdentifier(object) || !ts.isIdentifier(key)) return false
  let wraps = false
  const visit = (node) => {
    if (ts.isFunctionLike(node)) return
    if (ts.isCallExpression(node)) {
      const [subject, field] = testedPair(node, known)
      if (isIdentifierNamed(subject, object.text) && isIdentifierNamed(field, key.text))
        wraps = true
    }
    ts.forEachChild(node, visit)
  }
  visit(fn.body)
  return wraps
}

/**
 * The names of declarations whose initializer is an own-field test, with how each is called. The
 * names `hasOwn` is destructured or aliased to are tests from the start.
 */
function ownTestNames(sf) {
  const found = new Map([...aliasesOf(sf, 'hasOwn')].map((name) => [name, 'function']))
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const kind = kindOf(node.initializer, found)
      if (kind !== undefined) found.set(node.name.text, kind)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

/** The function, or the file, a node belongs to. */
function scopeOf(node) {
  return ts.findAncestor(node.parent, (n) => ts.isFunctionLike(n) || ts.isSourceFile(n))
}

/** Whether `outer` is `inner` or one of the functions around it. */
function encloses(outer, inner) {
  for (let scope = inner; scope !== undefined; scope = scopeOf(scope))
    if (scope === outer) return true
  return false
}

/** The line of a node, from 1. */
const lineOf = (sf, node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1

/**
 * The findings for one source file.
 *
 * @param {string} path The path to report.
 * @param {string} text The source text.
 * @returns {{ path: string, line: number, rule: string, detail: string }[]}
 */
export function descriptorReads(path, text) {
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const readers = aliasesOf(sf, 'getOwnPropertyDescriptor')
  const testers = ownTestNames(sf)

  const isDescriptorCall = (node) => {
    const call = fallbackOf(node)
    if (!ts.isCallExpression(call)) return false
    const callee = unwrap(call.expression)
    return (
      isBuiltin(callee, 'getOwnPropertyDescriptor') ||
      (ts.isIdentifier(callee) && readers.has(callee.text))
    )
  }

  const variables = []
  const tests = []
  const visitFacts = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      isDescriptorCall(node.initializer)
    ) {
      variables.push({ name: node.name.text, scope: scopeOf(node) })
    }
    if (ts.isCallExpression(node)) {
      const [subject, key] = testedPair(node, testers)
      if (
        subject !== undefined &&
        ts.isIdentifier(unwrap(subject)) &&
        key !== undefined &&
        ts.isStringLiteralLike(key)
      ) {
        tests.push({ name: unwrap(subject).text, key: key.text, scope: scopeOf(node) })
      }
    }
    ts.forEachChild(node, visitFacts)
  }
  visitFacts(sf)

  const isVariable = (name, scope) =>
    variables.some((variable) => variable.name === name && encloses(variable.scope, scope))
  const isTested = (name, key, scope) =>
    tests.some((test) => test.name === name && test.key === key && test.scope === scope)

  const findings = []
  const report = (node, key, variable) => {
    const why =
      variable === undefined
        ? 'read straight off the call, so no own-field test can come first'
        : `read off ${variable} with no own-field test of '${key}' in the same function`
    const load = ts.isSourceFile(scopeOf(node)) ? ' (module level, runs at load)' : ''
    findings.push({
      path,
      line: lineOf(sf, node),
      rule: 'descriptor-read',
      detail: `'${key}' ${why}${load}`
    })
  }

  /** Reports `key` read off `base` when `base` is a descriptor call, or a variable that holds one. */
  const check = (node, base, key) => {
    const subject = fallbackOf(base)
    if (isDescriptorCall(subject)) return report(node, key, undefined)
    if (!ts.isIdentifier(subject)) return undefined
    const scope = scopeOf(node)
    if (isVariable(subject.text, scope) && !isTested(subject.text, key, scope)) {
      report(node, key, subject.text)
    }
    return undefined
  }

  // Whether a member is written rather than read: the target of `=`, of a `for ... of`, or a target
  // nested in a destructuring assignment such as `({ value: d.value } = x)` or `[d.value] = x`.
  const isAssigned = (node) => {
    if (ts.isDeleteExpression(node.parent)) return true // `delete d.value` removes the field.
    let current = node
    for (;;) {
      const parent = current.parent
      if (ts.isBinaryExpression(parent) && parent.left === current) {
        const kind = parent.operatorToken.kind
        if (kind !== ts.SyntaxKind.EqualsToken) return false
        // `{ a: d.value = 1 }` is a target with a default; the pattern around it is climbed.
        const outer = parent.parent
        const inPattern =
          ts.isPropertyAssignment(outer) ||
          ts.isShorthandPropertyAssignment(outer) ||
          ts.isArrayLiteralExpression(outer) ||
          ts.isSpreadElement(outer) ||
          ts.isSpreadAssignment(outer)
        if (!inPattern) return true
        current = parent
        continue
      }
      if (
        (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) &&
        parent.initializer === current
      ) {
        return true
      }
      if (ts.isPropertyAssignment(parent) && parent.initializer === current) current = parent
      else if (
        ts.isObjectLiteralExpression(parent) ||
        ts.isArrayLiteralExpression(parent) ||
        ts.isSpreadElement(parent) ||
        ts.isSpreadAssignment(parent) ||
        ts.isParenthesizedExpression(parent)
      ) {
        current = parent
      } else return false
    }
  }

  const visit = (node) => {
    const key =
      ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)
        ? memberName(node)
        : undefined
    if (key !== undefined && FIELDS.has(key) && !isAssigned(node)) check(node, node.expression, key)
    const picked = (element, subject, name) => {
      if (name !== undefined && FIELDS.has(name)) check(element, subject, name)
    }
    // `const { value } = d` and a parameter `({ value } = d)` pick fields out of the descriptor.
    if (
      (ts.isVariableDeclaration(node) || ts.isParameter(node)) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer !== undefined
    ) {
      for (const element of node.name.elements) {
        picked(
          element,
          node.initializer,
          element.dotDotDotToken ? undefined : propertyKey(element.propertyName ?? element.name)
        )
      }
    }
    // `({ value } = d)` assigns the picked fields to variables that already exist.
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isObjectLiteralExpression(node.left)
    ) {
      for (const property of node.left.properties) {
        const name = ts.isShorthandPropertyAssignment(property)
          ? property.name.text
          : ts.isPropertyAssignment(property)
            ? propertyKey(property.name)
            : undefined
        picked(property, node.right, name)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return findings
}

/** Every shipped source file under `<root>/src`, as paths relative to the root. */
function sources(root) {
  const found = []
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') walk(full)
        continue
      }
      const path = relative(root, full).split('\\').join('/')
      if (SOURCE.test(path) && !DECLARATION.test(path) && !SPEC.test(path)) found.push(path)
    }
  }
  walk(join(root, 'src'))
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
  let files
  try {
    files = sources(root)
  } catch {
    throw new Error(`There is no src directory under ${root}.`)
  }
  const findings = files.flatMap((path) =>
    descriptorReads(path, readFileSync(join(root, path), 'utf8'))
  )
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ findings }))
    return
  }
  for (const { path, line, rule, detail } of findings)
    console.log(`${path}:${line} ${rule}: ${detail}`)
  console.log(`\n${findings.length} descriptor read(s) without an own-field test.`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    main()
  } catch (error) {
    console.error(`✖ ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
  }
}
