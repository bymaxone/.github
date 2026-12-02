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
          const key = element.propertyName ?? element.name
          if (ts.isIdentifier(element.name) && ts.isIdentifier(key) && key.text === name) {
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

/**
 * Whether the value of `node`, called as `fn(d, 'key')` or `fn.call(d, 'key')`, asks whether `d`
 * owns `key`. Only forms that leave the first argument free count: `hasOwn` bound to anything, and
 * `hasOwnProperty` bound to nothing, pass; `hasOwnProperty.bind(other)` or any wrapper that fixes
 * the object does not.
 */
function testsFirstArgument(node, known = new Map()) {
  const value = unwrap(node)
  const name = referenceName(value)
  if (name === 'hasOwn' || name === 'hasOwnProperty') return true
  if (ts.isIdentifier(value) && known.has(value.text)) return true
  if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) return wrapsOwnTest(value)
  if (!ts.isCallExpression(value)) return false
  const callee = unwrap(value.expression)
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'bind') {
    if (value.arguments.length !== 1) return false
    const bound = referenceName(callee.expression)
    return (
      bound === 'hasOwn' ||
      known.get(bound) === 'function' ||
      testsFirstArgument(value.arguments[0], known)
    )
  }
  return value.arguments.some((argument) => testsFirstArgument(argument, known))
}

/** Whether `node` is, wrappers aside, the identifier `name`. */
function isIdentifierNamed(node, name) {
  if (node === undefined) return false
  const target = unwrap(node)
  return ts.isIdentifier(target) && target.text === name
}

/** Whether a function passes its first two parameters on as the object and the key of an own-field test. */
function wrapsOwnTest(fn) {
  const [object, key] = fn.parameters.map((p) => p.name)
  if (!object || !key || !ts.isIdentifier(object) || !ts.isIdentifier(key)) return false
  let wraps = false
  const visit = (node) => {
    if (ts.isFunctionLike(node)) return
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression)
      const viaCall = ts.isPropertyAccessExpression(callee) && callee.name.text === 'call'
      const name = referenceName(viaCall ? callee.expression : callee)
      if (
        (name === 'hasOwn' || name === 'hasOwnProperty') &&
        isIdentifierNamed(node.arguments[0], object.text) &&
        isIdentifierNamed(node.arguments[1], key.text)
      )
        wraps = true
    }
    ts.forEachChild(node, visit)
  }
  visit(fn.body)
  return wraps
}

/**
 * The names of `const` declarations whose initializer is an own-field test of its first argument,
 * with how `.call` reaches the object: `receiver` for an unbound `hasOwnProperty`, which takes it as
 * `this`, and `function` for everything else, which takes it as its first argument.
 */
function ownTestNames(sf) {
  const found = new Map()
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (testsFirstArgument(node.initializer, found)) {
        const source = unwrap(node.initializer)
        found.set(
          node.name.text,
          (ts.isIdentifier(source) && found.get(source.text)) ||
            (referenceName(source) === 'hasOwnProperty' ? 'receiver' : 'function')
        )
      }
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
  const hasOwnAliases = aliasesOf(sf, 'hasOwn')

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
      const callee = unwrap(node.expression)
      const direct =
        isBuiltin(callee, 'hasOwn') ||
        (ts.isIdentifier(callee) && (hasOwnAliases.has(callee.text) || testers.has(callee.text)))
      const target =
        ts.isPropertyAccessExpression(callee) && callee.name.text === 'call'
          ? unwrap(callee.expression)
          : undefined
      const isReceiver =
        target !== undefined &&
        (memberName(target) === 'hasOwnProperty' ||
          (ts.isIdentifier(target) && testers.get(target.text) === 'receiver'))
      const isFunction =
        target !== undefined &&
        !isReceiver &&
        (isBuiltin(target, 'hasOwn') ||
          (ts.isIdentifier(target) && (hasOwnAliases.has(target.text) || testers.has(target.text))))
      const [subject, key] = isFunction ? node.arguments.slice(1) : node.arguments
      const through = isReceiver || isFunction
      if (
        (direct || through) &&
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

  const isAssigned = (node) =>
    ts.isBinaryExpression(node.parent) &&
    node.parent.left === node &&
    node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken

  const visit = (node) => {
    const key =
      ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)
        ? memberName(node)
        : undefined
    if (key !== undefined && FIELDS.has(key) && !isAssigned(node)) check(node, node.expression, key)
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer !== undefined
    ) {
      for (const element of node.name.elements) {
        const picked = element.dotDotDotToken ? undefined : (element.propertyName ?? element.name)
        const name =
          picked !== undefined && (ts.isIdentifier(picked) || ts.isStringLiteralLike(picked))
            ? picked.text
            : undefined
        if (name !== undefined && FIELDS.has(name)) check(element, node.initializer, name)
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
