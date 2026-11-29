// Runs the check-mutation-directives script template the way an adopter holds it. Its test reads the mutator names
// from the repository's own node_modules, so it cannot run from the templates directory: a repository is laid out
// around it, with stand-in Stryker packages that know one mutator and this repository's TypeScript.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { victim } from '../template-git-env/victim.mjs'

const TEMPLATE = fileURLToPath(
  new URL('../../script-templates/check-mutation-directives/check-mutation-directives.test.mjs', import.meta.url)
)

const TYPESCRIPT = dirname(createRequire(import.meta.url).resolve('typescript/package.json'))

const PACKAGES = {
  'core/index.js': '',
  'instrumenter/index.js': '',
  'instrumenter/mutators/index.js': "export const allMutators = [{ name: 'StringLiteral' }]\n"
}

it('the check-mutation-directives template passes its own test in an adopter', () => {
  const root = mkdtempSync(join(tmpdir(), 'adopter-'))
  const caller = victim()
  try {
    mkdirSync(join(root, 'scripts'))
    for (const file of ['check-mutation-directives.mjs', 'check-mutation-directives.test.mjs']) {
      cpSync(join(dirname(TEMPLATE), file), join(root, 'scripts', file))
    }
    for (const [path, text] of Object.entries(PACKAGES)) {
      const [name] = path.split('/')
      const dir = join(root, 'node_modules', '@stryker-mutator', name)
      mkdirSync(join(root, 'node_modules', '@stryker-mutator', name, 'mutators'), { recursive: true })
      writeFileSync(join(dir, 'package.json'), '{ "type": "module", "main": "index.js" }')
      writeFileSync(join(root, 'node_modules', '@stryker-mutator', path), text)
    }
    symlinkSync(TYPESCRIPT, join(root, 'node_modules', 'typescript'), 'dir')

    const env = { ...process.env, ...caller.env }
    // Set by the outer test run; with it the inner run reports to a parent that is not listening.
    delete env.NODE_TEST_CONTEXT
    const result = spawnSync(process.execPath, ['--test', 'scripts/check-mutation-directives.test.mjs'], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 120_000
    })

    assert.equal(result.status, 0, result.stdout.slice(-3000))
    assert.deepEqual(caller.changes(), [])
  } finally {
    caller.remove()
    rmSync(root, { recursive: true, force: true })
  }
})
