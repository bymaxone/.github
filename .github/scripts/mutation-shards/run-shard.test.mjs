// Tests for the shard deadline. Layer: CI tooling. Run with `node --test` from the repository root.
//
// Stryker is replaced by small fake commands that record their process ids, so every test can show that
// nothing it started is still alive when it ends. No test starts the real tool.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { collect, INCOMPLETE_PREFIX } from './collect.mjs';
import { mergeReports } from './merge.mjs';
import { buildShardConfig, PARTIAL_REPORTER } from './shard-config.mjs';
import { RESERVE_SECONDS, deadlineOf, readProgress, refuseTimeout, runUnderDeadline } from './run-shard.mjs';

const RUN = new URL('./run-shard.mjs', import.meta.url).pathname;
const REPORTER = new URL('./partial-reporter.cjs', import.meta.url).pathname;
const workflow = readFileSync(new URL('../../workflows/mutation-full.yml', import.meta.url), 'utf8');

const scratch = () => mkdtempSync(join(tmpdir(), 'run-shard-'));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A fake Stryker. `mode`: `done` exits 0 at once after writing its report; `hang` runs until stopped;
 * `stubborn` is `hang` and ignores SIGTERM, with a child that ignores it too; `terminates-clean` writes
 * a complete report and exits 0 when it is sent SIGTERM; `slow-exit` exits 0 after `ms` on its own;
 * `leader-dies` exits on SIGTERM while a child with stdio `kidStdio` ignores it, as a package manager does.
 */
function fake(dir, mode, ms = 0, kidStdio = 'inherit') {
  const file = join(dir, 'fake.cjs');
  writeFileSync(
    file,
    `const fs = require('node:fs');
const { spawn } = require('node:child_process');
const dir = ${JSON.stringify(dir)};
const mode = ${JSON.stringify(mode)};
fs.appendFileSync(dir + '/pids', process.pid + '\\n');
fs.appendFileSync(dir + '/started', 'x');
const report = () => fs.writeFileSync(dir + '/reports-stryker.json', '{"files":{}}');
const partial = process.env.BYMAX_PARTIAL_FILE;
if (partial) fs.appendFileSync(partial, JSON.stringify({ planned: 5 }) + '\\n' + JSON.stringify({ id: '1', status: 'Killed' }) + '\\n' + JSON.stringify({ id: '2', status: 'Survived' }) + '\\n');
console.log('fake stryker output');
if (mode === 'done') { report(); process.exit(0); }
if (mode === 'slow-exit') setTimeout(() => { report(); process.exit(0); }, ${ms});
if (mode === 'terminates-clean') process.on('SIGTERM', () => { report(); process.exit(0); });
if (mode === 'leader-dies') {
  process.on('SIGTERM', () => process.exit(0));
  const kid = spawn(process.execPath, ['-e', "require('fs').appendFileSync(" + JSON.stringify(dir + '/pids') + ", process.pid + '\\\\n'); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: ${JSON.stringify(kidStdio)} });
  kid.unref();
}
if (mode === 'stubborn') {
  process.on('SIGTERM', () => {});
  const kid = spawn(process.execPath, ['-e', "require('fs').appendFileSync(" + JSON.stringify(dir + '/pids') + ", process.pid + '\\\\n'); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: 'inherit' });
  kid.unref();
}
setInterval(() => {}, 1000);
`,
  );
  return file;
}

const pidsOf = (dir) => (existsSync(join(dir, 'pids')) ? readFileSync(join(dir, 'pids'), 'utf8').split('\n').filter(Boolean).map(Number) : []);
async function assertNoLiveProcess(dir) {
  for (let i = 0; i < 20 && pidsOf(dir).some(alive); i += 1) await sleep(100);
  for (const pid of pidsOf(dir)) assert.equal(alive(pid), false, `process ${pid} is still alive`);
}

/** Runs the CLI as the workflow does; `leftSeconds` is the time before the deadline, negative when it has passed. */
function cli(dir, command, { leftSeconds, minutes = 3 }) {
  // Fractional on purpose: the CLI accepts it, and a whole second would leave between 0 and 1 s of the margin.
  const started = Date.now() / 1000 - (minutes * 60 - RESERVE_SECONDS - leftSeconds);
  mkdirSync(join(dir, 'reports'), { recursive: true });
  writeFileSync(join(dir, 'reports', 'stryker-shard-1.json'), '{"files":{"old":1}}');
  return spawnSync(
    process.execPath,
    [RUN, '--shard', '1', '--started', String(started), '--timeout-minutes', String(minutes), '--log', join(dir, 'reports/shard-1.log'), '--partial', join(dir, 'reports/shard-1.partial.ndjson'), '--report', join(dir, 'reports/stryker-shard-1.json'), '--marker', join(dir, `reports/${INCOMPLETE_PREFIX}1.json`), '--', ...command],
    { encoding: 'utf8', timeout: 60_000 },
  );
}
const markerOf = (dir) => JSON.parse(readFileSync(join(dir, `reports/${INCOMPLETE_PREFIX}1.json`), 'utf8'));

test('the deadline counts from the job start and keeps the reserve', () => {
  assert.equal(RESERVE_SECONDS, 120);
  assert.equal(deadlineOf(1000, 10), 1000 + 600 - 120);
});

test('a timeout-minutes equal to the reserve is refused, one above it is accepted', () => {
  assert.match(refuseTimeout(2), /no more than the 120 s/);
  assert.equal(refuseTimeout(3), '');
  assert.match(refuseTimeout(0), /positive/);
  assert.match(refuseTimeout(Number.NaN), /positive/);
  assert.equal(spawnSync(process.execPath, [RUN, '--check-timeout', '2']).status, 1);
  assert.equal(spawnSync(process.execPath, [RUN, '--check-timeout', '3']).status, 0);
});

test('a job whose setup already passed the deadline fails with a message and never starts the command', async () => {
  const dir = scratch();
  const r = cli(dir, [process.execPath, fake(dir, 'done')], { leftSeconds: -5 });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /::error title=Shard 1 stopped::The job's setup used the time/);
  assert.equal(existsSync(join(dir, 'started')), false, 'the command was never started');
  assert.equal(existsSync(join(dir, 'reports/stryker-shard-1.json')), false, 'no report is left to be merged');
  assert.deepEqual({ tested: markerOf(dir).tested, planned: markerOf(dir).planned }, { tested: 0, planned: null });
  await assertNoLiveProcess(dir);
  rmSync(dir, { recursive: true });
});

test('a command that finishes before the deadline keeps its exit code, its report and its output in the log', async () => {
  const dir = scratch();
  const r = cli(dir, [process.execPath, fake(dir, 'done')], { leftSeconds: 30 });
  assert.equal(r.status, 0);
  assert.match(readFileSync(join(dir, 'reports/shard-1.log'), 'utf8'), /fake stryker output/);
  assert.match(r.stdout, /fake stryker output/);
  assert.equal(existsSync(join(dir, `reports/${INCOMPLETE_PREFIX}1.json`)), false);
  assert.equal(existsSync(join(dir, 'reports/stryker-shard-1.json')), true, 'its own report is not touched');
  await assertNoLiveProcess(dir);
  rmSync(dir, { recursive: true });
});

test('race, finishing side: a command that exits on its own just before the deadline counts, report and all', async () => {
  const dir = scratch();
  const r = cli(dir, [process.execPath, fake(dir, 'slow-exit', 700)], { leftSeconds: 2 });
  assert.equal(r.status, 0);
  assert.equal(existsSync(join(dir, `reports/${INCOMPLETE_PREFIX}1.json`)), false);
  assert.equal(existsSync(join(dir, 'reports/stryker-shard-1.json')), true);
  await assertNoLiveProcess(dir);
  rmSync(dir, { recursive: true });
});

test('race, stopped side: a command still running at the deadline is red even if it exits 0 on the signal', async () => {
  const dir = scratch();
  const r = cli(dir, [process.execPath, fake(dir, 'terminates-clean')], { leftSeconds: 3 });
  assert.equal(r.status, 1, 'a clean exit after the signal does not undo the stop');
  assert.equal(existsSync(join(dir, 'reports/stryker-shard-1.json')), false, 'its report is removed, so no score can come from it');
  const marker = markerOf(dir);
  assert.deepEqual({ tested: marker.tested, planned: marker.planned }, { tested: 2, planned: 5 });
  assert.match(r.stdout, /::error title=Shard 1 stopped::.*tested 2 of 5 mutants and has no score/);
  await assertNoLiveProcess(dir);
  rmSync(dir, { recursive: true });
});

test('a parent and a child that both ignore SIGTERM are killed with the group, and the output up to then is kept', async () => {
  const dir = scratch();
  const logFile = join(dir, 'log');
  const result = await runUnderDeadline({
    command: [process.execPath, fake(dir, 'stubborn')],
    deadlineMs: Date.now() + 1000,
    logFile,
    partialFile: join(dir, 'partial'),
    graceMs: 300,
    closeWaitMs: 2000,
    env: { ...process.env, BYMAX_PARTIAL_FILE: join(dir, 'partial') },
  });
  assert.equal(result.cut, true);
  assert.equal(pidsOf(dir).length, 2, 'the parent and its child both ran');
  assert.match(readFileSync(logFile, 'utf8'), /fake stryker output/);
  assert.deepEqual({ tested: result.tested, planned: result.planned }, { tested: 2, planned: 5 });
  await assertNoLiveProcess(dir);
  rmSync(dir, { recursive: true });
});

test('only the command\'s own group is signalled: this process and its siblings are untouched', async () => {
  const dir = scratch();
  const bystander = spawnSync(process.execPath, ['-e', "const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' }); c.unref(); console.log(c.pid)"], { encoding: 'utf8' });
  const pid = Number(bystander.stdout.trim());
  assert.equal(alive(pid), true);
  const result = await runUnderDeadline({ command: [process.execPath, fake(dir, 'hang')], deadlineMs: Date.now() + 300, logFile: join(dir, 'log'), partialFile: join(dir, 'p'), graceMs: 200, closeWaitMs: 1000 });
  assert.equal(result.cut, true);
  assert.equal(alive(pid), true, 'a process in another group is not touched');
  assert.equal(alive(process.pid), true);
  process.kill(pid, 'SIGTERM');
  await assertNoLiveProcess(dir);
  rmSync(dir, { recursive: true });
});

test('a command that cannot start fails the shard with its own message', async () => {
  const dir = scratch();
  const r = cli(dir, ['/nonexistent/command'], { leftSeconds: 30 });
  assert.notEqual(r.status, 0);
  rmSync(dir, { recursive: true });
});

// The reporter, loaded as Stryker would: from the caller's installed core, with the plugin api beside it.
function reporterHarness() {
  const dir = scratch();
  const api = join(dir, 'node_modules/@stryker-mutator/core/node_modules/@stryker-mutator/api');
  mkdirSync(api, { recursive: true });
  writeFileSync(join(dir, 'node_modules/@stryker-mutator/core/package.json'), '{"name":"@stryker-mutator/core","main":"index.js"}');
  writeFileSync(join(dir, 'node_modules/@stryker-mutator/core/index.js'), '');
  writeFileSync(join(api, 'package.json'), '{"name":"@stryker-mutator/api","exports":{"./plugin":"./plugin.js"}}');
  writeFileSync(join(api, 'plugin.js'), "exports.PluginKind = { Reporter: 'Reporter' }; exports.declareClassPlugin = (kind, name, injectableClass) => ({ kind, name, injectableClass });");
  const driver = join(dir, 'drive.cjs');
  writeFileSync(
    driver,
    `const { strykerPlugins } = require(${JSON.stringify(REPORTER)});
const [{ name, injectableClass: Reporter }] = strykerPlugins;
const r = new Reporter();
r.onMutationTestingPlanReady({ mutantPlans: [1, 2, 3] });
for (const id of ['1', '2']) r.onMutantTested({ id, status: 'Killed', mutatorName: 'M', replacement: 'x', location: {}, fileName: 'a.ts', duration: 1, killedBy: ['t'], coveredBy: ['t'] });
console.log(name);
`,
  );
  return { dir, driver };
}

test('the reporter appends the plan size and one line per mutant, and nothing else', () => {
  const { dir, driver } = reporterHarness();
  const out = join(dir, 'out.ndjson');
  const r = spawnSync(process.execPath, [driver], { cwd: dir, env: { ...process.env, BYMAX_PARTIAL_FILE: out }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'bymaxPartial');
  assert.deepEqual(readProgress(out), { tested: 2, planned: 3 });
  assert.equal(JSON.parse(readFileSync(out, 'utf8').split('\n')[1]).killedBy, undefined, 'only what the marker and the log need');
  rmSync(dir, { recursive: true });
});

test('a reporter that cannot write warns once and never throws, so the run it watches is unchanged', () => {
  const { dir, driver } = reporterHarness();
  const r = spawnSync(process.execPath, [driver], { cwd: dir, env: { ...process.env, BYMAX_PARTIAL_FILE: join(dir, 'no-such-dir', 'out.ndjson') }, encoding: 'utf8' });
  assert.equal(r.status, 0, 'the run it was part of exits as it would have');
  assert.equal(r.stderr.match(/bymax partial reporter: stopped writing/g)?.length, 1, 'one warning for three writes');
  const none = spawnSync(process.execPath, [driver], { cwd: dir, env: { ...process.env, BYMAX_PARTIAL_FILE: '' }, encoding: 'utf8' });
  assert.equal(none.status, 0);
  assert.equal(none.stderr, '');
  rmSync(dir, { recursive: true });
});

test('the reporter is appended to the caller\'s reporters and plugins, and Stryker\'s default plugins stay when it has none', () => {
  const slice = { files: ['src/a.ts'] };
  const own = buildShardConfig({ plugins: ['@stryker-mutator/jest-runner', './mine.js'] }, slice, 1, 0, false, REPORTER);
  assert.deepEqual(own.plugins, ['@stryker-mutator/jest-runner', './mine.js', REPORTER]);
  assert.deepEqual(own.reporters, ['json', 'clear-text', 'progress-append-only', PARTIAL_REPORTER]);
  const none = buildShardConfig({ testRunner: 'jest' }, slice, 1, 0, false, REPORTER);
  assert.deepEqual(none.plugins, ['@stryker-mutator/*', REPORTER], 'a caller with no plugins keeps the default that loads every @stryker-mutator package');
  const without = buildShardConfig({ plugins: ['x'] }, slice, 1, 0, false);
  assert.deepEqual(without.plugins, ['x'], 'without --partial-reporter nothing is added');
  assert.deepEqual(without.reporters, ['json', 'clear-text', 'progress-append-only']);
});
for (const stdio of ['ignore', 'inherit']) {
  test(`a leader that exits on SIGTERM cannot leave a child that ignores it alive (child stdio ${stdio})`, async () => {
    const dir = scratch();
    const t0 = Date.now();
    const result = await runUnderDeadline({
      command: [process.execPath, fake(dir, 'leader-dies', 0, stdio)],
      deadlineMs: Date.now() + 1000,
      logFile: join(dir, 'log'),
      partialFile: join(dir, 'partial'),
      graceMs: 1500, // longer than the close wait, as with the real limits (10 s and 5 s)
      closeWaitMs: 300,
      env: { ...process.env, BYMAX_PARTIAL_FILE: join(dir, 'partial') },
    });
    assert.equal(result.cut, true);
    assert.equal(pidsOf(dir).length, 2, 'the leader and its child both ran');
    assert.ok(Date.now() - t0 >= 2300, 'the run is not settled before the grace has passed and the group was killed');
    // A killed process lingers as a zombie until init reaps it; a survivor of the old code never goes away.
    await assertNoLiveProcess(dir);
    rmSync(dir, { recursive: true });
  });
}

// The four barriers between a stopped shard and a score. Each test fails if its barrier is removed.
test('barrier 1: a stopped shard leaves no incremental file behind', async () => {
  const dir = scratch();
  cli(dir, [process.execPath, fake(dir, 'hang')], { leftSeconds: 3 });
  assert.equal(existsSync(join(dir, 'started')), true, 'the command did start, so the stop path is the one under test');
  assert.equal(existsSync(join(dir, 'reports/stryker-shard-1.json')), false);
  await assertNoLiveProcess(dir);
  rmSync(dir, { recursive: true });
});

test('barrier 2: collect refuses a shard that has a marker, even next to a report', () => {
  const dir = scratch();
  const art = join(dir, 'mutation-shard-1');
  mkdirSync(art);
  writeFileSync(join(art, 'stryker-shard-1.json'), '{}');
  assert.deepEqual(collect(1, dir).problems, []);
  writeFileSync(join(art, `${INCOMPLETE_PREFIX}1.json`), '{}');
  const { paths, problems } = collect(1, dir);
  assert.deepEqual(paths, []);
  assert.match(problems[0], /shard 1: stopped before it finished/);
  const retry = join(dir, 'mutation-shard-2-retry-x');
  mkdirSync(retry);
  writeFileSync(join(retry, `${INCOMPLETE_PREFIX}2.json`), '{}');
  assert.match(collect(2, dir, '-x').problems.join('\n'), /shard 2: stopped before it finished/, 'the retry artifact too');
  rmSync(dir, { recursive: true });
});

test('barrier 3: merging a split file from a shard that stopped half way is refused by the count check', () => {
  const m = (id, line) => ({ id, status: 'Killed', location: { start: { line, column: 1 }, end: { line, column: 2 } } });
  const plan = {
    shards: [
      { index: 1, files: [], ranges: [{ file: 'src/big.ts', start: 1, end: 10 }] },
      { index: 2, files: [], ranges: [{ file: 'src/big.ts', start: 11, end: 20 }] },
    ],
    splits: { 'src/big.ts': { mutants: 4 } },
  };
  const report = (...mutants) => ({ files: { 'src/big.ts': { mutants } }, testFiles: {} });
  assert.throws(() => mergeReports([report(m('1', 2), m('2', 3)), report(m('3', 12))], plan, {}), /plan counted 4; a mutant was dropped or added/);
});

test('barrier 4: the aggregate job still needs every shard, so one that was stopped keeps it from running', () => {
  const start = workflow.indexOf('\n  aggregate:\n');
  assert.match(workflow.slice(start, start + 400), /\n {4}needs: \[plan, shard\]\n/);
});

test('the shard job notes its start first, runs the command through run-shard, and uploads the marker and the NDJSON both times', () => {
  const jobStart = workflow.indexOf('\n  shard:\n');
  const job = workflow.slice(jobStart, workflow.indexOf('\n  aggregate:\n'));
  assert.ok(job.indexOf('Note when the job started') < job.indexOf('actions/checkout@'), 'before the checkout');
  assert.match(job, /MUTATION_JOB_STARTED=\$\(date \+%s\)/);
  assert.match(job, /node "\$tools\/run-shard\.mjs" --shard "\$SHARD" --started "\$MUTATION_JOB_STARTED" --timeout-minutes "\$TIMEOUT_MINUTES"/);
  assert.doesNotMatch(job, /\| tee "reports\/shard-\$SHARD\.log"/, 'no pipe is left to hold the end of the log');
  assert.match(job, /-- pnpm exec stryker run "\.stryker-shard-\$SHARD\.json" 2>&1; \} 2> "reports\/shard-\$SHARD\.timing"/, 'the command\'s stderr joins its output, so the timing file holds only the time');
  assert.match(job, /--partial-reporter "\$tools\/partial-reporter\.cjs"/);
  for (const name of ['Upload this shard\'s report', 'Upload this shard\'s report again']) {
    const at = job.indexOf(`- name: ${name}\n`);
    const step = job.slice(at, job.indexOf('\n      - ', at + 5) === -1 ? undefined : job.indexOf('\n      - ', at + 5));
    assert.match(step, /reports\/shard-\$\{\{ matrix\.shard \}\}\.partial\.ndjson/, `${name}: the NDJSON`);
    assert.match(step, /reports\/shard-incomplete-\$\{\{ matrix\.shard \}\}\.json/, `${name}: the marker`);
  }
});

test('the plan job refuses a timeout-minutes at or under the reserve, before it plans', () => {
  const start = workflow.indexOf('\n  plan:\n');
  const job = workflow.slice(start, workflow.indexOf('\n  shard:\n'));
  const step = job.slice(job.indexOf('- name: Refuse a timeout-minutes too short'));
  assert.match(step.slice(0, 200), /if: steps\.changed\.outputs\.run == 'true'/, 'it runs only where the tooling was fetched');
  const refuse = job.indexOf('run-shard.mjs" --check-timeout "$TIMEOUT_MINUTES"');
  assert.notEqual(refuse, -1);
  assert.ok(refuse < job.indexOf('Split the files into shards'));
  assert.ok(refuse > job.indexOf('MUTATION_TOOLS='), 'after the tooling is fetched');
});
