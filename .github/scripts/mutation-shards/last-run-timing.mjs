// Warns when the last run of mutation-full came close to its timeout. Layer: CI tooling for mutation-full.yml.
//
//   node last-run-timing.mjs --workflow <file> --branch <name> --timeout-minutes <n> --shards <n> --call <prefix>
//
// Reads the job durations of the newest completed run of the workflow on the default branch, whatever its
// conclusion, and compares the slowest shard of this call with `timeout-minutes`. A caller may run several scoped calls in
// one workflow, each with its own timeout, and every job's name starts with the name of the job that called it: only the
// jobs under `--call` count. Without it nothing can be told apart, so nothing is compared.
//   at 80% or more of the timeout   a warning: "slowest shard took M of T min";
//   at 95% or more, or a shard the timeout cancelled   a stronger warning that names the `shards` count that
//                                   would bring the slowest shard back under 80%.
// A warning and nothing else: the last run may predate the weights the next plan uses, and a failure here
// would block the run that proves the rebalance. Best effort and never fatal: it exits 0 whatever `gh` answers, and
// says in one plain line when it had nothing to compare.
import { appendFileSync, existsSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './lib.mjs';

export const WARN_AT = 0.8;
export const STRONG_AT = 0.95;
// The most jobs GitHub accepts in one job matrix, and so the most shards one call can run.
export const MAX_SHARDS = 256;

const MUTATION_JOB = /Mutation shard \(\d+\)|Full mutation run/;

/**
 * `jobs` is `[{ name, conclusion, minutes }]` for the jobs of one run. Returns null when the run says nothing
 * (no mutation job, or no usable timeout), else `{ tier: 'none' | 'warn' | 'strong', job, minutes, timeoutMinutes,
 * cutShort, shardsToFit }`. A job that timed out, or was cancelled after STRONG_AT of the timeout, counts as exactly the
 * timeout, the least it can have cost; one cancelled earlier (by hand, say) keeps its measured duration, since nothing
 * shows the timeout was the cause.
 * `shardsToFit` is null when no `shards` count up to MAX_SHARDS brings the slowest shard under WARN_AT.
 */
export function assessLastRun(jobs, timeoutMinutes, shards) {
  if (!(timeoutMinutes > 0) || !Number.isFinite(timeoutMinutes)) return null;
  const mutation = jobs.filter((j) => MUTATION_JOB.test(j.name) && Number.isFinite(j.minutes));
  if (mutation.length === 0) return null;
  const measured = mutation.map((j) => {
    const cutShort =
      j.conclusion === 'timed_out' || (j.conclusion === 'cancelled' && j.minutes >= STRONG_AT * timeoutMinutes);
    return { job: j.name, cutShort, minutes: cutShort ? timeoutMinutes : j.minutes };
  });
  const slowest = measured.reduce((a, b) => (b.minutes > a.minutes ? b : a));
  const ratio = slowest.minutes / timeoutMinutes;
  let tier = 'none';
  if (slowest.cutShort || ratio >= STRONG_AT) tier = 'strong';
  else if (ratio >= WARN_AT) tier = 'warn';
  const wanted = Math.ceil((Math.max(1, shards) * slowest.minutes) / (WARN_AT * timeoutMinutes));
  return { tier, ...slowest, timeoutMinutes, shardsToFit: wanted > MAX_SHARDS ? null : wanted };
}

/** The jobs of one call: those whose name starts with the calling job's name and a slash. None without a prefix. */
export function jobsOfCall(jobs, call) {
  if (!call) return [];
  return jobs.filter((j) => j.name.startsWith(`${call} / `));
}

/** The workflow-command line for an assessment, or null when there is nothing to say. */
export function warningLine(found, shards) {
  if (!found || found.tier === 'none') return null;
  const took = Math.round(found.minutes);
  const name = found.job.replace(/^.*? \/ /, '');
  if (found.tier === 'warn') {
    return `::warning title=mutation-full last run::The slowest shard took ${took} of ${found.timeoutMinutes} min in the last run (${name}).`;
  }
  const how = found.cutShort ? 'was cut short by the timeout' : `took ${took} of ${found.timeoutMinutes} min`;
  const fix = found.shardsToFit === null
    ? `No shards count up to ${MAX_SHARDS} brings it under 80% of the timeout; raise timeout-minutes.`
    : `Raise shards from ${shards} to ${found.shardsToFit} or more to bring it under 80% of the timeout, or raise timeout-minutes.`;
  return `::warning title=mutation-full last run::The slowest shard ${how} in the last run (${name}), at the edge of the ${found.timeoutMinutes} min timeout. ${fix}`;
}

/** The line printed when there is no warning: what was compared, or that nothing could be. */
export function plainLine(found) {
  if (!found) return 'No timings of the last run; the timeout check is skipped.';
  return `The slowest shard of the last run took ${Math.round(found.minutes)} of ${found.timeoutMinutes} min, under ${WARN_AT * 100}% of the timeout.`;
}

const gh = (args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

function lastRunJobs(repository, workflow, branch) {
  const runs = JSON.parse(gh([
    'run', 'list', '--repo', repository, '--workflow', workflow, '--branch', branch, '--status', 'completed',
    '--limit', '1', '--json', 'databaseId',
  ]));
  if (runs.length === 0) return [];
  // One job per line, whatever the page count: a run of more than 100 jobs spans several pages.
  const out = gh([
    'api', '--paginate', `repos/${repository}/actions/runs/${runs[0].databaseId}/jobs?per_page=100`,
    '--jq', '.jobs[] | select(.started_at != null and .completed_at != null) | {name, conclusion, started_at, completed_at} | tojson',
  ]);
  return out.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line)).map((j) => ({
    name: j.name,
    conclusion: j.conclusion,
    minutes: (Date.parse(j.completed_at) - Date.parse(j.started_at)) / 60000,
  }));
}

/** Prints the warning, or the plain line when there is none, and returns what it printed. */
export function main(argv, env = process.env) {
  const args = parseArgs(argv);
  const shards = Number(args.shards ?? 1);
  let found = null;
  try {
    const jobs = lastRunJobs(env.GITHUB_REPOSITORY, args.workflow, args.branch);
    found = assessLastRun(jobsOfCall(jobs, args.call), Number(args['timeout-minutes']), shards);
  } catch {
    found = null;
  }
  const warning = warningLine(found, shards);
  const line = warning ?? plainLine(found);
  console.log(line);
  try {
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${line.replace(/^::warning[^:]*::/, '')}\n`);
  } catch {
    // The summary is a courtesy: the line is already in the log, and nothing here may fail the plan step.
  }
  return line;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2));
}
