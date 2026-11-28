// Guards the trusted-owner model pack that `codeql.yml` writes before CodeQL starts. What the pack
// does to an analysis is proven by `codeql-selftest.yml`; this holds the two workflows together, so
// that the self-test proves the step and the action revision the reusable runs.
// Layer: CI tooling. The workflows are parsed by Ruby's Psych, and the step runs under bash.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
