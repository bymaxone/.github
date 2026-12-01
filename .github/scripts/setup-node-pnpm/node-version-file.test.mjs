// Guards the `node-version-file` input of the setup-node-pnpm action: the validation step is run with
// bash against a workspace of fixtures, and the setup-node wiring is read from the parsed action.
// Layer: CI tooling. The action is parsed by Ruby's Psych, as the other guards do, so these tests
// need `ruby` and `bash`.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const action = JSON.parse(
  execFileSync('ruby', ['-e', RUBY], {
    input: readFileSync(new URL('../../actions/setup-node-pnpm/action.yml', import.meta.url), 'utf8'),
    encoding: 'utf8',
  }),
);
const step = (name) => action.runs.steps.find((s) => s.name === name);
const validate = step('Validate the Node version file');

const root = realpathSync(mkdtempSync(join(tmpdir(), 'node-version-file-')));
after(() => rmSync(root, { recursive: true, force: true }));
const workspace = join(root, 'workspace');
mkdirSync(join(workspace, 'sub'), { recursive: true });
mkdirSync(join(workspace, 'adir'));
mkdirSync(join(root, 'outside'));
writeFileSync(join(workspace, '.nvmrc'), '24\n');
writeFileSync(join(workspace, 'sub', '.nvmrc'), '24\n');
writeFileSync(join(root, 'outside', '.nvmrc'), '22\n');
symlinkSync(join(workspace, '.nvmrc'), join(workspace, 'link-in'));
symlinkSync(join(root, 'outside', '.nvmrc'), join(workspace, 'link-out'));
symlinkSync(join(root, 'outside'), join(workspace, 'dir-out'));

// The runner's realpath is GNU's, which has `-e`. Where the local one lacks it (macOS), a stand-in
// with the same contract is put first on the PATH: the canonical path, or a failure if it is missing.
const bin = join(root, 'bin');
mkdirSync(bin);
if (spawnSync('realpath', ['-e', '--', '/']).status !== 0) {
  writeFileSync(
    join(bin, 'realpath'),
    `#!/bin/sh\nexec node -e 'try { console.log(require("fs").realpathSync(process.argv[1])) } catch { process.exit(1) }' "$3"\n`,
  );
  chmodSync(join(bin, 'realpath'), 0o755);
}

const run = (file) =>
  spawnSync('bash', ['-c', validate.run], {
    encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_WORKSPACE: workspace, NODE_VERSION_FILE: file },
  });

test('the validation step runs only when a file is given and takes it from the environment', () => {
  assert.equal(validate.if, "inputs.node-version-file != ''");
  assert.deepEqual(validate.env, { NODE_VERSION_FILE: '${{ inputs.node-version-file }}' });
  assert.doesNotMatch(validate.run, /\$\{\{/);
});

test('a file inside the workspace, directly or through a symlink that stays inside, is accepted', () => {
  for (const file of ['.nvmrc', 'sub/.nvmrc', './.nvmrc', 'link-in']) {
    const r = run(file);
    assert.equal(r.status, 0, `${file}: ${r.stdout}${r.stderr}`);
  }
});

test('a path that could leave the workspace is refused before setup-node reads it', () => {
  const refused = {
    [join(workspace, '.nvmrc')]: /is absolute/,
    '../outside/.nvmrc': /contains '\.\.'/,
    'sub/../.nvmrc': /contains '\.\.'/,
    'link-out': /outside the workspace/,
    'dir-out/.nvmrc': /outside the workspace/,
    missing: /does not exist/,
    adir: /is not a regular file/,
  };
  for (const [file, reason] of Object.entries(refused)) {
    const r = run(file);
    assert.equal(r.status, 1, `${file}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /^::error title=node-version-file::/, file);
    assert.match(r.stdout, reason, file);
  }
});

// setup-node uses `node-version` whenever both are given, so the version must be empty when a file is.
test('the file, when given, is what setup-node reads', () => {
  const setup = step('Set up Node');
  assert.equal(setup.with['node-version'], "${{ inputs.node-version-file == '' && inputs.node-version || '' }}");
  assert.equal(setup.with['node-version-file'], '${{ inputs.node-version-file }}');
  const steps = action.runs.steps;
  assert.ok(steps.indexOf(validate) < steps.indexOf(setup), 'validated before setup-node runs');
  assert.equal(action.inputs['node-version-file'].default, '');
});
