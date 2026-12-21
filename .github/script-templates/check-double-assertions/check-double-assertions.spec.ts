/**
 * @fileoverview Pins `scripts/check-double-assertions.mjs`, the gate for `as unknown as`. It is plain Node, so
 * each case runs it the way CI does, as a child process against a throwaway git repository, and
 * asserts the exit code and the printed problems.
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

const SCRIPT = resolve(__dirname, '..', 'scripts', 'check-double-assertions.mjs')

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

/** One double assertion, written the way the rule forbids. */
const SITE = 'const a = value as unknown as string\n'

/** Lays out a git repository holding `files` (path to text), all added to the index. */
function repo(files: Record<string, string>, baseline: unknown = { files: {} }): string {
  const root = mkdtempSync(join(tmpdir(), 'double-assertion-spec-'))
  roots.push(root)
  checked(spawnSync('git', ['init', '-q'], { ...CHILD_LIMITS, cwd: root, env: ENV }))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, dirname(path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  mkdirSync(join(root, 'scripts'), { recursive: true })
  writeFileSync(join(root, 'scripts', 'double-assertion-baseline.json'), JSON.stringify(baseline))
  checked(spawnSync('git', ['add', '-A'], { ...CHILD_LIMITS, cwd: root, env: ENV }))
  return root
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

/** Rewrites the working-tree baseline of `root` without committing it. */
function setBaseline(root: string, baseline: unknown): void {
  writeFileSync(join(root, 'scripts', 'double-assertion-baseline.json'), JSON.stringify(baseline))
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

describe('check-double-assertions', () => {
  /** A clean tree must pass, otherwise the gate blocks every change. */
  it('passes when no file holds a double assertion', () => {
    const result = run(repo({ 'src/a.ts': 'export const a = 1\n', 'test/b.ts': 'export {}\n' }))

    expect(result.status).toBe(0)
    expect(result.output).toContain('No tracked source or test file')
  })

  /** Library code, tests and TSX are all in scope; skipping one would leave room for new sites. */
  it.each(['src/a.ts', 'test/a.ts', 'src/view.tsx'])('fails a new site in %s', (path) => {
    const result = run(repo({ [path]: SITE }))

    expect(result.status).toBe(1)
    expect(result.output).toContain(`${path} has 1 double-assertion site(s)`)
  })

  /**
   * Formatting must not hide a site, and two on one line count twice,
   * which is why the tree is parsed instead of the lines being searched.
   */
  it('counts a site that is parenthesized, split over lines, or nested in a call', () => {
    const text = [
      'const a = (value as unknown) as string',
      'const b = value as unknown as',
      '  string',
      'const c = f(value as unknown as number, other as unknown as string)'
    ].join('\n')

    const result = run(repo({ 'src/a.ts': text }))

    expect(result.output).toContain('src/a.ts has 4 double-assertion site(s)')
  })

  /**
   * `unknown` can be written in parentheses, and an assertion can be written in angle brackets or wrapped in
   * a non-null or `satisfies` expression. Every spelling launders the type the same way, so each is a site;
   * a gate that reads only `x as unknown as T` is passed by a one-character change.
   */
  it.each([
    ['a parenthesized unknown', 'const a = value as (unknown) as string'],
    ['a doubly parenthesized unknown', 'const a = value as ((unknown)) as string'],
    ['angle brackets on both assertions', 'const a = <string><unknown>value'],
    ['an angle-bracket unknown in parentheses', 'const a = <string><(unknown)>value'],
    ['an angle-bracket outer over an as unknown', 'const a = <string>(value as unknown)'],
    ['an as outer over an angle-bracket unknown', 'const a = (<unknown>value) as string'],
    ['an angle-bracket outer over an angle-bracket unknown', 'const a = <string>(<unknown>value)'],
    ['a non-null between the assertions', 'const a = (value as unknown)! as string'],
    [
      'a satisfies between the assertions',
      'const a = (value as unknown) satisfies unknown as string'
    ],
    ['parentheses and a non-null together', 'const a = ((value as (unknown))!) as string'],
    ['a union holding any', 'const a = value as (any | never) as string'],
    ['a union holding unknown', 'const a = value as (string | unknown) as string'],
    ['a union of only never', 'const a = value as (never | never) as string'],
    ['a union in angle brackets', 'const a = <string><any | string>value'],
    ['a nested union', 'const a = value as (string | (number | any)) as string'],
    ['an intersection holding never', 'const a = value as (string & never) as number'],
    ['an intersection holding any', 'const a = value as (string & any) as number'],
    [
      'an intersection of two disjoint primitives',
      'const a = value as (string & number) as string'
    ],
    ['an intersection of two different literals', "const a = value as ('a' & 'b') as number"],
    [
      'an intersection of a literal and another primitive',
      "const a = value as ('a' & number) as string"
    ],
    ['an intersection of two numeric literals', 'const a = value as (1 & 2) as string'],
    [
      'an intersection of a literal and a disjoint literal kind',
      "const a = value as ('a' & 1) as string"
    ],
    ['an intersection of two different bigint literals', 'const a = value as (1n & 2n) as string'],
    [
      'an intersection of a bigint literal and its negation',
      'const a = value as (1n & -1n) as string'
    ],
    [
      'a union of only disjoint intersections',
      'const a = value as ((string & number) | (boolean & bigint)) as string'
    ],
    [
      'a union holding an intersection with any',
      'const a = value as ((string & any) | number) as string'
    ],
    [
      'a union whose member is an intersection with any, listed last',
      'const a = value as (string | (string & any)) as number'
    ],
    [
      'a union of only intersections with never',
      'const a = value as ((string & never) | (number & never)) as string'
    ],
    [
      'an intersection holding a union that holds any',
      'const a = value as (string & (any | number)) as number'
    ],
    [
      'a disjoint primitive one intersection down',
      'const a = value as (string & (number & {})) as boolean'
    ],
    [
      'a disjoint primitive two intersections down',
      'const a = value as (string & ({} & ({} & number))) as boolean'
    ],
    [
      'two disjoint literals each inside its own intersection',
      "const a = value as (({} & 'a') & ({} & 'b')) as number"
    ],
    [
      'disjoint primitives behind extra parentheses at both depths',
      'const a = value as (((string & {})) & ((((number)) & {}))) as boolean'
    ],
    [
      'a union of only nested disjoint intersections',
      'const a = value as ((string & (number & {})) | never) as boolean'
    ],
    [
      'a union holding a nested any intersection beside a disjoint primitive',
      'const a = value as ((string & (number & any)) | number) as boolean'
    ],
    [
      'a union holding an any two intersections down',
      'const a = value as ((string & ({} & (number & any))) | number) as boolean'
    ],
    [
      'a union holding a parenthesized nested any listed first',
      "const a = value as ((((any & 'a')) & 'b') | number) as boolean"
    ],
    ['an any inner hop', 'const a = value as any as string'],
    ['a never inner hop', 'const a = value as never as string'],
    ['a parenthesized any', 'const a = value as (any) as string'],
    ['a doubly parenthesized never', 'const a = value as ((never)) as string'],
    ['angle brackets through any', 'const a = <string><any>value'],
    ['angle brackets through never', 'const a = <string><never>value'],
    ['an angle-bracket outer over an as never', 'const a = <string>(value as never)'],
    ['an as outer over an angle-bracket any', 'const a = (<any>value) as string']
  ])('counts a site spelled with %s', (_name, text) => {
    const result = run(repo({ 'src/a.ts': `${text}\n` }))

    expect(result.status).toBe(1)
    expect(result.output).toContain('src/a.ts has 1 double-assertion site(s)')
  })

  /** Visiting a nested intersection more than once per level multiplies the cost, and a short type stalls the gate. */
  it('classifies a deeply nested intersection without visiting a level twice', () => {
    const type = `${'({} & '.repeat(40)}string${')'.repeat(40)}`
    const root = repo({ 'src/a.ts': `const a = value as (${type} & number) as boolean\n` })

    const result = checked(
      spawnSync(process.execPath, [SCRIPT, '--root', root], {
        ...CHILD_LIMITS,
        encoding: 'utf8',
        env: ENV,
        timeout: 20_000
      })
    )

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('src/a.ts has 1 double-assertion site(s)')
  })

  /** An angle-bracket assertion is not valid in TSX, so it cannot hide a site there, but the `as` spellings can. */
  it('counts a parenthesized unknown in a TSX file', () => {
    const result = run(repo({ 'src/view.tsx': 'export const a = value as (unknown) as string\n' }))

    expect(result.output).toContain('src/view.tsx has 1 double-assertion site(s)')
  })

  /** `.mts` and `.cts` are TypeScript; a file with either extension must not be a way around the gate. */
  it.each(['src/a.mts', 'src/a.cts', 'test/a.mts'])('fails a new site in %s', (path) => {
    const result = run(repo({ [path]: SITE }))

    expect(result.status).toBe(1)
    expect(result.output).toContain(`${path} has 1 double-assertion site(s)`)
  })

  /** A single hop, or a hop through a type that is not `unknown`, `any` or `never`, is not laundering; flagging it blocks harmless code. */
  it.each([
    'const a = <string>value',
    'const a = <unknown>value',
    'const a = value as (unknown)',
    'const a = value as never',
    'const a = value as any',
    'const a = <never>value',
    'const a = <any>value',
    'const a = (value as never)!',
    'const a = (value as number) as string',
    'const a = <string>(value as number)',
    'const a = (<number>value) as string',
    'const a = value! as string',
    'const a = (value as string)! as string',
    'const a = value as (string | number) as string',
    'const a = value as (string | never) as string',
    'const a = value as (unknown & string) as number',
    'const a = value as (string & (unknown | number)) as number',
    'const a = value as ((string & never) | number) as string',
    'const a = value as (string & (string | never)) as number',
    "const a = value as ('a' & string) as number",
    "const a = value as ('a' & 'a') as number",
    'const a = value as (string & (string & {})) as number',
    "const a = value as ('a' & ({} & ('a' & string))) as number",
    'const a = value as (string & ({} | (number & {}))) as boolean',
    'const a = value as (true & boolean) as string',
    'const a = value as (string & { brand: 1 }) as number',
    'const a = value as ((string & number) | string) as number',
    'const a = value as (0x10n & 16n) as string',
    'const a = value as (0n & -0n) as string',
    'const a = value as (9007199254740992 & 9007199254740993) as string'
  ])('does not count the single or typed hop in %s', (text) => {
    expect(run(repo({ 'src/a.ts': `${text}\n` })).status).toBe(0)
  })

  /**
   * Text that only mentions the pattern, a single assertion and out-of-scope files are not sites;
   * flagging them would block harmless changes.
   */
  it('does not count a mention in a string or a comment, a single assertion, or a file out of scope', () => {
    const files = {
      'src/a.ts':
        "// value as unknown as string\nconst a = 'x as unknown as y'\nconst b = v as unknown\nconst c = v as string\n",
      'scripts/tool.ts': SITE
    }

    expect(run(repo(files)).status).toBe(0)
  })

  /** Recorded debt is tolerated, so the gate can be adopted without fixing everything first. */
  it('passes a baselined file at its recorded count', () => {
    const result = run(repo({ 'src/a.ts': SITE }, { files: { 'src/a.ts': 1 } }))

    expect(result.status).toBe(0)
  })

  /** An entry allows only its recorded number, not any number of sites in that file. */
  it('fails a baselined file that gained a site', () => {
    const result = run(repo({ 'src/a.ts': SITE + SITE }, { files: { 'src/a.ts': 1 } }))

    expect(result.status).toBe(1)
    expect(result.output).toContain(
      'src/a.ts grew from 1 to 2 sites. A baselined file may only shrink.'
    )
  })

  /** A count left too high would let the removed site come back unnoticed. */
  it('fails until the entry of a file that lost a site is lowered', () => {
    const result = run(repo({ 'src/a.ts': SITE }, { files: { 'src/a.ts': 2 } }))

    expect(result.status).toBe(1)
    expect(result.output).toContain('Lower its baseline entry from 2 to 1')
  })

  /** A leftover entry for a clean file would let it regress later without failing. */
  it('fails until the entry of a file with no site left is removed', () => {
    const result = run(repo({ 'src/a.ts': 'export {}\n' }, { files: { 'src/a.ts': 1 } }))

    expect(result.status).toBe(1)
    expect(result.output).toContain('Remove its entry')
  })

  /** A malformed count must stop the run, not be compared as if it were a real allowance. */
  it.each([0, -1, 1.5, 'x'])(
    'refuses the baseline count %j, which is not a positive integer',
    (count) => {
      const result = run(repo({ 'src/a.ts': SITE }, { files: { 'src/a.ts': count } }))

      expect(result.status).not.toBe(0)
      expect(result.output).toContain('must record an integer count of 1 or more')
    }
  )

  describe('against a base revision', () => {
    /** The baseline is part of the change, which must not be able to list its own new site. */
    it('refuses a baseline entry the base did not have', () => {
      const root = repo({ 'src/a.ts': SITE }, { files: {} })
      commitBase(root)
      setBaseline(root, { files: { 'src/a.ts': 1 } })

      const result = run(root, '--base', 'HEAD')

      expect(result.status).toBe(1)
      expect(result.output).toContain('the base revision does not have it')
    })

    /** Raising an existing entry is the other way to admit a new site, and is refused too. */
    it('refuses a baseline entry raised above the base', () => {
      const root = repo({ 'src/a.ts': SITE + SITE }, { files: { 'src/a.ts': 1 } })
      commitBase(root)
      setBaseline(root, { files: { 'src/a.ts': 2 } })

      const result = run(root, '--base', 'HEAD')

      expect(result.output).toContain(
        'src/a.ts is recorded at 2 sites, above 1 on the base revision'
      )
    })

    /**
     * A flag with no value, for instance from an empty CI variable, must be a usage error
     * and not a run that quietly drops the comparison.
     */
    it('refuses an option that has no value instead of skipping the base comparison', () => {
      const root = repo({ 'src/a.ts': SITE + SITE }, { files: { 'src/a.ts': 1 } })
      commitBase(root)
      setBaseline(root, { files: { 'src/a.ts': 2 } })

      for (const option of ['--base', '--baseline']) {
        const result = run(root, option)

        expect(result.status).toBe(2)
        expect(result.output).toContain(`${option} needs a value.`)
      }
    })

    /**
     * The base comparison must not reject an untouched entry,
     * and a ref that does not resolve must not pass.
     */
    it('passes an entry unchanged from the base revision, and fails on an unknown revision', () => {
      const root = repo({ 'src/a.ts': SITE }, { files: { 'src/a.ts': 1 } })
      commitBase(root)

      expect(run(root, '--base', 'HEAD').status).toBe(0)
      const unknown = run(root, '--base', 'no-such-ref')
      expect(unknown.status).not.toBe(0)
      expect(unknown.output).toContain('not a revision in this repository')
    })

    /**
     * In a monorepo the baseline path is relative to the package, so reading it from the
     * repository top would miss it and refuse every entry the base does have.
     */
    it('compares with the base revision when the root is below the repository top', () => {
      const top = repo({
        'pkg/src/a.ts': SITE,
        'pkg/scripts/double-assertion-baseline.json': JSON.stringify({ files: { 'src/a.ts': 1 } })
      })
      commitBase(top)

      expect(run(join(top, 'pkg'), '--base', 'HEAD').status).toBe(0)
    })

    /**
     * A base without the file holds an empty baseline,
     * so the change that introduces the file cannot list its own site.
     */
    it('treats a base revision without the baseline file as an empty baseline', () => {
      const root = repo({ 'src/a.ts': SITE })
      checked(
        spawnSync('git', ['rm', '-q', '--cached', 'scripts/double-assertion-baseline.json'], {
          ...CHILD_LIMITS,
          cwd: root,
          env: ENV
        })
      )
      commitBase(root)
      setBaseline(root, { files: { 'src/a.ts': 1 } })

      const result = run(root, '--base', 'HEAD')

      expect(result.status).toBe(1)
      expect(result.output).toContain('the base revision does not have it')
      expect(run(root).status).toBe(0)
    })
  })

  /** The generated baseline must be accepted by the very next check, or adoption starts red. */
  it('writes the baseline from the sites it finds', () => {
    const root = repo({ 'src/a.ts': SITE + SITE, 'test/b.ts': SITE })

    const written = run(root, '--write-baseline')
    const checked = run(root)

    expect(written.status).toBe(0)
    expect(checked.status).toBe(0)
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
    const files = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`src/gone-${String(i)}.ts`, 1])
    )
    const root = repo({ 'src/a.ts': 'export {}\n' }, { files })
    const result = await runReadLate(['--root', root])
    expect(result.status).toBe(1)
    expect(result.output.split('has no site left').length - 1).toBe(count)
    expect(result.output).toContain(`\n${String(count)} double-assertion problem(s).`)
  }, 15_000)
})
