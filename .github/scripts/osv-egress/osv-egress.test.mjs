// Guards the egress policy of `osv-scanner.yml`'s Harden runner step: it blocks, the list covers every host
// the audited runs reached except the runner image's own, and the step runs first so it sees every later step.
// Layer: CI tooling. The workflow is parsed by Ruby's Psych; the fixture is JSON.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const parse = (text) => JSON.parse(execFileSync('ruby', ['-e', RUBY], { input: text, encoding: 'utf8' }));
const job = parse(readFileSync(new URL('../../workflows/osv-scanner.yml', import.meta.url), 'utf8')).jobs.scan;
const harden = job.steps.find((step) => step.name === 'Harden runner');
const audited = JSON.parse(readFileSync(new URL('./audited-hosts.json', import.meta.url), 'utf8'));
const allowed = harden.with['allowed-endpoints'].split(/\s+/).filter(Boolean);

/** Hosts the agent reached that no step of the scan asks for: the runner image's own traffic. */
const NOT_THE_JOB = new Set(['api.snapcraft.io']);

/** Whether an allowed-endpoints entry covers a host: `*.` stands for one or more leading labels. */
function covers(entry, host) {
  const [pattern, port] = entry.split(':');
  if (port !== '443') return false;
  if (!pattern.startsWith('*.')) return pattern === host;
  return host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1;
}

test('the step blocks egress', () => {
  assert.equal(harden.with['egress-policy'], 'block');
});

test('the list covers every host the audited runs reached, except the runner image’s own', () => {
  for (const host of Object.keys(audited.hosts)) {
    if (NOT_THE_JOB.has(host)) continue;
    assert.ok(allowed.some((entry) => covers(entry, host)), `${host} is reached and not allowed`);
  }
  for (const host of NOT_THE_JOB) assert.ok(!allowed.some((entry) => covers(entry, host)), `${host} is not allowed`);
});

test('the sample is the one the pull request states: 38 runs of 13 libraries', () => {
  assert.equal(audited.runs.length, 38);
  assert.equal(new Set(audited.runs.map((run) => run.repo)).size, 13);
});

test('the step is first in the job, so the policy sees every later step', () => {
  assert.equal(job.steps[0].name, 'Harden runner');
});

test('an entry is matched on its host and port, not on a prefix', () => {
  assert.ok(covers('*.githubapp.com:443', 'hosted-compute-watchdog-prod-eus-02.githubapp.com'));
  assert.ok(!covers('*.githubapp.com:443', 'githubapp.com'));
  assert.ok(!covers('*.githubapp.com:443', 'evilgithubapp.com'));
  assert.ok(!covers('github.com:443', 'api.github.com'));
  assert.ok(!covers('github.com:80', 'github.com'));
});
