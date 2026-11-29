// Runs the mutation job's own steps of node-lib-ci.yml against throwaway repositories: which pushes
// start mutation, and which incremental baselines are reused. Layer: CI tooling. The workflow is parsed
// by Ruby's Psych, and the steps run with `bash`, so these tests need `ruby`, `bash`, `git` and `jq`.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';

const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const workflow = JSON.parse(
  execFileSync('ruby', ['-e', RUBY], { input: readFileSync(new URL('../../workflows/node-lib-ci.yml', import.meta.url), 'utf8'), encoding: 'utf8' }),
);
const steps = workflow.jobs.mutation.steps;
const step = (name) => {
  const found = steps.filter((s) => s.name === name);
  assert.equal(found.length, 1, `one step named ${name}`);
  return found[0];
};

const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'mutation-trigger-'));
  dirs.push(dir);
  return dir;
};

const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  }).trim();

const write = (dir, path, text) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
};

const MANIFEST = { name: 'lib', version: '1.0.0', scripts: { test: 'jest', mutation: 'stryker run' }, devDependencies: { jest: '30.0.0' } };

/** A library-shaped repository with one commit. */
function repository() {
  const dir = scratch();
  git(dir, 'init', '-q', '-b', 'main');
  write(dir, 'package.json', JSON.stringify(MANIFEST));
  write(dir, 'stryker.config.json', '{"incremental":true}\n');
  write(dir, 'scripts/mutation-inventory.exempt.json', '[]\n');
  write(dir, 'src/a.spec.ts', "it('a', () => {});\n".repeat(20));
  write(dir, 'README.md', 'x\n');
  return { dir, first: commit(dir) };
}

function commit(dir) {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c');
  return git(dir, 'rev-parse', 'HEAD');
}

/** Runs a step's script as the runner does: `RUNNER_TEMP` persists across the steps of one job. */
function run(name, cwd, runnerTemp, env) {
  const out = join(scratch(), 'out');
  writeFileSync(out, '');
  const r = spawnSync('bash', ['-c', step(name).run], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, RUNNER_TEMP: runnerTemp, ...env },
  });
  return { status: r.status, output: readFileSync(out, 'utf8').trim(), log: r.stdout + r.stderr };
}

const detect = (dir, before, sha, runnerTemp = scratch()) =>
  run('Detect source changes', dir, runnerTemp, { EVENT_NAME: 'push', BEFORE: before, SHA: sha, SOURCE_GLOBS: '^(src/)' });

/** Applies `change` on top of the base repository and returns what the detect step decided. */
function decide(change) {
  const { dir, first } = repository();
  change(dir);
  const r = detect(dir, first, commit(dir));
  assert.equal(r.status, 0, r.log);
  return r.output;
}

const manifest = (change) => (dir) => write(dir, 'package.json', JSON.stringify(change(structuredClone(MANIFEST))));

const RUNS = [
  ['the Stryker config alone', (dir) => write(dir, 'stryker.config.json', '{"incremental":true,"concurrency":2}\n')],
  ['the exempt list alone', (dir) => write(dir, 'scripts/mutation-inventory.exempt.json', '[{"file":"x","reason":"y"}]\n')],
  ['the Stryker Jest config', (dir) => write(dir, 'jest.stryker.config.ts', 'export default {};\n')],
  ['the test TypeScript config', (dir) => write(dir, 'tsconfig.jest.json', '{}\n')],
  [
    'a spec renamed out of src/',
    (dir) => {
      mkdirSync(join(dir, 'test'));
      git(dir, 'mv', 'src/a.spec.ts', 'test/a.spec.ts');
    },
  ],
  ['a mutation script of package.json', manifest((m) => ({ ...m, scripts: { ...m.scripts, mutation: 'stryker run --force' } }))],
  ['a dependency of package.json', manifest((m) => ({ ...m, devDependencies: { jest: '30.1.0' } }))],
  ['package.json removed', (dir) => rmSync(join(dir, 'package.json'))],
];

for (const [what, change] of RUNS) {
  test(`a push that changes ${what} runs mutation`, () => assert.equal(decide(change), 'run=true'));
}

const SKIPS = [
  ['the version in package.json', manifest((m) => ({ ...m, version: '1.0.1' }))],
  ['a script that is not a mutation one', manifest((m) => ({ ...m, scripts: { ...m.scripts, test: 'jest --ci' } }))],
  ['a document', (dir) => write(dir, 'README.md', 'y\n')],
];

for (const [what, change] of SKIPS) {
  test(`a push that changes only ${what} skips mutation`, () => assert.equal(decide(change), 'run=false'));
}

test('a package.json that cannot be parsed fails the step and writes no verdict', () => {
  const { dir, first } = repository();
  write(dir, 'package.json', '{');
  const r = detect(dir, first, commit(dir));
  assert.notEqual(r.status, 0, r.log);
  assert.equal(r.output, '');
});

/**
 * A baseline made at the first commit, then `changes` committed one by one: runs the detect step for
 * the last push and the baseline step with the cache key the restore reported.
 */
function baselineAfter(changes, key = (first) => `stryker-incremental-${first}`) {
  const { dir, first } = repository();
  let before = first;
  let sha = first;
  for (const change of changes) {
    before = sha;
    change(dir);
    sha = commit(dir);
  }
  write(dir, 'reports/stryker-incremental.json', '{}\n');
  const runnerTemp = scratch();
  assert.equal(detect(dir, before, sha, runnerTemp).status, 0);
  const r = run('Drop a baseline made under other verdict files', dir, runnerTemp, { MATCHED_KEY: key(first), SHA: sha });
  assert.equal(r.status, 0, r.log);
  return existsSync(join(dir, 'reports/stryker-incremental.json')) ? 'kept' : 'dropped';
}

const sourceChange = (dir) => write(dir, 'src/b.ts', 'export const b = 1;\n');
const configChange = (dir) => write(dir, 'stryker.config.json', '{"incremental":true,"concurrency":2}\n');

test('a baseline is reused when only source changed since it was made', () => {
  assert.equal(baselineAfter([sourceChange]), 'kept');
});

test('a baseline of the full run is read by the commit in its key', () => {
  assert.equal(baselineAfter([sourceChange], (first) => `stryker-incremental-${first}-full-123-1`), 'kept');
});

test('a push that changes a verdict file runs cold', () => {
  assert.equal(baselineAfter([configChange]), 'dropped');
});

// The run for the config change failed or was cancelled, so it saved nothing and the next push
// restores the baseline from before it.
test('a baseline older than a verdict-file change is dropped by a later source-only push', () => {
  assert.equal(baselineAfter([configChange, sourceChange]), 'dropped');
});

test('a baseline whose commit cannot be read from the key, or is not in the clone, is dropped', () => {
  assert.equal(baselineAfter([sourceChange], () => ''), 'dropped');
  assert.equal(baselineAfter([sourceChange], () => 'stryker-incremental-latest'), 'dropped');
  assert.equal(baselineAfter([sourceChange], () => `stryker-incremental-${'f'.repeat(40)}`), 'dropped');
});

test('the job restores, drops, mutates, saves and then checks the inventory, in that order', () => {
  const names = [
    'Restore Stryker incremental cache',
    'Drop a baseline made under other verdict files',
    'Run Stryker mutation',
    'Save Stryker incremental cache',
    'Check the mutation inventory',
  ];
  const at = names.map((name) => steps.indexOf(step(name)));
  assert.deepEqual(at, [...at].sort((a, b) => a - b));
  const restore = step(names[0]);
  assert.match(restore.uses, /^actions\/cache\/restore@[0-9a-f]{40}$/);
  assert.equal(step(names[1]).env.MATCHED_KEY, `\${{ steps.${restore.id}.outputs.cache-matched-key }}`);
  const save = step(names[3]);
  assert.match(save.uses, /^actions\/cache\/save@[0-9a-f]{40}$/);
  assert.equal(save.with.key, restore.with.key);
  assert.equal(save.with.path, restore.with.path);
});

test('the inventory step takes its mode and files from the inputs, and warns by default', () => {
  const inventory = step('Check the mutation inventory');
  assert.equal(inventory.uses, 'bymaxone/.github/.github/actions/mutation-inventory@v1');
  assert.deepEqual(inventory.with, {
    mode: '${{ inputs.mutation-inventory }}',
    exempt: '${{ inputs.mutation-inventory-exempt }}',
    'jest-config': '${{ inputs.mutation-inventory-jest-config }}',
  });
  // YAML 1.1 reads the `on` key as true.
  const inputs = (workflow.on ?? workflow['true']).workflow_call.inputs;
  assert.equal(inputs['mutation-inventory'].default, 'warn');
  assert.match(inventory.if, /inputs\.mutation-inventory != 'off'/);
});
