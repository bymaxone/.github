/**
 * @fileoverview Pins `scripts/check-descriptor-literals.mjs`, the gate for property descriptors that
 * are not shown to be null-prototype. It is plain Node, so each case runs it the way CI does, as a
 * child process against a throwaway git repository, and asserts the exit code and the printed
 * problems.
 *
 * @layer tests
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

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

const SCRIPT = resolve(__dirname, '..', 'scripts', 'check-descriptor-literals.mjs')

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

/** One site the rule counts: a descriptor literal with an ordinary prototype. */
const SITE = "Object.defineProperty(target, 'a', { value: 1 })\n"

/** Lays out a git repository holding `files` (path to text), all added to the index. */
function repo(files: Record<string, string>, baseline: unknown = { files: {} }): string {
  const root = mkdtempSync(join(tmpdir(), 'descriptor-literal-spec-'))
  roots.push(root)
  checked(spawnSync('git', ['init', '-q'], { ...CHILD_LIMITS, cwd: root, env: ENV }))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, dirname(path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  setBaseline(root, baseline)
  checked(spawnSync('git', ['add', '-A'], { ...CHILD_LIMITS, cwd: root, env: ENV }))
  return root
}

/** Rewrites the working-tree baseline of `root` without committing it. */
function setBaseline(root: string, baseline: unknown): void {
  mkdirSync(join(root, 'scripts'), { recursive: true })
  writeFileSync(join(root, 'scripts', 'descriptor-literal-baseline.json'), JSON.stringify(baseline))
}

/** Runs the script in `root` and returns its exit status and combined output. */
function run(root: string, ...args: string[]): Result {
  const result = checked(
    spawnSync(process.execPath, [SCRIPT, '--root', root, ...args], {
      ...CHILD_LIMITS,
      encoding: 'utf8',
      env: ENV
    })
  )
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

/** Commits the index as the base revision of `root`, so `--base HEAD` can read the baseline from it. */
function commitBase(root: string): void {
  checked(
    spawnSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'base'],
      { ...CHILD_LIMITS, cwd: root, env: ENV }
    )
  )
}

/**
 * The number of sites the script reports for one source file. A run that neither passes nor reports
 * that count throws, so a script that crashes cannot read as zero sites.
 */
function sitesIn(text: string): number {
  const { status, output } = run(repo({ 'src/a.ts': text }))
  const found = /src\/a\.ts has (\d+) descriptor/.exec(output)?.[1]
  if (status !== (found === undefined ? 0 : 1)) throw new Error(`exit ${status}: ${output}`)
  return Number(found ?? 0)
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

describe('check-descriptor-literals: sites it counts', () => {
  /**
   * Each row is a descriptor not shown to be null-prototype, or a sink taken as a value.
   * A missed shape would ship a site that reads fields from a planted prototype.
   */
  it.each([
    ['Object.defineProperty', SITE],
    ['Reflect.defineProperty', "Reflect.defineProperty(target, 'a', { value: 1 })"],
    ['a string-keyed call', "Object['defineProperty'](target, 'a', { value: 1 })"],
    ['a descriptor in a defineProperties map', 'Object.defineProperties(t, { a: { value: 1 } })'],
    ['a map that is not a literal', 'Object.defineProperties(t, map)'],
    ['a descriptor given to Object.create', 'Object.create(null, { a: { value: 1 } })'],
    [
      'a variable holding a plain literal',
      'const d = { value: 1 }\nObject.defineProperty(t, 1, d)'
    ],
    ['a parameter', 'export const f = (d: object) => Object.defineProperty({}, 1, d)'],
    ['a let', 'let d = Object.create(null)\nObject.defineProperty(t, 1, d)'],
    ['Object.create of a prototype', 'Object.defineProperty(t, 1, Object.create(proto))'],
    ['spread arguments', 'Object.defineProperty(...args)'],
    ['one plain branch', 'Object.defineProperty(t, 1, x ? { __proto__: null } : {})'],
    ['a computed __proto__', "Object.defineProperty(t, 1, { ['__proto__']: null })"],
    [
      'a helper that returns a literal',
      'const d = () => ({ value: 1 })\nObject.defineProperty(t, 1, d())'
    ],
    ['a captured alias', 'const define = Object.defineProperty\ndefine(t, 1, { value: 1 })'],
    ['a destructured alias', 'const { defineProperty: define } = Object\ndefine(t, 1, {})'],
    ['a bound alias', 'const define = Object.defineProperty.bind(Object)\ndefine(t, 1, {})'],
    ['the built-in passed as a value', 'uncurry(Object.defineProperty)'],
    ['an alias passed as a value', 'const d = Object.defineProperty\napply(d, undefined, args)'],
    ['the built-in kept in an object', 'export const natives = { define: Reflect.defineProperty }'],
    [
      'an alias kept in a shorthand property',
      'const defineProperty = Object.defineProperty\nexport const natives = { defineProperty }'
    ],
    [
      'a destructured name kept in a shorthand property',
      'const { defineProperty } = Object\nexport const natives = { defineProperty }'
    ],
    ['a quoted destructuring key', "const { 'defineProperty': d } = Object\nd(t, 1, {})"],
    ['a computed destructuring key', "const { ['defineProperty']: d } = Object\nd(t, 1, {})"],
    ['an alias of Object', 'const O = Object\nO.defineProperty(t, 1, {})'],
    ['globalThis.Object', 'globalThis.Object.defineProperty(t, 1, {})'],
    ['globalThis keyed by a string', "globalThis['Reflect'].defineProperty(t, 1, {})"],
    [
      'Object taken from globalThis',
      'const { Object: O } = globalThis\nO.defineProperty(t, 1, {})'
    ],
    [
      'a nested destructuring of globalThis',
      'const {\n  Object: { defineProperty: d }\n} = globalThis\nd(t, 1, {})'
    ],
    ['a template computed key', 'const { [`defineProperty`]: d } = Object\nd(t, 1, {})'],
    [
      'a variable key that names another method',
      "const freeze = 'entries'\nconst { [freeze]: wrap } = Object\nObject.defineProperty(t, 1, wrap({ __proto__: null }))"
    ],
    ['the built-in invoked through call', 'Object.defineProperty.call(Object, t, 1, {})']
  ])('counts %s', (_label, text) => {
    expect(sitesIn(text)).toBe(1)
  })

  /** Counts feed the baseline, so stopping at the first site would let a file gain more unseen. */
  it('counts every site of a file', () => {
    expect(sitesIn(SITE + SITE + SITE)).toBe(3)
  })

  /**
   * Moving the captured built-in into another module must not hide the calls made through it,
   * whichever import or re-export form reaches it.
   */
  it.each([
    ['a namespace import', "import * as i from './i'\ni.define(t, 1, {})"],
    ['a string key on a namespace import', "import * as i from './i'\ni['define'](t, 1, {})"],
    ['a re-export', "import { again } from './r'\nagain(t, 1, {})"],
    ['a namespace re-export', "import * as r from './r'\nr.again(t, 1, {})"]
  ])('counts a captured built-in reached through %s', (_label, text) => {
    const files = {
      'src/i.ts': 'export const define = Object.defineProperty\n',
      'src/r.ts': "export { define as again } from './i'\n",
      'src/a.ts': text
    }

    expect(run(repo(files)).output).toContain('src/a.ts has 1 descriptor')
  })

  /**
   * A dependency's declaration of `Reflect` is not a local shadow.
   * Treating it as one would silently drop every `Reflect` site in such a project.
   */
  it('counts a Reflect site when a dependency declares the Reflect namespace again', () => {
    const root = repo({
      'src/a.ts': "import 'meta'\nReflect.defineProperty(t, 'a', { value: 1 })\n",
      '.gitignore': 'node_modules\n'
    })
    mkdirSync(join(root, 'node_modules', 'meta'), { recursive: true })
    writeFileSync(
      join(root, 'node_modules', 'meta', 'index.d.ts'),
      'declare namespace Reflect { function metadata(key: unknown): void }\n'
    )

    expect(run(root).output).toContain('src/a.ts has 1 descriptor')
  })
})

describe('check-descriptor-literals: sites it accepts', () => {
  /**
   * Each row is a descriptor shown to be null-prototype, or code that is no sink call at all.
   * Counting one would fail a build over safe code.
   */
  it.each([
    ['a __proto__: null literal', 'Object.defineProperty(t, 1, { __proto__: null, value: 1 })'],
    [
      'a quoted __proto__',
      "Object.defineProperty(t, 1, { '__proto__': null } as PropertyDescriptor)"
    ],
    ['Object.create(null)', 'Object.defineProperty(t, 1, Object.create(null))'],
    [
      'a const filled later',
      'const d = Object.create(null)\nd.value = 1\nObject.defineProperty(t, 1, d)'
    ],
    [
      'Object.assign over a null base',
      'Object.defineProperty(t, 1, Object.assign(Object.create(null), f))'
    ],
    ['a frozen null base', 'Object.defineProperty(t, 1, Object.freeze({ __proto__: null }))'],
    [
      'two accepted branches',
      'Object.defineProperty(t, 1, x ? { __proto__: null } : Object.create(null))'
    ],
    [
      'a helper',
      'function d() {\n  const o = Object.create(null)\n  return o\n}\nObject.defineProperty(t, 1, d())'
    ],
    [
      'a function run in place',
      'const D = (() => Object.create(null))()\nObject.defineProperty(t, 1, D)'
    ],
    [
      'a captured create',
      'const create = Object.create\nObject.defineProperty(t, 1, create(null))'
    ],
    ['a map of accepted descriptors', 'Object.defineProperties(t, { a: { __proto__: null } })'],
    ['a captured alias given one', 'const d = Object.defineProperty\nd(t, 1, { __proto__: null })'],
    [
      'Object.create with no descriptors',
      'Object.create(proto)\nexport const create = [Object.create]'
    ],
    ['a type that names it', 'let d: typeof Object.defineProperty'],
    [
      'a mention in a string',
      "export const row = [Object, 'defineProperty', '// defineProperty(a)']"
    ],
    [
      'a local object of that name',
      'const Reflect = { defineProperty: f }\nReflect.defineProperty(t, 1, {})'
    ],
    [
      'a variable key spelled like a sink',
      "const defineProperty = 'keys'\nconst { [defineProperty]: k } = Object\nk(a, b, {})"
    ],
    [
      'a rest element spelled like a sink',
      'const { ...defineProperty } = Object\ndefineProperty(t, 1, {})'
    ]
  ])('accepts %s', (_label, text) => {
    expect(sitesIn(text)).toBe(0)
  })

  /**
   * Helpers and captured built-ins usually live in their own module, so both verdicts
   * must follow imports: the safe caller passes and the unsafe one is reported.
   */
  it('follows a helper and an alias through relative imports', () => {
    const files = {
      'src/intrinsics.ts':
        'export const define = Object.defineProperty\nexport function bare() {\n  return Object.create(null)\n}\n',
      'src/good.ts': "import { bare, define as d } from './intrinsics'\nd(t, 1, bare())\n",
      'src/bad.ts': "import { define } from './intrinsics.js'\ndefine(t, 1, { value: 1 })\n"
    }

    const { output } = run(repo(files))

    expect(output).toContain('src/bad.ts has 1 descriptor')
    expect(output).not.toContain('src/good.ts')
  })

  /**
   * The gate is about shipped source only; sites in tests, declarations or tooling
   * must not block a change.
   */
  it('does not read specs, test directories, declaration files or files outside src', () => {
    const files = {
      'src/a.ts': 'export {}\n',
      'src/a.spec.ts': SITE,
      'src/__tests__/b.ts': SITE,
      'src/test/c.ts': SITE,
      'src/d.d.ts': SITE,
      'test/e.ts': SITE,
      'scripts/f.ts': SITE
    }

    expect(run(repo(files)).status).toBe(0)
  })
})

describe('check-descriptor-literals: the baseline', () => {
  /** The recorded count tolerates existing sites without leaving room for another one. */
  it('passes a file at its recorded count and fails one that grew', () => {
    const listed = { files: { 'src/a.ts': 1 } }

    expect(run(repo({ 'src/a.ts': SITE }, listed)).status).toBe(0)
    expect(run(repo({ 'src/a.ts': SITE + SITE }, listed)).output).toContain(
      'grew from 1 to 2 sites'
    )
  })

  /** An entry above what the file holds is spare room for a new site, so it has to be tightened. */
  it('fails until an entry is lowered or removed', () => {
    const lowered = run(repo({ 'src/a.ts': SITE }, { files: { 'src/a.ts': 2 } }))
    const removed = run(repo({ 'src/a.ts': 'export {}\n' }, { files: { 'src/a.ts': 1 } }))

    expect(lowered.output).toContain('Lower its baseline entry from 2 to 1')
    expect(removed.output).toContain('Remove its entry')
  })

  /** A malformed count must stop the run, not be compared as if it were a real allowance. */
  it.each([0, -1, 1.5, 'x'])('refuses the count %j', (count) => {
    const result = run(repo({ 'src/a.ts': SITE }, { files: { 'src/a.ts': count } }))

    expect(result.status).not.toBe(0)
    expect(result.output).toContain('must record an integer count of 1 or more')
  })

  /**
   * The baseline is part of the change, so without the base comparison
   * a change could list or raise its own new sites.
   */
  it('refuses a new or raised entry against the base revision', () => {
    const root = repo({ 'src/a.ts': SITE + SITE, 'src/b.ts': SITE }, { files: { 'src/a.ts': 1 } })
    commitBase(root)
    setBaseline(root, { files: { 'src/a.ts': 2, 'src/b.ts': 1 } })

    const result = run(root, '--base', 'HEAD')

    expect(result.status).toBe(1)
    expect(result.output).toContain('src/a.ts is recorded at 2 sites, above 1')
    expect(result.output).toContain('src/b.ts is on the baseline but the base revision does not')
  })

  /**
   * In a monorepo the baseline path is relative to the package. Reading it from the repository top
   * would find nothing and silently skip the comparison.
   */
  it('compares with the base revision when the root is below the repository top', () => {
    const top = repo({
      'pkg/src/a.ts': SITE,
      'pkg/scripts/descriptor-literal-baseline.json': JSON.stringify({ files: { 'src/a.ts': 1 } })
    })
    commitBase(top)
    const root = join(top, 'pkg')
    writeFileSync(join(root, 'src', 'a.ts'), SITE + SITE)
    setBaseline(root, { files: { 'src/a.ts': 2 } })

    const result = run(root, '--base', 'HEAD')

    expect(result.status).toBe(1)
    expect(result.output).toContain('src/a.ts is recorded at 2 sites, above 1')
  })

  /**
   * A base without the file holds an empty baseline,
   * so the change that introduces the file cannot list its own site.
   */
  it('treats a base revision without the baseline file as an empty baseline', () => {
    const root = repo({ 'src/a.ts': SITE })
    checked(
      spawnSync('git', ['rm', '-q', '--cached', 'scripts/descriptor-literal-baseline.json'], {
        ...CHILD_LIMITS,
        cwd: root,
        env: ENV
      })
    )
    commitBase(root)
    setBaseline(root, { files: { 'src/a.ts': 1 } })

    const result = run(root, '--base', 'HEAD')

    expect(result.status).toBe(1)
    expect(result.output).toContain('src/a.ts is on the baseline but the base revision does not')
    expect(run(root).status).toBe(0)
  })

  /** A mistyped or missing ref must fail loudly rather than skip the base comparison. */
  it('refuses an unknown base revision and an option with no value', () => {
    const root = repo({ 'src/a.ts': 'export {}\n' })

    const unknown = run(root, '--base', 'no-such-ref')
    expect(unknown.status).not.toBe(0)
    expect(unknown.output).toContain('not a revision in this repository')
    expect(run(root, '--base').output).toContain('--base needs a value.')
  })

  /** The generated baseline must be accepted by the very next check, or adoption starts red. */
  it('writes the baseline from the sites it finds', () => {
    const root = repo({ 'src/a.ts': SITE + SITE, 'src/b.ts': SITE })

    expect(run(root, '--write-baseline').status).toBe(0)
    expect(run(root).status).toBe(0)
  })

  /** A wrong root or layout must not pass as clean when nothing was read. */
  it('fails when there is no source to check', () => {
    const result = run(repo({ 'lib/a.ts': SITE }))

    expect(result.status).toBe(1)
    expect(result.output).toContain('nothing was checked')
  })
})

/**
 * Runs the script with `args` and reads its output only after a pause, the way a slow reader of a pipe
 * does, so a run that exits before its output is written loses the rest. The readers are attached at
 * spawn and paused, not attached after the pause: when a child exits, Node discards what a stream with
 * no reader holds, so a run that failed early would leave no output to say why.
 */
async function runReadLate(args: string[]): Promise<Result> {
  const child = spawn(process.execPath, [SCRIPT, ...args], { ...CHILD_LIMITS, env: ENV })
  const closed = new Promise<number | null>((done) => {
    child.on('close', done)
  })
  let output = ''
  const streams = [child.stdout, child.stderr]
  for (const stream of streams) {
    stream.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk
    })
    stream.pause()
  }
  await new Promise<void>((done) => setTimeout(done, 1500))
  for (const stream of streams) stream.resume()
  return { status: await closed, output }
}

describe('a long run', () => {
  /** A list longer than the pipe holds still reaches its end: exiting at once could cut it short. */
  // It waits 1.5 s on purpose before reading, so its budget is set apart from the 5 s default.
  it('prints the whole list before it exits', async () => {
    const count = 3000
    const files = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`src/gone-${String(i)}.ts`, 1])
    )
    const root = repo({ 'src/a.ts': 'export {}\n' }, { files })
    const result = await runReadLate(['--root', root])
    const listed = result.output.split('has no site left').length - 1
    // The start of the output sits on both sides, so a failure prints it beside the status and the count.
    const start = result.output.slice(0, 600)
    expect({ status: result.status, listed, start }).toEqual({ status: 1, listed: count, start })
    expect(result.output).toContain(`\n${String(count)} descriptor problem(s).`)
  }, 15_000)
})
