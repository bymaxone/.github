// Tests for the sharded mutation scripts. Layer: CI tooling. Run with `node --test` from the
// repository root; it uses only Node's built-ins, so no install is needed.
import assert from 'node:assert/strict';
import { matchesGlob } from 'node:path';
import test from 'node:test';
import { MUTANT_OVERHEAD_MS, assertPlan, checkShards, expandMutate, partition, planSummary, weightFunction, weightsFromReport } from './plan.mjs';
import { chooseRun } from './weights-run.mjs';
import { buildShardConfig } from './shard-config.mjs';
import { encodeMutateEntry, holdsUnsafeGlob } from './lib.mjs';
import { keepRunnerId, mergeReports } from './merge.mjs';
import { diff, index, unmatchedTestRefs } from './compare.mjs';
import { collect } from './collect.mjs';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const glob = (file, pattern) => matchesGlob(file, pattern);

const mutant = (id, status, line, extra = {}) => ({
  id,
  mutatorName: 'Mut',
  replacement: 'x',
  status,
  location: { start: { line, column: 1 }, end: { line, column: 5 } },
  ...extra,
});

test('expandMutate applies positive and negated globs in order', () => {
  const files = ['src/a.ts', 'src/a.spec.ts', 'src/b/c.ts', 'src/b/index.ts', 'docs/x.ts'];
  const set = expandMutate(['src/**/*.ts', '!src/**/*.spec.ts', '!src/**/index.ts'], files, glob);
  assert.deepEqual(set, ['src/a.ts', 'src/b/c.ts']);
});

// Stryker resolves pattern and file to absolute paths before matching, and matches without `dot`.
test('expandMutate reads a ./-prefixed pattern and a ./-prefixed negation as Stryker does', () => {
  const files = ['src/a.ts', 'src/a.spec.ts', 'src/.hidden.ts'];
  assert.deepEqual(expandMutate(['./src/**/*.ts'], files, glob), ['src/a.spec.ts', 'src/a.ts']);
  assert.deepEqual(expandMutate(['src/**/*.ts', '!./src/**/*.spec.ts'], files, glob), ['src/a.ts']);
});

test('expandMutate refuses a line-range pattern it cannot split', () => {
  assert.throws(() => expandMutate(['src/a.ts:1-10'], ['src/a.ts'], glob), /line range/);
});

// A report without durations (an older Stryker, or a reporter that leaves them out) is weighed by the
// number of mutants that cost a test run, as before.
test('weightsFromReport counts only mutants that cost a test run when the report has no durations', () => {
  const report = {
    files: {
      'a.ts': {
        mutants: [mutant('0', 'Killed', 1), mutant('1', 'CompileError', 2), mutant('2', 'Ignored', 3), mutant('3', 'Timeout', 4)],
      },
    },
  };
  const { source, weights } = weightsFromReport(report);
  assert.equal(source, 'count');
  assert.equal(weights.get('a.ts'), 2);
});

// The time a mutant took is what the runner paid for it. Killed, Survived, Timeout (capped at the
// timeout) and RuntimeError ran tests; NoCoverage, CompileError and Ignored did not, so whatever
// duration they carry is not counted. Every mutant but an Ignored one also pays the fixed overhead.
test('weightsFromReport sums the duration of the mutants that ran tests, Timeout included', () => {
  const timed = (id, status, duration) => ({ ...mutant(id, status, 1), duration });
  const report = {
    files: {
      'a.ts': {
        mutants: [
          timed('0', 'Killed', 100),
          timed('1', 'Survived', 200),
          timed('2', 'Timeout', 2000),
          timed('3', 'RuntimeError', 40),
          timed('4', 'NoCoverage', 9000),
          timed('5', 'CompileError', 9000),
          timed('6', 'Ignored', 9000),
        ],
      },
    },
  };
  const { source, weights } = weightsFromReport(report);
  assert.equal(source, 'duration');
  assert.equal(weights.get('a.ts'), 2340 + 6 * MUTANT_OVERHEAD_MS, 'six mutants are not Ignored');
});

// A reused (incremental) mutant keeps the duration of the run that measured it, or none. The rule is
// to use what is present, and to leave a file with none out, so the planner gives it the median.
test('weightsFromReport uses the durations present and leaves out a file that has none', () => {
  const timed = (id, status, duration) => ({ ...mutant(id, status, 1), duration });
  const report = {
    files: {
      'a.ts': { mutants: [timed('0', 'Killed', 100), mutant('1', 'Killed', 2)] },
      'b.ts': { mutants: [mutant('0', 'Killed', 1), mutant('1', 'Survived', 2)] },
      'c.ts': { mutants: [timed('0', 'Ignored', 500)] },
    },
  };
  const { source, weights } = weightsFromReport(report);
  assert.equal(source, 'duration');
  assert.equal(weights.get('a.ts'), 100 + 2 * MUTANT_OVERHEAD_MS, 'the duration that is there, and both mutants pay the overhead');
  assert.equal(weights.has('b.ts'), false, 'no duration: the median rule applies');
  assert.equal(weights.has('c.ts'), false, 'a duration on a mutant that ran no test is not a weight');
});

// Stryker 9 writes no `duration`, but it writes `testsCompleted`: how many test executions each mutant
// cost. That is the next best weight, ahead of the plain count of mutants.
const executed = (id, status, testsCompleted) => mutant(id, status, 1, testsCompleted === undefined ? {} : { testsCompleted });

test('weightsFromReport weighs by test executions when there are no durations and says so', () => {
  const report = {
    files: {
      'busy.ts': { mutants: [executed('0', 'Killed', 400), executed('1', 'Survived', 100), executed('2', 'NoCoverage')] },
      'quiet.ts': { mutants: [executed('0', 'Killed', 3), executed('1', 'Killed', 2), executed('2', 'Killed', 1)] },
    },
  };
  const { source, weights } = weightsFromReport(report);
  assert.equal(source, 'tests');
  assert.equal(weights.get('busy.ts'), 500);
  assert.equal(weights.get('quiet.ts'), 6, 'the file with more mutants is not the heavier one');
});

test('weightsFromReport keeps durations when they exist, whatever else the report carries', () => {
  const report = {
    files: { 'a.ts': { mutants: [{ ...executed('0', 'Killed', 9000), duration: 40 }] }, 'b.ts': { mutants: [executed('0', 'Killed', 1)] } },
  };
  const { source, weights } = weightsFromReport(report);
  assert.equal(source, 'duration');
  assert.deepEqual([...weights], [['a.ts', 40 + MUTANT_OVERHEAD_MS]], 'only the file with a duration is weighed, the other takes the median');
});

// Measured on nest-ai-tokens: twelve shards of equal summed duration took 1h27 to over 5h50, because wall
// time also pays the checker and the runner for every mutant, a CompileError one included.
test('weightsFromReport weighs a file of many cheap mutants above a file of one slow mutant of the same duration', () => {
  const timed = (id, status, duration) => ({ ...mutant(id, status, 1), duration });
  const many = Array.from({ length: 50 }, (_, i) => timed(String(i), i % 2 ? 'CompileError' : 'Killed', i % 2 ? 0 : 40));
  const report = { files: { 'many.ts': { mutants: many }, 'slow.ts': { mutants: [timed('0', 'Killed', 1000)] } } };
  const { weights } = weightsFromReport(report);
  assert.ok(weights.get('many.ts') > weights.get('slow.ts'), 'same 1000 ms of tests, fifty mutants against one');
  assert.equal(weights.get('many.ts') - weights.get('slow.ts'), 49 * MUTANT_OVERHEAD_MS);
});

test('weightsFromReport charges nothing for an Ignored mutant', () => {
  const timed = (id, status) => ({ ...mutant(id, status, 1), duration: 10 });
  const report = { files: { 'a.ts': { mutants: [timed('0', 'Killed'), timed('1', 'Ignored'), timed('2', 'Ignored')] } } };
  assert.equal(weightsFromReport(report).weights.get('a.ts'), 10 + MUTANT_OVERHEAD_MS);
});

test('weightsFromReport counts when neither durations nor test executions are in the report', () => {
  const report = { files: { 'a.ts': { mutants: [executed('0', 'Killed'), executed('1', 'Survived'), executed('2', 'NoCoverage')] } } };
  const { source, weights } = weightsFromReport(report);
  assert.equal(source, 'count');
  assert.equal(weights.get('a.ts'), 3);
});

test('weightsFromReport, tests mode, edge: a file whose sum is zero is left out, not weighed as free', () => {
  const report = {
    files: {
      'busy.ts': { mutants: [executed('0', 'Killed', 50)] },
      'uncovered.ts': { mutants: [executed('0', 'NoCoverage'), executed('1', 'CompileError')] },
      'zeros.ts': { mutants: [executed('0', 'Killed', 0)] },
    },
  };
  const { source, weights } = weightsFromReport(report);
  assert.equal(source, 'tests');
  assert.deepEqual([...weights], [['busy.ts', 50]]);
});

test('weightsFromReport, tests mode, edge: only some mutants carry the number, so the values present are used', () => {
  const report = {
    files: {
      'part.ts': { mutants: [executed('0', 'Killed', 30), executed('1', 'Killed'), executed('2', 'Survived', 20)] },
      'none.ts': { mutants: [executed('0', 'Killed'), executed('1', 'Killed')] },
    },
  };
  const { source, weights } = weightsFromReport(report);
  assert.equal(source, 'tests');
  assert.equal(weights.get('part.ts'), 50, 'the mutant without the number adds nothing');
  assert.equal(weights.has('none.ts'), false, 'a file with no number at all is left out');
});

// A file the report does not weigh (left out, or absent from it) takes the median of the weights the
// report has, so a cluster of them spreads across the shards instead of piling into one at weight zero.
test('weightFunction gives an unweighed file the median, and the cluster of them is spread across shards', () => {
  const weights = new Map([['a.ts', 10], ['b.ts', 20], ['c.ts', 30]]);
  const weightOf = weightFunction(weights, () => 999);
  assert.equal(weightOf('a.ts'), 10);
  assert.equal(weightOf('zero.ts'), 20, 'the median of 10, 20, 30');
  assert.equal(weightFunction(null, () => 7)('x.ts'), 7, 'with no report the size is the weight');
  const files = ['a.ts', 'b.ts', 'c.ts', 'u1.ts', 'u2.ts', 'u3.ts', 'u4.ts'];
  const slices = partition(files, weightOf, 2);
  const unknownPerShard = slices.map((s) => s.files.filter((f) => f.startsWith('u')).length);
  assert.deepEqual(unknownPerShard.sort(), [2, 2], 'four unknown files, two to each shard');
});

// The real report: nest-logger's 1.4.19 cold run (Stryker 9.6.1, no durations). Per file the fixture keeps
// what the planner reads: the mutants that cost a test run or had no coverage, those that ran tests, and
// the sum of their `testsCompleted`. One file carries 26.8% of all test executions, which is the floor.
test('on logger\'s real report four shards balanced by tests share the executions, where the mutant count does not', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/logger-1.4.19-weights.json', import.meta.url), 'utf8')).files;
  const reportOf = (withTests) => ({
    files: Object.fromEntries(
      Object.entries(fixture).map(([file, [tested, ran, sum]]) => [
        file,
        {
          mutants: [
            ...Array.from({ length: ran }, (_, i) => executed(String(i), 'Killed', withTests ? (i === 0 ? sum : 0) : undefined)),
            ...Array.from({ length: tested - ran }, (_, i) => executed(`n${i}`, 'NoCoverage')),
          ],
        },
      ]),
    ),
  });
  const total = Object.values(fixture).reduce((n, [, , sum]) => n + sum, 0);
  const heaviestShare = (withTests) => {
    const { source, weights } = weightsFromReport(reportOf(withTests));
    const slices = partition(Object.keys(fixture), weightFunction(weights, () => 1), 4);
    const shares = slices.map((s) => s.files.reduce((n, f) => n + fixture[f][2], 0) / total);
    return { source, share: Math.max(...shares) };
  };
  const byCount = heaviestShare(false);
  const byTests = heaviestShare(true);
  assert.equal(byCount.source, 'count');
  assert.equal(byTests.source, 'tests');
  assert.ok(byCount.share > 0.4 && byCount.share < 0.45, `by count the heaviest shard holds ${byCount.share}`);
  assert.ok(byTests.share > 0.267 && byTests.share < 0.27, `by tests the heaviest shard holds ${byTests.share}, the floor is 0.268`);
});

test('planSummary names the weight source and prints the predicted weight of every shard', () => {
  const slices = [{ index: 1, weight: 6593000, files: ['a'] }, { index: 2, weight: 5536400, files: ['b'] }];
  const lines = planSummary('duration', 2, slices);
  assert.deepEqual(lines, [
    'shard 1: 1 files, weight 6593000',
    'shard 2: 1 files, weight 5536400',
    'weight source: duration (ms); 2 files, total weight 12129400',
    'predicted shard weights (ms): 6593000 / 5536400',
  ]);
  assert.match(planSummary('size', 2, slices).join('\n'), /weight source: size \(bytes\)/);
  assert.match(planSummary('count', 2, slices).join('\n'), /weight source: count \(mutants\)/);
  assert.match(planSummary('tests', 2, slices).join('\n'), /weight source: tests \(test executions\)/);
});

test('partition gives every file to exactly one shard, balanced, and the same answer twice', () => {
  const weights = { a: 50, b: 30, c: 30, d: 20, e: 10, f: 10 };
  const files = Object.keys(weights);
  const first = partition(files, (f) => weights[f], 2);
  const second = partition([...files].reverse(), (f) => weights[f], 2);
  assert.deepEqual(first, second);
  assertPlan(files, first);
  assert.equal(first[0].weight + first[1].weight, 150);
  assert.ok(Math.abs(first[0].weight - first[1].weight) <= 10);
});

test('assertPlan rejects a duplicate, a gap and an empty shard', () => {
  const dup = [{ index: 1, files: ['a', 'b'] }, { index: 2, files: ['b'] }];
  assert.throws(() => assertPlan(['a', 'b'], dup), /shards 1 and 2/);
  const gap = [{ index: 1, files: ['a'] }, { index: 2, files: ['c'] }];
  assert.throws(() => assertPlan(['a', 'b', 'c'], gap), /missing b/);
  const empty = [{ index: 1, files: ['a'] }, { index: 2, files: [] }];
  assert.throws(() => assertPlan(['a'], empty), /fewer files than shards/);
});

test('buildShardConfig removes only the break threshold and keeps the rest of the caller config', () => {
  const base = {
    testRunner: 'jest',
    mutate: ['src/**/*.ts'],
    thresholds: { high: 90, low: 80, break: 100 },
    concurrency: 4,
    reporters: ['progress', 'html'],
  };
  const config = buildShardConfig(base, { files: ['src/a.ts'] }, 2, 2);
  assert.deepEqual(config.mutate, ['src/a.ts']);
  assert.deepEqual(config.thresholds, { high: 90, low: 80 });
  assert.equal(config.concurrency, 2);
  assert.equal(config.testRunner, 'jest');
  assert.equal(config.incrementalFile, 'reports/stryker-shard-2.json');
  assert.equal(config.jsonReporter.fileName, 'reports/mutation/shard-2.json');
  assert.deepEqual(config.reporters, ['json', 'clear-text', 'progress-append-only']);
  assert.equal(config.force, true);
  assert.deepEqual(base.thresholds, { high: 90, low: 80, break: 100 }, 'the caller config is not mutated');
  assert.equal(buildShardConfig(base, { files: [] }, 1, 0).concurrency, 4, '0 keeps the caller value');
});

test('a warm shard config drops `force` and keeps everything else a cold one sets', () => {
  const base = { testRunner: 'jest', force: true, thresholds: { break: 100 } };
  const cold = buildShardConfig(base, { files: ['src/a.ts'] }, 1, 0);
  const warm = buildShardConfig(base, { files: ['src/a.ts'] }, 1, 0, true);
  assert.equal(cold.force, true);
  assert.equal('force' in warm, false, 'a caller `force` must not survive: it would make the run cold');
  assert.equal(warm.incremental, true);
  assert.equal(warm.incrementalFile, cold.incrementalFile);
  assert.deepEqual({ ...warm, force: undefined }, { ...cold, force: undefined });
});

// Two shards that number their tests and mutants from 0, run the same spec, and cover it
// differently: the ids collide, and only the names tell the tests apart.
function shardReports() {
  const spec = (tests) => ({ tests });
  const t = (id, name, line) => ({ id, name, location: { start: { line, column: 1 } } });
  const one = {
    schemaVersion: '1.0',
    config: { mutate: ['a.ts'], concurrency: 2, testRunner: 'jest' },
    files: { 'a.ts': { language: 'typescript', source: 'a', mutants: [mutant('0', 'Killed', 1, { coveredBy: ['0', '1'], killedBy: ['1'] })] } },
    testFiles: { 'x.spec.ts': spec([t('0', 'first', 1), t('1', 'second', 2)]) },
  };
  const two = {
    schemaVersion: '1.0',
    config: { mutate: ['b.ts'], concurrency: 2, testRunner: 'jest' },
    files: { 'b.ts': { language: 'typescript', source: 'b', mutants: [mutant('0', 'Killed', 1, { coveredBy: ['0'], killedBy: ['0'] })] } },
    // Same spec, but this shard listed its tests in another order, and only ran two of three.
    testFiles: { 'x.spec.ts': spec([t('0', 'second', 2), t('1', 'third', 3)]), 'y.spec.ts': spec([t('2', 'only-y', 1)]) },
  };
  const plan = { shards: [{ index: 1, files: ['a.ts'] }, { index: 2, files: ['b.ts'] }] };
  return { one, two, plan };
}

test('mergeReports renumbers so that colliding ids still point at the same tests', () => {
  const { one, two, plan } = shardReports();
  const base = { mutate: ['a.ts', 'b.ts'], concurrency: 4, thresholds: { break: 100 } };
  const merged = mergeReports([one, two], plan, base);
  const names = new Map();
  for (const [spec, data] of Object.entries(merged.testFiles)) for (const t of data.tests) names.set(t.id, `${spec}::${t.name}`);
  const ids = [...names.keys()];
  assert.equal(new Set(ids).size, ids.length, 'test ids are unique');
  assert.equal(names.size, 4, 'second is one test, however many shards ran it');
  const [a, b] = [merged.files['a.ts'].mutants[0], merged.files['b.ts'].mutants[0]];
  assert.notEqual(a.id, b.id);
  assert.deepEqual(a.killedBy.map((i) => names.get(i)), ['x.spec.ts::second']);
  assert.deepEqual(b.killedBy.map((i) => names.get(i)), ['x.spec.ts::second']);
  assert.deepEqual(a.coveredBy.map((i) => names.get(i)).sort(), ['x.spec.ts::first', 'x.spec.ts::second']);
});

test('mergeReports puts the caller options back and drops the per-shard ones', () => {
  const { one, two, plan } = shardReports();
  one.config.incrementalFile = 'reports/stryker-shard-1.json';
  const merged = mergeReports([one, two], plan, { mutate: ['a.ts', 'b.ts'], concurrency: 4, thresholds: { break: 100 } });
  assert.deepEqual(merged.config.mutate, ['a.ts', 'b.ts']);
  assert.equal(merged.config.concurrency, 4);
  assert.ok(!('incrementalFile' in merged.config));
  assert.deepEqual(merged.thresholds, { break: 100 });
});

test('mergeReports refuses a file outside the shard slice, a file twice, and a dangling test id', () => {
  const { one, two, plan } = shardReports();
  const stray = structuredClone(two);
  stray.files['a.ts'] = structuredClone(one.files['a.ts']);
  assert.throws(() => mergeReports([one, stray], plan, {}), /not in its slice/);
  const both = { shards: [{ index: 1, files: ['a.ts'] }, { index: 2, files: ['a.ts', 'b.ts'] }] };
  const twice = structuredClone(two);
  twice.files['a.ts'] = structuredClone(one.files['a.ts']);
  assert.throws(() => mergeReports([one, twice], both, {}), /reported by shards 1 and 2/);
  const dangling = structuredClone(one);
  dangling.files['a.ts'].mutants[0].killedBy = ['99'];
  assert.throws(() => mergeReports([dangling, two], plan, {}), /refers to test 99/);
});

// Jest formats an `it.each` title per row, but Stryker's jest runner may record the unformatted
// title (`%s` still in it) as the id of the test that killed a mutant. The id then names no
// listed test, and the merge must attribute it to every row of that title instead of refusing.
test('mergeReports maps an unformatted it.each title to every formatted row of it', () => {
  const { one, two, plan } = shardReports();
  const spec = (tests) => ({ tests });
  const t = (id, name, line) => ({ id, name, location: { start: { line, column: 1 } } });
  const title = 'suite refuses the header %s';
  one.testFiles['x.spec.ts'] = spec([t('0', 'suite refuses the header cookie', 5), t('1', 'suite refuses the header host', 5), t('2', 'suite refuses the header-less case', 9)]);
  one.files['a.ts'].mutants[0].killedBy = [title];
  one.files['a.ts'].mutants[0].coveredBy = ['0', '1'];
  const merged = mergeReports([one, two], plan, { mutate: ['a.ts', 'b.ts'] });
  const names = new Map();
  for (const data of Object.values(merged.testFiles)) for (const x of data.tests) names.set(x.id, x.name);
  assert.deepEqual(merged.files['a.ts'].mutants[0].killedBy.map((i) => names.get(i)).sort(), ['suite refuses the header cookie', 'suite refuses the header host']);
});

// Jest formats `%#` and `%$` as the row index and `%%` as a literal percent sign, so those
// placeholders stand for digits and for one `%`, not for any text.
test('mergeReports reads %# as a row number and %% as a percent sign when it matches a title', () => {
  const { one, two, plan } = shardReports();
  const spec = (tests) => ({ tests });
  const t = (id, name, line) => ({ id, name, location: { start: { line, column: 1 } } });
  one.testFiles['x.spec.ts'] = spec([t('0', 'row 0', 5), t('1', 'row 12', 5), t('2', 'row banana', 5), t('3', 'rate 5%', 7), t('4', 'rate 5 percent', 7)]);
  const names = (merged, ids) => {
    const all = new Map();
    for (const data of Object.values(merged.testFiles)) for (const x of data.tests) all.set(x.id, x.name);
    return ids.map((i) => all.get(i)).sort();
  };
  one.files['a.ts'].mutants[0].killedBy = ['row %#'];
  one.files['a.ts'].mutants[0].coveredBy = ['0'];
  let merged = mergeReports([one, two], plan, {});
  assert.deepEqual(names(merged, merged.files['a.ts'].mutants[0].killedBy), ['row 0', 'row 12']);
  one.files['a.ts'].mutants[0].killedBy = ['rate 5%%'];
  merged = mergeReports([one, two], plan, {});
  assert.deepEqual(names(merged, merged.files['a.ts'].mutants[0].killedBy), ['rate 5%']);
});

// A symbol row: Jest titles the test `Symbol(description)`, the runner records the id with `Symbol()`.
// The first title is the one nest-core's sharded run failed on.
test('mergeReports maps a title with a symbol printed without its description to the rows that equal it', () => {
  const { one, two, plan } = shardReports();
  const t = (id, name, line) => ({ id, name, location: { start: { line, column: 1 } } });
  const title = 'core DI tokens exposes Symbol() under its own registry key';
  one.testFiles['x.spec.ts'] = {
    tests: [
      t('0', 'core DI tokens exposes Symbol(@scope/lib:core-options) under its own registry key', 35),
      t('1', 'core DI tokens exposes Symbol(@scope/lib:timing-sink) under its own registry key', 35),
      t('2', 'core DI tokens resolves Symbol(@scope/lib:timing-sink) through the global symbol registry', 42),
      t('3', 'core DI tokens namespaces every registry key with the package name', 52),
    ],
  };
  one.files['a.ts'].mutants[0].killedBy = [title];
  one.files['a.ts'].mutants[0].coveredBy = ['3'];
  const merged = mergeReports([one, two], plan, {});
  const names = new Map();
  for (const data of Object.values(merged.testFiles)) for (const x of data.tests) names.set(x.id, x.name);
  assert.deepEqual(merged.files['a.ts'].mutants[0].killedBy.map((i) => names.get(i)).sort(), [
    'core DI tokens exposes Symbol(@scope/lib:core-options) under its own registry key',
    'core DI tokens exposes Symbol(@scope/lib:timing-sink) under its own registry key',
  ]);
});

test('mergeReports still refuses a symbol title when no listed test equals it, only a similar one does', () => {
  const { one, two, plan } = shardReports();
  one.testFiles['x.spec.ts'] = {
    tests: [
      { id: '0', name: 'core DI tokens exposes Symbol(@scope/lib:core-options) under its own registry key' },
      { id: '1', name: 'another suite does another thing' },
    ],
  };
  one.files['a.ts'].mutants[0].killedBy = ['core DI tokens exposes Symbol() under its own registry keys'];
  assert.throws(() => mergeReports([one, two], plan, {}), /refers to test core DI tokens exposes Symbol\(\) under its own registry keys/);
  one.files['a.ts'].mutants[0].killedBy = ['core DI tokens exposes Symbol() under its own registry key', 'core DI tokens resolves Symbol() under its own registry key'];
  assert.throws(() => mergeReports([one, two], plan, {}), /refers to test core DI tokens resolves Symbol\(\)/);
});

test('the refusal of an id no listed test matches says that a title built from a mutated value changes under mutation', () => {
  const { one, two, plan } = shardReports();
  one.files['a.ts'].mutants[0].killedBy = ['suite exposes the exact literal ""'];
  assert.throws(() => mergeReports([one, two], plan, {}), /do not list\. A test title may interpolate a value that a mutant changes/);
});

// Vitest records a killer as `<spec file>#<full name>` with the mutated value already in the name, so no listed test
// carries that id; Stryker writes the same id into its own unsharded report. The merge keeps it as written.
test('mergeReports keeps a Vitest killer id that no listed test carries, as written', () => {
  const { one, two, plan } = shardReports();
  const id = 'src/routeMetadata.test.ts#every route > describes  as the rule says';
  one.testFiles['src/routeMetadata.test.ts'] = { tests: [{ id: '5', name: 'every route > describes the rule', location: { start: { line: 3, column: 1 } } }] };
  one.files['a.ts'].mutants[0].killedBy = [id];
  const merged = mergeReports([one, two], plan, {});
  assert.deepEqual(merged.files['a.ts'].mutants[0].killedBy, [id]);
});

test('mergeReports keeps a Vitest killer id beside a listed one, and still maps a Jest it.each title to its rows', () => {
  const { one, two, plan } = shardReports();
  const t = (id, name, line) => ({ id, name, location: { start: { line, column: 1 } } });
  one.testFiles['x.spec.ts'] = { tests: [t('0', 'suite refuses the header cookie', 5), t('1', 'suite refuses the header host', 5)] };
  const id = 'src/x.test.ts#suite > refuses the header ';
  one.testFiles['src/x.test.ts'] = { tests: [t('7', 'suite > refuses the header cookie', 9)] };
  one.files['a.ts'].mutants[0].killedBy = ['suite refuses the header %s', id];
  const merged = mergeReports([one, two], plan, {});
  const names = new Map();
  for (const data of Object.values(merged.testFiles)) for (const x of data.tests) names.set(x.id, x.name);
  const killers = merged.files['a.ts'].mutants[0].killedBy;
  assert.ok(killers.includes(id));
  assert.deepEqual(killers.filter((k) => k !== id).map((k) => names.get(k)).sort(), ['suite refuses the header cookie', 'suite refuses the header host']);
});

test('a Vitest killer id is kept only for a killer: an unlisted covering id in that form is still refused', () => {
  const { one, two, plan } = shardReports();
  one.files['a.ts'].mutants[0].coveredBy = ['src/a.test.ts#nothing lists this'];
  assert.throws(() => mergeReports([one, two], plan, {}), /refers to test src\/a\.test\.ts#nothing lists this/);
});

test('an id that does not have the Vitest form is refused as before, so a typo in a title does not pass', () => {
  const { one, two, plan } = shardReports();
  one.files['a.ts'].mutants[0].killedBy = ['a.test.ts nothing lists this'];
  assert.throws(() => mergeReports([one, two], plan, {}), /refers to test a\.test\.ts nothing lists this/);
  one.files['a.ts'].mutants[0].killedBy = ['#no file part'];
  assert.throws(() => mergeReports([one, two], plan, {}), /refers to test #no file part/);
});

test('keepRunnerId keeps an id only when the part before the # is a test file its shard lists', () => {
  const files = new Set(['src/a.test.ts']);
  assert.equal(keepRunnerId('src/a.test.ts#name', files), 'src/a.test.ts#name');
  assert.equal(keepRunnerId('src/a.test.ts#a > b # c', files), 'src/a.test.ts#a > b # c');
  assert.equal(keepRunnerId('src/other.test.ts#name', files), undefined);
  assert.equal(keepRunnerId('plain title', files), undefined);
});

// A Jest title may contain `x.ts#` (a test about a file reference): it matches the Vitest form but names no test file.
test('a Jest killer title that contains `x.ts#` is refused, because no listed test file stands before the #', () => {
  const { one, two, plan } = shardReports();
  one.files['a.ts'].mutants[0].killedBy = ['links to docs/x.ts#anchor in the output'];
  assert.throws(() => mergeReports([one, two], plan, {}), /refers to test links to docs\/x\.ts#anchor in the output/);
});

test('a Vitest killer id whose file the shard does not list is refused', () => {
  const { one, two, plan } = shardReports();
  one.files['a.ts'].mutants[0].killedBy = ['src/unlisted.test.ts#name'];
  assert.throws(() => mergeReports([one, two], plan, {}), /refers to test src\/unlisted\.test\.ts#name/);
});

test('mergeReports still refuses an unformatted title that no listed test matches', () => {
  const { one, two, plan } = shardReports();
  one.files['a.ts'].mutants[0].killedBy = ['nothing refuses the header %s'];
  assert.throws(() => mergeReports([one, two], plan, {}), /refers to test nothing refuses the header %s/);
});

// A merged report keeps the runner's `projectRoot`, which need not be where the unit suite runs
// now. The inventory resolves Jest's absolute spec paths against the checkout it runs in.
test('the inventory reads spec paths against the checkout, not a stale report projectRoot', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'inventory-')));
  try {
    const report = { projectRoot: '/home/runner/work/lib/lib', testFiles: { 'src/a.spec.ts': { tests: [{ id: '0', name: 'a does it' }] } } };
    const jest = { testResults: [{ name: join(dir, 'src/a.spec.ts'), assertionResults: [{ ancestorTitles: ['a'], title: 'does it', status: 'passed' }] }] };
    writeFileSync(join(dir, 'report.json'), JSON.stringify(report));
    writeFileSync(join(dir, 'jest.json'), JSON.stringify(jest));
    const script = join(import.meta.dirname, '../../actions/mutation-inventory/check-mutation-inventory.mjs');
    const run = spawnSync(process.execPath, [script, join(dir, 'report.json'), join(dir, 'jest.json')], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /all 1 unit tests ran/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A failing check exits 1 with its whole listing: the heading, the bounded lines and the count left out.
test('the inventory fails with the whole listing when unit tests did not run', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'inventory-')));
  try {
    const names = Array.from({ length: 25 }, (_, i) => `test ${String(i).padStart(2, '0')}`);
    const report = { projectRoot: dir, testFiles: { 'src/a.spec.ts': { tests: [{ id: '0', name: 'a test 00' }] } } };
    const jest = {
      testResults: [{ name: join(dir, 'src/a.spec.ts'), assertionResults: names.map((title) => ({ ancestorTitles: ['a'], title, status: 'passed' })) }],
    };
    writeFileSync(join(dir, 'report.json'), JSON.stringify(report));
    writeFileSync(join(dir, 'jest.json'), JSON.stringify(jest));
    const script = join(import.meta.dirname, '../../actions/mutation-inventory/check-mutation-inventory.mjs');
    const run = spawnSync(process.execPath, [script, join(dir, 'report.json'), join(dir, 'jest.json')], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /^check-mutation-inventory: 24 of 25 unit tests did not run in the mutation run:\n/);
    assert.equal(run.stderr.split('\n').filter((line) => line.startsWith('  src/a.spec.ts › ')).length, 20);
    assert.match(run.stderr, /\n {2}and 4 more\n$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A report whose projectRoot is a package inside the checkout keeps its spec paths relative to
// that package, and the checkout also holds those specs, so "holds the specs" cannot decide.
test('the inventory keeps a projectRoot that is a package inside the checkout', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'inventory-')));
  try {
    const report = { projectRoot: join(dir, 'pkg'), testFiles: { 'src/a.spec.ts': { tests: [{ id: '0', name: 'a does it' }] } } };
    const jest = { testResults: [{ name: join(dir, 'pkg/src/a.spec.ts'), assertionResults: [{ ancestorTitles: ['a'], title: 'does it', status: 'passed' }] }] };
    writeFileSync(join(dir, 'report.json'), JSON.stringify(report));
    writeFileSync(join(dir, 'jest.json'), JSON.stringify(jest));
    const script = join(import.meta.dirname, '../../actions/mutation-inventory/check-mutation-inventory.mjs');
    const run = spawnSync(process.execPath, [script, join(dir, 'report.json'), join(dir, 'jest.json')], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /all 1 unit tests ran/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compare reports a status change and treats a Killed/Timeout flip apart', () => {
  const a = { files: { 'f.ts': { mutants: [mutant('0', 'Killed', 1), mutant('1', 'Killed', 2), mutant('2', 'Survived', 3)] } } };
  const b = { files: { 'f.ts': { mutants: [mutant('9', 'Timeout', 1), mutant('8', 'Survived', 2), mutant('7', 'Survived', 3)] } } };
  const d = diff(index(a), index(b));
  assert.equal(d.flips.length, 1);
  assert.equal(d.changed.length, 1);
  assert.equal(d.onlyA.length + d.onlyB.length, 0);
});

function artifacts(names) {
  const dir = mkdtempSync(join(tmpdir(), 'shards-'));
  for (const name of names) {
    mkdirSync(join(dir, name));
    const shard = name.match(/mutation-shard-(\d+)/)[1];
    writeFileSync(join(dir, name, `stryker-shard-${shard}.json`), '{}');
  }
  return dir;
}

test('unmatchedTestRefs finds exactly the mutants that name a test no testFiles entry lists', () => {
  const report = {
    testFiles: { 'x.spec.js': { tests: [{ id: '0', name: 'a' }, { id: '1', name: 'row 0' }] } },
    files: {
      'a.js': {
        mutants: [
          mutant('0', 'Killed', 1, { killedBy: ['row %#'], coveredBy: ['0', '1'] }),
          mutant('1', 'Killed', 2, { killedBy: ['1'], coveredBy: ['0', '1'] }),
          mutant('2', 'Survived', 3, { coveredBy: ['0'] }),
          mutant('3', 'Killed', 4, { coveredBy: ['0'], testsCompleted: ['0', 'row %#'] }),
          mutant('4', 'CompileError', 5),
        ],
      },
    },
  };
  assert.deepEqual(unmatchedTestRefs(report).map((k) => k.split('\u0000')[1]), ['1:1-1:5', '4:1-4:5']);
});

test('collect takes the retry artifact when the first upload of a shard failed', () => {
  const dir = artifacts(['mutation-shard-1', 'mutation-shard-2-retry']);
  const { paths, problems } = collect(2, dir);
  rmSync(dir, { recursive: true });
  assert.deepEqual(problems, []);
  assert.deepEqual(paths.map((p) => p.split('/').slice(-2).join('/')), [
    'mutation-shard-1/stryker-shard-1.json',
    'mutation-shard-2-retry/stryker-shard-2.json',
  ]);
});

test('collect names a missing shard and refuses a shard present under both names', () => {
  const missing = artifacts(['mutation-shard-1']);
  const a = collect(2, missing);
  rmSync(missing, { recursive: true });
  assert.equal(a.problems.length, 1);
  assert.match(a.problems[0], /shard 2: .*mutation-shard-2 or mutation-shard-2-retry/);
  const both = artifacts(['mutation-shard-1', 'mutation-shard-1-retry']);
  const b = collect(1, both);
  rmSync(both, { recursive: true });
  assert.match(b.problems[0], /both mutation-shard-1 and mutation-shard-1-retry/);
});

// The report that weights the split is the newest one a completed run left, whatever the run's
// conclusion: a run that failed after the merge (inventory, break threshold) leaves a complete one.
test('chooseRun takes the newest of the first ten runs that has a report, whatever its conclusion', () => {
  const runs = Array.from({ length: 12 }, (_, i) => ({ id: 100 - i, conclusion: i === 2 ? 'success' : 'failure' }));
  const asked = [];
  const has = (ids) => (run) => { asked.push(run.id); return ids.includes(run.id); };
  assert.equal(chooseRun(runs, has([98, 97])).id, 98, 'a successful run is not preferred over a newer failed one');
  assert.deepEqual(asked, [100, 99, 98], 'it stops at the first answer yes');
  assert.equal(chooseRun(runs, has([100])).id, 100);
  assert.equal(chooseRun(runs, has([])), null);
  assert.equal(chooseRun(runs, has([90])), null, 'the eleventh run is out of reach');
  assert.equal(chooseRun(runs, has([91])).id, 91, 'the tenth is in');
  assert.equal(chooseRun([], has([1])), null);
});

/** Runs weights-run.mjs with a `gh` that answers from `runs` (id, conclusion, artifact: bool). */
function runWeightsRun(runs, { downloadWritesReport = true, ghFails = false, extraArgs = [], listedByNameOnly = false } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'weights-run-')));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const out = join(dir, 'weights');
  writeFileSync(join(bin, 'gh'), `#!/bin/sh
${ghFails ? 'exit 1' : ''}
echo "$@" >> "${join(dir, 'calls')}"
case "$1 $2" in
  "run list") cat <<'JSON'
${JSON.stringify(runs.map((r) => ({ databaseId: r.id, conclusion: r.conclusion })))}
JSON
  ;;
esac
case "$1" in
  api) case "$2" in
${runs.map((r) => `    */runs/${r.id}/artifacts*) ${listedByNameOnly ? `case "$2" in *\\?name=*) echo ${r.artifact ? 1 : 0} ;; *) echo 0 ;; esac` : `echo ${r.artifact ? 1 : 0}`} ;;`).join('\n')}
  esac ;;
  run) if [ "$2" = "download" ]; then ${downloadWritesReport ? `mkdir -p "$9" && echo '{}' > "$9/mutation.json"` : 'mkdir -p "$9"'}; fi ;;
esac
`);
  chmodSync(join(bin, 'gh'), 0o755);
  const result = spawnSync('node', [new URL('./weights-run.mjs', import.meta.url).pathname, '--workflow', 'mutation-full.yml', '--branch', 'main', '--out', out, ...extraArgs], {
    env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: 'bymaxone/demo', GITHUB_STEP_SUMMARY: join(dir, 'summary') },
    encoding: 'utf8',
  });
  let calls = '';
  try { calls = readFileSync(join(dir, 'calls'), 'utf8'); } catch { /* gh was never reached */ }
  let summary = '';
  try { summary = readFileSync(join(dir, 'summary'), 'utf8'); } catch { /* nothing printed */ }
  return { status: result.status, stdout: result.stdout, calls, summary };
}

test('weights-run downloads the report of the newest run that has one, and says which run and how it ended', () => {
  const r = runWeightsRun([
    { id: 30, conclusion: 'cancelled', artifact: false },
    { id: 20, conclusion: 'failure', artifact: true },
    { id: 10, conclusion: 'success', artifact: true },
  ]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Weighting the split by run 20 \(conclusion: failure\)\./);
  assert.match(r.calls, /run download 20 --repo bymaxone\/demo --name mutation-full --dir /);
  assert.match(r.calls, /run list --repo bymaxone\/demo --workflow mutation-full\.yml/, 'the repository is named, not inferred from a directory');
  assert.doesNotMatch(r.calls, /run download 10/);
  assert.match(r.summary, /run 20/, 'the job summary says it too');
});

test('weights-run falls back to file sizes, and exits 0, when nothing usable exists', () => {
  const none = runWeightsRun([{ id: 30, conclusion: 'failure', artifact: false }]);
  assert.equal(none.status, 0);
  assert.match(none.stdout, /file sizes/);
  assert.doesNotMatch(none.calls, /run download/);
  const empty = runWeightsRun([{ id: 30, conclusion: 'success', artifact: true }], { downloadWritesReport: false });
  assert.equal(empty.status, 0, 'a download with no mutation.json is not an error');
  assert.match(empty.stdout, /file sizes/);
  const broken = runWeightsRun([{ id: 30, conclusion: 'success', artifact: true }], { ghFails: true });
  assert.equal(broken.status, 0, 'gh failing is not fatal');
  assert.match(broken.stdout, /file sizes/);
});

// Measured on Stryker 9.6.1 (and pinned live by mutation-full-selftest): `(` and `]` match
// themselves, a backslash escape matches nothing, and `[` matches itself only as the class `[[]`.
test('a Next.js route path is written into mutate so that its brackets match themselves', () => {
  assert.equal(encodeMutateEntry('app/[id]/page.ts'), 'app/[[]id]/page.ts');
  assert.equal(encodeMutateEntry('app/[[...slug]]/page.ts'), 'app/[[][[]...slug]]/page.ts');
  assert.equal(encodeMutateEntry('app/(group)/x.ts'), 'app/(group)/x.ts');
  const config = buildShardConfig({}, { files: ['app/[id]/page.ts', 'app/(group)/x.ts'] }, 1, 0);
  assert.deepEqual(config.mutate, ['app/[[]id]/page.ts', 'app/(group)/x.ts']);
  for (const [file, entry] of [['app/[id]/page.ts', 'app/[[]id]/page.ts']]) {
    assert.ok(matchesGlob(file, entry), `${entry} matches ${file}`);
  }
});

test('only the characters that cannot be made literal are refused', () => {
  for (const ok of ['app/[id]/page.ts', 'app/(group)/x.ts', 'src/a (copy).ts', 'src/a@b.ts', 'src/a+b.ts']) {
    assert.equal(holdsUnsafeGlob(ok), false, ok);
  }
  for (const bad of ['a,b.ts', 'a*b.ts', 'a?b.ts', 'a{b}.ts', '!a.ts', 'a/@(b).ts', 'a/+(b).ts']) {
    assert.equal(holdsUnsafeGlob(bad), true, bad);
  }
});

// A call with a `scope` uploads every artifact under a name with `-<scope>` appended, so the two
// scripts that read artifacts by name take that suffix; without it they read the names they always did.
test('collect reads the scope\'s own artifacts and no other call\'s', () => {
  const dir = artifacts(['mutation-shard-1-a', 'mutation-shard-2-retry-a', 'mutation-shard-1-b', 'mutation-shard-2-b', 'mutation-shard-1', 'mutation-shard-2']);
  const a = collect(2, dir, '-a');
  const b = collect(2, dir, '-b');
  const none = collect(2, dir);
  rmSync(dir, { recursive: true });
  assert.deepEqual(a.problems, []);
  assert.deepEqual(a.paths.map((p) => p.split('/').slice(-2).join('/')), ['mutation-shard-1-a/stryker-shard-1.json', 'mutation-shard-2-retry-a/stryker-shard-2.json']);
  assert.deepEqual(b.paths.map((p) => p.split('/').slice(-2)[0]), ['mutation-shard-1-b', 'mutation-shard-2-b']);
  assert.deepEqual(none.paths.map((p) => p.split('/').slice(-2)[0]), ['mutation-shard-1', 'mutation-shard-2'], 'no suffix reads the names it always read');
  const missing = artifacts(['mutation-shard-1-a']);
  const m = collect(2, missing, '-a');
  rmSync(missing, { recursive: true });
  assert.match(m.problems[0], /shard 2: .*mutation-shard-2-a or mutation-shard-2-retry-a/);
});

test('weights-run looks for the scope\'s report, and for mutation-full when no scope is named', () => {
  const runs = [{ id: 20, conclusion: 'success', artifact: true }];
  const scoped = runWeightsRun(runs, { extraArgs: ['--artifact', 'mutation-full-web'] });
  assert.equal(scoped.status, 0);
  assert.match(scoped.calls, /select\(\.name == "mutation-full-web" and/);
  assert.match(scoped.calls, /run download 20 --repo bymaxone\/demo --name mutation-full-web --dir /);
  assert.doesNotMatch(scoped.calls, /--name mutation-full --dir/);
  const plain = runWeightsRun(runs);
  assert.match(plain.calls, /select\(\.name == "mutation-full" and/);
  assert.match(plain.calls, /--name mutation-full --dir /);
});

test('weights-run asks for the report by name, so a run with more than 30 artifacts still yields it', () => {
  const found = runWeightsRun([{ id: 20, conclusion: 'success', artifact: true }], { listedByNameOnly: true });
  assert.equal(found.status, 0);
  assert.match(found.calls, /artifacts\?name=mutation-full /);
  assert.match(found.summary, /Weighting the split by run 20/);
  const scoped = runWeightsRun([{ id: 20, conclusion: 'success', artifact: true }], { listedByNameOnly: true, extraArgs: ['--artifact', 'mutation-full/web'] });
  assert.match(scoped.calls, /artifacts\?name=mutation-full%2Fweb /);
});

test('the plan accepts a shards count up to 256 and refuses 257, 0 and a fraction', () => {
  assert.doesNotThrow(() => checkShards(1));
  assert.doesNotThrow(() => checkShards(60));
  assert.doesNotThrow(() => checkShards(61));
  assert.doesNotThrow(() => checkShards(256));
  assert.throws(() => checkShards(257, '257'), /shards must be an integer from 1 to 256, got '257'/);
  assert.throws(() => checkShards(0, '0'), /from 1 to 256/);
  assert.throws(() => checkShards(2.5, '2.5'), /from 1 to 256/);
  assert.throws(() => checkShards(Number('x'), 'x'), /got 'x'/);
});
