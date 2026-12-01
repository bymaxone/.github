// Tests for lint-copies.mjs: the plan of libraries to lint, and the verdict that separates a problem the template
// bytes add from one the library's own copy already has.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { changedTemplates, checkLibrary, copiesFor, eslint, plan, prettier, report, verdict } from './lint-copies.mjs';

const ENTRIES = [
  { repo: 'o/b', template: 'two' },
  { repo: 'o/a', template: 'one' },
  { repo: 'o/a', template: 'two' },
  { repo: 'o/p', template: 'one', private: true },
];
/** The problem counts the tool wrappers return: each item once per occurrence. */
const set = (...items) => {
  const counts = new Map();
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
  return counts;
};

// Scenario: only a path inside a template's own directory names it; the README beside the templates names none.
test('a changed path names the template whose directory holds it', () => {
  const paths = [
    '.github/script-templates/one/one.mjs',
    '.github/script-templates/README.md',
    '.github/script-templates/two/template.json',
    '.github/workflows/x.yml',
    '',
  ];
  assert.deepEqual([...changedTemplates(paths)].sort(), ['one', 'two']);
});

// Scenario: every public adopter is one entry with its templates; a private adopter is a notice, not an entry.
test('the plan groups templates by library and sets private adopters aside', () => {
  assert.deepEqual(plan(ENTRIES, null), {
    include: [
      { repo: 'o/a', templates: 'one,two' },
      { repo: 'o/b', templates: 'two' },
    ],
    notes: ['o/p'],
  });
});

// Scenario: a pull request lints only the copies of the templates it changes.
test('the plan keeps only the changed templates', () => {
  assert.deepEqual(plan(ENTRIES, set('one')), { include: [{ repo: 'o/a', templates: 'one' }], notes: ['o/p'] });
  assert.deepEqual(plan(ENTRIES, set()), { include: [], notes: [] });
});

// Scenario: a matrix value names a template the library does not adopt, or one that is not a plain name.
test('only a template the library adopts is copied', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lint-copies-'));
  mkdirSync(join(dir, 'one'));
  writeFileSync(join(dir, 'one', 'template.json'), JSON.stringify({ files: [{ source: 'one.mjs', target: 'scripts/one.mjs' }] }));
  writeFileSync(join(dir, 'one', 'one.mjs'), 'export {};\n');
  assert.deepEqual(copiesFor(ENTRIES, 'o/a', ['one'], dir), [{ target: 'scripts/one.mjs', text: 'export {};\n' }]);
  assert.throws(() => copiesFor(ENTRIES, 'o/b', ['one'], dir), /does not adopt/);
  assert.throws(() => copiesFor(ENTRIES, 'o/a', ['../one'], dir), /does not adopt/);
});

// Scenario: a clean run, a run the library's own copy already fails the same way, and a run the bytes break.
test('the verdict fails only on what the template bytes add', () => {
  const p = (code, ...items) => ({ code, problems: set(...items) });
  assert.equal(verdict(p(1, 'x'), p(0)).status, 'pass');
  assert.deepEqual(verdict(p(1, 'x'), p(1, 'x')), { status: 'known', added: [] });
  assert.deepEqual(verdict(p(1, 'x'), p(1, 'x', 'y')), { status: 'fail', added: ['y'] });
  assert.deepEqual(verdict(null, p(1, 'y')), { status: 'fail', added: ['y'] });
  assert.equal(verdict(null, { code: null, problems: null }).status, 'n/a');
});

// Scenario: the tool crashes. With the same crash on the library's own copy it is known; otherwise it fails.
test('a tool that does not report fails unless the library already gives the same exit', () => {
  const crash = { code: 2, problems: null, detail: 'config broke' };
  assert.deepEqual(verdict(crash, crash), { status: 'known', added: ['config broke'] });
  assert.equal(verdict({ code: 1, problems: set('x') }, crash).status, 'fail');
  assert.equal(verdict(null, crash).status, 'fail');
});

/** A library directory with node_modules/.bin/<tool> present, so the wrappers reach their `exec`. */
function library(...tools) {
  const lib = mkdtempSync(join(tmpdir(), 'lint-lib-'));
  mkdirSync(join(lib, 'node_modules', '.bin'), { recursive: true });
  for (const tool of tools) writeFileSync(join(lib, 'node_modules', '.bin', tool), '');
  return lib;
}

// Scenario: ESLint's JSON names absolute paths; a problem is keyed by the path in the library, rule and message.
test('ESLint problems are keyed without a line and relative to the library', () => {
  const lib = library('eslint');
  let seen;
  const exec = (bin, args, cwd) => {
    seen = { bin, args, cwd };
    const out = [{ filePath: join(lib, 'scripts', 'a.mjs'), messages: [{ ruleId: 'no-var', severity: 2, message: 'Unexpected var.', line: 3 }] }];
    return { status: 1, stdout: JSON.stringify(out), stderr: '' };
  };
  assert.deepEqual(eslint(lib, ['scripts/a.mjs'], exec), { code: 1, problems: set('scripts/a.mjs\tno-var\t2\tUnexpected var.') });
  assert.deepEqual(seen.args, ['--format', 'json', '--no-warn-ignored', '--max-warnings', '0', 'scripts/a.mjs']);
  assert.equal(seen.cwd, lib);
  const broken = eslint(lib, ['x.mjs'], () => ({ status: 2, stdout: '', stderr: 'Oops' }));
  assert.deepEqual(broken, { code: 2, problems: null, detail: 'Oops' });
});

// Scenario: a library without the tool installed gives no verdict for it.
test('a library without ESLint or Prettier is n/a for that tool', () => {
  const lib = library();
  const never = () => assert.fail('no tool to run');
  assert.deepEqual(eslint(lib, ['a.mjs'], never), { code: null, problems: null });
  assert.deepEqual(prettier(lib, ['a.mjs'], never), { code: null, problems: null });
});

// Scenario: --list-different prints each file it would change; exit 2 is an error, not a list.
test('Prettier problems are the files it would change', () => {
  const lib = library('prettier');
  assert.deepEqual(prettier(lib, ['a.mjs', 'b.mjs'], () => ({ status: 1, stdout: 'b.mjs\n', stderr: '' })), {
    code: 1,
    problems: set('b.mjs'),
  });
  assert.deepEqual(prettier(lib, ['a.mjs'], () => ({ status: 2, stdout: '', stderr: '[error] x' })), {
    code: 2,
    problems: null,
    detail: '[error] x',
  });
});

// Scenario: the library's copy is linted before the bytes are written, the template bytes after, and only the
// lintable files go to ESLint; a file the library does not have yet is not linted before.
test('the library is linted on its own copy, then on the template bytes', () => {
  const lib = mkdtempSync(join(tmpdir(), 'lint-run-'));
  mkdirSync(join(lib, 'scripts'));
  writeFileSync(join(lib, 'scripts', 'a.mjs'), 'old\n');
  const calls = [];
  const fake = (tool, before, after) => (dir, files) => {
    const text = readFileSync(join(dir, 'scripts', 'a.mjs'), 'utf8');
    calls.push([tool, text, files]);
    return text === 'old\n' ? before : after;
  };
  const files = [
    { target: 'scripts/a.mjs', text: 'new\n' },
    { target: 'conf/b.yml', text: 'k: v\n' },
  ];
  const result = checkLibrary(lib, files, {
    eslint: fake('eslint', { code: 1, problems: set('old') }, { code: 1, problems: set('old', 'new') }),
    prettier: fake('prettier', { code: 0, problems: set() }, { code: 0, problems: set() }),
  });
  assert.deepEqual(calls, [
    ['eslint', 'old\n', ['scripts/a.mjs']],
    ['prettier', 'old\n', ['scripts/a.mjs']],
    ['eslint', 'new\n', ['scripts/a.mjs']],
    ['prettier', 'new\n', ['scripts/a.mjs', 'conf/b.yml']],
  ]);
  assert.equal(readFileSync(join(lib, 'conf', 'b.yml'), 'utf8'), 'k: v\n');
  assert.deepEqual(result.eslint, { status: 'fail', added: ['new'] });
  assert.equal(result.prettier.status, 'pass');
});

// Scenario: a library's tool output reaches a workflow command; a newline or `::` in it must not start another.
test('the report fails on a failed tool and keeps tool text inside its annotation', () => {
  const out = report('o/a', 'f'.repeat(40), 2, {
    eslint: { status: 'fail', added: ['a.mjs\trule\t2\tbad\n::error::forged 100%'] },
    prettier: { status: 'known', added: ['b.mjs'] },
  });
  assert.equal(out.failed, true);
  assert.equal(out.row, '| o/a | ffffffffffff | 2 | fail | known |');
  assert.equal(out.lines.length, 2);
  assert.ok(out.lines[0].startsWith('::error title=script-template-lint::o/a eslint: the template bytes add:'));
  assert.ok(!out.lines[0].slice(2).includes('::error'));
  assert.ok(!out.lines[0].includes('\n'));
  assert.ok(out.lines[0].includes('100%25'));
  assert.ok(out.lines[1].startsWith('::notice title=script-template-lint::o/a prettier:'));
  const clean = report('o/a', 'f'.repeat(40), 1, { eslint: { status: 'pass', added: [] }, prettier: { status: 'n/a', added: [] } });
  assert.deepEqual([clean.failed, clean.lines], [false, []]);
});

// Scenario: the library's copy already has one `no-explicit-any`, and the template bytes add a second, identical one
// in the same file. The second is a problem the bytes add, so it fails.
test('a second identical problem the template bytes add fails', () => {
  const lib = library('eslint');
  const message = { ruleId: '@typescript-eslint/no-explicit-any', severity: 2, message: 'Unexpected any.' };
  const output = (count) => () => ({
    status: 1,
    stdout: JSON.stringify([{ filePath: join(lib, 'scripts', 'a.ts'), messages: Array(count).fill(message) }]),
    stderr: '',
  });
  const before = eslint(lib, ['scripts/a.ts'], output(1));
  const after = eslint(lib, ['scripts/a.ts'], output(2));
  assert.equal(verdict(before, after).status, 'fail');
  assert.equal(verdict(before, eslint(lib, ['scripts/a.ts'], output(1))).status, 'known');
});

// Scenario: a run of three or more colons in tool text still leaves no `::` after the annotation's own prefix.
test('no run of colons in tool text survives as a command separator', () => {
  const out = report('o/a', 'f'.repeat(40), 1, {
    eslint: { status: 'fail', added: ['a ::: b :::: c'] },
    prettier: { status: 'pass', added: [] },
  });
  const prefix = '::error title=script-template-lint::';
  assert.ok(out.lines[0].startsWith(prefix));
  assert.ok(!out.lines[0].slice(prefix.length).includes('::'), out.lines[0]);
});

/** A library directory whose node_modules/.bin/<tool> is a shell script printing `stdout`, so the real spawn runs. */
function stubbed(tool, stdout) {
  const lib = mkdtempSync(join(tmpdir(), 'lint-stub-'));
  mkdirSync(join(lib, 'node_modules', '.bin'), { recursive: true });
  const bin = join(lib, 'node_modules', '.bin', tool);
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' '${stdout}'\n`);
  chmodSync(bin, 0o755);
  return lib;
}

// Scenario: the workflow passes `--lib library`, a path relative to the job's directory. The tools run inside the
// library, so a relative binary path would be looked up under library/library and never start.
test('the tools start when the library is named by a relative path', (t) => {
  const eslintLib = stubbed('eslint', '[]');
  const prettierLib = stubbed('prettier', '');
  const home = process.cwd();
  t.after(() => {
    process.chdir(home);
    [eslintLib, prettierLib].forEach((d) => rmSync(d, { recursive: true, force: true }));
  });
  // As in the job: the working directory holds the library, named by its bare directory name.
  process.chdir(dirname(eslintLib));
  assert.deepEqual(eslint(basename(eslintLib), ['a.mjs']), { code: 0, problems: new Map() });
  assert.deepEqual(prettier(basename(prettierLib), ['a.mjs']), { code: 0, problems: new Map() });
});

// Scenario: the binary is there but cannot start. A tool that never ran says nothing about the bytes, so it must
// not read as the library's known failure.
test('a tool that cannot start is an error, not a known failure', (t) => {
  const lib = stubbed('eslint', '[]');
  t.after(() => rmSync(lib, { recursive: true, force: true }));
  chmodSync(join(lib, 'node_modules', '.bin', 'eslint'), 0o644);
  assert.throws(() => eslint(lib, ['a.mjs']), /did not start/);
});

// Scenario: the library declares both tools, but node_modules was never installed. An install that did not run must
// fail the job, not read as a library that does not use the tool.
test('a declared tool with no binary is an error, not n/a', (t) => {
  const lib = library();
  t.after(() => rmSync(lib, { recursive: true, force: true }));
  writeFileSync(join(lib, 'package.json'), JSON.stringify({ devDependencies: { eslint: '9.0.0' }, dependencies: { prettier: '3.0.0' } }));
  const never = () => assert.fail('no tool to run');
  assert.throws(() => eslint(lib, ['a.mjs'], never), /eslint is declared in package.json/);
  assert.throws(() => prettier(lib, ['a.mjs'], never), /prettier is declared in package.json/);
});

// Scenario: a package.json that declares neither tool keeps the n/a verdict.
test('a package.json without the tools is n/a for them', (t) => {
  const lib = library();
  t.after(() => rmSync(lib, { recursive: true, force: true }));
  writeFileSync(join(lib, 'package.json'), JSON.stringify({ devDependencies: { typescript: '5.0.0' } }));
  const never = () => assert.fail('no tool to run');
  assert.deepEqual(eslint(lib, ['a.mjs'], never), { code: null, problems: null });
  assert.deepEqual(prettier(lib, ['a.mjs'], never), { code: null, problems: null });
});
