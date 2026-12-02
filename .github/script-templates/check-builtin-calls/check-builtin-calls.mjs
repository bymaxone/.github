#!/usr/bin/env node
/**
 * @fileoverview Lists every call in the library sources that goes through the host's built-ins: a
 * static call on a global (`Object.keys(x)`, `JSON.parse(s)`) and a call of a method name that a
 * built-in prototype has (`xs.map(f)`, `s.startsWith(p)`). Each one is listed unless the exemption
 * file names it with a reason, and an exemption that no call matches any more is listed as stale.
 * Report-only by default; `--strict` exits 1 when anything is listed.
 * @layer scripts
 *
 * Why: code that calls a built-in at run time takes whatever the host holds under that name at that
 * moment. A library that guards its realm needs to know every such call it makes, so the inventory is
 * explicit and a new call has to be accepted, with a reason, before it passes `--strict`.
 *
 * What is a finding, over every non-spec, non-declaration `.ts`/`.tsx` under the roots:
 *   - static: `X.name(...)` where X is an identifier that names a global object or function
 *     (`Object`, `Array`, `JSON`, `Math`, `Reflect`, `Number`, `Promise`, ...). Reported as
 *     `static Object.keys`; exempt one global at a time (`"Object"` covers every `Object.*` call).
 *   - method: `x.name(...)` or `x?.name(...)` or `x['name'](...)` where `name` is a method name some
 *     built-in prototype has. Reported as `method map`; exempt one name at a time, optionally for
 *     the listed files only.
 *
 * Where the names come from: at scan time, `Object.getOwnPropertyNames` over the prototypes of Object,
 * Function, Array, String, Number, Boolean, Symbol, BigInt, Date, RegExp, Error, Promise, Map, Set,
 * WeakMap, WeakSet, ArrayBuffer, DataView and the shared typed-array prototype, minus `constructor`
 * and names that start with `__`. The globals are the capitalised own names of `globalThis` that hold
 * an object or a function. The result therefore depends on the Node that runs the script: run it on
 * the Node the repository pins. The report prints the version and the counts, and warns, without
 * failing, when the running major differs from the pin read from `.nvmrc` or `engines.node`.
 *
 * Code Stryker instrumented is read as the original: the mutant side of each `stryMutAct_*()`
 * conditional is skipped, and its `stry*` helpers are neither followed nor reported.
 *
 * Exemptions, `scripts/builtin-calls.exempt.json` (or `--config <path>`; a missing file means none):
 *   {
 *     "roots": ["src"],                                       // optional, default ["src"]
 *     "static":  { "Object": "<reason>" },                    // one entry per global
 *     "methods": { "map": { "reason": "<why>", "files": ["src/x.ts"] } }   // "files" optional
 *   }
 * A reason is required and must not be empty. An entry is stale when no call matches it: a global
 * or a name with no call left, or a file under `files` that no longer calls the name.
 *
 * Usage: `node scripts/check-builtin-calls.mjs [--root <dir>] [--config <path>] [--strict] [--json]`.
 * Exit status: 0 whatever is found (1 under `--strict` when anything is listed or stale), 2 when the
 * scan cannot run (a root without the source directories, an unreadable or malformed configuration).
 *
 * Known limits: the scan is syntactic and has no receiver type, so `.map` on an array and on a type
 * of your own are the same finding; an alias (`const keys = Object.keys`), a destructured binding
 * and a computed key are not seen; a local that shadows a global's name is read as the global.
 */

import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

/** The helpers Stryker adds to an instrumented module: its prefix and the hex id of the run, so a name of the library's own that only starts alike is source. */
const STRYKER = /^stry(?:MutAct|Cov|NS)_[0-9a-f]+$/

/** The built-ins whose prototype methods are listed. */
const BUILT_INS = [
  Object,
  Function,
  Array,
  String,
  Number,
  Boolean,
  Symbol,
  BigInt,
  Date,
  RegExp,
  Error,
  Promise,
  Map,
  Set,
  WeakMap,
  WeakSet,
  ArrayBuffer,
  DataView
]

/**
 * The method names built-in prototypes have in the running Node, and the globals that can be called
 * statically.
 *
 * @returns {{ methods: Set<string>, globals: Set<string> }}
 */
export function enumerateBuiltIns() {
  const prototypes = [
    ...BUILT_INS.map((ctor) => ctor.prototype),
    Object.getPrototypeOf(Uint8Array.prototype)
  ]
  const methods = new Set(
    prototypes
      .flatMap((proto) => Object.getOwnPropertyNames(proto))
      .filter((name) => name !== 'constructor' && !name.startsWith('__'))
  )
  const globals = new Set(
    Object.getOwnPropertyNames(globalThis).filter(
      (name) => /^[A-Z]/.test(name) && ['object', 'function'].includes(typeof globalThis[name])
    )
  )
  return { methods, globals }
}

/**
 * The expression under any parentheses, type assertions and non-null assertions, and under what
 * Stryker wraps around it: the original side of a switch and the value of a coverage comma.
 */
function bare(node) {
  let inner = node
  for (;;) {
    if (
      ts.isParenthesizedExpression(inner) ||
      ts.isAsExpression(inner) ||
      ts.isSatisfiesExpression(inner) ||
      ts.isTypeAssertionExpression(inner) ||
      ts.isNonNullExpression(inner)
    )
      inner = inner.expression
    else if (ts.isConditionalExpression(inner) && isStryker(bare(inner.condition)))
      inner = inner.whenFalse
    else if (
      ts.isBinaryExpression(inner) &&
      inner.operatorToken.kind === ts.SyntaxKind.CommaToken &&
      isStryker(bare(inner.left))
    )
      inner = inner.right
    else return inner
  }
}

/** Whether a node is a call of one of Stryker's helpers. */
function isStryker(node) {
  return (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    STRYKER.test(node.expression.text)
  )
}

/** Whether a node is one of the three functions Stryker declares at the top of an instrumented module. */
function isHelperDeclaration(node) {
  return (
    ts.isFunctionDeclaration(node) &&
    ts.isSourceFile(node.parent) &&
    node.name !== undefined &&
    STRYKER.test(node.name.text)
  )
}

/**
 * Visits a node and its descendants as the original source had them: types are skipped, and so are
 * Stryker's helper functions and calls and the mutant side of each of its switches.
 *
 * @param {import('typescript').Node} node
 * @param {(node: import('typescript').Node) => void} visit
 */
function walk(node, visit) {
  if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return
  if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return
  if (isStryker(node)) return
  if (isHelperDeclaration(node)) return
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
 * The name a call's callee asks for, when it is a member access.
 *
 * @param {import('typescript').CallExpression} call
 * @returns {{ owner: import('typescript').Expression, name: string } | undefined}
 */
function member(call) {
  const callee = bare(call.expression)
  if (ts.isPropertyAccessExpression(callee))
    return { owner: bare(callee.expression), name: callee.name.text }
  if (
    ts.isElementAccessExpression(callee) &&
    ts.isStringLiteralLike(bare(callee.argumentExpression))
  )
    return { owner: bare(callee.expression), name: bare(callee.argumentExpression).text }
  return undefined
}

/**
 * Every static call on a global and every call of a built-in method name in one source.
 *
 * @param {string} path Reported path; its extension decides whether the text is read as TSX.
 * @param {string} source
 * @param {{ methods: Set<string>, globals: Set<string> }} builtIns
 * @returns {Array<{ path: string, line: number, kind: 'static' | 'method', owner?: string, name: string }>}
 */
export function builtinCalls(path, source, builtIns) {
  const kind = path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, kind)
  const found = []
  walk(file, (node) => {
    if (!ts.isCallExpression(node)) return
    const callee = member(node)
    if (callee === undefined) return
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1
    if (ts.isIdentifier(callee.owner) && builtIns.globals.has(callee.owner.text))
      found.push({ path, line, kind: 'static', owner: callee.owner.text, name: callee.name })
    else if (builtIns.methods.has(callee.name))
      found.push({ path, line, kind: 'method', name: callee.name })
  })
  return found
}

/**
 * Reads the exemption file.
 *
 * @param {string | undefined} path A missing file means no exemptions.
 * @returns {{ roots: string[], statics: Map<string, string>, methods: Map<string, { reason: string, files: string[] | undefined }> }}
 * @throws {Error} When the file is not valid or an entry has no reason.
 */
export function loadExemptions(path) {
  const empty = { roots: ['src'], statics: new Map(), methods: new Map() }
  if (path === undefined || !existsSync(path)) return empty
  const raw = JSON.parse(readFileSync(path, 'utf8'))
  const fail = (what) => {
    throw new Error(`${path}: ${what}`)
  }
  const object = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
  if (!object(raw)) fail('the file must hold an object.')
  const roots = raw.roots ?? ['src']
  if (!Array.isArray(roots) || roots.length === 0 || !roots.every((r) => typeof r === 'string'))
    fail('"roots" must be a non-empty array of directories.')
  const reason = (value, where) => {
    if (typeof value !== 'string' || value.trim() === '') fail(`${where} needs a non-empty reason.`)
    return value
  }
  const statics = new Map()
  for (const [name, why] of Object.entries(object(raw.static) ? raw.static : {}))
    statics.set(name, reason(why, `static "${name}"`))
  if (raw.static !== undefined && !object(raw.static)) fail('"static" must be an object.')
  if (raw.methods !== undefined && !object(raw.methods)) fail('"methods" must be an object.')
  const methods = new Map()
  for (const [name, entry] of Object.entries(raw.methods ?? {})) {
    if (!object(entry)) fail(`method "${name}" must be an object with a reason.`)
    const files = entry.files
    if (
      files !== undefined &&
      (!Array.isArray(files) || !files.every((f) => typeof f === 'string'))
    )
      fail(`method "${name}": "files" must be an array of paths.`)
    methods.set(name, { reason: reason(entry.reason, `method "${name}"`), files })
  }
  return { roots, statics, methods }
}

/**
 * The scanned sources under a directory, specs and declarations left out.
 *
 * @param {string} dir
 * @returns {string[]}
 */
function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(path)
    return /\.tsx?$/.test(entry.name) && !/\.(spec|test|e2e-spec|d)\.tsx?$/.test(entry.name)
      ? [path]
      : []
  })
}

/**
 * Applies the exemptions to the calls found.
 *
 * @param {ReturnType<typeof builtinCalls>} calls
 * @param {ReturnType<typeof loadExemptions>} exemptions
 * @returns {{ findings: typeof calls, stale: Array<{ kind: 'static' | 'method', name: string, file?: string }> }}
 */
export function judge(calls, exemptions) {
  const findings = []
  const usedStatic = new Set()
  const usedMethod = new Set()
  const usedFile = new Set()
  for (const call of calls) {
    if (call.kind === 'static') {
      if (exemptions.statics.has(call.owner)) usedStatic.add(call.owner)
      else findings.push(call)
      continue
    }
    const entry = exemptions.methods.get(call.name)
    if (entry === undefined) findings.push(call)
    else if (entry.files === undefined || entry.files.includes(call.path)) {
      usedMethod.add(call.name)
      usedFile.add(`${call.name}\0${call.path}`)
    } else findings.push(call)
  }
  const stale = []
  for (const name of exemptions.statics.keys())
    if (!usedStatic.has(name)) stale.push({ kind: 'static', name })
  for (const [name, entry] of exemptions.methods) {
    if (!usedMethod.has(name)) stale.push({ kind: 'method', name })
    else
      for (const file of entry.files ?? [])
        if (!usedFile.has(`${name}\0${file}`)) stale.push({ kind: 'method', name, file })
  }
  return { findings, stale }
}

/**
 * The major version a repository pins, from `.nvmrc` or `engines.node`.
 *
 * @param {string} root
 * @returns {{ major: number, from: string } | undefined}
 */
export function pinnedNode(root) {
  const nvmrc = join(root, '.nvmrc')
  if (existsSync(nvmrc)) {
    const major = /(\d+)/.exec(readFileSync(nvmrc, 'utf8'))?.[1]
    if (major !== undefined) return { major: Number(major), from: '.nvmrc' }
  }
  const manifest = join(root, 'package.json')
  if (existsSync(manifest)) {
    try {
      const range = JSON.parse(readFileSync(manifest, 'utf8'))?.engines?.node
      const major = typeof range === 'string' ? /(\d+)/.exec(range)?.[1] : undefined
      if (major !== undefined) return { major: Number(major), from: 'engines.node' }
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * Runs the scan.
 *
 * @param {{ root: string, config?: string }} options
 * @returns {{ node: string, counts: { methods: number, globals: number, files: number }, warning?: string, calls: number, findings: ReturnType<typeof judge>['findings'], stale: ReturnType<typeof judge>['stale'] }}
 * @throws {Error} When a root is missing or the exemptions cannot be read.
 */
export function scan({ root, config }) {
  const exemptions = loadExemptions(config)
  const builtIns = enumerateBuiltIns()
  const files = exemptions.roots.flatMap((dir) => {
    const path = resolve(root, dir)
    if (!existsSync(path)) throw new Error(`${dir}: no such directory under ${root}.`)
    return sources(path)
  })
  const calls = files
    .sort()
    .flatMap((path) =>
      builtinCalls(relative(root, path).split(sep).join('/'), readFileSync(path, 'utf8'), builtIns)
    )
  const { findings, stale } = judge(calls, exemptions)
  const pin = pinnedNode(root)
  const major = Number(process.versions.node.split('.')[0])
  return {
    node: process.version,
    counts: { methods: builtIns.methods.size, globals: builtIns.globals.size, files: files.length },
    ...(pin !== undefined && pin.major !== major
      ? {
          warning: `Node ${major} is running but ${pin.from} pins ${pin.major}; the lists below come from Node ${major}.`
        }
      : {}),
    calls: calls.length,
    findings,
    stale
  }
}

/** The report as lines. */
function lines(result) {
  const out = [
    `check-builtin-calls: Node ${result.node}, ${result.counts.methods} built-in method names, ${result.counts.globals} globals, ${result.counts.files} file(s) scanned.`
  ]
  if (result.warning) out.push(`warning: ${result.warning}`)
  for (const f of result.findings)
    out.push(
      `${f.path}:${f.line} ${f.kind} ${f.kind === 'static' ? `${f.owner}.${f.name}` : f.name}`
    )
  for (const s of result.stale)
    out.push(`stale ${s.kind} exemption: ${s.name}${s.file ? ` in ${s.file}` : ''}`)
  const globals = new Set(result.findings.filter((f) => f.kind === 'static').map((f) => f.owner))
  const names = new Set(result.findings.filter((f) => f.kind === 'method').map((f) => f.name))
  out.push(
    `\n${result.findings.length} unlisted call(s) of ${result.calls} built-in call(s): ${globals.size} global(s) and ${names.size} method name(s) to list; ${result.stale.length} stale exemption(s).`
  )
  return out
}

/** Runs the command. */
function main(argv) {
  const args = { root: '.', config: undefined, strict: false, json: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--strict') args.strict = true
    else if (argv[i] === '--json') args.json = true
    else if (argv[i] === '--root' || argv[i] === '--config') {
      if (argv[i + 1] === undefined) throw new Error(`${argv[i]} needs a value.`)
      args[argv[i].slice(2)] = argv[++i]
    } else throw new Error(`Unknown argument ${argv[i]}.`)
  }
  const result = scan({
    root: args.root,
    config: args.config ?? join(args.root, 'scripts', 'builtin-calls.exempt.json')
  })
  if (args.json) console.log(JSON.stringify(result, null, 2))
  else console.log(lines(result).join('\n'))
  if (args.strict && (result.findings.length > 0 || result.stale.length > 0)) return 1
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    console.error(`✖ ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
  }
}
