// Guards the RuntimeError listing and the fail mode of score.mjs, and their wiring in mutation-full.yml.
// Layer: CI tooling.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveFromCaller } from './lib.mjs';
import { judgeRuntimeErrors, readExemptions, runtimeErrorsOf } from './score.mjs';

const mutant = (status, line, column, mutatorName = 'StringLiteral') => ({ status, mutatorName, location: { start: { line, column } } });
const report = {
  files: {
    'src/a.ts': { mutants: [mutant('Killed', 1, 1), mutant('RuntimeError', 4, 7), mutant('RuntimeError', 9, 2, 'BlockStatement')] },
    'src/b.ts': { mutants: [mutant('Survived', 2, 2), mutant('RuntimeError', 5, 5)] },
  },
};
const scratch = () => mkdtempSync(join(tmpdir(), 're-'));

test('runtimeErrorsOf lists every RuntimeError mutant with its place and mutator, in report order', () => {
  assert.deepEqual(runtimeErrorsOf(report), [
    { file: 'src/a.ts', line: 4, column: 7, mutator: 'StringLiteral' },
    { file: 'src/a.ts', line: 9, column: 2, mutator: 'BlockStatement' },
    { file: 'src/b.ts', line: 5, column: 5, mutator: 'StringLiteral' },
  ]);
  assert.deepEqual(runtimeErrorsOf({}), []);
});

test('an exemption names one mutant exactly; the others stay, and an exemption that matches none is reported', () => {
  const errors = runtimeErrorsOf(report);
  const exempt = [
    { file: 'src/a.ts', line: 4, column: 7, mutator: 'StringLiteral', reason: 'a' },
    { file: 'src/a.ts', line: 9, column: 2, mutator: 'StringLiteral', reason: 'wrong mutator' },
    { file: 'src/gone.ts', line: 1, column: 1, mutator: 'StringLiteral', reason: 'stale' },
  ];
  const { unexempt, unused } = judgeRuntimeErrors(errors, exempt);
  assert.deepEqual(unexempt.map((e) => `${e.file}:${e.line}`), ['src/a.ts:9', 'src/b.ts:5']);
  assert.deepEqual(unused.map((x) => x.file), ['src/a.ts', 'src/gone.ts']);
});

test('the exemption file: absent is empty only when optional, and an entry needs every field and a reason', () => {
  const dir = scratch();
  const missing = join(dir, 'none.json');
  assert.deepEqual(readExemptions(missing, true), []);
  assert.throws(() => readExemptions(missing, false), /does not exist/);
  const write = (value) => {
    const path = join(dir, 'e.json');
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  assert.throws(() => readExemptions(write({}), false), /JSON array/);
  assert.throws(() => readExemptions(write([{ file: 'a', line: 1, column: 1, mutator: 'M', reason: ' ' }]), false), /entry 0/);
  assert.throws(() => readExemptions(write([{ file: 'a', line: '1', column: 1, mutator: 'M', reason: 'r' }]), false), /entry 0/);
  assert.equal(readExemptions(write([{ file: 'a', line: 1, column: 1, mutator: 'M', reason: 'r' }]), false).length, 1);
});

// The script end to end: the metrics library is Stryker's, so it is resolved from this repository's dependencies.
function run(args) {
  const dir = scratch();
  const file = join(dir, 'merged.json');
  writeFileSync(file, JSON.stringify({ schemaVersion: '2', thresholds: { high: 80, low: 60 }, files: Object.fromEntries(Object.entries(report.files).map(([f, d]) => [f, { language: 'typescript', source: 'x', mutants: d.mutants.map((m, i) => ({ id: String(i), ...m, replacement: 'x' })) }])) }));
  const summary = join(dir, 'summary.md');
  writeFileSync(join(dir, 'c.json'), '{}');
  const done = spawnSync('node', [new URL('./score.mjs', import.meta.url).pathname, '--report', file, '--config', join(dir, 'c.json'), ...args], {
    encoding: 'utf8',
    cwd: ROOT,
    env: { ...process.env, GITHUB_STEP_SUMMARY: summary },
  });
  return { ...done, summary: (() => { try { return readFileSync(summary, 'utf8'); } catch { return ''; } })(), dir };
}
const ROOT = new URL('../../../', import.meta.url).pathname;
// CI has no package manager here: the repo-guards job unpacks the two pinned packages into the root node_modules, so
// the test never skips there. A machine without them skips, and says so.
const ready = (() => { try { resolveFromCaller('mutation-testing-metrics', ROOT); return true; } catch { return false; } })();
/** What the scoring test does: run when the library resolves; otherwise skip, unless the job says it must be there. */
export const metricsGate = (env, available) => (available ? 'run' : env.MUTATION_METRICS_REQUIRED === '1' ? 'fail' : 'skip');
const gate = metricsGate(process.env, ready);

test('where the job requires the metrics library, its absence fails instead of skipping', () => {
  assert.equal(gate === 'fail', false, 'MUTATION_METRICS_REQUIRED=1 and mutation-testing-metrics does not resolve from the repo root: the fetch step is missing or broken');
  assert.equal(metricsGate({}, false), 'skip');
  assert.equal(metricsGate({ MUTATION_METRICS_REQUIRED: '1' }, false), 'fail');
  assert.equal(metricsGate({ MUTATION_METRICS_REQUIRED: '1' }, true), 'run');
  assert.equal(metricsGate({}, true), 'run');
});

test('the repo-guards step that runs the tests requires the library, and a step fetches it first', () => {
  const text = readFileSync(new URL('../../workflows/repo-guards.yml', import.meta.url), 'utf8');
  const fetchAt = text.indexOf('- name: Fetch the mutation metrics libraries for the scoring test');
  const runAt = text.search(/- name: Run the tests\n {8}env:\n(?: {10}#.*\n)* {10}MUTATION_METRICS_REQUIRED: '1'\n {8}run: node --test/);
  assert.ok(fetchAt > 0, 'the fetch step is missing');
  assert.ok(runAt > fetchAt, "the test step must set MUTATION_METRICS_REQUIRED: '1' and come after the fetch");
});

test('the merged report: default passes and lists, enforce fails, an exempted set passes', { skip: gate === 'skip' && 'mutation-testing-metrics is not installed here' }, () => {
  const all = JSON.stringify(runtimeErrorsOf(report).map((e) => ({ ...e, reason: 'measured' })));
  const first = run([]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal((first.stdout.match(/::warning title=Mutation runtime error::/g) ?? []).length, 3);
  assert.match(first.summary, /Runtime errors \(3, 3 not exempt\)/);
  const enforced = run(['--runtime-errors', 'enforce']);
  assert.equal(enforced.status, 1);
  assert.match(enforced.stderr, /3 runtime error mutant\(s\) are not named/);
  const dir = scratch();
  writeFileSync(join(dir, 'x.json'), all);
  const exempted = run(['--runtime-errors', 'enforce', '--exempt', join(dir, 'x.json')]);
  assert.equal(exempted.status, 0, exempted.stderr);
  assert.match(exempted.summary, /3 runtime|Runtime errors \(3, 0 not exempt\)/);
  assert.equal(run(['--runtime-errors', 'bogus']).status, 1);
  const missing = run(['--runtime-errors', 'enforce', '--exempt', join(dir, 'none.json')]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /does not exist/);
  const optional = run(['--runtime-errors', 'enforce', '--exempt', join(dir, 'none.json'), '--exempt-optional', 'yes']);
  assert.match(optional.stderr, /3 runtime error mutant\(s\) are not named/);
  assert.doesNotMatch(optional.stderr, /does not exist/);
});

test('an exemption is spent by one mutant: a second sibling at the same place stays unexempt and fails enforce', () => {
  const same = { file: 'src/a.ts', line: 4, column: 7, mutator: 'StringLiteral' };
  const { unexempt, unused } = judgeRuntimeErrors([same, { ...same }], [{ ...same, reason: 'one' }]);
  assert.equal(unexempt.length, 1);
  assert.equal(unused.length, 0);
  assert.equal(judgeRuntimeErrors([same, { ...same }], [{ ...same, reason: 'a' }, { ...same, reason: 'b' }]).unexempt.length, 0);
  // An entry that no mutant is left to spend is reported as unused, not silently absorbed.
  assert.equal(judgeRuntimeErrors([same], [{ ...same, reason: 'a' }, { ...same, reason: 'b' }]).unused.length, 1);
});

test('mutation-full wires the three inputs with safe defaults, and the command goes through env and a command input', () => {
  const text = readFileSync(new URL('../../workflows/mutation-full.yml', import.meta.url), 'utf8');
  assert.match(text, /runtime-errors:\n(?:        .*\n)+?        default: warn\n/);
  assert.match(text, /runtime-errors-exempt:\n(?:        .*\n)+?        default: scripts\/mutation-runtime-errors\.exempt\.json\n/);
  assert.match(text, /post-merge-command:\n(?:        .*\n)+?        default: ''\n/);
  assert.match(text, /if: inputs\.post-merge-command != ''\n(?:.*\n){0,6}?\s+env:\n\s+MUTATION_REPORT: \$\{\{ inputs\.incremental-file \}\}\n\s+run: \$\{\{ inputs\.post-merge-command \}\}/);
  // The default must keep today's behaviour: the listing is the only change, and the step takes the mode from the input.
  assert.match(text, /RUNTIME_ERRORS: \$\{\{ inputs\.runtime-errors \}\}/);
  // With one shard no merge job runs: the two inputs that only the merge job reads must say so instead of doing nothing.
  assert.match(text, /Warn that the runtime-error gate and the post-merge command are not read with one shard\n\s+# .*\n\s+if: inputs\.runtime-errors != 'warn' \|\| inputs\.post-merge-command != ''/);
});
