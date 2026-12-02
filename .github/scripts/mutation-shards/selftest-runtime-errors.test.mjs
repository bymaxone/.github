// Runs the RuntimeError step of mutation-full-selftest.yml, as the selftest runs it, on reports that do and do not hold a
// RuntimeError of their own. The selftest executes only on the default branch, so a pull request never shows this step.
// Layer: CI tooling. The workflow is parsed by Ruby's Psych; the metrics library is resolved as score.mjs resolves it.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveFromCaller } from './lib.mjs';

const ROOT = new URL('../../../', import.meta.url).pathname;
const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const workflow = JSON.parse(
  execFileSync('ruby', ['-e', RUBY], {
    input: readFileSync(new URL('../../workflows/mutation-full-selftest.yml', import.meta.url), 'utf8'),
    encoding: 'utf8',
  }),
);
const step = Object.values(workflow.jobs)
  .flatMap((job) => job.steps ?? [])
  .find((s) => s.name?.startsWith('A RuntimeError is listed'));

const ready = (() => {
  try {
    resolveFromCaller('mutation-testing-metrics', ROOT);
    return true;
  } catch {
    return false;
  }
})();
const gate = ready ? 'run' : process.env.MUTATION_METRICS_REQUIRED === '1' ? 'fail' : 'skip';

const mutant = (id, status, line, column, mutatorName) => ({
  id: String(id),
  status,
  mutatorName,
  replacement: 'x',
  location: { start: { line, column } },
});
const file = (mutants) => ({ language: 'javascript', source: 'x', mutants });
/** A merged report shaped like the fixture's: the first file holds the mutant the step forces, the second may hold a RuntimeError of its own. */
const reportWith = (ownErrors) => ({
  schemaVersion: '2',
  thresholds: { high: 80, low: 60 },
  files: {
    'fixture/src/math.js': file([
      mutant(0, 'Killed', 3, 5, 'ArithmeticOperator'),
      mutant(1, 'Killed', 4, 5, 'ArithmeticOperator'),
    ]),
    'fixture/src/text.js': file([
      mutant(2, 'Killed', 9, 1, 'StringLiteral'),
      ...ownErrors.map(([line, column, mutator], i) => mutant(3 + i, 'RuntimeError', line, column, mutator)),
    ]),
  },
});

function runStep(report) {
  const temp = mkdtempSync(join(tmpdir(), 'st-'));
  mkdirSync(join(temp, 'sharded'));
  writeFileSync(join(temp, 'sharded', 'mutation.json'), JSON.stringify(report));
  const done = spawnSync('bash', ['-e', '-c', step.run], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, RUNNER_TEMP: temp },
  });
  return { rc: done.status, out: `${done.stdout}${done.stderr}` };
}

test('the step is found in the selftest workflow', () => {
  assert.ok(step?.run, 'the RuntimeError step is missing from mutation-full-selftest.yml');
});

test('where the job requires the metrics library, its absence fails instead of skipping', () => {
  assert.notEqual(
    gate,
    'fail',
    'MUTATION_METRICS_REQUIRED=1 and mutation-testing-metrics does not resolve from the repo root',
  );
});

for (const [label, own] of [
  ['a report with no RuntimeError of its own', []],
  [
    'a report that already holds a RuntimeError, as the fixture does (text.js, ObjectLiteral)',
    [[23, 18, 'ObjectLiteral']],
  ],
  [
    'a report that holds two RuntimeErrors at one place',
    [
      [23, 18, 'ObjectLiteral'],
      [23, 18, 'ObjectLiteral'],
    ],
  ],
]) {
  test(
    `the step passes on ${label}`,
    { skip: gate === 'skip' && 'mutation-testing-metrics is not installed here' },
    () => {
      const { rc, out } = runStep(reportWith(own));
      assert.equal(rc, 0, out);
    },
  );
}
