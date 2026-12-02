// Guards the egress policy of `container-scan.yml`'s Hadolint job: it blocks, the list covers every host the
// audited runs reached, and the step runs first so it sees every later step. The `image` job stays in audit.
// Layer: CI tooling. The workflow is parsed by Ruby's Psych; the fixture is JSON.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const parse = (text) => JSON.parse(execFileSync('ruby', ['-e', RUBY], { input: text, encoding: 'utf8' }));
const workflow = parse(readFileSync(new URL('../../workflows/container-scan.yml', import.meta.url), 'utf8'));
const job = workflow.jobs.hadolint;
const harden = job.steps.find((step) => step.name === 'Harden runner');
const audited = JSON.parse(readFileSync(new URL('./audited-hosts.json', import.meta.url), 'utf8'));
const allowed = harden.with['allowed-endpoints'].split(/\s+/).filter(Boolean);

/** Whether an allowed-endpoints entry covers a host: `*.` stands for one or more leading labels. */
function covers(entry, host) {
  const [pattern, port] = entry.split(':');
  if (port !== '443') return false;
  if (!pattern.startsWith('*.')) return pattern === host;
  return host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1;
}

test('the Hadolint step blocks egress', () => {
  assert.equal(harden.with['egress-policy'], 'block');
});

test('the list covers every host the audited runs reached', () => {
  for (const host of Object.keys(audited.hosts)) {
    assert.ok(allowed.some((entry) => covers(entry, host)), `${host} is reached and not allowed`);
  }
});

test('the step is first in the job, so the policy sees every later step', () => {
  assert.equal(job.steps[0].name, 'Harden runner');
});

test('the image job is not covered by this list and stays in audit', () => {
  assert.equal(workflow.jobs.image.steps[0].with['egress-policy'], 'audit');
});

test('an entry is matched on its host and port, not on a prefix', () => {
  assert.ok(covers('*.actions.githubusercontent.com:443', 'results-receiver.actions.githubusercontent.com'));
  assert.ok(!covers('*.actions.githubusercontent.com:443', 'actions.githubusercontent.com'));
  assert.ok(!covers('github.com:443', 'api.github.com'));
  assert.ok(!covers('ghcr.io:80', 'ghcr.io'));
});
