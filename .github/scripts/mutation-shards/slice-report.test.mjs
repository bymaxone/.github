// The warm shard's report is cut to its slice, so the merge's own check keeps catching a partition that overlaps.
// Layer: CI tooling. Plain data, no Stryker run.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeReports } from './merge.mjs';
import { sliceReport } from './slice-report.mjs';

const mutant = (id) => ({ id: String(id), mutatorName: 'M', replacement: 'x', status: 'Killed', location: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } } });
const file = (n) => ({ language: 'javascript', source: '', mutants: Array.from({ length: n }, (_, i) => mutant(i)) });
// What Stryker writes back from a warm run of slice `a`: the file it ran, and the one the baseline held.
const warm = { schemaVersion: '2', thresholds: { high: 80, low: 60 }, files: { a: file(2), b: file(3) }, testFiles: {} };
const plan = { shards: [{ index: 1, files: ['a'] }, { index: 2, files: ['b'] }] };

test('a report keeps only its slice and names what it dropped', () => {
  const { report, dropped } = sliceReport(warm, plan.shards[0]);
  assert.deepEqual(Object.keys(report.files), ['a']);
  assert.deepEqual(dropped, ['b']);
  assert.deepEqual(report.thresholds, warm.thresholds, 'nothing else in the report changes');
  assert.equal(Object.keys(warm.files).length, 2, 'the input is not mutated');
});

test('a slice file the report lacks is an error, not a smaller shard', () => {
  assert.throws(() => sliceReport({ ...warm, files: { b: file(1) } }, plan.shards[0]), /did not report a/);
});

test('without the cut the merge refuses a warm report, and with it the two shards merge', () => {
  const other = { ...warm, files: { a: file(2), b: file(3) } };
  assert.throws(() => mergeReports([warm, other], plan, {}), /not in its slice/);
  const cut = plan.shards.map((slice) => sliceReport(warm, slice).report);
  const merged = mergeReports(cut, plan, {});
  assert.deepEqual(Object.keys(merged.files).sort(), ['a', 'b']);
});

test('a file the slice no longer lists is dropped, so a deleted file leaves the baseline', () => {
  const { report } = sliceReport({ ...warm, files: { a: file(1), gone: file(4) } }, plan.shards[0]);
  assert.deepEqual(Object.keys(report.files), ['a']);
});

test('a file the slice holds only as line ranges is kept, and its absence is an error', () => {
  const report = { files: { 'cut.js': { mutants: [] }, 'whole.js': { mutants: [] }, 'gone.js': { mutants: [] } } };
  const slice = { index: 1, files: ['whole.js'], ranges: [{ file: 'cut.js', start: 1, end: 5 }] };
  const { report: kept, dropped } = sliceReport(report, slice);
  assert.deepEqual(Object.keys(kept.files).sort(), ['cut.js', 'whole.js']);
  assert.deepEqual(dropped, ['gone.js']);
  assert.throws(() => sliceReport({ files: { 'whole.js': { mutants: [] } } }, slice), /did not report cut\.js/);
});
