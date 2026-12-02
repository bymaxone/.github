// Guards the verdict-file predicate that `node-lib-ci.yml` and `mutation-pr.yml` both carry, character for
// character. It decides whether a cached Stryker baseline may be reused, so a file it cannot see is a stale
// verdict kept. Layer: CI tooling.
//
// The predicate is a heredoc in each workflow because a reusable runs in the caller's repository and cannot read
// a script from this one. The two copies are therefore held equal here, and the real text is executed against
// real git repositories, one change per case.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

// The workflows run on Linux, where `realpath -e` exists; a macOS developer machine has a `realpath` that refuses it.
// The shim stands in for GNU's only where the host lacks it, so the same text is run as written on both.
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
const PATH_WITH_SHIM = `${SHIM_DIR}:${process.env.PATH}`;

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
    env: { PATH: PATH_WITH_SHIM, HOME: process.env.HOME, ...env },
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

// A link to the version file counts by the file it points to as well as by its own name: a change that moves
// the link's target moves the version without touching the link.
test('a change to the target of a symlinked Node version file is a verdict file, in both workflows', () => {
  for (const file of WORKFLOWS) {
    const dir = repoWith((d) => {
      writeFileSync(join(d, 'versions.txt'), '22\n');
      symlinkSync('versions.txt', join(d, '.nvmrc-link'));
    });
    // The baseline of this repository has no link yet; the second commit moves only the target.
    writeFileSync(join(dir, 'versions.txt'), '24\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'move the target');
    try {
      assert.equal(verdict(file, dir, { NODE_VERSION_FILE: '.nvmrc-link' }), 0, `${file}: the target changed`);
      assert.equal(verdict(file, dir, {}), 1, `${file}: with no file named, the target is not a verdict file`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// A link on the way to the version file moves the version without any name git lists being the file or its final
// target: the linked directory, or the middle link of a chain. Such a path always counts.
test('a retargeted link on the way to the Node version file is a verdict file, in both workflows', () => {
  const cases = {
    'a linked directory': {
      file: 'cfg/.nvmrc',
      setup: (d) => {
        write('v22/.nvmrc', '22\n')(d);
        write('v24/.nvmrc', '24\n')(d);
        symlinkSync('v22', join(d, 'cfg'));
      },
      change: (d) => {
        rmSync(join(d, 'cfg'));
        symlinkSync('v24', join(d, 'cfg'));
      },
    },
    'the middle link of a chain': {
      file: 'l1',
      setup: (d) => {
        write('a.txt', '22\n')(d);
        write('b.txt', '24\n')(d);
        symlinkSync('a.txt', join(d, 'l2'));
        symlinkSync('l2', join(d, 'l1'));
      },
      change: (d) => {
        rmSync(join(d, 'l2'));
        symlinkSync('b.txt', join(d, 'l2'));
      },
    },
  };
  for (const [name, c] of Object.entries(cases)) {
    for (const wf of WORKFLOWS) {
      const dir = mkdtempSync(join(tmpdir(), 'verdict-chain-'));
      try {
        git(dir, 'init', '-q', '-b', 'main');
        write('package.json', JSON.stringify(MANIFEST))(dir);
        c.setup(dir);
        git(dir, 'add', '-A');
        git(dir, 'commit', '-q', '-m', 'baseline');
        c.change(dir);
        git(dir, 'add', '-A');
        git(dir, 'commit', '-q', '-m', 'retarget');
        assert.equal(verdict(wf, dir, { NODE_VERSION_FILE: c.file }), 0, `${wf}, ${name}: the version moved`);
        assert.equal(verdict(wf, dir, {}), 1, `${wf}, ${name}: with no file named, nothing is a verdict file`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
});

test('a plain Node version file that did not change is still not a verdict file', () => {
  for (const wf of WORKFLOWS) {
    const dir = repoWith(write('docs.md', 'a change that decides no verdict\n'));
    try {
      assert.equal(verdict(wf, dir, { NODE_VERSION_FILE: '.nvmrc' }), 1, wf);
      assert.equal(verdict(wf, dir, { NODE_VERSION_FILE: './.nvmrc' }), 1, `${wf}: a leading ./`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// git quotes a name with a non-ASCII character unless told not to, and the quoted text never equals the path.
test('a changed Node version file with a non-ASCII name is a verdict file, in both workflows', () => {
  for (const wf of WORKFLOWS) {
    const dir = repoWith(write('versões/.nvmrc', '24\n'));
    try {
      assert.equal(verdict(wf, dir, { NODE_VERSION_FILE: 'versões/.nvmrc' }), 0, wf);
      assert.equal(verdict(wf, dir, { INVENTORY_EXEMPT: 'versões/.nvmrc' }), 0, `${wf}: the inventory file`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

/** Runs node-lib-ci's "Detect source changes" step as written, in a repository, and returns its outputs. */
function detect(dir, env) {
  const step = workflowSteps('node-lib-ci.yml').find((s) => s.name === 'Detect source changes' && (s.run ?? '').includes('verdict-files.sh'));
  assert.ok(step, 'the step was found');
  const tmp = mkdtempSync(join(tmpdir(), 'detect-'));
  const out = join(tmp, 'output');
  writeFileSync(out, '');
  try {
    const r = spawnSync('bash', ['-c', step.run], {
      cwd: dir,
      env: {
        PATH: PATH_WITH_SHIM,
        HOME: process.env.HOME,
        RUNNER_TEMP: tmp,
        GITHUB_OUTPUT: out,
        GITHUB_WORKSPACE: dir,
        EVENT_NAME: 'push',
        BEFORE: git(dir, 'rev-parse', 'HEAD^1'),
        SHA: git(dir, 'rev-parse', 'HEAD'),
        SOURCE_GLOBS: '^src/',
        INVENTORY_EXEMPT: '',
        INVENTORY_JEST_CONFIG: '',
        DISPATCH: 'true',
        ...env,
      },
      encoding: 'utf8',
    });
    return { status: r.status, out: r.stdout + r.stderr, outputs: readFileSync(out, 'utf8') };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// The setup action refuses an absolute version file, so Detect must not look at one as if it were usable: it measures and
// lets the setup report it. The value is joined to the workspace first, so a copy of the file at that doubled path inside
// the workspace is what would make an absolute value look like a regular file there.
test('node-lib-ci measures on an absolute Node version file, even one that also resolves below the workspace', () => {
  const dir = repoWith((d) => writeFileSync(join(d, 'docs.md'), 'a change that decides no verdict\n'));
  try {
    const abs = join(dir, '.nvmrc');
    mkdirSync(dirname(join(dir, abs)), { recursive: true });
    writeFileSync(join(dir, abs), '22\n');
    const r = detect(dir, { NODE_VERSION_FILE: abs, DISPATCH: 'false' });
    assert.equal(r.status, 0, r.out);
    assert.match(r.outputs, /run=true/, r.out);
    assert.match(r.out, /is not a regular file inside the workspace/, 'it is the guard, not the predicate, that measured');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A version file that is not a regular file inside the workspace gives the predicate nothing to compare, and a
// quiet skip would hide it. Measuring makes the setup step report the file, as mutation-pr does.
test('node-lib-ci measures, so the setup reports it, when the named Node version file cannot be used', () => {
  const dir = repoWith((d) => {
    mkdirSync(join(d, 'adir'), { recursive: true });
    writeFileSync(join(d, 'adir', 'x'), 'x\n');
    writeFileSync(join(d, 'docs.md'), 'a change that decides no verdict\n');
  });
  try {
    for (const bad of ['missing.nvmrc', 'adir', '../outside', 'adir/../.nvmrc', '/etc/hostname']) {
      const r = detect(dir, { NODE_VERSION_FILE: bad });
      assert.equal(r.status, 0, `${bad}: ${r.out}`);
      assert.match(r.outputs, /run=true/, `${bad} must force a run: ${r.out}`);
    }
    const ok = detect(dir, { NODE_VERSION_FILE: '.nvmrc' });
    assert.equal(ok.status, 0, ok.out);
    assert.match(ok.outputs, /run=false/, 'a usable file and no verdict change still skips');
    assert.match(detect(dir, { NODE_VERSION_FILE: '' }).outputs, /run=false/, 'no file named still skips');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
