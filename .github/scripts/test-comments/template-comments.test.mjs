// Holds the tests the script templates ship to the rule their adopters hold their own tests to: every `it()`
// has a comment directly above it. A library copies these files byte for byte, so it cannot add the comment
// itself. The check is the check-test-comments template, run on a throwaway repository holding copies of
// them under `test/` with `.test.ts` names, which is where and what it reads.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const TEMPLATES = fileURLToPath(new URL('../../script-templates/', import.meta.url))
const GATE = join(TEMPLATES, 'check-test-comments', 'check-test-comments.mjs')
const TEST_FILE = /(?:\.(?:test|spec)\.(?:mjs|cjs|js|ts)|\.e2e-spec\.ts)$/

// A git hook exports GIT_DIR and others. Left set, the git commands here would write to that repository.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
)

/** The test files under the templates, relative to that directory. */
const templateTests = () =>
  readdirSync(TEMPLATES, { recursive: true })
    .filter((path) => TEST_FILE.test(path))
    .sort()

/** Runs the gate, with an empty baseline, on a repository holding the given files under `test/`. */
function gate(fill) {
  const root = mkdtempSync(join(tmpdir(), 'template-comments-'))
  try {
    mkdirSync(join(root, 'test'))
    fill(join(root, 'test'))
    writeFileSync(join(root, 'baseline.json'), '{ "files": {} }\n')
    execFileSync('git', ['init', '--quiet'], { cwd: root, env })
    execFileSync('git', ['add', '--all'], { cwd: root, env })
    return spawnSync(process.execPath, [GATE, '--root', root, '--baseline', 'baseline.json'], {
      cwd: root,
      env,
      encoding: 'utf8'
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/** The name a template test takes in the throwaway repository: unique, and one the gate reads. */
const copyName = (path) => `${path.replaceAll(/[\\/]/g, '__')}.test.ts`

describe('the tests the script templates ship', () => {
  // The rule itself: an adopter's copy must not bring an uncommented test into a library.
  it('has a comment above every test call', () => {
    const files = templateTests()
    assert.ok(files.some((path) => path.endsWith('.test.mjs')))
    assert.ok(files.some((path) => path.endsWith('.spec.ts')))
    const run = gate((directory) => {
      for (const path of files) copyFileSync(join(TEMPLATES, path), join(directory, copyName(path)))
    })
    assert.equal(run.status, 0, run.stderr)
  })

  // Guards the test above against passing because the gate read nothing under these names.
  it('is read by the gate under the copied name', () => {
    const run = gate((directory) =>
      writeFileSync(join(directory, copyName('a/b.test.mjs')), "it('x', () => {})\n")
    )
    assert.equal(run.status, 1)
    assert.match(run.stderr, /a__b\.test\.mjs\.test\.ts:1: test call has no comment/)
  })
})
