// The restore side of a `mutation-full` baseline: the path and the key a caller's per-push job must write
// to find what the weekly run saved. Layer: CI tooling.
//
// The cache version is a hash of the path, so a restore that spells the path differently finds nothing and
// the run starts cold without saying why. The README tells a caller how to spell it; these tests run the
// workflow's own step on the README's inputs and hold the two together.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const workflow = readFileSync(new URL('../../workflows/mutation-full.yml', import.meta.url), 'utf8');
const readme = readFileSync(new URL('../../../README.md', import.meta.url), 'utf8');
const PATHS_STEP = 'Check the working directory and the incremental file';

function pathsScript() {
  const lines = workflow.split('\n');
  const start = lines.findIndex((l) => l === `      - name: ${PATHS_STEP}`);
  assert.notEqual(start, -1, 'the path check step exists');
  let end = start + 1;
  while (end < lines.length && !/^ {6}- /.test(lines[end])) end += 1;
  const body = lines.slice(start, end);
  const run = body.findIndex((l) => l === '        run: |');
  assert.notEqual(run, -1, 'the step has a script');
  return body.slice(run + 1).map((l) => l.slice(10)).join('\n');
}

/** The `incremental` output of the real step for these inputs, in a checkout that holds `dirs`. */
function incrementalFor({ workingDirectory, incrementalFile }, dirs) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'restore-path-')));
  try {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    // The step asks for GNU `realpath -e`; macOS has none.
    if (spawnSync('realpath', ['-e', '--', '/']).status !== 0) {
      writeFileSync(join(bin, 'realpath'), `#!/bin/sh\nexec node -e 'try { console.log(require("fs").realpathSync(process.argv[1])) } catch { process.exit(1) }' "$3"\n`);
      chmodSync(join(bin, 'realpath'), 0o755);
    }
    const workspace = join(root, 'ws');
    mkdirSync(workspace);
    for (const d of dirs) mkdirSync(join(workspace, d), { recursive: true });
    const out = join(root, 'out');
    writeFileSync(out, '');
    const r = spawnSync('bash', ['-c', pathsScript()], {
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_WORKSPACE: workspace,
        GITHUB_OUTPUT: out,
        WORKING_DIRECTORY: workingDirectory,
        INCREMENTAL_FILE: incrementalFile,
        SCOPE: '',
      },
    });
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    const line = readFileSync(out, 'utf8').split('\n').find((l) => l.startsWith('incremental='));
    assert.ok(line, 'the step exports incremental');
    return line.slice('incremental='.length);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The multi-scope paragraph and the restore snippet that follows it. */
function restoreSection() {
  const at = readme.indexOf('A caller with several scopes');
  assert.notEqual(at, -1, 'the README has the multi-scope restore section');
  const end = readme.indexOf('Dispatch it on the default branch', at);
  assert.notEqual(end, -1);
  return readme.slice(at, end);
}

test('the README worked example restores the path the real step saves', () => {
  const section = restoreSection();
  const example = section.match(/`working-directory: (\S+)`\s+and\s+`incremental-file: (\S+)`\s+restores\s+`([^`]+)`/);
  assert.ok(example, 'the README names a working directory, an incremental file and the path restored');
  const [, workingDirectory, incrementalFile, documented] = example;
  assert.equal(incrementalFor({ workingDirectory, incrementalFile }, ['packages/auth']), documented);

  const snippet = section.match(/^ {4}path: (\S+)/m);
  assert.ok(snippet, 'the snippet names its restore path');
  assert.equal(snippet[1], documented, 'the snippet restores the path the worked example documents');
});

test('a caller at the repository root saves the bare incremental file, and a leading ./ is dropped from both parts', () => {
  assert.equal(incrementalFor({ workingDirectory: '.', incrementalFile: 'reports/stryker-incremental.json' }, []), 'reports/stryker-incremental.json');
  assert.equal(incrementalFor({ workingDirectory: '.', incrementalFile: './reports/stryker-incremental.json' }, []), 'reports/stryker-incremental.json');
  assert.equal(incrementalFor({ workingDirectory: './packages/auth', incrementalFile: '././x.json' }, ['packages/auth']), 'packages/auth/x.json');
});

// The save names its key `stryker-incremental-<selection hash>-<sha>-full...`. A restore that hashes the same
// files and ends its prefix at that hash takes this scope's baseline and no other selection's; the bare prefix
// takes the newest of any, so the README shows it only as the fallback.
test('the README restore snippet tries the selection-hash prefix first and the bare prefix after it', () => {
  const block = restoreSection().match(/^ {4}restore-keys: \|\n((?: {6}\S.*\n)+)/m);
  assert.ok(block, 'the snippet has restore-keys');
  const keys = block[1].split('\n').filter(Boolean).map((l) => l.trim());
  assert.equal(keys.length, 2);
  assert.match(keys[0], /^stryker-incremental-\$\{\{ hashFiles\([^)]+\) \}\}-$/);
  assert.equal(keys[1], 'stryker-incremental-');

  const save = workflow.match(/^ {10}key: (stryker-incremental-\$\{\{ steps\.selection\.outputs\.hash \}\}-.+)$/m);
  assert.ok(save, 'the save key leads with the selection hash');
  assert.ok(save[1].startsWith('stryker-incremental-${{ steps.selection.outputs.hash }}-'), 'the first restore key is a prefix of it once the hash is the same');
});

test('the README says a restore without the hash may take a baseline measured on another selection', () => {
  assert.match(restoreSection().replace(/\s+/g, ' '), /without the hash[^.]*another selection/);
});

// The live proof restores with a path and saves from inputs that are written in its own file; they are the
// README's, or the proof says nothing about what a caller is told to write.
test('the live restore selftest uses the README example inputs and the README snippet path', () => {
  const selftest = readFileSync(new URL('../../workflows/mutation-full-restore-selftest.yml', import.meta.url), 'utf8');
  const section = restoreSection();
  const example = section.match(/`working-directory: (\S+)`\s+and\s+`incremental-file: (\S+)`\s+restores\s+`([^`]+)`/);
  assert.ok(example);
  assert.ok(selftest.includes(`WORKING_DIRECTORY: ${example[1]}`), 'the save job uses the README working directory');
  assert.ok(selftest.includes(`INCREMENTAL_FILE: ${example[2]}`), 'the save job uses the README incremental file');
  const snippetPath = section.match(/^ {4}path: (\S+)/m)[1];
  assert.ok(selftest.includes(`          path: ${snippetPath}\n`), 'the restore job uses the README snippet path');
  assert.ok(selftest.includes(`[ "$SAVED_PATH" = "${snippetPath}" ]`), 'the assertion names the README path');
});

// The save hashes `selection-files` in the order given; a snippet that hashes fewer files, or the same ones in
// another order, builds a prefix the save's key never has, and the fallback then takes any selection's baseline.
test('the README snippet hashes the default selection-files, in order', () => {
  const dflt = workflow.match(/^ {6}selection-files:\n(?: {8}.*\n)*? {8}default: \|-\n((?: {10}\S.*\n)+)/m);
  assert.ok(dflt, 'mutation-full.yml gives selection-files a default');
  const files = dflt[1].split('\n').filter(Boolean).map((l) => l.trim());
  const hashed = restoreSection().match(/stryker-incremental-\$\{\{ hashFiles\(([^)]+)\) \}\}-/);
  assert.ok(hashed, 'the snippet hashes selection files');
  assert.deepEqual(hashed[1].split(',').map((a) => a.trim().replace(/^'|'$/g, '')), files);
});
