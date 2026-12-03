// Guards `mutation-pr.yml`, the reusable pull-request mutation gate. Layer: CI tooling.
//
// The workflow is parsed by Ruby's Psych, as the other workflow guards do, and the `run:` script of the
// steps that decide something is executed as written, with the env the workflow gives it. A pull request
// cannot be made to fail a shard on demand in a live run (a reusable call that fails cannot be marked
// expected), so the fail-closed rules are proved here against the real script text instead.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

const text = readFileSync(new URL('../../workflows/mutation-pr.yml', import.meta.url), 'utf8');
const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const doc = JSON.parse(execFileSync('ruby', ['-e', RUBY], { input: text, encoding: 'utf8' }));
const steps = (job) => doc.jobs[job].steps;
const step = (job, pick) => steps(job).find(pick);
const allSteps = Object.entries(doc.jobs).flatMap(([job, j]) => (j.steps ?? []).map((s) => ({ job, ...s })));

// The workflows run on Linux, where `realpath -e` exists; a macOS developer machine has a `realpath` that refuses it, and a
// step that cannot resolve the version file measures whatever it is given. The shim stands in for GNU's only where the
// host lacks it, so the same text is run as written on both.
const SHIM_DIR = mkdtempSync(join(tmpdir(), 'realpath-shim-'));
if (spawnSync('realpath', ['-e', '/']).status !== 0) {
  writeFileSync(
    join(SHIM_DIR, 'realpath'),
    '#!/usr/bin/env python3\nimport os, sys\nargs = [a for a in sys.argv[1:] if a not in ("-e", "--")]\n' +
      'p = args[0]\nif not os.path.exists(p):\n    sys.exit(1)\nprint(os.path.realpath(p))\n',
    { mode: 0o755 },
  );
}
process.on('exit', () => rmSync(SHIM_DIR, { recursive: true, force: true }));

function run(script, env, cwd) {
  const out = mkdtempSync(join(tmpdir(), 'mpr-out-'));
  const outputFile = join(out, 'output');
  writeFileSync(outputFile, '');
  const r = spawnSync('bash', ['-c', script], {
    cwd,
    env: { PATH: `${SHIM_DIR}:${process.env.PATH}`, HOME: process.env.HOME, GITHUB_OUTPUT: outputFile, ...env },
    encoding: 'utf8',
  });
  const outputs = Object.fromEntries(
    readFileSync(outputFile, 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
  rmSync(out, { recursive: true, force: true });
  return { status: r.status, outputs, stdout: r.stdout + r.stderr };
}

test('the workflow is called, never triggered, so a caller cannot reach it by another event', () => {
  const on = doc.on ?? doc.true;
  assert.deepEqual(Object.keys(on), ['workflow_call']);
});

test('no job saves a cache: the baseline is read from the default branch and never written', () => {
  for (const s of allSteps) {
    assert.doesNotMatch(s.uses ?? '', /actions\/cache(\/save)?@/, `${s.job}: ${s.name ?? s.uses} saves or both-ways caches`);
  }
  assert.doesNotMatch(text, /cache\/save|cache-save/, 'no spelling of a cache save');
  const restores = allSteps.filter((s) => /actions\/cache\//.test(s.uses ?? ''));
  assert.ok(restores.length >= 2, 'the plan looks up and the shards restore');
  for (const s of restores) assert.match(s.uses, /actions\/cache\/restore@/);
  assert.equal(allSteps.some((s) => s.job === 'shard' && /cache\/save/.test(s.uses ?? '')), false);
});

test('a caller input reaches a shell only through env', () => {
  for (const s of allSteps) {
    assert.doesNotMatch(s.run ?? '', /\$\{\{\s*inputs\./, `${s.job}: ${s.name} interpolates an input into its script`);
  }
});

test('every job is limited to read permissions, and the result job holds none', () => {
  for (const [name, job] of Object.entries(doc.jobs)) {
    assert.ok(job.permissions, `${name} declares permissions`);
    for (const level of Object.values(job.permissions)) assert.equal(level, 'read');
  }
  assert.deepEqual(doc.jobs['mutation-pr-result'].permissions, {});
});

const refuse = () => step('changes', (s) => s.name === 'Refuse any event but a pull request').run;

test('every event but pull_request is refused, pull_request_target first among them', () => {
  for (const event of ['pull_request_target', 'push', 'workflow_dispatch', 'schedule', 'merge_group', '']) {
    const r = run(refuse(), { EVENT: event });
    assert.equal(r.status, 1, `${event || '(empty)'} is refused`);
  }
  assert.equal(run(refuse(), { EVENT: 'pull_request' }).status, 0);
});

test('the refusal comes before the checkout, so a refused event touches no code', () => {
  const [first, second] = steps('changes');
  assert.equal(first.name, 'Refuse any event but a pull request');
  assert.match(second.uses, /actions\/checkout@/);
});

// The gate, run in a repository shaped like a pull request's merge commit.
function repo(change) {
  const dir = mkdtempSync(join(tmpdir(), 'mpr-repo-'));
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'a.js'), '1\n');
  writeFileSync(join(dir, 'README.md'), 'a\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'pr');
  change(dir);
  git('add', '-A');
  git('commit', '-qm', 'change');
  git('checkout', '-q', 'main');
  // A base that moved after the branch was cut must not read as part of the change.
  writeFileSync(join(dir, 'moved.txt'), 'x\n');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'only-on-main.js'), 'x\n');
  git('add', '-A');
  git('commit', '-qm', 'base moved');
  git('merge', '-q', '--no-ff', '-m', 'merge', 'pr');
  return dir;
}
const changed = (dir, env = {}) =>
  run(step('changes', (s) => s.id === 'changed').run, { GATE_PATHS: 'src/ package.json', NODE_VERSION_FILE: '', GITHUB_WORKSPACE: dir, ...env }, dir);

test('(a) a docs-only pull request measures nothing, whatever moved on the base', () => {
  const dir = repo((d) => writeFileSync(join(d, 'README.md'), 'b\n'));
  const r = changed(dir);
  assert.equal(r.outputs.run, 'false', r.stdout);
  rmSync(dir, { recursive: true, force: true });
});

test('(b) a source change measures', () => {
  const dir = repo((d) => writeFileSync(join(d, 'src', 'a.js'), '2\n'));
  const r = changed(dir);
  assert.equal(r.outputs.run, 'true', r.stdout);
  assert.match(r.stdout, /src\/a\.js/);
  rmSync(dir, { recursive: true, force: true });
});

test('every doubt measures: no first parent, no gate paths, a pathspec git rejects, a bad version file', () => {
  const doc1 = repo((d) => writeFileSync(join(d, 'README.md'), 'b\n'));
  assert.equal(changed(doc1, { GATE_PATHS: '' }).outputs.run, 'true', 'empty gate-paths');
  assert.equal(changed(doc1, { GATE_PATHS: ':(bogus)src/' }).outputs.run, 'true', 'a pathspec git rejects');
  assert.equal(changed(doc1, { NODE_VERSION_FILE: 'missing.nvmrc' }).outputs.run, 'true', 'a version file that is not there');
  assert.equal(changed(doc1, { NODE_VERSION_FILE: '../outside' }).outputs.run, 'true', 'a version file outside the workspace');
  execFileSync('git', ['checkout', '-q', '--orphan', 'lone'], { cwd: doc1 });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'root', '--allow-empty'], { cwd: doc1 });
  assert.equal(changed(doc1).outputs.run, 'true', 'a commit with no parent');
  rmSync(doc1, { recursive: true, force: true });
});

// The setup action refuses an absolute version file, so the gate measures and lets the setup report it. The value is joined
// to the workspace, so a copy at that doubled path inside the workspace is what would make an absolute value look usable.
test('an absolute version file measures, even one that also resolves below the workspace', () => {
  const dir = repo((d) => writeFileSync(join(d, 'README.md'), 'b\n'));
  const abs = join(dir, '.nvmrc');
  mkdirSync(dirname(join(dir, abs)), { recursive: true });
  writeFileSync(join(dir, abs), '24\n');
  const r = changed(dir, { NODE_VERSION_FILE: abs });
  assert.equal(r.outputs.run, 'true', r.stdout);
  assert.match(r.stdout, /is not a regular file inside the workspace/);
  rmSync(dir, { recursive: true, force: true });
});

// The names the gate prints are read by people; git would print a non-ASCII one quoted and escaped.
test('the names it lists are printed as written, not quoted', () => {
  const dir = repo((d) => writeFileSync(join(d, 'src', 'versões.js'), '1\n'));
  const r = changed(dir);
  assert.equal(r.outputs.run, 'true', r.stdout);
  assert.match(r.stdout, /src\/versões\.js/);
  assert.doesNotMatch(r.stdout, /\\303/);
  rmSync(dir, { recursive: true, force: true });
});

test('a version file that moved counts even when the gate paths do not name it', () => {
  const dir = repo((d) => writeFileSync(join(d, '.nvmrc'), '24\n'));
  assert.equal(changed(dir).outputs.run, 'false', 'without the version file named');
  assert.equal(changed(dir, { NODE_VERSION_FILE: '.nvmrc' }).outputs.run, 'true', 'with it named');
  rmSync(dir, { recursive: true, force: true });
});

// A spec that imports nothing from src/ covers no mutant, so the mutation run never runs it and the inventory finds it
// only on the next cold run. The step reads the specs the pull request added or moved, whether or not the gate measures.
const flagStep = () => step('changes', (s) => s.name === 'Flag added specs that import nothing from src');
const flag = (dir, env = {}) => run(flagStep().run, { INVENTORY_MODE: 'warn', INVENTORY_EXEMPT: 'scripts/mutation-inventory.exempt.json', ...env }, dir);
const prWith = (change, prepare = () => {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'mpr-flag-'));
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  mkdirSync(join(dir, 'src'));
  mkdirSync(join(dir, 'test'));
  mkdirSync(join(dir, 'scripts'));
  writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'test', 'old.spec.ts'), "import { a } from '../src/a';\nit('x', () => a);\n");
  writeFileSync(join(dir, 'test', 'old-text.spec.ts'), "import { readFileSync } from 'node:fs';\nit('reads src as text', () => readFileSync('src/a.ts'));\n");
  prepare(dir);
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'pr');
  change(dir, git);
  git('add', '-A');
  git('commit', '-qm', 'change');
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', '-m', 'merge', 'pr');
  return dir;
};
const TEXT_SPEC = "import { readFileSync } from 'node:fs';\nit('reads src as text', () => readFileSync('src/a.ts'));\n";
const IMPORTING_SPEC = "import { a } from '../src/a';\nit('x', () => a);\n";

test('an added spec that imports nothing from src is flagged with a warning that never fails the job, in warn and in enforce mode', () => {
  const dir = prWith((d) => writeFileSync(join(d, 'test', 'scan.spec.ts'), TEXT_SPEC));
  const warn = flag(dir);
  assert.equal(warn.status, 0, warn.stdout);
  assert.match(warn.stdout, /::warning title=mutation-pr::.*test\/scan\.spec\.ts/);
  const enforce = flag(dir, { INVENTORY_MODE: 'enforce' });
  assert.equal(enforce.status, 0, enforce.stdout);
  assert.match(enforce.stdout, /::warning title=mutation-pr::.*test\/scan\.spec\.ts/);
  assert.doesNotMatch(enforce.stdout, /::error/, 'a text heuristic never blocks: a helper can reach src, and a spec outside the unit suite cannot be exempted');
  assert.equal(flag(dir, { INVENTORY_MODE: 'off' }).stdout.includes('scan.spec.ts'), false, 'off says nothing');
  rmSync(dir, { recursive: true, force: true });
});

test('a spec that imports from src, one the exempt file names, and a document are not flagged', () => {
  const dir = prWith(
    (d) => {
      writeFileSync(join(d, 'test', 'uses.spec.ts'), IMPORTING_SPEC);
      writeFileSync(join(d, 'test', 'exempted.spec.ts'), TEXT_SPEC);
      writeFileSync(join(d, 'test', 'notes.md'), 'x\n');
      mkdirSync(join(d, 'src', 'sub'));
      writeFileSync(join(d, 'src', 'sub', 'near.spec.ts'), "import { b } from './b';\nit('x', () => b);\n");
    },
    (d) => writeFileSync(join(d, 'scripts', 'mutation-inventory.exempt.json'), JSON.stringify([{ file: 'test/exempted.spec.ts', reason: 'reads src as text' }])),
  );
  const r = flag(dir, { INVENTORY_MODE: 'enforce' });
  assert.equal(r.status, 0, r.stdout);
  assert.doesNotMatch(r.stdout, /::(warning|error)/);
  rmSync(dir, { recursive: true, force: true });
});

test('a spec moved without its src import is flagged under its new path, and an exempt entry for the old path does not follow it', () => {
  const dir = prWith(
    (d, git) => {
      mkdirSync(join(d, 'moved'));
      git('mv', 'test/old-text.spec.ts', 'moved/old-text.spec.ts');
    },
    (d) => writeFileSync(join(d, 'scripts', 'mutation-inventory.exempt.json'), JSON.stringify([{ file: 'test/old-text.spec.ts', reason: 'reads src as text' }])),
  );
  const r = flag(dir);
  assert.match(r.stdout, /::warning title=mutation-pr::.*moved\/old-text\.spec\.ts/);
  rmSync(dir, { recursive: true, force: true });
});

test('a spec whose name git would quote is still read and flagged, with the name shown whole', () => {
  // git prints a name holding a double quote, a backslash or a tab inside quotes, so a line-by-line read finds no such file.
  const names = ['we"ird.spec.ts', 'back\\slash.spec.ts'];
  const dir = prWith((d) => names.forEach((n) => writeFileSync(join(d, 'test', n), TEXT_SPEC)));
  const r = flag(dir);
  assert.equal(r.status, 0, r.stdout);
  for (const n of names) assert.ok(r.stdout.includes(`test/${n} is a new or moved spec that imports nothing from src`), `${n} is flagged: ${r.stdout}`);
  rmSync(dir, { recursive: true, force: true });
});

test('a spec that imports from src and is merely moved is not flagged; nothing is read when there is no first parent', () => {
  const dir = prWith((d, git) => {
    mkdirSync(join(d, 'moved'));
    git('mv', 'test/old.spec.ts', 'moved/old.spec.ts');
  });
  assert.doesNotMatch(flag(dir).stdout, /::warning/);
  execFileSync('git', ['checkout', '-q', '--orphan', 'lone'], { cwd: dir });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'root', '--allow-empty'], { cwd: dir });
  const r = flag(dir, { INVENTORY_MODE: 'enforce' });
  assert.equal(r.status, 0, r.stdout);
  rmSync(dir, { recursive: true, force: true });
});

test('a spec that imports the src barrel, with no trailing slash, reaches src and is not flagged', () => {
  for (const line of ["import { a } from '../src';", 'import { a } from "src";', "const { a } = require('../../src');", "const a = await import('../src');"]) {
    const dir = prWith((d) => writeFileSync(join(d, 'test', 'barrel.spec.ts'), `${line}\nit('x', () => a);\n`));
    const r = flag(dir, { INVENTORY_MODE: 'enforce' });
    assert.equal(r.status, 0, `${line}: ${r.stdout}`);
    assert.doesNotMatch(r.stdout, /::(warning|error)/, line);
    rmSync(dir, { recursive: true, force: true });
  }
  const dir = prWith((d) => writeFileSync(join(d, 'test', 'near.spec.ts'), "import { a } from '../source';\nit('x', () => a);\n"));
  assert.match(flag(dir).stdout, /::warning/, 'a specifier that only starts with src is not src');
  rmSync(dir, { recursive: true, force: true });
});

test('exempt entries are matched in the form --relative prints, relative to the working directory, as the inventory reads them', () => {
  // The inventory resolves Jest's spec paths against the working directory, so an entry is `test/x.spec.ts`, not `pkg/test/x.spec.ts`.
  for (const [entry, flagged] of [['test/x.spec.ts', false], ['pkg/test/x.spec.ts', true]]) {
    const dir = prWith(
      (d) => writeFileSync(join(d, 'pkg', 'test', 'x.spec.ts'), TEXT_SPEC),
      (d) => {
        mkdirSync(join(d, 'pkg', 'test'), { recursive: true });
        mkdirSync(join(d, 'pkg', 'scripts'), { recursive: true });
        writeFileSync(join(d, 'pkg', 'scripts', 'mutation-inventory.exempt.json'), JSON.stringify([{ file: entry, reason: 'reads src as text' }]));
      },
    );
    const r = flag(join(dir, 'pkg'));
    assert.equal(/::warning/.test(r.stdout), flagged, `${entry}: ${r.stdout}`);
    if (flagged) assert.match(r.stdout, /::warning title=mutation-pr::test\/x\.spec\.ts /, 'the name is printed working-directory-relative');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a non-ASCII spec name is read and reported as written', () => {
  const dir = prWith((d) => writeFileSync(join(d, 'test', 'versões.spec.ts'), TEXT_SPEC));
  assert.match(flag(dir).stdout, /test\/versões\.spec\.ts/);
  rmSync(dir, { recursive: true, force: true });
});

// The check to require. Every cell of the table is a way a run can end.
const result = (env) => run(step('mutation-pr-result', (s) => s.env).run, env);
const ok = 'success';

test('(c) the result passes only when nothing needed measuring or everything that measures succeeded', () => {
  assert.equal(result({ CHANGES: ok, RUN: 'false', PLAN: 'skipped', SHARD: 'skipped', AGGREGATE: 'skipped' }).status, 0, 'nothing to measure');
  assert.equal(result({ CHANGES: ok, RUN: 'true', PLAN: ok, SHARD: ok, AGGREGATE: ok }).status, 0, 'measured and passed');
});

test('(c) a failed, cancelled or skipped job fails the result when the gate said to measure', () => {
  const states = ['failure', 'cancelled', 'skipped', ''];
  for (const job of ['PLAN', 'SHARD', 'AGGREGATE']) {
    for (const state of states) {
      const env = { CHANGES: ok, RUN: 'true', PLAN: ok, SHARD: ok, AGGREGATE: ok, [job]: state };
      assert.equal(result(env).status, 1, `${job}=${state || '(empty)'} with run=true`);
    }
  }
});

test('(c) a gate that did not succeed, or that answered neither true nor false, fails the result', () => {
  for (const state of ['failure', 'cancelled', 'skipped', '']) {
    // A refused event fails `changes` and leaves its output empty, with the later jobs skipped.
    const env = { CHANGES: state, RUN: '', PLAN: 'skipped', SHARD: 'skipped', AGGREGATE: 'skipped' };
    assert.equal(result(env).status, 1, `changes=${state || '(empty)'}`);
    assert.equal(result({ ...env, RUN: 'false' }).status, 1, `changes=${state || '(empty)'} even with run=false`);
  }
  for (const answer of ['', 'maybe', 'TRUE', '1']) {
    assert.equal(result({ CHANGES: ok, RUN: answer, PLAN: ok, SHARD: ok, AGGREGATE: ok }).status, 1, `run='${answer}'`);
  }
});

test('the result job always runs and waits on every job that can fail', () => {
  const job = doc.jobs['mutation-pr-result'];
  assert.equal(job.if, 'always()');
  assert.equal(job.name, 'mutation-pr-result');
  assert.deepEqual([...job.needs].sort(), ['aggregate', 'changes', 'plan', 'shard']);
  const env = step('mutation-pr-result', (s) => s.env).env;
  for (const [key, source] of Object.entries({
    CHANGES: 'needs.changes.result',
    RUN: 'needs.changes.outputs.run',
    PLAN: 'needs.plan.result',
    SHARD: 'needs.shard.result',
    AGGREGATE: 'needs.aggregate.result',
  })) {
    assert.equal(env[key], `\${{ ${source} }}`);
  }
});

test('a job that measures needs the gate, and the shard needs the plan', () => {
  for (const name of ['plan', 'shard', 'aggregate']) assert.match(String(doc.jobs[name].if), /needs\.changes\.outputs\.run == 'true'/);
  assert.ok([].concat(doc.jobs.shard.needs).includes('plan'));
  assert.ok([].concat(doc.jobs.aggregate.needs).includes('shard'));
  assert.equal(doc.jobs.shard.strategy['fail-fast'], false);
});

test('the shards run warm only from the baseline the plan named, and with the slice cut after', () => {
  const run1 = step('shard', (s) => s.name === 'Run this shard').run;
  assert.match(run1, /--warm yes/);
  assert.match(run1, /slice-report\.mjs/);
  assert.ok(run1.indexOf('stryker run') < run1.indexOf('slice-report.mjs'), 'the cut follows the run');
  const restore = step('shard', (s) => s.name === 'Restore the baseline the plan found');
  assert.equal(restore.with.key, '${{ needs.plan.outputs.baseline }}', 'exactly the entry the plan found');
});

test('the runtime-errors input offers only the modes the scorer accepts', () => {
  const offered = [...(doc.on ?? doc.true).workflow_call.inputs['runtime-errors'].description.matchAll(/`([a-z-]+)`/g)]
    .map((m) => m[1])
    .filter((w) => w !== 'runtime-errors-exempt')
    .sort();
  const score = readFileSync(new URL('../mutation-shards/score.mjs', import.meta.url), 'utf8');
  const accepted = score.match(/runtime-errors must be (\w+) or (\w+),/).slice(1).sort();
  assert.deepEqual(offered, accepted);
});

// A warm shard reuses the baseline's verdicts, and Stryker's incremental mode does not see a change of a
// test helper, the TypeScript configuration or the dependencies. The plan decides whether the baseline
// may be used, from the files that changed between the commit it was made from and this merge commit.
const KEY_HASH = 'a'.repeat(64);
const verdictsStep = () => step('plan', (s) => s.id === 'verdicts');

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
}

/** A repository with a baseline commit, then a merge commit that applies `change`; returns the baseline's key. */
function repoWith(change) {
  const dir = mkdtempSync(join(tmpdir(), 'mpr-verdicts-'));
  git(dir, 'init', '-q', '-b', 'main');
  mkdirSync(join(dir, 'test', 'helpers'), { recursive: true });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { build: 'tsc', mutation: 'stryker run' }, dependencies: { a: '1.0.0' } }));
  writeFileSync(join(dir, 'tsconfig.json'), '{}');
  writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lock: 1\n');
  writeFileSync(join(dir, 'test', 'helpers', 'setup.ts'), 'export const ok = true;\n');
  writeFileSync(join(dir, 'test', 'a.spec.ts'), 'it("a", () => {});\n');
  writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'baseline');
  const base = git(dir, 'rev-parse', 'HEAD');
  change(dir);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'pull request');
  return { dir, key: `stryker-incremental-${KEY_HASH}-${base}-full-1-1` };
}

function plan(dir, env) {
  const tmp = mkdtempSync(join(tmpdir(), 'mpr-tmp-'));
  const summary = join(tmp, 'summary');
  writeFileSync(summary, '');
  const r = run(verdictsStep().run, { RUNNER_TEMP: tmp, GITHUB_STEP_SUMMARY: summary, SERVER_URL: 'https://github.com', GH_TOKEN: 't', PREFIX: '', INVENTORY_EXEMPT: 'scripts/mutation-inventory.exempt.json', INVENTORY_JEST_CONFIG: 'jest.config.ts', ...env }, dir);
  rmSync(tmp, { recursive: true, force: true });
  return r;
}

test('the plan hands the shards the baseline only after the verdict files were compared', () => {
  const baseline = doc.jobs.plan.outputs.baseline;
  assert.ok(verdictsStep(), 'the plan job has no step that compares the verdict files, so a changed test helper still gets the baseline');
  assert.match(baseline, /steps\.verdicts\.outputs\.baseline/);
  assert.doesNotMatch(baseline, /cache-matched-key/);
});

test('a baseline is dropped when a verdict file changed since the commit it was made from', () => {
  const cases = {
    'a test helper': (d) => writeFileSync(join(d, 'test', 'helpers', 'setup.ts'), 'export const ok = false;\n'),
    'the lockfile alone': (d) => writeFileSync(join(d, 'pnpm-lock.yaml'), 'lock: 2\n'),
    'tsconfig': (d) => writeFileSync(join(d, 'tsconfig.json'), '{"strict":true}'),
    'a dependency': (d) => writeFileSync(join(d, 'package.json'), JSON.stringify({ name: 'x', scripts: { build: 'tsc', mutation: 'stryker run' }, dependencies: { a: '2.0.0' } })),
    'the mutation script': (d) => writeFileSync(join(d, 'package.json'), JSON.stringify({ name: 'x', scripts: { build: 'tsc', mutation: 'stryker run --x' }, dependencies: { a: '1.0.0' } })),
  };
  for (const [name, change] of Object.entries(cases)) {
    const { dir, key } = repoWith(change);
    const r = plan(dir, { MATCHED: key });
    assert.equal(r.outputs.baseline, '', `${name}: ${r.stdout}`);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a baseline is kept when only source, a spec or a script that is not mutation changed', () => {
  const cases = {
    'a source file': (d) => writeFileSync(join(d, 'src', 'a.ts'), 'export const a = 2;\n'),
    'a spec': (d) => writeFileSync(join(d, 'test', 'a.spec.ts'), 'it("a", () => { 1; });\n'),
    'the build script': (d) => writeFileSync(join(d, 'package.json'), JSON.stringify({ name: 'x', scripts: { build: 'tsc -b', mutation: 'stryker run' }, dependencies: { a: '1.0.0' } })),
  };
  for (const [name, change] of Object.entries(cases)) {
    const { dir, key } = repoWith(change);
    const r = plan(dir, { MATCHED: key });
    assert.equal(r.outputs.baseline, key, `${name}: ${r.stdout}`);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a baseline is dropped when it cannot be tied to a commit that is here or can be told apart', () => {
  const { dir, key } = repoWith((d) => writeFileSync(join(d, 'src', 'a.ts'), 'export const a = 2;\n'));
  const cases = {
    'no baseline': { MATCHED: '' },
    'a key without a commit': { MATCHED: `stryker-incremental-${KEY_HASH}-nothing` },
    'a commit nobody has': { MATCHED: `stryker-incremental-${KEY_HASH}-${'b'.repeat(40)}-full-1-1` },
    'a working directory that is not the root': { MATCHED: key, PREFIX: 'packages/auth/' },
  };
  for (const [name, env] of Object.entries(cases)) {
    const r = plan(dir, env);
    assert.equal(r.outputs.baseline, '', `${name}: ${r.stdout}`);
  }
  rmSync(dir, { recursive: true, force: true });
});

test('the plan passes the caller\'s Node version file to the predicate, so a change to only that file drops the baseline', () => {
  assert.equal(verdictsStep().env.NODE_VERSION_FILE, '${{ inputs.node-version-file }}');
  const { dir, key } = repoWith((d) => writeFileSync(join(d, '.nvmrc'), '24\n'));
  assert.equal(plan(dir, { MATCHED: key, NODE_VERSION_FILE: '.nvmrc' }).outputs.baseline, '', 'the file is named');
  assert.equal(plan(dir, { MATCHED: key, NODE_VERSION_FILE: '' }).outputs.baseline, key, 'no file is named: an unrelated file');
  rmSync(dir, { recursive: true, force: true });
});

// The selftest runs the real predicate on its own pull request's change instead of listing the files again, so
// it excuses a cold measured call exactly where the plan drops the baseline. Run here as written, for every
// path that triggers the selftest and for the manifest changes the plan tells apart.
test('the selftest excuses a cold measured call exactly where the plan drops the baseline', () => {
  const selftest = JSON.parse(
    execFileSync('ruby', ['-e', RUBY], { input: readFileSync(new URL('../../workflows/mutation-pr-selftest.yml', import.meta.url), 'utf8'), encoding: 'utf8' }),
  );
  const assertion = Object.values(selftest.jobs).flatMap((j) => j.steps ?? []).find((st) => (st.run ?? '').includes('MEASURED_BASELINE'));
  assert.ok(assertion, 'the selftest no longer checks the measured baseline');
  const real = readFileSync(new URL('../../workflows/mutation-pr.yml', import.meta.url), 'utf8');
  const manifest = (patch) => (d) => writeFileSync(join(d, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', scripts: { build: 'tsc', mutation: 'stryker run' }, dependencies: { a: '1.0.0' }, ...patch }));
  const on = selftest.on ?? selftest.true;
  const cases = Object.fromEntries(on.pull_request.paths.map((path) => [path.replace('**', 'sample.txt'), null]));
  assert.ok(Object.keys(cases).length >= 5, 'the selftest lists too few paths to say anything about them');
  for (const path of Object.keys(cases)) {
    cases[path] = (d) => {
      mkdirSync(join(d, path, '..'), { recursive: true });
      if (path === 'package.json') manifest({ dependencies: { a: '2.0.0' } })(d);
      else writeFileSync(join(d, path), `changed ${path}\n`);
    };
  }
  cases['package.json: the version only'] = manifest({ version: '2.0.0' });
  cases['package.json: the build script only'] = manifest({ scripts: { build: 'tsc -b', mutation: 'stryker run' } });
  for (const [name, change] of Object.entries(cases)) {
    const { dir, key } = repoWith((d) => {
      mkdirSync(join(d, '.github', 'workflows'), { recursive: true });
      writeFileSync(join(d, '.github', 'workflows', 'mutation-pr.yml'), real);
      change(d);
    });
    const dropped = plan(dir, { MATCHED: key }).outputs.baseline === '';
    const env = { RUNNER_TEMP: mkdtempSync(join(tmpdir(), 'mpr-st-')), DOCS_RESULT: 'success', DOCS_RUN: 'false', MEASURED_RESULT: 'success', MEASURED_RUN: 'true', MEASURED_BASELINE: '', COLD_RESULT: 'success', COLD_RUN: 'true', COLD_BASELINE: '' };
    const excused = run(assertion.run, env, dir).status === 0;
    rmSync(env.RUNNER_TEMP, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
    assert.equal(excused, dropped, `${name}: the plan ${dropped ? 'drops' : 'keeps'} the baseline but the selftest ${excused ? 'excuses' : 'does not excuse'} a cold start`);
  }
});
