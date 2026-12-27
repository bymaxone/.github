// Writes the Stryker config one shard runs with. Layer: CI tooling for mutation-full.yml.
//
//   node shard-config.mjs --config <caller config> --plan plan.json --index N --out <file>
//                         [--concurrency C] [--warm yes] [--partial-reporter <file>]
//
// Stryker's CLI takes no nested option (`--thresholds.break` is rejected), so every per-shard
// override goes through a generated config instead. What a shard changes, and why:
//   mutate          its own slice, a `[` written as `[[]` so Stryker matches it literally; a line
//                   range of a split file is `file:start-end`, whole lines, ends included
//   incremental +   a cold run that still writes its incremental file, which is what gets merged;
//   force           with `--warm yes` there is no `force`, so Stryker reuses the verdicts the file
//                   already holds (the per-pull-request job restores a baseline into it)
//   incrementalFile one file per shard, so shards never share state
//   jsonReporter    one report per shard
//   reporters       json, clear-text and progress-append-only (a line with the mutants tested and the time
//                   elapsed per step of progress, so a shard cancelled by the timeout shows where it stopped):
//                   no html, which nothing downstream reads
//   partial         with `--partial-reporter <file>`, the NDJSON reporter is appended to `reporters` and its file
//                   to the caller's `plugins`; a caller with no `plugins` keeps Stryker's default, which loads
//                   every `@stryker-mutator/*` package and would otherwise be replaced by the one entry
//   thresholds      `break` removed: a slice scores only itself, and the caller's break is
//                   enforced once, on the merged score
import { writeFileSync, existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { encodeMutateEntry, loadStrykerConfig, parseArgs, readJson } from './lib.mjs';

export const PARTIAL_REPORTER = 'bymaxPartial';
export const DEFAULT_PLUGINS = ['@stryker-mutator/*'];

export function buildShardConfig(base, slice, index, concurrency, warm = false, partialReporter = '') {
  const config = { ...base };
  config.mutate = [...slice.files.map(encodeMutateEntry), ...(slice.ranges ?? []).map((r) => `${encodeMutateEntry(r.file)}:${r.start}-${r.end}`)];
  config.incremental = true;
  if (warm) delete config.force;
  else config.force = true;
  config.incrementalFile = `reports/stryker-shard-${index}.json`;
  config.jsonReporter = { ...(base.jsonReporter ?? {}), fileName: `reports/mutation/shard-${index}.json` };
  config.reporters = ['json', 'clear-text', 'progress-append-only'];
  if (partialReporter) {
    config.reporters.push(PARTIAL_REPORTER);
    config.plugins = [...(Array.isArray(base.plugins) ? base.plugins : DEFAULT_PLUGINS), partialReporter];
  }
  if (base.thresholds) {
    const { break: _break, ...rest } = base.thresholds;
    config.thresholds = rest;
  }
  if (concurrency > 0) config.concurrency = concurrency;
  return config;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const index = Number(args.index);
  const plan = readJson(args.plan);
  const slice = plan.shards.find((s) => s.index === index);
  if (!slice) throw new Error(`The plan has no shard ${args.index}.`);
  const concurrency = Number(args.concurrency ?? 0);
  if (!Number.isInteger(concurrency) || concurrency < 0) {
    throw new Error(`concurrency must be a non-negative integer, got '${args.concurrency}'.`);
  }
  if (args.warm !== undefined && args.warm !== 'yes') throw new Error(`warm must be yes when given, got '${args.warm}'.`);
  const config = buildShardConfig(await loadStrykerConfig(args.config), slice, index, concurrency, args.warm === 'yes', args['partial-reporter'] ?? '');
  writeFileSync(args.out, `${JSON.stringify(config, null, 2)}\n`);
  console.log(`Wrote ${args.out}: shard ${index}, ${slice.files.length} files and ${(slice.ranges ?? []).length} line ranges.`);
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(`::error title=Mutation shards::${error.message}`);
    process.exit(1);
  });
}
