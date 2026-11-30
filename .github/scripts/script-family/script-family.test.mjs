// Tests for check-family.mjs: the list, the manifest, and the byte comparison against injected `gh` answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { checkFamily, jestIgnores, lintRuns, main, readList, readTemplate, report } from './check-family.mjs';

const SHA = 'a'.repeat(40);
const TEMPLATES = new Map([['demo', [{ target: 'scripts/demo.mjs', text: 'one\n' }, { target: 'src/demo.spec.ts', text: 'two\n' }]]]);

/** A `gh` stand-in: `files` maps a target path to its text; a path absent from it fails as a 404 does. */
const fake = (files, { branch = 'main', sha = SHA } = {}) => (args) => {
  const path = args[1];
  if (path === 'repos/o/r') return `${branch}\n`;
  if (path.startsWith('repos/o/r/commits/')) return `${sha}\n`;
  const m = /^repos\/o\/r\/contents\/(.+)\?ref=([0-9a-f]+)$/.exec(path);
  if (m && m[2] === sha && m[1] in files) return files[m[1]];
  throw new Error('404');
};
const entry = [{ repo: 'o/r', template: 'demo' }];
const EXEMPT = 'scripts/mutation-inventory.exempt.json';
const exempting = (...files) => JSON.stringify(files.map((file) => ({ file, reason: 'Judges no mutant.' })));

test('the list ignores comments and blank lines and rejects a malformed line', () => {
  assert.deepEqual(readList('# note\n\no/r demo # trailing\n'), [{ repo: 'o/r', template: 'demo' }]);
  for (const bad of ['o/r', 'o/r demo extra', 'o/r demo Private', 'o/r demo private extra', 'not-a-repo demo', 'o/r ../x', 'o/r Demo']) {
    assert.throws(() => readList(bad), /owner\/name template/);
  }
  assert.deepEqual(readList('o/r demo private\n'), [{ repo: 'o/r', template: 'demo', private: true }]);
});

// The job reads with its own token, which cannot read a private repository. A row marked private that this token
// cannot read is a note; it is still checked in full where it can be read, and an unmarked row stays red.
test('a private adopter the token cannot read is a note that does not fail the run; a public one still fails', () => {
  const unreadable = () => {
    throw new Error('404');
  };
  const [hidden] = checkFamily([{ repo: 'o/r', template: 'demo', private: true }], TEMPLATES, unreadable);
  assert.deepEqual(hidden.problems, []);
  assert.match(report([hidden]), /o\/r \(demo\) @ -: not read here \(private\)/);
  assert.deepEqual(checkFamily(entry, TEMPLATES, unreadable)[0].problems, ['unreadable']);
  const [readable] = checkFamily([{ repo: 'o/r', template: 'demo', private: true }], TEMPLATES, fake({ 'scripts/demo.mjs': 'one' }));
  assert.deepEqual(readable.problems, ['scripts/demo.mjs: differs from the template', 'src/demo.spec.ts: missing']);
});

test('a copy equal to the template in every file is ok and names the commit it read', () => {
  const [r] = checkFamily(entry, TEMPLATES, fake({ 'scripts/demo.mjs': 'one\n', 'src/demo.spec.ts': 'two\n', [EXEMPT]: exempting('src/demo.spec.ts') }));
  assert.deepEqual(r.problems, []);
  assert.equal(r.sha, SHA);
  assert.match(report([r]), /o\/r \(demo\) @ a{40}: ok/);
});

test('one byte of difference, including a trailing newline, is a problem for that file only', () => {
  const [r] = checkFamily(entry, TEMPLATES, fake({ 'scripts/demo.mjs': 'one', 'src/demo.spec.ts': 'two\n', [EXEMPT]: exempting('src/demo.spec.ts') }));
  assert.deepEqual(r.problems, ['scripts/demo.mjs: differs from the template']);
});

test('a missing file, an unreadable repository and an unknown template are each a problem', () => {
  assert.deepEqual(checkFamily(entry, TEMPLATES, fake({ 'scripts/demo.mjs': 'one\n' }))[0].problems, ['src/demo.spec.ts: missing']);
  assert.deepEqual(checkFamily(entry, TEMPLATES, () => { throw new Error('boom'); })[0].problems, ['unreadable']);
  assert.deepEqual(checkFamily(entry, TEMPLATES, fake({}, { sha: 'not-a-sha' }))[0].problems, ['unreadable']);
  assert.deepEqual(checkFamily([{ repo: 'o/r', template: 'nope' }], TEMPLATES, fake({}))[0].problems, ['nope: no such template or unreadable manifest']);
});

test('every template of the repository has a manifest whose files exist, and every listed adopter names one', () => {
  const root = new URL('../../script-templates/', import.meta.url).pathname;
  const names = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  assert.ok(names.length > 0);
  for (const name of names) {
    const files = readTemplate(root, name);
    assert.equal(new Set(files.map((f) => f.target)).size, files.length, `${name}: a target is listed twice`);
  }
  const list = readList(readFileSync(new URL('../../script-adopters.txt', import.meta.url), 'utf8'));
  for (const { template } of list) assert.ok(existsSync(join(root, template, 'template.json')), `${template}: not a template`);
});

test('a manifest entry that climbs out of the adopter is refused', () => {
  const root = new URL('./fixtures-bad/', import.meta.url).pathname;
  assert.throws(() => readTemplate(root, 'climbs'), /plain relative path/);
});

test('a manifest source that climbs out of the template is refused too', () => {
  const root = new URL('./fixtures-bad/', import.meta.url).pathname;
  assert.throws(() => readTemplate(root, 'climbs-source'), /plain relative path/);
});

test('an adopter naming a template that has no directory fails the run with a report, not a crash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'script-family-'));
  const list = join(dir, 'list.txt');
  const summary = join(dir, 'summary.md');
  writeFileSync(list, 'o/r missing-template\n');
  const logs = [];
  const log = console.log;
  console.log = (line) => logs.push(line);
  try {
    assert.equal(main(['--list', list, '--templates', dir, '--summary', summary], {}), 1);
  } finally {
    console.log = log;
  }
  assert.match(readFileSync(summary, 'utf8'), /missing-template: no such template or unreadable manifest/);
  assert.ok(logs.some((l) => l.startsWith('::error title=script-family::')));
});

// The cold run's inventory fails a unit test that judges no mutant and is not listed in scripts/mutation-inventory.exempt.json, and
// the per-push job does not run it, so an adopter that copies a template spec without listing it fails only at its release. The family
// check therefore reads the list too: every spec of a template that the adopter holds must be in it.
test('a template spec that the adopter holds and does not list as exempt is a problem named for that file', () => {
  const files = { 'scripts/demo.mjs': 'one\n', 'src/demo.spec.ts': 'two\n', [EXEMPT]: exempting('src/other.spec.ts') };
  const [r] = checkFamily(entry, TEMPLATES, fake(files));
  assert.deepEqual(r.problems, [`src/demo.spec.ts: not in ${EXEMPT}`]);
});

test('an adopter that lists every spec of the template as exempt is ok, and extra entries do no harm', () => {
  const files = { 'scripts/demo.mjs': 'one\n', 'src/demo.spec.ts': 'two\n', [EXEMPT]: exempting('src/other.spec.ts', 'src/demo.spec.ts') };
  assert.deepEqual(checkFamily(entry, TEMPLATES, fake(files))[0].problems, []);
});

test('a missing or unreadable exempt list is one problem, and a spec the adopter does not hold is only missing', () => {
  const base = { 'scripts/demo.mjs': 'one\n', 'src/demo.spec.ts': 'two\n' };
  assert.deepEqual(checkFamily(entry, TEMPLATES, fake(base))[0].problems, [`${EXEMPT}: missing or unreadable`]);
  assert.deepEqual(checkFamily(entry, TEMPLATES, fake({ ...base, [EXEMPT]: 'not json' }))[0].problems, [`${EXEMPT}: missing or unreadable`]);
  assert.deepEqual(checkFamily(entry, TEMPLATES, fake({ ...base, [EXEMPT]: '{"file": "x"}' }))[0].problems, [`${EXEMPT}: missing or unreadable`]);
  assert.deepEqual(checkFamily(entry, TEMPLATES, fake({ 'scripts/demo.mjs': 'one\n', [EXEMPT]: exempting() }))[0].problems, ['src/demo.spec.ts: missing']);
});

// A spec the unit config ignores must not be listed: the cold run fails an exempt spec that is not in the unit suite.
const jest = (patterns, before = '') => `${before}const config = {\n  rootDir: 'src',\n  testPathIgnorePatterns: ${patterns},\n}\nexport default config\n`;
const SHARED = "// repository specs\nconst REPO = [\n  '<rootDir>/demo(\\\\.key)?\\\\.spec\\\\.ts$'\n]\n";

test('a template spec the unit config ignores needs no exempt entry, and no exempt list', () => {
  const files = { 'scripts/demo.mjs': 'one\n', 'src/demo.spec.ts': 'two\n', 'jest.config.ts': jest("['/node_modules/', ...REPO]", SHARED) };
  assert.deepEqual(checkFamily(entry, TEMPLATES, fake({ ...files, [EXEMPT]: '[]' }))[0].problems, []);
  assert.deepEqual(checkFamily(entry, TEMPLATES, fake(files))[0].problems, []);
});

test('a spec the ignore patterns do not match stays required', () => {
  const files = { 'scripts/demo.mjs': 'one\n', 'src/demo.spec.ts': 'two\n', [EXEMPT]: '[]', 'jest.config.ts': jest("['/node_modules/', '<rootDir>/other\\\\.spec\\\\.ts$']") };
  assert.deepEqual(checkFamily(entry, TEMPLATES, fake(files))[0].problems, [`src/demo.spec.ts: not in ${EXEMPT}`]);
});

test('the ignore patterns are read with the config rootDir, from the object the config exports', () => {
  const spec = 'src/demo.spec.ts';
  assert.ok(jestIgnores(jest("['<rootDir>/demo']"), spec));
  assert.ok(jestIgnores('export default { testPathIgnorePatterns: ["<rootDir>/src/demo"] }', spec));
  assert.ok(jestIgnores("const config: Config = {\n  testPathIgnorePatterns: ['demo'],\n};\nexport default config;\n", spec));
  assert.ok(jestIgnores(jest('[...REPO]', "const REPO = ['demo'];\n"), spec));
  assert.ok(!jestIgnores(jest("['<rootDir>/src/demo']"), spec));
  assert.ok(!jestIgnores(jest("['<rootDir>/demo\\\\.spec']"), 'src/demoXspec.ts'));
});

const refused = (configs) => {
  for (const config of configs) assert.ok(!jestIgnores(config, 'src/demo.spec.ts'), config);
};

test('a pattern list written in a form the reader does not know ignores nothing', () => {
  refused([
    '',
    jest("['/node_modules/'] /* '<rootDir>/demo' */"),
    jest("// ['demo']\n  ['/node_modules/']"),
    jest("['demo'].filter(Boolean)"),
    jest("['demo', name]"),
    jest('[`demo`]'),
    jest("['demo\\d']"),
    jest("['(']"),
    jest('patterns'),
    jest('[...base.testPathIgnorePatterns]'),
    "export default { rootDir: dir, testPathIgnorePatterns: ['demo'] }",
    "export default { rootDir: 'src' + dir, testPathIgnorePatterns: ['demo'] }",
  ]);
});

test('a spread const that is more than a bare literal array ignores nothing', () => {
  refused([
    ...['.filter(() => false)', '.slice(1)', '.map(String)', '.concat([])', " as never", " || []", ", other = 1", "\n['x']"].map((after) =>
      jest('[...REPO]', `const REPO = ['demo']${after}\n`)),
    jest('[...REPO]', "const REPO = ['demo']\nREPO.pop()\n"),
    jest('[...REPO]', "let REPO = ['demo']\n"),
    jest('[...REPO]', "const REPO = [...OTHER]\n"),
  ]);
});

test('patterns that are not the exported suite\'s own ignore nothing', () => {
  const key = "testPathIgnorePatterns: ['demo']";
  refused([
    `export default { projects: [{ ${key} }, { displayName: 'b' }] }`,
    `export default { ${key}, projects: ['a'] }`,
    `export default { nested: { ${key} } }`,
    `const e2e = { ${key} }\nexport default { rootDir: 'src' }`,
    `export default { ${key}, ...base }`,
    `export default { ${key}, [name]: [] }`,
    `export default { ${key}, 'testPathIgnorePatterns': [] }`,
    `export default { ${key}, testPathIgnorePatterns: [] }`,
    `export default defineConfig({ ${key} })`,
    `module.exports = { ${key} }`,
    `export default { ${key} }.other`,
    `const config = { ${key} }\nconfig.testPathIgnorePatterns = []\nexport default config`,
    `const config = { ${key} }\nObject.assign(config, base)\nexport default config`,
    `const config = { ${key} } as Config\nexport default config`,
    `const config = { ${key} }\nexport default config.other`,
    `let config = { ${key} }\nexport default config`,
    `export default { ${key}, match: /x/ }`,
    `export default { ${key}`,
  ]);
});

test('a template without a spec asks for no exempt list', () => {
  const noSpec = new Map([['plain', [{ target: 'scripts/plain.mjs', text: 'x\n' }]]]);
  const r = checkFamily([{ repo: 'o/r', template: 'plain' }], noSpec, fake({ 'scripts/plain.mjs': 'x\n' }));
  assert.deepEqual(r[0].problems, []);
});

test('every spec of every template is a src/ spec, which is where the exempt list names it', () => {
  const root = new URL('../../script-templates/', import.meta.url).pathname;
  for (const name of readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)) {
    for (const { target } of readTemplate(root, name)) {
      if (target.endsWith('.spec.ts')) assert.match(target, /^src\/[A-Za-z0-9._-]+\.spec\.ts$/, `${name}: ${target}`);
    }
  }
});

const GUARD = 'scripts/guard.test.mjs';
const runs = (lint, rest = {}) => lintRuns({ lint, ...rest }, GUARD);

// Equal bytes say nothing about whether the file runs. A template that only means something when it runs asks for
// the adopter's `pnpm lint`, the script CI runs, to run it.
test('lint runs the file when it names it to node --test, directly, by glob or through another script', () => {
  assert.ok(runs(`node --test ${GUARD}`));
  assert.ok(runs(`eslint "src/**/*.{ts,tsx}" && node --test scripts/other.test.mjs ${GUARD}`));
  assert.ok(runs('eslint . && node --test scripts/*.test.mjs'));
  assert.ok(runs("node --test 'scripts/*.test.mjs'"));
  assert.ok(runs('eslint . && pnpm test:scripts', { 'test:scripts': `node --test ${GUARD}` }));
  assert.ok(runs('pnpm run guards', { guards: 'pnpm check:env', 'check:env': `node --test ${GUARD}` }));
});

test('lint does not run the file when no part of it names it, or when the script cannot be read that way', () => {
  for (const lint of [
    'eslint .',
    'node --test scripts/other.test.mjs',
    'node --test test/*.test.mjs',
    `node ${GUARD}`,
    `eslint . ${GUARD}`,
    `node --test --test-name-pattern=x ${GUARD}`,
    `node --test ${GUARD} || true`,
    `node --test ${GUARD}; true`,
    `node --test ${GUARD} | tee log`,
    `node --test ${GUARD} & eslint .`,
    `eslint .\nnode --test ${GUARD}`,
    'pnpm test:scripts --if-present',
    'pnpm lint',
    `eslint . # && node --test ${GUARD}`,
    `exit 0 && node --test ${GUARD}`,
    `exec eslint . && node --test ${GUARD}`,
    `echo "&& node --test ${GUARD} && "`
  ]) {
    assert.equal(runs(lint, { 'test:scripts': `node --test ${GUARD}` }), false, lint);
  }
  assert.equal(lintRuns({ test: `node --test ${GUARD}` }, GUARD), false);
  assert.equal(lintRuns(undefined, GUARD), false);
});

test('a held file that must run in lint is a problem when lint does not run it or package.json cannot be read', () => {
  const templates = new Map([['guard', [{ target: GUARD, text: 'x\n', inLint: true }]]]);
  const problems = (files) => checkFamily([{ repo: 'o/r', template: 'guard' }], templates, fake(files))[0].problems;
  const pkg = (lint) => JSON.stringify({ scripts: { lint } });
  assert.deepEqual(problems({ [GUARD]: 'x\n', 'package.json': pkg(`node --test ${GUARD}`) }), []);
  assert.deepEqual(problems({ [GUARD]: 'x\n', 'package.json': pkg('eslint .') }), [`${GUARD}: not run by pnpm lint`]);
  assert.deepEqual(problems({ [GUARD]: 'x\n' }), ['package.json: missing or unreadable']);
  assert.deepEqual(problems({ [GUARD]: 'x\n', 'package.json': 'not json' }), ['package.json: missing or unreadable']);
  assert.deepEqual(problems({ 'package.json': pkg(`node --test ${GUARD}`) }), [`${GUARD}: missing`]);
});

test('the isolation template asks for its test to run in lint', () => {
  const root = new URL('../../script-templates/', import.meta.url).pathname;
  const files = readTemplate(root, 'git-env-isolation');
  assert.deepEqual(files.map(({ target, inLint }) => [target, inLint]), [['scripts/git-env-isolation.test.mjs', true]]);
});
