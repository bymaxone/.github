// Tests the rule of the release-template family check against fixtures cut from the template itself,
// so the template and the check cannot disagree, and against the shapes an adopter copy can drift into.
// The workflow is parsed by Ruby's Psych (see check-release.mjs), so these tests need `ruby`, which the
// GitHub-hosted Ubuntu images ship.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkRelease, parseWorkflow, pinnedSha, publishEgress, releaseJobs, telemetryRule } from './check-release.mjs';
import { checkFamily, readList, report } from './check-family.mjs';

const read = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const template = read('.github/workflow-templates/npm-release.yml');
const SHA = pinnedSha(parseWorkflow(template));
const STEP = /^ {6}- name: Harden runner\n(?: {8}[^\n]*\n)+\n?/m;

/** `checkRelease` on text, with the template's own pin. */
const check = (text, sha = SHA) => checkRelease(parseWorkflow(text), sha);

/** The text of one job of `text`, for surgery on a single job. */
const jobText = (text, id) => {
  const start = text.indexOf(`\n  ${id}:\n`) + 1;
  const rest = text.slice(start + 1);
  const next = rest.search(/\n {2}[A-Za-z0-9_-]+:\n/);
  return { start, end: next === -1 ? text.length : start + 1 + next + 1 };
};
const editJob = (text, id, fn) => {
  const { start, end } = jobText(text, id);
  return text.slice(0, start) + fn(text.slice(start, end)) + text.slice(end);
};

// Small hand-written workflows for the shapes the template does not have.
const GOOD_STEP = `      - name: Harden runner\n        uses: step-security/harden-runner@${SHA} # a version comment\n        with:\n          egress-policy: audit\n`;
const OTHER_STEP = '      - name: Checkout\n        run: echo hi\n';
const ID_TOKEN = '    permissions:\n      id-token: write\n';
const job = (id, steps, extra = '') => `  ${id}:\n    runs-on: ubuntu-latest\n${extra}    steps:\n${steps}`;
const wf = (...jobs) => `name: x\njobs:\n${jobs.join('\n')}`;
const BAD_PUBLISH = (key = 'publish') => job(key, OTHER_STEP, ID_TOKEN);

test('the template itself satisfies the rule it publishes, and its jobs are the ones the rule selects', () => {
  assert.match(SHA, /^[0-9a-f]{40}$/);
  assert.deepEqual(check(template), []);
  assert.deepEqual(releaseJobs(parseWorkflow(template)).map((j) => j.id), ['build', 'publish']);
});

test('a job without the step is reported as missing', () => {
  const text = editJob(template, 'publish', (j) => j.replace(STEP, ''));
  assert.deepEqual(check(text), [{ job: 'publish', code: 'missing' }]);
});

// nest-queue's release.yml had it second in `build`, after "Require a version tag".
test('the step after another step is reported as not first', () => {
  const text = editJob(template, 'build', (j) => {
    const step = STEP.exec(j)[0];
    const without = j.replace(STEP, '');
    const at = without.indexOf('      - name: Checkout\n');
    return without.slice(0, at) + step + without.slice(at);
  });
  assert.deepEqual(check(text), [{ job: 'build', code: 'not-first' }]);
});

test('a publish job renamed but still holding id-token: write is caught through the id-token clause', () => {
  const renamed = template.replace('\n  publish:\n', '\n  release:\n');
  assert.deepEqual(check(renamed), [], 'renamed with the step in place: fine');
  const stripped = editJob(renamed, 'release', (j) => j.replace(STEP, ''));
  assert.deepEqual(check(stripped), [{ job: 'release', code: 'missing' }]);
});

test('a job that is neither build, publish nor holding id-token is not a release job', () => {
  const extra = `${template.trimEnd()}\n\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Lint\n        run: echo lint\n`;
  assert.deepEqual(check(extra), []);
  assert.deepEqual(releaseJobs(parseWorkflow(extra)).map((j) => j.id), ['build', 'publish']);
});

test('a tag instead of a commit, a stale commit and a wrong policy each have their own code', () => {
  const tag = template.replace(new RegExp(`@${SHA} # v\\d+\\.\\d+\\.\\d+`, 'g'), '@v2');
  assert.deepEqual(check(tag).map((p) => p.code), ['not-pinned', 'not-pinned']);
  assert.deepEqual(check(template, 'f'.repeat(40)).map((p) => p.code), ['stale-sha', 'stale-sha']);
  const other = template.replace(/egress-policy: (audit|block)/g, 'egress-policy: disabled');
  assert.deepEqual(check(other).map((p) => p.code), ['wrong-policy', 'wrong-policy']);
});

/** A publish job whose harden-runner step has exactly these `with` lines. */
const policy = (...lines) => wf(job('publish', `      - name: Harden runner\n        uses: step-security/harden-runner@${SHA}\n        with:\n${lines.map((l) => `          ${l}\n`).join('')}`, ID_TOKEN));
const WRONG = [{ job: 'publish', code: 'wrong-policy' }];

test('block passes only with a list of endpoints, audit passes, and any other value fails', () => {
  assert.deepEqual(check(policy('egress-policy: block', 'allowed-endpoints: >', '  api.github.com:443', '  registry.npmjs.org:443')), []);
  assert.deepEqual(check(policy('egress-policy: block', 'allowed-endpoints: api.github.com:443')), []);
  assert.deepEqual(check(policy('egress-policy: audit')), []);
  for (const empty of ["allowed-endpoints: ''", 'allowed-endpoints: "  "', 'allowed-endpoints:', 'allowed-endpoints: >', 'allowed-endpoints: [a.example:443]', 'allowed-endpoints: true']) {
    assert.deepEqual(check(policy('egress-policy: block', empty)), WRONG, empty);
  }
  assert.deepEqual(check(policy('egress-policy: block')), WRONG, 'no allowed-endpoints key');
  for (const value of ['disabled', 'Block', 'AUDIT', "''", 'true']) {
    assert.deepEqual(check(policy(`egress-policy: ${value}`, 'allowed-endpoints: api.github.com:443')), WRONG, value);
  }
  assert.deepEqual(check(policy('allowed-endpoints: api.github.com:443')), WRONG, 'no egress-policy key');
});

test('the publish job of the template blocks egress, and its list covers every host a publish is expected to reach', () => {
  const step = (id) => parseWorkflow(template).jobs[id].steps[0].with;
  assert.equal(step('build')['egress-policy'], 'audit', 'the hosts of a build differ per repository');
  assert.equal(step('publish')['egress-policy'], 'block');
  const allowed = step('publish')['allowed-endpoints'].trim().split(/\s+/);
  assert.deepEqual(allowed, [
    'api.github.com:443',
    'registry.npmjs.org:443',
    'fulcio.sigstore.dev:443',
    'rekor.sigstore.dev:443',
    '*.githubapp.com:443',
    '*.actions.githubusercontent.com:443',
    '*.blob.core.windows.net:443',
  ]);
  const baseline = JSON.parse(read('.github/workflow-templates/egress-baseline.json'));
  // The agent allows its own API by itself, so the list does not carry it.
  const expected = baseline.jobs.publish.hosts.filter((host) => !host.endsWith('.stepsecurity.io'));
  const covers = (entry, host) => {
    const name = entry.slice(0, -':443'.length);
    return name.startsWith('*.') ? host.endsWith(name.slice(1)) : host === name;
  };
  assert.deepEqual(expected.filter((host) => !allowed.some((entry) => covers(entry, host))), []);
});

const EGRESS = publishEgress(parseWorkflow(template));
/** `checkRelease` with the template's publish egress, the way the family check runs it. */
const checkEgress = (text) => checkRelease(parseWorkflow(text), SHA, null, EGRESS);
/** The template with the `allowed-endpoints` block of its publish job replaced by `lines`. */
const withEndpoints = (lines) =>
  editJob(template, 'publish', (j) => j.replace(/( {10}allowed-endpoints: >\n)(?: {12}[^\n]*\n)+/, `$1${lines.map((l) => `            ${l}\n`).join('')}`));
const ENDPOINTS = EGRESS['allowed-endpoints'].trim().split(/\s+/);
const DIFFERS = [{ job: 'publish', code: 'egress-differs' }];

test('a job that holds the token must block with the template publish list; the build job may still audit', () => {
  assert.equal(EGRESS['egress-policy'], 'block');
  assert.deepEqual(checkEgress(template), []);
  const audit = editJob(template, 'publish', (j) => j.replace('egress-policy: block', 'egress-policy: audit'));
  assert.deepEqual(checkEgress(audit), DIFFERS);
  assert.deepEqual(check(audit), [], 'without the template egress the old rule still accepts audit');
  const renamed = audit.replace('\n  publish:\n', '\n  release:\n');
  assert.deepEqual(checkEgress(renamed), [{ job: 'release', code: 'egress-differs' }]);
  const buildBlocks = editJob(template, 'build', (j) => j.replace('egress-policy: audit', `egress-policy: block\n          allowed-endpoints: ${ENDPOINTS[0]}`));
  assert.deepEqual(checkEgress(buildBlocks), [], 'a job without the token is not held to the publish list');
});

test('the publish list is compared as a set: a host added or dropped differs, order and layout do not', () => {
  assert.deepEqual(checkEgress(withEndpoints([...ENDPOINTS, 'evil.example:443'])), DIFFERS, 'added');
  assert.deepEqual(checkEgress(withEndpoints(ENDPOINTS.slice(1))), DIFFERS, 'dropped');
  assert.deepEqual(checkEgress(withEndpoints(ENDPOINTS.map((e) => e.replace(':443', ':80')))), DIFFERS, 'port');
  assert.deepEqual(checkEgress(withEndpoints([...ENDPOINTS].reverse())), [], 'reordered');
  assert.deepEqual(checkEgress(withEndpoints([...ENDPOINTS, ENDPOINTS[0]])), [], 'a repeated host');
  const oneLine = editJob(template, 'publish', (j) => j.replace(/allowed-endpoints: >\n(?: {12}[^\n]*\n)+/, `allowed-endpoints: '${ENDPOINTS.join(' ')}'\n`));
  assert.deepEqual(checkEgress(oneLine), [], 'one quoted line');
  const extraKey = editJob(template, 'publish', (j) => j.replace('egress-policy: block\n', 'egress-policy: block\n          disable-telemetry: true\n'));
  assert.deepEqual(checkEgress(extraKey), DIFFERS, 'any other input');
  const noList = editJob(template, 'publish', (j) => j.replace(/ {10}allowed-endpoints: >\n(?: {12}[^\n]*\n)+/, ''));
  assert.deepEqual(checkEgress(noList), [{ job: 'publish', code: 'wrong-policy' }], 'a block with no list keeps its own code');
});

test('the template egress is read only from a publish job that blocks with a list', () => {
  assert.equal(publishEgress(parseWorkflow(editJob(template, 'publish', (j) => j.replace('egress-policy: block', 'egress-policy: audit')))), null);
  assert.equal(publishEgress(parseWorkflow(template.replace('\n  publish:\n', '\n  release:\n'))), null);
  assert.equal(publishEgress(parseWorkflow(editJob(template, 'publish', (j) => j.replace(STEP, '')))), null);
});

test('the rule does not depend on any comment, not even the version comment (a parsed file has none)', () => {
  const bare = template.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n').replace(/ # v\d+\.\d+\.\d+/g, '');
  assert.doesNotMatch(bare, / # v\d/);
  assert.deepEqual(check(bare), []);
  const words = template.replace(/ # v\d+\.\d+\.\d+/g, ' # the audit step, version two, minor twenty-three');
  assert.doesNotMatch(words, / # v\d/);
  assert.deepEqual(check(words), []);
});

// The shapes below made the first, line-based parser skip a job or select the wrong one.
test('a comment at column 0 between two jobs does not hide the job after it', () => {
  assert.deepEqual(check(wf(job('build', GOOD_STEP), '# a note about the next job', BAD_PUBLISH())), [{ job: 'publish', code: 'missing' }]);
});

test('quoted job keys, in double or single quotes, are jobs like any other', () => {
  assert.deepEqual(check(wf(job('build', GOOD_STEP), BAD_PUBLISH('"publish"'))), [{ job: 'publish', code: 'missing' }]);
  assert.deepEqual(check(wf(job('build', GOOD_STEP), BAD_PUBLISH("'publish'"))), [{ job: 'publish', code: 'missing' }]);
});

test('permissions in flow style, with quoted keys or values, or write-all, hold the release', () => {
  for (const extra of [
    '    permissions: { id-token: write, contents: write }\n',
    '    permissions:\n      "id-token": write\n',
    "    permissions:\n      'id-token': 'write'\n",
    '    permissions: write-all\n',
  ]) {
    assert.deepEqual(check(wf(job('deploy', OTHER_STEP, extra))), [{ job: 'deploy', code: 'missing' }], extra);
  }
});

test('id-token: none or read, and the same words inside a step, do not make a release job', () => {
  const none = wf(job('publish', GOOD_STEP, ID_TOKEN), job('docs', OTHER_STEP, '    permissions:\n      id-token: none\n      contents: write\n'));
  assert.deepEqual(check(none), []);
  const echoed = wf(job('publish', GOOD_STEP, ID_TOKEN), job('lint', `      - run: 'echo "id-token: write"'\n`));
  assert.deepEqual(check(echoed), []);
  assert.deepEqual(releaseJobs(parseWorkflow(echoed)).map((j) => j.id), ['publish']);
});

// The adversarial shapes that a hand parser could not follow and a real parse gets for free.
test('permissions reached through a YAML alias are read', () => {
  const text = `name: x\njobs:\n  build:\n    runs-on: ubuntu-latest\n    permissions: &p\n      id-token: write\n    steps:\n${GOOD_STEP}  release:\n    runs-on: ubuntu-latest\n    permissions: *p\n    steps:\n${OTHER_STEP}`;
  assert.deepEqual(check(text), [{ job: 'release', code: 'missing' }]);
});

test('a job without permissions inherits the workflow level, and one that sets its own replaces it', () => {
  const inherits = `name: x\npermissions:\n  id-token: write\njobs:\n${job('deploy', OTHER_STEP)}`;
  assert.deepEqual(check(inherits), [{ job: 'deploy', code: 'missing' }]);
  const replaced = `name: x\npermissions:\n  id-token: write\njobs:\n${job('deploy', OTHER_STEP, '    permissions:\n      contents: read\n')}`;
  assert.deepEqual(check(replaced), [{ job: '-', code: 'no-release-jobs' }]);
});

test('a quoted uses value, or a first step written on the dash line, is the same step', () => {
  const quoted = GOOD_STEP.replace(`uses: step-security/harden-runner@${SHA}`, `uses: "step-security/harden-runner@${SHA}"`);
  const dash = `      - uses: step-security/harden-runner@${SHA}\n        with:\n          egress-policy: audit\n`;
  for (const step of [quoted, dash]) assert.deepEqual(check(wf(job('publish', step, ID_TOKEN))), []);
  const flush = `    - name: Harden runner\n      uses: step-security/harden-runner@${SHA}\n      with:\n        egress-policy: audit\n`;
  assert.deepEqual(check(`name: x\njobs:\n  publish:\n    permissions:\n      id-token: write\n    steps:\n${flush}`), []);
});

test('only the step\'s own `with` decides the policy: a decoy under env or a quoted audit', () => {
  const decoy = `      - name: Harden runner\n        uses: step-security/harden-runner@${SHA}\n        env:\n          egress-policy: audit\n        with:\n          egress-policy: block\n`;
  assert.deepEqual(check(wf(job('publish', decoy, ID_TOKEN))), [{ job: 'publish', code: 'wrong-policy' }]);
  const noWith = `      - name: Harden runner\n        uses: step-security/harden-runner@${SHA}\n`;
  assert.deepEqual(check(wf(job('publish', noWith, ID_TOKEN))), [{ job: 'publish', code: 'wrong-policy' }]);
  const quoted = GOOD_STEP.replace('egress-policy: audit', "egress-policy: 'audit' # kept");
  assert.deepEqual(check(wf(job('publish', quoted, ID_TOKEN))), []);
});

test('a step that may not run, or may fail unnoticed, is reported', () => {
  for (const line of ['        if: false\n', "        if: ${{ false }}\n", '        continue-on-error: true\n']) {
    const step = GOOD_STEP.replace('        with:\n', `${line}        with:\n`);
    assert.deepEqual(check(wf(job('publish', step, ID_TOKEN))), [{ job: 'publish', code: 'conditional' }], line);
  }
});

test('CRLF line endings, an empty step list and a file that is not YAML are handled', () => {
  assert.deepEqual(check(template.replace(/\n/g, '\r\n')), []);
  assert.deepEqual(check(wf('  publish:\n    permissions:\n      id-token: write\n    runs-on: ubuntu-latest\n')), [{ job: 'publish', code: 'no-steps' }]);
  assert.deepEqual(check('jobs: [unclosed\n  - : :'), [{ job: '-', code: 'unparseable' }]);
  assert.deepEqual(check('- just\n- a list\n'), [{ job: '-', code: 'unparseable' }]);
});

test('named jobs are checked even when no job holds id-token, and the missing id-token is reported too', () => {
  assert.deepEqual(check(wf(job('build', OTHER_STEP))), [{ job: 'build', code: 'missing' }, { job: '-', code: 'no-release-jobs' }]);
  assert.deepEqual(check(wf(job('lint', OTHER_STEP))), [{ job: '-', code: 'no-release-jobs' }]);
});

test('a file Ruby cannot parse is reported with the first line Ruby printed, one line and without control characters', () => {
  const fetch = (args) => {
    const url = args[1];
    if (url === 'repos/o/broken') return 'main\n';
    if (url === 'repos/o/broken/commits/main') return `${'d'.repeat(40)}\n`;
    if (url.startsWith('repos/o/broken/contents/')) return 'jobs: [unclosed\n  - : :\n';
    throw new Error('404');
  };
  const [result] = checkFamily(['o/broken'], SHA, fetch);
  assert.equal(result.problems[0].code, 'unparseable');
  assert.ok(result.problems[0].detail.length > 0 && !/[\n\r]/.test(result.problems[0].detail));
  assert.match(report([result], SHA), /o\/broken @ d{40}: -:unparseable \(.+\)/);
});

// The workflow files are read by the Ruby of the runner image, and 3.2 has no `Date` after `require 'yaml'`
// (that broke the first CI run): the image is named, so a newer default does not change the parser unseen.
test('the check and the tests that run the parser both name the Ubuntu image, and the Ruby snippet requires date', () => {
  assert.match(read('.github/workflows/release-family-check.yml'), /\n {4}runs-on: ubuntu-24\.04\n/);
  const guards = read('.github/workflows/repo-guards.yml');
  const job = guards.slice(guards.indexOf('  mutation-shard-scripts:'));
  assert.match(job.slice(0, job.indexOf('\n    steps:')), /runs-on: ubuntu-24\.04/);
  assert.match(read('.github/scripts/release-family/check-release.mjs'), /require 'date'/);
});

test('the adopter list parses, rejects anything that is not owner/name, and names real repositories only', () => {
  assert.deepEqual(readList('# c\n\nbymaxone/nest-auth # x\nbymaxone/nest-core\n'), ['bymaxone/nest-auth', 'bymaxone/nest-core']);
  assert.throws(() => readList('bymaxone/nest-auth\nnot a repo\n'));
  assert.throws(() => readList('bymaxone/x\n::error::y\n'));
  const repos = readList(read('.github/release-adopters.txt'));
  assert.ok(repos.length > 0);
  assert.equal(new Set(repos).size, repos.length, 'no repository twice');
});

test('the family walk reads each repository at the commit its default branch points to and prints that commit', () => {
  const calls = [];
  const fetch = (args) => {
    calls.push(args.join(' '));
    const url = args[1];
    if (url === 'repos/o/good') return 'main\n';
    if (url === 'repos/o/good/commits/main') return `${'a'.repeat(40)}\n`;
    if (url.startsWith('repos/o/good/contents/')) return template;
    if (url === 'repos/o/bad') return 'trunk\n';
    if (url === 'repos/o/bad/commits/trunk') return `${'b'.repeat(40)}\n`;
    if (url.startsWith('repos/o/bad/contents/')) return editJob(template, 'publish', (job) => job.replace(STEP, ''));
    if (url === 'repos/o/norelease') return 'main\n';
    if (url === 'repos/o/norelease/commits/main') return `${'c'.repeat(40)}\n`;
    throw new Error('404');
  };
  const results = checkFamily(['o/good', 'o/bad', 'o/norelease', 'o/gone'], SHA, fetch);
  const audit = (args) => (args[1].startsWith('repos/o/bad/contents/') ? editJob(template, 'publish', (j) => j.replace('egress-policy: block', 'egress-policy: audit')) : fetch(args));
  assert.deepEqual(checkFamily(['o/good', 'o/bad'], SHA, audit, null, EGRESS).map((r) => r.problems.map((p) => `${p.job}:${p.code}`)), [[], ['publish:egress-differs']]);
  assert.deepEqual(results.map((r) => [r.repo, r.problems.map((p) => `${p.job}:${p.code}`)]), [
    ['o/good', []],
    ['o/bad', ['publish:missing']],
    ['o/norelease', ['-:no-release-file']],
    ['o/gone', ['-:unreadable']],
  ]);
  assert.ok(calls.some((c) => c.includes(`contents/.github/workflows/release.yml?ref=${'a'.repeat(40)}`)), 'the file is read at the commit, not at the branch');
  const text = report(results, SHA);
  assert.match(text, new RegExp(`o/good @ ${'a'.repeat(40)}: ok`));
  assert.match(text, new RegExp(`o/bad @ ${'b'.repeat(40)}: publish:missing`));
  assert.match(text, /o\/gone @ -: -:unreadable/);
});

const caller = (withLines) => `jobs:\n  ci:\n    uses: bymaxone/.github/.github/workflows/node-lib-ci.yml@v1\n    with:\n${withLines}`;

const OPTED_IN = '      run-mutation: true\n      mutation-dispatch: true\n';
const fullRun = (withLines = '      inventory: enforce\n', on = 'on:\n  schedule:\n    - cron: "0 3 * * 1"\n  workflow_dispatch:\n') =>
  `${on}jobs:\n  full:\n    uses: bymaxone/.github/.github/workflows/mutation-full.yml@v1\n    with:\n${withLines}`;
const dispatchJob = (needs, condition = `needs.${needs}.outputs.mutation-full-needed == 'true'`) =>
  `\n  full:\n    needs: ${needs}\n    if: \${{ !cancelled() && ${condition} }}\n    uses: bymaxone/.github/.github/workflows/mutation-dispatch.yml@v1\n`;

test('a library that runs mutation per push and does not enforce the inventory fails the family check', () => {
  const sha = 'a'.repeat(40);
  const ci = {
    enforced: caller(`${OPTED_IN}      mutation-inventory: enforce\n`) + dispatchJob('ci'),
    absent: caller(OPTED_IN) + dispatchJob('ci'),
    warning: caller(`${OPTED_IN}      mutation-inventory: warn\n`) + dispatchJob('ci'),
    nomutation: caller('      run-mutation: false\n'),
    broken: 'jobs: [',
  };
  const calls = [];
  const fetch = (args) => {
    calls.push(args[1]);
    const [, repo, rest = ''] = /^repos\/o\/([a-z]+)\/?(.*)$/.exec(args[1]);
    if (rest === '') return 'main\n';
    if (rest === 'commits/main') return `${sha}\n`;
    if (rest.startsWith('contents/.github/workflows/release.yml')) return template;
    if (rest.startsWith('contents/.github/workflows/mutation-full.yml')) return fullRun();
    if (repo in ci) return ci[repo];
    throw new Error('404');
  };
  const names = ['enforced', 'absent', 'warning', 'nomutation', 'broken', 'noci'];
  const results = checkFamily(names.map((name) => `o/${name}`), SHA, fetch);
  assert.deepEqual(results.map((r) => [r.repo, r.problems.map((p) => `${p.job}:${p.code}`)]), [
    ['o/enforced', []],
    ['o/absent', ['ci:inventory-not-enforced']],
    ['o/warning', ['ci:inventory-not-enforced']],
    ['o/nomutation', []],
    ['o/broken', ['-:ci-unparseable']],
    ['o/noci', ['-:no-ci-file']],
  ]);
  assert.ok(calls.includes(`repos/o/absent/contents/.github/workflows/ci.yml?ref=${sha}`), 'the file is read at the commit, not at the branch');
});

test('a library that runs mutation per push and cannot dispatch the full run fails the family check', () => {
  const sha = 'a'.repeat(40);
  const enforce = '      mutation-inventory: enforce\n';
  const ci = {
    inline: caller(`      run-mutation: true\n${enforce}`),
    nojob: caller(`${OPTED_IN}${enforce}`),
    otherneeds: caller(`${OPTED_IN}${enforce}`) + dispatchJob('lint', "needs.ci.outputs.mutation-full-needed == 'true'"),
    unconditional: caller(`${OPTED_IN}${enforce}`) + dispatchJob('ci', 'true'),
  };
  const fetch = (args) => {
    const [, repo, rest = ''] = /^repos\/o\/([a-z]+)\/?(.*)$/.exec(args[1]);
    if (rest === '') return 'main\n';
    if (rest === 'commits/main') return `${sha}\n`;
    if (rest.startsWith('contents/.github/workflows/release.yml')) return template;
    if (rest.startsWith('contents/.github/workflows/mutation-full.yml')) return fullRun();
    return ci[repo];
  };
  const results = checkFamily(Object.keys(ci).map((name) => `o/${name}`), SHA, fetch);
  assert.deepEqual(results.map((r) => [r.repo, r.problems.map((p) => `${p.job}:${p.code}`)]), [
    ['o/inline', ['ci:dispatch-not-opted-in']],
    ['o/nojob', ['ci:no-dispatch-job']],
    ['o/otherneeds', ['ci:no-dispatch-job']],
    ['o/unconditional', ['ci:no-dispatch-job']],
  ]);
});

// On the dispatch path the only inventory check is the full run's, under the inputs of its own file.
test('a library whose dispatched full run checks the inventory differently fails the family check', () => {
  const sha = 'a'.repeat(40);
  const opted = caller(`${OPTED_IN}      mutation-inventory: enforce\n`) + dispatchJob('ci');
  const jest = '      mutation-inventory-jest-config: jest.unit.config.ts\n';
  const exempt = '      mutation-inventory-exempt: scripts/other.json\n';
  const named = (file) => `${opted}    with:\n      workflow: ${file}\n`;
  const withInputs = (lines) => caller(`${OPTED_IN}      mutation-inventory: enforce\n${lines}`) + dispatchJob('ci');
  const cases = {
    same: [opted, fullRun()],
    sameinputs: [withInputs(jest + exempt), fullRun('      inventory: enforce\n      inventory-jest-config: jest.unit.config.ts\n      inventory-exempt: scripts/other.json\n')],
    spelled: [opted, fullRun('      inventory: enforce\n      inventory-jest-config: jest.config.ts\n      inventory-exempt: scripts/mutation-inventory.exempt.json\n')],
    defaulted: [opted, fullRun('      shards: 2\n')],
    warning: [opted, fullRun('      inventory: warn\n')],
    nofulljob: [opted, 'jobs:\n  full:\n    runs-on: ubuntu-latest\n'],
    onewarns: [opted, `${fullRun()}  other:\n    uses: bymaxone/.github/.github/workflows/mutation-full.yml@v1\n`],
    otherjest: [withInputs(jest), fullRun()],
    otherexempt: [opted, fullRun('      inventory: enforce\n      inventory-exempt: scripts/other.json\n')],
    othernode: [opted, fullRun('      inventory: enforce\n      inventory-node-options: --experimental-vm-modules\n')],
    nofile: [opted, null],
    broken: [opted, 'jobs: ['],
    named: [named('cold.yml'), fullRun('      inventory: warn\n'), 'cold.yml'],
    path: [named('../x.yml'), fullRun()],
  };
  const calls = [];
  const fetch = (args) => {
    calls.push(args[1]);
    const [, repo, rest = ''] = /^repos\/o\/([a-z]+)\/?(.*)$/.exec(args[1]);
    if (rest === '') return 'main\n';
    if (rest === 'commits/main') return `${sha}\n`;
    if (rest.startsWith('contents/.github/workflows/release.yml')) return template;
    const [ci, full, file = 'mutation-full.yml'] = cases[repo];
    if (rest.startsWith('contents/.github/workflows/ci.yml')) return ci;
    if (full !== null && rest === `contents/.github/workflows/${file}?ref=${sha}`) return full;
    throw new Error('404');
  };
  const results = checkFamily(Object.keys(cases).map((name) => `o/${name}`), SHA, fetch);
  assert.deepEqual(results.map((r) => [r.repo, r.problems.map((p) => `${p.job}:${p.code}`)]), [
    ['o/same', []],
    ['o/sameinputs', []],
    ['o/spelled', []],
    ['o/defaulted', ['ci:full-run-inventory-not-enforced']],
    ['o/warning', ['ci:full-run-inventory-not-enforced']],
    ['o/nofulljob', ['ci:full-run-inventory-not-enforced']],
    ['o/onewarns', ['ci:full-run-inventory-not-enforced']],
    ['o/otherjest', ['ci:full-run-inventory-differs']],
    ['o/otherexempt', ['ci:full-run-inventory-differs']],
    ['o/othernode', ['ci:full-run-inventory-differs']],
    ['o/nofile', ['ci:full-run-unreadable']],
    ['o/broken', ['ci:full-run-unreadable']],
    ['o/named', ['ci:full-run-inventory-not-enforced']],
    ['o/path', ['ci:full-run-unreadable']],
  ]);
  assert.ok(!calls.some((call) => call.includes('x.yml')), 'a name that is not a plain file name is not read');
});

// A dispatch only creates a run: a file nothing can dispatch, or a job a condition can skip, leaves the
// per-push run that asked for it with no measurement at all.
test('a library whose dispatch or full run can be skipped fails the family check', () => {
  const sha = 'a'.repeat(40);
  const opted = caller(`${OPTED_IN}      mutation-inventory: enforce\n`);
  const good = opted + dispatchJob('ci');
  const job = '    uses: bymaxone/.github/.github/workflows/mutation-full.yml@v1\n    with:\n      inventory: enforce\n';
  const dispatched = (condition) => `${opted}\n  full:\n    needs: ci\n${condition}    uses: bymaxone/.github/.github/workflows/mutation-dispatch.yml@v1\n`;
  const asked = "needs.ci.outputs.mutation-full-needed == 'true'";
  const cases = {
    scalar: [good, fullRun(undefined, 'on: workflow_dispatch\n')],
    list: [good, fullRun(undefined, 'on: [schedule, workflow_dispatch]\n')],
    unquoted: [dispatched(`    if: "!cancelled() && ${asked}"\n`), fullRun()],
    scheduleonly: [good, fullRun(undefined, 'on:\n  schedule:\n    - cron: "0 3 * * 1"\n')],
    noon: [good, fullRun(undefined, '')],
    conditional: [good, `${fullRun()}    if: github.event_name == 'schedule'\n`],
    needing: [good, `${fullRun()}    needs: other\n`],
    oneconditional: [good, `${fullRun()}  other:\n    if: false\n${job}`],
    narrowed: [dispatched(`    if: \${{ !cancelled() && ${asked} && github.event_name == 'schedule' }}\n`), fullRun()],
    inverted: [dispatched("    if: ${{ !cancelled() && needs.ci.outputs.mutation-full-needed != 'true' }}\n"), fullRun()],
    cancellable: [dispatched(`    if: ${asked}\n`), fullRun()],
  };
  const fetch = (args) => {
    const [, repo, rest = ''] = /^repos\/o\/([a-z]+)\/?(.*)$/.exec(args[1]);
    if (rest === '') return 'main\n';
    if (rest === 'commits/main') return `${sha}\n`;
    if (rest.startsWith('contents/.github/workflows/release.yml')) return template;
    return rest.startsWith('contents/.github/workflows/ci.yml') ? cases[repo][0] : cases[repo][1];
  };
  const results = checkFamily(Object.keys(cases).map((name) => `o/${name}`), SHA, fetch);
  assert.deepEqual(results.map((r) => [r.repo, r.problems.map((p) => `${p.job}:${p.code}`)]), [
    ['o/scalar', []],
    ['o/list', []],
    ['o/unquoted', []],
    ['o/scheduleonly', ['ci:full-run-may-not-run']],
    ['o/noon', ['ci:full-run-may-not-run']],
    ['o/conditional', ['ci:full-run-may-not-run']],
    ['o/needing', ['ci:full-run-may-not-run']],
    ['o/oneconditional', ['ci:full-run-may-not-run']],
    ['o/narrowed', ['ci:no-dispatch-job']],
    ['o/inverted', ['ci:no-dispatch-job']],
    ['o/cancellable', ['ci:no-dispatch-job']],
  ]);
});

const TELEMETRY = telemetryRule(parseWorkflow(template));
/** `checkRelease` with the template's `GH_TELEMETRY`, the way the family check runs it. */
const checkTelemetry = (text) => checkRelease(parseWorkflow(text), SHA, null, null, TELEMETRY);
const TELEMETRY_DIFFERS = [{ job: '-', code: 'telemetry-differs' }];
const ENV_BLOCK = "env:\n  GH_TELEMETRY: 'false'\n";

test('a copy must set the template GH_TELEMETRY in its workflow-level env, and nothing else stands in for it', () => {
  assert.equal(TELEMETRY, 'false');
  assert.ok(template.includes(ENV_BLOCK), 'the fixture edits below act on the template text');
  assert.deepEqual(checkTelemetry(template), []);
  // The unquoted form reaches the runner as the same text.
  assert.deepEqual(checkTelemetry(template.replace(ENV_BLOCK, 'env:\n  GH_TELEMETRY: false\n')), []);
  const planted = {
    'no env block': template.replace(ENV_BLOCK, ''),
    'the opt-out turned off': template.replace(ENV_BLOCK, "env:\n  GH_TELEMETRY: 'true'\n"),
    'an empty value': template.replace(ENV_BLOCK, "env:\n  GH_TELEMETRY: ''\n"),
    'a misspelled key': template.replace(ENV_BLOCK, "env:\n  GH_TELEMETRY_: 'false'\n"),
    'another variable only': template.replace(ENV_BLOCK, "env:\n  CI: 'true'\n"),
    'a job-level env only': editJob(template.replace(ENV_BLOCK, ''), 'publish', (j) => j.replace('    steps:\n', "    env:\n      GH_TELEMETRY: 'false'\n    steps:\n")),
  };
  for (const [what, text] of Object.entries(planted)) assert.deepEqual(checkTelemetry(text), TELEMETRY_DIFFERS, what);
  // The workflow-level value is right; a job or a step overrides it for itself.
  const overridden = {
    'a job env with another value': [editJob(template, 'publish', (j) => j.replace('    steps:\n', "    env:\n      GH_TELEMETRY: 'true'\n    steps:\n")), 'publish'],
    'a job env set to an expression': [editJob(template, 'publish', (j) => j.replace('    steps:\n', "    env:\n      GH_TELEMETRY: ${{ vars.TELEMETRY }}\n    steps:\n")), 'publish'],
    'a step env in the build job': [editJob(template, 'build', (j) => j.replace(/(\n {6}- name: [^\n]+\n)/, "$1        env:\n          GH_TELEMETRY: 'true'\n")), 'build'],
  };
  for (const [what, [text, id]] of Object.entries(overridden)) assert.deepEqual(checkTelemetry(text), [{ job: id, code: 'telemetry-differs' }], what);
  assert.deepEqual(checkTelemetry(editJob(template, 'publish', (j) => j.replace('    steps:\n', "    env:\n      GH_TELEMETRY: 'false'\n    steps:\n"))), [], 'a job that repeats the template value is accepted');
  assert.deepEqual(check(planted['no env block']), [], 'without the rule given, a copy without the variable is still accepted');
});

test('the family check reports a repository whose release.yml lacks GH_TELEMETRY, and only that one', () => {
  const fetch = (args) => {
    const url = args[1];
    if (/^repos\/o\/(good|bare)$/.test(url)) return 'main\n';
    if (/^repos\/o\/(good|bare)\/commits\/main$/.test(url)) return `${'a'.repeat(40)}\n`;
    if (url.startsWith('repos/o/good/contents/')) return template;
    if (url.startsWith('repos/o/bare/contents/')) return template.replace(ENV_BLOCK, '');
    throw new Error('404');
  };
  const codes = checkFamily(['o/good', 'o/bare'], SHA, fetch, null, null, TELEMETRY).map((r) => r.problems.filter((p) => p.code.startsWith('telemetry')).map((p) => `${p.job}:${p.code}`));
  assert.deepEqual(codes, [[], ['-:telemetry-differs']]);
});

// The gate step of a copy that reads the tarball, with the script lines it runs.
const withGates = (lines) =>
  template.replace(/ {10}pnpm check:package\n/, lines.map((line) => `          ${line}\n`).join(''));

test('the template calls one script on the tarball, and the family check reads a ci.yml against it', () => {
  const sha = 'a'.repeat(40);
  const gated = (command) => caller(`      package-gates-command: ${command}\n`);
  const releases = {
    same: template,
    runform: withGates(['pnpm run check:package']),
    other: withGates(['pnpm check:exports', 'pnpm size']),
    inline: withGates(['node scripts/dogfood-smoke-test.mjs']),
    nostep: template.replace(/PACKAGE_TARBALL/g, 'OTHER_VARIABLE'),
  };
  const ci = {
    same: gated('pnpm check:package'),
    runform: gated('pnpm run check:package'),
    other: gated('pnpm check:package'),
    inline: gated('pnpm check:package'),
    nostep: gated('pnpm check:package'),
    chained: gated('pnpm check:exports && pnpm size'),
    unset: caller('      run-build: true\n'),
    empty: caller("      package-gates-command: ''\n"),
  };
  releases.chained = template;
  releases.unset = withGates(['pnpm size']);
  releases.empty = withGates(['pnpm size']);
  const fetch = (args) => {
    const [, repo, rest = ''] = /^repos\/o\/([a-z]+)\/?(.*)$/.exec(args[1]);
    if (rest === '') return 'main\n';
    if (rest === 'commits/main') return `${sha}\n`;
    if (rest.startsWith('contents/.github/workflows/release.yml')) return releases[repo];
    if (repo in ci) return ci[repo];
    throw new Error('404');
  };
  const names = Object.keys(ci);
  const got = checkFamily(names.map((name) => `o/${name}`), SHA, fetch).map((r) => [r.repo, r.problems.map((p) => `${p.job}:${p.code}`)]);
  assert.deepEqual(got, [
    ['o/same', []],
    ['o/runform', []],
    ['o/other', ['ci:package-gates-differs']],
    ['o/inline', ['ci:package-gates-differs']],
    ['o/nostep', ['ci:package-gates-no-release-step']],
    ['o/chained', ['ci:package-gates-not-a-script']],
    ['o/unset', []],
    ['o/empty', []],
  ]);
});
