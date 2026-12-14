import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { readSamples, summaryLines } from './memory.mjs';

const script = (name) => fileURLToPath(new URL(name, import.meta.url));

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'memory-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function stub(bin, name, body) {
  writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}

const line = (avail, rest = '') => `10:00:00 rss_mib=9000 avail_mib=${avail} tmp_mib=1 disk_free_gib=20${rest}`;

test('the summary takes the lowest available memory, the most swap and the largest process of each role', () => {
  const samples = readSamples(
    [line(5000, ' swap_used_mib=0 procs=runner:4000,checker:900'), line(1500, ' swap_used_mib=700 procs=runner:6000,runner:6500,checker:800'), line(3000, ' swap_used_mib=20 procs='), ''].join('\n'),
  );
  assert.deepEqual(summaryLines('shard 6', samples), [
    '- shard 6: lowest available memory 1500 MiB, most swap used 700 MiB; largest process: checker 900 MiB, runner 6500 MiB',
  ]);
});

test('a warning line is added under 1 GiB of available memory, and only there', () => {
  assert.equal(summaryLines('shard 1', readSamples(line(1024))).length, 1);
  assert.deepEqual(summaryLines('shard 1', readSamples(line(1023))).slice(1), ['  - Warning: shard 1 went under 1 GiB of available memory (1023 MiB).']);
  assert.equal(summaryLines('shard 1', readSamples(line(0))).length, 2, 'no memory left is the worst case, not a missing sample');
});

test('a file with no readable sample says so instead of reporting zero', () => {
  for (const text of ['', 'garbage', line('')]) {
    assert.deepEqual(summaryLines('shard 3', readSamples(text)), ['- shard 3: no memory sample was recorded.']);
  }
});

test('the command line orders the shards by number and names each one', (t) => {
  const dir = scratch(t);
  for (const [shard, avail] of [[10, 4000], [2, 500]]) writeFileSync(join(dir, `shard-${shard}.resources`), `${line(avail)}\n`);
  const run = spawnSync('node', [script('./memory.mjs'), join(dir, 'shard-10.resources'), join(dir, 'shard-2.resources')], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.stdout.trim().split('\n'), [
    '- shard 2: lowest available memory 500 MiB',
    '  - Warning: shard 2 went under 1 GiB of available memory (500 MiB).',
    '- shard 10: lowest available memory 4000 MiB',
  ]);
});

test('a label taken from a file name keeps only plain characters', (t) => {
  const dir = scratch(t);
  const paths = ['a b`$(x)<i>.resources', '<>'].map((name) => join(dir, name));
  for (const path of paths) writeFileSync(path, `${line(4000)}\n`);
  const run = spawnSync('node', [script('./memory.mjs'), ...paths], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(
    run.stdout.trim().split('\n').map((l) => l.split(':')[0]).sort(),
    ['- abxi.resources', '- shard ?'],
  );
});

// The sampler against a `ps` and a /proc of its own. A `cwd` is relative to the directory it runs in.
function sample(t, processes) {
  const dir = realpathSync(scratch(t));
  const bin = join(dir, 'bin');
  const proc = join(dir, 'proc');
  mkdirSync(bin);
  mkdirSync(proc);
  writeFileSync(join(proc, 'meminfo'), 'MemTotal: 16384000 kB\nMemAvailable: 2048000 kB\nSwapCached: 0 kB\nSwapTotal: 4194304 kB\nSwapFree: 3145728 kB\n');
  for (const { pid, cwd } of processes) {
    mkdirSync(join(proc, String(pid)));
    if (cwd !== undefined) symlinkSync(join(dir, cwd), join(proc, String(pid), 'cwd'));
  }
  stub(bin, 'ps', `cat <<'PS'\n${processes.map((p) => `${p.pid} ${p.rss} ${p.args}`).join('\n')}\nPS`);
  const run = spawnSync('bash', [script('./sample.sh')], { encoding: 'utf8', cwd: dir, env: { PATH: `${bin}:${process.env.PATH}`, PROC_ROOT: proc } });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

const worker = 'node /x/child-proxy/child-process-proxy-worker.js';

test('a sample records swap in use and tells the test runner from the checker by its sandbox', (t) => {
  const out = sample(t, [
    // Stryker titles its main process, so this is all `ps` shows of it.
    { pid: 10, rss: 204800, args: 'stryker' },
    { pid: 11, rss: 1048576, args: worker, cwd: '.' },
    { pid: 12, rss: 6291456, args: worker, cwd: '.stryker-tmp/sandbox-AbC' },
    { pid: 13, rss: 102400, args: 'node /usr/bin/pnpm exec stryker run .stryker-shard-1.json' },
  ]);
  assert.match(out, / rss_mib=7468 avail_mib=2000 /);
  assert.match(out, / swap_used_mib=1024 procs=stryker:200,checker:1024,runner:6144\n$/);
  assert.deepEqual(summaryLines('shard 1', readSamples(out)), [
    '- shard 1: lowest available memory 2000 MiB, most swap used 1024 MiB; largest process: checker 1024 MiB, runner 6144 MiB, stryker 200 MiB',
  ]);
});

test('with no worker in a sandbox neither is called checker or runner', (t) => {
  const out = sample(t, [
    { pid: 11, rss: 2048, args: worker, cwd: '.' },
    { pid: 12, rss: 4096, args: worker },
  ]);
  assert.match(out, / procs=worker:2,worker:4\n$/);
});

test('the test runner is found in a sandbox under any temporary directory name', (t) => {
  const out = sample(t, [
    { pid: 11, rss: 2048, args: worker, cwd: '.' },
    { pid: 12, rss: 4096, args: worker, cwd: 'build/stryker/sandbox-AbC' },
    { pid: 13, rss: 8192, args: worker, cwd: 'sandbox-DeF' },
  ]);
  assert.match(out, / procs=checker:2,runner:4,runner:8\n$/);
});

test('a sample with no Stryker process still carries every field', (t) => {
  assert.match(sample(t, [{ pid: 1, rss: 1024, args: '/sbin/init' }]), / swap_used_mib=1024 procs=\n$/);
});

// The swap step against stubbed system commands; `calls` is what it asked sudo to do.
function swap(t, { swapKib, freeMib, refuse, leftover, active }) {
  const dir = scratch(t);
  if (leftover) writeFileSync(join(dir, 'mutation-swapfile'), '');
  if (active) writeFileSync(join(dir, 'swaps'), `Filename Type Size Used Priority\n${join(dir, 'mutation-swapfile')} file 1 0 -2\n`);
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(dir, 'meminfo'), swapKib === undefined ? '' : `SwapTotal: ${swapKib} kB\n`);
  const calls = join(dir, 'calls');
  stub(bin, 'swapon', 'echo "swapon $*"');
  stub(bin, 'free', 'echo free-output');
  stub(bin, 'df', `printf 'Filesystem 1M-blocks Used Available Capacity Mounted\\n/dev/x 99999 1 ${freeMib} 1%% /mnt\\n'`);
  stub(bin, 'sudo', `echo "$*" >> '${calls}'\n[ "$1" != '${refuse ?? ''}' ]`);
  const run = spawnSync('bash', [script('./swap.sh')], { encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, PROC_ROOT: dir, SWAP_DIR: dir } });
  assert.equal(run.status, 0, `the swap step never fails the shard: ${run.stderr}`);
  return { out: run.stdout, calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [], file: join(dir, 'mutation-swapfile') };
}

test('the swap step logs the existing swap and adds up to 8 GiB in total', (t) => {
  // A 4 GiB swapfile reports one page short of 4096 MiB.
  const { out, calls, file } = swap(t, { swapKib: 4194300, freeMib: 60000 });
  assert.match(out, /swapon --show\nfree-output\n/);
  assert.deepEqual(calls, [`fallocate -l 4096M ${file}`, `chmod 600 ${file}`, `mkswap ${file}`, `swapon ${file}`]);
  assert.match(out, /swap: added 4096 MiB/);
  assert.deepEqual(swap(t, { swapKib: 0, freeMib: 60000 }).calls[0].split(' ').slice(0, 3), ['fallocate', '-l', '8192M']);
});

test('the swap step adds nothing at the ceiling, on a full disk, or when the swap cannot be read', (t) => {
  for (const [input, said] of [
    [{ swapKib: 8388604, freeMib: 60000 }, /already has 8191 MiB/],
    [{ swapKib: 4194304, freeMib: 14335 }, /has 14335 MiB free and 4096 MiB plus 10240 MiB of reserve/],
    [{ freeMib: 60000 }, /could not be read/],
  ]) {
    const { out, calls } = swap(t, input);
    assert.deepEqual(calls, []);
    assert.match(out, said);
  }
});

test('a free space that is not a number adds nothing', (t) => {
  for (const freeMib of ['-', '1.5T']) {
    const { out, calls } = swap(t, { swapKib: 0, freeMib });
    assert.deepEqual(calls, [], freeMib);
    assert.match(out, /swap: none added, the free space of .* could not be read/);
  }
});

test('a swapfile that already exists or is active is left alone', (t) => {
  for (const state of [{ leftover: true }, { active: true }]) {
    const { out, calls, file } = swap(t, { swapKib: 0, freeMib: 60000, ...state });
    assert.deepEqual(calls, [], 'nothing is created, formatted or removed');
    assert.match(out, /swap: none added, .*mutation-swapfile already exists or is in use/);
    assert.equal(existsSync(file), Boolean(state.leftover));
  }
});

test('a refused command is logged, the file is removed and the shard goes on', (t) => {
  const { out, calls, file } = swap(t, { swapKib: 0, freeMib: 60000, refuse: 'mkswap' });
  assert.match(out, /swap: none added, creating .* failed\./);
  assert.equal(calls.at(-1), `rm -f ${file}`);
});
