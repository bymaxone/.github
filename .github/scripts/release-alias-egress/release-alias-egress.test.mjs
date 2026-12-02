// Guards the egress policy of `release-major-alias.yml`'s `move-alias` Harden runner step: it blocks, the list covers
// every host its audited runs reached, nothing else is allowed bar the agent's own endpoint, and the step runs first.
// Layer: CI tooling. The workflow is parsed by Ruby's Psych; the fixture is JSON.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const parse = (text) => JSON.parse(execFileSync('ruby', ['-e', RUBY], { input: text, encoding: 'utf8' }));
const workflow = parse(readFileSync(new URL('../../workflows/release-major-alias.yml', import.meta.url), 'utf8'));
const audited = JSON.parse(readFileSync(new URL('./audited-hosts.json', import.meta.url), 'utf8'));

const JOB = 'move-alias';
const hardenStep = workflow.jobs[JOB].steps.find((step) => step.name === 'Harden runner');
const allowed = (hardenStep.with['allowed-endpoints'] ?? '').split(/\s+/).filter(Boolean);

/** Whether an allowed-endpoints entry covers a host: `*.` stands for one or more leading labels. */
function covers(entry, host) {
  const [pattern, port] = entry.split(':');
  if (port !== '443') return false;
  if (!pattern.startsWith('*.')) return pattern === host;
  return host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1;
}

test('the step blocks egress and runs first in the job that holds the App key', () => {
  assert.equal(hardenStep.with['egress-policy'], 'block');
  assert.equal(workflow.jobs[JOB].steps[0].name, 'Harden runner');
  assert.equal(workflow.jobs[JOB].environment, 'v1-alias');
});

test('the list covers every host its audited runs reached', () => {
  for (const host of Object.keys(audited.jobs[JOB].hosts)) {
    assert.ok(
      allowed.some((entry) => covers(entry, host)),
      `${host} is reached and not allowed`,
    );
  }
});

test("nothing is allowed that no audited run reached, bar the agent's own endpoint", () => {
  const seen = Object.keys(audited.jobs[JOB].hosts);
  for (const entry of allowed) {
    if (entry === 'prod.app-api.stepsecurity.io:443') continue;
    assert.ok(
      seen.some((host) => covers(entry, host)),
      `${entry} matches no audited host`,
    );
  }
});

test('the only wildcard is the runner upload host, and no entry is a bare TLD-level or broader wildcard', () => {
  assert.deepEqual(
    allowed.filter((entry) => entry.startsWith('*.')),
    ['*.actions.githubusercontent.com:443'],
  );
});

test('the sample is the one the pull request states: 8 runs of this repository, all of them tag runs', () => {
  assert.equal(audited.runs.length, 8);
  assert.equal(audited.jobs[JOB].reports, 8);
  assert.deepEqual([...new Set(audited.runs.map((run) => run.repo))], ['.github']);
});

test('gh telemetry stays opted out, which is why its host is not listed', () => {
  assert.equal(workflow.env.GH_TELEMETRY, 'false');
});

test('an entry is matched on its host and port, not on a prefix', () => {
  assert.ok(covers('*.actions.githubusercontent.com:443', 'results-receiver.actions.githubusercontent.com'));
  assert.ok(!covers('*.actions.githubusercontent.com:443', 'actions.githubusercontent.com'));
  assert.ok(!covers('*.actions.githubusercontent.com:443', 'evilactions.githubusercontent.com'));
  assert.ok(!covers('api.github.com:443', 'github.com'));
  assert.ok(!covers('api.github.com:80', 'api.github.com'));
});
