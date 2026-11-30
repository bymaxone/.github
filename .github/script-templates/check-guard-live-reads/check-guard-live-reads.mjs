#!/usr/bin/env node
/**
 * @fileoverview Lists every place in the library sources, outside the guard module, that reads a
 * guarded global by name at run time. Report-only: it prints what it finds and exits 0.
 * @layer scripts
 *
 * A guard compares a fixed set of global bindings with a baseline when it checks. A source that
 * reads one of those globals by name at each use takes whatever the global holds at that moment,
 * after the check, so every such read outside the guard module is listed. A read is an identifier in
 * a value position: a call, `new`, `instanceof`, `extends`, `typeof`, a property read off it, a
 * shorthand property, or the value itself. A type, an interface, an `implements` clause, a property
 * name, a declaration's own name and an import or export specifier read nothing and are skipped.
 *
 * Sites that read a global once while the module loads, before host code runs, are exempt by
 * pattern, per file, in the configuration. Each pattern must still match: one that matches nothing
 * is listed as stale, so the exemptions cannot outlive the code they describe.
 *
 * Configuration, `scripts/guard-live-reads.json`:
 *   {
 *     "guard": "src/server/utils/prototype-guard.ts",   // the module allowed to read the globals
 *     "globals": "GLOBALS",                              // a `const NAME = ['A', ...]` in the guard,
 *                                                        // or the names as an array
 *     "roots": ["src"],                                  // optional, default ["src"]
 *     "loadTime": { "src/observability/health.ts": ["<regex>", ...] }   // optional
 *   }
 *
 * A read through the global object by another spelling, `globalThis.Name`, `global.Name` or
 * `globalThis['Name']`, is a live read too and is listed.
 *
 * Known limits: a read through an alias of the global object (`const g = globalThis; g.Name`) or a
 * computed key is not seen. A local binding that shadows a guarded name is listed as if it were the
 * global: a false positive is the safe side for a report, and renaming the local clears it.
 */

import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

/** The configuration file: the first argument, or the default path. */
const CONFIG = process.argv[2] ?? 'scripts/guard-live-reads.json'

/**
 * Reads the configuration and resolves the guarded names.
 *
 * @returns {{ guard: string, globals: Set<string>, roots: string[], loadTime: Record<string, RegExp[]> }}
 * @throws {Error} When the file, the guard or the list of names cannot be read.
 */
function loadConfig() {
  const raw = JSON.parse(readFileSync(CONFIG, 'utf8'))
  if (typeof raw.guard !== 'string')
    throw new Error(`${CONFIG}: "guard" must name the guard module.`)
  let names = raw.globals
  if (typeof names === 'string') {
    if (!/^\w+$/.test(names))
      throw new Error(`${CONFIG}: "globals" must be an identifier or an array of names.`)
    const guard = readFileSync(raw.guard, 'utf8')
    const list = new RegExp(`const ${names}\\b[^=]*=\\s*\\[([^\\]]*)\\]`).exec(guard)?.[1]
    if (list === undefined)
      throw new Error(
        `${raw.guard}: no \`const ${names} = [...]\` to read the guarded globals from.`
      )
    names = [...list.matchAll(/'(\w+)'|"(\w+)"/g)].map((m) => m[1] ?? m[2])
  }
  if (!Array.isArray(names) || names.length === 0)
    throw new Error(`${CONFIG}: no guarded global to look for.`)
  const loadTime = Object.fromEntries(
    Object.entries(raw.loadTime ?? {}).map(([file, patterns]) => [
      file,
      patterns.map((p) => new RegExp(p, 'gm'))
    ])
  )
  return { guard: raw.guard, globals: new Set(names), roots: raw.roots ?? ['src'], loadTime }
}

/**
 * Lists the TypeScript sources under a directory, specs and declarations left out.
 *
 * @param {string} dir Directory relative to the working directory.
 * @returns {string[]} Paths relative to the working directory.
 */
function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sources(path)
    return /\.tsx?$/.test(entry.name) && !/\.(spec|test|d)\.tsx?$/.test(entry.name) ? [path] : []
  })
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
      ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isClassDeclaration(parent)) &&
      parent.name === node) ||
    ts.isImportSpecifier(parent) ||
    ts.isExportSpecifier(parent)
  )
}

/** The names under which the global object itself is reachable. */
const GLOBAL_OBJECTS = new Set(['globalThis', 'global'])

/**
 * The global a member read of the global object names: `globalThis.X`, `global.X`,
 * `globalThis['X']`, with or without `?.`.
 *
 * @param {import('typescript').Node} node
 * @returns {string | undefined} The member name, or `undefined` when the node is not such a read.
 */
function globalMember(node) {
  if (ts.isPropertyAccessExpression(node)) {
    return ts.isIdentifier(node.expression) && GLOBAL_OBJECTS.has(node.expression.text)
      ? node.name.text
      : undefined
  }
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return ts.isIdentifier(node.expression) && GLOBAL_OBJECTS.has(node.expression.text)
      ? node.argumentExpression.text
      : undefined
  }
  return undefined
}

/**
 * Every read of a guarded global in a value position.
 *
 * @param {string} path Reported path; its extension decides whether the text is read as TSX.
 * @param {string} source The text, with load-time sites already blanked.
 * @param {Set<string>} globals The guarded names.
 * @returns {Array<{ path: string, line: number, name: string }>}
 */
export function liveReads(path, source, globals) {
  const kind = path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, kind)
  const found = []
  const visit = (node) => {
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return
    if (ts.isHeritageClause(node) && node.token === ts.SyntaxKind.ImplementsKeyword) return
    if (ts.isIdentifier(node) && globals.has(node.text) && !namesSomething(node)) {
      found.push({
        path,
        line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
        name: node.text
      })
    }
    const member = globalMember(node)
    if (member !== undefined && globals.has(member)) {
      found.push({
        path,
        line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
        name: member
      })
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

/**
 * Blanks each load-time site with spaces of the same length, so the lines and columns of every
 * other read stay where they were.
 *
 * @param {string} source
 * @param {RegExp[]} patterns
 * @returns {{ text: string, unmatched: string[] }}
 */
export function blankLoadTime(source, patterns) {
  const unmatched = []
  let text = source
  for (const pattern of patterns) {
    let hit = false
    text = text.replace(pattern, (m) => {
      hit = true
      return m.replace(/[^\n]/g, ' ')
    })
    if (!hit) unmatched.push(pattern.source)
  }
  return { text, unmatched }
}

/** Runs the scan from the working directory and prints the report. */
function main() {
  const config = loadConfig()
  const files = config.roots.flatMap(sources).filter((path) => path !== join(config.guard))
  const reads = []
  const stale = []
  for (const path of files.sort()) {
    const key = relative('.', path)
    const { text, unmatched } = blankLoadTime(
      readFileSync(path, 'utf8'),
      config.loadTime[key] ?? []
    )
    stale.push(...unmatched.map((p) => `${key}: ${p}`))
    reads.push(...liveReads(key, text, config.globals))
  }
  for (const file of Object.keys(config.loadTime)) {
    if (!files.some((path) => relative('.', path) === file))
      stale.push(`${file}: the file is not scanned`)
  }

  for (const { path, line, name } of reads) console.log(`${path}:${line} ${name}`)
  for (const entry of stale) console.log(`stale load-time exemption: ${entry}`)
  console.log(
    `\n${reads.length} live read(s) of a guarded global outside ${config.guard}; ${stale.length} stale exemption(s).`
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    main()
  } catch (error) {
    console.error(`✖ ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
  }
}
