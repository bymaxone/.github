// Plans the shards of a cold mutation run: expands the caller's `mutate` globs into the file set,
// then splits it into N balanced, disjoint slices. Layer: CI tooling for mutation-full.yml.
//
//   node plan.mjs --config <stryker config> --shards N --out <dir> [--weights <report.json>]
//
// Writes <dir>/plan.json and prints the shard indices as JSON on the `matrix` output.
//
// The split is deterministic: the same files and weights give the same slices, so a rerun of one
// failed shard sees the slice it had. Weight is the time the previous merged report measured for
// the mutants of the file plus a fixed overhead per mutant; when it has no durations, the test executions those mutants cost
// (`testsCompleted`), then the number of mutants that cost a test run; and bytes of source where
// there is no report. A file the report has no weight for takes the median.
//
// A file heavier than a shard's share is cut into line ranges. Where its mutants lie is read from its
// current source with the caller's own instrumenter (instrument.mjs), so an edit does not stop the
// cut; the report's per-mutant cost is used only when it was measured on that source.
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { MAX_SHARDS } from './last-run-timing.mjs';
import { callerInstrumenter, instrumentHeavy, measuredAsNow, mutantKey, sameMutants } from './instrument.mjs';
import { FINGERPRINT_KEY, TESTED, holdsUnsafeGlob, loadStrykerConfig, mutantSetFingerprint, parseArgs, readJson, resolveFromCaller, strykerVersions } from './lib.mjs';

async function loadMinimatch() {
  const mod = await import(pathToFileURL(resolveFromCaller('minimatch')).href);
  return mod.minimatch ?? mod.default ?? mod;
}

/**
 * Expands `mutate` the way Stryker reads it: positive globs add, `!` globs remove, in order.
 *
 * Stryker resolves both the pattern and each file name to an absolute path before matching, and
 * matches without `dot`, so a hidden file is never selected by a wildcard. Matching the raw pattern
 * against the repository-relative name instead would drop every `./`-prefixed pattern (selecting
 * nothing) and ignore a negated one (so excluded files would come back).
 */
export function expandMutate(patterns, trackedFiles, minimatch, root = process.cwd()) {
  const absolute = (name) => resolve(root, name).split(sep).join('/');
  const set = new Set();
  for (const pattern of patterns) {
    if (/:\d+(-\d+)?(:\d+)?$/.test(pattern)) {
      throw new Error(
        `The mutate pattern '${pattern}' selects a line range, which cannot be split across shards.`,
      );
    }
    const negated = pattern.startsWith('!');
    const glob = absolute(negated ? pattern.slice(1) : pattern);
    for (const file of trackedFiles) {
      if (!minimatch(absolute(file), glob, { dot: false })) continue;
      if (negated) set.delete(file);
      else set.add(file);
    }
  }
  return [...set].sort();
}

// The statuses whose `duration` is a cost the runner paid: the mutant ran tests. A Timeout is one
// of them, and its duration is capped at the timeout. NoCoverage, CompileError and Ignored never ran
// a test, so a duration they carry is not counted.
const RAN_TESTS = new Set(['Killed', 'Survived', 'Timeout', 'RuntimeError']);

// What a mutant costs on top of its `duration`, in ms: the type checker and the round trip to the runner,
// which `duration` does not hold and which a CompileError mutant pays with a duration of zero. Fitted on the
// shard reports of three libraries (4 to 16 shards each). On nest-ai-tokens, whose 12 shards of equal summed
// duration took 1h27 to over 5h50, a shard's wall time correlated 0.52 with its summed durations and 0.91 with
// its count of mutants that are not Ignored. Mean error of the predicted against the real wall time, in
// seconds, by duration alone, by mutant count alone, and by duration plus this cost per mutant: nest-ai-tokens
// 2294, 1546, 1406; nest-config 558, 601, 271; nest-logger 876, 1452, 685. The constant is fitted on three
// libraries, and the blend still ranged 0.73 to 1.39 of the real wall time, so it narrows the spread, not removes it.
export const MUTANT_OVERHEAD_MS = 4000;

/**
 * What each file of a Stryker report cost, as `{ source, weights }`.
 *
 * `duration`: the sum, in milliseconds, of the durations of the mutants that ran tests, plus
 * `MUTANT_OVERHEAD_MS` for every mutant that is not Ignored, because a mutant costs the checker and the
 * runner a fixed time that its duration does not hold. A reused
 * (incremental) mutant keeps the duration of the run that measured it, or has none: the durations
 * that are present are used, and a file with none is left out, so the planner gives it the median.
 *
 * `tests`: when no mutant of the whole report has a duration (Stryker 9 writes none) but mutants carry
 * `testsCompleted`, the sum of `testsCompleted` over the mutants that ran tests: how many test
 * executions the file's mutants cost, which is closer to what the runner pays than the number of
 * mutants, because one mutant of a file everything covers runs far more tests than one of a file
 * only its own spec covers. Still a proxy: a test execution does not always cost the same. The edges,
 * as for durations: the values present are used, so a report where only some mutants carry
 * `testsCompleted` (a reused mutant may not) weighs a file by those; a file whose sum is zero or that
 * has none (every mutant NoCoverage or CompileError, or none carrying the number) is left out, and so
 * is a file the report lacks, so the planner gives both the median of the weights it has instead of
 * packing a cluster of them into one shard as if they were free.
 *
 * `count`: when neither is in the report, the number of mutants that cost a test run, as before.
 */
export function weightsFromReport(report) {
  const files = Object.entries(report.files ?? {});
  const timed = new Map();
  const executed = new Map();
  for (const [file, data] of files) {
    const ran = data.mutants.filter((m) => RAN_TESTS.has(m.status));
    const durations = ran.filter((m) => Number.isFinite(m.duration));
    if (durations.length > 0) {
      const overhead = data.mutants.filter((m) => m.status !== 'Ignored').length * MUTANT_OVERHEAD_MS;
      timed.set(file, durations.reduce((sum, m) => sum + m.duration, 0) + overhead);
    }
    const tests = ran.filter((m) => Number.isFinite(m.testsCompleted)).reduce((sum, m) => sum + m.testsCompleted, 0);
    if (tests > 0) executed.set(file, tests);
  }
  if (timed.size > 0) return { source: 'duration', weights: timed };
  if (executed.size > 0) return { source: 'tests', weights: executed };
  const counted = new Map();
  for (const [file, data] of files) counted.set(file, data.mutants.filter((m) => TESTED.has(m.status)).length);
  return { source: 'count', weights: counted };
}

/**
 * The weight the planner gives a file: the report's, the median of the report's positive weights for a
 * file the report has none for (so unknown files spread across shards instead of weighing nothing), or
 * the file's size when there is no report at all. `sizeOf` is injected so this needs no filesystem.
 */
export function weightFunction(weights, sizeOf) {
  const known = weights ? [...weights.values()].filter((w) => w > 0).sort((a, b) => a - b) : [];
  const median = known.length ? known[Math.floor(known.length / 2)] : 1;
  return (file) => (weights ? (weights.has(file) ? weights.get(file) : median) : sizeOf(file));
}

const UNIT = { duration: 'ms', tests: 'test executions', count: 'mutants', size: 'bytes' };

/** The lines the plan prints: each shard's predicted weight, so a run's walls can be compared with them. */
export function planSummary(source, fileCount, slices) {
  const total = slices.reduce((n, s) => n + s.weight, 0);
  return [
    ...slices.map((s) => `shard ${s.index}: ${s.files.length} files${(s.ranges ?? []).length ? `, ${s.ranges.length} line ranges` : ''}, weight ${s.weight}`),
    `weight source: ${source} (${UNIT[source]}); ${fileCount} files, total weight ${total}`,
    ...(source === 'duration' ? [`predicted shard weights (ms): ${slices.map((s) => s.weight).join(' / ')}`] : []),
  ];
}

/** Longest-processing-time-first. Ties break on path, then on the lowest shard, for determinism. */
export function partition(files, weightOf, shards) {
  const slices = Array.from({ length: shards }, (_, index) => ({ index: index + 1, weight: 0, files: [] }));
  const order = [...files].sort((a, b) => weightOf(b) - weightOf(a) || (a < b ? -1 : 1));
  for (const file of order) {
    const target = slices.reduce((best, s) =>
      s.weight < best.weight || (s.weight === best.weight && s.files.length < best.files.length) ? s : best,
    );
    target.files.push(file);
    target.weight += weightOf(file);
  }
  for (const s of slices) s.files.sort();
  return slices;
}


// What one mutant costs, in the unit the report's weights are in, so that the ranges of a split file
// weigh what the file's own weight is made of.
const MUTANT_COST = {
  duration: (m) =>
    m.status === 'Ignored' ? 0 : MUTANT_OVERHEAD_MS + (RAN_TESTS.has(m.status) && Number.isFinite(m.duration) ? m.duration : 0),
  tests: (m) => (RAN_TESTS.has(m.status) && Number.isFinite(m.testsCompleted) ? m.testsCompleted : 0),
  count: (m) => (TESTED.has(m.status) ? 1 : 0),
};

const lineOf = (m) => {
  const start = m.location?.start?.line;
  const end = m.location?.end?.line;
  return Number.isInteger(start) && Number.isInteger(end) && start >= 1 && end >= start ? { start, end } : null;
};

/**
 * The last line a range must reach: Stryker locates by Babel's lines, which also end at U+2028, U+2029 and a
 * lone CR, so the last mutant can lie past the count of `\n`. A loop, because spreading a list of that size into
 * `Math.max` throws a RangeError past the engine's argument limit.
 */
export function lastLine(source, located) {
  let last = source.split('\n').length;
  for (const m of located) if (m.end > last) last = m.end;
  return last;
}

/**
 * Where to cut a file's mutants into `pieces` line ranges of about equal cost, or `[]` when it cannot
 * be cut. Stryker selects a mutant for `file:s-e` only if its whole location lies inside the lines
 * s to e, so a mutant that crosses a cut belongs to no range and would silently never run. A cut after
 * line c is therefore allowed only where no mutant has start <= c < end, and only where mutants lie on
 * both sides. Returns the cut lines in increasing order; a piece is the lines after one cut up to the next.
 */
export function chooseCuts(located, pieces) {
  const total = located.reduce((n, m) => n + m.cost, 0);
  const free = [...new Set(located.map((m) => m.end))]
    .filter((c) => !located.some((m) => m.start <= c && c < m.end) && located.some((m) => m.start > c))
    .sort((a, b) => a - b)
    .map((c) => ({ line: c, cumulative: located.filter((m) => m.end <= c).reduce((n, m) => n + m.cost, 0) }));
  const cuts = [];
  let previous = 0;
  for (let j = 1; j < pieces; j += 1) {
    const target = (j * total) / pieces;
    const candidates = free.filter((f) => f.line > previous);
    if (candidates.length === 0) break;
    const best = candidates.reduce((a, b) => (Math.abs(b.cumulative - target) < Math.abs(a.cumulative - target) ? b : a));
    cuts.push(best.line);
    previous = best.line;
  }
  return cuts;
}

/**
 * The report's cost of each instrumented mutant, when the report measured this very source and holds
 * these very mutants; otherwise null, and the file's own weight is shared out by mutant count.
 */
function measuredCosts(mutants, entry, cost) {
  if (!sameMutants(mutants, entry.mutants)) return null;
  const byKey = new Map();
  for (const m of entry.mutants) {
    const key = mutantKey(m);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(cost(m));
  }
  return mutants.map((m) => byKey.get(mutantKey(m)).shift());
}

/**
 * Splits each file heavier than total/shards into line ranges, so one file cannot make a shard
 * heavier than a shard's fair share. Returns `{ units, splits, notes }`: `units` is the list to
 * partition (a whole file, or one range of a split file) with the weight of each, and `splits` records,
 * per split file, the mutants the merge must count and the ranges that cover its lines.
 *
 * A file in `instrumented` is cut where its current source has its mutants, and `mutants` is their
 * count. Its ranges weigh the report's per-mutant cost when the report measured that source under the
 * same Stryker config and versions; otherwise each weighs its share, by mutant count, of the file's
 * weight, so that a range is comparable with a whole file of the same report.
 *
 * A file not in `instrumented` is cut only from such a report, because a report of another version has
 * the locations of that version, and a cut chosen from them could cross a mutant of the current one. It
 * otherwise stays whole, as does a file whose mutants have no usable location, and a plan with no
 * report or only the size of the files has nothing to cut by.
 */
export function splitHeavyFiles({ files, weights, source, report, readSource, shards, weightOf, fingerprint, instrumented = null }) {
  const whole = () => ({ units: files.map((file) => ({ key: file, file, weight: weightOf(file) })), splits: Object.create(null), notes: [] });
  if (!weights || !report || !MUTANT_COST[source] || shards < 2) return whole();
  const total = files.reduce((n, f) => n + weightOf(f), 0);
  const fair = total / shards;
  const cost = MUTANT_COST[source];
  const units = [];
  // No prototype, so a file named `__proto__` is a key of the map like any other.
  const splits = Object.create(null);
  const notes = [];
  for (const file of files) {
    const weight = weightOf(file);
    const entry = Object.hasOwn(report.files ?? {}, file) ? report.files[file] : undefined;
    const keepWhole = (why) => {
      if (why) notes.push(`${file} is heavier than a shard's share, but ${why}, so it stays whole.`);
      units.push({ key: file, file, weight });
    };
    if (!(weight > fair) || !entry) {
      keepWhole();
      continue;
    }
    const current = readSource(file);
    const fresh = instrumented?.get(file);
    // Without the instrumenter only the report can say where the mutants are and how many there are.
    // Another Stryker config or version would make the merge fail its count on an unchanged file, and
    // every later run would read the same report and fail again.
    if (!fresh && (typeof fingerprint !== 'string' || report[FINGERPRINT_KEY] !== fingerprint)) {
      keepWhole('the planning report was not shown to come from the same Stryker config and versions');
      continue;
    }
    if (current === undefined || (!fresh && !measuredAsNow(report, fingerprint, file, current))) {
      keepWhole('the planning report was not measured on its current source');
      continue;
    }
    const mutants = fresh ?? entry.mutants;
    const costs = fresh ? (measuredAsNow(report, fingerprint, file, current) ? measuredCosts(fresh, entry, cost) : null) : mutants.map(cost);
    const located = [];
    for (const [i, m] of mutants.entries()) {
      const at = lineOf(m);
      if (!at) break;
      located.push({ ...at, cost: costs ? costs[i] : 1 });
    }
    if (located.length !== mutants.length) {
      keepWhole('its mutants carry no usable location');
      continue;
    }
    const pieces = Math.min(shards, Math.ceil(weight / fair));
    const cuts = chooseCuts(located, pieces);
    if (cuts.length === 0) {
      keepWhole('no line can be cut without crossing a mutant');
      continue;
    }
    const lines = lastLine(current, located);
    const bounds = [0, ...cuts, lines];
    const ranges = [];
    for (let i = 0; i < bounds.length - 1; i += 1) {
      const start = bounds[i] + 1;
      const end = bounds[i + 1];
      const inside = located.filter((m) => m.start >= start && m.end <= end);
      const sum = inside.reduce((n, m) => n + m.cost, 0);
      ranges.push({ file, start, end, weight: costs ? sum : Math.round((weight * sum) / located.length) });
    }
    splits[file] = { mutants: located.length, lines, ranges: ranges.map(({ start, end }) => ({ start, end })) };
    for (const r of ranges) units.push({ key: `${file}:${r.start}-${r.end}`, file, range: { file, start: r.start, end: r.end }, weight: r.weight });
    const basis = costs ? "weighted by the report's cost of each mutant" : "weighted by mutant count from the report's weight of the file";
    notes.push(`${file} is split into ${ranges.length} line ranges: ${ranges.map((r) => `${r.start}-${r.end} (${r.weight})`).join(', ')}; ${located.length} mutants, ${basis}.`);
  }
  return { units, splits, notes };
}

/** Shapes the partition of units into slices: whole files in `files`, line ranges in `ranges`. */
export function toSlices(units, shards) {
  const byKey = new Map(units.map((u) => [u.key, u]));
  return partition(units.map((u) => u.key), (key) => byKey.get(key).weight, shards).map((s) => ({
    index: s.index,
    weight: s.weight,
    files: s.files.filter((k) => !byKey.get(k).range),
    ranges: s.files
      .map((k) => byKey.get(k).range)
      .filter(Boolean)
      .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.start - b.start)),
  }));
}

/**
 * The invariants the plan owes the run: every file in exactly one slice, or, for a split file, its
 * ranges in the slices exactly once and together covering its lines from the first to the last; no
 * slice empty.
 */
export function assertPlan(files, slices, splits = {}) {
  const seen = new Map();
  for (const s of slices) {
    for (const f of s.files) {
      if (seen.has(f)) throw new Error(`${f} is in shards ${seen.get(f)} and ${s.index}.`);
      if (Object.hasOwn(splits, f)) throw new Error(`${f} is split into ranges and is also planned whole in shard ${s.index}.`);
      seen.set(f, s.index);
    }
  }
  for (const [file, split] of Object.entries(splits)) {
    const planned = slices
      .flatMap((s) => (s.ranges ?? []).filter((r) => r.file === file))
      .map((r) => [r.start, r.end])
      .sort((a, b) => a[0] - b[0]);
    const expected = split.ranges.map((r) => [r.start, r.end]);
    let next = 1;
    const contiguous = expected.every(([start, end]) => {
      const ok = start === next && end >= start;
      next = end + 1;
      return ok;
    });
    if (!contiguous || next - 1 !== split.lines) {
      throw new Error(`The ranges of ${file} do not cover lines 1 to ${split.lines} once each.`);
    }
    if (JSON.stringify(planned) !== JSON.stringify(expected)) {
      throw new Error(`The shards do not hold the ranges of ${file} exactly once each.`);
    }
    seen.set(file, 0);
  }
  const missing = files.filter((f) => !seen.has(f));
  if (missing.length > 0 || seen.size !== files.length) {
    throw new Error(`The shards do not cover the mutate set: missing ${missing.join(', ')}.`);
  }
  const empty = slices.filter((s) => s.files.length + (s.ranges ?? []).length === 0).map((s) => s.index);
  if (empty.length > 0) {
    throw new Error(`Shards ${empty.join(', ')} have no file; there are fewer files than shards.`);
  }
}

/** Refuses a shard count the plan cannot honour; `given` is the value as typed, for the message. */
export function checkShards(shards, given = shards) {
  if (!Number.isInteger(shards) || shards < 1 || shards > MAX_SHARDS) {
    throw new Error(`shards must be an integer from 1 to ${MAX_SHARDS}, got '${given}'.`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const shards = Number(args.shards);
  checkShards(shards, args.shards);
  const config = await loadStrykerConfig(args.config);
  const patterns = config.mutate ?? [];
  if (patterns.length === 0) throw new Error(`${args.config} has no mutate patterns to shard.`);

  const tracked = execFileSync('git', ['-c', 'core.quotePath=false', 'ls-files'], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  const files = expandMutate(patterns, tracked, await loadMinimatch());
  const unsafe = files.filter(holdsUnsafeGlob);
  if (unsafe.length > 0) {
    throw new Error(`These files hold a glob, list or extglob character (',', '*', '?', '{', '}', '!', '@(' and '+(') and cannot be passed as a pattern: ${unsafe.join(', ')}`);
  }

  let weights = null;
  let source = 'size';
  let report = null;
  if (args.weights) {
    report = readJson(args.weights);
    ({ source, weights } = weightsFromReport(report));
  }
  const weightOf = weightFunction(weights, (f) => statSync(f).size);

  const readSource = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : undefined);
  const versions = strykerVersions();
  const fingerprint = versions ? mutantSetFingerprint(config, versions) : undefined;
  const instrument = callerInstrumenter(config);
  const { instrumented, notes: control } = await instrumentHeavy({ files, weightOf, shards, report, readSource, fingerprint, instrument });
  const { units, splits, notes } = splitHeavyFiles({ files, weights, source, report, readSource, shards, weightOf, fingerprint, instrumented });
  for (const note of [...control, ...notes]) console.log(note);
  const slices = toSlices(units, shards);
  assertPlan(files, slices, splits);

  if (weights) {
    const absent = [...weights.keys()].filter((f) => !files.includes(f));
    // The dangerous direction: a file the last run mutated that this plan would not.
    for (const f of absent) console.log(`::warning title=Mutation shards::${f} was mutated by the previous run but is not in this plan.`);
  }

  const total = slices.reduce((n, s) => n + s.weight, 0);
  const plan = { source, total, files: files.length, splits, shards: slices };
  mkdirSync(args.out, { recursive: true });
  writeFileSync(join(args.out, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
  for (const line of planSummary(source, files.length, slices)) console.log(line);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${JSON.stringify(slices.map((s) => s.index))}\n`);
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(`::error title=Mutation shards::${error.message}`);
    process.exit(1);
  });
}