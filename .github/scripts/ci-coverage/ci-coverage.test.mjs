// Tests that the pull-request test step cannot miss a test file: it names one glob, and every test file of this
// repository that the step is meant to run is under it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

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

test('a pull-request job runs the root fixture suite', () => {
  const guards = readFileSync(join(ROOT, '.github/workflows/repo-guards.yml'), 'utf8');
  assert.match(guards, /^on:\n  pull_request:\n/m);
  const job = guards.split(/^  (?=[a-z][a-z0-9-]*:$)/m).find((block) => block.startsWith('fixture-suite:'));
  assert.ok(job, 'the job exists');
  assert.match(job, /^        run: pnpm test$/m);
  assert.doesNotMatch(job, /^ +(?:if|continue-on-error):/m);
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
  const unwired = filesBelow('.github/script-templates').filter((path) => path.endsWith('.test.mjs') && !imported.has(path));
  assert.deepEqual(unwired, []);
});
