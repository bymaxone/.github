// Guards the steps that decide, from the names `git diff --name-only` lists, whether work starts. Layer: CI tooling.
//
// git quotes a name that has a non-ASCII character ("src/vers\303\265es.ts", quotes included) unless told not to,
// and a quoted name never matches a pattern anchored at its first character. The steps are run as written, in a real
// repository whose only change is a file with such a name, so a step that reads the quoted form decides wrongly.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const SCRIPTS = new URL('..', import.meta.url).pathname;

function stepOf(workflow, includes) {
  const doc = JSON.parse(
    execFileSync('ruby', ['-e', RUBY], { input: readFileSync(new URL(`../../workflows/${workflow}`, import.meta.url), 'utf8'), encoding: 'utf8' }),
  );
  const found = Object.values(doc.jobs).flatMap((j) => j.steps ?? []).filter((s) => (s.run ?? '').includes(includes));
  assert.equal(found.length, 1, `${workflow}: the step with ${includes} was found once`);
  return found[0];
}

const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();

/** A repository with a baseline commit and a second commit that adds `file`; `prepare` may add more to the baseline. */
function repoAdding(file, prepare = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'name-quoting-'));
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), 'x\n');
  prepare(dir);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'baseline');
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), 'x\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'change');
  return dir;
}

/** Runs a step's script as written in `dir`; returns what it wrote to GITHUB_OUTPUT. */
function runStep(step, dir, env) {
  const tmp = mkdtempSync(join(tmpdir(), 'name-quoting-out-'));
  const out = join(tmp, 'output');
  writeFileSync(out, '');
  try {
    const r = spawnSync('bash', ['-c', step.run], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, RUNNER_TEMP: tmp, GITHUB_OUTPUT: out, GITHUB_WORKSPACE: dir, ...env },
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return readFileSync(out, 'utf8');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const detectEnv = (dir) => ({
  EVENT_NAME: 'push',
  BEFORE: git(dir, 'rev-parse', 'HEAD^1'),
  SHA: git(dir, 'rev-parse', 'HEAD'),
  SOURCE_GLOBS: '^src/',
  INVENTORY_EXEMPT: '',
  INVENTORY_JEST_CONFIG: '',
  DISPATCH: 'false',
});

const SOURCES = [
  ['node-lib-ci.yml', 'Detect source changes', '--name-only "$base" "$SHA"'],
  ['node-ci.yml', 'Detect application-source changes', '--name-only "$base" "$SHA"'],
  ['rust-ci.yml', 'Detect source changes', '--name-only "$base" "$SHA"'],
];

for (const [workflow, name, marker] of SOURCES) {
  test(`${workflow}: a source file with a non-ASCII name starts the mutation job`, () => {
    const step = stepOf(workflow, marker);
    assert.equal(step.name, name);
    const dir = repoAdding('src/versões.ts');
    try {
      assert.match(runStep(step, dir, detectEnv(dir)), /run=true/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`${workflow}: an ASCII source file still starts it, and a change outside the globs still does not`, () => {
    const step = stepOf(workflow, marker);
    for (const [file, want] of [['src/a.ts', /run=true/], ['docs/ação.md', /run=false/]]) {
      const dir = repoAdding(file);
      try {
        assert.match(runStep(step, dir, detectEnv(dir)), want, file);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
}

test('script-template-lint.yml: a template file with a non-ASCII name selects its adopters', () => {
  const step = stepOf('script-template-lint.yml', 'lint-copies.mjs plan');
  const prepare = (d) => {
    mkdirSync(join(d, '.github'), { recursive: true });
    // The plan reads the real tool; the adopter list and the template directory are the repository's own.
    symlinkSync(SCRIPTS.replace(/\/$/, ''), join(d, '.github', 'scripts'));
    writeFileSync(join(d, '.github', 'script-adopters.txt'), 'o/r check-x\n');
    mkdirSync(join(d, '.github', 'script-templates', 'check-x'), { recursive: true });
    writeFileSync(join(d, '.github', 'script-templates', 'check-x', 'template.json'), '{}\n');
  };
  const dir = repoAdding('.github/script-templates/check-x/versões.mjs', prepare);
  try {
    assert.match(runStep(step, dir, { EVENT: 'pull_request' }), /^count=1$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The placeholder refusal lists every tracked file and fails on a `.keep`; a quoted name ends in a quote, so the
// pattern anchored at the end of the name never matched a `.keep` under a directory with a non-ASCII name.
for (const workflow of ['node-lib-ci.yml', 'node-ci.yml', 'rust-ci.yml']) {
  test(`${workflow}: the placeholder refusal sees a .keep under a non-ASCII directory, and an ASCII one`, () => {
    const step = stepOf(workflow, "(^|/)\\.(git)?keep$");
    assert.equal(step.name, 'Refuse empty-directory placeholders');
    for (const [file, status] of [['ação/.keep', 1], ['docs/.gitkeep', 1], ['ação/real.md', 0]]) {
      const dir = repoAdding(file);
      try {
        const r = spawnSync('bash', ['-c', step.run], { cwd: dir, env: { PATH: process.env.PATH, HOME: process.env.HOME }, encoding: 'utf8' });
        assert.equal(r.status, status, `${file}: ${r.stdout}${r.stderr}`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
}
