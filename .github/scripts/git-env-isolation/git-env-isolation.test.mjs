// Runs the git-env-isolation script template the way an adopter holds it. The template reads the tracked test files
// of the repository it sits in, so it cannot run from the templates directory: each case lays a repository out.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { victim } from '../template-git-env/victim.mjs'

const TEMPLATE = fileURLToPath(
  new URL('../../script-templates/git-env-isolation/git-env-isolation.test.mjs', import.meta.url)
)
const TARGET = 'scripts/git-env-isolation.test.mjs'

const clean = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !name.startsWith('GIT_') && name !== 'NODE_TEST_CONTEXT'
  )
)

/** A test file that commits in a directory of its own, keeping or dropping the caller's git variables. */
const committing = ({ strips }) => `
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'

const env = Object.fromEntries(Object.entries(process.env).filter(([n]) => !${strips} || !n.startsWith('GIT_')))

it('commits', () => {
  const root = mkdtempSync(join(tmpdir(), 'fixture-'))
  const git = (...args) => execFileSync('git', args, { cwd: root, env })
  try {
    git('init', '-q')
    writeFileSync(join(root, 'fixture.txt'), 'x')
    git('add', 'fixture.txt')
    git('-c', 'user.name=f', '-c', 'user.email=f@f', 'commit', '-qm', 'fixture')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
`

// A stand-in for Jest. jest-stub.json says what each configuration lists ('' is a run without --config), which one a
// run must name, and whether the run removes a staged file from the index git points at. Any call without
// --no-watchman exits 4.
const JEST_STUB = `
const { execFileSync } = require('node:child_process')
const { resolve } = require('node:path')
const { lists, runs, leaks, broken } = require(resolve('jest-stub.json'))
const args = process.argv.slice(2)
const at = args.indexOf('--config')
const config = at < 0 ? '' : args[at + 1]
// Watchman leaves cookie files in the tree it crawls, so every call must turn it off.
if (!args.includes('--no-watchman')) process.exit(4)
if (args.includes('--listTests')) {
  if (config === broken) {
    console.error('cannot load ' + config)
    process.exit(1)
  }
  console.log((lists[config] ?? []).map((path) => resolve(path)).join('\\n'))
  process.exit(0)
}
if (args.at(-2) !== '--runTestsByPath' || args.at(-1) !== 'src/a.spec.ts' || config !== runs) process.exit(3)
if (leaks) execFileSync('git', ['update-index', '--force-remove', 'staged.txt'])
`

/** A repository with one spec that starts git, the configuration files named in `lists`, and the stand-in. */
const jest = ({ lists, runs = '', leaks = false, broken }) => ({
  'src/a.spec.ts': "execFileSync('git', [])\n",
  ...Object.fromEntries(
    Object.keys(lists)
      .filter(Boolean)
      .map((name) => [name, ''])
  ),
  'jest-stub.json': JSON.stringify({ lists, runs, leaks, broken }),
  'node_modules/jest/bin/jest.js': JEST_STUB
})

/** A test file that runs one git command in whatever repository its environment names. */
const running = (...args) =>
  `import { execFileSync } from 'node:child_process'\nexecFileSync('git', ${JSON.stringify(args)})\n`

/** Lays out a repository holding the template and `files`, runs the template there under a hook's variables. */
function run(files, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'adopter-'))
  const caller = victim()
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    mkdirSync(join(root, 'scripts'), { recursive: true })
    cpSync(TEMPLATE, join(root, TARGET))
    execFileSync('git', ['init', '-q'], { cwd: root, env: clean })
    execFileSync('git', ['add', '--all', '--force'], { cwd: root, env: clean })
    const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', TARGET], {
      cwd: root,
      env: { ...clean, ...caller.env, ...extra },
      encoding: 'utf8',
      timeout: 120_000
    })
    return { status: result.status, output: result.stdout, changes: caller.changes() }
  } finally {
    caller.remove()
    rmSync(root, { recursive: true, force: true })
  }
}

/** Runs the template for a user whose global configuration is `config`, over one test file. */
function configured(config, test, extra = {}) {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  try {
    writeFileSync(join(home, '.gitconfig'), config)
    for (const [path, text] of Object.entries(extra)) {
      mkdirSync(dirname(join(home, path)), { recursive: true })
      writeFileSync(join(home, path), text)
    }
    return run({ 'scripts/probe.test.mjs': test }, { HOME: home, XDG_CONFIG_HOME: home })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

describe('the git-env-isolation template in an adopter', () => {
  // A test that drops GIT_* must pass, and the run must not touch the caller's own repository.
  it('passes when every test that starts git drops the variables', () => {
    const result = run({ 'scripts/clean.test.mjs': committing({ strips: true }) })
    assert.equal(result.status, 0, result.output)
    assert.match(
      result.output,
      /scripts\/clean\.test\.mjs passes and leaves that repository untouched/
    )
    assert.deepEqual(result.changes, [])
  })

  // The defect it exists for: a commit that lands in the repository GIT_DIR names fails and names the file.
  it('fails and names the test file that commits into the repository GIT_DIR names', () => {
    const result = run({ 'scripts/leaks.test.mjs': committing({ strips: false }) })
    assert.notEqual(result.status, 0)
    assert.match(result.output, /not ok .* scripts\/leaks\.test\.mjs passes and leaves/)
    assert.deepEqual(result.changes, [])
  })

  // Moving HEAD leaves the index, the refs and the configuration as they were, and the next commit goes elsewhere.
  it('fails when a test file only moves HEAD of the repository GIT_DIR names', () => {
    const result = run({
      'scripts/moves-head.test.mjs':
        "import { execFileSync } from 'node:child_process'\n" +
        "execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/elsewhere'])\n"
    })
    assert.notEqual(result.status, 0)
    assert.match(result.output, /not ok .* scripts\/moves-head\.test\.mjs passes and leaves/)
    assert.deepEqual(result.changes, [])
  })

  // Neither flag changes what is staged, and either one hides later changes to the file.
  for (const flag of ['--assume-unchanged', '--skip-worktree']) {
    it(`fails when a test file only sets ${flag} in the index GIT_DIR names`, () => {
      const result = run({
        'scripts/flags.test.mjs': running('update-index', flag, 'committed.txt')
      })
      assert.notEqual(result.status, 0)
      assert.match(result.output, /not ok .* scripts\/flags\.test\.mjs passes and leaves/)
    })
  }

  // The scratch repository's commit is the template's own and must not depend on how the user signs theirs.
  it('makes its scratch repository without the signing the user configured', () => {
    const result = configured(
      '[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = false\n',
      running('--version')
    )
    assert.equal(result.status, 0, result.output)
  })

  // Git reads its default ignore file with no configuration at all, and a pattern there would refuse the fixtures.
  it('makes its scratch repository without the ignore file of the user', () => {
    const result = configured('', running('--version'), { 'git/ignore': '*.txt\n' })
    assert.equal(result.status, 0, result.output)
  })

  // Under reftable the HEAD file is a stub that never changes, so the scratch repository keeps the files format.
  it('sees a moved HEAD when the user defaults new repositories to reftable', () => {
    const result = configured(
      '[init]\n\tdefaultRefFormat = reftable\n',
      running('symbolic-ref', 'HEAD', 'refs/heads/elsewhere')
    )
    assert.notEqual(result.status, 0)
    assert.match(result.output, /not ok .* scripts\/probe\.test\.mjs passes and leaves/)
  })

  // A spec runs under the adopter's Jest, by path, and its writes are seen like those of a node:test file.
  it('runs a spec through Jest by its path and catches what it writes', () => {
    const lists = { 'jest.config.ts': ['src/a.spec.ts'] }
    const result = run(jest({ lists, runs: 'jest.config.ts', leaks: true }))
    assert.notEqual(result.status, 0)
    assert.match(result.output, /not ok .* src\/a\.spec\.ts passes and leaves/)
    assert.doesNotMatch(result.output, /3 !== 0/)
  })

  // A spec the default configuration leaves out runs under the one that lists it, not under one that measures.
  it('runs a spec under the configuration that owns it', () => {
    const lists = {
      'jest.config.ts': ['src/other.spec.ts'],
      'jest.coverage.config.ts': ['src/a.spec.ts'],
      'jest.repository.config.ts': ['src/a.spec.ts']
    }
    const result = run(jest({ lists, runs: 'jest.repository.config.ts' }))
    assert.equal(result.status, 0, result.output)
  })

  // Only a measuring configuration lists it, so that one runs it.
  it('falls back to a measuring configuration when no other lists the spec', () => {
    const lists = { 'jest.config.ts': [], 'jest.coverage.config.ts': ['src/a.spec.ts'] }
    const result = run(jest({ lists, runs: 'jest.coverage.config.ts' }))
    assert.equal(result.status, 0, result.output)
  })

  // Jest would report "No tests found", which says nothing about why.
  it('fails and says so when no configuration lists the spec', () => {
    const result = run(jest({ lists: { 'jest.config.ts': [] } }))
    assert.notEqual(result.status, 0)
    assert.match(result.output, /no Jest configuration at the root lists src\/a\.spec\.ts/)
  })

  // A configuration Jest cannot list is not one that lists nothing: the next one must not stand in for it.
  it('fails with the reason when Jest cannot list a configuration', () => {
    const lists = { 'jest.config.ts': [], 'jest.coverage.config.ts': ['src/a.spec.ts'] }
    const result = run(jest({ lists, runs: 'jest.coverage.config.ts', broken: 'jest.config.ts' }))
    assert.notEqual(result.status, 0)
    assert.match(result.output, /cannot load jest\.config\.ts/)
  })

  // A configuration kept in package.json has no file to name.
  it('names no configuration when the root holds no configuration file', () => {
    const result = run(jest({ lists: {} }))
    assert.equal(result.status, 0, result.output)
  })

  // Without a file to run the loop is empty, which must not read as a pass.
  it('fails when no tracked test file starts git', () => {
    const result = run({
      'scripts/quiet.test.mjs': "throw new Error('not selected, so never run')\n"
    })
    assert.notEqual(result.status, 0)
    assert.match(result.output, /no tracked test file was found to start git/)
    assert.doesNotMatch(result.output, /quiet\.test\.mjs/)
  })
})
