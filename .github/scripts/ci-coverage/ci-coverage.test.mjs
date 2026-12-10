// Tests that the pull-request test step cannot miss a test file: it names one glob, and every test file of this
// repository that the step is meant to run is under it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LAID_OUT } from '../template-git-env/laid-out.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const STEP_GLOB = '.github/scripts/*/*.test.mjs';

/** Every file below `dir`, as paths relative to the repository root, skipping `node_modules` and `.git`. */
function filesBelow(dir) {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    if (name === 'node_modules' || name === '.git') return [];
    const path = `${dir}/${name}`;
    return statSync(join(ROOT, path)).isDirectory() ? filesBelow(path) : [path];
  });
}

/** The `run` text of the step named `Run the tests` in the repo-guards workflow. */
function testStepCommand() {
  const lines = readFileSync(join(ROOT, '.github/workflows/repo-guards.yml'), 'utf8').split('\n');
  const at = lines.findIndex((line) => line.includes('- name: Run the tests'));
  assert.notEqual(at, -1, 'the step exists');
  const run = lines.slice(at).find((line) => /^\s*run: /.test(line));
  assert.ok(run, 'the step has a run line');
  return run.replace(/^\s*run: /, '').trim();
}

test('the pull-request test step runs one glob over every script directory, not a list of directories', () => {
  assert.equal(testStepCommand(), `node --test '${STEP_GLOB}'`);
});

/** The lines of `text` that YAML reads: no blank or comment lines, and an action's pinned commit as `@SHA`. */
const yamlLines = (text) =>
  text
    .split('\n')
    .filter((line) => !/^\s*(#|$)/.test(line))
    .map((line) => line.replace(/@[0-9a-f]{40}( #.*)?$/, '@SHA'));

// The trigger and the job are compared whole: a filter under `pull_request`, or an `if`, `continue-on-error` or
// `needs` anywhere in the job, would each leave the suite unrun or its failure ignored.
test('every pull request runs the root fixture suite, with no filter and no condition', () => {
  const guards = readFileSync(join(ROOT, '.github/workflows/repo-guards.yml'), 'utf8');
  const blocks = (pattern) => guards.split(pattern);
  const on = blocks(/^(?=[a-z][a-z-]*:)/m).find((block) => block.startsWith('on:'));
  assert.deepEqual(yamlLines(on), ['on:', '  pull_request:', '  push:', '    branches: [main]']);
  const job = blocks(/^(?=  [a-z][a-z0-9-]*:$)/m).find((block) => block.startsWith('  fixture-suite:'));
  assert.ok(job, 'the job exists');
  assert.deepEqual(yamlLines(job), [
    '  fixture-suite:',
    '    name: Root fixture suite passes',
    '    runs-on: ubuntu-24.04',
    '    timeout-minutes: 5',
    '    steps:',
    '      - uses: actions/checkout@SHA',
    '        with:',
    '          persist-credentials: false',
    '      - uses: pnpm/action-setup@SHA',
    '      - uses: actions/setup-node@SHA',
    '        with:',
    '          node-version: 26',
    '          package-manager-cache: false',
    '      - name: Install the fixture dependencies',
    '        run: pnpm install --frozen-lockfile',
    '      - name: Run the fixture suite',
    '        run: pnpm test',
  ]);
});

test('every test file of the repository is a direct child of a script directory, so the glob reaches it', () => {
  const outside = filesBelow('.github')
    .filter((path) => path.endsWith('.test.mjs'))
    .filter((path) => !path.startsWith('.github/script-templates/'))
    .filter((path) => !/^\.github\/scripts\/[^/]+\/[^/]+\.test\.mjs$/.test(path));
  assert.deepEqual(outside, []);
});

test('the glob reaches every directory that holds a test file today', () => {
  const dirs = new Set(
    filesBelow('.github/scripts')
      .filter((path) => /^\.github\/scripts\/[^/]+\/[^/]+\.test\.mjs$/.test(path))
      .map((path) => path.split('/')[2]),
  );
  for (const dir of ['ai-attribution', 'link-gate', 'mutation-shards', 'release-family', 'script-family', 'semgrep', 'ci-coverage']) {
    assert.ok(dirs.has(dir), dir);
  }
});

/**
 * The template tests a test file imports. A file made only of line comments, blank lines and side-effect imports
 * runs every import line it holds. Any other file counts for none: telling a live import from one inside a block
 * comment or a template literal would take a parser.
 */
function templatesImportedBy(source) {
  if (!source.split('\n').every((line) => /^(\/\/.*|import '[^']+';)?$/.test(line))) return [];
  return [...source.matchAll(/^import '\.\.\/\.\.\/(script-templates\/[^']+)';$/gm)].map((match) => `.github/${match[1]}`);
}

test('only a live import in a file of comments and imports counts as running a template test', () => {
  const line = "import '../../script-templates/x/x.test.mjs';";
  assert.deepEqual(templatesImportedBy(`// why\n\n${line}\n`), ['.github/script-templates/x/x.test.mjs']);
  assert.deepEqual(templatesImportedBy(`// ${line}\n`), []);
  assert.deepEqual(templatesImportedBy(`/*\n${line}\n*/\n`), []);
  assert.deepEqual(templatesImportedBy(`const text = \`\n${line}\n\`;\n`), []);
});

test('every test a script template carries is imported by a test file the glob reaches', () => {
  // A template keeps its test beside the script, outside the glob, so only an import makes it run here.
  const imported = new Set(
    filesBelow('.github/scripts')
      .filter((path) => /^\.github\/scripts\/[^/]+\/[^/]+\.test\.mjs$/.test(path))
      .flatMap((path) => templatesImportedBy(readFileSync(join(ROOT, path), 'utf8'))),
  );
  const unwired = filesBelow('.github/script-templates').filter((path) => path.endsWith('.test.mjs') && !imported.has(path) && !(path in LAID_OUT));
  assert.deepEqual(unwired, []);
});

test('a template test that cannot be imported names a harness the glob reaches, and the harness names it', () => {
  for (const [template, harness] of Object.entries(LAID_OUT)) {
    assert.ok(statSync(join(ROOT, template)).isFile(), template);
    assert.match(harness, /^\.github\/scripts\/[^/]+\/[^/]+\.test\.mjs$/);
    const source = readFileSync(join(ROOT, harness), 'utf8');
    assert.ok(source.includes(template.replace('.github/', '../../')), `${harness} does not name ${template}`);
  }
});
