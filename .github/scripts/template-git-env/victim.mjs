/**
 * @file A repository that stands where `GIT_DIR` and `GIT_INDEX_FILE` point while a template's tests run. A git
 * hook exports such variables, and git then writes there instead of the fixture repository the test made.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

/** The environment without any git variable, so that making the victim cannot itself write somewhere else. */
function withoutGit() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
  )
}

/** A digest of every file in a git directory, by path. */
function snapshot(gitDir) {
  const files = readdirSync(gitDir, { recursive: true, withFileTypes: true }).filter(
    (entry) => !entry.isDirectory()
  )
  return new Map(
    files.map((entry) => {
      const path = join(entry.parentPath, entry.name)
      return [relative(gitDir, path), createHash('sha256').update(readFileSync(path)).digest('hex')]
    })
  )
}

/**
 * Makes the repository.
 *
 * @returns {{env: Record<string, string>, changes: () => string[], remove: () => void}} The variables that point
 *   git at it, the files of its git directory that differ from when it was made, and its removal.
 */
export function victim() {
  const root = mkdtempSync(join(tmpdir(), 'git-env-victim-'))
  // A commit starts maintenance in the background, and what that writes later would read as a change.
  const quiet = ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0']
  const git = (...args) =>
    execFileSync('git', [...quiet, ...args], { cwd: root, env: withoutGit(), stdio: 'ignore' })
  git('init', '--quiet')
  writeFileSync(join(root, 'kept.txt'), 'kept\n')
  git('add', '--all')
  git(
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'base'
  )
  const gitDir = join(root, '.git')
  const before = snapshot(gitDir)
  return {
    env: { GIT_DIR: gitDir, GIT_INDEX_FILE: join(gitDir, 'index') },
    changes: () => {
      const after = snapshot(gitDir)
      return [...new Set([...before.keys(), ...after.keys()])].filter(
        (path) => before.get(path) !== after.get(path)
      )
    },
    remove: () => rmSync(root, { recursive: true, force: true })
  }
}
