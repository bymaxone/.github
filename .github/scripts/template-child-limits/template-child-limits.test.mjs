// Guards the child processes of the scripts and specs that consuming repositories copy: every call
// carries `CHILD_LIMITS`, a timeout and SIGKILL, and a script whose child hangs fails with ETIMEDOUT.
// Layer: CI tooling. Reads the script templates as text, and runs a few of them against a git that hangs.
//
// Why: a child that never returns holds the whole job until the runner's own limit cuts it, and the
// default kill signal, SIGTERM, is ignored by a child that traps it. A timeout is also an error, not a
// status: a script that read the missing status as "no baseline" would pass on the wrong table.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const TEMPLATES = fileURLToPath(new URL('../../script-templates/', import.meta.url))

/** The calls of `node:child_process` that start a process. */
const STARTERS = new Set(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'])

/** The modules whose starters are scanned; a file that loads one any way but a named import is refused. */
const CHILD_PROCESS = new Set(['node:child_process', 'child_process'])

/** The timeout a file carries, in milliseconds: a spec or test waits on a script, so it waits longer. */
function expectedTimeout(file) {
  return /\.(test|spec)\.[cm]?[jt]s$/.test(file) ? 60_000 : 30_000
}

/**
 * The calls that may carry a limit of their own instead of `CHILD_LIMITS`, one entry per call, never per file.
 * An entry names the file, the starter and the function holding the call, and gives its reason. It admits the
 * first such call there only if that function arms a `setTimeout` whose delay is the `limit` identifier and whose
 * callback calls the `stop` function, and `stop` kills with the literal 'SIGKILL' and no other signal (read from the
 * syntax tree, so a comment naming them does not count). A second unbounded call in the same function is refused,
 * and an entry that matches no call is reported as stale.
 */
export const OWN_LIMIT = [
  {
    file: 'mutate-const-tables/mutate-const-tables.mjs',
    starter: 'spawn',
    within: 'runCommand',
    limit: 'RUN_TIMEOUT_MS',
    stop: 'stopRunning',
    reason: "runs a library's own test command, which 30 s would kill while it is valid; bounded by RUN_TIMEOUT_MS (300 s, CONST_TABLES_TIMEOUT_MS) with SIGKILL to the process group"
  }
]

/** Every node below `root`, `root` included, that satisfies `wanted`. */
function nodesIn(root, wanted) {
  const found = []
  const walk = (node) => {
    if (wanted(node)) found.push(node)
    ts.forEachChild(node, walk)
  }
  walk(root)
  return found
}

/** Whether a call is `kill(...)` or `x.kill(...)`. */
const isKill = (node) =>
  ts.isCallExpression(node) &&
  ((ts.isIdentifier(node.expression) && node.expression.text === 'kill') ||
    (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'kill'))

/**
 * Whether `holder` arms a timer on the entry's limit whose callback calls the entry's stop function, and that
 * function kills with 'SIGKILL' and sends no other signal.
 */
function boundsItself(tree, holder, entry) {
  const armed = nodesIn(
    holder,
    (node) =>
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'setTimeout' &&
      node.arguments.length >= 2 &&
      ts.isIdentifier(node.arguments[1]) &&
      node.arguments[1].text === entry.limit &&
      nodesIn(
        node.arguments[0],
        (inner) => ts.isCallExpression(inner) && ts.isIdentifier(inner.expression) && inner.expression.text === entry.stop
      ).length > 0
  )
  if (armed.length === 0) return false
  const stop = nodesIn(tree, (node) => ts.isFunctionDeclaration(node) && node.name?.text === entry.stop)[0]
  if (stop === undefined) return false
  // The signal is the last argument of `x.kill(signal)` and of `process.kill(pid, signal)`; a call without one
  // ends on the pid or on nothing, which sends SIGTERM, and a signal held in a variable cannot be read here.
  const kills = nodesIn(stop, isKill)
  const named = (call) => {
    const signal = call.arguments.at(-1)
    return signal !== undefined && ts.isStringLiteralLike(signal) && signal.text === 'SIGKILL'
  }
  return kills.length > 0 && kills.every(named)
}

/** A parsed source file, read as TypeScript when its name says so. */
function parse(file, source) {
  const kind = /\.[cm]?ts$/.test(file) ? ts.ScriptKind.TS : ts.ScriptKind.JS
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind)
}

/**
 * Whether an argument is `CHILD_LIMITS`, or an object that spreads it and lets nothing after it
 * loosen it. A shorter timeout is a tighter bound and stays; zero, a longer one, another signal and a
 * second spread do not.
 */
function holdsLimits(argument, file) {
  if (ts.isIdentifier(argument)) return argument.text === 'CHILD_LIMITS'
  if (!ts.isObjectLiteralExpression(argument)) return false
  const spread = argument.properties.findIndex(
    (entry) => ts.isSpreadAssignment(entry) && ts.isIdentifier(entry.expression) && entry.expression.text === 'CHILD_LIMITS'
  )
  if (spread < 0) return false
  return argument.properties.slice(spread + 1).every((entry) => {
    const name = entry.name !== undefined && (ts.isIdentifier(entry.name) || ts.isStringLiteral(entry.name)) ? entry.name.text : undefined
    if (name === undefined || name === 'killSignal') return false
    if (name !== 'timeout') return true
    const shorter = ts.isPropertyAssignment(entry) ? Number(entry.initializer.getText().replaceAll('_', '')) : Number.NaN
    return shorter > 0 && shorter <= expectedTimeout(file)
  })
}

/** What is wrong with the child processes a source file starts, one line each. */
export function problemsIn(file, source, own = OWN_LIMIT) {
  const tree = parse(file, source)
  const unused = new Set(own.filter((entry) => entry.file === file))
  const functionOf = (node) => {
    for (let up = node.parent; up !== undefined; up = up.parent) {
      if (ts.isFunctionDeclaration(up) && up.name !== undefined) return up
    }
    return undefined
  }
  const problems = []
  const bound = new Set()
  let constant
  const at = (node) => `${file}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1}`
  const visit = (node) => {
    if (ts.isStringLiteralLike(node) && CHILD_PROCESS.has(node.text)) {
      const clause = ts.isImportDeclaration(node.parent) ? node.parent.importClause : undefined
      const named = clause?.name === undefined && clause?.namedBindings !== undefined && ts.isNamedImports(clause.namedBindings)
      if (!named) problems.push(`${at(node)}: import the starters by name, so every call can be found`)
      for (const element of named ? clause.namedBindings.elements : []) {
        if (element.propertyName?.text === 'default') problems.push(`${at(element)}: import the starters by name, so every call can be found`)
        if (STARTERS.has((element.propertyName ?? element.name).text)) bound.add(element.name.text)
      }
    }
    if (ts.isVariableDeclaration(node) && node.name.getText() === 'CHILD_LIMITS') constant = node
    if (ts.isIdentifier(node) && bound.has(node.text)) {
      const parent = node.parent
      const called = ts.isCallExpression(parent) && parent.expression === node
      const spelled =
        ts.isImportSpecifier(parent) ||
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node)
      if (!called && !spelled) problems.push(`${at(node)}: ${node.text} is used without being called, so its calls cannot be found`)
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && bound.has(node.expression.text)) {
      const holder = functionOf(node)
      const admitted = [...unused].find(
        (entry) =>
          entry.starter === node.expression.text &&
          holder?.name.text === entry.within &&
          boundsItself(tree, holder, entry)
      )
      if (admitted !== undefined && !node.arguments.some((argument) => holdsLimits(argument, file))) {
        unused.delete(admitted)
      } else if (!node.arguments.some((argument) => holdsLimits(argument, file))) {
        problems.push(`${at(node)}: ${node.expression.text} carries no CHILD_LIMITS, or something after it overrides one`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  for (const entry of unused) {
    problems.push(`${file}: the own-limit entry for ${entry.starter} in ${entry.within} matches no unbounded call, so it is stale`)
  }
  if (bound.size === 0) return problems
  if (constant === undefined) return [...problems, `${file}: no CHILD_LIMITS constant`]
  let value = constant.initializer
  while (value !== undefined && (ts.isAsExpression(value) || ts.isParenthesizedExpression(value))) {
    value = value.expression
  }
  const property = (name) =>
    value !== undefined && ts.isObjectLiteralExpression(value)
      ? value.properties.find((entry) => entry.name?.getText() === name)?.initializer
      : undefined
  const timeout = Number(property('timeout')?.getText().replaceAll('_', ''))
  if (timeout !== expectedTimeout(file)) {
    problems.push(`${at(constant)}: CHILD_LIMITS needs a timeout of ${expectedTimeout(file)} ms`)
  }
  const signal = property('killSignal')
  if (signal === undefined || !ts.isStringLiteral(signal) || signal.text !== 'SIGKILL') {
    problems.push(`${at(constant)}: CHILD_LIMITS needs killSignal: 'SIGKILL'`)
  }
  return problems
}

/** The script and TypeScript files of every template, as `directory/file`. */
const FILES = readdirSync(TEMPLATES, { recursive: true })
  .filter((path) => ['.mjs', '.cjs', '.js', '.ts', '.mts', '.cts'].includes(extname(path)))
  .sort()

test('there are template files to scan', () => {
  assert.ok(FILES.length > 20)
})

for (const file of FILES) {
  test(`${file} bounds every child process it starts`, () => {
    assert.deepEqual(problemsIn(file, readFileSync(join(TEMPLATES, file), 'utf8')), [])
  })
}

/**
 * The timeout rethrows of a file (`if (error.code === 'ETIMEDOUT') throw error`) and the throws that
 * come right after them, with the ones that drop the caught error as their cause.
 */
export function rethrowsIn(file, source) {
  const tree = parse(file, source)
  const found = { rethrows: 0, throwsAfter: 0, unpaired: [], withoutCause: [] }
  const caughtBy = (node) => {
    for (let up = node.parent; up !== undefined; up = up.parent) {
      if (ts.isCatchClause(up)) return up.variableDeclaration?.name.getText()
    }
    return undefined
  }
  const visit = (node) => {
    if (ts.isBlock(node)) {
      node.statements.forEach((statement, index) => {
        const then = ts.isIfStatement(statement) ? statement.thenStatement : undefined
        const rethrown = then !== undefined && (ts.isThrowStatement(then) || (ts.isBlock(then) && then.statements.some(ts.isThrowStatement)))
        if (!rethrown || !statement.expression.getText().includes('ETIMEDOUT')) return
        found.rethrows += 1
        const next = node.statements[index + 1]
        const place = (at) => `${file}:${tree.getLineAndCharacterOfPosition(at.getStart()).line + 1}`
        // The probe that asks whether a file exists at the base returns after its rethrow; only a rethrow
        // that falls through to something else has nothing to read.
        if (next !== undefined && ts.isReturnStatement(next)) return
        if (next === undefined || !ts.isThrowStatement(next)) {
          found.unpaired.push(place(statement))
          return
        }
        found.throwsAfter += 1
        const options = ts.isNewExpression(next.expression) ? next.expression.arguments?.[1] : undefined
        const cause = options !== undefined && ts.isObjectLiteralExpression(options)
          ? options.properties.find((entry) => entry.name?.getText() === 'cause')
          : undefined
        const caught = caughtBy(node)
        if (caught === undefined || cause?.initializer?.getText() !== caught) {
          found.withoutCause.push(place(next))
        }
      })
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return found
}

let rethrowing = 0
for (const file of FILES) {
  test(`${file} keeps the caught error as the cause of the error it throws after a timeout rethrow`, () => {
    const found = rethrowsIn(file, readFileSync(join(TEMPLATES, file), 'utf8'))
    if (found.rethrows > 0) rethrowing += 1
    assert.deepEqual(found.withoutCause, [])
    // A rethrow with no throw right after it would leave the check with nothing to read.
    assert.deepEqual(found.unpaired, [])
    if (found.rethrows > 0) assert.ok(found.throwsAfter > 0, `${file}: no throw follows a timeout rethrow`)
  })
}

test('the scan finds the timeout rethrows', () => {
  assert.ok(rethrowing >= 7, `only ${rethrowing} template files rethrow a timeout`)
})

test('the scan refuses a throw after a timeout rethrow that drops the cause', () => {
  const body = (throwing) => `function f() {\n  try {\n    g()\n  } catch (error) {\n    if (error.code === 'ETIMEDOUT') throw error\n    ${throwing}\n  }\n}\n`
  const kept = rethrowsIn('a.mjs', body('throw new Error(\n      `no revision`,\n      { cause: error }\n    )'))
  assert.deepEqual([kept.rethrows, kept.throwsAfter, kept.unpaired, kept.withoutCause], [1, 1, [], []])
  assert.equal(rethrowsIn('a.mjs', body('throw new Error(`no revision`)')).withoutCause.length, 1)
  assert.equal(rethrowsIn('a.mjs', body('throw new Error(`no revision`, { cause: other })')).withoutCause.length, 1)
  assert.equal(rethrowsIn('a.mjs', body('return new Map()')).unpaired.length, 0)
  assert.equal(rethrowsIn('a.mjs', body('log(error)')).unpaired.length, 1)
  const two = `function f() { try { g() } catch (error) { if (a.code === 'ETIMEDOUT') throw error; if (error.code === 'ETIMEDOUT') throw error; throw new Error('x', { cause: error }) } }`
  assert.equal(rethrowsIn('a.mjs', two).unpaired.length, 1)
  const outside = `function f(error) { if (error.code === 'ETIMEDOUT') throw error; throw new Error('x') }`
  assert.equal(rethrowsIn('a.mjs', outside).withoutCause.length, 1)
})

test('the scan refuses a child process that is not bounded', () => {
  const head = "import { execFileSync as run, spawn } from 'node:child_process'\n"
  const limits = "const CHILD_LIMITS = { timeout: 30_000, killSignal: 'SIGKILL' };\n"
  assert.deepEqual(problemsIn('a.mjs', `${head}${limits}run('git', [], { ...CHILD_LIMITS })`), [])
  assert.deepEqual(problemsIn('a.mjs', `${head}${limits}spawn('git', [], CHILD_LIMITS)`), [])
  assert.match(problemsIn('a.mjs', `${head}${limits}run('git', [])`).join('\n'), /run carries no CHILD_LIMITS/)
  assert.match(problemsIn('a.mjs', `${head}${limits}spawn('git', [], { cwd: '.' })`).join('\n'), /spawn carries no/)
  assert.deepEqual(problemsIn('a.mjs', `${head}${limits}/x/.exec('a'); other('git')`), [])
  assert.match(problemsIn('a.mjs', `${head}run('git', [], CHILD_LIMITS)`).join('\n'), /no CHILD_LIMITS constant/)
  const slow = "const CHILD_LIMITS = { timeout: 600_000, killSignal: 'SIGKILL' };\n"
  assert.match(problemsIn('a.mjs', `${head}${slow}run('git', [], CHILD_LIMITS)`).join('\n'), /timeout of 30000 ms/)
  const term = "const CHILD_LIMITS = { timeout: 30_000, killSignal: 'SIGTERM' };\n"
  assert.match(problemsIn('a.mjs', `${head}${term}run('git', [], CHILD_LIMITS)`).join('\n'), /SIGKILL/)
  const typed = "const CHILD_LIMITS = { timeout: 60_000, killSignal: 'SIGKILL' } as const;\n"
  assert.deepEqual(problemsIn('a.spec.ts', `${head}${typed}run('git', [], CHILD_LIMITS)`), [])
  assert.match(problemsIn('a.ts', `${head}${typed}run('git', [], CHILD_LIMITS)`).join('\n'), /timeout of 30000 ms/)
  const renamed = "import { default as cp } from 'node:child_process'"
  assert.match(problemsIn('a.mjs', renamed).join('\n'), /import the starters by name/)
  const namespace = "import * as cp from 'node:child_process'\ncp.spawnSync('git')"
  assert.match(problemsIn('a.mjs', namespace).join('\n'), /import the starters by name/)
  const refused = {
    'a require': "const { spawnSync } = require('node:child_process')",
    'a createRequire': "import { createRequire } from 'node:module'\ncreateRequire(import.meta.url)('child_process').spawnSync('git')",
    'a dynamic import': "const { spawnSync } = await import('node:child_process')",
    'a default import': "import cp from 'child_process'"
  }
  for (const [name, source] of Object.entries(refused)) {
    assert.match(problemsIn('a.mjs', source).join('\n'), /import the starters by name/, name)
  }
  const aliases = [
    'const run = spawn',
    'const runs = [spawn]',
    'const { x } = { spawn }',
    'call(spawn)'
  ]
  for (const alias of aliases) {
    assert.match(problemsIn('a.mjs', `${head}${limits}${alias}`).join('\n'), /spawn is used without being called/, alias)
  }
  const overridden = [
    "run('git', [], { ...CHILD_LIMITS, timeout: 0 })",
    "run('git', [], { ...CHILD_LIMITS, killSignal: 'SIGTERM' })",
    "run('git', [], { ...CHILD_LIMITS, ['timeout']: 0 })",
    "run('git', [], { ...CHILD_LIMITS, ...other })"
  ]
  for (const call of overridden) {
    assert.match(problemsIn('a.mjs', `${head}${limits}${call}`).join('\n'), /something after it overrides/, call)
  }
  assert.deepEqual(problemsIn('a.mjs', `${head}${limits}run('git', [], { timeout: 0, ...CHILD_LIMITS, cwd: '.' })`), [])
  assert.deepEqual(problemsIn('a.mjs', `${head}${limits}run('git', [], { ...CHILD_LIMITS, timeout: 20_000 })`), [])
  assert.match(problemsIn('a.mjs', `${head}${limits}run('git', [], { ...CHILD_LIMITS, timeout: 31_000 })`).join('\n'), /overrides/)
})

/**
 * The scripts that run git, with the arguments that reach it first. Each needs a baseline file or two
 * before git is asked anything; the fixture below holds them all.
 */
const SCRIPTS = [
  ['check-abort-on-error', []],
  ['check-descriptor-literals', ['--base', 'HEAD']],
  ['check-double-assertions', ['--base', 'HEAD']],
  ['check-file-length', ['--base', 'HEAD']],
  ['check-function-length', ['--base', 'HEAD']],
  ['check-spec-headers', ['--base', 'HEAD']],
  ['check-suppressions-baseline', ['--base', 'HEAD']],
  ['check-test-comments', ['--base', 'HEAD']]
]

/** A throwaway directory with a `git` that ignores SIGTERM and never answers, a repository root and a TypeScript stub. */
function hangingGit() {
  const dir = mkdtempSync(join(tmpdir(), 'child-limits-'))
  mkdirSync(join(dir, 'bin'))
  writeFileSync(join(dir, 'bin', 'git'), '#!/bin/sh\ntrap "" TERM\nexec sleep 60\n')
  chmodSync(join(dir, 'bin', 'git'), 0o755)
  // The scripts import `typescript` and use it only after git has answered.
  mkdirSync(join(dir, 'run', 'node_modules', 'typescript'), { recursive: true })
  writeFileSync(join(dir, 'run', 'node_modules', 'typescript', 'package.json'), '{"name":"typescript","type":"module","main":"index.js"}')
  writeFileSync(join(dir, 'run', 'node_modules', 'typescript', 'index.js'), 'export default {}\n')
  mkdirSync(join(dir, 'repo', 'scripts'), { recursive: true })
  const tables = {
    'file-length-baseline.json': { files: {} },
    'function-length-baseline.json': { functions: {} },
    'spec-header-baseline.json': { files: [] },
    'test-comment-baseline.json': { files: {} },
    'descriptor-literal-baseline.json': { files: {} },
    'double-assertion-baseline.json': { files: {} }
  }
  for (const [name, table] of Object.entries(tables)) {
    writeFileSync(join(dir, 'repo', 'scripts', name), JSON.stringify(table))
  }
  writeFileSync(join(dir, 'repo', 'eslint-suppressions.json'), '{}')
  return dir
}

for (const [name, args] of SCRIPTS) {
  test(`${name} reports a git that hangs as ETIMEDOUT and exits non-zero, within its limit`, () => {
    const dir = hangingGit()
    try {
      for (const entry of readdirSync(join(TEMPLATES, name))) {
        if (!entry.endsWith('.mjs') || entry.endsWith('.test.mjs')) continue
        copyFileSync(join(TEMPLATES, name, entry), join(dir, 'run', entry))
      }
      const script = join(dir, 'run', `${name}.mjs`)
      // The shipped limit is half a minute; the copy gets half a second so the case ends at once.
      const shipped = readFileSync(script, 'utf8')
      const shortened = shipped.replace(/timeout: 30_000/, 'timeout: 500')
      assert.notEqual(shortened, shipped, 'the script has no 30_000 ms CHILD_LIMITS to shorten')
      writeFileSync(script, shortened)
      const started = Date.now()
      const result = spawnSync(process.execPath, [script, '--root', join(dir, 'repo'), ...args], {
        env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` },
        encoding: 'utf8',
        timeout: 30_000,
        killSignal: 'SIGKILL'
      })
      assert.equal(result.error, undefined, 'the script itself hung past 30 s')
      // SIGTERM would not do: the fake git ignores it and sleeps 60 s, so only SIGKILL ends it early.
      assert.ok(Date.now() - started < 20_000, 'the hung git was not killed')
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, /ETIMEDOUT/)
      assert.doesNotMatch(result.stderr, /not a revision/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

/** A source shaped like the registered script: `run` arms the timer, `halt` kills, and a comment names both. */
const OWN = [{ file: 'x.mjs', starter: 'spawn', within: 'run', limit: 'RUN_MS', stop: 'halt', reason: 'a test' }]
const source = ({ calls = "spawn('a', [], {})", delay = 'RUN_MS', callback = 'halt()', kill = "process.kill(-1, 'SIGKILL')", head = '' } = {}) =>
  `import { spawn } from 'node:child_process'\nconst CHILD_LIMITS = { timeout: 30_000, killSignal: 'SIGKILL' }\nconst RUN_MS = 300_000\n${head}\nfunction halt() {\n  ${kill}\n}\nfunction run() {\n  setTimeout(() => { ${callback} }, ${delay})\n  ${calls}\n}\n`

test('a registered call with a limit of its own is admitted, and only that call', () => {
  assert.deepEqual(problemsIn('x.mjs', source(), OWN), [])
  const second = problemsIn('x.mjs', source({ calls: "spawn('a', [], {})\n  spawn('b', [], {})" }), OWN)
  assert.equal(second.length, 1)
  assert.match(second[0], /x\.mjs:\d+: spawn carries no CHILD_LIMITS/)
})

test('a registered call is refused outside its function', () => {
  assert.equal(problemsIn('x.mjs', source().replace('function run()', 'function other()'), OWN).length, 2)
})

test('a registered call is refused when the limit or SIGKILL is only in a comment', () => {
  const comment = '// RUN_MS and SIGKILL'
  assert.equal(problemsIn('x.mjs', source({ delay: '1', head: comment }), OWN).length, 2)
  assert.equal(problemsIn('x.mjs', source({ kill: `process.kill(-1) ${comment}` }), OWN).length, 2)
})

test('a registered call is refused when the timer uses another delay or does not call the stop function', () => {
  assert.equal(problemsIn('x.mjs', source({ delay: '1' }), OWN).length, 2)
  assert.equal(problemsIn('x.mjs', source({ callback: 'noop()' }), OWN).length, 2)
})

test('a registered call is refused when the stop function sends a signal other than SIGKILL', () => {
  assert.equal(problemsIn('x.mjs', source({ kill: "process.kill(-1, 'SIGTERM')" }), OWN).length, 2)
  assert.equal(problemsIn('x.mjs', source({ kill: "process.kill(-1, 'SIGKILL'); child.kill('SIGTERM')" }), OWN).length, 2)
})

// A signal that is not written out cannot be read from the syntax tree, and a kill with no signal sends SIGTERM.
test('a registered call is refused when a kill in the stop function does not name SIGKILL', () => {
  const dynamic = "process.kill(-1, 'SIGKILL'); child.kill(signal)"
  assert.equal(problemsIn('x.mjs', source({ kill: dynamic }), OWN).length, 2)
  assert.equal(problemsIn('x.mjs', source({ kill: "process.kill(-1, 'SIGKILL'); child.kill()" }), OWN).length, 2)
  assert.equal(problemsIn('x.mjs', source({ kill: "process.kill(-1, 'SIGKILL'); process.kill(-1)" }), OWN).length, 2)
})

test('an entry that matches no call is stale', () => {
  const problems = problemsIn('x.mjs', source({ calls: "spawn('a', [], CHILD_LIMITS)" }), OWN)
  assert.equal(problems.length, 1)
  assert.match(problems[0], /stale/)
})

test('every own-limit entry names a file the scan reads and gives a reason', () => {
  for (const entry of OWN_LIMIT) {
    assert.ok(FILES.includes(entry.file), entry.file)
    assert.ok(entry.reason.length > 20, entry.file)
  }
})
