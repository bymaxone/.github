/**
 * @file Runs every script template's `node:test` file with `GIT_DIR` and `GIT_INDEX_FILE` pointed at another
 * repository, which it must leave untouched. Those in `LAID_OUT` are run by their own harness. The templates' Jest specs get the same from `template-specs/run.mjs`.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { LAID_OUT } from './laid-out.mjs'
import { victim } from './victim.mjs'

const TEMPLATES = fileURLToPath(new URL('../../script-templates/', import.meta.url))
const TESTS = readdirSync(TEMPLATES, { recursive: true })
  .filter((path) => path.endsWith('.test.mjs'))
  // Run by its own harness, which also points GIT_DIR at another repository and requires it unchanged.
  .filter((path) => !(`.github/script-templates/${path}` in LAID_OUT))
  .sort()

describe('the guard', () => {
  it('finds template tests to run', () => {
    assert.ok(TESTS.length > 0)
  })

  it('sees a command that writes where GIT_DIR points', () => {
    const repository = victim()
    try {
      execFileSync('git', ['config', 'user.name', 'other'], {
        env: { ...process.env, ...repository.env }
      })
      assert.deepEqual(repository.changes(), ['config'])
    } finally {
      repository.remove()
    }
  })

  it('makes the repository without starting git maintenance, which would write to it later', () => {
    const home = mkdtempSync(join(tmpdir(), 'git-env-home-'))
    const trace = join(home, 'trace.txt')
    // trace2 is read from the global configuration, which victim() still honours.
    writeFileSync(join(home, '.gitconfig'), `[trace2]\n\tnormalTarget = ${trace}\n`)
    const before = process.env.HOME
    try {
      process.env.HOME = home
      victim().remove()

      const started = readFileSync(trace, 'utf8')
      assert.match(started, /cmd_name commit/)
      assert.doesNotMatch(started, /child_start.* git (maintenance|gc)\b/)
    } finally {
      process.env.HOME = before
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('a template test run with the variables a git hook exports', () => {
  for (const test of TESTS) {
    it(`${test} passes and leaves the repository GIT_DIR names unchanged`, () => {
      const repository = victim()
      try {
        const env = { ...process.env, ...repository.env }
        // Set by the outer test run; with it the inner run reports to a parent that is not listening.
        delete env.NODE_TEST_CONTEXT
        const result = spawnSync(process.execPath, ['--test', join(TEMPLATES, test)], {
          env,
          encoding: 'utf8',
          timeout: 240_000,
          maxBuffer: 32 * 1024 * 1024
        })
        assert.deepEqual(repository.changes(), [])
        assert.equal(result.status, 0, result.stdout.slice(-3000))
      } finally {
        repository.remove()
      }
    })
  }
})
