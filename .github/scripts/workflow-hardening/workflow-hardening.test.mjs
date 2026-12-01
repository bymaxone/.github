// Guards the hardening rules every workflow in this repository must keep. Layer: CI tooling.
//
// Each workflow is parsed by Ruby's Psych, as the other workflow guards do, so these tests need
// `ruby`. A rule is asserted over every file, so a workflow added later is covered without edits here.
// Action pinning is not repeated here: the repo-guards workflow already checks every reference from
// the parsed document and its version comment.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const dir = new URL('../../workflows/', import.meta.url);
const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const parse = (text) => JSON.parse(execFileSync('ruby', ['-e', RUBY], { input: text, encoding: 'utf8' }));

// The event names a workflow runs on. `on` is a string, a list, or a map, and Psych reads the bare
// key `on` as the boolean true.
function eventsOf(doc) {
  const on = doc.on ?? doc.true;
  if (typeof on === 'string') return [on];
  if (Array.isArray(on)) return on;
  return on && typeof on === 'object' ? Object.keys(on) : [];
}

// The `${{` expressions in run scripts whose text from there to the END of the script names the
// github context. The context carries the event payload and the head ref, which an attacker
// chooses. Where an expression ends is not parsed (a `}}` can sit inside a string literal), and no
// spelling of the context is matched: any mention of `github`, in any case, after a `${{` is a hit.
// That over-matches on purpose; the one carve-out is a shell variable named `$GITHUB_*`.
//
// Policy: a run script takes context values only through `env:`, and reads them as "$VAR".
function interpolations(doc) {
  const found = [];
  for (const [name, job] of Object.entries(doc.jobs ?? {})) {
    for (const step of job.steps ?? []) {
      const run = step.run ?? '';
      for (let at = run.indexOf('${{'); at >= 0; at = run.indexOf('${{', at + 3)) {
        // `$GITHUB_STEP_SUMMARY` and its kin are shell variables the runner sets, not the context.
        // Only the whole token goes, case-sensitively, and nothing around it.
        const tail = run.slice(at).replace(/\$GITHUB_[A-Z0-9_]+|\$\{GITHUB_[A-Z0-9_]+\}/g, '');
        if (/github/i.test(tail)) found.push(`${name}:${tail.split('\n')[0]}`);
      }
    }
  }
  return found;
}

const workflows = readdirSync(dir)
  .filter((f) => f.endsWith('.yml'))
  .map((file) => {
    const text = readFileSync(new URL(file, dir), 'utf8');
    return { file, text, doc: parse(text) };
  });

const writes = (p) => p === 'write-all' || Object.values(p ?? {}).some((v) => v === 'write');

test('no workflow grants a write scope at the top of the file', () => {
  // A top-level write is the default of every job that declares nothing of its own.
  const hits = workflows.filter((w) => writes(w.doc.permissions)).map((w) => w.file);
  assert.deepEqual(hits, []);
});

test('every workflow declares a top-level permissions block', () => {
  const hits = workflows.filter((w) => w.doc.permissions === undefined).map((w) => w.file);
  assert.deepEqual(hits, []);
});

test('every job that runs steps has a timeout', () => {
  // A job without one runs for six hours when a step hangs.
  const hits = [];
  for (const w of workflows) {
    for (const [name, job] of Object.entries(w.doc.jobs ?? {})) {
      if (job.steps && job.uses === undefined && job['timeout-minutes'] === undefined) hits.push(`${w.file}:${name}`);
    }
  }
  assert.deepEqual(hits, []);
});

test('no workflow runs on pull_request_target', () => {
  // That event runs with the base repository's secrets, so it must never sit beside a PR checkout.
  const hits = workflows.filter((w) => eventsOf(w.doc).includes('pull_request_target')).map((w) => w.file);
  assert.deepEqual(hits, []);
});

test('the event list is read from a string, a list and a map alike', () => {
  const on = (block) => eventsOf(parse(`${block}\njobs: {}\n`));
  assert.deepEqual(on('on: pull_request_target'), ['pull_request_target']);
  assert.deepEqual(on('on: [push, pull_request_target]'), ['push', 'pull_request_target']);
  assert.deepEqual(on('on:\n  pull_request_target:\n  push:'), ['pull_request_target', 'push']);
  assert.deepEqual(on('on:\n  workflow_call:'), ['workflow_call']);
});

test('no run script interpolates the github context', () => {
  const hits = workflows.flatMap((w) => interpolations(w.doc).map((h) => `${w.file}:${h}`));
  assert.deepEqual(hits, []);
});

test('the run-script scan sees every spelling of the github context and a }} inside a string', () => {
  const doc = (run) => ({ jobs: { j: { steps: [{ run }] } } });
  for (const run of [
    'echo ${{ github.event.pull_request.title }}',
    "echo ${{ github.event['pull_request'] }}",
    "echo ${{ github['event'].pull_request.title }}",
    'echo ${{ toJSON(github.event) }}',
    'echo ${{ toJSON(github) }}',
    'echo ${{ github.EVENT.pull_request.title }}',
    "echo ${{ format('{0}', github.event.x) }}",
    "echo ${{ '}}' && github.event.pull_request.title }}",
    "echo ${{ format('}}{0}', github.event.x) }}",
    "echo ${{ 'a}}b' }} ${{ github.head_ref }}",
    'echo ${{ github.event.x }}; echo $GITHUB_ENV',
    "echo ${{ '$GITHUB_X' && github.event.x }}",
    'echo ${{ inputs.x }} $github.event',
    'echo ${{ github.head_ref }}',
  ]) assert.ok(interpolations(doc(run)).length > 0, run);
  // These read other contexts, and a plain "$VAR" is the way a script reads the event.
  for (const run of [
    'echo ${{ inputs.command }}',
    'echo ${{ steps.a.outputs.b }}',
    'echo "$TITLE"',
    'echo "${{ job.workflow_sha }}" | tee -a "$GITHUB_STEP_SUMMARY"',
    'echo ${{ inputs.x }} >> "${GITHUB_OUTPUT}"',
  ])
    assert.deepEqual(interpolations(doc(run)), [], run);
});

test('a github value mapped through env passes', () => {
  // The expression sits in `env:`, which is the sanctioned route, and the script reads "$SHA".
  const doc = { jobs: { j: { steps: [{ env: { SHA: '${{ github.sha }}' }, run: 'echo "$SHA"' }] } } };
  assert.deepEqual(interpolations(doc), []);
});

const workflow = (file) => workflows.find((w) => w.file === file).doc;
const checkouts = (steps) => steps.filter((s) => s.uses?.startsWith('actions/checkout@'));

// The authorship check needs the base branch, which a full-depth checkout already brought. So the
// job keeps no credential, and the step is run here against a repository that has no reachable remote.
for (const file of ['node-ci.yml', 'node-lib-ci.yml', 'rust-ci.yml']) {
  test(`${file}: the authorship check runs on what the checkout brought, with no credential`, () => {
    const { steps } = workflow(file).jobs.hygiene;
    const [checkout] = checkouts(steps);
    assert.equal(checkout.with['persist-credentials'], false);
    assert.equal(checkout.with['fetch-depth'], 0);
    const { run } = steps.find((s) => s.name === 'No AI identity in the commits this change introduces');

    const repo = mkdtempSync(join(tmpdir(), 'authorship-'));
    try {
      const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', BASE_REF: 'main' };
      const git = (...args) => execFileSync('git', args, { cwd: repo, env, stdio: 'pipe' });
      const commit = (...messages) =>
        git('-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '-q', '--allow-empty',
          ...messages.flatMap((m) => ['-m', m]));
      const check = () => spawnSync('bash', ['-e', '-c', run], { cwd: repo, env, encoding: 'utf8' });

      git('init', '-q');
      commit('base');
      git('update-ref', 'refs/remotes/origin/main', 'HEAD');
      git('remote', 'add', 'origin', join(repo, 'no-such-remote'));

      commit('feat: a change');
      const clean = check();
      assert.equal(clean.status, 0, clean.stdout + clean.stderr);
      assert.match(clean.stdout, /no AI identity in 1 commit/);

      commit('feat: another', 'Co-Authored-By: Claude <noreply@example.com>');
      const offending = check();
      assert.equal(offending.status, 1, offending.stdout + offending.stderr);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
}

test('agents-sync persists no credential and gives git the same token as gh before it uses the remote', () => {
  const { steps } = Object.values(workflow('agents-sync.yml').jobs)[0];
  for (const checkout of checkouts(steps)) assert.equal(checkout.with['persist-credentials'], false);
  const target = checkouts(steps)[0];
  const splice = steps.find((s) => s.name === 'Splice the shared block and open a pull request when it moved');
  assert.equal(splice.env.GH_TOKEN, target.with.token);
  const lines = splice.run.split('\n').map((l) => l.trim()).filter((l) => !l.startsWith('#'));
  const helper = lines.indexOf('gh auth setup-git');
  const remote = lines.findIndex((l) => /\bgit (fetch|push|pull|ls-remote)\b/.test(l));
  assert.ok(helper >= 0 && remote > helper, `setup-git at ${helper}, first remote use at ${remote}`);
});

// gh 2.91.0 and later sends a sample of its invocations to cafe.github.com unless GH_TELEMETRY is falsy.
// Every workflow here sets it at the top of the file, whether or not a step names gh: the family checks
// call gh from a script, where no scan of the YAML sees it. A template is copied into other
// repositories, so it carries the setting when one of its steps runs gh. A composite action has no
// top-level env, so a step of one that runs gh sets it on the step.
const runsGh = (run) => /(^|[\s;&|(`$])gh\s+[a-z]/m.test(run ?? '');
const optedOut = (env) => env?.GH_TELEMETRY === 'false';
const templateDir = new URL('../../workflow-templates/', import.meta.url);
const actionDir = new URL('../../actions/', import.meta.url);

test('gh is told not to send telemetry in every workflow, every template that runs it and every action step', () => {
  const hits = workflows.filter((w) => !optedOut(w.doc.env)).map((w) => w.file);
  for (const file of readdirSync(templateDir).filter((f) => f.endsWith('.yml') && f !== 'dependabot.yml')) {
    const doc = parse(readFileSync(new URL(file, templateDir), 'utf8'));
    const steps = Object.values(doc.jobs ?? {}).flatMap((j) => j.steps ?? []);
    if (steps.some((s) => runsGh(s.run)) && !optedOut(doc.env)) hits.push(`workflow-templates/${file}`);
  }
  for (const action of readdirSync(actionDir)) {
    const doc = parse(readFileSync(new URL(`${action}/action.yml`, actionDir), 'utf8'));
    for (const step of doc.runs?.steps ?? []) {
      if (runsGh(step.run) && !optedOut(step.env)) hits.push(`actions/${action}:${step.name ?? step.run}`);
    }
  }
  assert.deepEqual(hits, []);
});

test('the gh scan sees a call at the start, after a pipe, in a substitution and on a later line', () => {
  for (const run of ['gh release create v1', 'x | gh api y', 'a=$(gh api y)', 'set -e\n  gh pr list', 'if ! t=$(gh api y); then :; fi'])
    assert.ok(runsGh(run), run);
  for (const run of ['echo high', 'git push', 'echo "$GH_TOKEN"', 'nigh run', undefined]) assert.equal(runsGh(run), false, run);
  assert.equal(optedOut({ GH_TELEMETRY: 'false' }), true);
  for (const env of [undefined, {}, { GH_TELEMETRY: false }, { GH_TELEMETRY: 'log' }, { DO_NOT_TRACK: 'true' }])
    assert.equal(optedOut(env), false, JSON.stringify(env));
});

test('no upload hides that it found nothing', () => {
  const hits = workflows.filter((w) => /if-no-files-found:\s*ignore/.test(w.text)).map((w) => w.file);
  assert.deepEqual(hits, []);
});

test('node-lib-ci never queues one default-branch run behind another', () => {
  // A concurrency group keeps one pending run: the next one to queue cancels it, even where
  // cancel-in-progress is false, and the dropped push is then never gated or mutated. So a run on
  // the default branch has a group of its own, and every other ref still shares one per ref.
  const { group } = workflows.find((w) => w.file === 'node-lib-ci.yml').doc.concurrency;
  const onDefault = "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)";
  assert.equal(group, `node-lib-ci-\${{ github.workflow }}-\${{ ${onDefault} && github.run_id || github.ref }}`);
});
