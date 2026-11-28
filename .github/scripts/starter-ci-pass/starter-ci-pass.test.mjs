// Guards the node-ci starter's `ci-pass` job: the one check a repository requires. GitHub reports a
// skipped job as "Success", so the job has to demand an explicit success from what it needs.
// Layer: CI tooling. The starter is parsed by Ruby's Psych, and its step runs under bash.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const source = readFileSync(new URL('../../workflow-templates/node-ci.yml', import.meta.url), 'utf8');
const { jobs } = JSON.parse(execFileSync('ruby', ['-e', RUBY], { input: source, encoding: 'utf8' }));
const gate = jobs['ci-pass'];

const verdict = (ci, security) =>
  spawnSync('bash', ['-e', '-o', 'pipefail', '-c', gate.steps[0].run], {
    env: { PATH: process.env.PATH, CI_RESULT: ci, SECURITY_RESULT: security },
  }).status;

test('ci-pass always runs and needs every other job', () => {
  assert.equal(gate.if, 'always()');
  assert.deepEqual(
    [...gate.needs].sort(),
    Object.keys(jobs)
      .filter((id) => id !== 'ci-pass')
      .sort(),
  );
  assert.deepEqual(gate.steps[0].env, {
    CI_RESULT: '${{ needs.ci.result }}',
    SECURITY_RESULT: '${{ needs.security.result }}',
  });
});

test('ci-pass passes only on explicit success, with security allowed to be skipped', () => {
  const results = ['success', 'failure', 'cancelled', 'skipped', ''];
  for (const ci of results) {
    for (const security of results) {
      const expected = ci === 'success' && (security === 'success' || security === 'skipped');
      assert.equal(verdict(ci, security) === 0, expected, `ci=${ci} security=${security}`);
    }
  }
});
