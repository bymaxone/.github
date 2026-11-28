/**
 * @file Runs every script template's `node:test` file with `GIT_DIR` and `GIT_INDEX_FILE` pointed at another
 * repository, which it must leave untouched. The templates' Jest specs get the same from `template-specs/run.mjs`.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { victim } from './victim.mjs'

const TEMPLATES = fileURLToPath(new URL('../../script-templates/', import.meta.url))
const TESTS = readdirSync(TEMPLATES, { recursive: true })
  .filter((path) => path.endsWith('.test.mjs'))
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
