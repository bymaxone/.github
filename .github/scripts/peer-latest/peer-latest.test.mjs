// Guards node-lib-ci's `peer-latest` job: which names it accepts, that an overridden peer is
// refused instead of silently tested, and what it reports before and after the update.
// Layer: CI tooling. The workflow is parsed by Ruby's Psych; its step runs under bash against a
// fixture repository, with a stand-in `pnpm` that records the call, installs a given version and
// writes the importer section of the lockfile, with a given specifier where an override applies.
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
  { overrides = {}, newest = {}, installed = { ioredis: '5.1.0', '@nestjs/common': '11.0.0' }, peers = PEERS } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'peer-latest-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, text) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  put(
    'package.json',
    JSON.stringify({
      name: '@bymax-one/nest-queue',
      peerDependencies: peers,
      devDependencies: { ioredis: '5.1.0' },
      dependencies: { '@nestjs/common': '11.0.0' },
    }),
  );
  for (const [name, version] of Object.entries(installed))
    put(`node_modules/${name}/package.json`, JSON.stringify({ version }));
  put(
    'bin/pnpm',
    `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require('node:fs')
writeFileSync('pnpm-args.json', JSON.stringify(process.argv.slice(2)))
const quote = (text) => (/^[a-z0-9^~]/i.test(text) && !text.endsWith(':') ? text : "'" + text.replaceAll("'", "''") + "'")
const overrides = ${JSON.stringify(overrides)}
const declared = Object.entries(JSON.parse(readFileSync('package.json', 'utf8')).devDependencies)
const block = (specifier) =>
  declared.flatMap(([name, range]) =>
    overrides[name] === null
      ? []
      : ['      ' + quote(name) + ':', '        specifier: ' + quote(specifier(name, range)), '        version: 5.1.0'],
  )
// A first document, a later section and a sibling importer carry the same names: none may be read.
const decoy = block(() => '0.0.0')
writeFileSync(
  'pnpm-lock.yaml',
  [
    "lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    packageManagerDependencies:', ...decoy, '---',
    "lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    devDependencies:',
    ...block((name, range) => overrides[name] ?? range), '    dependencies:', ...decoy, '', '  packages/other:', '    devDependencies:', ...decoy, '',
  ].join('\\n'),
)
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
  assert.deepEqual(result.args, ['update', 'ioredis', '@nestjs/common', '--no-save']);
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

test('a peer that pnpm did not resolve from its peer range fails with the reason', (t) => {
  for (const [name, specifier] of [
    ['bullmq', '6.7.10'],
    ['bullmq', '^6'],
    ['bullmq', '>=6.0.0 <7'],
    ['bullmq', null],
    ['@nestjs/common', '11.0.0'],
  ]) {
    const result = run(t, `ioredis ${name}`, {
      overrides: { [name]: specifier },
      installed: { [name]: '6.0.0', ioredis: '5.1.0' },
    });
    assert.equal(result.status, 1, `${name} ${specifier}`);
    assert.match(result.out, new RegExp(`'${name}' was not resolved from its peer range`), `${name} ${specifier}`);
  }
});

test('a range that the lockfile quotes is compared unquoted', (t) => {
  for (const range of ['>=5.0.0 <7', '^5.0.0 || ^6.0.0', "'quoted'", 'catalog:', '*']) {
    const result = run(t, 'ioredis', { peers: { ioredis: range } });
    assert.equal(result.status, 0, `${range}: ${result.out}`);
  }
});

test('a peer missing from node_modules after the update fails', (t) => {
  const result = run(t, 'ioredis', { installed: {} });
  assert.equal(result.status, 1);
  assert.match(result.out, /is not in node_modules after the update/);
});
