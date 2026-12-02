// Guards the egress policy of `codeql.yml`'s Harden runner step: it blocks only the legs whose hosts were
// read from real runs, the list it blocks by covers every host those runs reached, and the self-test runs
// the same step on a hosted runner.
// Layer: CI tooling. The workflows are parsed by Ruby's Psych; the fixture is JSON.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const parse = (text) => JSON.parse(execFileSync('ruby', ['-e', RUBY], { input: text, encoding: 'utf8' }));
const workflow = (file) => parse(readFileSync(new URL(`../../workflows/${file}`, import.meta.url), 'utf8'));
const hardenOf = (file, job) => workflow(file).jobs[job].steps.find((step) => step.name === 'Harden runner');

const reusable = hardenOf('codeql.yml', 'analyze');
const selftest = hardenOf('codeql-selftest.yml', 'unpinned-tag');
const audited = JSON.parse(readFileSync(new URL('./audited-hosts.json', import.meta.url), 'utf8'));
const allowed = reusable.with['allowed-endpoints'].split(/\s+/).filter(Boolean);

/** Hosts the agent reached that no step of the analysis asks for: the runner image's own traffic. */
const NOT_THE_JOB = new Set(['api.snapcraft.io']);

/** Whether an allowed-endpoints entry covers a host: `*.` stands for one or more leading labels. */
function covers(entry, host) {
  const [pattern, port] = entry.split(':');
  if (port !== '443') return false;
  if (!pattern.startsWith('*.')) return pattern === host;
  return host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1;
}

/** The policy the step evaluates to for one leg, by running the expression with the two values given. */
function policyFor(buildMode, language) {
  const expression = reusable.with['egress-policy'].replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  const js = expression.replace("inputs['build-mode']", JSON.stringify(buildMode)).replaceAll('matrix.language', JSON.stringify(language));
  assert.match(js, /^[\s\w"'=&|()-]+$/, 'the expression holds only what this evaluator understands');
  return new Function(`return ${js}`)();
}

test('only the measured legs with build-mode none block; every other leg audits', () => {
  assert.equal(policyFor('none', 'javascript-typescript'), 'block');
  assert.equal(policyFor('none', 'actions'), 'block');
  for (const language of ['rust', 'python', 'java-kotlin', 'go', 'ruby', 'csharp', 'swift', 'c-cpp']) {
    assert.equal(policyFor('none', language), 'audit', `${language} with build-mode none`);
  }
  for (const mode of ['autobuild', 'manual', '']) {
    assert.equal(policyFor(mode, 'javascript-typescript'), 'audit', `javascript-typescript with build-mode ${mode}`);
    assert.equal(policyFor(mode, 'actions'), 'audit', `actions with build-mode ${mode}`);
  }
});

test('the list covers every host the audited runs reached, except the runner image’s own', () => {
  for (const [leg, data] of Object.entries(audited.legs)) {
    for (const host of Object.keys(data.hosts)) {
      if (NOT_THE_JOB.has(host)) continue;
      assert.ok(allowed.some((entry) => covers(entry, host)), `${leg}: ${host} is reached and not allowed`);
    }
  }
});

test('the sample is the one the pull request states: 37 runs of two legs', () => {
  assert.deepEqual(Object.keys(audited.legs).sort(), ['actions', 'javascript-typescript']);
  assert.equal(audited.legs.actions.runs.length, 19);
  assert.equal(audited.legs['javascript-typescript'].runs.length, 18);
  for (const host of NOT_THE_JOB) assert.ok(!allowed.some((entry) => covers(entry, host)), `${host} is not allowed`);
});

test('the runner’s job broker is allowed even though one run in 37 saw it', () => {
  assert.ok(allowed.some((entry) => covers(entry, 'broker.actions.githubusercontent.com')));
});

test('the self-test runs the same step: block, with the same list', () => {
  assert.equal(selftest.uses, reusable.uses);
  assert.equal(selftest.with['egress-policy'], 'block');
  assert.equal(selftest.with['allowed-endpoints'], reusable.with['allowed-endpoints']);
});

test('the step is first in both jobs, so the policy sees every later step', () => {
  assert.equal(workflow('codeql.yml').jobs.analyze.steps[0].name, 'Harden runner');
  assert.equal(workflow('codeql-selftest.yml').jobs['unpinned-tag'].steps[0].name, 'Harden runner');
});

test('an entry is matched on its host and port, not on a prefix', () => {
  assert.ok(covers('*.githubapp.com:443', 'hosted-compute-watchdog-prod-eus-02.githubapp.com'));
  assert.ok(!covers('*.githubapp.com:443', 'githubapp.com'));
  assert.ok(!covers('*.githubapp.com:443', 'evilgithubapp.com'));
  assert.ok(!covers('github.com:443', 'api.github.com'));
  assert.ok(!covers('github.com:80', 'github.com'));
});
