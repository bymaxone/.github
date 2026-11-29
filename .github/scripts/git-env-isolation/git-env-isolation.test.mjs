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
  Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_') && name !== 'NODE_TEST_CONTEXT')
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

// A stand-in for Jest: it fails unless asked for one file by path, and removes a staged file from the index git
// points at.
const JEST_STUB = `
const { execFileSync } = require('node:child_process')
const args = process.argv.slice(2)
if (args.at(-2) !== '--runTestsByPath' || args.at(-1) !== 'src/leaks.spec.ts') process.exit(3)
execFileSync('git', ['update-index', '--force-remove', 'staged.txt'])
`

/** Lays out a repository holding the template and `files`, runs the template there under a hook's variables. */
function run(files) {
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
      env: { ...clean, ...caller.env },
      encoding: 'utf8',
      timeout: 120_000
    })
    return { status: result.status, output: result.stdout, changes: caller.changes() }
  } finally {
    caller.remove()
    rmSync(root, { recursive: true, force: true })
  }
}

describe('the git-env-isolation template in an adopter', () => {
  // A test that drops GIT_* must pass, and the run must not touch the caller's own repository.
  it('passes when every test that starts git drops the variables', () => {
    const result = run({ 'scripts/clean.test.mjs': committing({ strips: true }) })
    assert.equal(result.status, 0, result.output)
    assert.match(result.output, /scripts\/clean\.test\.mjs passes and leaves that repository untouched/)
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

  // A spec runs under the adopter's Jest, by path, and its writes are seen like those of a node:test file.
  it('runs a spec through Jest by its path and catches what it writes', () => {
    const result = run({
      'src/leaks.spec.ts': "execFileSync('git', [])\n",
      'node_modules/jest/bin/jest.js': JEST_STUB
    })
    assert.notEqual(result.status, 0)
    assert.match(result.output, /not ok .* src\/leaks\.spec\.ts passes and leaves/)
    assert.doesNotMatch(result.output, /3 !== 0/)
  })

  // Without a file to run the loop is empty, which must not read as a pass.
  it('fails when no tracked test file starts git', () => {
    const result = run({ 'scripts/quiet.test.mjs': "throw new Error('not selected, so never run')\n" })
    assert.notEqual(result.status, 0)
    assert.match(result.output, /no tracked test file was found to start git/)
    assert.doesNotMatch(result.output, /quiet\.test\.mjs/)
  })
})
