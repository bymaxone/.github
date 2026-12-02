// Guards `mutation-pr.yml`, the reusable pull-request mutation gate. Layer: CI tooling.
//
// The workflow is parsed by Ruby's Psych, as the other workflow guards do, and the `run:` script of the
// steps that decide something is executed as written, with the env the workflow gives it. A pull request
// cannot be made to fail a shard on demand in a live run (a reusable call that fails cannot be marked
// expected), so the fail-closed rules are proved here against the real script text instead.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const text = readFileSync(new URL('../../workflows/mutation-pr.yml', import.meta.url), 'utf8');
const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const doc = JSON.parse(execFileSync('ruby', ['-e', RUBY], { input: text, encoding: 'utf8' }));
const steps = (job) => doc.jobs[job].steps;
const step = (job, pick) => steps(job).find(pick);
const allSteps = Object.entries(doc.jobs).flatMap(([job, j]) => (j.steps ?? []).map((s) => ({ job, ...s })));

function run(script, env, cwd) {
  const out = mkdtempSync(join(tmpdir(), 'mpr-out-'));
  const outputFile = join(out, 'output');
  writeFileSync(outputFile, '');
  const r = spawnSync('bash', ['-c', script], {
    cwd,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, GITHUB_OUTPUT: outputFile, ...env },
    encoding: 'utf8',
  });
  const outputs = Object.fromEntries(
    readFileSync(outputFile, 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
  rmSync(out, { recursive: true, force: true });
  return { status: r.status, outputs, stdout: r.stdout + r.stderr };
}

test('the workflow is called, never triggered, so a caller cannot reach it by another event', () => {
  const on = doc.on ?? doc.true;
  assert.deepEqual(Object.keys(on), ['workflow_call']);
});

test('no job saves a cache: the baseline is read from the default branch and never written', () => {
  for (const s of allSteps) {
    assert.doesNotMatch(s.uses ?? '', /actions\/cache(\/save)?@/, `${s.job}: ${s.name ?? s.uses} saves or both-ways caches`);
  }
  assert.doesNotMatch(text, /cache\/save|cache-save/, 'no spelling of a cache save');
  const restores = allSteps.filter((s) => /actions\/cache\//.test(s.uses ?? ''));
  assert.ok(restores.length >= 2, 'the plan looks up and the shards restore');
  for (const s of restores) assert.match(s.uses, /actions\/cache\/restore@/);
  assert.equal(allSteps.some((s) => s.job === 'shard' && /cache\/save/.test(s.uses ?? '')), false);
});

test('a caller input reaches a shell only through env', () => {
  for (const s of allSteps) {
    assert.doesNotMatch(s.run ?? '', /\$\{\{\s*inputs\./, `${s.job}: ${s.name} interpolates an input into its script`);
  }
});

test('every job is limited to read permissions, and the result job holds none', () => {
  for (const [name, job] of Object.entries(doc.jobs)) {
    assert.ok(job.permissions, `${name} declares permissions`);
    for (const level of Object.values(job.permissions)) assert.equal(level, 'read');
  }
  assert.deepEqual(doc.jobs['mutation-pr-result'].permissions, {});
});

const refuse = () => step('changes', (s) => s.name === 'Refuse any event but a pull request').run;

test('every event but pull_request is refused, pull_request_target first among them', () => {
  for (const event of ['pull_request_target', 'push', 'workflow_dispatch', 'schedule', 'merge_group', '']) {
    const r = run(refuse(), { EVENT: event });
    assert.equal(r.status, 1, `${event || '(empty)'} is refused`);
  }
  assert.equal(run(refuse(), { EVENT: 'pull_request' }).status, 0);
});

test('the refusal comes before the checkout, so a refused event touches no code', () => {
  const [first, second] = steps('changes');
  assert.equal(first.name, 'Refuse any event but a pull request');
  assert.match(second.uses, /actions\/checkout@/);
});

// The gate, run in a repository shaped like a pull request's merge commit.
function repo(change) {
  const dir = mkdtempSync(join(tmpdir(), 'mpr-repo-'));
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'a.js'), '1\n');
  writeFileSync(join(dir, 'README.md'), 'a\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'pr');
  change(dir);
  git('add', '-A');
  git('commit', '-qm', 'change');
  git('checkout', '-q', 'main');
  // A base that moved after the branch was cut must not read as part of the change.
  writeFileSync(join(dir, 'moved.txt'), 'x\n');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'only-on-main.js'), 'x\n');
  git('add', '-A');
  git('commit', '-qm', 'base moved');
  git('merge', '-q', '--no-ff', '-m', 'merge', 'pr');
  return dir;
}
const changed = (dir, env = {}) =>
  run(step('changes', (s) => s.id === 'changed').run, { GATE_PATHS: 'src/ package.json', NODE_VERSION_FILE: '', GITHUB_WORKSPACE: dir, ...env }, dir);

test('(a) a docs-only pull request measures nothing, whatever moved on the base', () => {
  const dir = repo((d) => writeFileSync(join(d, 'README.md'), 'b\n'));
  const r = changed(dir);
  assert.equal(r.outputs.run, 'false', r.stdout);
  rmSync(dir, { recursive: true, force: true });
});

test('(b) a source change measures', () => {
  const dir = repo((d) => writeFileSync(join(d, 'src', 'a.js'), '2\n'));
  const r = changed(dir);
  assert.equal(r.outputs.run, 'true', r.stdout);
  assert.match(r.stdout, /src\/a\.js/);
  rmSync(dir, { recursive: true, force: true });
});

test('every doubt measures: no first parent, no gate paths, a pathspec git rejects, a bad version file', () => {
  const doc1 = repo((d) => writeFileSync(join(d, 'README.md'), 'b\n'));
  assert.equal(changed(doc1, { GATE_PATHS: '' }).outputs.run, 'true', 'empty gate-paths');
  assert.equal(changed(doc1, { GATE_PATHS: ':(bogus)src/' }).outputs.run, 'true', 'a pathspec git rejects');
  assert.equal(changed(doc1, { NODE_VERSION_FILE: 'missing.nvmrc' }).outputs.run, 'true', 'a version file that is not there');
  assert.equal(changed(doc1, { NODE_VERSION_FILE: '../outside' }).outputs.run, 'true', 'a version file outside the workspace');
  execFileSync('git', ['checkout', '-q', '--orphan', 'lone'], { cwd: doc1 });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'root', '--allow-empty'], { cwd: doc1 });
  assert.equal(changed(doc1).outputs.run, 'true', 'a commit with no parent');
  rmSync(doc1, { recursive: true, force: true });
});

test('a version file that moved counts even when the gate paths do not name it', () => {
  const dir = repo((d) => writeFileSync(join(d, '.nvmrc'), '24\n'));
  assert.equal(changed(dir).outputs.run, 'false', 'without the version file named');
  assert.equal(changed(dir, { NODE_VERSION_FILE: '.nvmrc' }).outputs.run, 'true', 'with it named');
  rmSync(dir, { recursive: true, force: true });
});

// The check to require. Every cell of the table is a way a run can end.
const result = (env) => run(step('mutation-pr-result', (s) => s.env).run, env);
const ok = 'success';

test('(c) the result passes only when nothing needed measuring or everything that measures succeeded', () => {
  assert.equal(result({ CHANGES: ok, RUN: 'false', PLAN: 'skipped', SHARD: 'skipped', AGGREGATE: 'skipped' }).status, 0, 'nothing to measure');
  assert.equal(result({ CHANGES: ok, RUN: 'true', PLAN: ok, SHARD: ok, AGGREGATE: ok }).status, 0, 'measured and passed');
});

test('(c) a failed, cancelled or skipped job fails the result when the gate said to measure', () => {
  const states = ['failure', 'cancelled', 'skipped', ''];
  for (const job of ['PLAN', 'SHARD', 'AGGREGATE']) {
    for (const state of states) {
      const env = { CHANGES: ok, RUN: 'true', PLAN: ok, SHARD: ok, AGGREGATE: ok, [job]: state };
      assert.equal(result(env).status, 1, `${job}=${state || '(empty)'} with run=true`);
    }
  }
});

test('(c) a gate that did not succeed, or that answered neither true nor false, fails the result', () => {
  for (const state of ['failure', 'cancelled', 'skipped', '']) {
    // A refused event fails `changes` and leaves its output empty, with the later jobs skipped.
    const env = { CHANGES: state, RUN: '', PLAN: 'skipped', SHARD: 'skipped', AGGREGATE: 'skipped' };
    assert.equal(result(env).status, 1, `changes=${state || '(empty)'}`);
    assert.equal(result({ ...env, RUN: 'false' }).status, 1, `changes=${state || '(empty)'} even with run=false`);
  }
  for (const answer of ['', 'maybe', 'TRUE', '1']) {
    assert.equal(result({ CHANGES: ok, RUN: answer, PLAN: ok, SHARD: ok, AGGREGATE: ok }).status, 1, `run='${answer}'`);
  }
});

test('the result job always runs and waits on every job that can fail', () => {
  const job = doc.jobs['mutation-pr-result'];
  assert.equal(job.if, 'always()');
  assert.equal(job.name, 'mutation-pr-result');
  assert.deepEqual([...job.needs].sort(), ['aggregate', 'changes', 'plan', 'shard']);
  const env = step('mutation-pr-result', (s) => s.env).env;
  for (const [key, source] of Object.entries({
    CHANGES: 'needs.changes.result',
    RUN: 'needs.changes.outputs.run',
    PLAN: 'needs.plan.result',
    SHARD: 'needs.shard.result',
    AGGREGATE: 'needs.aggregate.result',
  })) {
    assert.equal(env[key], `\${{ ${source} }}`);
  }
});

test('a job that measures needs the gate, and the shard needs the plan', () => {
  for (const name of ['plan', 'shard', 'aggregate']) assert.match(String(doc.jobs[name].if), /needs\.changes\.outputs\.run == 'true'/);
  assert.ok([].concat(doc.jobs.shard.needs).includes('plan'));
  assert.ok([].concat(doc.jobs.aggregate.needs).includes('shard'));
  assert.equal(doc.jobs.shard.strategy['fail-fast'], false);
});

test('the shards run warm only from the baseline the plan named, and with the slice cut after', () => {
  const run1 = step('shard', (s) => s.name === 'Run this shard').run;
  assert.match(run1, /--warm yes/);
  assert.match(run1, /slice-report\.mjs/);
  assert.ok(run1.indexOf('stryker run') < run1.indexOf('slice-report.mjs'), 'the cut follows the run');
  const restore = step('shard', (s) => s.name === 'Restore the baseline the plan found');
  assert.equal(restore.with.key, '${{ needs.plan.outputs.baseline }}', 'exactly the entry the plan found');
});

test('the runtime-errors input offers only the modes the scorer accepts', () => {
  const offered = [...(doc.on ?? doc.true).workflow_call.inputs['runtime-errors'].description.matchAll(/`([a-z-]+)`/g)]
    .map((m) => m[1])
    .filter((w) => w !== 'runtime-errors-exempt')
    .sort();
  const score = readFileSync(new URL('../mutation-shards/score.mjs', import.meta.url), 'utf8');
  const accepted = score.match(/runtime-errors must be (\w+) or (\w+),/).slice(1).sort();
  assert.deepEqual(offered, accepted);
});
