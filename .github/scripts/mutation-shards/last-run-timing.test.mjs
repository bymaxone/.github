import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, chmodSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { assessLastRun, jobsOfCall, warningLine, plainLine, WARN_AT, STRONG_AT } from './last-run-timing.mjs';

// Job durations of three real runs, trimmed to name, conclusion and minutes.
const run = (name) => JSON.parse(readFileSync(new URL(`./fixtures/last-run-${name}.json`, import.meta.url), 'utf8')).jobs;

test('a shard the timeout cancelled gets the strong warning, naming the shards count that fits (nest-ai-tokens, run 50893767058)', () => {
  const found = assessLastRun(run('cancelled'), 350, 12);
  assert.equal(found.tier, 'strong');
  assert.equal(found.cutShort, true);
  assert.equal(found.job, 'full / Mutation shard (12)');
  // 12 shards at 350 min of the slowest: 12 * 350 / (0.8 * 350) = 15
  assert.equal(found.shardsToFit, 15);
  const line = warningLine(found, 12);
  assert.match(line, /^::warning /);
  assert.match(line, /was cut short by the timeout/);
  assert.match(line, /Raise shards from 12 to 15 or more/);
});

test('a shard at 97% of the timeout gets the strong warning though it finished (nest-ai-tokens, 338 of 350 min)', () => {
  const found = assessLastRun(run('slow'), 350, 12);
  assert.equal(found.tier, 'strong');
  assert.equal(found.cutShort, false);
  assert.ok(found.minutes / 350 >= STRONG_AT);
  assert.match(warningLine(found, 12), /took 338 of 350 min/);
});

test('a shard at 63% of the timeout is silent (nest-storage, 223 of 355 min)', () => {
  const found = assessLastRun(run('calm'), 355, 8);
  assert.equal(found.tier, 'none');
  assert.equal(warningLine(found, 8), null);
  assert.equal(plainLine(found), 'The slowest shard of the last run took 223 of 355 min, under 80% of the timeout.');
});

test('between 80% and 95% it warns without naming a shards count', () => {
  const jobs = [{ name: 'full / Mutation shard (1)', conclusion: 'success', minutes: 90 }];
  const found = assessLastRun(jobs, 100, 4);
  assert.equal(found.tier, 'warn');
  assert.ok(90 / 100 >= WARN_AT);
  const line = warningLine(found, 4);
  assert.match(line, /took 90 of 100 min/);
  assert.doesNotMatch(line, /Raise shards/);
});

test('the edges: 80% warns, just under it is silent, 95% is strong', () => {
  const at = (minutes) => assessLastRun([{ name: 'full / Mutation shard (1)', conclusion: 'success', minutes }], 100, 2).tier;
  assert.equal(at(79.9), 'none');
  assert.equal(at(80), 'warn');
  assert.equal(at(94.9), 'warn');
  assert.equal(at(95), 'strong');
});

test('a timed-out job counts as the whole timeout even when its own wall time is shorter', () => {
  const found = assessLastRun([{ name: 'full / Full mutation run', conclusion: 'timed_out', minutes: 12 }], 169, 1);
  assert.equal(found.tier, 'strong');
  assert.equal(found.minutes, 169);
});

test('with no shards count up to 256 that fits, it says to raise the timeout', () => {
  const found = assessLastRun([{ name: 'full / Mutation shard (1)', conclusion: 'cancelled', minutes: 300 }], 300, 256);
  assert.equal(found.shardsToFit, null);
  assert.match(warningLine(found, 256), /No shards count up to 256.*raise timeout-minutes/);
});

test('it says nothing when there is nothing to measure', () => {
  const jobs = [{ name: 'full / plan', conclusion: 'success', minutes: 3 }];
  assert.equal(assessLastRun([], 350, 12), null);
  assert.equal(assessLastRun(jobs, 350, 12), null, 'no mutation job');
  const shard = [{ name: 'full / Mutation shard (1)', conclusion: 'success', minutes: 340 }];
  assert.equal(assessLastRun(shard, undefined, 1), null, 'no timeout');
  assert.equal(assessLastRun(shard, NaN, 1), null);
  assert.equal(assessLastRun(shard, 0, 1), null);
  assert.equal(warningLine(null, 1), null);
});

test('only the mutation jobs count: a slow merge or plan job does not raise the tier', () => {
  const jobs = [
    { name: 'full / Merge', conclusion: 'success', minutes: 340 },
    { name: 'full / Mutation shard (1)', conclusion: 'success', minutes: 60 },
  ];
  assert.equal(assessLastRun(jobs, 350, 2).tier, 'none');
});

test('a warning never fails the step: the script exits 0 when gh is unavailable', async () => {
  const { spawnSync } = await import('node:child_process');
  const script = new URL('./last-run-timing.mjs', import.meta.url).pathname;
  const r = spawnSync(process.execPath, [script, '--workflow', 'x.yml', '--branch', 'main', '--timeout-minutes', '350', '--shards', '12'], {
    env: { PATH: '/nonexistent', GITHUB_REPOSITORY: 'o/r' },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /No timings of the last run; the timeout check is skipped\./);
});

test('an unwritable step summary does not fail the step either', async () => {
  const { spawnSync } = await import('node:child_process');
  const script = new URL('./last-run-timing.mjs', import.meta.url).pathname;
  const r = spawnSync(process.execPath, [script, '--workflow', 'x.yml', '--branch', 'main', '--timeout-minutes', '350', '--shards', '12'], {
    env: { PATH: '/nonexistent', GITHUB_REPOSITORY: 'o/r', GITHUB_STEP_SUMMARY: '/nonexistent/dir/summary' },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /No timings of the last run/);
});

test('scoped calls in one workflow are told apart by the calling job: another call\'s slow shard does not count', () => {
  const jobs = [
    { name: 'Scoped call, sharded / Mutation shard (1)', conclusion: 'success', minutes: 10 },
    { name: 'Scoped call, single job / Mutation shard (1)', conclusion: 'success', minutes: 190 },
    { name: 'Scoped call, sharded or not / Mutation shard (1)', conclusion: 'success', minutes: 190 },
  ];
  const mine = jobsOfCall(jobs, 'Scoped call, sharded');
  assert.deepEqual(mine.map((j) => j.name), ['Scoped call, sharded / Mutation shard (1)']);
  assert.equal(assessLastRun(mine, 100, 2).tier, 'none');
  assert.equal(assessLastRun(jobs, 100, 2).tier, 'strong', 'unfiltered, the neighbour call would have raised it');
});

test('without a call prefix nothing is compared', () => {
  const jobs = [{ name: 'full / Mutation shard (1)', conclusion: 'cancelled', minutes: 350 }];
  assert.deepEqual(jobsOfCall(jobs, ''), []);
  assert.deepEqual(jobsOfCall(jobs, undefined), []);
});

test('a shard cancelled early, by hand say, keeps its measured duration and gives no timeout advice', () => {
  const jobs = [{ name: 'full / Mutation shard (1)', conclusion: 'cancelled', minutes: 2 }];
  const found = assessLastRun(jobs, 350, 12);
  assert.equal(found.tier, 'none');
  assert.equal(found.cutShort, false);
  assert.equal(found.minutes, 2);
});

test('it names a shards count of 256 when that is the one that fits, and none when 257 or more would be needed', () => {
  // wanted = ceil(shards * minutes / (WARN_AT * timeout)); with minutes = 240 of 300, 256 shards want 256 and 200 shards want 200.
  const at = (shards, minutes) => assessLastRun([{ name: 'full / Mutation shard (1)', conclusion: 'success', minutes }], 300, shards);
  assert.equal(at(256, 240).shardsToFit, 256, 'the cap itself is a count that can be named');
  assert.equal(at(200, 240).shardsToFit, 200);
  assert.equal(at(256, 300).shardsToFit, null, 'a count of 320 is above the cap');
});

test('a count between 61 and 256 is named when it is the one that fits', () => {
  const at = (shards) => assessLastRun([{ name: 'full / Mutation shard (1)', conclusion: 'success', minutes: 300 }], 300, shards);
  assert.equal(at(50).shardsToFit, 63);
  assert.equal(at(200).shardsToFit, 250);
});

/** A `gh` whose jobs list spans `pages` (arrays of jobs): it returns every page only when asked to paginate, and applies --jq with jq as gh does. */
function runWithJobPages(pages) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'last-run-')));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  pages.forEach((jobs, i) => writeFileSync(join(dir, `page-${i}.json`), JSON.stringify({ jobs })));
  writeFileSync(join(bin, 'gh'), `#!/bin/sh
if [ "$1 $2" = "run list" ]; then echo '[{"databaseId":7}]'; exit 0; fi
paginate=0; jq_filter=
while [ $# -gt 0 ]; do
  case "$1" in --paginate) paginate=1 ;; --jq) shift; jq_filter="$1" ;; esac
  shift
done
for f in "${dir}"/page-*.json; do
  jq -r "$jq_filter" "$f"
  [ "$paginate" = 1 ] || break
done
`);
  chmodSync(join(bin, 'gh'), 0o755);
  const script = new URL('./last-run-timing.mjs', import.meta.url).pathname;
  const r = spawnSync(process.execPath, [script, '--workflow', 'x.yml', '--branch', 'main', '--timeout-minutes', '350', '--shards', '120', '--call', 'full'], {
    env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: 'o/r' },
    encoding: 'utf8',
  });
  return r;
}

const job = (n, minutes) => ({
  name: `full / Mutation shard (${n})`,
  conclusion: 'success',
  started_at: '2027-01-01T00:00:00Z',
  completed_at: new Date(Date.parse('2027-01-01T00:00:00Z') + minutes * 60000).toISOString(),
});

test('the slowest shard is found when the jobs of the last run span more than one page', () => {
  const page1 = Array.from({ length: 100 }, (_, i) => job(i + 1, 20));
  const page2 = [job(101, 340)];
  const r = runWithJobPages([page1, page2]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /took 340 of 350 min.*\(Mutation shard \(101\)\)/);
  assert.match(r.stdout, /^::warning /);
});
