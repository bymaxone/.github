/**
 * @fileoverview Tests for the mutation-directive gate: it has to fail when it cannot check a
 * directive, not only when one is wrong.
 * @layer scripts
 *
 * Each case runs the real command against a throwaway source tree and reads its exit status.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('./check-mutation-directives.mjs', import.meta.url))
const PACKAGES = fileURLToPath(new URL('../node_modules', import.meta.url))

const roots = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

/**
 * A temporary tree holding `source` at `path`. The script reads the mutator names from the tree it
 * inspects, so `installed` links this repository's packages into it.
 */
function tree(source, { installed = true, path = 'src/probe.ts' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mutation-directives-'))
  roots.push(root)
  if (installed) symlinkSync(PACKAGES, join(root, 'node_modules'), 'dir')
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, source)
  return root
}

/** `comment` above one statement. */
const above = (comment) => `${comment}\nexport const probe = 1\n`

/** A tree whose `src/probe.ts` carries one directive for `mutators`. */
function project(mutators, options) {
  return tree(above(`// Stryker disable next-line ${mutators}: a reason`), options)
}

/**
 * A tree with stand-in Stryker packages whose mutator module is `mutators`, so a case can choose what
 * the script reads from it.
 */
function projectWithStubStryker(mutators) {
  const root = project('StringLiteral', { installed: false })
  for (const [name, file, source] of [
    ['core', 'index.js', ''],
    ['instrumenter', 'index.js', ''],
    ['instrumenter', 'mutators/index.js', mutators]
  ]) {
    const dir = join(root, 'node_modules', '@stryker-mutator', name)
    mkdirSync(join(dir, 'mutators'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), '{ "type": "module", "main": "index.js" }')
    writeFileSync(join(dir, file), source)
  }
  return root
}

/** Runs the script with `root` as the working directory. */
function run(root) {
  const result = spawnSync(process.execPath, [SCRIPT], { cwd: root, encoding: 'utf8' })
  return { status: result.status, output: result.stdout + result.stderr }
}

// Scenario: a known mutator name with a reason is accepted.
test('passes a directive that names a mutator the installed Stryker has', () => {
  const { status, output } = run(project('StringLiteral'))
  assert.equal(status, 0, output)
})

// Scenario: an unknown name silences nothing, so the gate fails and prints the accepted ones.
test('fails a directive that names no known mutator, and lists the ones Stryker has', () => {
  const { status, output } = run(project('NoSuchMutator'))
  assert.equal(status, 1)
  assert.match(output, /unknown mutator "NoSuchMutator"/)
  assert.match(output, /Mutators Stryker accepts: .*StringLiteral/)
})

// Scenario: a trailing comma leaves an empty entry in the list.
test('fails a mutator list with a dangling comma', () => {
  const { status, output } = run(project('StringLiteral,'))
  assert.equal(status, 1)
  assert.match(output, /empty entry in the mutator list/)
})

// Scenario: a tree without Stryker gives no names to check against.
test('fails when the mutator names cannot be loaded', () => {
  const { status, output } = run(project('StringLiteral', { installed: false }))
  assert.equal(status, 1, output)
  assert.match(output, /Cannot find module '@stryker-mutator\/core'/)
})

for (const [shape, source] of [
  ['an empty list', 'export const allMutators = []\n'],
  ['no list', 'export const other = 1\n']
]) {
  // Scenario: an instrumenter yields no names. Without the guard the run would still fail, calling every
  // named mutator unknown (empty list) or with a TypeError (no list); the guard gives the accurate error.
  test(`fails when the instrumenter exports ${shape} of mutators`, () => {
    const { status, output } = run(projectWithStubStryker(source))
    assert.equal(status, 1, output)
    assert.match(output, /exports no mutator names/)
  })
}

for (const mutators of ['all', 'stringliteral', 'StringLiteral, StringLiteral']) {
  // Scenario: the wildcard, a name in other letter case and a list with spaces are all forms Stryker takes.
  test(`passes the mutator list "${mutators}"`, () => {
    const { status, output } = run(project(mutators))
    assert.equal(status, 0, output)
  })
}

for (const comment of [
  '// Stryker disable next-line StringLiteral',
  '// Stryker disable next-line StringLiteral:',
  '// Stryker disable next-line StringLiteral:   ',
  '// Stryker disable StringLiteral'
]) {
  // Scenario: a directive without a colon, or with nothing after it, leaves the report with no reason.
  test(`fails "${comment}" for having no reason`, () => {
    const { status, output } = run(tree(above(comment)))
    assert.equal(status, 1, output)
    assert.match(output, /probe\.ts:1 — no reason/)
  })
}

for (const terminator of ['\r', '\u2028']) {
  // Scenario: only "\n" splits the file, so a reason cut by another line terminator can be captured blank.
  test(`fails a blank reason before ${JSON.stringify(terminator)}`, () => {
    const comment = `// Stryker disable next-line StringLiteral: ${terminator}text`
    const { status, output } = run(tree(above(comment)))
    assert.equal(status, 1, output)
    assert.match(output, /probe\.ts:1 — no reason/)
  })
}

// Scenario: a reason written after "--" is dropped by Stryker, and the message says where it went.
test('fails a reason written after "--", and names that cause', () => {
  const { status, output } = run(tree(above('// Stryker disable next-line StringLiteral -- why')))
  assert.equal(status, 1, output)
  assert.match(output, /reason written after "--", which Stryker does not read/)
})

// Scenario: a reason that resumes on the next comment line reaches the report cut in half.
test('fails a reason that wraps onto the next line', () => {
  const comment =
    '// Stryker disable next-line StringLiteral: equivalent because\n// the value is unused'
  const { status, output } = run(tree(above(comment)))
  assert.equal(status, 1, output)
  assert.match(output, /probe\.ts:1 — reason continues on the next line/)
})

for (const next of [
  '// The value is unused.',
  '// eslint-disable-next-line no-console',
  '// prettier-ignore',
  '// @ts-expect-error: probe',
  '// c8 ignore next'
]) {
  // Scenario: a new sentence or another tool's directive below a complete reason is not a wrapped reason.
  test(`passes a directive followed by "${next}"`, () => {
    const comment = `// Stryker disable next-line StringLiteral: a reason\n${next}`
    const { status, output } = run(tree(above(comment)))
    assert.equal(status, 0, output)
  })
}

// Scenario: `restore` lifts a rule, so it carries no reason.
test('passes a restore with no reason', () => {
  const { status, output } = run(tree(above('// Stryker restore all')))
  assert.equal(status, 0, output)
})

for (const comment of [
  '// Stryker disabled next-line StringLiteral: a reason',
  '// Stryker: disable next-line StringLiteral',
  '//  Stryker disable next-line StringLiteral: a reason',
  '// Stryker ignore StringLiteral: a reason'
]) {
  // Scenario: a comment Stryker cannot parse is an ordinary comment to it, so the mutant is never ignored.
  test(`fails "${comment}" as a directive Stryker cannot parse`, () => {
    const { status, output } = run(tree(above(comment)))
    assert.equal(status, 1, output)
    assert.match(output, /probe\.ts:1 — not a directive Stryker can parse/)
  })
}

// Scenario: prose that mentions Stryker without opening the comment with it is not a directive.
test('passes a comment that only mentions Stryker', () => {
  const { status, output } = run(tree(above('// Kept as is: Stryker covers this line.')))
  assert.equal(status, 0, output)
})

// Scenario: a directive inside a block is indented, and is read at its own line like one at the margin.
test('fails an indented directive with no reason, at its line', () => {
  const source = 'function probe() {\n  // Stryker disable next-line StringLiteral\n  return 1\n}\n'
  const { status, output } = run(tree(source))
  assert.equal(status, 1, output)
  assert.match(output, /probe\.ts:2 — no reason/)
})

// Scenario: the rest of an indented reason is indented too.
test('fails an indented reason that wraps onto the next line', () => {
  const source =
    'function probe() {\n  // Stryker disable next-line StringLiteral: equivalent because\n  // the value is unused\n  return 1\n}\n'
  const { status, output } = run(tree(source))
  assert.equal(status, 1, output)
  assert.match(output, /probe\.ts:2 — reason continues on the next line/)
})

// Scenario: one run reports every violation, so a second one is not found only after the first is fixed.
test('reports every violation and counts them', () => {
  const root = tree(above('// Stryker disable next-line StringLiteral'))
  writeFileSync(join(root, 'src', 'other.ts'), above('// Stryker disable StringLiteral'))
  const { status, output } = run(root)
  assert.equal(status, 1, output)
  assert.match(output, /other\.ts:1 — no reason/)
  assert.match(output, /probe\.ts:1 — no reason/)
  assert.match(output, /2 malformed Stryker directive/)
})

// Scenario: a word that only starts with Stryker, such as a product name, does not open a directive.
test('passes a comment that opens with a longer word', () => {
  const { status, output } = run(tree(above('// StrykerJS reads this file.')))
  assert.equal(status, 0, output)
})

for (const path of ['src/deep/er/probe.ts', 'src/probe.tsx']) {
  // Scenario: production source in a subdirectory, or in a .tsx file, is read too.
  test(`reads ${path}`, () => {
    const { status, output } = run(
      tree(above('// Stryker disable next-line StringLiteral'), { path })
    )
    assert.equal(status, 1, output)
    assert.match(output, /probe\.tsx?:1 — no reason/)
  })
}

for (const path of ['src/probe.spec.ts', 'src/probe.test.tsx', 'src/probe.d.ts', 'src/probe.md']) {
  // Scenario: specs, declarations and files that are not TypeScript are not mutated, so their comments are not read.
  test(`leaves ${path} unread`, () => {
    const { status, output } = run(
      tree(above('// Stryker disable next-line StringLiteral'), { path })
    )
    assert.equal(status, 0, output)
  })
}
