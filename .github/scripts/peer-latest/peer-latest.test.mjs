// Guards node-lib-ci's `peer-latest` job: which names it accepts, that an overridden peer is
// refused instead of silently tested, and what it reports before and after the update.
// Layer: CI tooling. The workflow is parsed by Ruby's Psych; its step runs under bash against a
// fixture repository, with a stand-in `pnpm` that records the call and installs a given version.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';

const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const source = readFileSync(new URL('../../workflows/node-lib-ci.yml', import.meta.url), 'utf8');
const job = JSON.parse(execFileSync('ruby', ['-e', RUBY], { input: source, encoding: 'utf8' })).jobs['peer-latest'];
const step = job.steps.find((candidate) => candidate.env?.PEER_LATEST !== undefined);

const PEERS = { ioredis: '^5.0.0', '@nestjs/common': '^11.0.0', bullmq: '^6.0.0', 'bullmq-otel': '^2.0.0' };

function run(
  t,
  input,
  { overrides = [], newest = {}, installed = { ioredis: '5.1.0', '@nestjs/common': '11.0.0' } } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'peer-latest-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, text) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const lock = ["lockfileVersion: '9.0'", '', 'settings:', '  autoInstallPeers: true', ''];
  if (overrides.length) lock.push('overrides:', ...overrides.map((line) => `  ${line}`), '');
  lock.push('importers:', '', '  .:', '    devDependencies:', '      ioredis:', '        version: 5.1.0', '');
  put('pnpm-lock.yaml', lock.join('\n'));
  put(
    'package.json',
    JSON.stringify({
      peerDependencies: PEERS,
      devDependencies: { ioredis: '5.1.0' },
      dependencies: { '@nestjs/common': '11.0.0' },
    }),
  );
  for (const [name, version] of Object.entries(installed))
    put(`node_modules/${name}/package.json`, JSON.stringify({ version }));
  put(
    'bin/pnpm',
    `#!/usr/bin/env node
const { writeFileSync } = require('node:fs')
writeFileSync('pnpm-args.json', JSON.stringify(process.argv.slice(2)))
for (const [name, version] of Object.entries(${JSON.stringify(newest)}))
  writeFileSync('node_modules/' + name + '/package.json', JSON.stringify({ version }))
`,
  );
  chmodSync(join(root, 'bin/pnpm'), 0o755);
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: `${join(root, 'bin')}${delimiter}${process.env.PATH}`, PEER_LATEST: input },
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

test('the job is off unless the input names something, and reads it only from the environment', () => {
  assert.equal(job.if, "inputs.peer-latest != ''");
  // An upstream release must not fail the caller's job, and with it every merge.
  assert.equal(job['continue-on-error'], true);
  assert.equal(step.env.PEER_LATEST, '${{ inputs.peer-latest }}');
  assert.doesNotMatch(step.run, /\$\{\{/);
});

test('each named peer gets its declared range and is updated, with both versions printed', (t) => {
  const result = run(t, ' ioredis\n@nestjs/common ioredis ', { newest: { ioredis: '5.9.0' } });
  assert.equal(result.status, 0, result.out);
  assert.deepEqual(result.args, ['update', 'ioredis', '@nestjs/common']);
  assert.deepEqual(result.manifest.devDependencies, { ioredis: '^5.0.0', '@nestjs/common': '^11.0.0' });
  assert.deepEqual(result.manifest.dependencies, {});
  assert.match(result.out, /^ioredis \^5\.0\.0: lockfile 5\.1\.0, testing 5\.9\.0$/m);
  assert.match(
    result.out,
    /^@nestjs\/common \^11\.0\.0: lockfile 11\.0\.0, testing 11\.0\.0 \(latest in range = locked\)$/m,
  );
});

test('a name that cannot be tested fails before anything is changed', (t) => {
  const cases = [
    ['   ', /holds no package name/],
    ['left-pad', /'left-pad' is not declared in peerDependencies/],
    ['constructor', /'constructor' is not declared/],
    ['--filter=x', /is not a package name/],
    ['ioredis left-pad', /'left-pad' is not declared/],
  ];
  for (const [input, message] of cases) {
    const result = run(t, input);
    assert.equal(result.status, 1, input);
    assert.match(result.out, message, input);
    assert.equal(result.args, null, input);
  }
});

test('a peer set by a pnpm override fails with the reason, in every spelling of the key', (t) => {
  for (const [name, line] of [
    ['bullmq', 'bullmq: 6.7.10'],
    ['bullmq', "bullmq@6: '^6.7.0'"],
    ['bullmq', "'bullmq@>=6': 6.7.10"],
    ['bullmq', "'bullmq@<6 || >7': 6.7.10"],
    ['@nestjs/common', "'@nestjs/common': 11.0.0"],
    ['@nestjs/common', "'@nestjs/common@11': 11.0.0"],
  ]) {
    const result = run(t, name, { overrides: ['esbuild: ^0.28.1', line] });
    assert.equal(result.status, 1, line);
    assert.match(result.out, /is set by a pnpm override/, line);
    assert.equal(result.args, null, line);
  }
});

test('an override that does not set the peer itself does not block it', (t) => {
  const result = run(t, 'bullmq', {
    overrides: [
      'bullmq-otel: 2.0.1',
      'bullmq>ioredis: 5.1.0',
      'some-parent>bullmq: 6.7.10',
      "'some-parent@>=2>bullmq@<7': 6.7.10",
      "'@scope/parent>bullmq': 6.7.10",
    ],
    installed: { bullmq: '6.0.0' },
  });
  assert.equal(result.status, 0, result.out);
});

test('a peer missing from node_modules after the update fails', (t) => {
  const result = run(t, 'ioredis', { installed: {} });
  assert.equal(result.status, 1);
  assert.match(result.out, /is not in node_modules after the update/);
});
