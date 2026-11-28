// Guards node-lib-ci's `peer-floor` job: which version it reads as each range's floor, what it
// refuses, that a peer installed at another version fails, and that the job blocks its caller.
// Layer: CI tooling. The workflow is parsed by Ruby's Psych; its step runs under bash against a
// fixture repository, with a stand-in `pnpm` that records the call and installs what the rewritten
// manifest names, or another version where an override applies.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';

const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const source = readFileSync(new URL('../../workflows/node-lib-ci.yml', import.meta.url), 'utf8');
const job = JSON.parse(execFileSync('ruby', ['-e', RUBY], { input: source, encoding: 'utf8' })).jobs['peer-floor'];
const step = job.steps.find((candidate) => candidate.env?.PEER_FLOOR !== undefined);

const PEERS = { ioredis: '^6.0.0', '@nestjs/common': '^11.0.16', zod: '^4.6.6' };

function run(t, input, { overrides = {}, peers = PEERS, exit = 0 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'peer-floor-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, text) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  put(
    'package.json',
    JSON.stringify({
      name: '@bymax-one/nest-cache',
      peerDependencies: peers,
      devDependencies: { ioredis: '^6.0.0' },
      dependencies: { '@nestjs/common': '11.1.20' },
      optionalDependencies: { zod: '4.7.0' },
    }),
  );
  put('node_modules/ioredis/package.json', JSON.stringify({ version: '6.1.0' }));
  put(
    'bin/pnpm',
    `#!/usr/bin/env node
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs')
writeFileSync('pnpm-args.json', JSON.stringify(process.argv.slice(2)))
if (${exit}) process.exit(${exit})
const overrides = ${JSON.stringify(overrides)}
for (const [name, spec] of Object.entries(JSON.parse(readFileSync('package.json', 'utf8')).devDependencies)) {
  if (overrides[name] === null) continue
  mkdirSync('node_modules/' + name, { recursive: true })
  writeFileSync('node_modules/' + name + '/package.json', JSON.stringify({ version: overrides[name] ?? spec }))
}
`,
  );
  chmodSync(join(root, 'bin/pnpm'), 0o755);
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: `${join(root, 'bin')}${delimiter}${process.env.PATH}`, PEER_FLOOR: input },
  });
  const read = (path) => {
    try {
      return JSON.parse(readFileSync(join(root, path), 'utf8'));
    } catch {
      return null;
    }
  };
  return { status: result.status, out: result.stdout, args: read('pnpm-args.json'), manifest: read('package.json') };
}

test('the job is off unless the input names something, blocks its caller, and reads the input only from the environment', () => {
  assert.equal(job.if, "inputs.peer-floor != ''");
  assert.equal(job['continue-on-error'], undefined);
  assert.equal(step.env.PEER_FLOOR, '${{ inputs.peer-floor }}');
  assert.doesNotMatch(step.run, /\$\{\{/);
  const commands = job.steps.map((candidate) => candidate.run);
  assert.deepEqual(commands.slice(-2), ['pnpm typecheck', '${{ inputs.unit-command }}']);
});

test('each named peer is written as its exact floor and installed, with both versions printed', (t) => {
  const result = run(t, ' ioredis\n@nestjs/common zod ioredis ');
  assert.equal(result.status, 0, result.out);
  assert.deepEqual(result.args, ['install', '--no-frozen-lockfile']);
  assert.deepEqual(result.manifest.devDependencies, { ioredis: '6.0.0', '@nestjs/common': '11.0.16', zod: '4.6.6' });
  assert.deepEqual(result.manifest.dependencies, {});
  assert.deepEqual(result.manifest.optionalDependencies, {});
  assert.deepEqual(result.manifest.peerDependencies, PEERS);
  assert.match(result.out, /^ioredis \^6\.0\.0: lockfile 6\.1\.0, testing 6\.0\.0$/m);
});

test('the floor is the lowest version the range declares', (t) => {
  for (const [range, floor] of [
    ['^6.0.0', '6.0.0'],
    ['~1.2.3', '1.2.3'],
    ['>=1.6.15', '1.6.15'],
    ['>= 2.0.0 <3.0.0', '2.0.0'],
    ['=4.0.1', '4.0.1'],
    ['4.0.1', '4.0.1'],
    ['^11', '11.0.0'],
    ['^0.83', '0.83.0'],
    ['^0.14.0 || ^0.15.0', '0.14.0'],
    ['^6.0.0 || ^4.0.0 || ^5.0.0', '4.0.0'],
    ['^10.0.0 || ^9.2.0', '9.2.0'],
    ['^1.0.10 || ^1.0.9', '1.0.9'],
    ['^2.0.0-rc.1', '2.0.0-rc.1'],
    ['^2.0.0 || ^2.0.0-rc.1', '2.0.0-rc.1'],
  ]) {
    const result = run(t, 'ioredis', { peers: { ioredis: range } });
    assert.equal(result.status, 0, `${range}: ${result.out}`);
    assert.equal(result.manifest.devDependencies.ioredis, floor, range);
  }
});

test('a range that states no floor fails before anything is changed', (t) => {
  for (const range of ['*', '', '>6.0.0', '<7', '6.x', 'latest', 'catalog:', 'workspace:^', '1.0.0 - 2.0.0', '^6.0.0 || *']) {
    const result = run(t, 'ioredis', { peers: { ioredis: range } });
    assert.equal(result.status, 1, range);
    assert.match(result.out, /names no floor this job can read/, range);
    assert.equal(result.args, null, range);
  }
});

test('two prereleases tied for lowest are refused, in either order', (t) => {
  for (const range of ['^2.0.0-rc.2 || ^2.0.0-rc.1', '^2.0.0-rc.1 || ^2.0.0-rc.2', '^3.0.0 || ^2.0.0-rc.1 || ^2.0.0-beta.1', '^2.0.0-rc.2 || ^2.0.0-rc.2 || ^2.0.0-rc.1']) {
    const result = run(t, 'ioredis', { peers: { ioredis: range } });
    assert.equal(result.status, 1, range);
    assert.match(result.out, /names no floor this job can read/, range);
    assert.equal(result.args, null, range);
  }
});

test('prereleases that do not decide the floor are not refused', (t) => {
  for (const [range, floor] of [
    ['^2.0.0-rc.1 || ^2.0.0-rc.1', '2.0.0-rc.1'],
    ['^1.0.0 || ^2.0.0-rc.2 || ^2.0.0-rc.1', '1.0.0'],
    ['^1.0.0-rc.1 || ^2.0.0-beta.1', '1.0.0-rc.1'],
  ]) {
    const result = run(t, 'ioredis', { peers: { ioredis: range } });
    assert.equal(result.status, 0, `${range}: ${result.out}`);
    assert.equal(result.manifest.devDependencies.ioredis, floor, range);
  }
});

test('a name that cannot be tested fails before anything is changed', (t) => {
  for (const [input, message] of [
    ['   ', /holds no package name/],
    ['left-pad', /'left-pad' is not declared in peerDependencies/],
    ['constructor', /'constructor' is not declared/],
    ['--filter=x', /is not a package name/],
    ['ioredis left-pad', /'left-pad' is not declared/],
  ]) {
    const result = run(t, input);
    assert.equal(result.status, 1, input);
    assert.match(result.out, message, input);
    assert.equal(result.args, null, input);
  }
});

test('a peer installed at any other version than its floor fails', (t) => {
  // Overridden to another version, or left at what the frozen install put there.
  for (const overrides of [{ ioredis: '6.0.1' }, { ioredis: null }]) {
    const result = run(t, 'zod ioredis', { overrides });
    assert.equal(result.status, 1, result.out);
    assert.match(result.out, /'ioredis' has floor 6\.0\.0 but 6\.(0\.1|1\.0) is installed/);
  }
});

test('a failed install fails the step', (t) => {
  assert.notEqual(run(t, 'ioredis', { exit: 1 }).status, 0);
});
