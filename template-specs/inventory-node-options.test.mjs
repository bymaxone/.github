/**
 * @file Runs the mutation-inventory action's own step with a real Jest, on a suite that imports an ES module.
 *
 * Jest loads an ES module only under `--experimental-vm-modules`, so a library with an ES-module-only
 * dependency has a unit suite that is red without that flag. Here rather than under `.github/scripts`
 * because it needs the Jest toolchain this directory installs.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const ACTION = join(ROOT, '.github/actions/mutation-inventory');
const MODULES = process.env.INVENTORY_JEST_MODULES ?? join(ROOT, 'template-specs/node_modules');
const FLAG = '--experimental-vm-modules';

/** The script of the action's one `run:` block. */
function stepScript() {
  const text = readFileSync(join(ACTION, 'action.yml'), 'utf8');
  const body = text.slice(text.indexOf('      run: |\n')).split('\n').slice(1);
  return body.map((line) => line.slice(8)).join('\n');
}

/** Runs the step in a throwaway library; returns the result and the NODE_OPTIONS Jest was started with. */
function inventory({ nodeOptions, jobNodeOptions }) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'inventory-esm-')));
  try {
    const write = (path, text) => writeFileSync(join(dir, path), text);
    mkdirSync(join(dir, 'bin'));
    mkdirSync(join(dir, 'reports'));
    mkdirSync(join(dir, 'runner'));
    symlinkSync(MODULES, join(dir, 'node_modules'));
    write('package.json', '{ "name": "adopter", "private": true }\n');
    write('jest.config.json', '{ "transform": {}, "testMatch": ["<rootDir>/*.test.js"] }\n');
    write('esm.mjs', 'export const value = 1;\n');
    write('esm.test.js', "test('loads the module', async () => {\n  expect((await import('./esm.mjs')).value).toBe(1);\n});\n");
    write('reports/stryker-incremental.json', JSON.stringify({ testFiles: { 'esm.test.js': { tests: [{ id: '0', name: 'loads the module' }] } } }));
    // Stands for `pnpm exec jest`: notes the NODE_OPTIONS it was given, then starts the real Jest.
    write('bin/pnpm', '#!/bin/sh\n[ "$1 $2" = "exec jest" ] || exit 97\nshift 2\nprintf \'%s\' "${NODE_OPTIONS-unset}" > seen\nexec node node_modules/jest/bin/jest.js "$@"\n');
    chmodSync(join(dir, 'bin/pnpm'), 0o755);
    const env = {
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      HOME: process.env.HOME,
      MODE: 'enforce',
      JEST_CONFIG: 'jest.config.json',
      EXEMPT: 'scripts/mutation-inventory.exempt.json',
      REPORT: 'reports/stryker-incremental.json',
      ACTION_PATH: ACTION,
      RUNNER_TEMP: join(dir, 'runner'),
      GITHUB_STEP_SUMMARY: join(dir, 'runner/summary'),
      JEST_NODE_OPTIONS: nodeOptions,
      ...(jobNodeOptions === undefined ? {} : { NODE_OPTIONS: jobNodeOptions }),
    };
    const r = spawnSync('bash', ['-c', stepScript()], { cwd: dir, env, encoding: 'utf8', timeout: 120_000 });
    return { status: r.status, log: r.stdout + r.stderr, seen: readFileSync(join(dir, 'seen'), 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('without the flag, a suite that imports an ES module fails the inventory', () => {
  const r = inventory({ nodeOptions: '' });
  assert.equal(r.status, 1, r.log);
  assert.match(r.log, /experimental-vm-modules/);
  assert.match(r.log, /The unit suite failed/);
  assert.equal(r.seen, 'unset');
});

test('with the flag in node-options, the same suite passes and is compared', () => {
  const r = inventory({ nodeOptions: FLAG });
  assert.equal(r.status, 0, r.log);
  assert.match(r.log, /all 1 unit tests ran in the mutation run/);
  assert.equal(r.seen, FLAG);
});

test('node-options is appended to the NODE_OPTIONS of the job', () => {
  const r = inventory({ nodeOptions: FLAG, jobNodeOptions: '--max-old-space-size=1024' });
  assert.equal(r.status, 0, r.log);
  assert.equal(r.seen, `--max-old-space-size=1024 ${FLAG}`);
});

test('an empty node-options leaves the NODE_OPTIONS of the job as it is', () => {
  const r = inventory({ nodeOptions: '', jobNodeOptions: '--max-old-space-size=1024' });
  assert.equal(r.seen, '--max-old-space-size=1024', r.log);
});

test('the step reads node-options from the action input, which defaults to empty', () => {
  const text = readFileSync(join(ACTION, 'action.yml'), 'utf8');
  assert.match(text, /^ {8}JEST_NODE_OPTIONS: \$\{\{ inputs\.node-options \}\}$/m);
  assert.match(text, /^ {2}node-options:\n(?: {4}.*\n)*? {4}default: ''$/m);
});

test('every workflow call of the action passes its node-options input on', () => {
  const calls = { 'mutation-full.yml': ['inventory-node-options', 2], 'node-lib-ci.yml': ['mutation-inventory-node-options', 1] };
  for (const [file, [input, count]] of Object.entries(calls)) {
    const text = readFileSync(join(ROOT, '.github/workflows', file), 'utf8');
    assert.equal(text.split('/actions/mutation-inventory@').length - 1, count, file);
    assert.equal(text.split(`node-options: \${{ inputs.${input} }}`).length - 1, count, file);
  }
});
