// Guards the egress policy of `link-gate-family.yml`'s Harden runner step: it blocks, the list covers every host
// the audited runs reached except gh's telemetry, and the step runs first so it sees every later step.
// Layer: CI tooling. The workflow is parsed by Ruby's Psych; the fixture is JSON.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const parse = (text) => JSON.parse(execFileSync('ruby', ['-e', RUBY], { input: text, encoding: 'utf8' }));
const job = parse(readFileSync(new URL('../../workflows/link-gate-family.yml', import.meta.url), 'utf8')).jobs.family;
const harden = job.steps.find((step) => step.name === 'Harden runner');
const audited = JSON.parse(readFileSync(new URL('./audited-hosts.json', import.meta.url), 'utf8'));
const allowed = harden.with['allowed-endpoints'].split(/\s+/).filter(Boolean);

/**
 * Hosts the agent logged that the job does not ask for: gh's sampled telemetry, opted out by GH_TELEMETRY. They are
 * not listed, and not blocked either: in block mode the agent allows `*.github.com` on its own, from GitHub's meta domains.
 */
const NOT_THE_JOB = new Set(['cafe.github.com']);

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

test('the list covers every host the audited runs reached, except gh’s telemetry', () => {
  for (const host of Object.keys(audited.hosts)) {
    if (NOT_THE_JOB.has(host)) continue;
    assert.ok(allowed.some((entry) => covers(entry, host)), `${host} is reached and not allowed`);
  }
  for (const host of NOT_THE_JOB) assert.ok(!allowed.some((entry) => covers(entry, host)), `${host} is listed`);
});

test('the sample is the one the pull request states: 4 runs of this repository', () => {
  assert.equal(audited.runs.length, 4);
  assert.deepEqual([...new Set(audited.runs.map((run) => run.repo))], ['.github']);
});

test('the hosts left unlisted are covered by the agent’s own *.github.com allowance, so none is blocked', () => {
  for (const host of NOT_THE_JOB) assert.ok(covers('*.github.com:443', host), `${host} would be blocked`);
});

test('the step is first in the job, so the policy sees every later step', () => {
  assert.equal(job.steps[0].name, 'Harden runner');
});

test('gh telemetry stays opted out, which is why its host is not listed', () => {
  const workflow = parse(readFileSync(new URL('../../workflows/link-gate-family.yml', import.meta.url), 'utf8'));
  assert.equal(workflow.env.GH_TELEMETRY, 'false');
});

test('an entry is matched on its host and port, not on a prefix', () => {
  assert.ok(covers('*.githubapp.com:443', 'hosted-compute-watchdog-prod-iad-01.githubapp.com'));
  assert.ok(!covers('*.githubapp.com:443', 'githubapp.com'));
  assert.ok(!covers('*.githubapp.com:443', 'evilgithubapp.com'));
  assert.ok(!covers('github.com:443', 'api.github.com'));
  assert.ok(!covers('github.com:80', 'github.com'));
});
