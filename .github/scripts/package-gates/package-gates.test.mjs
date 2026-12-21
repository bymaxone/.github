// Guards node-lib-ci's `package-gates` job: that it exists only when the caller sets the input, that it
// packs the way a release does (no lifecycle script, one tarball), and that the command sees a copy of
// the tarball at PACKAGE_TARBALL. Layer: CI tooling. The workflow is parsed by Ruby's Psych; the pack
// step runs under bash against a fixture package with the real npm.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const source = readFileSync(new URL('../../workflows/node-lib-ci.yml', import.meta.url), 'utf8');
const workflow = JSON.parse(execFileSync('ruby', ['-e', RUBY], { input: source, encoding: 'utf8' }));
const job = workflow.jobs['package-gates'];
const pack = job.steps.find((candidate) => candidate.name === 'Pack');
const gates = job.steps.find((candidate) => candidate.name === 'Gates on the package');
const LIMITS = { timeout: 60_000, killSignal: 'SIGKILL', encoding: 'utf8' };

/** Runs the pack step in a fixture package; `scripts` are the package's lifecycle scripts. */
function runPack(t, scripts = {}, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'package-gates-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const temp = join(root, 'runner');
  mkdirSync(temp);
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'dist'), { recursive: true });
  writeFileSync(join(repo, 'dist', 'index.js'), 'export {};\n');
  const manifest = JSON.stringify({ name: 'fixture', version: '1.2.3', files: ['dist'], scripts });
  writeFileSync(join(repo, 'package.json'), extra.broken ? manifest.slice(0, 20) : manifest);
  const env = join(root, 'github-env');
  writeFileSync(env, '');
  const result = spawnSync('bash', ['-c', pack.run], {
    ...LIMITS,
    cwd: repo,
    env: { PATH: process.env.PATH, HOME: root, RUNNER_TEMP: temp, GITHUB_ENV: env },
  });
  return { result, temp, env: readFileSync(env, 'utf8'), repo };
}

// The job is the only addition: no existing job is renamed, and nothing needs it.
test('the job runs only when the caller sets the input, after install, and nothing waits for it', () => {
  assert.equal((workflow.on ?? workflow.true).workflow_call.inputs['package-gates-command'].default, '');
  assert.equal(job.if, "inputs.package-gates-command != ''");
  assert.equal(job.needs, 'install');
  assert.equal(job.name, 'Package gates');
  const waiting = Object.entries(workflow.jobs).filter(([, other]) => [other.needs ?? []].flat().includes('package-gates'));
  assert.deepEqual(waiting, []);
  assert.equal(gates.run, '${{ inputs.package-gates-command }}');
});

// Renaming a job turns a required check into one that is never reported, so the names are pinned.
test('the jobs that existed before keep their ids', () => {
  const ids = ['hygiene', 'install', 'lint', 'typecheck', 'format', 'unit', 'build', 'peer-latest', 'peer-floor', 'mutation'];
  for (const id of ids) assert.ok(workflow.jobs[id], `${id} is still a job`);
});

// A lifecycle script that ran here would build or rewrite what the release packs.
test('packing runs no lifecycle script, makes one tarball and leaves a copy at PACKAGE_TARBALL', (t) => {
  const marker = 'node -e "require(\'fs\').writeFileSync(\'ran\',\'x\')"';
  const { result, temp, env, repo } = runPack(t, { prepack: marker, prepare: marker, postpack: marker });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(repo).filter((name) => name === 'ran'), []);
  const path = /^PACKAGE_TARBALL=(.+)$/m.exec(env)?.[1];
  assert.equal(path, join(temp, 'gate', 'fixture-1.2.3.tgz'));
  assert.ok(readdirSync(join(temp, 'gate')).includes('fixture-1.2.3.tgz'));
  assert.ok(readdirSync(join(temp, 'package')).includes('fixture-1.2.3.tgz'), 'the packed original is kept apart from the copy');
});

// The tarball must hold what dist/ holds, since that is what the gates read.
test('the tarball holds the built files', (t) => {
  const { temp } = runPack(t);
  const listing = execFileSync('tar', ['-tzf', join(temp, 'gate', 'fixture-1.2.3.tgz')], LIMITS);
  assert.match(listing, /package\/dist\/index\.js/);
});

// A manifest npm cannot read must fail the job, not pass with no tarball.
test('a package npm cannot pack fails the step', (t) => {
  const { result } = runPack(t, {}, { broken: true });
  assert.notEqual(result.status, 0);
});
