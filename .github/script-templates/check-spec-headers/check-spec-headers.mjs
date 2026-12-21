#!/usr/bin/env node
/**
 * @fileoverview Spec-header gate — every tracked spec file opens with a block comment that states what it
 * tests and which layer it belongs to, unless the file is on a frozen baseline that can only shrink.
 * @layer scripts
 *
 * A reader opens a spec without the source beside it, and the header is the one place that says what the file covers
 * and where it sits. The comment comes before the first statement, carries a layer marker (`@layer transport` or
 * `Layer: transport.`), and says something besides the marker: at least a few words, not punctuation. The `@layer`
 * tag opens its line and carries its layer word on that line. A shebang line ahead of the comment is skipped. The layer is a word of the file's own choosing: the
 * specs name the layer they test in their own terms, so the gate checks that one is named and not which. Nothing
 * else enforces the header.
 *
 * The check is red for what a change introduces; a spec without a header is allowed only while it is
 * on the baseline. The list is kept honest from both sides:
 *
 * - a spec without a valid header that is not on the baseline fails (a new offender);
 * - a baselined spec that now has a valid header, or is no longer tracked, fails until its entry is removed,
 *   so a fixed file cannot quietly regress later.
 *
 * With `--base <ref>` the baseline is also compared with the one at that revision, because the baseline in a
 * change is the change's own file and could otherwise admit the offender it adds: an entry the base did not
 * have fails. A base revision without a baseline file counts as an empty baseline, so the change that
 * introduces the file may list no entry; without `--base` nothing is compared.
 *
 * Plain Node with no dependencies.
 *
 * Usage: node scripts/check-spec-headers.mjs [--root <dir>] [--baseline <file>] [--base <ref>]
 *   --root      repository root (default: the current directory)
 *   --baseline  JSON `{ "files": [ "<path>", ... ] }` (default: scripts/spec-header-baseline.json)
 *   --base      a git revision whose baseline the current one may not widen (default: none)
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Limits on every child process. A hung one is killed outright, since a child can ignore
 * SIGTERM. A synchronous call then fails with ETIMEDOUT; an asynchronous `spawn` closes with a null
 * code and the signal SIGKILL, and emits no error.
 */
const CHILD_LIMITS = { timeout: 30_000, killSignal: 'SIGKILL' }

/** Shortest text, outside the layer marker, that can still state a purpose. */
const MIN_PURPOSE_LENGTH = 20

/** Fewest words, outside the layer marker, that can still state a purpose: punctuation is not a word. */
const MIN_PURPOSE_WORDS = 3

/**
 * The layer marker of one comment line: an `@layer x` tag that opens the line, or a `Layer: x` sentence. The
 * layer word sits on the same line as its marker, so a bare `@layer` never borrows the next line's first
 * word, and a sentence that merely mentions the tag is not one.
 */
const LAYER_MARKER = /^\s*@layer[ \t]+([A-Za-z0-9-]+)|\bLayer:[ \t]+([A-Za-z0-9-]+)/i

/** Every layer marker of a line: the purpose of a header is what is left once all of them are taken out. */
const EVERY_LAYER_MARKER = new RegExp(LAYER_MARKER.source, 'gi')

/** A shebang line ahead of the header, as an executable script carries. */
const SHEBANG = /^#![^\n]*\n/

/** Tracked files named like a spec: `*.spec.ts` and `*.spec.tsx`, and the end-to-end `*-spec.ts`. */
const SPEC_FILE = /(?:\.spec\.tsx?|-spec\.tsx?)$/

/**
 * Why `source` has no valid header, or `null` when it has one.
 *
 * @param {string} source The spec file's text.
 * @returns {string | null} The problem in one sentence, or `null`.
 */
export function headerProblem(source) {
  const text = source.trimStart().replace(SHEBANG, '').trimStart() // trimStart also drops a byte-order mark
  const end = text.startsWith('/**') ? text.indexOf('*/') : -1
  if (end === -1) return 'does not open with a /** */ block comment'
  const lines = text
    .slice(3, end)
    .split('\n')
    .map((line) => line.replace(/^\s*\*\s?/, ''))
  const at = lines.findIndex((line) => LAYER_MARKER.test(line))
  if (at === -1) return 'header has no layer marker (`@layer <layer>` or `Layer: <layer>.`)'
  const purpose = lines
    .map((line) => line.replace(EVERY_LAYER_MARKER, ''))
    .join(' ')
    .replace(/@fileoverview/gi, '')
    .trim()
  const words = purpose.match(/[\p{L}\p{N}]+/gu) ?? []
  if (purpose.length < MIN_PURPOSE_LENGTH || words.length < MIN_PURPOSE_WORDS)
    return 'header states a layer but not what the file tests'
  return null
}

/**
 * Problems with a baseline: it may only list files the given set of offenders still contains, and nothing the
 * base revision did not already list.
 *
 * @param {Map<string, string>} offenders Tracked specs without a valid header, with the reason.
 * @param {Set<string>} baseline Files the baseline lists.
 * @param {Set<string> | null} base Files the base revision's baseline lists, empty when that revision has no
 *   baseline file; `null` when no `--base` was given.
 * @returns {string[]} One message per problem.
 */
export function problemsOf(offenders, baseline, base) {
  const problems = []
  for (const [file, reason] of offenders) {
    if (!baseline.has(file)) problems.push(`${file}: ${reason}.`)
  }
  for (const file of baseline) {
    if (!offenders.has(file))
      problems.push(
        `${file} is on the baseline but now has a valid header or is no longer tracked. Remove its entry.`
      )
  }
  if (base !== null) {
    for (const file of baseline) {
      if (!base.has(file))
        problems.push(
          `${file} is on the baseline but the base revision does not have it. A new spec gets a header, it is not listed.`
        )
    }
  }
  return problems
}

/**
 * Reads `--name value` from the arguments, or returns the fallback.
 *
 * @param {string} name The option name.
 * @param {string | undefined} fallback Used when the option is absent.
 * @returns {string | undefined} The option's value or the fallback.
 */
function option(name, fallback) {
  const index = process.argv.indexOf(name)
  if (index === -1) return fallback
  const value = process.argv[index + 1]
  if (value === undefined || value.startsWith('--')) {
    console.error(`${name} needs a value.`)
    process.exit(2)
  }
  return value
}

/**
 * Reads the baseline's `files` list from JSON text, failing loudly on a file that is not one.
 *
 * @param {string} text The baseline file's text.
 * @param {string} path Where it came from, for the message.
 * @returns {Set<string>} The listed files.
 */
export function parseBaseline(text, path) {
  const files = JSON.parse(text)?.files
  if (!Array.isArray(files) || files.some((file) => typeof file !== 'string')) {
    throw new Error(`${path}: expected { "files": [ "<path>", ... ] }`)
  }
  return new Set(files)
}

/**
 * The baseline at a git revision; a revision without the baseline file holds an empty one.
 *
 * @param {string} root The repository root.
 * @param {string} ref The git revision.
 * @param {string} path The baseline file's path.
 * @returns {Set<string>} The listed files.
 */
function baselineAt(root, ref, path) {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      ...CHILD_LIMITS,
      cwd: root,
      stdio: 'ignore'
    })
  } catch (error) {
    if (error.code === 'ETIMEDOUT') throw error
    throw new Error(`${ref}: not a revision in this repository`, { cause: error })
  }
  // `./` reads the path from `root`; without it git reads it from the top of the repository.
  const spec = `${ref}:./${relative(root, path).split('\\').join('/')}`
  try {
    execFileSync('git', ['cat-file', '-e', spec], { ...CHILD_LIMITS, cwd: root, stdio: 'ignore' })
  } catch (error) {
    if (error.code === 'ETIMEDOUT') throw error
    return new Set()
  }
  return parseBaseline(
    execFileSync('git', ['show', spec], { ...CHILD_LIMITS, cwd: root, encoding: 'utf8' }),
    spec
  )
}

/**
 * The tracked specs whose header is not valid, with the reason, keyed by path relative to the root.
 *
 * @param {string} root The repository root.
 * @returns {Map<string, string>} The offenders.
 */
export function offendersOf(root) {
  const listing = execFileSync('git', ['ls-files', '-z'], {
    ...CHILD_LIMITS,
    cwd: root,
    encoding: 'utf8'
  })
  const offenders = new Map()
  for (const path of listing.split('\0').filter((file) => SPEC_FILE.test(file))) {
    const problem = headerProblem(readFileSync(join(root, path), 'utf8'))
    if (problem !== null) offenders.set(path, problem)
  }
  return offenders
}

/** Runs the gate and exits non-zero when any spec is a new offender or the baseline is stale or widened. */
function main() {
  const root = resolve(option('--root', process.cwd()))
  const baselinePath = resolve(
    option('--baseline', join(root, 'scripts', 'spec-header-baseline.json'))
  )
  const baseline = parseBaseline(readFileSync(baselinePath, 'utf8'), baselinePath)
  const baseRef = option('--base', undefined)
  const base = baseRef === undefined ? null : baselineAt(root, baseRef, baselinePath)
  const problems = problemsOf(offendersOf(root), baseline, base)
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem)
    console.error(`\n${problems.length} spec header problem(s).`)
    // Not `process.exit`: where stderr is a pipe written asynchronously (on macOS, measured), exiting
    // at once can cut the list short. Setting the code lets Node finish writing first.
    process.exitCode = 1
    return
  }
  console.log(
    'Every spec file opens with a purpose and layer header, or is on the frozen baseline.'
  )
}

/**
 * Whether Node was started on this file. Both sides are resolved to real paths: a symlinked
 * spelling that compared unequal would skip the run and still exit 0.
 */
function isEntryPoint() {
  const entry = process.argv[1]
  return (
    entry !== undefined &&
    existsSync(entry) &&
    realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  )
}

if (isEntryPoint()) main()
