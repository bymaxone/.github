// Guards the trusted-owner model pack that `codeql.yml` writes before CodeQL starts. What the pack
// does to an analysis is proven by `codeql-selftest.yml`; this holds the two workflows together, so
// that the self-test proves the step and the action revision the reusable runs.
// Layer: CI tooling. The workflows are parsed by Ruby's Psych, and the step runs under bash.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const parse = (text) => JSON.parse(execFileSync('ruby', ['-e', RUBY], { input: text, encoding: 'utf8' }));
const stepsOf = (file, job) =>
  parse(readFileSync(new URL(`../../workflows/${file}`, import.meta.url), 'utf8')).jobs[job].steps;

const NAME = "Trust this organization's own tag references";
const reusable = stepsOf('codeql.yml', 'analyze');
const selftest = stepsOf('codeql-selftest.yml', 'unpinned-tag');
const named = (steps) => steps.find((step) => step.name === NAME);
const codeqlActions = (steps) =>
  steps.map((step) => step.uses).filter((uses) => uses?.startsWith('github/codeql-action/'));

test('the pack is written on the actions leg, before CodeQL starts', () => {
  assert.equal(named(reusable).if, "${{ matrix.language == 'actions' }}");
  const init = reusable.findIndex((step) => step.uses?.startsWith('github/codeql-action/init@'));
  assert.ok(reusable.indexOf(named(reusable)) < init);
});

test('the self-test runs the same step and the same action revisions', () => {
  assert.equal(named(selftest).run, named(reusable).run);
  assert.deepEqual(codeqlActions(selftest), codeqlActions(reusable));
});

test('the self-test reads every alert, not only those on the lines a pull request changed', () => {
  const workflow = parse(readFileSync(new URL('../../workflows/codeql-selftest.yml', import.meta.url), 'utf8'));
  assert.equal(workflow.jobs['unpinned-tag'].env?.CODEQL_ACTION_DIFF_INFORMED_QUERIES, 'false');
});

const VENDOR = "step uses 'example-vendor/example-action' with ref 'v1'";
const JOB = "uses reusable workflow 'bymaxone/.github/.github/workflows/codeql.yml' with ref 'v1'";
const STEP = "step uses 'bymaxone/.github/.github/actions/setup-node-pnpm' with ref 'v1'";

// Runs the self-test's verdict step over a report that holds these messages on the fixture.
function verdict(trusted, messages) {
  const workspace = mkdtempSync(join(tmpdir(), 'verdict-'));
  try {
    const uri = '.github/workflows/zz-selftest-fixture.yml';
    const results = messages.map((text) => ({
      ruleId: 'actions/unpinned-tag',
      message: { text },
      locations: [{ physicalLocation: { artifactLocation: { uri } } }],
    }));
    const report = join(workspace, 'actions.sarif');
    writeFileSync(report, JSON.stringify({ runs: [{ results }] }));
    const { run } = selftest.find((step) => step.name === 'Check which references were reported');
    const env = { ...process.env, TRUSTED: String(trusted), SARIF: report };
    return spawnSync('bash', ['-e', '-c', run], { env, encoding: 'utf8' }).status;
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

test('the verdict requires both organization references to follow the pack', () => {
  assert.equal(verdict(true, [VENDOR]), 0);
  assert.equal(verdict(false, [VENDOR, JOB, STEP]), 0);
  assert.equal(verdict(true, []), 1);
  assert.equal(verdict(false, [JOB, STEP]), 1);
  for (const one of [JOB, STEP]) {
    assert.equal(verdict(true, [VENDOR, one]), 1);
    assert.equal(verdict(false, [VENDOR, one]), 1);
  }
});

test('the fixture refers to this organization from a job and from a step', () => {
  const { run } = selftest.find((step) => step.name === 'Write the fixture workflow');
  const workspace = mkdtempSync(join(tmpdir(), 'fixture-'));
  try {
    mkdirSync(join(workspace, '.github/workflows'), { recursive: true });
    execFileSync('bash', ['-e', '-c', run], { cwd: workspace });
    const { jobs } = parse(readFileSync(join(workspace, '.github/workflows/zz-selftest-fixture.yml'), 'utf8'));
    assert.equal(jobs.own.uses, 'bymaxone/.github/.github/workflows/codeql.yml@v1');
    assert.deepEqual(
      jobs.other.steps.map((step) => step.uses),
      ['example-vendor/example-action@v1', 'bymaxone/.github/.github/actions/setup-node-pnpm@v1'],
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('the self-test may ask which CodeQL version callers run', () => {
  const workflow = parse(readFileSync(new URL('../../workflows/codeql-selftest.yml', import.meta.url), 'utf8'));
  assert.deepEqual(workflow.jobs['unpinned-tag'].permissions, { contents: 'read', 'security-events': 'read' });
});

test('the step writes a model pack that trusts this organization and nobody else', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'trusted-owner-'));
  try {
    execFileSync('bash', ['-e', '-o', 'pipefail', '-c', named(reusable).run], { cwd: workspace });
    const pack = join(workspace, '.github/codeql/extensions/bymaxone-trusted-owners');
    const manifest = parse(readFileSync(join(pack, 'codeql-pack.yml'), 'utf8'));
    assert.deepEqual(manifest.extensionTargets, { 'codeql/actions-all': '*' });
    assert.deepEqual(manifest.dataExtensions, ['models/**/*.yml']);
    assert.equal(manifest.library, true);
    const { extensions } = parse(readFileSync(join(pack, 'models/trusted-owner.model.yml'), 'utf8'));
    assert.deepEqual(extensions, [
      { addsTo: { pack: 'codeql/actions-all', extensible: 'trustedActionsOwnerDataModel' }, data: [['bymaxone']] },
    ]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
