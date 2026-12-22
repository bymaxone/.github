// The planner cuts a file heavier than a shard's share into line ranges. Stryker selects a mutant for
// `file:s-e` only when its whole location lies inside lines s to e, so every case here is about the
// one way this can lose work silently: a mutant that no range selects.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FINGERPRINT_KEY, mutantSetFingerprint, strykerVersions } from './lib.mjs';
import { MUTANT_OVERHEAD_MS, assertPlan, chooseCuts, lastLine, splitHeavyFiles, toSlices, weightFunction, weightsFromReport } from './plan.mjs';
import { buildShardConfig } from './shard-config.mjs';
import { mergeReports } from './merge.mjs';
import { callerInstrumenter, instrumentHeavy, sameMutants } from './instrument.mjs';

const SOURCE = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n');

const mutant = (id, start, end, duration = 100, status = 'Killed') => ({
  id: String(id),
  mutatorName: 'Mut',
  replacement: 'x',
  status,
  duration,
  location: { start: { line: start, column: 1 }, end: { line: end, column: 9 } },
});

// A heavy file of seven single-line mutants of 100 ms each, and a light one of 100 ms.
function reportOf(heavyMutants, heavySource = SOURCE, fingerprint = 'fp-1') {
  return {
    [FINGERPRINT_KEY]: fingerprint,
    files: {
      'heavy.ts': { language: 'typescript', source: heavySource, mutants: heavyMutants },
      'light.ts': { language: 'typescript', source: 'x', mutants: [mutant(0, 1, 1)] },
    },
  };
}

const lines = (n) => Array.from({ length: n }, (_, i) => mutant(i, 5 * (i + 1), 5 * (i + 1)));

function plan({ report, current = SOURCE, shards = 4, fingerprint = 'fp-1' }) {
  const { source, weights } = weightsFromReport(report);
  const files = ['heavy.ts', 'light.ts'];
  const weightOf = weightFunction(weights, () => 1);
  const result = splitHeavyFiles({
    files,
    weights,
    source,
    report,
    readSource: (f) => (f === 'heavy.ts' ? current : 'x'),
    shards,
    weightOf,
    fingerprint,
  });
  return { files, weightOf, shards, ...result };
}

const containing = (ranges, m) => ranges.filter((r) => m.location.start.line >= r.start && m.location.end.line <= r.end);

test('a file heavier than a shard share is cut into ranges that cover its lines once and hold every mutant once', () => {
  const report = reportOf(lines(7));
  const { splits, units, files, shards } = plan({ report });
  const split = splits['heavy.ts'];
  assert.ok(split, 'the heavy file is split');
  assert.equal(split.mutants, 7);
  assert.equal(split.ranges[0].start, 1);
  assert.equal(split.ranges.at(-1).end, 40);
  split.ranges.slice(1).forEach((r, i) => assert.equal(r.start, split.ranges[i].end + 1, 'ranges are contiguous'));
  for (const m of report.files['heavy.ts'].mutants) assert.equal(containing(split.ranges, m).length, 1, `mutant at line ${m.location.start.line}`);
  const slices = toSlices(units, shards);
  assertPlan(files, slices, splits);
  const heaviest = Math.max(...slices.map((s) => s.weight));
  const whole = 7 * (100 + MUTANT_OVERHEAD_MS);
  assert.ok(heaviest <= whole / 3, `no shard carries the ${whole} ms file whole (heaviest ${heaviest})`);
  assert.deepEqual(toSlices(units, shards), slices, 'the same answer twice');
});

test('a mutant that straddles a cut keeps its whole block in one range', () => {
  // A block mutant over lines 8 to 22 sits between single-line mutants; any cut inside it would
  // leave it in no range.
  const heavy = [mutant(0, 3, 3), mutant(1, 8, 22, 300), mutant(2, 12, 12), mutant(3, 18, 18), mutant(4, 25, 25), mutant(5, 31, 31), mutant(6, 38, 38)];
  const report = reportOf(heavy);
  const { splits } = plan({ report });
  const split = splits['heavy.ts'];
  assert.ok(split);
  for (const range of split.ranges.slice(0, -1)) {
    assert.ok(range.end < 8 || range.end >= 22, `a cut after line ${range.end} would cross the block over lines 8 to 22`);
  }
  for (const m of heavy) assert.equal(containing(split.ranges, m).length, 1, `mutant ${m.id} at ${m.location.start.line}-${m.location.end.line}`);
});

test('chooseCuts never cuts inside a mutant and leaves a mutant on both sides of every cut', () => {
  const located = [
    { start: 1, end: 10, cost: 5 },
    { start: 2, end: 3, cost: 5 },
    { start: 11, end: 11, cost: 5 },
    { start: 12, end: 20, cost: 5 },
  ];
  for (const pieces of [2, 3, 4]) {
    for (const cut of chooseCuts(located, pieces)) {
      assert.ok(!located.some((m) => m.start <= cut && cut < m.end), `cut ${cut} crosses a mutant`);
      assert.ok(located.some((m) => m.end <= cut) && located.some((m) => m.start > cut), `cut ${cut} has an empty side`);
    }
  }
  assert.deepEqual(chooseCuts(located, 2), [10]);
});

test('an edited file with a stale report stays whole, and the plan says why', () => {
  const report = reportOf(lines(7));
  const { splits, units, notes } = plan({ report, current: `${SOURCE}\nan added line` });
  assert.deepEqual({ ...splits }, {});
  assert.ok(units.some((u) => u.key === 'heavy.ts' && !u.range));
  assert.match(notes.join('\n'), /heavy\.ts is heavier than a shard's share, but the planning report was not measured on its current source/);
});

// An edit of heavy.ts: a line added on top, so every mutant moved down, and one new mutant at the end.
const EDITED = `an added line\n${SOURCE}`;
const editedMutants = [...Array.from({ length: 7 }, (_, i) => mutant(i, 5 * (i + 1) + 1, 5 * (i + 1) + 1)), mutant(7, 41, 41)].map(
  ({ mutatorName, replacement, location }) => ({ mutatorName, replacement, location }),
);

// The planner's two steps, with an instrumenter that answers `mutantsOf` for each file.
async function instrumentedPlan({ report, current = SOURCE, light = 'x', fingerprint = 'fp-1', shards = 4, mutantsOf }) {
  const { source, weights } = weightsFromReport(report);
  const files = ['heavy.ts', 'light.ts'];
  const weightOf = weightFunction(weights, () => 1);
  const readSource = (f) => (f === 'heavy.ts' ? current : light);
  const asked = [];
  const instrument = async (file, content) => {
    asked.push(file);
    assert.equal(content, readSource(file), 'the current source is instrumented');
    return mutantsOf(file);
  };
  const { instrumented, notes: control } = await instrumentHeavy({ files, weightOf, shards, report, readSource, fingerprint, instrument });
  const result = splitHeavyFiles({ files, weights, source, report, readSource, shards, weightOf, fingerprint, instrumented });
  return { files, shards, asked, control: control.join('\n'), instrumented, ...result };
}

test('an edited heavy file is split from its current source, weighted by mutant count in the unit of the report', async () => {
  const report = reportOf(lines(7));
  const result = await instrumentedPlan({ report, current: EDITED, mutantsOf: (f) => (f === 'heavy.ts' ? editedMutants : report.files[f].mutants) });
  const split = result.splits['heavy.ts'];
  assert.ok(split, 'the edited file is split');
  assert.equal(split.mutants, 8, 'the count is the current one, not the report\'s 7');
  assert.equal(split.lines, 41);
  for (const m of editedMutants) assert.equal(containing(split.ranges, m).length, 1, `mutant at line ${m.location.start.line}`);
  const ranges = result.units.filter((u) => u.range);
  // The file weighs 7 mutants of 100 ms plus the overhead in the report; its ranges share that by count, so they stay comparable with light.ts.
  assert.ok(Math.abs(ranges.reduce((n, u) => n + u.weight, 0) - 7 * (100 + MUTANT_OVERHEAD_MS)) <= ranges.length, 'the ranges share the file weight');
  assert.match(result.notes.join('\n'), /heavy\.ts is split into .*8 mutants, weighted by mutant count/);
  assertPlan(result.files, toSlices(result.units, result.shards), result.splits);
  assert.deepEqual(result.asked, ['light.ts', 'heavy.ts'], 'an unchanged file is instrumented as the control');
  assert.match(result.control, /control passed: .* light\.ts\./);
});

test('an unchanged heavy file is cut by the report\'s durations, and is its own control', async () => {
  // One slow mutant at the top: by duration the cut follows it, by count it would be the middle.
  const heavy = lines(6).map((m, i) => ({ ...m, duration: i === 0 ? 20000 : 100 }));
  const report = reportOf(heavy);
  const result = await instrumentedPlan({ report, shards: 2, mutantsOf: (f) => report.files[f].mutants });
  assert.deepEqual(result.splits['heavy.ts'].ranges, [{ start: 1, end: 5 }, { start: 6, end: 40 }]);
  assert.deepEqual(result.units.filter((u) => u.range).map((u) => u.weight), [20000 + MUTANT_OVERHEAD_MS, 5 * (100 + MUTANT_OVERHEAD_MS)]);
  assert.match(result.notes.join('\n'), /6 mutants, weighted by the report's cost of each mutant/);
  assert.deepEqual(result.asked, ['heavy.ts']);
  assert.match(result.control, /control passed: .* heavy\.ts\./);
});

test('with no file measured on its current source the control is not run, the plan says so and still splits', async () => {
  for (const [why, args] of [
    ['every file edited', { current: EDITED, light: 'y' }],
    ['another Stryker config', { current: EDITED, fingerprint: 'fp-2' }],
    ['no fingerprint for the current run', { current: EDITED, fingerprint: null }],
  ]) {
    const result = await instrumentedPlan({ report: reportOf(lines(7)), ...args, mutantsOf: () => editedMutants });
    assert.equal(result.splits['heavy.ts']?.mutants, 8, `${why}: split`);
    assert.deepEqual(result.asked, ['heavy.ts'], `${why}: nothing to check against`);
    assert.match(result.control, /control not run/, why);
  }
});

test('an instrumenter that does not give the report\'s mutants for an unchanged file is not cut from', async () => {
  const report = reportOf(lines(7));
  const result = await instrumentedPlan({ report, current: EDITED, mutantsOf: (f) => (f === 'heavy.ts' ? editedMutants : [mutant(0, 1, 1), mutant(1, 1, 1)]) });
  assert.equal(result.instrumented, null);
  assert.match(result.control, /control failed: .* light\.ts/);
  assert.deepEqual({ ...result.splits }, {}, 'the edited file stays whole');
  assert.match(result.notes.join('\n'), /not measured on its current source/);
  // An unchanged heavy file that differs is still cut from the report, which is what Stryker itself wrote.
  const unchanged = await instrumentedPlan({ report, mutantsOf: () => editedMutants });
  assert.match(unchanged.control, /control failed: .* heavy\.ts/);
  assert.equal(unchanged.splits['heavy.ts'].mutants, 7);
});

test('an instrumenter that fails is a note, never a failed plan', async () => {
  const fail = () => {
    throw new Error('Cannot find module\nrequire stack');
  };
  const edited = await instrumentedPlan({ report: reportOf(lines(7)), current: EDITED, mutantsOf: fail });
  assert.deepEqual({ ...edited.splits }, {});
  assert.match(edited.control, /could not be instrumented \(Cannot find module\), so only a file unchanged since the report/);
  const unchanged = await instrumentedPlan({ report: reportOf(lines(7)), mutantsOf: fail });
  assert.equal(unchanged.splits['heavy.ts'].mutants, 7);
});

test('nothing is instrumented with one shard or with no file above a share', async () => {
  const report = reportOf(lines(7));
  const none = () => assert.fail('the instrumenter was called');
  assert.deepEqual((await instrumentedPlan({ report, shards: 1, mutantsOf: none })).asked, []);
  const flat = { ...report, files: { 'heavy.ts': report.files['light.ts'], 'light.ts': report.files['light.ts'] } };
  assert.deepEqual((await instrumentedPlan({ report: flat, current: 'x', shards: 2, mutantsOf: none })).asked, []);
});

test('the merge fails when the shards do not report the count the instrumenter gave', async () => {
  const { splits, shards, units } = await instrumentedPlan({ report: reportOf(lines(7)), current: EDITED, shards: 2, mutantsOf: (f) => (f === 'heavy.ts' ? editedMutants : [mutant(0, 1, 1)]) });
  const plan = { splits, shards: toSlices(units, shards) };
  const run = (slice, dropped) => {
    const held = slice.ranges.flatMap((r) => editedMutants.filter((m) => containing([r], m).length === 1)).slice(dropped);
    const files = Object.fromEntries(slice.files.map((f) => [f, { language: 'typescript', source: 'x', mutants: [mutant(0, 1, 1)] }]));
    if (held.length) files['heavy.ts'] = { language: 'typescript', source: EDITED, mutants: held.map((m, i) => ({ ...m, id: String(i), status: 'Killed' })) };
    return { config: {}, files, testFiles: {} };
  };
  assert.equal(mergeReports(plan.shards.map((s) => run(s, 0)), plan, {}).files['heavy.ts'].mutants.length, 8, 'control: the full set merges');
  const short = plan.shards.map((s, i) => run(s, i === plan.shards.findIndex((x) => x.ranges.length) ? 1 : 0));
  assert.throws(() => mergeReports(short, plan, {}), /report 7 mutants, but the plan counted 8/);
});

test('mutants are compared as a multiset of location, mutator and replacement', () => {
  const [a, b] = lines(2);
  assert.ok(sameMutants([a, b, b], [b, a, b]));
  assert.ok(!sameMutants([a, a, b], [a, b, b]));
  assert.ok(!sameMutants([a], [{ ...a, replacement: 'y' }]));
  assert.ok(!sameMutants([a], [{ ...a, mutatorName: 'Other' }]));
});

test('the instrumenter is the one beside the caller\'s core, given its mutator options, counting from 1', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'instrumenter-'));
  const install = (at, name, code) => {
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module', main: 'index.js' }));
    writeFileSync(join(at, 'index.js'), code);
  };
  writeFileSync(join(dir, 'package.json'), '{}');
  const scope = join(dir, 'node_modules', '@stryker-mutator');
  install(join(scope, 'core'), '@stryker-mutator/core', '');
  // A copy hoisted to the root, which the run would not use.
  install(join(scope, 'instrumenter'), '@stryker-mutator/instrumenter', 'throw new Error("the hoisted copy was loaded");');
  install(
    join(scope, 'core', 'node_modules', '@stryker-mutator', 'instrumenter'),
    '@stryker-mutator/instrumenter',
    `export class Instrumenter {
       constructor(logger) { this.logger = logger; }
       async instrument(files, options) {
         this.logger.debug('x');
         return { mutants: [{ mutatorName: files[0].content, replacement: JSON.stringify([files[0].name, files[0].mutate, options]), location: { start: { line: 0, column: 0 }, end: { line: 2, column: 4 } } }] };
       }
     }`,
  );
  const [got] = await callerInstrumenter({ mutator: { excludedMutations: ['StringLiteral'], plugins: ['jsx'] } }, dir)('src/a.ts', 'body');
  assert.deepEqual(got.location, { start: { line: 1, column: 1 }, end: { line: 3, column: 5 } });
  assert.equal(got.mutatorName, 'body');
  assert.deepEqual(JSON.parse(got.replacement), [join(dir, 'src/a.ts'), true, { plugins: ['jsx'], excludedMutations: ['StringLiteral'], ignorers: [] }]);
  const [bare] = await callerInstrumenter({}, dir)('a.ts', 'body');
  assert.deepEqual(JSON.parse(bare.replacement)[2], { plugins: null, excludedMutations: [], ignorers: [] });
  // An ignorer changes which mutants exist, and it is not loaded here: no list is better than a wrong one.
  await assert.rejects(callerInstrumenter({ ignorers: ['no-logs'] }, dir)('a.ts', 'body'), /ignorers/);
  const [empty] = await callerInstrumenter({ ignorers: [] }, dir)('a.ts', 'body');
  assert.equal(empty.mutatorName, 'body');
});

test('a report that records no source for the file cannot be trusted to place a cut', () => {
  const report = reportOf(lines(7));
  delete report.files['heavy.ts'].source;
  assert.deepEqual({ ...plan({ report }).splits }, {});
});

test('a file with no free cut stays whole', () => {
  // One mutant spans the whole file, so every line is inside it.
  const heavy = [mutant(0, 1, 40, 400), mutant(1, 5, 5), mutant(2, 20, 20), mutant(3, 35, 35)];
  const { splits, units, notes } = plan({ report: reportOf(heavy) });
  assert.deepEqual({ ...splits }, {});
  assert.ok(units.some((u) => u.key === 'heavy.ts' && !u.range));
  assert.match(notes.join('\n'), /no line can be cut without crossing a mutant/);
});

test('with only file sizes to go by there is nothing to cut by, and no file is split', () => {
  const files = ['heavy.ts', 'light.ts'];
  const result = splitHeavyFiles({ files, weights: null, source: 'size', report: null, readSource: () => SOURCE, shards: 4, weightOf: () => 10 });
  assert.deepEqual({ ...result.splits }, {});
  assert.equal(result.units.length, 2);
});

test('assertPlan refuses ranges that leave a gap, repeat, or a file that is both whole and split', () => {
  const splits = { 'a.ts': { mutants: 2, lines: 10, ranges: [{ start: 1, end: 4 }, { start: 5, end: 10 }] } };
  const range = (start, end) => ({ file: 'a.ts', start, end });
  assertPlan(['a.ts'], [{ index: 1, files: [], ranges: [range(1, 4)] }, { index: 2, files: [], ranges: [range(5, 10)] }], splits);
  assert.throws(() => assertPlan(['a.ts'], [{ index: 1, files: [], ranges: [range(1, 4)] }, { index: 2, files: [], ranges: [range(6, 10)] }], splits), /exactly once/);
  assert.throws(() => assertPlan(['a.ts'], [{ index: 1, files: [], ranges: [range(1, 4), range(1, 4)] }, { index: 2, files: [], ranges: [range(5, 10)] }], splits), /exactly once/);
  assert.throws(() => assertPlan(['a.ts'], [{ index: 1, files: ['a.ts'], ranges: [range(1, 4)] }, { index: 2, files: [], ranges: [range(5, 10)] }], splits), /also planned whole/);
  const gapped = { 'a.ts': { mutants: 2, lines: 10, ranges: [{ start: 1, end: 4 }, { start: 6, end: 10 }] } };
  assert.throws(() => assertPlan(['a.ts'], [{ index: 1, files: [], ranges: [range(1, 4)] }, { index: 2, files: [], ranges: [range(6, 10)] }], gapped), /cover lines 1 to 10/);
});

test('a shard config lists a line range as file:start-end beside its whole files', () => {
  const slice = { index: 1, files: ['a[1].ts'], ranges: [{ file: 'b[2].ts', start: 11, end: 20 }] };
  const config = buildShardConfig({ mutate: ['src/**'] }, slice, 1, 0);
  assert.deepEqual(config.mutate, ['a[[]1].ts', 'b[[]2].ts:11-20']);
  assert.deepEqual(buildShardConfig({}, { index: 1, files: ['a.ts'] }, 1, 0).mutate, ['a.ts'], 'an older plan has no ranges');
});

// Two shards that each ran a range of the same file.
function splitReports() {
  const file = (mutants) => ({ language: 'typescript', source: SOURCE, mutants });
  const one = { config: {}, files: { 'a.ts': file([mutant(0, 3, 3), mutant(1, 9, 9)]) }, testFiles: {} };
  const two = { config: {}, files: { 'a.ts': file([mutant(0, 15, 15), mutant(1, 30, 30)]) }, testFiles: {} };
  const plan = {
    splits: { 'a.ts': { mutants: 4, lines: 40, ranges: [{ start: 1, end: 12 }, { start: 13, end: 40 }] } },
    shards: [
      { index: 1, files: [], ranges: [{ file: 'a.ts', start: 1, end: 12 }] },
      { index: 2, files: [], ranges: [{ file: 'a.ts', start: 13, end: 40 }] },
    ],
  };
  return { one, two, plan };
}

test('mergeReports joins the ranges of a split file in source order under fresh ids', () => {
  const { one, two, plan } = splitReports();
  const merged = mergeReports([two, one].reverse(), plan, {});
  const mutants = merged.files['a.ts'].mutants;
  assert.deepEqual(mutants.map((m) => m.location.start.line), [3, 9, 15, 30]);
  assert.deepEqual(mutants.map((m) => m.id), ['0', '1', '2', '3']);
});

test('mergeReports fails when the ranges of a split file report fewer mutants than the plan counted', () => {
  const { one, two, plan } = splitReports();
  two.files['a.ts'].mutants.pop();
  assert.throws(() => mergeReports([one, two], plan, {}), /report 3 mutants, but the plan counted 4; a mutant was dropped or added/);
  const { one: o2, two: t2, plan: p2 } = splitReports();
  t2.files['a.ts'].mutants.push(mutant(2, 31, 31));
  assert.throws(() => mergeReports([o2, t2], p2, {}), /report 5 mutants, but the plan counted 4/);
});

test('mergeReports refuses a mutant outside the ranges of the shard that reports it', () => {
  const { one, two, plan } = splitReports();
  two.files['a.ts'].mutants[0] = mutant(0, 9, 9);
  assert.throws(() => mergeReports([one, two], plan, {}), /Shard 2 reports a mutant of a\.ts at line 9 outside its ranges 13-40/);
});

test('a file that is not split still comes from exactly one shard', () => {
  const { one, two, plan } = splitReports();
  plan.splits = {};
  assert.throws(() => mergeReports([one, two], plan, {}), /not in its slice/);
});

test('a file named like an Object.prototype member is an ordinary file, not a split one', () => {
  for (const name of ['constructor', 'toString']) {
    assertPlan([name], [{ index: 1, files: [name], ranges: [] }]);
    const report = { config: {}, files: { [name]: { language: 'typescript', source: 'x', mutants: [mutant(0, 1, 1)] } }, testFiles: {} };
    const merged = mergeReports([report], { shards: [{ index: 1, files: [name] }] }, {});
    assert.equal(Object.getOwnPropertyDescriptor(merged.files, name)?.value?.mutants.length, 1, `${name} merged as a whole file`);
  }
  const heavy = splitHeavyFiles({
    files: ['constructor', 'light.ts'],
    weights: new Map([['constructor', 900], ['light.ts', 100]]),
    source: 'duration',
    report: { files: {} },
    readSource: () => 'x',
    shards: 4,
    weightOf: (f) => (f === 'constructor' ? 900 : 100),
  });
  assert.deepEqual({ ...heavy.splits }, {});
  assert.equal(heavy.units.length, 2);
});

test('the same source under another Stryker config or version, or an unproven one, stays whole', () => {
  const heavy = lines(7);
  assert.ok(plan({ report: reportOf(heavy) }).splits['heavy.ts'], 'control: a matching fingerprint splits');
  for (const [why, args] of [
    ['a different fingerprint', { report: reportOf(heavy, SOURCE, 'fp-2') }],
    ['a report with no fingerprint', { report: { ...reportOf(heavy), [FINGERPRINT_KEY]: undefined } }],
    ['no fingerprint for the current run', { report: reportOf(heavy), fingerprint: null }],
  ]) {
    const result = plan(args);
    assert.deepEqual({ ...result.splits }, {}, `${why} leaves the file whole`);
    assert.ok(result.notes.some((n) => n.includes('heavy.ts') && n.includes('same Stryker config and versions')), `${why} says why`);
  }
});

test('the fingerprint moves with the config, the Stryker versions and the mutators, and not with key order', () => {
  const config = { mutate: ['src/**/*.ts'], mutator: { excludedMutations: ['StringLiteral'] } };
  const versions = { '@stryker-mutator/core': '9.6.1' };
  const base = mutantSetFingerprint(config, versions);
  assert.equal(base, mutantSetFingerprint({ mutator: { excludedMutations: ['StringLiteral'] }, mutate: ['src/**/*.ts'] }, versions));
  assert.notEqual(base, mutantSetFingerprint({ ...config, mutator: { excludedMutations: [] } }, versions), 'an exclude changes it');
  assert.notEqual(base, mutantSetFingerprint({ ...config, mutate: ['src/a.ts'] }, versions), 'mutate changes it');
  assert.notEqual(base, mutantSetFingerprint(config, { '@stryker-mutator/core': '9.7.0' }), 'a Stryker version changes it');
});

test('merge.mjs stamps the merged report with the fingerprint the planner computes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'merge-fp-'));
  // A caller with Stryker core installed, so the test does not depend on this checkout's node_modules.
  const core = join(dir, 'node_modules', '@stryker-mutator', 'core');
  mkdirSync(core, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ devDependencies: { '@stryker-mutator/core': '9.6.1' } }));
  writeFileSync(join(core, 'package.json'), JSON.stringify({ name: '@stryker-mutator/core', version: '9.6.1', main: 'index.js' }));
  writeFileSync(join(core, 'index.js'), '');
  const config = { mutate: ['a.ts'], testRunner: 'jest' };
  writeFileSync(join(dir, 'stryker.json'), JSON.stringify(config));
  writeFileSync(join(dir, 'plan.json'), JSON.stringify({ shards: [{ index: 1, files: ['a.ts'] }] }));
  writeFileSync(join(dir, 's1.json'), JSON.stringify({ config: {}, files: { 'a.ts': { language: 'typescript', source: 'x', mutants: [mutant(0, 1, 1)] } }, testFiles: {} }));
  execFileSync('node', [fileURLToPath(new URL('./merge.mjs', import.meta.url)), '--plan', join(dir, 'plan.json'), '--config', join(dir, 'stryker.json'), '--out', join(dir, 'out.json'), '--shards', join(dir, 's1.json')], { cwd: dir, encoding: 'utf8' });
  const merged = JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8'));
  const versions = strykerVersions(dir);
  assert.deepEqual(versions, { '@stryker-mutator/core': '9.6.1' });
  assert.equal(merged[FINGERPRINT_KEY], mutantSetFingerprint(config, versions));
});

test('a file whose lines are counted more finely than by \\n is covered to its last mutant', () => {
  // Babel, which Stryker reports locations with, also ends a line at U+2028, U+2029 and a lone CR, so
  // a mutant can sit on a line past the count of \\n. Ranges that stopped at that count would leave it
  // in none, and the merge would fail its count on every cold run.
  const source = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? `a${i}\u2028b${i}` : `line ${i}`)).join('\n');
  assert.equal(source.split('\n').length, 20);
  const mutants = Array.from({ length: 7 }, (_, i) => mutant(i, 5 * (i + 1), 5 * (i + 1)));
  const report = reportOf(mutants, source);
  const { splits } = plan({ report, current: source });
  const split = splits['heavy.ts'];
  assert.ok(split, 'the heavy file is split');
  assert.ok(split.ranges.at(-1).end >= 35, `the last range reaches the last mutant (ends at ${split.ranges.at(-1).end})`);
  for (const m of mutants) assert.equal(containing(split.ranges, m).length, 1, `mutant at line ${m.location.start.line}`);
});

test('a listed Stryker package whose version cannot be read means no fingerprint, so no split', () => {
  const dir = mkdtempSync(join(tmpdir(), 'versions-'));
  const core = join(dir, 'node_modules', '@stryker-mutator', 'core');
  mkdirSync(core, { recursive: true });
  writeFileSync(join(core, 'package.json'), JSON.stringify({ name: '@stryker-mutator/core', version: '9.6.1', main: 'index.js' }));
  writeFileSync(join(core, 'index.js'), '');
  const listed = (extra) => writeFileSync(join(dir, 'package.json'), JSON.stringify({ devDependencies: { '@stryker-mutator/core': '9.6.1', ...extra } }));
  listed({});
  assert.deepEqual(strykerVersions(dir), { '@stryker-mutator/core': '9.6.1' }, 'control: everything listed is installed');
  listed({ '@stryker-mutator/jest-runner': '9.6.1' });
  assert.equal(strykerVersions(dir), null, 'a listed package that is not installed leaves no fingerprint');
  const runner = join(dir, 'node_modules', '@stryker-mutator', 'jest-runner');
  mkdirSync(runner, { recursive: true });
  writeFileSync(join(runner, 'index.js'), '');
  writeFileSync(join(runner, 'package.json'), JSON.stringify({ name: '@stryker-mutator/jest-runner', main: 'index.js' }));
  assert.equal(strykerVersions(dir), null, 'an installed package with no version leaves none either');
  writeFileSync(join(runner, 'package.json'), JSON.stringify({ name: '@stryker-mutator/jest-runner', version: '9.6.1', main: 'index.js' }));
  assert.deepEqual(strykerVersions(dir), { '@stryker-mutator/core': '9.6.1', '@stryker-mutator/jest-runner': '9.6.1' }, 'both read');
});

test('a file named __proto__ is a key of the splits map, not its prototype', () => {
  // JSON text, because an object literal cannot hold an own `__proto__` key.
  const entry = (source, mutants) => JSON.stringify({ language: 'typescript', source, mutants });
  const report = JSON.parse(`{"${FINGERPRINT_KEY}":"fp-1","files":{"light.ts":${entry('x', [mutant(0, 1, 1)])},"__proto__":${entry(SOURCE, lines(7))}}}`);
  assert.ok(Object.hasOwn(report.files, '__proto__'), 'the fixture holds an own __proto__ file');
  const { source, weights } = weightsFromReport(report);
  const files = ['__proto__', 'light.ts'];
  const result = splitHeavyFiles({ files, weights, source, report, readSource: (f) => (f === '__proto__' ? SOURCE : 'x'), shards: 4, weightOf: weightFunction(weights, () => 1), fingerprint: 'fp-1' });
  assert.equal(Object.getPrototypeOf(result.splits), null);
  assert.ok(Object.hasOwn(result.splits, '__proto__'), 'the file is a split entry');
  assert.ok(Object.hasOwn(JSON.parse(JSON.stringify(result.splits)), '__proto__'), 'and survives plan.json');
});

test('a split file named __proto__ survives the merge as an own file of the merged report', () => {
  // `files[file] = ...` on a plain object would set the prototype and drop the file's mutants.
  const loc = { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } };
  const mutantOf = { id: '0', status: 'Killed', location: loc, mutatorName: 'x', replacement: 'y' };
  const report = JSON.parse(`{"files":{"__proto__":{"source":"x","mutants":[${JSON.stringify(mutantOf)}]}},"testFiles":{}}`);
  const plan = { splits: JSON.parse('{"__proto__":{"mutants":1,"lines":1,"ranges":[{"start":1,"end":1}]}}'), shards: [{ index: 1, files: [], ranges: [{ file: '__proto__', start: 1, end: 1 }] }] };
  const merged = mergeReports([report], plan, {});
  const out = JSON.parse(JSON.stringify(merged));
  assert.ok(Object.hasOwn(out.files, '__proto__'), 'the file is in the serialized report');
  assert.equal(out.files['__proto__'].mutants.length, 1);
});

// The canary's reuse check. Its script is sourced, a stand-in `pnpm` plays Stryker, and `reused` is called as
// the script calls it: as a command of its own, under `set -e`.
const CANARY = fileURLToPath(new URL('./split-canary.sh', import.meta.url));
function reusedWith({ exit, log }) {
  const dir = mkdtempSync(join(tmpdir(), 'canary-'));
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'pnpm'), `#!/bin/sh\nprintf '%s' "$FAKE_LOG"\nexit ${exit}\n`, { mode: 0o755 });
  writeFileSync(join(dir, 'report.json'), '{}');
  const run = spawnSync('bash', ['-c', `set -euo pipefail; work="${dir}"; . "${CANARY}"; cd "${dir}"; reused "${dir}/report.json"; echo "REUSED=$REUSED"`], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, FAKE_LOG: log },
  });
  return { status: run.status, out: run.stdout };
}

test('the canary reads the reuse count out of the Stryker log, colours and all', () => {
  const run = reusedWith({ exit: 0, log: 'Result:\t\x1b[32m33\x1b[0m of 34 mutant result(s) are reused.\n' });
  assert.equal(run.status, 0);
  assert.match(run.out, /REUSED=33\n/);
  assert.equal(reusedWith({ exit: 0, log: 'x 0 of 5 mutant result(s) are reused.\n' }).out.trim(), 'REUSED=0');
});

test('the canary fails when Stryker fails, even if its log still holds a reuse line', () => {
  const run = reusedWith({ exit: 1, log: '33 of 34 mutant result(s) are reused.\n' });
  assert.notEqual(run.status, 0);
  assert.doesNotMatch(run.out, /REUSED=/);
});

test('the canary fails when the log has no reuse line, as a changed wording would leave it', () => {
  for (const log of ['', 'Mutation testing complete\n', '33 of 34 mutants are reused.\n']) {
    const run = reusedWith({ exit: 0, log });
    assert.notEqual(run.status, 0, JSON.stringify(log));
    assert.doesNotMatch(run.out, /REUSED=/);
  }
});

test('the last line is found for a very large number of mutants', () => {
  // Math.max(...list) throws a RangeError once the list passes the engine's argument limit.
  const many = Array.from({ length: 300000 }, (_, i) => ({ start: i + 1, end: i + 1 }));
  assert.equal(lastLine('a\nb', many), 300000);
  assert.equal(lastLine('a\nb\nc', [{ start: 1, end: 2 }]), 3);
  assert.equal(lastLine('a', []), 1);
});
