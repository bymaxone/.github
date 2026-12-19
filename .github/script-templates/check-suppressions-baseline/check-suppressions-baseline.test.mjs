/**
 * @fileoverview Tests of the suppression-baseline gate: how counts are read, what counts as growth, and the
 * command's exit status on a real repository, so the gate itself is held by a test and not by a habit.
 * @layer scripts
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { growthOf, parseSuppressions } from './check-suppressions-baseline.mjs'

/**
 * Limits on every child process. A hung one is killed outright, since a child can ignore
 * SIGTERM. A synchronous call then fails with ETIMEDOUT; an asynchronous `spawn` closes with a null
 * code and the signal SIGKILL, and emits no error.
 */
const CHILD_LIMITS = { timeout: 60_000, killSignal: 'SIGKILL' }

/** A finished child run, or its error: a timeout fails the case by name, not as a bare status. */
function checked(result) {
  if (result.error) throw result.error
  return result
}

const SCRIPT = fileURLToPath(new URL('./check-suppressions-baseline.mjs', import.meta.url))

// A git hook exports GIT_DIR, GIT_INDEX_FILE and others. Left set, the fixtures' git commands would write to
// that repository instead of the temporary one.
for (const name of Object.keys(process.env)) {
  if (name.startsWith('GIT_')) Reflect.deleteProperty(process.env, name)
}

/** A baseline text with the given counts for one rule. */
function baseline(counts) {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(counts).map(([file, count]) => [file, { 'max-lines-per-function': { count } }])
    )
  )
}

describe('parseSuppressions', () => {
  /** Growth is judged per file and rule, so each pair must be read with its own count. */
  it('reads one count per file and rule', () => {
    const counts = parseSuppressions(baseline({ 'a.ts': 2, 'b.ts': 1 }), 'x')
    assert.equal(counts.get(JSON.stringify(['a.ts', 'max-lines-per-function'])), 2)
    assert.equal(counts.size, 2)
  })

  /** A malformed baseline must stop the gate; a bad count read as valid would hide growth. */
  it('refuses a file that is not an object keyed by file, and a count that is not whole', () => {
    assert.throws(() => parseSuppressions('[]', 'x'), /keyed by file/)
    assert.throws(() => parseSuppressions('{"a.ts":{"r":{"count":1.5}}}', 'x'), /no whole count/)
    assert.throws(() => parseSuppressions('{"a.ts":{"r":{}}}', 'x'), /no whole count/)
    assert.throws(() => parseSuppressions('{"a.ts":{"r":{"count":-1}}}', 'x'), /no whole count/)
  })
})

describe('growthOf', () => {
  const base = parseSuppressions(baseline({ 'a.ts': 2 }), 'base')

  /** The baseline may shrink freely; failing that would penalize fixing violations. */
  it('passes an unchanged baseline, a lower count and a removed entry', () => {
    assert.deepEqual(growthOf(parseSuppressions(baseline({ 'a.ts': 2 }), 'x'), base), [])
    assert.deepEqual(growthOf(parseSuppressions(baseline({ 'a.ts': 1 }), 'x'), base), [])
    assert.deepEqual(growthOf(parseSuppressions(baseline({}), 'x'), base), [])
  })

  /** A higher count means a new violation was suppressed, and the message must say where. */
  it('fails a count that rose and names the file, the rule and both counts', () => {
    const problems = growthOf(parseSuppressions(baseline({ 'a.ts': 3 }), 'x'), base)
    assert.equal(problems.length, 1)
    assert.match(
      problems[0],
      /a\.ts: 3 `max-lines-per-function` suppression\(s\), the base revision has 2/
    )
  })

  /** A new entry counts as growth from zero, or a new file could suppress anything. */
  it('fails an entry the base does not have', () => {
    const problems = growthOf(parseSuppressions(baseline({ 'a.ts': 2, 'new.ts': 1 }), 'x'), base)
    assert.equal(problems.length, 1)
    assert.match(problems.join('\n'), /new\.ts: 1 .* the base revision has 0/)
  })
})

describe('a file or rule name that holds a tab', () => {
  /** A baseline text with one suppression for each `[file, rule]` pair. */
  const pairs = (...entries) => {
    const data = new Map()
    for (const [file, rule] of entries) data.set(file, { ...data.get(file), [rule]: { count: 1 } })
    return JSON.stringify(Object.fromEntries(data))
  }
  /** The base holds (`src/a<TAB>b.ts`, `r`); the change holds (`src/a`, `b.ts<TAB>r`). */
  const baseText = pairs(['src/a\tb.ts', 'r'])
  const newText = pairs(['src/a', 'b.ts\tr'])

  /**
   * Keys built by joining names with a separator could collide,
   * letting a new suppression pass as one the base already has.
   */
  it('keeps two different pairs apart even when joining them with a tab would give one key', () => {
    const current = parseSuppressions(newText, 'x')
    const base = parseSuppressions(baseText, 'x')
    const problems = growthOf(current, base)
    assert.equal(problems.length, 1)
    assert.match(problems[0], /src\/a: 1 `b\.ts\tr` suppression\(s\), the base revision has 0/)
  })

  /** The same collision checked through the real command and git, where CI would meet it. */
  it('fails the command for a new suppression that shares a tab-joined key with a base one', () => {
    const root = mkdtempSync(join(tmpdir(), 'suppressions-'))
    const git = (...args) =>
      execFileSync('git', args, { ...CHILD_LIMITS, cwd: root, stdio: 'ignore' })
    try {
      git('init', '-q')
      git('config', 'user.email', 'test@example.com')
      git('config', 'user.name', 'test')
      writeFileSync(join(root, 'eslint-suppressions.json'), baseText)
      git('add', '-A')
      git('commit', '-q', '-m', 'base')
      writeFileSync(join(root, 'eslint-suppressions.json'), newText)
      const result = checked(
        spawnSync('node', [SCRIPT, '--root', root, '--base', 'HEAD'], {
          ...CHILD_LIMITS,
          encoding: 'utf8'
        })
      )
      assert.equal(result.status, 1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('the command', () => {
  /** A repository whose first commit holds `committed` and whose working tree holds `working`. */
  function repository(committed, working) {
    const root = mkdtempSync(join(tmpdir(), 'suppressions-'))
    const git = (...args) =>
      execFileSync('git', args, { ...CHILD_LIMITS, cwd: root, stdio: 'ignore' })
    git('init', '-q')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'test')
    if (committed !== null) writeFileSync(join(root, 'eslint-suppressions.json'), committed)
    git('add', '-A')
    git('commit', '-q', '--allow-empty', '-m', 'base')
    writeFileSync(join(root, 'eslint-suppressions.json'), working)
    return root
  }

  const run = (root, ...args) =>
    checked(
      spawnSync('node', [SCRIPT, '--root', root, ...args], { ...CHILD_LIMITS, encoding: 'utf8' })
    )

  /** A list longer than the pipe holds still reaches its end: exiting at once could cut it short. */
  it('prints the whole list before it exits, read late through a pipe', async () => {
    const count = 3000
    const counts = Object.fromEntries(Array.from({ length: count }, (_, i) => [`src/f${i}.ts`, 1]))
    const root = repository(baseline({}), baseline(counts))
    try {
      const child = spawn(
        process.execPath,
        [SCRIPT, '--root', root, '--base', 'HEAD'],
        CHILD_LIMITS
      )
      const closed = new Promise((done) => child.on('close', (code) => done(code)))
      // Read nothing for a while, so the pipe fills the way it does in front of a slow reader.
      await new Promise((done) => setTimeout(done, 1500))
      let output = ''
      child.stdout.setEncoding('utf8').on('data', (chunk) => (output += chunk))
      child.stderr.setEncoding('utf8').on('data', (chunk) => (output += chunk))
      assert.equal(await closed, 1)
      assert.equal(output.split('the base revision has 0').length - 1, count)
      assert.ok(output.includes(`\n${count} suppression(s) added to`), output.slice(-500))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  /** CI acts on the exit status, so growth must fail the process and an equal baseline must not. */
  it('exits 0 for a baseline that does not grow, and 1 for one that does', () => {
    const same = repository(baseline({ 'a.ts': 2 }), baseline({ 'a.ts': 2 }))
    const grown = repository(baseline({ 'a.ts': 2 }), baseline({ 'a.ts': 3 }))
    try {
      assert.equal(run(same, '--base', 'HEAD').status, 0)
      const result = run(grown, '--base', 'HEAD')
      assert.equal(result.status, 1)
      assert.match(result.stderr, /a\.ts: 3 .* the base revision has 2/)
    } finally {
      rmSync(same, { recursive: true, force: true })
      rmSync(grown, { recursive: true, force: true })
    }
  })

  /**
   * A base revision without the baseline file holds an empty baseline. The change that introduces the
   * file may list nothing: a suppression there would be a violation it adds, admitted by its own file.
   */
  it('treats a base revision without the baseline file as an empty baseline', () => {
    const listing = repository(null, baseline({ 'a.ts': 9 }))
    const empty = repository(null, baseline({}))
    try {
      const result = run(listing, '--base', 'HEAD')
      assert.equal(result.status, 1)
      assert.match(result.stderr, /a\.ts: 9 .* the base revision has 0/)
      assert.equal(run(empty, '--base', 'HEAD').status, 0)
      assert.equal(run(listing).status, 0)
    } finally {
      rmSync(listing, { recursive: true, force: true })
      rmSync(empty, { recursive: true, force: true })
    }
  })

  // A skipped run exits 0, so a spelling that does not run the script passes the gate.
  it('runs when its path goes through a symlink', () => {
    const root = repository(baseline({ 'a.ts': 2 }), baseline({ 'a.ts': 3 }))
    try {
      symlinkSync(dirname(SCRIPT), join(root, 'linked'), 'dir')
      const linked = join(root, 'linked', 'check-suppressions-baseline.mjs')
      const result = checked(
        spawnSync(process.execPath, [linked, '--root', root, '--base', 'HEAD'], {
          ...CHILD_LIMITS,
          encoding: 'utf8'
        })
      )
      assert.equal(result.status, 1)
      assert.match(result.stderr, /the base revision has 2/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  /** Importing the module for its functions must not start the gate, print or fail the process. */
  it('does not run when it is only imported', () => {
    const importer = `await import(${JSON.stringify(new URL('./check-suppressions-baseline.mjs', import.meta.url).href)})`
    const result = checked(
      spawnSync(process.execPath, ['--input-type=module', '-e', importer, 'no-such-file'], {
        ...CHILD_LIMITS,
        cwd: tmpdir(),
        encoding: 'utf8'
      })
    )
    assert.equal(result.status, 0)
    assert.equal(result.stdout + result.stderr, '')
  })

  /**
   * A flag with no value, for instance from an empty CI variable, must be a usage error
   * and not a run that quietly drops the comparison.
   */
  it('refuses an option that has no value instead of skipping the base comparison', () => {
    const root = repository(baseline({ 'a.ts': 1 }), baseline({ 'a.ts': 3 }))
    try {
      const result = run(root, '--base')
      assert.equal(result.status, 2)
      assert.match(result.stderr, /--base needs a value\./)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  /** A mistyped ref must not be taken for a base without a baseline, which holds an empty one. */
  it('exits non-zero for a base that is not a revision', () => {
    const root = repository(baseline({ 'a.ts': 1 }), baseline({ 'a.ts': 1 }))
    try {
      const result = run(root, '--base', 'no-such-ref')
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, /not a revision in this repository/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
