// Lints a library's copy of each script template it adopts with the library's own ESLint and Prettier.
// Layer: CI tooling for script-template-lint.yml.
//
//   node lint-copies.mjs plan --list <file> --templates <dir> [--changed <file>]
//   node lint-copies.mjs check --repo <owner/name> --lib <dir> --list <file> --templates <dir> --only <a,b>
//
// `plan` prints `count=<n>` and `matrix=<json>` lines for $GITHUB_OUTPUT: one entry per public adopter, with the
// templates it adopts. With `--changed`, a file of changed paths, only templates with a changed file count, so a
// pull request lints just the copies it changes. An adopter marked `private` is a notice: this job cannot read it.
//
// `check` runs in a checkout of one library's default branch with its dependencies installed. It lints the
// library's own copies first, then writes the template bytes over them and lints again. A problem the template
// bytes add is a failure; one the library's own copy already has is reported and passes, because the template is
// not what introduced it. Exit code 1 on a failure.
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from '../mutation-shards/lib.mjs';
import { readList, readTemplate } from '../script-family/check-family.mjs';

const NAME = /^[a-z0-9][a-z0-9-]*$/;
const LINTABLE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const PREFIX = '.github/script-templates/';

/** The template names a list of changed paths touches: `.github/script-templates/<name>/...`. */
export function changedTemplates(paths) {
  const names = new Set();
  for (const path of paths) {
    if (!path.startsWith(PREFIX)) continue;
    const parts = path.slice(PREFIX.length).split('/');
    if (parts.length > 1 && NAME.test(parts[0])) names.add(parts[0]);
  }
  return names;
}

/** `{ include, notes }`: one matrix entry per public adopter with its templates, sorted; private adopters as notes. */
export function plan(entries, changed) {
  const repos = new Map();
  const notes = new Set();
  for (const { repo, template, private: hidden } of entries) {
    if (changed && !changed.has(template)) continue;
    if (hidden) {
      notes.add(repo);
      continue;
    }
    if (!repos.has(repo)) repos.set(repo, new Set());
    repos.get(repo).add(template);
  }
  const include = [...repos.keys()].sort().map((repo) => ({ repo, templates: [...repos.get(repo)].sort().join(',') }));
  return { include, notes: [...notes].sort() };
}

/** The files to copy for `templates`, each adopted by `repo` in the list: `[{ target, text }]`, in list order. */
export function copiesFor(entries, repo, templates, dir) {
  const files = [];
  for (const name of templates) {
    if (!NAME.test(name) || !entries.some((e) => e.repo === repo && e.template === name)) {
      throw new Error(`${repo} does not adopt a template named ${JSON.stringify(name)}.`);
    }
    files.push(...readTemplate(dir, name));
  }
  return files;
}

// A tool that never started says nothing about the bytes, so it throws instead of returning an exit code that
// could match the library's own run and read as known.
const run = (bin, args, cwd) => {
  const r = spawnSync(bin, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error(`${bin} did not start: ${r.error.message}`);
  return r;
};

/**
 * Whether the library's package.json declares `tool` as a dependency. A declared tool with no binary means the
 * install did not run, which must fail rather than read as a library that does not use the tool.
 */
const declares = (lib, tool) => {
  const manifest = join(lib, 'package.json');
  if (!existsSync(manifest)) return false;
  const { dependencies, devDependencies } = JSON.parse(readFileSync(manifest, 'utf8'));
  return Object.hasOwn(dependencies ?? {}, tool) || Object.hasOwn(devDependencies ?? {}, tool);
};

/** The tool's binary in the library, or null when the library does not use the tool. */
const binary = (lib, tool) => {
  // Absolute: the tool runs from inside the library, where a relative path would be resolved a second time.
  const bin = resolve(lib, 'node_modules', '.bin', tool);
  if (existsSync(bin)) return bin;
  if (declares(lib, tool)) throw new Error(`${tool} is declared in package.json, but node_modules/.bin/${tool} is missing`);
  return null;
};

/** `items` counted: a Map from each item to how many times it occurs. */
const tally = (items) => {
  const counts = new Map();
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
  return counts;
};

/**
 * ESLint on `files` from `lib`: `{ code, problems }`, `problems` counting each `file\trule\tseverity\tmessage`.
 * The key has no line, so a problem the copy already had matches after the bytes move; the count keeps a second,
 * identical problem from hiding behind the first. `problems` is null when ESLint did not report (a crash or a
 * broken config); `code` is null when the library does not declare ESLint and has no binary for it.
 */
export function eslint(lib, files, exec = run) {
  const bin = binary(lib, 'eslint');
  if (!bin) return { code: null, problems: null };
  const r = exec(bin, ['--format', 'json', '--no-warn-ignored', '--max-warnings', '0', ...files], lib);
  let parsed;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    return { code: r.status ?? 2, problems: null, detail: (r.stderr || r.stdout || '').trim() };
  }
  const keys = [];
  for (const { filePath, messages } of parsed) {
    const file = relative(lib, filePath).split(sep).join('/');
    for (const m of messages) keys.push(`${file}\t${m.ruleId ?? 'fatal'}\t${m.severity}\t${m.message}`);
  }
  return { code: r.status, problems: tally(keys) };
}

/**
 * Prettier on `files` from `lib`: `{ code, problems }`, each problem a file it would change; null as for ESLint.
 * Prettier names a file, not what in it is unformatted, so a file the library's own copy already leaves unformatted
 * is `known` whatever else the template bytes change in it.
 */
export function prettier(lib, files, exec = run) {
  const bin = binary(lib, 'prettier');
  if (!bin) return { code: null, problems: null };
  const r = exec(bin, ['--list-different', ...files], lib);
  if (r.status !== 0 && r.status !== 1) return { code: r.status ?? 2, problems: null, detail: (r.stderr || '').trim() };
  return { code: r.status, problems: tally(r.stdout.split('\n').map((l) => l.trim()).filter(Boolean)) };
}

/**
 * One tool's verdict from its run on the library's own copies (`before`, null when it has none) and on the
 * template bytes (`after`): `{ status: 'pass'|'known'|'fail'|'n/a', added }`. `known` is a nonzero code the
 * library's own copy already gives, with nothing the template adds.
 */
export function verdict(before, after) {
  if (after.code === null) return { status: 'n/a', added: [] };
  if (after.code === 0) return { status: 'pass', added: [] };
  if (after.problems === null) {
    const same = before && before.problems === null && before.code === after.code;
    return { status: same ? 'known' : 'fail', added: [after.detail || `exit code ${after.code}`] };
  }
  const had = before?.problems ?? new Map();
  const added = [...after.problems].filter(([p, n]) => n > (had.get(p) ?? 0)).map(([p]) => p);
  return { status: added.length ? 'fail' : 'known', added };
}

/** Lints the library's copies, writes the template bytes over them, lints again: `{ eslint, prettier }` verdicts. */
export function checkLibrary(lib, files, tools = { eslint, prettier }) {
  const targets = files.map((f) => f.target);
  const lintable = targets.filter((t) => LINTABLE.test(t));
  const present = (list) => list.filter((t) => existsSync(join(lib, t)));
  const lintBefore = present(lintable).length ? tools.eslint(lib, present(lintable)) : null;
  const formatBefore = present(targets).length ? tools.prettier(lib, present(targets)) : null;
  for (const { target, text } of files) {
    mkdirSync(dirname(join(lib, target)), { recursive: true });
    writeFileSync(join(lib, target), text);
  }
  const lintAfter = lintable.length ? tools.eslint(lib, lintable) : { code: null, problems: null };
  return {
    eslint: verdict(lintBefore, lintAfter),
    prettier: verdict(formatBefore, tools.prettier(lib, targets)),
  };
}

// Text from a library's tools reaches a workflow command: no control characters, bounded, and no `::` or `%`,
// so it cannot end the annotation early or start another one.
const clean = (s) =>
  String(s).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/:(?=:)/g, ': ').replace(/%/g, '%25').slice(0, 300);

/** The summary row and the annotations for one library; `failed` is true when either tool failed. */
export function report(repo, sha, count, result) {
  const lines = [];
  for (const tool of ['eslint', 'prettier']) {
    const { status, added } = result[tool];
    const kind = status === 'fail' ? 'error' : status === 'known' ? 'notice' : null;
    if (!kind) continue;
    const what = status === 'fail' ? 'the template bytes add' : "the library's own copy already gives";
    for (const p of added.length ? added : ['a nonzero exit with no new problem']) {
      lines.push(`::${kind} title=script-template-lint::${clean(`${repo} ${tool}: ${what}: ${p.replaceAll('\t', ' | ')}`)}`);
    }
  }
  const row = `| ${repo} | ${sha.slice(0, 12)} | ${count} | ${result.eslint.status} | ${result.prettier.status} |`;
  const failed = result.eslint.status === 'fail' || result.prettier.status === 'fail';
  return { lines, row, failed };
}

const HEADER = '| Library | main SHA | Files | eslint | prettier |\n| --- | --- | --- | --- | --- |\n';

export function main(argv, env = process.env) {
  const [mode, ...rest] = argv;
  const args = parseArgs(rest);
  const entries = readList(readFileSync(args.list, 'utf8'));
  if (mode === 'plan') {
    const changed = args.changed ? changedTemplates(readFileSync(args.changed, 'utf8').split('\n')) : null;
    const { include, notes } = plan(entries, changed);
    for (const repo of notes) {
      console.error(`::notice title=script-template-lint::${repo} is private; this job cannot read it, so its copies are not linted here.`);
    }
    console.log(`count=${include.length}`);
    console.log(`matrix=${JSON.stringify({ include })}`);
    return 0;
  }
  if (mode !== 'check') throw new Error('The mode is `plan` or `check`.');
  const summary = env.GITHUB_STEP_SUMMARY;
  if (summary) appendFileSync(summary, HEADER);
  if (!existsSync(join(args.lib, 'package.json'))) {
    if (summary) appendFileSync(summary, `| ${args.repo} | n/a | 0 | n/a: no package.json | n/a: no package.json |\n`);
    console.log(`${args.repo} has no package.json: nothing here lints its copies.`);
    return 0;
  }
  const files = copiesFor(entries, args.repo, args.only.split(','), args.templates);
  const sha = run('git', ['rev-parse', 'HEAD'], args.lib).stdout.trim();
  const { lines, row, failed } = report(args.repo, sha, files.length, checkLibrary(args.lib, files));
  for (const line of lines) console.log(line);
  if (summary) appendFileSync(summary, `${row}\n`);
  console.log(row);
  return failed ? 1 : 0;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
