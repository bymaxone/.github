// Runs one shard's Stryker under a deadline of its own. Layer: CI tooling for mutation-full.yml.
//
//   node run-shard.mjs --shard N --started <epoch s> --timeout-minutes M --log <file> --partial <ndjson>
//                      --report <incremental file> --marker <file> -- <command> [args...]
//   node run-shard.mjs --check-timeout M
//
// Why: the job's `timeout-minutes` cancels the job, and Stryker writes its incremental file only when
// a run ends, so a shard the timeout cancelled leaves a log and nothing to read. Stopping the shard
// here, before the job is cancelled, leaves the steps after it (summary, upload) time to run.
//
// What it does:
//   - the deadline is `started + timeout-minutes * 60 - RESERVE_SECONDS`, counted from the first step
//     of the job; a job whose setup has already used that time fails at once and never starts Stryker;
//   - the command runs in its own process group and its output is copied to the log and to this
//     process's stdout, so no `tee` outlives it holding the end of the log;
//   - at the deadline, a command that has not exited gets SIGTERM, then SIGKILL after GRACE_SECONDS,
//     both to its own group (never to this process, never by name). A command that had already exited
//     when the deadline came counts as finished, whatever it exited with;
//   - a stopped shard is red: it removes its incremental file, writes the marker (tested and planned
//     mutants, from the NDJSON the reporter keeps) and exits 1. It never reports a score.
//
// The reserve must cover, in order, the longest the job can still need after this script gives up:
//   setup offset   <=   5 s   the first step runs this long after the job started, so the deadline is
//                             that much later in the job's own time than it looks (measured 2-5 s)
//   stop           <=  15 s   SIGTERM, then SIGKILL after GRACE_SECONDS (10 s) unless the whole group is
//                             gone sooner, then at most CLOSE_WAIT_SECONDS (5 s) for the pipes to close
//   write          <=   8 s   marker, summaries and the first upload (measured 3-8 s after the run step)
//   retry upload   <=  70 s   the 60 s wait and the second upload, when the first failed
//   total          <=  98 s   of the 120 s reserve, leaving 22 s
// Raising any term, or adding a step after the run, means raising RESERVE_SECONDS in the same change.
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './lib.mjs';

export const RESERVE_SECONDS = 120;
export const GRACE_SECONDS = 10;
export const CLOSE_WAIT_SECONDS = 5;

/** The deadline, in epoch seconds, of a job that started at `started` with `timeoutMinutes` to live. */
export function deadlineOf(started, timeoutMinutes, reserve = RESERVE_SECONDS) {
  return started + timeoutMinutes * 60 - reserve;
}

/** Why a `timeout-minutes` cannot hold a guarded shard, or '' when it can. */
export function refuseTimeout(timeoutMinutes, reserve = RESERVE_SECONDS) {
  if (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) return `timeout-minutes must be a positive number, got '${timeoutMinutes}'.`;
  if (timeoutMinutes * 60 <= reserve) {
    return `timeout-minutes is ${timeoutMinutes}, which is ${timeoutMinutes * 60} s and no more than the ${reserve} s a shard keeps for stopping Stryker and uploading what it measured, so it would have no time to run. Raise it.`;
  }
  return '';
}

/** `{ tested, planned }` from the reporter's NDJSON; a missing or half-written file counts what can be read. */
export function readProgress(file) {
  let tested = 0;
  let planned = null;
  if (!existsSync(file)) return { tested, planned };
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry?.planned === 'number') planned = entry.planned;
    else if (entry && typeof entry === 'object') tested += 1;
  }
  return { tested, planned };
}

const signalGroup = (pid, signal) => {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false; // The group is already gone.
  }
};

/**
 * Runs `command` and resolves with `{ code, cut, tested, planned }`. `cut` is true when the deadline came
 * while the command was still running; its exit afterwards, clean or not, does not undo that.
 */
export function runUnderDeadline({ command, deadlineMs, logFile, partialFile, graceMs = GRACE_SECONDS * 1000, closeWaitMs = CLOSE_WAIT_SECONDS * 1000, env = process.env }) {
  return new Promise((resolveRun) => {
    const log = createWriteStream(logFile, { flags: 'a' });
    const child = spawn(command[0], command.slice(1), { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env });
    let exited = false;
    let cut = false;
    let code = null;
    let signal = null;
    let open = 2;
    let settled = false;
    const timers = [];
    const finish = () => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      // A grandchild that outlived the group kill can still hold a pipe; this process must not wait on it.
      child.stdout.destroy();
      child.stderr.destroy();
      log.end(() => resolveRun({ code, signal, cut, ...readProgress(partialFile) }));
    };
    const pipe = (stream, sink) => {
      stream.on('data', (chunk) => {
        sink.write(chunk);
        log.write(chunk);
      });
      stream.on('close', () => {
        open -= 1;
        if (open === 0 && exited && !cut) finish();
      });
    };
    pipe(child.stdout, process.stdout);
    pipe(child.stderr, process.stderr);
    child.on('error', (error) => {
      process.stderr.write(`Could not start ${command[0]}: ${error.message}\n`);
      exited = true;
      code = 127;
      finish();
    });
    child.on('exit', (c, s) => {
      exited = true;
      code = c;
      signal = s;
      if (cut) return; // a stopped command is settled by the stop sequence below, after its group is dealt with
      if (open === 0) finish();
      else timers.push(setTimeout(finish, closeWaitMs));
    });
    timers.push(
      setTimeout(
        () => {
          // The state is read before anything is sent: a command that is done at this instant is done.
          if (exited) return;
          cut = true;
          signalGroup(child.pid, 'SIGTERM');
          // The leader may exit on SIGTERM while a child of it (pnpm in front of Stryker) ignores it, so
          // the shard is never settled before the group has been sent SIGKILL: wait for the group to
          // empty, or for the grace to pass, and kill what is left.
          const graceEnd = Date.now() + graceMs;
          const sweep = () => {
            const alive = signalGroup(child.pid, 0);
            if (alive && Date.now() < graceEnd) {
              timers.push(setTimeout(sweep, 50));
              return;
            }
            if (alive) signalGroup(child.pid, 'SIGKILL'); // never into a group id that no process holds any more
            const closed = () => open === 0 && exited;
            const wait = Date.now() + closeWaitMs;
            const settle = () => (closed() || Date.now() >= wait ? finish() : timers.push(setTimeout(settle, 25)));
            settle();
          };
          sweep();
        },
        Math.max(0, deadlineMs - Date.now()),
      ),
    );
  });
}

function writeMarker(file, body) {
  writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
}

async function main() {
  const argv = process.argv.slice(2);
  const split = argv.indexOf('--');
  const args = parseArgs(split === -1 ? argv : argv.slice(0, split));
  if (args['check-timeout'] !== undefined) {
    const why = refuseTimeout(Number(args['check-timeout']));
    if (why) {
      console.error(`::error title=mutation-full::${why}`);
      process.exit(1);
    }
    return;
  }
  const command = split === -1 ? [] : argv.slice(split + 1);
  if (command.length === 0) throw new Error('No command after --.');
  const shard = Number(args.shard);
  const started = Number(args.started);
  const timeoutMinutes = Number(args['timeout-minutes']);
  if (!Number.isInteger(shard) || !Number.isFinite(started) || started <= 0) throw new Error('--shard and --started must be numbers.');
  const why = refuseTimeout(timeoutMinutes);
  if (why) throw new Error(why);
  const { log, partial, report, marker } = args;
  if (!log || !partial || !report || !marker) throw new Error('--log, --partial, --report and --marker are required.');
  const deadline = deadlineOf(started, timeoutMinutes);
  const stop = (reason, progress) => {
    rmSync(report, { force: true });
    writeMarker(marker, { shard, reason, tested: progress.tested, planned: progress.planned, timeoutMinutes, reserveSeconds: RESERVE_SECONDS });
    const of = progress.planned === null ? 'an unknown number of' : String(progress.planned);
    console.log(`::error title=Shard ${shard} stopped::${reason} It tested ${progress.tested} of ${of} mutants and has no score; raise timeout-minutes or the shards count.`);
    process.exit(1);
  };
  if (Date.now() >= deadline * 1000) {
    stop(`The job's setup used the time before Stryker could start: its deadline, ${RESERVE_SECONDS} s before the ${timeoutMinutes} min ceiling, had already passed.`, { tested: 0, planned: null });
  }
  const result = await runUnderDeadline({
    command,
    deadlineMs: deadline * 1000,
    logFile: log,
    partialFile: partial,
    env: { ...process.env, BYMAX_PARTIAL_FILE: partial },
  });
  if (result.cut) stop(`Stryker was still running ${RESERVE_SECONDS} s before the ${timeoutMinutes} min ceiling and was stopped.`, result);
  process.exit(result.code ?? 1);
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(`::error title=Mutation shards::${error.message}`);
    process.exit(1);
  });
}
