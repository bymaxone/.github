// Merges the shard incremental files into the one file a single run would have written.
// Layer: CI tooling for mutation-full.yml.
//
//   node merge.mjs --plan plan.json --config <caller config> --out <file> --shards <file>...
//
// Why this is not a plain union. Each shard numbers its tests and its mutants from 0, so ids
// collide across shards, and `coveredBy`/`killedBy` point at test ids. The merge therefore
// renumbers: a test is identified by (spec file, name, location) and gets one id in the merged
// file however many shards ran it; mutants are numbered in file order. The merged file keeps the
// schema Stryker reads back for incremental runs, which is what the per-push job restores.
import { writeFileSync, existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FINGERPRINT_KEY, SHARD_OVERRIDES, loadStrykerConfig, mutantSetFingerprint, parseArgs, readJson, strykerVersions } from './lib.mjs';

// Jest's title placeholders. `%#` and `%$` are a row number and `%%` is one percent sign; every
// other one stands for whatever text the row's value formats to.
const PRINTF = /%[sdifjoOp#$%]/;
const PRINTF_ALL = /(%[sdifjoOp#$%])/;
const PLACEHOLDER_PATTERN = { '%#': '\\d+', '%$': '\\d+', '%%': '%' };
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const titlePattern = (title) =>
  new RegExp(
    `^${title
      .split(PRINTF_ALL)
      .map((part, at) => (at % 2 === 0 ? escapeRegExp(part) : (PLACEHOLDER_PATTERN[part] ?? '.*')))
      .join('')}$`,
    's',
  );
// A symbol as the runner prints it: `Symbol()`. A description may hold one level of parentheses.
const withoutSymbolDescriptions = (text) => text.replace(/Symbol\((?:[^()]|\([^()]*\))*\)/g, 'Symbol()');
// Where the cause is a spec title built from a value of the code under test: a mutant changes the value, so the test's name changes with it.
const TITLE_HINT = 'A test title may interpolate a value that a mutant changes (a string literal, a constant); use a fixed title for it. A killer id in Vitest\'s `<file>#<name>` form is kept as written, so this is not the Vitest form.';
// Vitest records a killer as `<spec file>#<full name>`, with the mutated value already in the name, so no listed test
// carries that id. Stryker writes the same id into its own unsharded report, and the id names the same test there.
const RUNNER_ID = /^[^#]+\.[cm]?[jt]sx?#./s;

/**
 * Keeps an unlisted killer id in the runner's `<file>#<name>` form exactly as written, when the part before the first
 * `#` is a test file its shard lists. A Jest title that merely contains `x.ts#` has no such file before the `#`, so it
 * stays refused. (An id of the merged numbering is a number, so it can never have this form.)
 */
export function keepRunnerId(id, listedFiles) {
  if (!RUNNER_ID.test(id)) return undefined;
  return listedFiles.has(id.slice(0, id.indexOf('#'))) ? id : undefined;
}

const testKey = (t) => `${t.name}\u0000${t.location?.start?.line ?? ''}:${t.location?.start?.column ?? ''}`;

export function mergeReports(shardReports, plan, base) {
  // Every shard may report only files from its own slice. A whole file comes from one shard. A file
  // the plan split into line ranges comes from several, each reporting only mutants inside its own
  // ranges, and the counts must add up to what the planning report held: a mutant that no range
  // selected would otherwise vanish from the merged score without a trace.
  const splits = plan.splits ?? {};
  const owner = new Map();
  const parts = new Map();
  shardReports.forEach((report, i) => {
    const slice = plan.shards.find((s) => s.index === i + 1);
    const whole = new Set(slice.files);
    const ranges = slice.ranges ?? [];
    for (const [file, data] of Object.entries(report.files ?? {})) {
      if (Object.hasOwn(splits, file)) {
        const mine = ranges.filter((r) => r.file === file);
        if (mine.length === 0) throw new Error(`Shard ${i + 1} reports ${file}, which is not in its slice.`);
        for (const m of data.mutants) {
          const at = m.location;
          const inside = mine.some((r) => at && at.start.line >= r.start && at.end.line <= r.end);
          if (!inside) throw new Error(`Shard ${i + 1} reports a mutant of ${file} at line ${at?.start?.line} outside its ranges ${mine.map((r) => `${r.start}-${r.end}`).join(', ')}.`);
        }
        parts.set(file, [...(parts.get(file) ?? []), { shard: i, data }]);
        continue;
      }
      if (!whole.has(file)) throw new Error(`Shard ${i + 1} reports ${file}, which is not in its slice.`);
      if (owner.has(file)) throw new Error(`${file} is reported by shards ${owner.get(file)} and ${i + 1}.`);
      owner.set(file, i + 1);
    }
  });
  for (const [file, split] of Object.entries(splits)) {
    const got = (parts.get(file) ?? []).reduce((n, p) => n + p.data.mutants.length, 0);
    if (got !== split.mutants) {
      throw new Error(`${file} was split into line ranges and its shards report ${got} mutants, but the plan counted ${split.mutants}; a mutant was dropped or added.`);
    }
  }

  // Merged test ids: per spec file, a test's first appearance in shard order fixes its position.
  const specFiles = [...new Set(shardReports.flatMap((r) => Object.keys(r.testFiles ?? {})))].sort();
  const testFiles = Object.create(null);
  const testIdMap = shardReports.map(() => new Map());
  let nextTest = 0;
  for (const spec of specFiles) {
    const byKey = new Map();
    const tests = [];
    shardReports.forEach((report, i) => {
      for (const test of report.testFiles?.[spec]?.tests ?? []) {
        const key = testKey(test);
        if (!byKey.has(key)) {
          const merged = { ...test, id: String(nextTest) };
          nextTest += 1;
          byKey.set(key, merged);
          tests.push(merged);
        }
        testIdMap[i].set(test.id, byKey.get(key).id);
      }
    });
    testFiles[spec] = { ...shardReports.find((r) => r.testFiles?.[spec])?.testFiles[spec], tests };
  }

  // Jest formats an `it.each` title per row, yet the runner may record the unformatted title,
  // placeholders and all, as the id of a test. Such an id stands for every row of that title in
  // the same shard: coverage becomes a superset of the rows, never a guess at one of them.
  // The runner prints a symbol without its description (`Symbol()`) where Jest keeps it
  // (`Symbol(description)`). Both sides are read the same exact way, and an id then names the rows
  // whose names are equal to it; an id no row equals is still refused.
  const rowsOf = (i, title) => {
    const matches = PRINTF.test(title) ? (name) => titlePattern(title).test(name) : (name) => withoutSymbolDescriptions(name) === withoutSymbolDescriptions(title);
    const rows = [];
    for (const data of Object.values(shardReports[i].testFiles ?? {})) {
      for (const test of data.tests ?? []) {
        if (matches(test.name)) rows.push(testIdMap[i].get(test.id));
      }
    }
    return rows;
  };

  const remap = (i, ids, killers = false) => ids?.flatMap((id) => {
    const mapped = testIdMap[i].get(id);
    if (mapped !== undefined) return [mapped];
    const rows = rowsOf(i, String(id));
    if (rows.length === 0 && killers) {
      const kept = keepRunnerId(String(id), new Set(Object.keys(shardReports[i].testFiles ?? {})));
      if (kept !== undefined) return [kept];
    }
    if (rows.length === 0) throw new Error(`Shard ${i + 1} refers to test ${id}, which its testFiles do not list. ${TITLE_HINT}`);
    return rows;
  }).filter((id, at, all) => all.indexOf(id) === at);

  // No prototype: a file named `__proto__` must be a key here, not a write to the prototype.
  const files = Object.create(null);
  let nextMutant = 0;
  const remapMutant = (i, m) => {
    const merged = { ...m, id: String(nextMutant) };
    nextMutant += 1;
    if (m.coveredBy) merged.coveredBy = remap(i, m.coveredBy);
    if (m.killedBy) merged.killedBy = remap(i, m.killedBy, true);
    if (m.testsCompleted !== undefined && Array.isArray(m.testsCompleted)) {
      merged.testsCompleted = remap(i, m.testsCompleted);
    }
    return merged;
  };
  const at = (m) => [m.location?.start?.line ?? 0, m.location?.start?.column ?? 0];
  for (const file of [...new Set([...owner.keys(), ...parts.keys()])].sort()) {
    if (parts.has(file)) {
      // Source order across the ranges, as a run of the whole file would list them.
      const pieces = parts.get(file);
      const first = pieces[0].data;
      const tagged = pieces.flatMap((p) => p.data.mutants.map((m) => ({ i: p.shard, m })));
      tagged.sort((a, b) => at(a.m)[0] - at(b.m)[0] || at(a.m)[1] - at(b.m)[1]);
      files[file] = { ...first, mutants: tagged.map(({ i, m }) => remapMutant(i, m)) };
      continue;
    }
    const i = owner.get(file) - 1;
    const source = shardReports[i].files[file];
    files[file] = { ...source, mutants: source.mutants.map((m) => remapMutant(i, m)) };
  }

  // The run's own metadata, with the options a shard overrode put back to the caller's values.
  const first = shardReports[0];
  const config = { ...(first.config ?? {}) };
  for (const key of SHARD_OVERRIDES) {
    if (key in base) config[key] = base[key];
    else delete config[key];
  }
  const merged = { ...first, files, testFiles, config };
  if (base.thresholds) merged.thresholds = base.thresholds;
  return merged;
}

async function main() {
  const args = parseArgs(process.argv.slice(2), ['shards']);
  const plan = readJson(args.plan);
  const inputs = args.shards ?? [];
  if (inputs.length !== plan.shards.length) {
    throw new Error(`The plan has ${plan.shards.length} shards but ${inputs.length} report files were given.`);
  }
  const base = await loadStrykerConfig(args.config);
  const merged = mergeReports(inputs.map(readJson), plan, base);
  // What the next plan checks before it trusts this report's mutant counts to cut a file by.
  const versions = strykerVersions();
  if (versions) merged[FINGERPRINT_KEY] = mutantSetFingerprint(base, versions);
  writeFileSync(args.out, JSON.stringify(merged));
  const mutants = Object.values(merged.files).reduce((n, f) => n + f.mutants.length, 0);
  console.log(`Merged ${inputs.length} shards: ${Object.keys(merged.files).length} files, ${mutants} mutants.`);
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(`::error title=Mutation shards::${error.message}`);
    process.exit(1);
  });
}
