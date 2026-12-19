// Tests the own-shape mode of the release family check: an adopter whose release.yml is not the template's shape
// (no `build` job to take a version from) carries a step with the id `forward-only` in place of the template's
// forward-only step, and every other rule of the family check still applies to it. Needs `ruby`, like the others.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkRelease, forwardRule, OWN_FORWARD_ID, parseWorkflow, pinnedSha, publishEgress, telemetryRule } from './check-release.mjs';
import { checkFamily, main, readList, report } from './check-family.mjs';

const read = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const template = read('.github/workflow-templates/npm-release.yml');
const TEMPLATE = parseWorkflow(template);
const SHA = pinnedSha(TEMPLATE);
const FORWARD = forwardRule(TEMPLATE);
const EGRESS = publishEgress(TEMPLATE);
const TELEMETRY = telemetryRule(TEMPLATE);
const FORWARD_NAME = '      - name: Require a release that moves forward\n';
const WITH_ID = `${FORWARD_NAME}        id: ${OWN_FORWARD_ID}\n`;

const own = (text) => checkRelease(parseWorkflow(text), SHA, null, EGRESS, TELEMETRY, true);
const codes = (problems) => problems.map((p) => `${p.job}:${p.code}`);

// An own-shape publish job, small: a pinned harden-runner that blocks with the template's list, then `steps`.
const HARDEN = `      - name: Harden runner\n        uses: step-security/harden-runner@${SHA}\n        with:\n          egress-policy: block\n          allowed-endpoints: >\n${EGRESS['allowed-endpoints']
  .split(/\s+/)
  .map((h) => `            ${h}\n`)
  .join('')}`;
const PUBLISH = '      - name: Publish\n        run: npm publish "$RUNNER_TEMP/p.tgz" --provenance\n';
const GUARD = `      - name: Guard\n        id: ${OWN_FORWARD_ID}\n        run: echo ok\n`;
const wf = (steps) => `env:\n  GH_TELEMETRY: 'false'\njobs:\n  publish:\n    runs-on: ubuntu-latest\n    permissions:\n      id-token: write\n    steps:\n${HARDEN}${steps}`;

test('the template step with an id is enough, the template as it is is not, and the id is what is looked for', () => {
  assert.ok(template.includes(FORWARD_NAME), 'the edits below act on the template text');
  assert.deepEqual(own(template.replace(FORWARD_NAME, WITH_ID)), []);
  assert.deepEqual(codes(own(template)), ['publish:no-own-forward-step']);
  // The name alone does not stand in for the id, and another id does not either.
  assert.deepEqual(codes(own(template.replace(FORWARD_NAME, `${FORWARD_NAME}        id: forward\n`))), ['publish:no-own-forward-step']);
  // Without the mode, the same file is judged as before: the template's own rule, and the id changes nothing.
  assert.deepEqual(checkRelease(parseWorkflow(template.replace(FORWARD_NAME, WITH_ID).replaceAll('@bymax-one/CHANGE-ME', '@bymax-one/x')), SHA, FORWARD, EGRESS, TELEMETRY), [{ job: 'publish', code: 'forward-step-differs' }]);
});

test('a step of the adopter\'s own, with the id, ahead of the first publish, is accepted whatever it runs', () => {
  assert.deepEqual(own(wf(GUARD + PUBLISH)), []);
  assert.deepEqual(own(wf(`${GUARD}      - name: Publish\n        run: pnpm publish p.tgz\n`)), []);
  assert.deepEqual(own(wf(`${GUARD}      - name: Publish\n        run: yarn publish p.tgz\n`)), []);
  // A dry run that publishes nothing is still a step ahead of which the guard has to stand.
  assert.deepEqual(own(wf(`${GUARD}${PUBLISH}      - name: Dry\n        run: npm publish --dry-run\n`)), []);
});

test('a guard that is missing, late, conditional, or with nothing to stand before is reported', () => {
  assert.deepEqual(codes(own(wf(PUBLISH))), ['publish:no-own-forward-step']);
  assert.deepEqual(codes(own(wf(PUBLISH + GUARD))), ['publish:own-forward-step-late']);
  // The publish step carrying the id is no guard: nothing stands ahead of it, so it is reported as late.
  assert.deepEqual(codes(own(wf(`      - name: Publish\n        id: ${OWN_FORWARD_ID}\n        run: npm publish "$RUNNER_TEMP/p.tgz" --provenance\n`))), ['publish:own-forward-step-late']);
  // The first publish decides, so a dry run ahead of the guard makes it late.
  assert.deepEqual(codes(own(wf(`      - name: Dry\n        run: npm publish --dry-run\n${GUARD}${PUBLISH}`))), ['publish:own-forward-step-late']);
  assert.deepEqual(codes(own(wf(GUARD.replace('        run:', '        if: github.event_name == \'push\'\n        run:') + PUBLISH))), ['publish:own-forward-step-conditional']);
  assert.deepEqual(codes(own(wf(GUARD.replace('        run:', '        continue-on-error: true\n        run:') + PUBLISH))), ['publish:own-forward-step-conditional']);
  assert.deepEqual(codes(own(wf(GUARD))), ['publish:no-publish-step']);
  assert.deepEqual(codes(own(wf(`${GUARD}      - name: Other\n        run: echo done\n`))), ['publish:no-publish-step']);
});

test('every other rule still applies: the pin, the egress list, a conditional harden-runner and GH_TELEMETRY', () => {
  const good = wf(GUARD + PUBLISH);
  assert.deepEqual(own(good), []);
  assert.deepEqual(codes(own(good.replace('egress-policy: block', 'egress-policy: audit'))), ['publish:egress-differs']);
  assert.deepEqual(codes(own(good.replace(SHA, 'b'.repeat(40)))), ['publish:stale-sha']);
  assert.deepEqual(codes(own(good.replace(`@${SHA}\n`, `@${SHA}\n        if: always()\n`))), ['publish:conditional']);
  assert.deepEqual(codes(own(good.replace("GH_TELEMETRY: 'false'", "GH_TELEMETRY: 'true'"))), ['-:telemetry-differs']);
  assert.deepEqual(codes(own(good.replace(/^ {6}- name: Harden runner\n(?: {8}[^\n]*\n)+/m, ''))), ['publish:missing']);
});

test('each job that holds the token needs its own guard, and a job that does not hold it needs none', () => {
  const second = '  release:\n    runs-on: ubuntu-latest\n    permissions:\n      id-token: write\n    steps:\n';
  const both = `${wf(GUARD + PUBLISH)}\n${second}${HARDEN}${PUBLISH}`;
  assert.deepEqual(codes(own(both)), ['release:no-own-forward-step']);
  const plain = `${wf(GUARD + PUBLISH)}\n  gates:\n    runs-on: ubuntu-latest\n    steps:\n${PUBLISH}`;
  assert.deepEqual(own(plain), []);
});

test('the family walk applies the mode to the repositories of the own-shape list only, and says so in the report', () => {
  const named = template.replaceAll('@bymax-one/CHANGE-ME', '@bymax-one/x');
  const withId = named.replace(FORWARD_NAME, WITH_ID);
  const fetch = (args) => {
    const url = args[1];
    if (/^repos\/o\/[a-z]+$/.test(url)) return 'main\n';
    if (/^repos\/o\/[a-z]+\/commits\/main$/.test(url)) return `${'a'.repeat(40)}\n`;
    if (url.startsWith('repos/o/mine/contents/')) return withId;
    if (url.startsWith('repos/o/plain/contents/')) return named;
    throw new Error('404');
  };
  const walk = (repos, ownList) => checkFamily(repos, SHA, fetch, FORWARD, EGRESS, TELEMETRY, ownList);
  const states = (results) => results.map((r) => [r.repo, codes(r.problems)]);
  assert.deepEqual(states(walk(['o/plain', 'o/mine'], ['o/mine'])), [['o/plain', []], ['o/mine', []]]);
  // The same file, listed the other way round: the id does not satisfy the template's rule, the template lacks the id.
  assert.deepEqual(states(walk(['o/plain', 'o/mine'], ['o/plain'])), [['o/plain', ['publish:no-own-forward-step']], ['o/mine', ['publish:forward-step-differs']]]);
  assert.match(report(walk(['o/mine'], ['o/mine']), SHA), /- o\/mine \(own shape\) @ a{40}: ok/);
  assert.match(report(walk(['o/plain'], []), SHA), /- o\/plain @ a{40}: ok/);
});

test('the own-shape list parses like the other, and a repository is in one list only', () => {
  const repos = readList(read('.github/release-adopters-own-shape.txt'));
  const template = readList(read('.github/release-adopters.txt'));
  assert.equal(new Set(repos).size, repos.length, 'no repository twice');
  assert.deepEqual(repos.filter((r) => template.includes(r)), []);
  const list = fileURLPath('.github/release-adopters.txt');
  assert.throws(() => main(['--list', list, '--template', fileURLPath('.github/workflow-templates/npm-release.yml'), '--own-shape-list', list]), /both adopter lists/);
});

function fileURLPath(path) {
  return new URL(`../../../${path}`, import.meta.url).pathname;
}
