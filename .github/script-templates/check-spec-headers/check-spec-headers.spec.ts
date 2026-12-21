/**
 * @fileoverview Pins `scripts/check-spec-headers.mjs`, the gate that makes every spec open with a block comment
 * stating a purpose and a layer. It is plain Node, so each case runs it the way CI does, as a child
 * process against a throwaway git repository whose tracked files are the specs under test, and asserts
 * the exit code and the printed problems.
 *
 * @layer tests
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Limits on every child process. A hung one is killed outright, since a child can ignore
 * SIGTERM. A synchronous call then fails with ETIMEDOUT; an asynchronous `spawn` closes with a null
 * code and the signal SIGKILL, and emits no error.
 */
const CHILD_LIMITS = { timeout: 60_000, killSignal: 'SIGKILL' } as const

/** A finished child run, or its error: a timeout fails the case by name, not as a bare status. */
function checked<T extends { readonly error?: Error }>(result: T): T {
  if (result.error) throw result.error
  return result
}

const SCRIPT = resolve(__dirname, '..', 'scripts', 'check-spec-headers.mjs')
const REPO_ROOT = resolve(__dirname, '..')

interface Result {
  readonly status: number | null
  readonly output: string
}

const roots: string[] = []

/**
 * The environment without git's variables. A git hook exports GIT_DIR and others, and a fixture's git command
 * would then write to that repository. Passed to every child: deleting from Jest's `process.env` does not
 * reach them.
 */
const ENV = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
)

/** A valid header followed by code. */
const GOOD =
  '/**\n * @fileoverview Specs of the widget: what it accepts and what it refuses.\n * @layer transport\n */\n\nimport x from "x"\n'

/** A spec that opens with code and so has no header. */
const HEADERLESS = 'import x from "x"\n'

/** A scratch git repository with `files` tracked. */
function scratch(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'spec-headers-spec-'))
  roots.push(root)
  execFileSync('git', ['init', '-q'], { ...CHILD_LIMITS, cwd: root, env: ENV })
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  execFileSync('git', ['add', '-A'], { ...CHILD_LIMITS, cwd: root, env: ENV })
  return root
}

/** Runs the gate in `root` against a baseline file holding `baselineText`. */
function run(root: string, baselineText: string, ...args: string[]): Result {
  writeFileSync(join(root, 'baseline.json'), baselineText)
  const result = checked(
    spawnSync(
      process.execPath,
      [SCRIPT, '--root', root, '--baseline', join(root, 'baseline.json'), ...args],
      { ...CHILD_LIMITS, encoding: 'utf8', env: ENV }
    )
  )
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

/** The problem the gate prints for one spec whose text is `text`, or `null` when it passes. */
function problemOf(text: string): string | null {
  const result = run(scratch({ 'src/x.spec.ts': text }), '{"files":[]}')
  return result.status === 0 ? null : result.output
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

describe('check-spec-headers', () => {
  describe('how it is started', () => {
    // Scenario: the script is started through a symlinked directory over a spec with no header.
    // Expected: it runs and fails. Why: a skipped run exits 0, so the gate would pass unread.
    it('runs when its path goes through a symlink', () => {
      const root = scratch({ 'src/x.spec.ts': HEADERLESS })
      writeFileSync(join(root, 'baseline.json'), '{"files":[]}')
      symlinkSync(dirname(SCRIPT), join(root, 'linked'), 'dir')

      const result = checked(
        spawnSync(
          process.execPath,
          [
            join(root, 'linked', 'check-spec-headers.mjs'),
            '--root',
            root,
            '--baseline',
            join(root, 'baseline.json')
          ],
          { ...CHILD_LIMITS, encoding: 'utf8', env: ENV }
        )
      )

      expect(result.status).toBe(1)
      expect(result.stderr).toContain('src/x.spec.ts')
    })

    // Scenario: the module is imported by another program whose argument is not a file. Expected:
    // nothing runs and nothing throws. Why: only starting the script may run the gate.
    it('does not run when it is only imported', () => {
      const importer = `await import(${JSON.stringify(pathToFileURL(SCRIPT).href)})`

      const result = checked(
        spawnSync(process.execPath, ['--input-type=module', '-e', importer, 'no-such-file'], {
          ...CHILD_LIMITS,
          cwd: tmpdir(),
          encoding: 'utf8',
          env: ENV
        })
      )

      expect(result.status).toBe(0)
      expect(result.stdout + result.stderr).toBe('')
    })
  })

  describe('what a header is', () => {
    // Scenario: a header with a purpose and a layer, a header in the `Layer:` sentence form behind a
    // byte-order mark, and layers the repository names in its own words. Expected: all pass. Why:
    // the specs name the layer they test in their own terms, so the gate asks that one is named and not
    // which, and failing a spec over a word would be the wrong signal.
    it('accepts several layer words in the tag form and one in the sentence form, behind a byte-order mark', () => {
      expect(problemOf(GOOD)).toBeNull()
      expect(
        problemOf('﻿/**\n * What the widget spec covers in detail. Layer: application.\n */\n')
      ).toBeNull()
      for (const layer of [
        'transport',
        'infrastructure',
        'utils',
        'e2e',
        'test-fixture',
        'react'
      ]) {
        expect(
          problemOf(`/**\n * Specs of the widget and what it accepts.\n * @layer ${layer}\n */\n`)
        ).toBeNull()
      }
    })

    // Scenario: a header with nothing but layer markers, repeated, in either form, mixed, with a file overview tag, or
    // with whitespace or punctuation between them. Expected: each fails as a header that names a layer and not what the
    // file tests. Why: a marker says where a spec sits, never what it covers, so the purpose is what is left after every
    // marker is taken out, and a header with none left says nothing however many markers it repeats.
    it('refuses a header made only of layer markers, however they are repeated or mixed', () => {
      const bodies = [
        ' * Layer: scripts. Layer: scripts. Layer: scripts.',
        ' * Layer: a. Layer: b. Layer: c. Layer: d.',
        ' * @layer a\n * @layer b\n * @layer c',
        ' * Layer: a.\n * @layer b\n * Layer: c.',
        ' * @fileoverview @fileoverview\n * @fileoverview\n * @layer x',
        ' * @fileoverview\n * @layer x\n *\n * ---\n * ...',
        ' * @layer x\n * Layer: x. Layer: x. Layer: x. Layer: x. Layer: x.'
      ]
      for (const body of bodies) {
        expect(problemOf(`/**\n${body}\n */\n`)).toContain(
          'states a layer but not what the file tests'
        )
      }
    })

    // Scenario: a real purpose beside several markers, and a purpose that uses the word layer without a marker. Expected:
    // both pass. Why: markers are taken out wherever they stand and what remains is judged, so extra markers do not hurt a
    // header that says what the file tests.
    it('accepts a header with a purpose beside several markers, and a purpose that names a layer in prose', () => {
      expect(
        problemOf(
          '/**\n * Specs of the widget and what it accepts. Layer: a.\n * @layer b\n * Layer: c.\n */\n'
        )
      ).toBeNull()
      expect(
        problemOf(
          '/**\n * Specs of the transport layer and its codecs.\n * @layer transport\n */\n'
        )
      ).toBeNull()
    })

    // Scenario: a layer marker with a purpose line that is only punctuation, or only filler. Expected: it
    // fails as a header that names a layer and not what the file tests. Why: the purpose is the point of the
    // header, and a run of dots or dashes is as long as a sentence without saying one.
    it('refuses a purpose line that is only punctuation', () => {
      for (const filler of [
        '...........................',
        '--------------------------',
        '* * * * * * * * * * * * *'
      ]) {
        expect(problemOf(`/**\n * ${filler}\n * @layer transport\n */\n`)).toContain(
          'states a layer but not what the file tests'
        )
      }
    })

    // Scenario: a bare `@layer` tag whose line has no value, with prose on the next line. Expected: it fails
    // as a header with no layer marker. Why: the first word of the next line is not the layer, and joining
    // the lines read it as one.
    it('refuses a bare @layer tag, even when prose follows on the next line', () => {
      expect(
        problemOf(
          '/**\n * What the widget spec covers in this file.\n * @layer\n * Further detail follows.\n */\n'
        )
      ).toContain('header has no layer marker')
    })

    // Scenario: a sentence that mentions the `@layer` tag without being one. Expected: it fails as a header
    // with no layer marker. Why: the tag names the layer only when it opens its own line.
    it('refuses a prose mention of @layer in the body as the marker', () => {
      expect(
        problemOf('/**\n * The widget spec covers what the @layer tag means in practice.\n */\n')
      ).toContain('header has no layer marker')
    })

    // Scenario: an executable script's shebang line ahead of a valid header. Expected: it passes, and the same
    // file without the header still fails. Why: the shebang is not part of the comment, so a header below it is
    // still the first thing a reader sees; it is skipped, not a reason to refuse.
    it('reads the header below a shebang line', () => {
      expect(problemOf(`#!/usr/bin/env node\n${GOOD}`)).toBeNull()
      expect(problemOf(`#!/usr/bin/env node\n${HEADERLESS}`)).toContain(
        'does not open with a /** */ block comment'
      )
    })

    // Scenario: a spec that opens with code, with a line comment, and with a plain block comment.
    // Expected: each fails, saying it does not open with a JSDoc block. Why: the header is the first
    // thing a reader sees, and only a JSDoc block is read as one.
    it('refuses a spec that does not open with a /** */ block comment', () => {
      expect(problemOf(HEADERLESS)).toContain('does not open with a /** */ block comment')
      expect(problemOf('// Specs of the widget\nimport x from "x"\n')).toContain(
        'does not open with a /** */ block comment'
      )
      expect(problemOf('/* Specs of the widget @layer transport */\n')).toContain(
        'does not open with a /** */ block comment'
      )
    })

    // Scenario: a header that states a purpose and no layer. Expected: it fails, naming the marker.
    it('refuses a header without a layer marker', () => {
      expect(problemOf('/**\n * Specs of the widget and what it accepts.\n */\n')).toContain(
        'header has no layer marker'
      )
    })

    // Scenario: a header that states a layer and says nothing else. Expected: it fails, saying it
    // does not state what the file tests. Why: a layer alone tells a reader where the file sits and not
    // what it covers.
    it('refuses a header that states a layer but not what the file tests', () => {
      expect(problemOf('/**\n * @fileoverview Widget.\n * @layer transport\n */\n')).toContain(
        'header states a layer but not what the file tests'
      )
    })
  })

  describe('which files are specs', () => {
    // Scenario: one headerless file of each name: the unit `.spec.ts`, the React `.spec.tsx`, the
    // end-to-end `-spec.ts`, and a helper that is not a spec. Expected: the three specs are named and
    // the helper is not. Why: only a spec is held to the header, and a `.tsx` spec is one.
    it('checks .spec.ts, .spec.tsx and -spec.ts files, and nothing else', () => {
      const root = scratch({
        'src/a.spec.ts': HEADERLESS,
        'src/react/b.spec.tsx': HEADERLESS,
        'test/e2e/c-spec.ts': HEADERLESS,
        'src/helper.ts': HEADERLESS
      })

      const result = run(root, '{"files":[]}')

      expect(result.status).toBe(1)
      expect(result.output).toContain('src/a.spec.ts')
      expect(result.output).toContain('src/react/b.spec.tsx')
      expect(result.output).toContain('test/e2e/c-spec.ts')
      expect(result.output).not.toContain('src/helper.ts')
      expect(result.output).toContain('3 spec header problem(s).')
    })
  })

  describe('the baseline', () => {
    // Scenario: an empty baseline and a headerless spec. Expected: it fails, naming the spec. Why: a spec without
    // a valid header and not on the baseline is a new offender.
    it('fails a headerless spec that is not on it', () => {
      const root = scratch({ 'src/new.spec.ts': HEADERLESS })

      const result = run(root, '{"files":[]}')

      expect(result.status).toBe(1)
      expect(result.output).toContain('src/new.spec.ts: does not open with a /** */ block comment.')
    })

    // Scenario: this repository's own tracked specs against the baseline it ships. Expected: pass. Why: the
    // baseline is the repository's own inherited list, whatever it holds, and it must stay exactly current.
    it('holds for this repository against its own shipped baseline', () => {
      const result = checked(
        spawnSync(process.execPath, [SCRIPT, '--root', REPO_ROOT], {
          ...CHILD_LIMITS,
          encoding: 'utf8',
          env: ENV
        })
      )

      expect({ status: result.status, output: `${result.stdout}${result.stderr}` }).toMatchObject({
        status: 0
      })
    })

    // Scenario: a headerless spec that the baseline lists, beside one with a header. Expected: pass.
    // Why: the baseline lets the gate be red for what a change introduces and not for what it inherits.
    it('passes a headerless spec that is on it', () => {
      const root = scratch({ 'src/ok.spec.ts': GOOD, 'src/old.spec.ts': HEADERLESS })

      expect(run(root, '{"files":["src/old.spec.ts"]}').status).toBe(0)
    })

    // Scenario: a listed spec that now has a header, and one that is no longer tracked. Expected: both
    // fail until the entry is removed. Why: a fixed file must not stay listed and quietly regress.
    it('fails a listed spec that was fixed or is gone, until its entry is removed', () => {
      const fixed = run(scratch({ 'src/fixed.spec.ts': GOOD }), '{"files":["src/fixed.spec.ts"]}')
      const gone = run(scratch({ 'src/other.spec.ts': GOOD }), '{"files":["src/gone.spec.ts"]}')

      expect(fixed.status).toBe(1)
      expect(fixed.output).toContain(
        'src/fixed.spec.ts is on the baseline but now has a valid header'
      )
      expect(fixed.output).toContain('Remove its entry.')
      expect(gone.status).toBe(1)
      expect(gone.output).toContain('src/gone.spec.ts is on the baseline')
    })

    // Scenario: a baseline that is not a list of strings. Expected: a non-zero exit saying what was
    // expected. Why: a baseline that cannot be read is not one the check can trust.
    it('refuses a baseline that is not a list of file names', () => {
      const root = scratch({ 'src/ok.spec.ts': GOOD })

      for (const text of ['{"files":{"a":1}}', '{"files":[1]}', '{}']) {
        const result = run(root, text)

        expect(result.status).not.toBe(0)
        expect(result.output).toContain('expected { "files": [ "<path>", ... ] }')
      }
    })

    // Scenario: with `--base`, an entry the base revision's baseline did not have, and then one it had.
    // Expected: the first fails, naming it, and the second passes. Why: the baseline in a change is the
    // change's own file, and without the comparison it could admit the offender it adds.
    it('fails an entry the base revision lacks and passes one it has', () => {
      const root = scratch({ 'src/old.spec.ts': HEADERLESS })
      writeFileSync(join(root, 'baseline.json'), '{"files":[]}')
      execFileSync('git', ['add', '-A'], { ...CHILD_LIMITS, cwd: root, env: ENV })
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base'], {
        ...CHILD_LIMITS,
        cwd: root,
        env: ENV
      })

      const widened = run(root, '{"files":["src/old.spec.ts"]}', '--base', 'HEAD')

      expect(widened.status).toBe(1)
      expect(widened.output).toContain(
        'src/old.spec.ts is on the baseline but the base revision does not have it'
      )
      writeFileSync(join(root, 'baseline.json'), '{"files":["src/old.spec.ts"]}')
      execFileSync('git', ['add', '-A'], { ...CHILD_LIMITS, cwd: root, env: ENV })
      execFileSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'listed'],
        { ...CHILD_LIMITS, cwd: root, env: ENV }
      )
      expect(run(root, '{"files":["src/old.spec.ts"]}', '--base', 'HEAD').status).toBe(0)
    })

    // Scenario: with `--base`, a base revision that has no baseline file, then a baseline listing a spec and an
    // empty one. Expected: the listing fails, naming the spec, and the empty baseline passes. Why: a base
    // without the file holds an empty baseline, so the change that introduces the file may list nothing.
    it('treats a base revision without the baseline file as an empty baseline', () => {
      const root = scratch({ 'src/old.spec.ts': HEADERLESS })
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base'], {
        ...CHILD_LIMITS,
        cwd: root,
        env: ENV
      })

      const listed = run(root, '{"files":["src/old.spec.ts"]}', '--base', 'HEAD')

      expect(listed.status).toBe(1)
      expect(listed.output).toContain(
        'src/old.spec.ts is on the baseline but the base revision does not have it'
      )

      writeFileSync(join(root, 'src/old.spec.ts'), GOOD)

      expect(run(root, '{"files":[]}', '--base', 'HEAD').status).toBe(0)
    })

    // Scenario: `--root` is a package below the repository top, whose baseline the base revision has.
    // Expected: it passes. Why: read from the top, the file is missed and every listed spec refused.
    it('compares with the base revision when the root is below the repository top', () => {
      const top = scratch({
        'pkg/src/old.spec.ts': HEADERLESS,
        'pkg/baseline.json': '{"files":["src/old.spec.ts"]}'
      })
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base'], {
        ...CHILD_LIMITS,
        cwd: top,
        env: ENV
      })

      const result = run(join(top, 'pkg'), '{"files":["src/old.spec.ts"]}', '--base', 'HEAD')

      expect(result.status).toBe(0)
    })

    // Scenario: `--base` is the last argument, so it has no value. Expected: exit 2 naming the
    // option. Why: a truncated invocation must not read as "no base revision" and skip the widening check.
    it('refuses an option that has no value', () => {
      const root = scratch({ 'src/ok.spec.ts': GOOD })

      const result = run(root, '{"files":[]}', '--base')

      expect(result.status).toBe(2)
      expect(result.output).toContain('--base needs a value.')
    })

    // Scenario: a base that is not a revision. Expected: a non-zero exit that says so. Why: a
    // comparison that cannot be made must not pass as if it had been.
    it('fails for a base that is not a revision', () => {
      const root = scratch({ 'src/ok.spec.ts': GOOD })

      const result = run(root, '{"files":[]}', '--base', 'no-such-ref')

      expect(result.status).not.toBe(0)
      expect(result.output).toContain('no-such-ref: not a revision in this repository')
    })
  })
})

/**
 * Runs the script with `args` and reads its output only after a pause, the way a slow reader of a pipe
 * does, so a run that exits before its output is written loses the rest.
 */
async function runReadLate(args: string[]): Promise<Result> {
  const child = spawn(process.execPath, [SCRIPT, ...args], { ...CHILD_LIMITS, env: ENV })
  const closed = new Promise<number | null>((done) => {
    child.on('close', done)
  })
  await new Promise<void>((done) => setTimeout(done, 1500))
  let output = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk
  })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk
  })
  return { status: await closed, output }
}

describe('a long run', () => {
  /** A list longer than the pipe holds still reaches its end: exiting at once could cut it short. */
  // It waits 1.5 s on purpose before reading, so its budget is set apart from the 5 s default.
  it('prints the whole list before it exits', async () => {
    const count = 3000
    const root = scratch({ 'src/a.spec.ts': GOOD })
    const files = Array.from({ length: count }, (_, i) => `src/gone-${String(i)}.spec.ts`)
    writeFileSync(join(root, 'baseline.json'), JSON.stringify({ files }))
    const result = await runReadLate(['--root', root, '--baseline', join(root, 'baseline.json')])
    expect(result.status).toBe(1)
    expect(result.output.split('is no longer tracked. Remove its entry.').length - 1).toBe(count)
    expect(result.output).toContain(`\n${String(count)} spec header problem(s).`)
  }, 15_000)
})
