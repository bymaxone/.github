// The mutants of a source file as it is now, from the caller's own Stryker instrumenter, with no test
// run. Layer: CI tooling for mutation-full.yml, used by plan.mjs to cut a heavy file the last report
// no longer describes.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FINGERPRINT_KEY } from './lib.mjs';

const silent = () => {};
const off = () => false;
const LOGGER = {
  trace: silent,
  debug: silent,
  info: silent,
  warn: silent,
  error: silent,
  fatal: silent,
  isTraceEnabled: off,
  isDebugEnabled: off,
  isInfoEnabled: off,
  isWarnEnabled: off,
  isErrorEnabled: off,
  isFatalEnabled: off,
};

/**
 * Returns `(file, content) => Promise<mutants>`, shaped like a report's mutants (`mutatorName`,
 * `replacement`, `location` counted from 1).
 *
 * The instrumenter is resolved from beside the caller's `@stryker-mutator/core`, never from the
 * workspace root, so it is the version the run itself will use. It takes the caller's `mutator`
 * plugins and excluded mutations. `ignorers` are not loaded, and they can change which mutants
 * exist, so for a config that lists any the returned function throws.
 */
export function callerInstrumenter(config, cwd = process.cwd()) {
  let loading;
  const load = async () => {
    const core = createRequire(resolve(cwd, 'package.json')).resolve('@stryker-mutator/core');
    const path = createRequire(core).resolve('@stryker-mutator/instrumenter');
    const { Instrumenter } = await import(pathToFileURL(path).href);
    return new Instrumenter(LOGGER);
  };
  const at = (position) => ({ line: position.line + 1, column: position.column + 1 });
  return async (file, content) => {
    if (config.ignorers?.length) throw new Error('the config lists ignorers, which can change which mutants exist');
    loading ??= load();
    const instrumenter = await loading;
    const { mutants } = await instrumenter.instrument([{ name: resolve(cwd, file), mutate: true, content }], {
      plugins: config.mutator?.plugins ?? null,
      excludedMutations: config.mutator?.excludedMutations ?? [],
      ignorers: [],
    });
    return mutants.map(({ mutatorName, replacement, location }) => ({
      mutatorName,
      replacement,
      location: { start: at(location.start), end: at(location.end) },
    }));
  };
}

/** What makes two mutants the same one: where it is, what mutator made it, and what it writes. */
export const mutantKey = (m) =>
  JSON.stringify([m.location?.start?.line, m.location?.start?.column, m.location?.end?.line, m.location?.end?.column, m.mutatorName, m.replacement ?? '']);

/** Whether two lists hold the same mutants, each as many times. */
export function sameMutants(a, b) {
  if (a.length !== b.length) return false;
  const keys = (list) => list.map(mutantKey).sort();
  const other = keys(b);
  return keys(a).every((key, i) => key === other[i]);
}

/** Whether the report measured `file` on its current source, under the same Stryker config and versions. */
export function measuredAsNow(report, fingerprint, file, current) {
  if (typeof fingerprint !== 'string' || report[FINGERPRINT_KEY] !== fingerprint) return false;
  const entry = Object.hasOwn(report.files ?? {}, file) ? report.files[file] : undefined;
  return typeof entry?.source === 'string' && entry.source === current;
}

/**
 * Instruments the current source of every file heavier than a shard's share. Returns
 * `{ instrumented, notes }`; `instrumented` maps a file to its mutants, or is null when the planner
 * must cut from the report alone.
 *
 * The control: where the report measured a file on its current source, the instrumenter must give
 * the report's own mutants for it, or it is not reproducing this caller's Stryker and nothing is cut
 * from it. A heavy unchanged file is checked, or else the unchanged file with the most mutants. A
 * report with no such file leaves nothing to check against, and the notes say so. Any failure to
 * load or run the instrumenter is a note and never fails the plan.
 */
export async function instrumentHeavy({ files, weightOf, shards, report, readSource, fingerprint, instrument }) {
  const none = { instrumented: null, notes: [] };
  if (!report || shards < 2) return none;
  const fair = files.reduce((n, f) => n + weightOf(f), 0) / shards;
  const entryOf = (f) => (Object.hasOwn(report.files ?? {}, f) ? report.files[f] : undefined);
  const heavy = files.filter((f) => weightOf(f) > fair && entryOf(f) && readSource(f) !== undefined);
  if (heavy.length === 0) return none;
  const unchanged = (f) => measuredAsNow(report, fingerprint, f, readSource(f)) && entryOf(f).mutants.length > 0;
  let control = heavy.filter(unchanged);
  if (control.length === 0) {
    control = files
      .filter(unchanged)
      .sort((a, b) => entryOf(b).mutants.length - entryOf(a).mutants.length || (a < b ? -1 : 1))
      .slice(0, 1);
  }
  const instrumented = new Map();
  try {
    for (const file of new Set([...control, ...heavy])) instrumented.set(file, await instrument(file, readSource(file)));
  } catch (error) {
    return {
      instrumented: null,
      notes: [`The current source could not be instrumented (${String(error?.message ?? error).split('\n')[0]}), so only a file unchanged since the report can be split.`],
    };
  }
  const differs = control.filter((f) => !sameMutants(instrumented.get(f), entryOf(f).mutants));
  if (differs.length > 0) {
    return {
      instrumented: null,
      notes: [`Instrumentation control failed: the instrumenter does not give the report's mutants for ${differs.join(', ')}, so only a file unchanged since the report can be split.`],
    };
  }
  const notes = control.length > 0
    ? [`Instrumentation control passed: the instrumenter gives the report's mutants for ${control.join(', ')}.`]
    : ['Instrumentation control not run: the report has no file measured on its current source by the same Stryker config and versions.'];
  return { instrumented, notes };
}
