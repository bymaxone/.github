// Runs the mutation job's own steps of node-lib-ci.yml against throwaway repositories: which pushes
// start mutation, and which incremental baselines are reused. Layer: CI tooling. The workflow is parsed
// by Ruby's Psych, and the steps run with `bash`, so these tests need `ruby`, `bash`, `git` and `jq`.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test, { after } from 'node:test';

const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const load = (name) =>
  JSON.parse(execFileSync('ruby', ['-e', RUBY], { input: readFileSync(new URL(`../../workflows/${name}`, import.meta.url), 'utf8'), encoding: 'utf8' }));
const workflow = load('node-lib-ci.yml');
// YAML 1.1 reads the `on` key as true.
const call = (loaded) => (loaded.on ?? loaded['true']).workflow_call;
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

const detect = (dir, before, sha, runnerTemp = scratch(), inputs = {}) =>
  run('Detect source changes', dir, runnerTemp, { EVENT_NAME: 'push', BEFORE: before, SHA: sha, SOURCE_GLOBS: '^(src/)', DISPATCH: 'true', ...inputs });

/** Applies `change` on top of the base repository and returns what the detect step decided. */
function decide(change, inputs) {
  const { dir, first } = repository();
  change(dir);
  const r = detect(dir, first, commit(dir), scratch(), inputs);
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
  ['the pnpm workspace file', (dir) => write(dir, 'pnpm-workspace.yaml', 'overrides:\n  a: 1.0.0\n')],
  ['a Jest setup file under test/', (dir) => write(dir, 'test/jest.loopback-listen.ts', 'export {};\n')],
  ['a test helper under test/', (dir) => write(dir, 'test/support/listen.ts', 'export {};\n')],
];

for (const [what, change] of RUNS) {
  test(`a push that changes ${what} runs mutation`, () => assert.equal(decide(change), 'run=true'));
}

const SKIPS = [
  ['the version in package.json', manifest((m) => ({ ...m, version: '1.0.1' }))],
  ['a script that is not a mutation one', manifest((m) => ({ ...m, scripts: { ...m.scripts, test: 'jest --ci' } }))],
  ['a document', (dir) => write(dir, 'README.md', 'y\n')],
  ['a document under test/', (dir) => write(dir, 'test/README.md', 'y\n')],
  ['an end-to-end spec', (dir) => write(dir, 'test/e2e/a.e2e-spec.ts', "it('a', () => {});\n")],
];

for (const [what, change] of SKIPS) {
  test(`a push that changes only ${what} skips mutation`, () => assert.equal(decide(change), 'run=false'));
}

// A caller that did not opt in keeps the rule it had before the opt-in existed: only its source globs
// start mutation, whatever else the push changes.
const NOT_OPTED = { DISPATCH: 'false' };

for (const [what, change] of RUNS) {
  test(`without the opt-in, a push that changes ${what} skips mutation`, () => assert.equal(decide(change, NOT_OPTED), 'run=false'));
}

test('without the opt-in, a push that changes source runs mutation', () => {
  assert.equal(decide((dir) => write(dir, 'src/b.ts', 'export const b = 1;\n'), NOT_OPTED), 'run=true');
});

test('without the opt-in, no package.json is read', () => {
  assert.equal(decide((dir) => write(dir, 'package.json', '{'), NOT_OPTED), 'run=false');
});

test('only the opt-in turns on the verdict files and the dropping of a baseline', () => {
  assert.equal(step('Detect source changes').env.DISPATCH, '${{ inputs.mutation-dispatch }}');
  assert.equal(step('Drop a baseline made under other verdict files').if, "steps.changes.outputs.run == 'true' && inputs.mutation-dispatch");
});

// The two inventory inputs name files the verdict is judged by, wherever the caller keeps them.
const OWN_PATHS = { INVENTORY_EXEMPT: 'config/exemptions.json', INVENTORY_JEST_CONFIG: './config/unit.jest.ts' };
const put = (path) => (dir) => write(dir, path, '[]\n');

test('a push that changes an inventory file the caller chose runs mutation', () => {
  assert.equal(decide(put('config/exemptions.json'), OWN_PATHS), 'run=true');
  assert.equal(decide(put('config/unit.jest.ts'), OWN_PATHS), 'run=true');
});

test('only the exact path the caller chose counts, and an empty input names no file', () => {
  for (const path of ['other/config/exemptions.json', 'config/exemptions.json.bak', 'config/exemptionsXjson']) {
    assert.equal(decide(put(path), OWN_PATHS), 'run=false', path);
  }
  const { dir, first } = repository();
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'c');
  const r = detect(dir, first, git(dir, 'rev-parse', 'HEAD'), scratch(), { INVENTORY_EXEMPT: '', INVENTORY_JEST_CONFIG: '' });
  assert.equal(r.output, 'run=false', r.log);
});

test('a baseline older than a change of an inventory file the caller chose is dropped', () => {
  assert.equal(baselineStep([put('config/exemptions.json'), sourceChange], { inputs: OWN_PATHS }).baseline, 'dropped');
});

test('both steps that read the verdict files take the inventory paths from the inputs', () => {
  for (const name of ['Detect source changes', 'Drop a baseline made under other verdict files']) {
    const { env } = step(name);
    assert.equal(env.INVENTORY_EXEMPT, '${{ inputs.mutation-inventory-exempt }}', name);
    assert.equal(env.INVENTORY_JEST_CONFIG, '${{ inputs.mutation-inventory-jest-config }}', name);
  }
});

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
function baselineStep(changes, { key = (first) => `stryker-incremental-${first}`, dispatch = 'false', ref = 'refs/heads/main', ownSetup = 'false', inputs = {} } = {}) {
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
  assert.equal(detect(dir, before, sha, runnerTemp, inputs).status, 0);
  const r = run('Drop a baseline made under other verdict files', dir, runnerTemp, { MATCHED_KEY: key(first), SHA: sha, DISPATCH: dispatch, REF: ref, DEFAULT_REF: 'refs/heads/main', OWN_SETUP: ownSetup, ...inputs });
  assert.equal(r.status, 0, r.log);
  return { baseline: existsSync(join(dir, 'reports/stryker-incremental.json')) ? 'kept' : 'dropped', output: r.output };
}

const baselineAfter = (changes, key) => baselineStep(changes, { key }).baseline;

const sourceChange = (dir) => write(dir, 'src/b.ts', 'export const b = 1;\n');
const configChange = (dir) => write(dir, 'stryker.config.json', '{"incremental":true,"concurrency":2}\n');

test('a baseline is reused when only source changed since it was made', () => {
  assert.equal(baselineAfter([sourceChange]), 'kept');
});

test('a baseline of the full run is read by the commit in its key', () => {
  assert.equal(baselineAfter([sourceChange], (first) => `stryker-incremental-${first}-full-123-1`), 'kept');
});

// A full run now saves `stryker-incremental-<hash of the selection files>-<sha>-full-...`: the hash is
// 64 hex characters in front of the commit. The gate must read the commit after it, or every push
// after a full run would find no baseline and run cold.
test('a baseline of the full run is read by the commit after the selection-files hash in its key', () => {
  const hash = 'a'.repeat(64);
  assert.equal(baselineAfter([sourceChange], (first) => `stryker-incremental-${hash}-${first}-full-123-1`), 'kept');
  assert.equal(baselineAfter([sourceChange], (first) => `stryker-incremental-${hash}-${first}-full-api-123-1`), 'kept');
  assert.equal(baselineAfter([configChange], (first) => `stryker-incremental-${hash}-${first}-full-123-1`), 'dropped');
  assert.equal(baselineAfter([sourceChange], () => `stryker-incremental-${hash}-${'f'.repeat(40)}-full-123-1`), 'dropped');
  assert.equal(baselineAfter([sourceChange], () => `stryker-incremental-${hash}`), 'dropped');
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

test('the inventory step takes its mode and files from the inputs, and is off by default', () => {
  const inventory = step('Check the mutation inventory');
  assert.equal(inventory.uses, 'bymaxone/.github/.github/actions/mutation-inventory@v1');
  assert.deepEqual(inventory.with, {
    mode: '${{ inputs.mutation-inventory }}',
    exempt: '${{ inputs.mutation-inventory-exempt }}',
    'jest-config': '${{ inputs.mutation-inventory-jest-config }}',
    'node-options': '${{ inputs.mutation-inventory-node-options }}',
  });
  const inputs = call(workflow).inputs;
  assert.equal(inputs['mutation-inventory'].default, 'off');
  assert.match(inventory.if, /inputs\.mutation-inventory != 'off'/);
});

// The dispatch measures the default branch, so it cannot stand in for a run of any other ref.
test('a run of a ref other than the default branch stays a cold run here', () => {
  for (const ref of ['refs/heads/feature', 'refs/tags/main']) {
    assert.deepEqual(baselineStep([configChange], { dispatch: 'true', ref }), { baseline: 'dropped', output: 'dispatch=false' }, ref);
  }
  const { env } = step('Drop a baseline made under other verdict files');
  assert.equal(env.REF, '${{ github.ref }}');
  assert.equal(env.DEFAULT_REF, 'refs/heads/${{ github.event.repository.default_branch }}');
});

// The per-PR job cannot know which Node version, or which file naming it, the library's mutation-full caller passes, and
// mutation-full takes no library or post-install setup at all, so a caller that sets up anything
// other than the defaults is measured here.
test('a caller with a setup of its own stays a cold run here', () => {
  assert.deepEqual(baselineStep([configChange], { dispatch: 'true', ownSetup: 'true' }), { baseline: 'dropped', output: 'dispatch=false' });
  assert.deepEqual(baselineStep([configChange], { dispatch: 'true', ownSetup: '' }), { baseline: 'dropped', output: 'dispatch=false' });
  const action = load('../actions/setup-node-pnpm/action.yml');
  const node = action.inputs['node-version'].default;
  assert.equal(
    step('Drop a baseline made under other verdict files').env.OWN_SETUP,
    `\${{ inputs.node-version != '${node}' || inputs.node-version-file != '' || inputs.library-repo != '' || inputs.post-install != '' }}`,
  );
  const setups = Object.values(load('mutation-full.yml').jobs)
    .flatMap((job) => job.steps ?? [])
    .filter((s) => String(s.uses ?? '').includes('/setup-node-pnpm@'));
  assert.ok(setups.length > 0);
  for (const setup of setups) {
    assert.deepEqual(
      setup.with,
      { 'node-version': '${{ inputs.node-version }}', 'node-version-file': '${{ inputs.node-version-file }}' },
      'mutation-full passes only the Node version through',
    );
  }
  const inputs = call(load('mutation-full.yml')).inputs;
  assert.equal(inputs['node-version'].default, node, 'mutation-full defaults to the setup action default');
  assert.equal(inputs['node-version-file'].default, '');
});

// The setup action's default is the value OWN_SETUP and the full run are held to above, so a reusable
// workflow that defaults to another Node would install one version and be judged against another.
test('every reusable workflow defaults to the Node the setup action installs', () => {
  const node = load('../actions/setup-node-pnpm/action.yml').inputs['node-version'].default;
  for (const file of ['node-ci.yml', 'node-lib-ci.yml', 'mutation-pr.yml', 'mutation-full.yml']) {
    assert.equal(call(load(file)).inputs['node-version'].default, node, file);
  }
});

test('a library that opted in dispatches the full run instead of a cold run here', () => {
  assert.deepEqual(baselineStep([configChange], { dispatch: 'true' }), { baseline: 'dropped', output: 'dispatch=true' });
  assert.deepEqual(baselineStep([sourceChange], { key: () => '', dispatch: 'true' }), { baseline: 'dropped', output: 'dispatch=true' });
  assert.deepEqual(baselineStep([sourceChange], { dispatch: 'true' }), { baseline: 'kept', output: 'dispatch=false' });
  assert.deepEqual(baselineStep([configChange]), { baseline: 'dropped', output: 'dispatch=false' });
});

test('a dispatch leaves no Stryker run, save, inventory or upload in the job, and tells the caller', () => {
  const drop = step('Drop a baseline made under other verdict files');
  assert.equal(drop.env.DISPATCH, '${{ inputs.mutation-dispatch }}');
  for (const name of ['Run Stryker mutation', 'Save Stryker incremental cache', 'Check the mutation inventory', 'Upload mutation reports']) {
    assert.ok(step(name).if.includes(`steps.${drop.id}.outputs.dispatch != 'true'`), name);
  }
  assert.equal(call(workflow).inputs['mutation-dispatch'].default, false);
  assert.equal(call(workflow).outputs['mutation-full-needed'].value, '${{ jobs.mutation.outputs.mutation-full-needed }}');
  assert.equal(workflow.jobs.mutation.outputs['mutation-full-needed'], `\${{ steps.${drop.id}.outputs.dispatch }}`);
});

// A nested job that asks for more than the caller granted stops the caller's whole workflow.
test('node-lib-ci asks no caller for actions: write', () => {
  for (const [id, job] of Object.entries(workflow.jobs)) assert.notEqual(job.permissions?.actions, 'write', id);
  assert.notEqual(workflow.permissions?.actions, 'write');
});

test('the baseline mutation-full saves is one the per-push restore finds', () => {
  const restore = step('Restore Stryker incremental cache').with;
  const saves = Object.values(load('mutation-full.yml').jobs)
    .flatMap((job) => job.steps ?? [])
    .filter((s) => String(s.uses).startsWith('actions/cache/save@'));
  assert.ok(saves.length > 0);
  // The saved path is the incremental file under the working directory, which the checking step
  // computes; with the defaults both name the file the per-push restore reads.
  const inputs = call(load('mutation-full.yml')).inputs;
  assert.equal(inputs['working-directory'].default, '.');
  assert.equal(inputs['incremental-file'].default, restore.path);
  for (const save of saves) {
    assert.equal(save.with.path, '${{ steps.paths.outputs.incremental }}');
    assert.ok(save.with.key.startsWith(restore['restore-keys'].trim()), save.with.key);
  }
});

/**
 * Runs the dispatch step with a `gh` that logs its arguments and answers as told. The first `unread` reads of the new run
 * fail as `gh api` does on a 404, with the error body on stdout; `sleep` only logs, so no case waits.
 */
function dispatchWith({ answer = '{"workflow_run_id":42}', status = 0, unread = 0 } = {}) {
  const bin = scratch();
  const log = join(bin, 'log');
  const reads = join(bin, 'reads');
  const pauses = join(bin, 'pauses');
  writeFileSync(join(bin, 'sleep'), `#!/bin/sh\necho "$1" >> '${pauses}'\n`, { mode: 0o755 });
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\ncase "$*" in\n  *dispatches*) printf '%s' '${answer}'; exit ${status};;\n  *) echo x >> '${reads}'; if [ "$(grep -c x '${reads}')" -le ${unread} ]; then printf '%s' '{"message":"Not Found"}'; exit 1; fi; printf '%s\\n' ${'b'.repeat(40)};;\nesac\n`,
    { mode: 0o755 },
  );
  const summary = join(bin, 'summary');
  writeFileSync(summary, '');
  const only = Object.values(load('mutation-dispatch.yml').jobs)[0].steps;
  assert.equal(only.length, 1);
  const r = spawnSync('bash', ['-c', only[0].run], {
    encoding: 'utf8',
    env: { PATH: `${bin}${delimiter}${process.env.PATH}`, GITHUB_STEP_SUMMARY: summary, REPO: 'o/lib', REF: 'main', WORKFLOW: 'mutation-full.yml' },
  });
  const lines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
  return { status: r.status, summary: readFileSync(summary, 'utf8'), calls: lines(log).join('\n'), reads: lines(reads).length, pauses: lines(pauses) };
}

test('the dispatch starts the full workflow on the default branch and names the run and its commit', () => {
  const r = dispatchWith();
  assert.equal(r.status, 0);
  assert.match(r.calls, /--method POST repos\/o\/lib\/actions\/workflows\/mutation-full\.yml\/dispatches .*-f ref=main/);
  assert.match(r.calls, /repos\/o\/lib\/actions\/runs\/42/);
  assert.match(r.summary, new RegExp(`run 42 at ${'b'.repeat(40)}`));
  // The reader of this summary sees a green per-push job that measured nothing: the summary says why.
  assert.match(r.summary, /no usable incremental baseline/);
});

test('a refused dispatch, or one that names no run, fails the job', () => {
  assert.notEqual(dispatchWith({ answer: '{"message":"Not Found"}', status: 1 }).status, 0);
  assert.notEqual(dispatchWith({ answer: '' }).status, 0);
});

// A run can answer 404 for a moment after the dispatch that made it, and the full run is already going by then.
test('a new run that is not readable yet is read again, and its commit named', () => {
  const r = dispatchWith({ unread: 2 });
  assert.equal(r.status, 0);
  assert.equal(r.reads, 3);
  assert.equal(r.pauses.length, 2);
  assert.match(r.summary, new RegExp(`run 42 at ${'b'.repeat(40)}\\.`));
});

test('a new run that stays unreadable is named without a commit, and the job passes', () => {
  const r = dispatchWith({ unread: 99 });
  assert.equal(r.status, 0);
  assert.equal(r.reads, 5);
  assert.deepEqual(r.pauses, ['1', '2', '4', '8']);
  assert.match(r.summary, /run 42\. The per-push job had no usable incremental baseline/);
  assert.doesNotMatch(r.summary, /Not Found| at /);
});

test('only the dispatch job holds actions: write', () => {
  const dispatch = load('mutation-dispatch.yml');
  assert.deepEqual(dispatch.permissions, {});
  assert.deepEqual(Object.values(dispatch.jobs).map((job) => job.permissions), [{ actions: 'write' }]);
  assert.equal(call(dispatch).inputs.workflow.default, 'mutation-full.yml');
});
