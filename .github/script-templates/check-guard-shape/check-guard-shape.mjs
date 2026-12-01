#!/usr/bin/env node
/**
 * @fileoverview Lists what in a library's guard module departs from the shape a realm guard needs:
 * a built-in looked up when the guard checks, a loop that is not indexed, and a key count that leaves
 * string or symbol keys out. Report-only: it prints what it finds and exits 0.
 * @layer scripts
 *
 * A guard answers whether the realm was changed after the library loaded. Whatever it calls when it
 * checks must be a reference taken at load, called with its receiver as an argument (an uncurried
 * capture), because a built-in looked up when the check runs can be the replacement the check is
 * looking for. So in the code that runs when the guard checks, this script lists:
 *
 *   - member-call: a call, a `new` or a tagged template whose callee is a member (`x.m()`,
 *     `x['m']()`, `fn.call(x)`): the member is looked up at the call;
 *   - global-read: a name the module never declares, read as a value (`Object`, `Symbol`,
 *     `globalThis`); `undefined`, `NaN`, `Infinity` and `arguments` are not looked up and are skipped;
 *   - iteration: `for...of` (and `for await`), `for...in`, a spread, an object spread, an array
 *     destructuring and `yield*`, which call an iterator's `next` or enumerate keys live; a guard walks
 *     its lists with indexed loops.
 *
 * The code that runs when the guard checks is each entry function and every function it reaches by
 * name, transitively, in its own module or, through a named relative import, in another listed guard
 * module. Everything else (module-level code, functions only called while
 * the module loads) runs once at load, where capturing happens, and is not read.
 *
 * Over the whole guard (all its modules together) it also lists:
 *
 *   - key-count: no `Object.getOwnPropertyNames` (or `Reflect.ownKeys`), or no
 *     `Object.getOwnPropertySymbols` (or `Reflect.ownKeys`), so keys of one kind go uncounted. A
 *     capture through a reflective read (`reflectGet(Object, 'getOwnPropertyNames')`) counts;
 *   - jest-key: the text `$$jest-protect-from-deletion` anywhere but as the first argument of
 *     `Symbol.for`, called directly or through a module-level `const` that captures it, so the key is compared by its description rather than
 *     by identity; or that symbol taken with no read of `enumerable` anywhere in the guard, so it is
 *     exempt even when enumerable.
 *
 * Code Stryker instrumented is read as the original: the mutant side of each `stryMutAct_*()`
 * conditional is skipped, and its `stry*` helpers are neither followed nor reported. A spec that
 * runs this script therefore passes in Stryker's sandbox as well as on the real source.
 *
 * Configuration, `scripts/guard-shape.json` (or the path given as the first argument):
 *   {
 *     "guard": "src/server/utils/realm-root.ts",   // the guard module, or an array of modules
 *     "entries": ["assertStandardRealmRoot"]        // optional: the functions that run when the guard
 *                                                   // checks; default, each module's exported functions
 *   }
 * An entry that is no function of a guard module is reported as stale.
 *
 * `--json` prints `{ "findings": [{ path, line, rule, detail }] }` instead of lines. The exit status is
 * 0 whatever is found, and 2 when the scan cannot run (a configuration or a module it cannot read).
 *
 * Known limits: a function reached through a value other than its name (a property, an import from
 * another module that is not itself a listed guard module) is not followed. Between listed modules,
 * an import is followed through a default export and through a re-export, named or `export *`; a
 * namespace import (`import * as ns`, `export * as ns`) is not, and a call through it is reported as
 * a member call. A local that shadows a
 * global name hides that global's reads anywhere in the module. A template literal or a `+` that turns
 * an object into a string calls its conversion methods, and is not seen. Whether a symbol is compared
 * by identity, and whether the key counts are taken from `Object.prototype`, is not proved: a spec
 * that plants the keys is what proves the count.
 */

import { readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

/** Names a value position reads without a lookup that a host could change. */
const NOT_LOOKED_UP = new Set(['undefined', 'NaN', 'Infinity', 'arguments'])

/** The description of the one symbol key a guard may exempt on the root. */
const JEST_KEY = '$$jest-protect-from-deletion'

/** The helpers Stryker adds to an instrumented module. */
const STRYKER = /^stry(?:MutAct|Cov|NS)_/

/**
 * Reads the configuration.
 *
 * @param {string} path
 * @returns {{ guards: string[], entries: string[] | undefined }}
 * @throws {Error} When the file cannot be read or does not name a guard module.
 */
export function loadConfig(path) {
  const raw = JSON.parse(readFileSync(path, 'utf8'))
  const guards = typeof raw.guard === 'string' ? [raw.guard] : raw.guard
  if (!Array.isArray(guards) || guards.length === 0 || !guards.every((g) => typeof g === 'string'))
    throw new Error(`${path}: "guard" must name the guard module, or be an array of modules.`)
  const entries = raw.entries
  if (
    entries !== undefined &&
    (!Array.isArray(entries) || !entries.every((e) => typeof e === 'string'))
  )
    throw new Error(`${path}: "entries" must be an array of function names.`)
  return { guards, entries }
}

/** The expression under any parentheses, type assertions and non-null assertions. */
function bare(node) {
  let inner = node
  while (
    ts.isParenthesizedExpression(inner) ||
    ts.isAsExpression(inner) ||
    ts.isSatisfiesExpression(inner) ||
    ts.isTypeAssertionExpression(inner) ||
    ts.isNonNullExpression(inner)
  )
    inner = inner.expression
  return inner
}

/** Whether a node is a call of one of Stryker's helpers. */
function isStryker(node) {
  return (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    STRYKER.test(node.expression.text)
  )
}

/** Whether a node is one side of a Stryker switch that holds the original code. */
function isOriginalSide(node) {
  const parent = node.parent
  return (
    (ts.isConditionalExpression(parent) &&
      parent.whenFalse === node &&
      isStryker(bare(parent.condition))) ||
    (ts.isBinaryExpression(parent) &&
      parent.operatorToken.kind === ts.SyntaxKind.CommaToken &&
      parent.right === node &&
      isStryker(bare(parent.left)))
  )
}

/** The expression as the original source wrote it, under parentheses, assertions and Stryker switches. */
function original(node) {
  let inner = bare(node)
  for (;;) {
    if (ts.isConditionalExpression(inner) && isStryker(bare(inner.condition)))
      inner = bare(inner.whenFalse)
    else if (
      ts.isBinaryExpression(inner) &&
      inner.operatorToken.kind === ts.SyntaxKind.CommaToken &&
      isStryker(bare(inner.left))
    )
      inner = bare(inner.right)
    else return inner
  }
}

/** The outermost expression that, in the original source, is the node itself. */
function asWritten(node) {
  let outer = node
  while (
    ts.isParenthesizedExpression(outer.parent) ||
    ts.isAsExpression(outer.parent) ||
    ts.isSatisfiesExpression(outer.parent) ||
    ts.isTypeAssertionExpression(outer.parent) ||
    ts.isNonNullExpression(outer.parent) ||
    isOriginalSide(outer)
  )
    outer = outer.parent
  return outer
}

/**
 * Visits a node and its descendants as the original source had them: types are skipped, and so are
 * Stryker's helper calls and the mutant side of each of its switches.
 *
 * @param {import('typescript').Node} node
 * @param {(node: import('typescript').Node) => void} visit
 */
function walk(node, visit) {
  if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return
  if (
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isTypeParameterDeclaration(node)
  )
    return
  if (isStryker(node)) return
  if (ts.isConditionalExpression(node) && isStryker(bare(node.condition))) {
    walk(node.whenFalse, visit)
    return
  }
  if (ts.isIfStatement(node) && isStryker(bare(node.expression))) {
    if (node.elseStatement) walk(node.elseStatement, visit)
    return
  }
  visit(node)
  ts.forEachChild(node, (child) => walk(child, visit))
}

/**
 * Whether an identifier names something rather than reading a binding.
 *
 * @param {import('typescript').Identifier} node
 * @returns {boolean}
 */
function namesSomething(node) {
  const parent = node.parent
  return (
    ((ts.isPropertyAccessExpression(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isEnumMember(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isBindingElement(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isFunctionExpression(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isClassExpression(parent) ||
      ts.isMetaProperty(parent)) &&
      parent.name === node) ||
    (ts.isBindingElement(parent) && parent.propertyName === node) ||
    ts.isLabeledStatement(parent) ||
    ts.isBreakOrContinueStatement(parent) ||
    ts.isImportSpecifier(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent)
  )
}

/**
 * Every name the module declares, at any depth: a name it never declares is a global.
 *
 * @param {import('typescript').SourceFile} file
 * @returns {Set<string>}
 */
function declaredNames(file) {
  const names = new Set()
  const bind = (name) => {
    if (name === undefined) return
    if (ts.isIdentifier(name)) names.add(name.text)
    else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
      for (const element of name.elements) if (!ts.isOmittedExpression(element)) bind(element.name)
    }
  }
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) ||
      ts.isParameter(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isClassDeclaration(node) ||
      ts.isClassExpression(node) ||
      ts.isEnumDeclaration(node) ||
      ts.isModuleDeclaration(node) ||
      ts.isImportClause(node) ||
      ts.isNamespaceImport(node) ||
      ts.isImportSpecifier(node) ||
      ts.isImportEqualsDeclaration(node)
    )
      bind(node.name)
    ts.forEachChild(node, visit)
  }
  visit(file)
  return names
}

/** Whether a statement carries `export`. */
function exported(statement) {
  return (ts.getModifiers?.(statement) ?? statement.modifiers ?? []).some(
    (m) => m.kind === ts.SyntaxKind.ExportKeyword
  )
}

/** Whether a statement carries `default`. */
function exportedAsDefault(statement) {
  return (ts.getModifiers?.(statement) ?? statement.modifiers ?? []).some(
    (m) => m.kind === ts.SyntaxKind.DefaultKeyword
  )
}

/** The text of a relative module specifier, or undefined for any other. */
function relativeSpecifier(specifier) {
  return specifier && ts.isStringLiteral(specifier) && specifier.text.startsWith('.')
    ? specifier.text
    : undefined
}

/**
 * The module's own functions by name, each with whether it is exported: function declarations, and
 * `const` bindings of an arrow function or a function expression. A default export that has no
 * local name is kept under `default`. Also every name the module itself exports, mapped to the local
 * binding it exports (a function, or an import passed on), since an import names the export; and
 * what the module re-exports from another relative module, by name and through `export *`.
 *
 * @param {import('typescript').SourceFile} file
 * @returns {{ functions: Map<string, { node: import('typescript').Node, exported: boolean }>, exportedAs: Map<string, string>, reexports: Map<string, { from: string, name: string }>, stars: string[] }}
 */
function moduleFunctions(file) {
  const functions = new Map()
  const exportedLater = new Set()
  const exportedAs = new Map()
  const reexports = new Map()
  const stars = []
  for (const statement of file.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.body) {
      const name = statement.name?.text ?? (exportedAsDefault(statement) ? 'default' : undefined)
      if (name === undefined) continue
      functions.set(name, { node: statement, exported: exported(statement) })
      if (exported(statement)) exportedAs.set(exportedAsDefault(statement) ? 'default' : name, name)
    } else if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      const value = bare(statement.expression)
      if (ts.isIdentifier(value)) {
        exportedLater.add(value.text)
        exportedAs.set('default', value.text)
      } else if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) {
        functions.set('default', { node: value, exported: true })
        exportedAs.set('default', 'default')
      }
    } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier) {
      const from = relativeSpecifier(statement.moduleSpecifier)
      if (from === undefined || statement.isTypeOnly) continue
      if (!statement.exportClause) stars.push(from)
      else if (ts.isNamedExports(statement.exportClause))
        for (const specifier of statement.exportClause.elements) {
          if (specifier.isTypeOnly) continue
          reexports.set(specifier.name.text, {
            from,
            name: (specifier.propertyName ?? specifier.name).text
          })
        }
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (exported(statement) && ts.isIdentifier(declaration.name))
          exportedAs.set(declaration.name.text, declaration.name.text)
        const init = declaration.initializer && bare(declaration.initializer)
        if (
          ts.isIdentifier(declaration.name) &&
          init &&
          (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
        )
          functions.set(declaration.name.text, { node: init, exported: exported(statement) })
      }
    } else if (
      ts.isExportDeclaration(statement) &&
      !statement.moduleSpecifier &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      for (const specifier of statement.exportClause.elements) {
        const local = (specifier.propertyName ?? specifier.name).text
        exportedLater.add(local)
        exportedAs.set(specifier.name.text, local)
      }
    }
  }
  for (const name of exportedLater) {
    const fn = functions.get(name)
    if (fn) fn.exported = true
  }
  return { functions, exportedAs, reexports, stars }
}

/**
 * Everything wrong with one guard module.
 *
 * @param {string} path Reported path; its extension decides whether the text is read as TSX.
 * @param {string} source The module's text.
 * @param {{ entries?: string[], also?: string[], alone?: boolean }} [options] `entries`, the functions
 * that run when the guard checks (default, the exported ones); `also`, more such functions, which
 * another listed module reaches through an import; `alone: false` leaves out the findings about the
 * module as a whole, for a caller that judges several modules as one guard.
 * @returns {{ findings: Array<{ path: string, line: number, rule: string, detail: string }>, entries: string[], facts: { strings: boolean, symbols: boolean, jestKey: boolean, enumerable: boolean }, crossings: Array<{ from: string, name: string }> }}
 * The findings, the entries that are functions of this module, what it captures, and the names it
 * reaches through a relative import.
 */
export function guardShape(path, source, options = {}) {
  const kind = path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, kind)
  const declared = declaredNames(file)
  const { functions, exportedAs, reexports, stars } = moduleFunctions(file)
  const found = new Map()
  const report = (node, rule, detail) => {
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1
    found.set(`${line}\u0000${rule}\u0000${detail}`, { path, line, rule, detail })
  }
  const text = (node) => {
    const raw = node.getText(file).replace(/\s+/g, ' ')
    return raw.length > 60 ? `${raw.slice(0, 57)}...` : raw
  }

  // Names the module imports from a relative module: `local` -> { from, name }, where `name` is
  // what the other module exports, `default` for a default import.
  const imports = new Map()
  for (const statement of file.statements) {
    const clause = ts.isImportDeclaration(statement) ? statement.importClause : undefined
    const from = relativeSpecifier(statement.moduleSpecifier)
    if (!clause || clause.isTypeOnly || from === undefined) continue
    if (clause.name) imports.set(clause.name.text, { from, name: 'default' })
    if (!clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) continue
    for (const specifier of clause.namedBindings.elements) {
      if (specifier.isTypeOnly) continue
      imports.set(specifier.name.text, {
        from,
        name: (specifier.propertyName ?? specifier.name).text
      })
    }
  }

  // A name another module imports from this one is, as in ESM: what this module re-exports under
  // that name; else what it exports itself, a function here or an import it passes on; else what an
  // `export *` gives. A local function the module does not export is never the import's target.
  const crossings = new Map()
  const forward = (target) => crossings.set(`\u0000${target.from}\u0000${target.name}`, target)
  const also = []
  for (const name of options.also ?? []) {
    const local = exportedAs.get(name)
    if (reexports.has(name)) forward(reexports.get(name))
    else if (local === undefined) for (const from of stars) forward({ from, name })
    else if (functions.has(local)) also.push(local)
    else if (imports.has(local)) forward(imports.get(local))
  }
  const entries = [
    ...(options.entries?.filter((name) => functions.has(name)) ??
      [...functions].filter(([, fn]) => fn.exported).map(([name]) => name)),
    ...also
  ]

  // The functions that run when the guard checks: the entries and what they reach by name.
  // A name imported from another module is reported as reached there, for a caller that lists it.
  const reached = new Set()
  const queue = [...entries]
  while (queue.length > 0) {
    const name = queue.pop()
    if (reached.has(name) || !functions.has(name) || STRYKER.test(name)) continue
    reached.add(name)
    walk(functions.get(name).node, (node) => {
      if (!ts.isIdentifier(node) || namesSomething(node)) return
      if (functions.has(node.text)) queue.push(node.text)
      else if (imports.has(node.text)) crossings.set(node.text, imports.get(node.text))
    })
  }

  const inspect = (node) => {
    if (
      ts.isCallExpression(node) ||
      ts.isNewExpression(node) ||
      ts.isTaggedTemplateExpression(node)
    ) {
      const callee = bare(ts.isTaggedTemplateExpression(node) ? node.tag : node.expression)
      if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))
        report(node, 'member-call', text(callee))
    } else if (ts.isIdentifier(node)) {
      if (!declared.has(node.text) && !NOT_LOOKED_UP.has(node.text) && !namesSomething(node))
        report(node, 'global-read', node.text)
    } else if (ts.isForOfStatement(node)) {
      report(node, 'iteration', node.awaitModifier ? 'for await...of' : 'for...of')
    } else if (ts.isForInStatement(node)) {
      report(node, 'iteration', 'for...in')
    } else if (ts.isSpreadElement(node)) {
      report(node, 'iteration', 'spread')
    } else if (ts.isSpreadAssignment(node)) {
      report(node, 'iteration', 'object spread')
    } else if (ts.isArrayBindingPattern(node)) {
      report(node, 'iteration', 'array destructuring')
    } else if (
      ts.isBindingElement(node) &&
      node.dotDotDotToken &&
      ts.isObjectBindingPattern(node.parent)
    ) {
      report(node, 'iteration', 'object rest')
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isArrayLiteralExpression(bare(node.left))
    ) {
      report(node, 'iteration', 'array destructuring')
    } else if (ts.isYieldExpression(node) && node.asteriskToken) {
      report(node, 'iteration', 'yield*')
    }
  }
  for (const name of reached) walk(functions.get(name).node, inspect)

  // What a name refers to where it is read, resolved by scope as TypeScript binds it. Without the
  // standard library a global has no declaration, so a name that resolves to nothing is the global.
  // The program is given the parsed module under a fixed name, never the configured path: TypeScript
  // normalizes a root path before asking for it, so `./src/g.ts` would not match `src/g.ts`.
  const root = kind === ts.ScriptKind.TSX ? '/guard.tsx' : '/guard.ts'
  const program = ts.createProgram({
    rootNames: [root],
    options: { noLib: true, noResolve: true, types: [] },
    host: {
      ...ts.createCompilerHost({}),
      getSourceFile: (name) => (name === root ? file : undefined),
      fileExists: (name) => name === root,
      readFile: () => undefined,
      writeFile: () => {}
    }
  })
  // A program without the module would resolve every name to nothing, and so read every name as a
  // global: refuse to run rather than judge the module that way.
  if (program.getSourceFile(root) !== file)
    throw new Error(`${path}: could not bind the module's names.`)
  const checker = program.getTypeChecker()
  const isGlobal = (node, name) =>
    ts.isIdentifier(node) &&
    node.text === name &&
    (checker.getSymbolAtLocation(node)?.declarations ?? []).length === 0
  // The initializer of the module-level `const` a name resolves to where it is read, if it is one.
  const constant = (node) => {
    const declarations = checker.getSymbolAtLocation(node)?.declarations ?? []
    const declaration = declarations.length === 1 ? declarations[0] : undefined
    if (
      declaration === undefined ||
      !ts.isVariableDeclaration(declaration) ||
      !ts.isIdentifier(declaration.name) ||
      !declaration.initializer ||
      !(declaration.parent.flags & ts.NodeFlags.Const) ||
      declaration.parent.parent.parent !== file
    )
      return undefined
    return declaration.initializer
  }

  // `Symbol.for`, read directly, through a module-level `const` of it, or by a reflective read of `Symbol`.
  const symbolFor = (expression, depth = 0) => {
    const callee = original(expression)
    if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
      const key = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isStringLiteralLike(original(callee.argumentExpression)) &&
          original(callee.argumentExpression).text
      return key === 'for' && isGlobal(original(callee.expression), 'Symbol')
    }
    if (ts.isCallExpression(callee)) {
      const [owner, key] = callee.arguments.map(original)
      return (
        owner !== undefined &&
        isGlobal(owner, 'Symbol') &&
        key !== undefined &&
        ts.isStringLiteralLike(key) &&
        key.text === 'for'
      )
    }
    if (ts.isIdentifier(callee) && depth < 8) {
      const init = constant(callee)
      return init !== undefined && symbolFor(init, depth + 1)
    }
    return false
  }

  // `Owner.method` for a binding element or an assignment target that takes `method` out of the identifier
  // `Owner`: `const { method } = Owner`, `const { method: m } = Owner`, `({ method } = Owner)`, `function f({ method } = Owner)`.
  const destructured = (node) => {
    let key
    let source
    if (
      ts.isBindingElement(node) &&
      !node.dotDotDotToken &&
      ts.isObjectBindingPattern(node.parent) &&
      (ts.isVariableDeclaration(node.parent.parent) || ts.isParameter(node.parent.parent))
    ) {
      key = node.propertyName ?? node.name
      source = node.parent.parent.initializer
    } else if (
      (ts.isShorthandPropertyAssignment(node) || ts.isPropertyAssignment(node)) &&
      ts.isObjectLiteralExpression(node.parent) &&
      ts.isBinaryExpression(node.parent.parent) &&
      node.parent.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      original(node.parent.parent.left) === node.parent
    ) {
      key = node.name
      source = node.parent.parent.right
    }
    if (key === undefined || source === undefined || !ts.isIdentifier(key)) return undefined
    const owner = original(source)
    return ts.isIdentifier(owner) ? `${owner.text}.${key.text}` : undefined
  }

  // The key count and the exempt jest key, over the whole module.
  const named = new Set()
  const facts = { strings: false, symbols: false, jestKey: false, enumerable: false }
  walk(file, (node) => {
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression))
      named.add(`${node.expression.text}.${node.name.text}`)
    // A method taken out of its owner by destructuring, renamed or not, is a read of `Owner.method`.
    const taken = destructured(node)
    if (taken !== undefined) named.add(taken)
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'enumerable')
      facts.enumerable = true
    if (!ts.isStringLiteralLike(node)) return
    // A capture through a reflective read names the method as a string.
    named.add(node.text)
    if (node.text === 'enumerable') facts.enumerable = true
    if (node.text === JEST_KEY) {
      const argument = asWritten(node)
      const call = argument.parent
      if (ts.isCallExpression(call) && call.arguments[0] === argument && symbolFor(call.expression))
        facts.jestKey = true
      else report(node, 'jest-key', 'read as text, not as the symbol `Symbol.for` returns for it')
    }
  })
  facts.strings = [
    'Object.getOwnPropertyNames',
    'getOwnPropertyNames',
    'Reflect.ownKeys',
    'ownKeys'
  ].some((name) => named.has(name))
  facts.symbols = [
    'Object.getOwnPropertySymbols',
    'getOwnPropertySymbols',
    'Reflect.ownKeys',
    'ownKeys'
  ].some((name) => named.has(name))
  const findings = [...found.values()]
  if (options.alone !== false) findings.push(...moduleFindings(path, facts))
  return {
    findings: findings.sort((a, b) => a.line - b.line),
    entries,
    facts,
    crossings: [...crossings.values()]
  }
}

/**
 * The findings about what a guard captures as a whole: its key listings and the exempt jest key.
 *
 * @param {string} path The module the findings name.
 * @param {{ strings: boolean, symbols: boolean, jestKey: boolean, enumerable: boolean }} facts
 * @returns {Array<{ path: string, line: number, rule: string, detail: string }>}
 */
function moduleFindings(path, facts) {
  const findings = []
  const add = (rule, detail) => findings.push({ path, line: 1, rule, detail })
  if (!facts.strings)
    add('key-count', 'no Object.getOwnPropertyNames or Reflect.ownKeys: string keys go uncounted')
  if (!facts.symbols)
    add('key-count', 'no Object.getOwnPropertySymbols or Reflect.ownKeys: symbol keys go uncounted')
  if (facts.jestKey && !facts.enumerable)
    add('jest-key', 'exempt with no read of `enumerable`, so it is exempt even when enumerable')
  return findings
}

/**
 * Scans the configured guard modules from the working directory. Listed together, the modules are one
 * guard: a key listing or a read of `enumerable` in any of them counts for all.
 *
 * @param {string} configPath
 * @returns {Array<{ path: string, line: number, rule: string, detail: string }>}
 */
export function scan(configPath) {
  const config = loadConfig(configPath)
  const sources = new Map(config.guards.map((path) => [path, readFileSync(path, 'utf8')]))
  const listed = new Map(config.guards.map((path) => [resolve(path), path]))
  // A function one listed module reaches through an import runs at check time in the other one too.
  const also = new Map(config.guards.map((path) => [path, new Set()]))
  const results = new Map()
  let changed = true
  while (changed) {
    changed = false
    for (const path of config.guards) {
      const result = guardShape(path, sources.get(path), {
        entries: config.entries,
        also: [...also.get(path)],
        alone: false
      })
      results.set(path, result)
      for (const crossing of result.crossings) {
        const target = importedModule(listed, path, crossing.from)
        if (target !== undefined && !also.get(target).has(crossing.name)) {
          also.get(target).add(crossing.name)
          changed = true
        }
      }
    }
  }
  const findings = []
  const seen = new Set()
  const facts = { strings: false, symbols: false, jestKey: false, enumerable: false }
  for (const result of results.values()) {
    findings.push(...result.findings)
    for (const name of result.entries) seen.add(name)
    for (const fact of Object.keys(facts)) facts[fact] ||= result.facts[fact]
  }
  findings.push(...moduleFindings(config.guards[0], facts))
  for (const name of config.entries ?? []) {
    if (!seen.has(name))
      findings.push({
        path: configPath,
        line: 1,
        rule: 'stale-entry',
        detail: `${name} is no function of a guard module`
      })
  }
  return findings
}

/**
 * The listed guard module a relative import names, if any.
 *
 * @param {Map<string, string>} listed Absolute path -> the path as configured.
 * @param {string} from The importing module, as configured.
 * @param {string} specifier The import's module specifier.
 * @returns {string | undefined}
 */
function importedModule(listed, from, specifier) {
  const base = resolve(dirname(from), specifier)
  const stem = base.replace(/\.[cm]?js$/, '')
  const candidates = [
    base,
    `${stem}.ts`,
    `${stem}.tsx`,
    `${stem}.mts`,
    `${stem}.cts`,
    join(base, 'index.ts')
  ]
  for (const candidate of candidates) if (listed.has(candidate)) return listed.get(candidate)
  return undefined
}

/** Runs the scan and prints the report. */
function main() {
  const args = process.argv.slice(2)
  const json = args.includes('--json')
  const configPath = args.find((a) => a !== '--json') ?? 'scripts/guard-shape.json'
  const findings = scan(configPath)
  if (json) {
    console.log(JSON.stringify({ findings }))
    return
  }
  for (const { path, line, rule, detail } of findings)
    console.log(`${path}:${line} ${rule}: ${detail}`)
  console.log(`\n${findings.length} finding(s) in the guard's shape.`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    main()
  } catch (error) {
    console.error(`✖ ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
  }
}
