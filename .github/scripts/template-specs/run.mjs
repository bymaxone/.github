/**
 * @file Runs the Jest specs the script templates carry, each in a throwaway repository laid out as an adopter's.
 *
 * A template ships its spec to the libraries, which run it under Jest. This repository publishes the file, so a
 * spec that cannot pass is found here only if it runs here. Templates are discovered from their `template.json`.
 * What a spec expects the adopter to own (a baseline, a data file, a build
 * configuration) comes from `template-specs/fixtures/<template>/`, overlaid on the materialised layout.
 *
 * Usage: node .github/scripts/template-specs/run.mjs [--templates <dir>] [--fixtures <dir>] [--modules <dir>]
 */

import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { victim } from '../template-git-env/victim.mjs'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const SPEC = /\.(spec|test)\.tsx?$/

/** The compiler options the libraries type their specs under, so a spec that only compiles loosely fails here. */
const TSCONFIG = {
  compilerOptions: {
    target: 'ES2022',
    module: 'CommonJS',
    moduleResolution: 'bundler',
    strict: true,
    noUncheckedIndexedAccess: true,
    noImplicitOverride: true,
    noImplicitReturns: true,
    noFallthroughCasesInSwitch: true,
    exactOptionalPropertyTypes: true,
    esModuleInterop: true,
    resolveJsonModule: true,
    types: ['jest', 'node']
  },
  include: ['src/**/*']
}

const JEST_CONFIG = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  rootDir: 'src',
  testMatch: ['**/*.spec.ts', '**/*.test.ts', '**/*.spec.tsx', '**/*.test.tsx']
}

/** Every file below a directory, as paths relative to it with forward slashes. */
function filesBelow(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort()
}

/**
 * The templates that carry a spec, with the files each one ships.
 *
 * @param {string} templatesDir The script templates directory.
 * @returns {{name: string, files: {source: string, target: string}[], specs: string[]}[]}
 * @throws When a spec file sits in a template directory without being listed in its `template.json`.
 */
export function specTemplates(templatesDir) {
  const found = []
  for (const entry of readdirSync(templatesDir, { withFileTypes: true })) {
    const dir = join(templatesDir, entry.name)
    const manifest = join(dir, 'template.json')
    if (!entry.isDirectory() || !existsSync(manifest)) continue
    const { files } = JSON.parse(readFileSync(manifest, 'utf8'))
    const listed = new Set(files.map((file) => file.source))
    const unlisted = filesBelow(dir).filter((path) => SPEC.test(path) && !listed.has(path))
    if (unlisted.length > 0) {
      throw new Error(`${entry.name}: ${unlisted.join(', ')} is not listed in template.json, so nothing would run it`)
    }
    const specs = files.map((file) => file.target).filter((target) => SPEC.test(target))
    if (specs.length > 0) found.push({ name: entry.name, files, specs })
  }
  return found.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Lays a template out the way an adopter holds it.
 *
 * @throws When a fixture would replace a file the template ships, which would test the fixture instead.
 */
export function materialise(template, { templatesDir, fixturesDir, into }) {
  const write = (path, text) => {
    mkdirSync(dirname(join(into, path)), { recursive: true })
    writeFileSync(join(into, path), text)
  }
  write('package.json', '{ "name": "adopter", "private": true }\n')
  write('tsconfig.json', `${JSON.stringify(TSCONFIG, null, 2)}\n`)
  write('jest.config.json', `${JSON.stringify(JEST_CONFIG, null, 2)}\n`)
  write('.gitignore', 'node_modules\n')
  const shipped = new Set(template.files.map((file) => file.target))
  const overlay = join(fixturesDir, template.name)
  for (const path of existsSync(overlay) ? filesBelow(overlay) : []) {
    if (shipped.has(path)) throw new Error(`${template.name}: the fixture ${path} would replace a template file`)
    write(path, readFileSync(join(overlay, path)))
  }
  for (const { source, target } of template.files) {
    mkdirSync(dirname(join(into, target)), { recursive: true })
    cpSync(join(templatesDir, template.name, source), join(into, target))
  }
}

/**
 * What is wrong with a finished Jest run. Exit 0 is not enough: a spec that Jest did not match, a skipped test
 * and a suite with no tests all exit 0.
 *
 * @returns {string[]} One line per problem; empty when every expected spec ran and every test in it passed.
 */
export function judge({ status, report, expected }) {
  if (report === null) return [`Jest wrote no report (exit ${status})`]
  const problems = status === 0 ? [] : [`Jest exited ${status}`]
  const ran = new Map(report.testResults.map((suite) => [suite.name, suite.assertionResults]))
  for (const path of expected) {
    const results = ran.get(path)
    if (results === undefined) problems.push(`${path} did not run`)
    else if (results.length === 0) problems.push(`${path} ran no test`)
    for (const test of results ?? []) {
      if (test.status !== 'passed') problems.push(`${test.status}: ${test.fullName}`)
    }
  }
  return problems
}

/** Materialises one template in a temporary git repository, runs its specs and returns what went wrong. */
function runTemplate(template, { templatesDir, fixturesDir, modulesDir }) {
  const into = realpathSync(mkdtempSync(join(tmpdir(), 'template-spec-')))
  // The specs run with the variables a git hook exports, and must leave the repository these name alone.
  const other = victim()
  try {
    materialise(template, { templatesDir, fixturesDir, into })
    symlinkSync(modulesDir, join(into, 'node_modules'))
    // Several scripts read `git ls-files`, so the layout has to be a repository with its files tracked.
    // Without the git variables of whoever runs this: under a hook they would name the hook's repository.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')))
    for (const args of [['init', '--quiet'], ['add', '--all']]) {
      const git = spawnSync('git', args, { cwd: into, env, encoding: 'utf8' })
      if (git.status !== 0) return [`git ${args[0]} failed: ${git.stderr}`]
    }
    const reportFile = join(into, '.jest-report.json')
    const jest = spawnSync(
      process.execPath,
      // --no-watchman: a crawl by watchman stalls on a loaded machine and leaves cookie files behind.
      [join(into, 'node_modules/jest/bin/jest.js'), '--ci', '--runInBand', '--no-watchman', '--json', `--outputFile=${reportFile}`],
      { cwd: into, env: { ...process.env, ...other.env }, encoding: 'utf8', timeout: 240_000, maxBuffer: 32 * 1024 * 1024 }
    )
    process.stdout.write(jest.stderr ?? '')
    const report = existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, 'utf8')) : null
    const expected = template.specs.map((spec) => join(into, spec))
    const written = other.changes().length > 0 ? ['wrote to the repository GIT_DIR names'] : []
    return [...written, ...judge({ status: jest.status, report, expected })]
  } finally {
    other.remove()
    rmSync(into, { recursive: true, force: true })
  }
}

/**
 * Runs every spec template.
 *
 * @returns {string[]} One line per problem, prefixed by the template's name.
 */
export function run({ templatesDir, fixturesDir, modulesDir }) {
  const templates = specTemplates(templatesDir)
  if (templates.length === 0) return [`no template under ${templatesDir} carries a spec`]
  const names = new Set(templates.map((template) => template.name))
  const stale = (existsSync(fixturesDir) ? readdirSync(fixturesDir) : [])
    .filter((name) => !names.has(name))
    .map((name) => `${name}: a fixture for a template that carries no spec`)
  const failed = templates.flatMap((template) => {
    console.log(`\n=== ${template.name}`)
    return runTemplate(template, { templatesDir, fixturesDir, modulesDir }).map((line) => `${template.name}: ${line}`)
  })
  return [...stale, ...failed]
}

/** The value after a flag, or the fallback. */
function option(name, fallback) {
  const index = process.argv.indexOf(name)
  return index === -1 ? fallback : resolve(process.argv[index + 1] ?? '')
}

function main() {
  const problems = run({
    templatesDir: option('--templates', join(ROOT, '.github/script-templates')),
    fixturesDir: option('--fixtures', join(ROOT, 'template-specs/fixtures')),
    modulesDir: option('--modules', join(ROOT, 'template-specs/node_modules'))
  })
  for (const problem of problems) console.log(`::error title=template-specs::${problem}`)
  process.exit(problems.length === 0 ? 0 : 1)
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main()
