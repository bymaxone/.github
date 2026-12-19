/**
 * @fileoverview Fails while the library's prototype guard has a shape `scripts/check-guard-shape.mjs`
 * reports: a member call or a global read by name in the code that runs when it checks, an iterator
 * loop or copy, a key count that misses string or symbol keys, or a jest key exempt by its text. The
 * script reports and never fails; this spec is the gate. It runs the script as a child process on the
 * sources on disk, which in Stryker's sandbox are the instrumented copies the script reads as the
 * original.
 *
 * @layer tests
 */
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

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

const ROOT = resolve(__dirname, '..')
const SCRIPT = resolve(ROOT, 'scripts', 'check-guard-shape.mjs')

interface Finding {
  readonly path: string
  readonly line: number
  readonly rule: string
  readonly detail: string
}

describe('the prototype guard', () => {
  /*
   * Each finding is a place where a plant on a shared prototype, or a replaced global, would change
   * what the guard does when it checks; the list must be empty. A scan that cannot run (exit 2) fails
   * with its own message rather than reading as a clean guard.
   */
  it('has none of the shapes the guard-shape report lists', () => {
    const result = checked(
      spawnSync(process.execPath, [SCRIPT, '--json'], {
        ...CHILD_LIMITS,
        cwd: ROOT,
        encoding: 'utf8'
      })
    )
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' })
    const { findings } = JSON.parse(result.stdout) as { findings: Finding[] }
    expect(findings.map((f) => `${f.path}:${f.line} ${f.rule}: ${f.detail}`)).toEqual([])
  })
})
