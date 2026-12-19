// Every step that starts Stryker turns off V8's fast JSON.stringify path first. Stryker 10 on Node 26 aborts with
// "Zone Allocation failed" while it serializes the checker group request of a large mutant plan, and
// `--no-json-stringify-fast-path` is refused inside NODE_OPTIONS, so a preload applies it. The steps are found by
// scanning every workflow and action for a line that starts Stryker, never from a list, so a new one cannot be missed.
// Layer: CI tooling. The files are parsed by Ruby's Psych and the snippet runs under `bash`, so these tests need
// `ruby`, `bash` and `node`.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test, { after } from 'node:test';

const GITHUB = new URL('../../', import.meta.url).pathname;
const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const parse = (text) => JSON.parse(execFileSync('ruby', ['-e', RUBY], { input: text, encoding: 'utf8' }));

// A line starts Stryker when a command position holds `stryker run`, `pnpm|npm|yarn [run] mutation[:x]`, or the
// caller's `inputs.full-command`. A `#` comment line is dropped, and so is the text inside quotes.
const BOUNDARY = String.raw`(?:^|[\s;{&|(])`;
const STARTS = [
  new RegExp(`${BOUNDARY}(?:\\S*/)?stryker(?:\\.m?js)?\\s+run(?:\\s|$)`),
  new RegExp(`${BOUNDARY}(?:pnpm|npm|yarn)\\s+(?:run\\s+)?mutation(?::[\\w:-]+)?(?:\\s|$)`),
  /^\s*\$\{\{\s*inputs\.full-command\s*\}\}/,
];
// Quoted text is emptied first: `echo "run pnpm mutation"` mentions a command and starts nothing.
const unquoted = (line) => line.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""');
const startsStryker = (line) => !line.trim().startsWith('#') && STARTS.some((re) => re.test(unquoted(line)));

const MARKER = '# Stryker 10 on Node 26 aborts';
const END = 'export NODE_OPTIONS=';
/** The lines from the marker comment to the `export NODE_OPTIONS=` line, or undefined. */
const snippetOf = (run) => {
  const from = run.indexOf(MARKER);
  if (from < 0) return undefined;
  const exportAt = run.indexOf(END, from);
  if (exportAt < 0) return undefined;
  const to = run.indexOf('\n', exportAt);
  return run.slice(from, to < 0 ? run.length : to);
};

/** Every `run` step of a parsed workflow or composite action: `{name, run}`. */
const stepsOf = (document) => [
  ...Object.values(document?.jobs ?? {}).flatMap((job) => job.steps ?? []),
  ...(document?.runs?.steps ?? []),
].filter((s) => typeof s.run === 'string');

/** What is wrong with one step: its Stryker starts, and whether the snippet comes before each of them. */
function problemsIn(file, step) {
  const lines = step.run.split('\n');
  const starts = lines.flatMap((line, i) => (startsStryker(line) ? [i] : []));
  if (starts.length === 0) return { starts: 0, problems: [] };
  const where = (i) => `${file}: step "${step.name}", line ${i + 1}`;
  const problems = [];
  if (step.run.split(MARKER).length !== 2 || snippetOf(step.run) === undefined) {
    problems.push(`${where(starts[0])}: starts Stryker without exactly one preload snippet`);
  } else {
    const before = step.run.indexOf(snippetOf(step.run)) + snippetOf(step.run).length;
    let offset = 0;
    lines.forEach((line, i) => {
      if (starts.includes(i) && offset < before) problems.push(`${where(i)}: starts Stryker before the snippet`);
      offset += line.length + 1;
    });
  }
  return { starts: starts.length, problems };
}

/** Every workflow and composite action under .github, parsed, as `{file, steps}`. */
function repositoryFiles() {
  const files = [];
  const workflows = join(GITHUB, 'workflows');
  for (const name of readdirSync(workflows).sort()) if (/\.ya?ml$/.test(name)) files.push(join(workflows, name));
  const actions = join(GITHUB, 'actions');
  for (const dir of readdirSync(actions).sort()) {
    for (const name of ['action.yml', 'action.yaml']) if (existsSync(join(actions, dir, name))) files.push(join(actions, dir, name));
  }
  return files.map((file) => ({ file: relative(GITHUB, file), steps: stepsOf(parse(readFileSync(file, 'utf8'))) }));
}

const FILES = repositoryFiles();
const SITES = FILES.flatMap(({ file, steps }) => steps.map((step) => ({ file, step, ...problemsIn(file, step) })).filter((s) => s.starts > 0));

test('the scan finds the steps that start Stryker, so it is not reading nothing', () => {
  const files = new Set(SITES.map((s) => s.file));
  for (const expected of ['workflows/node-lib-ci.yml', 'workflows/node-ci.yml', 'workflows/mutation-full.yml', 'workflows/mutation-pr.yml']) {
    assert.ok(files.has(expected), `${expected} has a step that starts Stryker`);
  }
  assert.ok(SITES.length >= 8, `found ${SITES.length} steps`);
});

test('every step that starts Stryker carries the preload snippet first', () => {
  const problems = SITES.flatMap((s) => s.problems);
  assert.deepEqual(problems, []);
});

test('the snippet is the same in every step', () => {
  const snippets = SITES.map((s) => snippetOf(s.step.run));
  assert.ok(snippets.every(Boolean), 'every step carries it');
  assert.equal(new Set(snippets).size, 1, 'one text, so a fix lands in all of them');
});

const PLANTED = (run) => [{ name: 'planted', run }];
const GOOD = (site) => snippetOf(SITES[0].step.run) + '\n' + site;

test('the scan flags a planted step that starts Stryker without the snippet, in every spelling it knows', () => {
  for (const line of [
    'pnpm mutation',
    'pnpm mutation:full',
    'pnpm run mutation',
    'pnpm exec stryker run',
    'pnpm exec stryker run ".stryker-shard-$SHARD.json"',
    'npx stryker run',
    './node_modules/.bin/stryker run',
    '{ time pnpm exec stryker run x 2>&1 | tee log; } \\',
    'cd pkg && pnpm mutation',
    '${{ inputs.full-command }}',
  ]) {
    const [planted] = PLANTED(`set -euo pipefail\n${line}\n`);
    assert.equal(problemsIn('planted.yml', planted).problems.length, 1, line);
  }
});

test('the scan flags a snippet that comes after the line that starts Stryker', () => {
  const [late] = PLANTED(`pnpm mutation\n${snippetOf(SITES[0].step.run)}\n`);
  assert.equal(problemsIn('planted.yml', late).problems.length, 1);
});

test('the scan flags a step with two starts when one of them precedes the snippet', () => {
  const [mixed] = PLANTED(`pnpm mutation:dry-run\n${GOOD('pnpm mutation')}\n`);
  assert.equal(problemsIn('planted.yml', mixed).problems.length, 1);
});

test('the scan accepts a step whose snippet comes first, and a function that starts Stryker later', () => {
  const [ok] = PLANTED(`${GOOD('pnpm mutation')}\n`);
  assert.deepEqual(problemsIn('planted.yml', ok), { starts: 1, problems: [] });
  const [inFunction] = PLANTED(`${snippetOf(SITES[0].step.run)}\nreuse() {\n  pnpm exec stryker run > log\n}\nreuse\n`);
  assert.deepEqual(problemsIn('planted.yml', inFunction), { starts: 1, problems: [] });
});

test('the scan does not take a mention for a start', () => {
  for (const line of [
    '# pnpm mutation',
    'echo "run pnpm mutation to start it"',
    'if [ "$FULL_COMMAND" != "pnpm mutation:full" ]; then',
    'node "$tools/score.mjs" --config stryker.config.json',
    'cp "$1" reports/stryker-incremental.json',
    'echo "::error::stryker run failed"',
  ]) {
    const [text] = PLANTED(`${line}\n`);
    assert.equal(problemsIn('planted.yml', text).starts, 0, line);
  }
});

const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** Runs the snippet under bash, then prints NODE_OPTIONS; `preset` is what the job already carried. */
const optionsAfter = (snippet, preset) => {
  const temp = mkdtempSync(join(tmpdir(), 'mutation-node-options-'));
  dirs.push(temp);
  const env = { PATH: process.env.PATH, RUNNER_TEMP: temp };
  if (preset !== undefined) env.NODE_OPTIONS = preset;
  const out = spawnSync('bash', ['-c', `set -euo pipefail\n${snippet}\nprintf '%s' "$NODE_OPTIONS"`], { env, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  return { options: out.stdout, temp };
};

const snippet = () => snippetOf(SITES[0].step.run);

test('the snippet appends to the NODE_OPTIONS the job already has, and never replaces it', () => {
  const { options } = optionsAfter(snippet(), '--max-old-space-size=3072 --stack-trace-limit=50');
  assert.match(options, /^--max-old-space-size=3072 --stack-trace-limit=50 --require=\S+\.cjs$/);
});

test('with no NODE_OPTIONS before it the value has no leading space', () => {
  const { options } = optionsAfter(snippet(), undefined);
  assert.match(options, /^--require=\S+\.cjs$/);
});

test('Node accepts the resulting NODE_OPTIONS and the preload turns the flag off', () => {
  const { options, temp } = optionsAfter(snippet(), '--max-old-space-size=2048');
  const file = options.match(/--require=(\S+)/)[1];
  assert.ok(file.startsWith(temp), 'the preload is written under RUNNER_TEMP');
  assert.match(readFileSync(file, 'utf8'), /setFlagsFromString\('--no-json-stringify-fast-path'\)/);
  const run = spawnSync(process.execPath, ['-p', 'JSON.stringify({a:[1,{b:2}]})'], {
    env: { PATH: process.env.PATH, NODE_OPTIONS: options },
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '', 'no refused-flag error and no V8 warning');
  assert.equal(run.stdout.trim(), '{"a":[1,{"b":2}]}');
});
