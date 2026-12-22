/**
 * @fileoverview Tests of `extract-release-notes.mjs`, which writes the notes of a GitHub Release from the
 * changelog. Each case runs it the way the release workflow does, as a child process against a throwaway
 * changelog, and asserts the exit code and what it prints.
 * @layer scripts
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('./extract-release-notes.mjs', import.meta.url))

/** A hung child is killed outright, since a child can ignore SIGTERM. */
const CHILD_LIMITS = { timeout: 60_000, killSignal: 'SIGKILL' }

const roots = []

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

/** Runs the script with `args`, in a throwaway directory, and returns its status and both streams. */
function run(args) {
  const root = mkdtempSync(join(tmpdir(), 'release-notes-'))
  roots.push(root)
  const result = spawnSync(process.execPath, [SCRIPT, ...args(root)], { encoding: 'utf8', cwd: root, ...CHILD_LIMITS })
  if (result.error) throw result.error
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

/** Writes `text` as a changelog and runs the script for `version` on it; no version means no argument. */
function notesOf(version, text) {
  return run((root) => {
    const changelog = join(root, 'CHANGELOG.md')
    writeFileSync(changelog, text)
    return version === undefined ? [] : [version, changelog]
  })
}

const CHANGELOG = [
  '# Changelog',
  '',
  '## [Unreleased]',
  '',
  'Not yet.',
  '',
  '## [1.2.14] - 2026-11-14',
  '',
  '### Fixed',
  '',
  '- The fourteenth.',
  '',
  '## [1.2.1] - 2026-01-01',
  '',
  '- The first.',
  ''
].join('\n')

describe('extract-release-notes', () => {
  // Scenario: a version in the middle of the changelog. Expected: the lines under its heading, up to
  // the next `## [` heading, each ending in a line feed. Why: the Release body is that section and
  // nothing of its neighbours.
  it('prints the lines between the version heading and the next heading', () => {
    assert.deepEqual(notesOf('1.2.14', CHANGELOG), { status: 0, stdout: '\n### Fixed\n\n- The fourteenth.\n\n', stderr: '' })
  })

  // Scenario: the oldest version, whose section runs to the end of the file. Expected: all of it.
  // Why: there is no later heading to stop at, and the last line must not be lost.
  it('prints a last section to the end of the file', () => {
    assert.equal(notesOf('1.2.1', CHANGELOG).stdout, '\n- The first.\n')
  })

  // Scenario: a changelog whose last line has no line feed. Expected: the section still ends in one.
  // Why: the notes go to a file and a reader should not see a half line.
  it('ends the notes in a line feed when the changelog does not', () => {
    assert.equal(notesOf('1.0.0', '## [1.0.0]\n\n- Only.').stdout, '\n- Only.\n')
  })

  // Scenario: asking for 1.2.1 when 1.2.14 also exists, and the other way round. Expected: each gets
  // its own section. Why: the version is matched with its closing bracket, so a prefix of another
  // version does not open that version's section.
  it('does not open the section of a version that has this one as a prefix', () => {
    const changelog = '## [1.2.14]\n\n- long\n\n## [1.2.1]\n\n- short\n'
    assert.equal(notesOf('1.2.1', changelog).stdout, '\n- short\n')
    assert.equal(notesOf('1.2.14', changelog).stdout, '\n- long\n\n')
  })

  // Scenario: a second-level heading inside the section that does not open with a bracket. Expected:
  // it stays in the notes. Why: only a `## [` line is a version heading, so prose under a heading of
  // its own, such as an upgrade note, belongs to the section it sits in.
  it('keeps a second-level heading that is not a version heading inside the section', () => {
    const changelog = '## [1.0.0]\n\n## Upgrading\n\n- do this\n\n## [0.9.0]\n\n- old\n'
    assert.equal(notesOf('1.0.0', changelog).stdout, '\n## Upgrading\n\n- do this\n\n')
  })

  // Scenario: a version written with another character where the dots are. Expected: no section.
  // Why: the version is a literal, so a dot matches only a dot.
  it('matches the dots of the version literally', () => {
    const result = notesOf('1x2x14', CHANGELOG)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
  })

  // Scenario: a heading that carries a second bracketed token after the first. Expected: the section
  // of the version in the second bracket is not found. Why: only a heading's own first bracket names
  // its version, so a second token cannot open a section.
  it('does not let a second bracketed token on a heading open its section', () => {
    const changelog = '## [Unreleased] [2.0.0]\n\n- not a release\n\n## [1.0.0]\n\n- real\n'
    assert.equal(notesOf('2.0.0', changelog).status, 1)
    assert.equal(notesOf('1.0.0', changelog).stdout, '\n- real\n')
  })

  // Scenario: a version with no heading, and a heading with an empty section. Expected: exit 1 and a
  // message that names the problem without the version. Why: the release must stop before the
  // registry, and the version came from a tag name that can hold anything, so it is never printed.
  it('fails when the version has no section or an empty one, without printing the version', () => {
    const missing = notesOf('9.9.9', CHANGELOG)
    const empty = notesOf('3.0.0', '## [3.0.0]\n\n   \n\n## [2.0.0]\n\n- x\n')
    for (const result of [missing, empty]) {
      assert.equal(result.status, 1)
      assert.equal(result.stdout, '')
      assert.equal(result.stderr, 'The changelog has no non-empty section for this version.\n')
    }
    assert.ok(!missing.stderr.includes('9.9.9'))
  })

  // Scenario: the changelog file does not exist. Expected: a non-zero exit and nothing on standard
  // output. Why: a release with no changelog must stop before the registry, and no notes file is
  // written from an error.
  it('fails with no output when the changelog is missing', () => {
    const result = run((root) => ['1.0.0', join(root, 'NO-SUCH-CHANGELOG.md')])
    assert.notEqual(result.status, 0)
    assert.equal(result.stdout, '')
    assert.ok(!result.stderr.includes('1.0.0'))
  })

  // Scenario: no version argument, and an empty one. Expected: exit 2 and a usage line. Why: a
  // workflow that passes an empty tag-derived value must fail loudly, not print the whole changelog.
  it('refuses to run without a version', () => {
    for (const args of [[], ['']]) {
      const result = run(() => args)
      assert.equal(result.status, 2)
      assert.match(result.stderr, /Usage:/)
      assert.equal(result.stdout, '')
    }
  })
})
