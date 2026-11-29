// A script that decides whether it was started directly must compare real paths. Node resolves a symlink in
// the module's URL and keeps it in argv[1], so an unresolved compare is false when the script is started
// through a symlinked directory: nothing runs, and the process exits 0, which a gate reads as a pass.
// Two checks: no script under .github holds another form of the guard, and each script of this repository's own
// does through a symlink what it does directly.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, sep } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const GITHUB = fileURLToPath(new URL('../../', import.meta.url))

// The form this repository's own scripts use.
const OWN = /process\.argv\[1\] && existsSync\(process\.argv\[1\]\) && realpathSync\(process\.argv\[1\]\) === realpathSync\(fileURLToPath\(import\.meta\.url\)\)/g
// The two forms the script templates use. The libraries copy those files, so they are accepted as written.
const TEMPLATE = [
  /const entry = process\.argv\[1\];?\s+return \(?\s*entry !== undefined &&\s+existsSync\(entry\) &&\s+realpathSync\(entry\) === realpathSync\(fileURLToPath\(import\.meta\.url\)\)/g,
  /process\.argv\[1\] && import\.meta\.url === pathToFileURL\(realpathSync\(process\.argv\[1\]\)\)\.href/g
]
// What is left of a script once the accepted forms are taken out must not read the entry path or compare with it.
const GUARD_PARTS = [
  /process\.argv(\[1\]|\.at\(1\))/,
  /\[\s*,\s*[A-Za-z_$][^\]]*\]\s*=\s*process\.argv\b/,
  /import\.meta\.(url|filename)\s*[!=]==/,
  /[!=]==\s*import\.meta\.(url|filename)/,
  /import\.meta\.main|require\.main/
]

/** What of an entry guard in `source` is not one of the accepted forms. Comment lines are not read. */
function unresolved(source) {
  let rest = source.replace(/^\s*(\/\/|\*|\/\*).*$/gm, '')
  for (const form of [OWN, ...TEMPLATE]) rest = rest.replace(form, '')
  return GUARD_PARTS.filter((part) => part.test(rest)).map((part) => part.exec(rest)[0])
}

/** The scripts under .github that are run, not tests of one and not data a test reads. */
function scripts() {
  return readdirSync(GITHUB, { recursive: true })
    .map((path) => path.split(sep).join('/'))
    .filter((path) => /\.[cm]?[jt]s$/.test(path))
    .filter((path) => !/(^|\/)(node_modules|fixtures[^/]*)\//.test(path) && !/\.(test|spec|e2e-spec)\./.test(basename(path)))
    .sort()
}

const read = (path) => readFileSync(join(GITHUB, path), 'utf8')

// The rule has to refuse what it exists for, or a pattern that stops matching would leave the next check green.
test('the rule refuses each unresolved form of the guard and accepts the resolved ones', () => {
  const refused = [
    'if (import.meta.url === pathToFileURL(process.argv[1]).href) main()',
    "if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main()",
    'if (process.argv[1] === fileURLToPath(import.meta.url)) main()',
    'if (resolve(process.argv.at(1)) === fileURLToPath(import.meta.url)) main()',
    'const [, entry] = process.argv',
    'if (import.meta.filename === entry) main()',
    'if (require.main === module) main()',
    'if (import.meta.main) main()'
  ]
  for (const source of refused) assert.notDeepEqual(unresolved(source), [], source)
  const accepted = [
    'if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main()',
    'const entry = process.argv[1]\n  return (\n    entry !== undefined &&\n    existsSync(entry) &&\n    realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))\n  )',
    'if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {',
    '// argv: process.argv[1] is this script\nmain(process.argv.slice(2))'
  ]
  for (const source of accepted) assert.deepEqual(unresolved(source), [], source)
})

// Every script, a new one included, is read: the guard is copied from a neighbour more often than written.
test('no script under .github compares an unresolved entry path', () => {
  const found = scripts().flatMap((path) => unresolved(read(path)).map((part) => `.github/${path}: ${part}`))
  assert.deepEqual(found, [])
})

let root

before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'entry-guard-')))
  // A copy, so that a script that writes beside itself writes here.
  cpSync(GITHUB, join(root, 'real', '.github'), { recursive: true, filter: (path) => basename(path) !== 'node_modules' })
  symlinkSync(join(root, 'real'), join(root, 'linked'), 'dir')
  mkdirSync(join(root, 'cwd'))
})

after(() => rmSync(root, { recursive: true, force: true }))

/** Runs the copy of `script` reached through `base`, with no PATH and no token, from an empty directory. */
function run(base, script, args) {
  const result = spawnSync(process.execPath, [join(root, base, '.github', script), ...args], {
    cwd: join(root, 'cwd'),
    env: { PATH: join(root, 'none'), HOME: root, TMPDIR: root },
    encoding: 'utf8',
    timeout: 60_000
  })
  const output = `${result.stdout}${result.stderr}`
  return { status: result.status, printed: output.trim() !== '', unloaded: output.includes('ERR_MODULE_NOT_FOUND') }
}

// The scripts are picked by what they read, not by the guard they should hold: one that went back to another
// form is still run. With no argument each of these fails or prints, which a skipped run does not. build-patterns
// says nothing when its copies agree, so one is changed in the throwaway copy and it is asked to check.
test('each script does through a symlinked directory what it does directly', () => {
  const guarded = scripts().filter((path) => !path.startsWith('script-templates/') && /process\.argv\[1\]/.test(read(path)))
  assert.ok(guarded.includes('scripts/script-family/check-family.mjs'), `no entry guard was found under ${GITHUB}`)
  writeFileSync(join(root, 'real', '.github', 'ai-attribution', 'patterns.json'), '{}\n')
  for (const script of guarded) {
    const args = script === 'ai-attribution/build-patterns.mjs' ? ['--check'] : []
    const direct = run('real', script, args)
    // A script whose import fails never reaches its guard, and would fail alike through the link.
    assert.equal(direct.unloaded, false, `${script}: an import of it does not resolve in the copy`)
    assert.ok(direct.status !== 0 || direct.printed, `${script}: a direct run is indistinguishable from a skipped one`)
    assert.deepEqual(run('linked', script, args), direct, script)
  }
})
