/**
 * @fileoverview Descriptor gate: fails when shipped source hands `defineProperty`, `defineProperties`
 * or `Object.create` a property descriptor that is not visibly null-prototype, unless its file is on
 * a baseline that can only shrink.
 * @layer scripts
 *
 * The engine reads `get`, `set`, `value`, `writable`, `enumerable` and `configurable` from a
 * descriptor through its prototype chain, so one planted `Object.prototype.get` turns an ordinary
 * `{ value }` literal into a TypeError, or into a property the library did not mean to define.
 *
 * A descriptor is accepted when the source shows its prototype is null: a literal with
 * `__proto__: null`, `Object.create(null)`, `Object.assign` or `Object.freeze` over an accepted
 * value, a `const` holding one, a function whose every return is one, or a conditional whose two
 * branches are. Names are resolved with the TypeScript checker, through relative imports, so a
 * captured `const create = Object.create` and an imported helper count. A built-in reached through a
 * `let`, a parameter, a property of an object of your own, a key that is not written out or a path
 * alias such as `@/x` is not followed. A site that cannot be shown
 * this way is counted, and so is `defineProperty` taken as a value, because its later calls cannot
 * be read. A prototype changed after the value is built is not seen.
 *
 * The baseline records how many sites each file holds and is checked from both sides: a new site
 * fails, and so does an entry above what the file holds. With `--base <ref>` it may not gain or
 * raise an entry either, and a revision without the file counts as an empty baseline.
 *
 * Usage: node scripts/check-descriptor-literals.mjs [--root <dir>] [--baseline <file>]
 *                                                  [--base <ref>] [--write-baseline]
 */

import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

import ts from 'typescript'

/**
 * Limits on every child process. A hung one is killed outright, since a child can ignore
 * SIGTERM. A synchronous call then fails with ETIMEDOUT; an asynchronous `spawn` closes with a null
 * code and the signal SIGKILL, and emits no error.
 */
const CHILD_LIMITS = { timeout: 30_000, killSignal: 'SIGKILL' }

/** Shipped TypeScript: under `src/`, and not a declaration file. */
const SOURCE = /^src\/.*(?<!\.d)\.tsx?$/

/** Specs, tests and the directories that only hold them. */
const SPEC = /\.(?:spec|test|e2e-spec)\.tsx?$|(?:^|\/)(?:__tests__|__mocks__|test)\//

/** Built-ins that take descriptors, with the position of the argument that holds them. */
const SINKS = {
  'Object.defineProperty': { at: 2, many: false },
  'Reflect.defineProperty': { at: 2, many: false },
  'Object.defineProperties': { at: 1, many: true },
  'Object.create': { at: 1, many: true }
}

/** `Object.create` is also an ordinary way to build a value, so only the others may not be passed around. */
const READ_ONLY_AS_CALLEE = new Set([
  'Object.defineProperty',
  'Reflect.defineProperty',
  'Object.defineProperties'
])

/** Reads `--name value` from the arguments, or returns the fallback. */
function option(name, fallback) {
  const index = process.argv.indexOf(name)
  if (index === -1) return fallback
  const value = process.argv[index + 1]
  if (value === undefined || value.startsWith('--')) {
    console.error(`${name} needs a value.`)
    process.exit(2)
  }
  return value
}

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

/** The name a property access or a string-keyed element access reads, or `undefined`. */
function memberName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  const key = ts.isElementAccessExpression(node) ? node.argumentExpression : undefined
  return key !== undefined && ts.isStringLiteralLike(key) ? key.text : undefined
}

/** The declaration an identifier refers to, following imports, or `undefined`. */
function declarationOf(checker, node) {
  let symbol = ts.isShorthandPropertyAssignment(node.parent)
    ? checker.getShorthandAssignmentValueSymbol(node.parent)
    : checker.getSymbolAtLocation(node)
  if (symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias) {
    symbol = checker.getAliasedSymbol(symbol)
  }
  return symbol?.declarations?.[0]
}

/** Whether a declaration is a `const` variable or one of the names destructured by one. */
function isConst(declaration) {
  const list = ts.findAncestor(declaration, ts.isVariableDeclarationList)
  return list !== undefined && (list.flags & ts.NodeFlags.Const) !== 0
}

/** The function a `fn.bind(thisArg)` call binds without fixing any argument, or `undefined`. */
function boundBy(node) {
  if (!ts.isCallExpression(node) || node.arguments.length > 1) return undefined
  const callee = node.expression
  return memberName(callee) === 'bind' ? callee.expression : undefined
}

/** The language's globals through which a descriptor sink is reached. */
const ROOTS = /^(?:globalThis|Object|Reflect)$/

/** The path of `name` read from the built-in `base`: `globalThis.Object` is `Object` itself. */
function memberOf(base, name) {
  if (base === null || name === undefined) return null
  if (base === 'globalThis') return ROOTS.test(name) ? name : null
  return base === 'Object' || base === 'Reflect' ? `${base}.${name}` : null
}

/**
 * Which built-in an expression is (`Object`, `Reflect`, `Object.create`, ...), or `null`. It follows
 * `const` aliases, destructuring, `bind` and imports. A declaration file may describe a global again
 * (`reflect-metadata` declares `namespace Reflect`), which does not shadow it.
 */
function builtinOf(checker, expression, seen = new Set()) {
  const node = unwrap(expression)
  const bound = boundBy(node)
  if (bound !== undefined) return builtinOf(checker, bound, seen)
  const name = memberName(node)
  if (name !== undefined) {
    const through = memberOf(builtinOf(checker, node.expression, seen), name)
    if (through !== null) return through
    const member = ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression
    return declared(checker, declarationOf(checker, member), seen)
  }
  if (!ts.isIdentifier(node)) return null
  const declaration = declarationOf(checker, node)
  const isGlobal = declaration === undefined || declaration.getSourceFile().isDeclarationFile
  if (ROOTS.test(node.text) && isGlobal) return node.text
  return declared(checker, declaration, seen)
}

/** The built-in a `const` declaration holds, or `null`. */
function declared(checker, declaration, seen) {
  if (declaration === undefined || seen.has(declaration) || !isConst(declaration)) return null
  const inner = new Set(seen).add(declaration)
  if (ts.isBindingElement(declaration)) return destructured(checker, declaration, inner)
  if (!ts.isVariableDeclaration(declaration) || declaration.initializer === undefined) return null
  return builtinOf(checker, declaration.initializer, inner)
}

/** The key a destructuring element reads, when it is written out. */
function keyOf(element) {
  if (element.dotDotDotToken !== undefined) return undefined
  const key = element.propertyName ?? element.name
  if (ts.isComputedPropertyName(key)) {
    // Only a string written in the brackets names the key; an identifier there is a variable.
    return ts.isStringLiteralLike(key.expression) ? key.expression.text : undefined
  }
  return ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : undefined
}

/** The built-in a `const { create } = Object` element binds, at any depth of the pattern, or `null`. */
function destructured(checker, element, seen) {
  const pattern = element.parent
  if (!ts.isObjectBindingPattern(pattern)) return null
  const holder = pattern.parent
  let base = null
  if (ts.isBindingElement(holder)) base = destructured(checker, holder, seen)
  else if (ts.isVariableDeclaration(holder) && holder.initializer !== undefined) {
    base = builtinOf(checker, holder.initializer, seen)
  }
  return memberOf(base, keyOf(element))
}

/** Whether an object literal sets its prototype to null. */
function hasNullProto(literal) {
  return literal.properties.some(
    (property) =>
      ts.isPropertyAssignment(property) &&
      !ts.isComputedPropertyName(property.name) &&
      property.name.text === '__proto__' &&
      property.initializer.kind === ts.SyntaxKind.NullKeyword
  )
}

/** The expressions a function can return, or `null` when it is not a plain function with a body. */
function returnsOf(fn) {
  if (fn.body === undefined || fn.asteriskToken !== undefined) return null
  if (fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) return null
  if (!ts.isBlock(fn.body)) return [fn.body]
  const found = []
  const visit = (node) => {
    if (ts.isFunctionLike(node)) return
    if (ts.isReturnStatement(node)) found.push(node.expression)
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(fn.body, visit)
  return found
}

/** The function a callee is or names, directly or through a `const`, or `undefined`. */
function functionOf(checker, callee) {
  const node = unwrap(callee)
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return node
  const declaration = ts.isIdentifier(node) ? declarationOf(checker, node) : undefined
  if (declaration === undefined) return undefined
  if (ts.isFunctionDeclaration(declaration)) return declaration
  if (!ts.isVariableDeclaration(declaration) || !isConst(declaration)) return undefined
  const value = declaration.initializer && unwrap(declaration.initializer)
  return value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) ? value : undefined
}

/** Whether a call builds a null-prototype value. */
function callIsBare(checker, call, seen) {
  const builtin = builtinOf(checker, call.expression)
  const [first] = call.arguments
  if (builtin === 'Object.create') return first?.kind === ts.SyntaxKind.NullKeyword
  if (builtin === 'Object.assign' || builtin === 'Object.freeze') {
    return first !== undefined && isBare(checker, first, seen)
  }
  const fn = functionOf(checker, call.expression)
  if (fn === undefined || seen.has(fn)) return false
  const returns = returnsOf(fn)
  const inner = new Set(seen).add(fn)
  return (
    returns !== null && returns.length > 0 && returns.every((r) => r && isBare(checker, r, inner))
  )
}

/** Whether the source shows that the expression's value has a null prototype. */
function isBare(checker, expression, seen = new Set()) {
  const node = unwrap(expression)
  if (ts.isObjectLiteralExpression(node)) return hasNullProto(node)
  if (ts.isCallExpression(node)) return callIsBare(checker, node, seen)
  if (ts.isConditionalExpression(node)) {
    return isBare(checker, node.whenTrue, seen) && isBare(checker, node.whenFalse, seen)
  }
  if (!ts.isIdentifier(node)) return false
  const declaration = declarationOf(checker, node)
  if (declaration === undefined || seen.has(declaration)) return false
  if (!ts.isVariableDeclaration(declaration) || !isConst(declaration)) return false
  const value = declaration.initializer
  return value !== undefined && isBare(checker, value, new Set(seen).add(declaration))
}

/** Whether every descriptor of a `defineProperties` map is accepted. */
function mapIsBare(checker, expression) {
  const node = unwrap(expression)
  if (!ts.isObjectLiteralExpression(node)) return false
  return node.properties.every((property) => {
    if (ts.isPropertyAssignment(property)) {
      const isProto =
        !ts.isComputedPropertyName(property.name) && property.name.text === '__proto__'
      return isProto || isBare(checker, property.initializer)
    }
    return ts.isShorthandPropertyAssignment(property) && isBare(checker, property.name)
  })
}

/** Whether a call that takes descriptors takes one that is not shown to be null-prototype. */
function badCall(checker, call) {
  const sink = SINKS[builtinOf(checker, call.expression)]
  if (sink === undefined) return false
  if (call.arguments.some(ts.isSpreadElement)) return true
  const argument = call.arguments[sink.at]
  if (argument === undefined) return false
  return sink.many ? !mapIsBare(checker, argument) : !isBare(checker, argument)
}

/** Whether a node reads a descriptor sink as a value, so its calls cannot be read. */
function takenAsValue(checker, node) {
  const parent = node.parent
  const reference =
    memberName(node) !== undefined ||
    boundBy(node) !== undefined ||
    (ts.isIdentifier(node) &&
      !(ts.isPropertyAccessExpression(parent) && parent.name === node) &&
      !ts.isImportSpecifier(parent) &&
      !ts.isExportSpecifier(parent) &&
      (parent.name !== node || ts.isShorthandPropertyAssignment(parent)) &&
      parent.propertyName !== node)
  if (!reference || ts.findAncestor(node, ts.isTypeNode) !== undefined) return false
  if (!READ_ONLY_AS_CALLEE.has(builtinOf(checker, node))) return false
  let outer = node
  while (unwrap(outer.parent) !== outer.parent) outer = outer.parent
  if (memberName(outer.parent) === 'bind' && boundBy(outer.parent.parent) === outer) return false
  if (ts.isCallExpression(outer.parent) && outer.parent.expression === outer) return false
  return !(ts.isVariableDeclaration(outer.parent) && isConst(outer.parent))
}

/** Number of unaccepted sites in one source file. */
function siteCount(checker, file) {
  let count = 0
  const visit = (node) => {
    if (ts.isCallExpression(node) && badCall(checker, node)) count += 1
    else if (takenAsValue(checker, node)) count += 1
    ts.forEachChild(node, visit)
  }
  visit(file)
  return count
}

/** Sites per tracked source file, for the files that hold at least one. */
function sitesByFile(root) {
  const listing = execFileSync('git', ['ls-files', '-z'], {
    ...CHILD_LIMITS,
    cwd: root,
    encoding: 'utf8'
  })
  const paths = listing.split('\0').filter((p) => SOURCE.test(p) && !SPEC.test(p))
  const program = ts.createProgram(
    paths.map((p) => join(root, p)),
    {
      noLib: true,
      types: [],
      jsx: ts.JsxEmit.Preserve,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowImportingTsExtensions: true,
      noEmit: true
    }
  )
  const checker = program.getTypeChecker()
  const sites = new Map()
  for (const path of paths) {
    const file = program.getSourceFile(join(root, path))
    if (file === undefined) throw new Error(`${path}: tracked but not readable`)
    const count = siteCount(checker, file)
    if (count > 0) sites.set(path, count)
  }
  return { sites, scanned: paths.length }
}

/** Reads the baseline's `files` table from JSON text as a map, failing loudly on a file that is not one. */
function parseBaseline(text, path) {
  const files = JSON.parse(text)?.files
  if (files === null || typeof files !== 'object' || Array.isArray(files)) {
    throw new Error(`${path}: expected { "files": { "<path>": <count> } }`)
  }
  const table = new Map(Object.entries(files))
  for (const [file, count] of table) {
    if (!Number.isInteger(count) || count < 1) {
      throw new Error(
        `${path}: ${file} must record an integer count of 1 or more, got ${String(count)}`
      )
    }
  }
  return table
}

/** The baseline table at a git revision, empty when that revision has no baseline file. */
function baselineAt(root, ref, path) {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      ...CHILD_LIMITS,
      cwd: root,
      stdio: 'ignore'
    })
  } catch (error) {
    if (error.code === 'ETIMEDOUT') throw error
    throw new Error(`${ref}: not a revision in this repository`, { cause: error })
  }
  // `./` reads the path from `root`; without it git reads it from the top of the repository.
  const spec = `${ref}:./${relative(root, path).split('\\').join('/')}`
  try {
    execFileSync('git', ['cat-file', '-e', spec], { ...CHILD_LIMITS, cwd: root, stdio: 'ignore' })
  } catch (error) {
    if (error.code === 'ETIMEDOUT') throw error
    return new Map()
  }
  return parseBaseline(
    execFileSync('git', ['show', spec], { ...CHILD_LIMITS, cwd: root, encoding: 'utf8' }),
    spec
  )
}

/** Problems with how the baseline differs from the base revision's: it may only lose or lower entries. */
function widening(baseline, base) {
  const problems = []
  for (const [file, count] of baseline) {
    const inBase = base.get(file)
    if (inBase === undefined) {
      problems.push(
        `${file} is on the baseline but the base revision does not have it. A new site is fixed, not listed.`
      )
    } else if (count > inBase) {
      problems.push(`${file} is recorded at ${count} sites, above ${inBase} on the base revision.`)
    }
  }
  return problems
}

/** Compares the sites found with the baseline and returns one message per problem. */
function problemsOf(found, baseline) {
  const problems = []
  for (const [file, count] of found) {
    const recorded = baseline.get(file)
    if (recorded === undefined) {
      problems.push(
        `${file} has ${count} descriptor site(s) not shown to be null-prototype. Write the descriptor as { __proto__: null, ... }.`
      )
    } else if (count > recorded) {
      problems.push(
        `${file} grew from ${recorded} to ${count} sites. A baselined file may only shrink.`
      )
    } else if (count < recorded) {
      problems.push(
        `${file} now has ${count} site(s). Lower its baseline entry from ${recorded} to ${count}.`
      )
    }
  }
  for (const file of baseline.keys()) {
    if (!found.has(file)) {
      problems.push(
        `${file} is on the baseline but has no site left or is no longer tracked. Remove its entry.`
      )
    }
  }
  return problems
}

const root = resolve(option('--root', process.cwd()))
const baselinePath = resolve(
  option('--baseline', join(root, 'scripts', 'descriptor-literal-baseline.json'))
)
const { sites, scanned } = sitesByFile(root)

if (scanned === 0) {
  console.error('✖ No tracked source file under src/, so nothing was checked.')
  process.exit(1)
}

if (process.argv.includes('--write-baseline')) {
  const files = Object.fromEntries([...sites].sort(([a], [b]) => a.localeCompare(b)))
  writeFileSync(baselinePath, `${JSON.stringify({ files }, null, 2)}\n`)
  console.log(`Wrote ${Object.keys(files).length} baseline entries to ${baselinePath}.`)
  process.exit(0)
}

const baseline = parseBaseline(readFileSync(baselinePath, 'utf8'), baselinePath)
const baseRef = option('--base', undefined)
const base = baseRef === undefined ? null : baselineAt(root, baseRef, baselinePath)

const problems = [
  ...problemsOf(sites, baseline),
  ...(base === null ? [] : widening(baseline, base))
]

if (problems.length > 0) {
  for (const problem of problems) console.error(`✖ ${problem}`)
  console.error(`\n${problems.length} descriptor problem(s).`)
  // Not `process.exit`: where stderr is a pipe written asynchronously (on macOS, measured), exiting
  // at once can cut the list short. Setting the code lets Node finish writing first.
  process.exitCode = 1
} else {
  console.log(`Checked ${scanned} source file(s): no descriptor site beyond the baseline.`)
}
