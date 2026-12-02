// Guards the verdict-file predicate that `node-lib-ci.yml` and `mutation-pr.yml` both carry, character for
// character. It decides whether a cached Stryker baseline may be reused, so a file it cannot see is a stale
// verdict kept. Layer: CI tooling.
//
// The predicate is a heredoc in each workflow because a reusable runs in the caller's repository and cannot read
// a script from this one. The two copies are therefore held equal here, and the real text is executed against
// real git repositories, one change per case.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const WORKFLOWS = ['node-lib-ci.yml', 'mutation-pr.yml'];

function predicateOf(file) {
  const doc = JSON.parse(execFileSync('ruby', ['-e', RUBY], { input: readFileSync(new URL(`../../workflows/${file}`, import.meta.url), 'utf8'), encoding: 'utf8' }));
  const scripts = Object.values(doc.jobs).flatMap((j) => j.steps ?? []).map((s) => s.run ?? '').filter((r) => r.includes('verdict-files.sh" <<'));
  assert.equal(scripts.length, 1, `${file} writes the predicate once`);
  const body = scripts[0].match(/<<'EOF'\n([\s\S]*?)\nEOF\n/)?.[1];
  assert.ok(body, `${file}: the predicate heredoc was not found`);
  return body;
}

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
}

const MANIFEST = { name: 'x', version: '1.0.0', scripts: { build: 'tsc', mutation: 'stryker run' }, dependencies: { a: '1.0.0' } };

/** A repository with a baseline commit and then a commit that applies `change`; returns the directory. */
function repoWith(change) {
  const dir = mkdtempSync(join(tmpdir(), 'verdict-files-'));
  git(dir, 'init', '-q', '-b', 'main');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify(MANIFEST));
  writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lock: 1\n');
  writeFileSync(join(dir, '.nvmrc'), '22\n');
  writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'baseline');
  change(dir);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'change');
  return dir;
}

/** 0: a verdict file changed, 1: none did, 2: it could not be told. */
function verdict(file, dir, env = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'verdict-lib-'));
  writeFileSync(join(tmp, 'verdict-files.sh'), predicateOf(file) + '\n');
  const r = spawnSync('bash', ['-c', `set -uo pipefail; . "${join(tmp, 'verdict-files.sh')}"; verdict_files_changed HEAD^1 HEAD`], {
    cwd: dir,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    encoding: 'utf8',
  });
  rmSync(tmp, { recursive: true, force: true });
  return r.status;
}

const write = (name, body) => (d) => {
  mkdirSync(dirname(join(d, name)), { recursive: true });
  writeFileSync(join(d, name), body);
};
const manifest = (patch) => write('package.json', JSON.stringify({ ...MANIFEST, ...patch }));

test('both workflows carry the same predicate, byte for byte', () => {
  assert.equal(predicateOf('mutation-pr.yml'), predicateOf('node-lib-ci.yml'));
});

for (const file of WORKFLOWS) {
  test(`${file}: a change to the lockfile alone is a verdict change`, () => {
    const dir = repoWith(write('pnpm-lock.yaml', 'lock: 2\n'));
    assert.equal(verdict(file, dir), 0);
    rmSync(dir, { recursive: true, force: true });
  });

  test(`${file}: the Node version file is a verdict file only where the caller names one`, () => {
    const dir = repoWith(write('.nvmrc', '24\n'));
    assert.equal(verdict(file, dir, { NODE_VERSION_FILE: '.nvmrc' }), 0, 'named: a verdict change');
    assert.equal(verdict(file, dir, { NODE_VERSION_FILE: './.nvmrc' }), 0, 'named with a leading ./');
    assert.equal(verdict(file, dir, {}), 1, 'not named: an unrelated file');
    assert.equal(verdict(file, dir, { NODE_VERSION_FILE: '' }), 1, 'empty: nothing is named');
    rmSync(dir, { recursive: true, force: true });
  });

  test(`${file}: a change that decides no verdict keeps the baseline`, () => {
    const cases = {
      'a source file': write('src/a.ts', 'export const a = 2;\n'),
      'the manifest name': manifest({ name: 'y' }),
      'the build script': manifest({ scripts: { build: 'tsc -b', mutation: 'stryker run' } }),
    };
    for (const [name, change] of Object.entries(cases)) {
      const dir = repoWith(change);
      assert.equal(verdict(file, dir, { NODE_VERSION_FILE: '.nvmrc' }), 1, `${file}: ${name}`);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`${file}: a dependency or a mutation script change is a verdict change`, () => {
    const cases = {
      'a dependency': manifest({ dependencies: { a: '2.0.0' } }),
      'the mutation script': manifest({ scripts: { build: 'tsc', mutation: 'stryker run --x' } }),
    };
    for (const [name, change] of Object.entries(cases)) {
      const dir = repoWith(change);
      assert.equal(verdict(file, dir), 0, `${file}: ${name}`);
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

function workflowSteps(file) {
  const doc = JSON.parse(execFileSync('ruby', ['-e', RUBY], { input: readFileSync(new URL(`../../workflows/${file}`, import.meta.url), 'utf8'), encoding: 'utf8' }));
  return Object.entries(doc.jobs).flatMap(([job, j]) => (j.steps ?? []).map((s) => ({ job, ...s })));
}

// The predicate reads `NODE_VERSION_FILE` from its environment and skips it when empty, so a workflow whose step
// never sets it carries a term that can never fire, and its comment says it watches a file it does not.
test('every step that writes or sources the predicate sets NODE_VERSION_FILE from the node-version-file input', () => {
  for (const file of WORKFLOWS) {
    const steps = workflowSteps(file).filter((s) => (s.run ?? '').includes('verdict-files.sh'));
    assert.ok(steps.length >= 1, `${file}: the steps that use the predicate were found`);
    for (const s of steps) {
      assert.equal(s.env?.NODE_VERSION_FILE, '${{ inputs.node-version-file }}', `${file}: step '${s.name}' reads the predicate without NODE_VERSION_FILE`);
    }
  }
});

// A Node version file the predicate watches must be the one the jobs install from.
test('every setup step of both workflows passes the node-version-file input', () => {
  for (const file of WORKFLOWS) {
    const setups = workflowSteps(file).filter((s) => (s.uses ?? '').includes('actions/setup-node-pnpm@'));
    assert.ok(setups.length > 0, `${file} has setup steps`);
    for (const s of setups) {
      assert.equal(s.with?.['node-version-file'], '${{ inputs.node-version-file }}', `${file}: job '${s.job}' sets up Node without node-version-file`);
    }
  }
});

test('a node-lib-ci caller that names a Node version file runs the mutation cold in its own setup', () => {
  const doc = readFileSync(new URL('../../workflows/node-lib-ci.yml', import.meta.url), 'utf8');
  const own = doc.match(/OWN_SETUP: \$\{\{ (.*) \}\}/);
  assert.ok(own, 'OWN_SETUP is set');
  assert.ok(own[1].includes("inputs.node-version-file != ''"), 'a caller with a Node version file is not left to the full run, which cannot know it');
});

test('a change to the file the caller names is a verdict file, in both workflows', () => {
  for (const file of WORKFLOWS) {
    const dir = repoWith(write('.nvmrc', '24\n'));
    try {
      assert.equal(verdict(file, dir, { NODE_VERSION_FILE: '.nvmrc' }), 0, `${file}: the named file changed`);
      assert.equal(verdict(file, dir, {}), 1, `${file}: with no file named, .nvmrc is not a verdict file`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
