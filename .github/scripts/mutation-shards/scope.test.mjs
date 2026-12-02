// The `scope` input of mutation-full.yml, and the two refusals of the path check that go with it.
// Layer: CI tooling.
//
// A run cannot hold two artifacts of one name, so two calls of the reusable in one run need a suffix
// on every name they upload and on the cache key. With no scope every name and the key must be the
// text callers have always had.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const workflow = readFileSync(new URL('../../workflows/mutation-full.yml', import.meta.url), 'utf8');
const SUFFIX = '${{ steps.paths.outputs.suffix }}';
const PATHS_STEP = 'Check the working directory and the incremental file';

function stepsNamed(name) {
  const lines = workflow.split('\n');
  const found = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i] !== `      - name: ${name}`) continue;
    let end = i + 1;
    while (end < lines.length && !/^ {6}- /.test(lines[end]) && !/^ {2}\S/.test(lines[end])) end += 1;
    found.push(lines.slice(i, end).join('\n').trimEnd());
  }
  return found;
}

function scriptOf(step) {
  const lines = step.split('\n');
  const at = lines.findIndex((l) => l === '        run: |');
  assert.notEqual(at, -1, 'the step has a script');
  return lines.slice(at + 1).map((l) => l.slice(10)).join('\n');
}

/** A `realpath` with the contract of GNU's `-e` where the local one lacks it (macOS). */
function realpathDir(root) {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  if (spawnSync('realpath', ['-e', '--', '/']).status !== 0) {
    writeFileSync(join(bin, 'realpath'), `#!/bin/sh\nexec node -e 'try { console.log(require("fs").realpathSync(process.argv[1])) } catch { process.exit(1) }' "$3"\n`);
    chmodSync(join(bin, 'realpath'), 0o755);
  }
  return bin;
}

/** Every artifact name and cache key the workflow writes or reads, as templates, in file order. */
function nameTemplates() {
  const names = [...workflow.matchAll(/^ {10}name: (mutation-.+)$/gm)].map((m) => m[1]);
  const keys = [...workflow.matchAll(/^ {10}key: (stryker-incremental-.+)$/gm)].map((m) => m[1]);
  const patterns = [...workflow.matchAll(/^ {10}pattern: (mutation-.+)$/gm)].map((m) => m[1]);
  return { names, keys, patterns };
}

test('with no scope every artifact name and the shard pattern are the text callers always had, and the cache key adds only the selection-files hash', () => {
  const { names, keys, patterns } = nameTemplates();
  const bare = (t) => t.replaceAll(SUFFIX, '');
  assert.deepEqual(names.map(bare).sort(), [
    'mutation-full', 'mutation-full', 'mutation-plan', 'mutation-plan', 'mutation-plan',
    'mutation-shard-${{ matrix.shard }}', 'mutation-shard-${{ matrix.shard }}-retry',
  ]);
  assert.deepEqual(patterns.map(bare), ['mutation-shard-+([0-9])?(-retry)']);
  assert.deepEqual(keys.map(bare), [
    'stryker-incremental-${{ steps.selection.outputs.hash }}-${{ github.sha }}-full-${{ github.run_id }}-${{ github.run_attempt }}',
    'stryker-incremental-${{ steps.selection.outputs.hash }}-${{ github.sha }}-full-${{ github.run_id }}-${{ github.run_attempt }}',
  ]);
});

test('every artifact name and the cache key carry the scope suffix, and nothing else is named by hand', () => {
  const { names, keys, patterns } = nameTemplates();
  for (const t of [...names, ...keys, ...patterns]) assert.ok(t.includes(SUFFIX), `${t} carries the suffix`);
  assert.equal((workflow.match(/^ {10}name: mutation-/gm) ?? []).length, names.length);
  assert.doesNotMatch(workflow, /--name mutation-/);
  assert.match(workflow, /--artifact "mutation-full\$SCOPE_SUFFIX"/, 'the weights come from the same scope\'s report');
  assert.match(workflow, /collect\.mjs" [^\n]*--suffix "\$SCOPE_SUFFIX"/);
});

test('no two calls with different scopes, or one with none, can name the same artifact or key', () => {
  const { names, keys } = nameTemplates();
  const templates = [...new Set([...names, ...keys])];
  const scopes = ['', 'a', 'b', 'a-b', 'b-a', '1', '12', 'web', 'api', 'x-1', 'full', 'plan', 'shard', 'shard-1'];
  const seen = new Map();
  for (const scope of scopes) {
    for (const t of templates) {
      for (const shard of [1, 2, 12]) {
        const name = t.replaceAll(SUFFIX, scope ? `-${scope}` : '').replaceAll('${{ matrix.shard }}', String(shard));
        const who = `scope '${scope}' ${t} shard ${shard}`;
        // The same template and shard under two scopes is the point; a template that does not use the
        // shard repeats across shards, which is one artifact.
        const id = `${t.replaceAll('${{ matrix.shard }}', String(shard))}`;
        const prior = seen.get(name);
        if (prior && prior.scope !== scope) assert.fail(`${who} collides with ${prior.who}: ${name}`);
        seen.set(name, { scope, who, id });
      }
    }
  }
});

function runPaths(root, bin, workspace, env) {
  const out = join(root, 'out');
  writeFileSync(out, '');
  const script = scriptOf(stepsNamed(PATHS_STEP)[0]);
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_WORKSPACE: workspace, GITHUB_OUTPUT: out, WORKING_DIRECTORY: '.', INCREMENTAL_FILE: 'reports/stryker-incremental.json', SCOPE: '', ...env },
  });
  return { ...r, outputs: readFileSync(out, 'utf8').split('\n').filter(Boolean) };
}

test('the check accepts a scope of lowercase letters, digits and hyphens, and exports the suffix', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scope-step-')));
  try {
    const bin = realpathDir(root);
    const workspace = join(root, 'ws');
    mkdirSync(workspace);
    for (const [scope, suffix] of [['', ''], ['web', '-web'], ['a-b1', '-a-b1'], ['1', '-1'], ['retryx', '-retryx'], ['x'.repeat(40), `-${'x'.repeat(40)}`]]) {
      const r = runPaths(root, bin, workspace, { SCOPE: scope });
      assert.equal(r.status, 0, `${scope}: ${r.stdout}${r.stderr}`);
      assert.ok(r.outputs.includes(`suffix=${suffix}`), `${scope}: ${r.outputs}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the check refuses a scope outside [a-z0-9-], one that reads as a retry upload, and a long one', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scope-step-')));
  try {
    const bin = realpathDir(root);
    const workspace = join(root, 'ws');
    mkdirSync(workspace);
    const bad = ['Web', 'a_b', 'a b', 'a/b', 'a.b', 'a*', 'a[b]', 'a\nb', 'a\n::error::x', '../x', 'é', 'retry', 'retry-a', 'x'.repeat(41)];
    for (const scope of bad) {
      const r = runPaths(root, bin, workspace, { SCOPE: scope });
      assert.equal(r.status, 1, `scope ${JSON.stringify(scope)}: ${r.stdout}`);
      assert.match(r.stdout, /^::error title=mutation-full::scope /, scope);
      assert.equal(r.stdout.trim().split('\n').length, 1, 'one workflow command, whatever the value held');
      assert.deepEqual(r.outputs, [], 'nothing is exported for a scope that is refused');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a control character in the working directory or the incremental file is refused before anything is exported', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scope-step-')));
  try {
    const bin = realpathDir(root);
    const workspace = join(root, 'ws');
    mkdirSync(join(workspace, 'pkg'), { recursive: true });
    // A newline in the file would add a second line to GITHUB_OUTPUT after the containment check.
    const cases = [
      { INCREMENTAL_FILE: 'x.json\nprefix=' },
      { INCREMENTAL_FILE: 'x.json\nprefix=../..' },
      { INCREMENTAL_FILE: 'x\t.json' },
      { INCREMENTAL_FILE: 'x\r.json' },
      { INCREMENTAL_FILE: 'x\u007f.json' },
      { WORKING_DIRECTORY: 'pkg\n', INCREMENTAL_FILE: 'x.json' },
      { WORKING_DIRECTORY: 'pkg\u0001', INCREMENTAL_FILE: 'x.json' },
    ];
    for (const env of cases) {
      const r = runPaths(root, bin, workspace, { WORKING_DIRECTORY: 'pkg', ...env });
      assert.equal(r.status, 1, JSON.stringify(env));
      assert.match(r.stdout, /^::error title=mutation-full::working-directory or incremental-file holds a control character\.$/m, JSON.stringify(env));
      assert.deepEqual(r.outputs, [], JSON.stringify(env));
    }
    const ok = runPaths(root, bin, workspace, { WORKING_DIRECTORY: 'pkg' });
    assert.equal(ok.status, 0);
    assert.equal(ok.outputs.filter((l) => l.startsWith('prefix=')).length, 1, 'exactly one prefix line');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The step uses `mapfile`, which the bash 3.2 of macOS lacks; the runner's bash has it, so a
// local run reads the one name collect prints into an array the older way.
const BASH = ['/opt/homebrew/bin/bash', '/usr/local/bin/bash', 'bash'].find((b) => b === 'bash' || existsSync(b));

test('the aggregate creates the directory of the incremental file before the merge writes it', () => {
  const [merge] = stepsNamed('Merge the shard reports');
  assert.ok(merge, 'the merge step exists');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'merge-step-')));
  try {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    // `node` stands in for the three tools: collect names one report; merge writes --out the way
    // merge.mjs does, which does not create the parent directory.
    writeFileSync(join(bin, 'node'), `#!/bin/sh
case "$1" in
  */collect.mjs) echo "$RUNNER_TEMP/shard-1.json" ;;
  */merge.mjs) shift; while [ $# -gt 0 ]; do [ "$1" = --out ] && out="$2"; shift; done; echo '{}' > "$out" ;;
esac
`);
    chmodSync(join(bin, 'node'), 0o755);
    const cwd = join(root, 'work');
    mkdirSync(cwd);
    const run = (file) => spawnSync(BASH, ['-c', scriptOf(merge).replace('mapfile -t files <<< "$listed"', 'files=($listed)')], {
      cwd, encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, MUTATION_TOOLS: '/tools', RUNNER_TEMP: root, STRYKER_CONFIG: 'stryker.config.json', INCREMENTAL_FILE: file, SCOPE_SUFFIX: '' },
    });
    for (const file of ['reports/stryker-incremental.json', 'cache/deep/inc.json', 'x.json']) {
      const r = run(file);
      assert.equal(r.status, 0, `${file}: ${r.stdout}${r.stderr}`);
      assert.ok(existsSync(join(cwd, file)), `${file} was written`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
