/**
 * @file Tests of the template spec runner. They need no installed Jest: the runs use a stand-in that writes the
 * report a case asks for, so what is judged here is which specs the runner finds and what it refuses.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { victim } from '../template-git-env/victim.mjs'
import { judge, materialise, run, specTemplates } from './run.mjs'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const scratched = []
after(() => scratched.forEach((dir) => rmSync(dir, { recursive: true, force: true })))

/** A temporary directory holding the given files. */
function scratch(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'template-spec-test-'))
  scratched.push(dir)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  return dir
}

const manifest = (...targets) => JSON.stringify({ files: targets.map(([source, target]) => ({ source, target })) })

/** Stands in for Jest: reports every spec below `src` with the status named inside the spec file. */
const FAKE_JEST = `
const { readdirSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const out = process.argv.find((arg) => arg.startsWith('--outputFile=')).slice('--outputFile='.length)
const src = join(process.cwd(), 'src')
const testResults = readdirSync(src).filter((name) => name.endsWith('.spec.ts')).map((name) => {
  const status = readFileSync(join(src, name), 'utf8').trim()
  return { name: join(src, name), assertionResults: [{ status, fullName: name }] }
})
writeFileSync(out, JSON.stringify({ testResults }))
process.exit(testResults.some((s) => s.assertionResults[0].status === 'failed') ? 1 : 0)
`

const modules = () => scratch({ 'jest/bin/jest.js': FAKE_JEST })

test('the templates whose specs run here are the eight that carry one', () => {
  const names = specTemplates(join(ROOT, '.github/script-templates')).map((template) => template.name)

  assert.deepEqual(names, [
    'check-api-surface',
    'check-descriptor-literals',
    'check-double-assertions',
    'check-file-length',
    'check-function-length',
    'check-guard-shape',
    'check-spec-headers',
    'stryker-scope',
  ])
})

test('a spec left out of template.json is refused, because nothing would run it', () => {
  const templatesDir = scratch({
    'a/template.json': manifest(['a.mjs', 'scripts/a.mjs']),
    'a/a.mjs': '',
    'a/a.spec.ts': ''
  })

  assert.throws(() => specTemplates(templatesDir), /a\.spec\.ts is not listed in template\.json/)
})

test('a fixture cannot replace a file the template ships', () => {
  const templatesDir = scratch({ 'a/template.json': manifest(['a.spec.ts', 'src/a.spec.ts']), 'a/a.spec.ts': 'x' })
  const fixturesDir = scratch({ 'a/src/a.spec.ts': 'y' })
  const [template] = specTemplates(templatesDir)

  assert.throws(
    () => materialise(template, { templatesDir, fixturesDir, into: scratch() }),
    /would replace a template file/
  )
})

test('the template files and the fixture land at their targets', () => {
  const templatesDir = scratch({ 'a/template.json': manifest(['a.spec.ts', 'src/a.spec.ts']), 'a/a.spec.ts': 'spec' })
  const fixturesDir = scratch({ 'a/scripts/baseline.json': '{}', 'a/package.json': '{ "name": "own" }' })
  const into = scratch()

  materialise(specTemplates(templatesDir)[0], { templatesDir, fixturesDir, into })

  assert.equal(readFileSync(join(into, 'src/a.spec.ts'), 'utf8'), 'spec')
  assert.equal(readFileSync(join(into, 'scripts/baseline.json'), 'utf8'), '{}')
  assert.equal(readFileSync(join(into, 'package.json'), 'utf8'), '{ "name": "own" }')
})

test('a run passes only when every expected spec ran and every test in it passed', () => {
  const passed = (name) => ({ name, assertionResults: [{ status: 'passed', fullName: 'ok' }] })
  const report = (...testResults) => ({ testResults })

  assert.deepEqual(judge({ status: 0, report: report(passed('/a')), expected: ['/a'] }), [])
  assert.deepEqual(judge({ status: 0, report: report(), expected: ['/a'] }), ['/a did not run'])
  assert.deepEqual(judge({ status: 0, report: report({ name: '/a', assertionResults: [] }), expected: ['/a'] }), [
    '/a ran no test'
  ])
  assert.deepEqual(
    judge({
      status: 0,
      report: report({ name: '/a', assertionResults: [{ status: 'pending', fullName: 'skipped one' }] }),
      expected: ['/a']
    }),
    ['pending: skipped one']
  )
  assert.deepEqual(judge({ status: 1, report: report(passed('/a')), expected: ['/a'] }), ['Jest exited 1'])
  assert.deepEqual(judge({ status: null, report: null, expected: ['/a'] }), ['Jest wrote no report (exit null)'])
})

test('a failing spec fails the run and a passing one does not', () => {
  const templates = (status) =>
    scratch({ 'a/template.json': manifest(['a.spec.ts', 'src/a.spec.ts']), 'a/a.spec.ts': status })

  assert.deepEqual(run({ templatesDir: templates('passed'), fixturesDir: scratch(), modulesDir: modules() }), [])
  const problems = run({ templatesDir: templates('failed'), fixturesDir: scratch(), modulesDir: modules() })
  assert.deepEqual(problems, ['a: Jest exited 1', 'a: failed: a.spec.ts'])
})

test('a spec that writes to the repository GIT_DIR names fails the run', () => {
  const writing = scratch({
    'jest/bin/jest.js': `require('node:child_process').execFileSync('git', ['config', 'user.name', 'other'])\n${FAKE_JEST}`
  })
  const templatesDir = scratch({ 'a/template.json': manifest(['a.spec.ts', 'src/a.spec.ts']), 'a/a.spec.ts': 'passed' })

  assert.deepEqual(run({ templatesDir, fixturesDir: scratch(), modulesDir: writing }), [
    'a: wrote to the repository GIT_DIR names'
  ])
})

test('run from a git hook, the layout is set up without touching the hook repository', () => {
  const hook = victim()
  const before = { ...process.env }
  const templatesDir = scratch({ 'a/template.json': manifest(['a.spec.ts', 'src/a.spec.ts']), 'a/a.spec.ts': 'passed' })

  try {
    Object.assign(process.env, hook.env)
    const problems = run({ templatesDir, fixturesDir: scratch(), modulesDir: modules() })

    assert.deepEqual(hook.changes(), [])
    assert.deepEqual(problems, [])
  } finally {
    for (const name of Object.keys(hook.env)) {
      if (before[name] === undefined) delete process.env[name]
      else process.env[name] = before[name]
    }
    hook.remove()
  }
})

test('no spec template at all, and a fixture nothing uses, are failures', () => {
  const empty = scratch()
  assert.match(run({ templatesDir: empty, fixturesDir: scratch(), modulesDir: modules() })[0], /carries a spec/)

  const templatesDir = scratch({ 'a/template.json': manifest(['a.spec.ts', 'src/a.spec.ts']), 'a/a.spec.ts': 'passed' })
  assert.deepEqual(run({ templatesDir, fixturesDir: scratch({ 'gone/x': '' }), modulesDir: modules() }), [
    'gone: a fixture for a template that carries no spec'
  ])
})

test('the stryker-scope data file reaches no spec through its imports', () => {
  const templatesDir = join(ROOT, '.github/script-templates')
  const template = specTemplates(templatesDir).find((found) => found.name === 'stryker-scope')
  const into = scratch()
  materialise(template, { templatesDir, fixturesDir: join(ROOT, 'template-specs/fixtures'), into })

  const reached = new Set(['src/stryker-scope.data.ts'])
  for (const path of reached) {
    for (const [, specifier] of readFileSync(join(into, path), 'utf8').matchAll(/\bfrom '(\.[^']+)'/g)) {
      reached.add(join(dirname(path), `${specifier}.ts`))
    }
  }

  assert.deepEqual([...reached].sort(), ['src/stryker-scope.data.ts', 'src/stryker-scope.types.ts'])
})
