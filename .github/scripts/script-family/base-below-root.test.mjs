/**
 * @fileoverview Runs every script template that takes `--base` with `--root` below the git top level, as a
 * package of a monorepo is laid out. A gate that reads `<ref>:<path>` without `./` reads that path from the
 * top of the repository, finds nothing there and takes the base revision's baseline as empty, so every entry
 * already listed is refused.
 *
 * A template that gains `--base` and has no case here fails the first test.
 *
 * The templates that parse source import `typescript`, which resolves from `node_modules` at the repository
 * root: the CI job unpacks it there.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const TEMPLATES = fileURLToPath(new URL('../../script-templates/', import.meta.url))

// The variables a git hook exports would point every git call here at the repository running the hook.
const ENV = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
)

const LONG = `function big() {\n${'  void 0\n'.repeat(58)}}\n`
const CAST = 'export const a = 1 as unknown as string\n'
const DESCRIPTOR = "export const a = Object.defineProperty({}, 'x', { value: 1 })\n"
const TEST_CALL = "it('x', () => {})\n"

/** A `{ "files": { path: count } }` baseline holding one offender in each path. */
const counts = (...paths) => ({ files: Object.fromEntries(paths.map((path) => [path, 1])) })

/** Per template: its baseline file, the offending source, and the baseline listing the given paths. */
const CASES = {
  'check-descriptor-literals': {
    file: 'scripts/descriptor-literal-baseline.json',
    source: DESCRIPTOR,
    paths: ['src/a.ts', 'src/b.ts'],
    baseline: counts
  },
  'check-double-assertions': {
    file: 'scripts/double-assertion-baseline.json',
    source: CAST,
    paths: ['src/a.ts', 'src/b.ts'],
    baseline: counts
  },
  'check-file-length': {
    file: 'scripts/file-length-baseline.json',
    source: 'x\n'.repeat(801),
    paths: ['src/a.ts', 'src/b.ts'],
    baseline: (...paths) => ({ files: Object.fromEntries(paths.map((path) => [path, 801])) })
  },
  'check-function-length': {
    file: 'scripts/function-length-baseline.json',
    source: LONG,
    paths: ['src/a.ts', 'src/b.ts'],
    baseline: (...paths) => ({
      functions: Object.fromEntries(
        paths.map((path) => [JSON.stringify([path, ['fn', 'big']]), 60])
      )
    })
  },
  'check-spec-headers': {
    file: 'scripts/spec-header-baseline.json',
    source: TEST_CALL,
    paths: ['src/a.spec.ts', 'src/b.spec.ts'],
    baseline: (...paths) => ({ files: paths })
  },
  'check-suppressions-baseline': {
    file: 'eslint-suppressions.json',
    source: 'export const a = 1\n',
    paths: ['src/a.ts', 'src/b.ts'],
    baseline: (...paths) =>
      Object.fromEntries(paths.map((path) => [path, { 'no-console': { count: 1 } }]))
  },
  'check-test-comments': {
    file: 'scripts/test-comment-baseline.json',
    source: TEST_CALL,
    paths: ['src/a.spec.ts', 'src/b.spec.ts'],
    baseline: counts
  }
}

const roots = []

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

/** Writes `text` at `path` under `root`, creating its directories. */
function write(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}

/** Runs git in `cwd` and fails the test when git fails. */
function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    env: ENV,
    encoding: 'utf8'
  })
  assert.equal(result.status, 0, result.stderr)
}

/** A repository whose package sits in `pkg/`, committed with `files` as its base revision. */
function monorepo(files) {
  const top = mkdtempSync(join(tmpdir(), 'base-below-root-'))
  roots.push(top)
  const root = join(top, 'pkg')
  for (const [path, text] of Object.entries(files)) write(root, path, text)
  git(top, 'init', '-q')
  git(top, 'add', '-A')
  git(top, 'commit', '-q', '-m', 'base')
  return root
}

/** Runs a template's gate against `--base HEAD` in the package. */
function gate(name, root) {
  const script = join(TEMPLATES, name, `${name}.mjs`)
  const result = spawnSync(process.execPath, [script, '--root', root, '--base', 'HEAD'], {
    env: ENV,
    encoding: 'utf8'
  })
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

describe('--base with --root below the git top level', () => {
  // Scenario: the templates whose scripts read `--base`. Expected: each has a case here. Why: a new gate must
  // be run from a subdirectory too, and nothing else would notice that it is not.
  it('covers every template that takes --base', () => {
    const taking = readdirSync(TEMPLATES, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .filter((entry) =>
        readdirSync(join(TEMPLATES, entry.name))
          .filter((file) => file.endsWith('.mjs') && !file.endsWith('.test.mjs'))
          .some((file) =>
            readFileSync(join(TEMPLATES, entry.name, file), 'utf8').includes("'--base'")
          )
      )
      .map((entry) => entry.name)

    assert.deepEqual(taking.sort(), Object.keys(CASES).sort())
  })

  for (const [name, { file, source, paths, baseline }] of Object.entries(CASES)) {
    const [listed, added] = paths

    // Scenario: a baseline unchanged from the base revision, then one gaining an entry. Expected: exit 0,
    // then exit 1 naming only the new entry. Why: the base revision's baseline has to be the one in the
    // package, so what it lists passes and only what it lacks is refused.
    it(`${name} reads the base revision's baseline from the package`, () => {
      const root = monorepo({ [listed]: source, [file]: JSON.stringify(baseline(listed)) })

      const unchanged = gate(name, root)
      assert.equal(unchanged.status, 0, unchanged.output)

      write(root, added, source)
      write(root, file, JSON.stringify(baseline(listed, added)))
      git(root, 'add', '-A')
      const widened = gate(name, root)
      assert.equal(widened.status, 1, widened.output)
      assert.ok(widened.output.includes(added), widened.output)
      assert.ok(!widened.output.includes(listed), widened.output)
    })
  }

  // Scenario: the base revision's function-length baseline is in the earlier key format. Expected: exit 0.
  // Why: that path measures the sources of the base revision, which are read by the same kind of spec.
  it("check-function-length measures the package's sources for an earlier-format baseline", () => {
    const { file, baseline } = CASES['check-function-length']
    const root = monorepo({
      'src/a.ts': LONG,
      [file]: JSON.stringify({ functions: { 'src/a.ts::big': 60 } })
    })
    write(root, file, JSON.stringify(baseline('src/a.ts')))

    const result = gate('check-function-length', root)

    assert.equal(result.status, 0, result.output)
  })
})
