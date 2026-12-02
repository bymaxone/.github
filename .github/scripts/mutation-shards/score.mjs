// Scores a merged report with Stryker's own metrics library and enforces the caller's break
// threshold. Layer: CI tooling for mutation-full.yml.
//
//   node score.mjs --report <merged.json> --config <caller config> [--break N]
//                  [--runtime-errors warn|enforce] [--exempt <file>] [--exempt-optional yes]
//
// Every RuntimeError mutant is listed (file:line:column, mutator) as a warning and in the step
// summary, whatever the mode: Stryker leaves them out of the score's denominator, so a run that
// errors on many mutants can score well while measuring little. `--runtime-errors enforce` fails
// on any that `--exempt` does not name, as `[{ "file", "line", "column", "mutator", "reason" }]`, one entry per mutant;
// `warn` (the default) never fails on them. A missing exemption file is an empty list only with
// `--exempt-optional`, since at a path the caller chose it is a typo.
//
// `--break` wins over the config's `thresholds.break`. With neither, the score is reported and
// nothing is enforced, which is what Stryker does too. The comparison is Stryker's: below the
// break fails, equal passes.
import { appendFileSync, existsSync, realpathSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { loadStrykerConfig, parseArgs, readJson, resolveFromCaller } from './lib.mjs';

export async function scoreOf(report) {
  const metrics = await import(pathToFileURL(resolveFromCaller('mutation-testing-metrics')).href);
  return metrics.calculateMutationTestMetrics(report).systemUnderTestMetrics.metrics;
}

/** Every RuntimeError mutant of a report, as `{ file, line, column, mutator }`, in report order. */
export function runtimeErrorsOf(report) {
  return Object.entries(report.files ?? {}).flatMap(([file, data]) =>
    (data.mutants ?? [])
      .filter((m) => m.status === 'RuntimeError')
      .map((m) => ({ file, line: m.location?.start?.line, column: m.location?.start?.column, mutator: m.mutatorName })),
  );
}

const at = (e) => `${e.file}:${e.line}:${e.column} (${e.mutator})`;
// A path in a workflow-command line comes from the caller's report: control characters are removed so that a
// newline in a file name cannot start a second command.
const clean = (text) => stripVTControlCharacters(String(text)).replace(/[\u0000-\u001f\u007f%]/g, ' ').slice(0, 300);

/** Reads the exemption list; each entry names one mutant exactly and carries a reason. */
export function readExemptions(path, optional) {
  if (!existsSync(path)) {
    if (optional) return [];
    throw new Error(`The runtime-error exemption file ${path} does not exist.`);
  }
  const list = readJson(path);
  if (!Array.isArray(list)) throw new Error(`${path} must be a JSON array of { file, line, column, mutator, reason }.`);
  list.forEach((entry, i) => {
    const ok = entry !== null && typeof entry === 'object' && typeof entry.file === 'string' && typeof entry.mutator === 'string'
      && Number.isInteger(entry.line) && Number.isInteger(entry.column) && typeof entry.reason === 'string' && entry.reason.trim() !== '';
    if (!ok) throw new Error(`${path} entry ${i} needs a string file and mutator, integer line and column, and a non-empty reason.`);
  });
  return list;
}

/**
 * Splits the runtime errors into the ones an exemption names and the rest, and the exemptions that matched none.
 * An exemption is spent by the first mutant it matches: mutants that share a file, line, column and mutator (two
 * ConditionalExpression mutants of one expression) need one entry each, so a second sibling is not exempted by the first's.
 */
export function judgeRuntimeErrors(errors, exemptions) {
  const same = (e, x) => e.file === x.file && e.line === x.line && e.column === x.column && e.mutator === x.mutator;
  const spent = exemptions.map(() => false);
  const unexempt = [];
  for (const e of errors) {
    const at = exemptions.findIndex((x, i) => !spent[i] && same(e, x));
    if (at === -1) unexempt.push(e);
    else spent[at] = true;
  }
  return { unexempt, unused: exemptions.filter((_, i) => !spent[i]) };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const report = readJson(args.report);
  const config = await loadStrykerConfig(args.config);
  const fromInput = args.break === undefined || args.break === '' ? undefined : Number(args.break);
  if (fromInput !== undefined && Number.isNaN(fromInput)) throw new Error(`break must be a number, got '${args.break}'.`);
  const threshold = fromInput ?? config.thresholds?.break;

  const m = await scoreOf(report);
  const score = m.mutationScore;
  const line = `Mutation score ${score.toFixed(2)} (killed ${m.killed}, timeout ${m.timeout}, survived ${m.survived}, no coverage ${m.noCoverage}, runtime errors ${m.runtimeErrors}, compile errors ${m.compileErrors}, ignored ${m.ignored}; ${m.totalMutants} mutants)`;
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${line}\n`);
  const mode = args['runtime-errors'] ?? 'warn';
  if (mode !== 'warn' && mode !== 'enforce') throw new Error(`runtime-errors must be warn or enforce, got '${clean(mode)}'.`);
  const errors = runtimeErrorsOf(report);
  const exemptions = args.exempt === undefined || args.exempt === '' ? [] : readExemptions(args.exempt, 'exempt-optional' in args);
  const { unexempt, unused } = judgeRuntimeErrors(errors, exemptions);
  for (const e of errors) console.log(`::warning title=Mutation runtime error::${clean(at(e))} errored instead of being tested.`);
  for (const x of unused) console.log(`::warning title=Mutation runtime error exemption::${clean(at(x))} is exempt but is not a runtime error in this report. Remove it.`);
  if (process.env.GITHUB_STEP_SUMMARY && errors.length > 0) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- Runtime errors (${errors.length}, ${unexempt.length} not exempt):\n${errors.map((e) => `  - ${at(e)}`).join('\n')}\n`);
  }
  let failed = false;
  if (mode === 'enforce' && unexempt.length > 0) {
    console.error(`::error title=Mutation runtime errors::${unexempt.length} runtime error mutant(s) are not named in the exemption file: ${clean(unexempt.slice(0, 5).map(at).join('; '))}${unexempt.length > 5 ? '; ...' : ''}`);
    failed = true;
  }
  if (threshold !== undefined && threshold !== null) {
    if (score < threshold) {
      console.error(`::error title=Mutation score::The merged score ${score.toFixed(2)} is under the break threshold ${threshold}.`);
      failed = true;
    } else console.log(`The merged score is at or above the break threshold ${threshold}.`);
  }
  if (failed) process.exit(1);
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(`::error title=Mutation score::${error.message}`);
    process.exit(1);
  });
}
