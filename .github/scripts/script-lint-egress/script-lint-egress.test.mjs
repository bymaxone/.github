// Guards the egress policy of `script-template-lint.yml`'s Harden runner steps: both jobs block, each list covers every
// host that job's audited runs reached except the ones left out on purpose, and the step runs first in its job.
// Layer: CI tooling. The workflow is parsed by Ruby's Psych; the fixture is JSON.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const parse = (text) => JSON.parse(execFileSync('ruby', ['-e', RUBY], { input: text, encoding: 'utf8' }));
const workflow = parse(readFileSync(new URL('../../workflows/script-template-lint.yml', import.meta.url), 'utf8'));
const audited = JSON.parse(readFileSync(new URL('./audited-hosts.json', import.meta.url), 'utf8'));

/** The Harden runner step of a job and the endpoints it allows. */
const hardenOf = (name) => workflow.jobs[name].steps.find((step) => step.name === 'Harden runner');
const allowedOf = (name) => hardenOf(name).with['allowed-endpoints'].split(/\s+/).filter(Boolean);

/**
 * Hosts a job reached that are not listed on purpose: two Azure blob hosts the lint job saw once each (1 of 15 jobs).
 * Neither is the results host the agent allows on its own, so a run that needs one is blocked and fails visibly.
 */
const LEFT_OUT = new Set([
  'md-hdd-crqsvcml1nmn.z47.blob.storage.azure.net',
  'umsansbjwdbpvvtvbjhg.blob.core.windows.net',
]);

/** Whether an allowed-endpoints entry covers a host: `*.` stands for one or more leading labels. */
function covers(entry, host) {
  const [pattern, port] = entry.split(':');
  if (port !== '443') return false;
  if (!pattern.startsWith('*.')) return pattern === host;
  return host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1;
}

for (const name of ['plan', 'lint']) {
  test(`${name}: the step blocks egress and runs first`, () => {
    assert.equal(hardenOf(name).with['egress-policy'], 'block');
    assert.equal(workflow.jobs[name].steps[0].name, 'Harden runner');
  });

  test(`${name}: the list covers every host its audited runs reached, except the ones left out on purpose`, () => {
    for (const host of Object.keys(audited.jobs[name].hosts)) {
      if (LEFT_OUT.has(host)) continue;
      assert.ok(
        allowedOf(name).some((entry) => covers(entry, host)),
        `${host} is reached and not allowed`,
      );
    }
  });

  test(`${name}: nothing is allowed that no audited run reached, bar the agent's own endpoint`, () => {
    const seen = Object.keys(audited.jobs[name].hosts);
    for (const entry of allowedOf(name)) {
      if (entry === 'prod.app-api.stepsecurity.io:443') continue;
      assert.ok(
        seen.some((host) => covers(entry, host)),
        `${entry} matches no audited host`,
      );
    }
  });
}

test('the hosts left out are not covered by any list, wildcard included', () => {
  for (const name of ['plan', 'lint']) {
    for (const host of LEFT_OUT) assert.ok(!allowedOf(name).some((entry) => covers(entry, host)), `${host} is listed`);
  }
  for (const host of LEFT_OUT) assert.ok(host in audited.jobs.lint.hosts, `${host} is not in the fixture`);
});

test('the sample is the one the pull request states: 4 runs of this repository', () => {
  assert.equal(audited.runs.length, 4);
  assert.deepEqual([...new Set(audited.runs.map((run) => run.repo))], ['.github']);
});

test('gh telemetry stays opted out, which is why its host is not listed', () => {
  assert.equal(workflow.env.GH_TELEMETRY, 'false');
});

test('an entry is matched on its host and port, not on a prefix', () => {
  assert.ok(covers('*.actions.githubusercontent.com:443', 'results-receiver.actions.githubusercontent.com'));
  assert.ok(!covers('*.actions.githubusercontent.com:443', 'actions.githubusercontent.com'));
  assert.ok(!covers('*.actions.githubusercontent.com:443', 'evilactions.githubusercontent.com'));
  assert.ok(!covers('github.com:443', 'api.github.com'));
  assert.ok(!covers('github.com:80', 'github.com'));
});
