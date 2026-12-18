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

/** The bounds a file's timeout must sit within, in milliseconds. */
const LOWEST = 10_000
const HIGHEST = 120_000

/** The identifiers an expression mentions. */
function names(node) {
  const found = new Set()
  const visit = (child) => {
    if (ts.isIdentifier(child)) found.add(child.text)
    ts.forEachChild(child, visit)
  }
  visit(node)
  return found
}

/** What is wrong with the child processes a source file starts, one line each. */
export function problemsIn(file, source) {
  const kind = extname(file) === '.ts' ? ts.ScriptKind.TS : ts.ScriptKind.JS
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind)
  const problems = []
  const bound = new Set()
  let constant
  const at = (node) => `${file}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1}`
  const visit = (node) => {
    if (
      ts.isImportDeclaration(node) &&
      ['node:child_process', 'child_process'].includes(node.moduleSpecifier.text)
    ) {
      const clause = node.importClause
      if (clause?.name || ts.isNamespaceImport(clause?.namedBindings)) {
        problems.push(`${at(node)}: import the starters by name, so every call can be found`)
      }
      for (const element of clause?.namedBindings?.elements ?? []) {
        if (STARTERS.has((element.propertyName ?? element.name).text)) bound.add(element.name.text)
      }
    }
    if (ts.isVariableDeclaration(node) && node.name.getText() === 'CHILD_LIMITS') constant = node
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && bound.has(node.expression.text)) {
      const used = node.arguments.some((argument) => names(argument).has('CHILD_LIMITS'))
      if (!used) problems.push(`${at(node)}: ${node.expression.text} carries no CHILD_LIMITS`)
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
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
  if (!(timeout >= LOWEST && timeout <= HIGHEST)) {
    problems.push(`${at(constant)}: CHILD_LIMITS needs a timeout between ${LOWEST} and ${HIGHEST} ms`)
  }
  const signal = property('killSignal')
  if (signal === undefined || !ts.isStringLiteral(signal) || signal.text !== 'SIGKILL') {
    problems.push(`${at(constant)}: CHILD_LIMITS needs killSignal: 'SIGKILL'`)
  }
  return problems
}

/** The `.mjs` and `.ts` files of every template, as `directory/file`. */
const FILES = readdirSync(TEMPLATES, { recursive: true })
  .filter((path) => ['.mjs', '.ts'].includes(extname(path)))
  .sort()

test('there are template files to scan', () => {
  assert.ok(FILES.length > 20)
})

for (const file of FILES) {
  test(`${file} bounds every child process it starts`, () => {
    assert.deepEqual(problemsIn(file, readFileSync(join(TEMPLATES, file), 'utf8')), [])
  })
}

for (const file of FILES) {
  test(`${file} keeps the caught error as the cause of the error it throws after a timeout rethrow`, () => {
    const source = readFileSync(join(TEMPLATES, file), 'utf8')
    const throwsAfter = [
      ...source.matchAll(/code === 'ETIMEDOUT'\) throw error\n\s*(throw new Error\([^\n]*)/g)
    ].map((match) => match[1])
    assert.deepEqual(
      throwsAfter.filter((line) => !line.includes('{ cause: error }')),
      []
    )
  })
}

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
  assert.match(problemsIn('a.mjs', `${head}${slow}run('git', [], CHILD_LIMITS)`).join('\n'), /timeout between/)
  const term = "const CHILD_LIMITS = { timeout: 30_000, killSignal: 'SIGTERM' };\n"
  assert.match(problemsIn('a.mjs', `${head}${term}run('git', [], CHILD_LIMITS)`).join('\n'), /SIGKILL/)
  const typed = "const CHILD_LIMITS = { timeout: 60_000, killSignal: 'SIGKILL' } as const;\n"
  assert.deepEqual(problemsIn('a.ts', `${head}${typed}run('git', [], CHILD_LIMITS)`), [])
  const namespace = "import * as cp from 'node:child_process'\ncp.spawnSync('git')"
  assert.match(problemsIn('a.mjs', namespace).join('\n'), /import the starters by name/)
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
