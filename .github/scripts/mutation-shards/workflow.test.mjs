// Guards the one block of mutation-full.yml that exists twice. Layer: CI tooling.
//
// The step that decides whether anything can have moved the score lives in the single job and,
// copied, in the plan job: a reusable workflow cannot share a step between two jobs without
// moving it into a composite action, and that move changes the single job every caller runs
// today. A copy that drifts is a plan job that skips (or runs) a week the single job would not,
// so the two texts must be identical. When they are, this passes; when someone edits one, this is
// the red check that says to edit the other.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

const workflow = readFileSync(new URL('../../workflows/mutation-full.yml', import.meta.url), 'utf8');

/** Every step whose name starts with `name`, as text, up to the next step of the same job. */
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

test('the decide step is identical in the single job and the plan job', () => {
  const copies = stepsNamed('Decide whether anything can have moved the score');
  assert.equal(copies.length, 2, 'one copy per job that decides');
  assert.ok(copies[0].includes('git diff --quiet'), 'the extraction found the whole step');
  assert.equal(copies[1], copies[0]);
});

// A push the self-test reacts to must also be a change the reusable's decide step counts as able to
// move the score. Otherwise the plan skips, no report is uploaded, and the self-test's compare job
// fails on an edit to the self-test itself.
test('every path that triggers the self-test is covered by the score-paths it passes', () => {
  const selftest = readFileSync(new URL('../../workflows/mutation-full-selftest.yml', import.meta.url), 'utf8');
  const pushBlock = selftest.slice(selftest.indexOf('  push:'), selftest.indexOf('permissions:'));
  const triggers = [...pushBlock.matchAll(/^ {6}- (\S+)$/gm)].map((m) => m[1].replace(/\/\*\*$/, ''));
  const scoreBlock = selftest.slice(selftest.indexOf('score-paths: >-'), selftest.indexOf('\n\n', selftest.indexOf('score-paths: >-')));
  const scorePaths = scoreBlock.split('\n').slice(1).join(' ').split(/\s+/).filter(Boolean).map((p) => p.replace(/\/$/, ''));
  assert.ok(triggers.length > 0 && scorePaths.length > 0, 'both lists were found');
  const uncovered = triggers.filter((t) => !scorePaths.some((s) => t === s || t.startsWith(`${s}/`)));
  assert.deepEqual(uncovered, []);
});

// A finished shard must keep its numbers and must not be failed by writing them. The summary is
// its own step, before the first upload; a score it cannot write is a warning, and it keeps
// score.mjs from also appending to the summary (which would print the line twice).
test('the shard summary warns instead of failing, before the upload, and writes the score once', () => {
  const [summary] = stepsNamed("Write this shard's score and counts to the summary");
  assert.ok(summary, 'the summary step exists');
  assert.doesNotMatch(summary, /continue-on-error/);
  assert.match(summary, /else\n\s+echo "::warning title=Mutation shard/);
  assert.match(summary, /env -u GITHUB_STEP_SUMMARY node "\$tools\/score\.mjs"/);
  assert.ok(workflow.indexOf(summary) < workflow.indexOf("      - name: Upload this shard's report\n"));
});

test('a score that cannot be written leaves a warning and a passing step; one that can is written whole', () => {
  const [summary] = stepsNamed("Write this shard's score and counts to the summary");
  const script = summary.slice(summary.indexOf('        run: |\n') + '        run: |\n'.length)
    .split('\n').map((l) => l.slice(10)).join('\n');
  const dir = mkdtempSync(join(tmpdir(), 'shard-summary-'));
  try {
    mkdirSync(join(dir, 'reports'));
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'reports', 'stryker-shard-1.json'), '{}');
    const run = (fake, override = {}) => {
      writeFileSync(join(dir, 'bin', 'node'), `#!/bin/sh\n${fake}\n`, { mode: 0o755 });
      writeFileSync(join(dir, 'summary.md'), '');
      const env = { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, SHARD: '1',
        MUTATION_TOOLS: dir, RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: join(dir, 'summary.md'), ...override };
      if (env.MUTATION_TOOLS === undefined) delete env.MUTATION_TOOLS;
      const out = execFileSync('bash', ['-e', '-c', script], { cwd: dir, env, encoding: 'utf8' });
      return { out, written: readFileSync(join(dir, 'summary.md'), 'utf8') };
    };

    const good = run('if [ "$1" = "-p" ]; then echo "a.js, b.js"; else echo "Mutation score 100.00"; fi');
    assert.match(good.written, /^- shard 1 score and counts .*\n  - Mutation score 100\.00\n  - files: a\.js, b\.js\n$/);
    assert.doesNotMatch(good.out, /::warning/);

    for (const fake of ['exit 1', 'if [ "$1" = "-p" ]; then exit 1; else echo "Mutation score 1"; fi']) {
      const bad = run(fake);
      assert.match(bad.out, /::warning title=Mutation shard 1::/);
      assert.equal(bad.written, '');
    }

    // A summary file that cannot be appended to (here a directory), and tooling that was never
    // fetched: both leave the step passing, with the warning.
    const scored = 'case "$1" in -p) echo "a.js";; */nowhere/*|/score.mjs) exit 1;; *) echo "Mutation score 1";; esac';
    for (const override of [{ GITHUB_STEP_SUMMARY: dir }, { MUTATION_TOOLS: undefined }]) {
      assert.match(run(scored, override).out, /::warning title=Mutation shard 1::/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A mutant killed by an `it.each` row under its unformatted title is recorded in a single run's
// file by that title, which Stryker cannot match to a test, so the single run's file reuses fewer
// results than the merged one. The self-test accepts exactly that difference and nothing else.
test('the self-test expects the merged file to reuse the single run\'s results plus the unmatched ones, exactly', () => {
  const selftest = readFileSync(new URL('../../workflows/mutation-full-selftest.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(selftest, /^\s*diff control\.reuse sharded\.reuse$/m);
  assert.doesNotMatch(selftest, / -ge /);
  assert.match(selftest, /compare\.mjs --unmatched "\$RUNNER_TEMP\/control\/stryker-incremental\.json"/);
  assert.match(selftest, /test "\$\(reused "\$sreuse"\)" -eq "\$\(\( \$\(reused "\$creuse"\) \+ extra \)\)"/);
});

// The tooling and the downloaded artifacts must not sit inside the consumer's workspace. The
// aggregate runs the consumer's own unit suite there (the inventory) and every shard runs its dry
// run there, so any file the workflow adds is a file a test that walks the tree can count. Measured
// on nest-auth: an `actions/checkout` sparse-checkout is cone mode, which also brings every file at
// the root of this repository, and the consumer's AGENTS.md-size spec read ours on top of its own.
test('no step puts a file of ours inside the consumer workspace', () => {
  assert.doesNotMatch(workflow, /path: \.mutation-shards/, 'the tooling is fetched outside the workspace');
  assert.doesNotMatch(workflow, /sparse-checkout:/, 'cone mode would bring the root files too');
  assert.doesNotMatch(workflow, /repository: \$\{\{ job\.workflow_repository \}\}/, 'no checkout of this repository into a consumer job');
  const downloads = [...workflow.matchAll(/uses: actions\/download-artifact@[^\n]*\n {8}with:\n(?: {10}[^\n]*\n)*? {10}path: ([^\n]+)/g)].map((m) => m[1]);
  assert.ok(downloads.length === 3, 'every download step was found');
  assert.deepEqual(downloads.filter((p) => !p.startsWith('${{ runner.temp }}/')), []);
  assert.doesNotMatch(workflow, /--dir mutation-weights|--out mutation-plan\b|--plan mutation-plan\//, 'scripts read and write under the runner temp directory');
});

test('the tooling fetch is the same, and fails closed, in the plan, shard and aggregate jobs', () => {
  // The plan job's copy also carries the `if:` that skips it with the rest of that job.
  const copies = stepsNamed("Fetch the shard tooling from this workflow's own commit").map((c) => c.replace("        if: steps.changed.outputs.run == 'true'\n", ''));
  assert.equal(copies.length, 3, 'one copy per job that runs the tooling');
  assert.equal(copies[1], copies[0]);
  assert.equal(copies[2], copies[0]);
  const [fetch] = copies;
  assert.match(fetch, /repos\/\$WORKFLOW_REPOSITORY\/tarball\/\$WORKFLOW_SHA/, 'the exact commit, never a branch');
  assert.match(fetch, /--strip-components=1/);
  assert.match(fetch, /%\{http_code\}/);
  assert.match(fetch, /\[ "\$status" = 200 \]/, 'a non-200 answer stops the job');
  assert.match(fetch, /-n "\$GH_TOKEN"/, 'an empty token stops the job');
  assert.match(fetch, /for script in plan\.mjs last-run-timing\.mjs instrument\.mjs shard-config\.mjs collect\.mjs merge\.mjs score\.mjs memory\.mjs sample\.sh swap\.sh run-shard\.mjs partial-reporter\.cjs; do/, 'every script the jobs run is required to exist after the extraction');
  assert.match(workflow, /Tooling commit: \$\{\{ job\.workflow_sha \}\}/, 'a run still says which code scored it');
});

test('reports/ stays in the workspace and says why', () => {
  assert.match(workflow, /`reports\/` stays at the\s+#\s+workspace path/);
});

// The fixture runs Jest with `enableFindRelatedTests`: a spec that imports none of the mutated
// files is left out of Stryker's dry run, so it never runs in a shard's workspace, and the
// inventory then finds a unit test the mutation run did not record. The workspace spec must
// therefore import every source file the fixture mutates.
test('the fixture workspace spec is related to every mutated source file', () => {
  const spec = readFileSync(new URL('../../../fixture/test/workspace.spec.js', import.meta.url), 'utf8');
  const sources = readdirSync(new URL('../../../fixture/src/', import.meta.url)).filter((f) => f.endsWith('.js'));
  assert.ok(sources.length >= 2, 'the sources were found');
  const unrelated = sources.filter((f) => !spec.includes(`require('../src/${f.replace(/\.js$/, '')}')`));
  assert.deepEqual(unrelated, []);
});

// The compare job runs Stryker in its workspace, and that run's dry run includes the fixture's
// workspace spec, which fails on any entry the repository does not have. What the job downloads and
// writes therefore lives under the runner temp directory, apart from `reports/`.
test('the self-test compare job keeps what it downloads and writes out of the workspace', () => {
  const selftest = readFileSync(new URL('../../workflows/mutation-full-selftest.yml', import.meta.url), 'utf8');
  const compare = selftest.slice(selftest.indexOf('  compare:'));
  const downloads = [...compare.matchAll(/path: (.+)/g)].map((m) => m[1]);
  assert.equal(downloads.length, 3, 'the three artifacts');
  assert.deepEqual(downloads.filter((p) => !p.startsWith('${{ runner.temp }}/')), []);
  assert.doesNotMatch(compare, /(?<![\w/"])reuse-\$2\.log|tee (?:control|sharded)\.reuse|\.\/plan\//, 'no log or result file lands in the workspace');
});

// The weights come from the newest completed run that left a report, not from the last green run:
// the first sharded runs of a library are red while it is still being fixed, and they are the only
// ones that have a report. Found on a real consumer, whose plan fell back to file sizes twice.
test('the plan fetches its weights through weights-run, not from the last successful run', () => {
  const [fetch] = stepsNamed("Fetch the last run's report, to weight the split");
  assert.ok(fetch, 'the step exists');
  assert.match(fetch, /node "\$MUTATION_TOOLS\/weights-run\.mjs"/);
  assert.doesNotMatch(fetch, /--status success/);
  assert.doesNotMatch(fetch, /gh run list/, 'the selection is the script\'s, which is tested');
});

/** The text of one job of the workflow, from its id line to the next job. */
function jobText(id) {
  const start = workflow.indexOf(`\n  ${id}:\n`);
  assert.notEqual(start, -1, `job ${id} exists`);
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][\w-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

const DEFAULT_BRANCH_ONLY = "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)";

// A dispatch on another ref must not skip every job: no score and no failure reads as fine. The
// guard job fails it, and the jobs that did the work keep their ids and check names.
test('a run on another ref fails in a guard job rather than skipping silently', () => {
  const guard = jobText('guard');
  assert.match(guard, /if: github\.ref != format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)/);
  assert.match(guard, /::error title=mutation-full::/);
  assert.match(guard, /\n\s+exit 1\n/);
  assert.match(guard, /permissions: \{\}/);
  assert.ok(!/uses:/.test(guard), 'it runs no action and no repository code');
  // The value comes in through env and is cleaned before it reaches a workflow command.
  assert.match(guard, /DEFAULT_BRANCH: \$\{\{ github\.event\.repository\.default_branch \}\}/);
  assert.match(guard, /tr -d '\\000-\\037\\177'/);
  assert.ok(!guard.includes('${{ github.ref'), 'the ref is not interpolated into the script');
});

test('every job that does the work still runs on the default branch only, so none can run beside the guard', () => {
  for (const id of ['full', 'plan', 'shard', 'aggregate']) {
    assert.ok(jobText(id).includes(DEFAULT_BRANCH_ONLY), `${id} is limited to the default branch`);
  }
});

test('the jobs and their check names are the ones callers already require', () => {
  const names = [...workflow.matchAll(/^ {2}([a-z][\w-]*):\n {4}name: (.+)$/gm)].map((m) => `${m[1]}=${m[2]}`);
  assert.deepEqual(names, [
    'guard=Default branch only',
    'full=Full mutation run',
    'plan=Plan mutation shards',
    'shard=Mutation shard',
    'aggregate=Aggregate mutation shards',
  ]);
});

// Scenario: a caller writes score-paths over several lines, or with a glob. Rule: every entry reaches
// git as its own pathspec, and git (not the shell) matches the glob, so a file removed from the
// working tree still counts as a change.
test('the decide step hands git each score path as one pathspec', () => {
  const [step] = stepsNamed('Decide whether anything can have moved the score');
  const lines = step.split('\n').map((line) => line.slice(10));
  const from = lines.findIndex((line) => line.startsWith('read -r -a score_paths'));
  assert.ok(from > 0, 'the split line was found');
  const script = `set -euo pipefail\n${lines.slice(from, lines.lastIndexOf('fi') + 1).join('\n')}`;
  const dir = mkdtempSync(join(tmpdir(), 'score-paths-'));
  try {
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();
    const write = (file, text) => {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    };
    git('init', '-q');
    for (const file of ['src/a.js', 'test/b.js', 'cfg/one.json', 'cfg/two.json', 'other.md', 'pkg/x/src/i.js']) write(file, '1');
    git('add', '-A');
    git('commit', '-qm', 'base');
    const last = git('rev-parse', 'HEAD');
    rmSync(join(dir, 'cfg/two.json'));
    write('other.md', '2');
    write('pkg/x/src/i.js', '2');
    git('commit', '-qam', 'change');
    const decide = (paths) => {
      const out = join(dir, '.git/out');
      writeFileSync(out, '');
      const log = execFileSync('bash', ['-c', script], { cwd: dir, encoding: 'utf8', env: { ...process.env, SCORE_PATHS: paths, NODE_VERSION_FILE: '', last, GITHUB_OUTPUT: out } });
      return { out: readFileSync(out, 'utf8').trim(), log };
    };
    assert.equal(decide('src/ test/').out, 'run=false');
    assert.equal(decide('src/\n  test/\tcfg/one.json\n').out, 'run=false');
    const glob = decide('src/\ncfg/*.json');
    assert.equal(glob.out, 'run=true');
    assert.match(glob.log, /^cfg\/two\.json$/m);
    // A glob that names a directory selects what changed under it, as the shell's expansion did.
    for (const paths of ['pkg/*/src', 'pkg/*/src/', 'pkg/*/', 'pk?', 'pkg/[x]', 'pkg/*/src test/']) {
      assert.equal(decide(paths).out, 'run=true', paths);
    }
    // An exclusion is left as written, and a glob over an untouched directory still selects nothing.
    assert.equal(decide('pkg/ :!pkg/*/src/*').out, 'run=false');
    assert.equal(decide('tes?').out, 'run=false');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Scenario: the changed names the decide step prints include a non-ASCII one. Rule: they are printed as written, in both
// copies of the step; git quotes and escapes such a name ("src/vers\303\265es.js") unless told not to.
test('the decide step prints a non-ASCII changed name as written, in both copies', () => {
  const copies = stepsNamed('Decide whether anything can have moved the score');
  assert.equal(copies.length, 2);
  for (const step of copies) {
    const lines = step.split('\n').map((line) => line.slice(10));
    const from = lines.findIndex((line) => line.startsWith('read -r -a score_paths'));
    assert.ok(from > 0, 'the split line was found');
    const script = `set -euo pipefail\n${lines.slice(from, lines.lastIndexOf('fi') + 1).join('\n')}`;
    const dir = mkdtempSync(join(tmpdir(), 'score-names-'));
    try {
      const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();
      git('init', '-q');
      mkdirSync(join(dir, 'src'));
      writeFileSync(join(dir, 'src/a.js'), '1');
      git('add', '-A');
      git('commit', '-qm', 'base');
      const last = git('rev-parse', 'HEAD');
      writeFileSync(join(dir, 'src/versões.js'), '1');
      git('add', '-A');
      git('commit', '-qm', 'change');
      const out = join(dir, '.git/out');
      writeFileSync(out, '');
      const log = execFileSync('bash', ['-c', script], { cwd: dir, encoding: 'utf8', env: { ...process.env, SCORE_PATHS: 'src/', NODE_VERSION_FILE: '', last, GITHUB_OUTPUT: out } });
      assert.equal(readFileSync(out, 'utf8').trim(), 'run=true');
      assert.match(log, /^src\/versões\.js$/m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// Scenario: a caller selects its Node version with node-version-file. Rules: the file counts as a
// change whatever the caller's score-paths say, in the single job and in the plan job, as a literal
// pathspec (a glob character in its name is not a pattern); and a file the setup action would refuse
// is never skipped past, or a typo in the input would skip every run without a word.
test('the decide step counts the Node version file as able to move the score', () => {
  const copies = stepsNamed('Decide whether anything can have moved the score');
  assert.equal(copies.length, 2);
  for (const step of copies) assert.match(step, /NODE_VERSION_FILE: \$\{\{ inputs\.node-version-file \}\}/);
  const lines = copies[0].split('\n').map((line) => line.slice(10));
  const from = lines.findIndex((line) => line.startsWith('read -r -a score_paths'));
  // The runner's default shell is `bash -eo pipefail`, without -u, so the empty score-paths case runs as it does there.
  const script = `set -eo pipefail\n${lines.slice(from, lines.lastIndexOf('fi') + 1).join('\n')}`;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'node-version-file-')));
  const dir = join(root, 'repo');
  mkdirSync(dir);
  // The runner's realpath is GNU's, which has `-e`; where the local one lacks it, a stand-in with the
  // same contract (the canonical path, or a failure when it is missing) is put first on the PATH.
  const bin = join(root, 'bin');
  mkdirSync(bin);
  if (spawnSync('realpath', ['-e', '--', '/']).status !== 0) {
    writeFileSync(join(bin, 'realpath'), `#!/bin/sh\nexec node -e 'try { console.log(require("fs").realpathSync(process.argv[1])) } catch { process.exit(1) }' "$3"\n`);
    chmodSync(join(bin, 'realpath'), 0o755);
  }
  try {
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q');
    for (const file of ['src/a.js', '.nvmrc', '[x].nvmrc', 'x.nvmrc', 'stable.nvmrc', 'adir/f', 'cfg/node-version']) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), '24');
    }
    writeFileSync(join(root, 'outside.nvmrc'), '22');
    symlinkSync(join(root, 'outside.nvmrc'), join(dir, 'link-out'));
    symlinkSync(join(dir, 'stable.nvmrc'), join(dir, 'link-in'));
    symlinkSync(join(dir, 'cfg/node-version'), join(dir, 'link-cfg'));
    git('add', '-A');
    git('commit', '-qm', 'base');
    const last = git('rev-parse', 'HEAD');
    writeFileSync(join(dir, '.nvmrc'), '26');
    writeFileSync(join(dir, 'x.nvmrc'), '26');
    writeFileSync(join(dir, 'cfg/node-version'), '26');
    git('commit', '-qam', 'upgrade node');
    const decide = (versionFile, paths = 'src/') => {
      const out = join(dir, '.git/out');
      writeFileSync(out, '');
      execFileSync('bash', ['-c', script], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SCORE_PATHS: paths, NODE_VERSION_FILE: versionFile, GITHUB_WORKSPACE: dir, last, GITHUB_OUTPUT: out } });
      return readFileSync(out, 'utf8').trim();
    };
    assert.equal(decide(''), 'run=false', 'without a file, a Node change alone is not counted');
    assert.equal(decide('.nvmrc'), 'run=true');
    assert.equal(decide('[x].nvmrc'), 'run=false', 'the name is literal, so [x] does not match x.nvmrc');
    assert.equal(decide('stable.nvmrc'), 'run=false', 'a valid file that did not change does not run it');
    assert.equal(decide('link-in'), 'run=false', 'a symlink that stays inside the workspace is valid');
    // The version moves when the target of a symlink changes, though the link entry itself does not.
    assert.equal(decide('link-cfg'), 'run=true', 'only the target of the link changed');
    // Every file the setup action refuses reaches it, changed or not: it is the one that says why.
    for (const bad of ['missing.nvmrc', 'adir', 'link-out', join(dir, 'stable.nvmrc'), '../outside.nvmrc', 'adir/../stable.nvmrc', 'adir/..']) {
      assert.equal(decide(bad), 'run=true', bad);
    }
    // An empty score-paths already means the whole tree, which the file is part of, so it is not narrowed.
    assert.equal(decide('stable.nvmrc', ''), 'run=true', 'the whole tree changed since the last run');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Scenario: the reusables lint and download without muting anything. Rule: no check is switched off
// for the whole run, and a missing coverage artifact is handled by the action's own matching.
test('the batch of suppressions that has a documented fix stays removed', () => {
  const read = (name) => readFileSync(new URL(`../../workflows/${name}`, import.meta.url), 'utf8');
  for (const name of readdirSync(new URL('../../workflows/', import.meta.url))) {
    assert.doesNotMatch(read(name), /shellcheck disable|-shellcheck=/, name);
  }
  const report = read('node-ci.yml').split('\n  coverage-report:\n')[1];
  const download = report.slice(0, report.indexOf('- name: Publish combined coverage'));
  assert.match(download, /^ {10}pattern: coverage-unit$/m);
  assert.doesNotMatch(download, /continue-on-error/);
});

// Scenario: the per-push job and the full run measure the same commit, and the per-push job saves
// first. A cache entry cannot be overwritten, so a shared key makes the full run's save a no-op that
// leaves the job green. Rule: the full run saves under its own key, one per run and attempt, that the
// per-push restore prefix still matches.
test('the full run saves its baseline under a key the per-push job never takes', () => {
  const perPush = readFileSync(new URL('../../workflows/node-lib-ci.yml', import.meta.url), 'utf8');
  const [, perPushKey, restorePrefix] = perPush.match(/\n +key: (stryker-incremental-\S.*)\n +restore-keys: \|\n +(\S+)\n/);
  const saves = stepsNamed("Save the incremental baseline for the week's pushes");
  assert.equal(saves.length, 2, 'the single job and the aggregate job each save');
  for (const step of saves) {
    const [, key] = step.match(/\n +key: (.+)/);
    // The commit key of the per-push job, with the hash of the selection files in front of the commit.
    assert.equal(key, perPushKey.replace('stryker-incremental-', 'stryker-incremental-\${{ steps.selection.outputs.hash }}-') + '-full\${{ steps.paths.outputs.suffix }}-\${{ github.run_id }}-\${{ github.run_attempt }}');
    assert.ok(key.startsWith(restorePrefix), 'the per-push restore prefix matches it');
  }
});

// The thin caller's restore reads `stryker-incremental-<hash>-`, and the hash is that of this list, in this
// order: `hashFiles` over the same patterns in another order is another hash. Pinned as a fixture rather than
// read from the other repository at test time; it is the restore prefix of bymaxone/bymax-one at cf72a39,
// .github/workflows/ci.yml lines 55 and 628.
const TEMPLATE_RESTORE_PREFIX = "stryker-incremental-${{ hashFiles('stryker.config.json', 'jest.stryker.config.ts', 'jest.config.ts') }}-";

/** The default of the `selection-files` input, as the lines it holds. */
function selectionDefault() {
  const [, body] = workflow.match(/\n {6}selection-files:\n(?: {8}.*\n)+? {8}type: string\n {8}default: \|-\n((?: {10}.*\n)+)/);
  return body.split('\n').filter(Boolean).map((l) => l.slice(10));
}

test('the default selection files are the template list, newline-separated, in its order', () => {
  const template = [...TEMPLATE_RESTORE_PREFIX.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(selectionDefault(), template);
  assert.match(workflow, /\n {8}default: \|-\n {10}stryker\.config\.json\n {10}jest\.stryker\.config\.ts\n {10}jest\.config\.ts\n\npermissions:/, 'no trailing newline, which is a separate pattern line');
});

test('the full run saves under the template restore prefix, with the commit after the hash', () => {
  const hashStep = stepsNamed('Hash the selection files');
  assert.equal(hashStep.length, 2, 'the single job and the aggregate job each hash');
  for (const step of hashStep) assert.match(step, /\n {10}SELECTION_HASH: \$\{\{ hashFiles\(inputs\.selection-files\) \}\}\n/);
  for (const step of stepsNamed("Save the incremental baseline for the week's pushes")) {
    const [, key] = step.match(/\n +key: (.+)/);
    // The one list of the input, as the template calls hashFiles with it.
    const list = selectionDefault().map((f) => `'${f}'`).join(', ');
    const asTemplate = key.replace('${{ steps.selection.outputs.hash }}', `\${{ hashFiles(${list}) }}`);
    assert.ok(asTemplate.startsWith(TEMPLATE_RESTORE_PREFIX), asTemplate);
    // The commit follows the hash, as the gate of the per-push job reads it.
    assert.match(key, /^stryker-incremental-\$\{\{ steps\.selection\.outputs\.hash \}\}-\$\{\{ github\.sha \}\}-full/);
  }
});

test('the selection files are checked, then hashed, in the two jobs that save, with the same text', () => {
  for (const name of ['Check the selection files', 'Hash the selection files']) {
    const copies = stepsNamed(name);
    assert.equal(copies.length, 2, name);
    assert.equal(copies[1], copies[0]);
  }
  for (const id of ['full', 'aggregate']) {
    const job = jobText(id);
    const steps = [...job.matchAll(/^ {6}- (?:name: (.+)|uses: (\S+))$/gm)].map((m) => m[1] ?? m[2]);
    const at = ['Check the working directory and the incremental file', 'Check the selection files', 'Hash the selection files', "Save the incremental baseline for the week's pushes"].map((n) => steps.indexOf(n));
    assert.ok(at.every((i) => i >= 0), `${id}: all four steps exist`);
    assert.deepEqual(at, [...at].sort((a, b) => a - b), `${id}: in that order`);
  }
  for (const id of ['plan', 'shard']) assert.doesNotMatch(jobText(id), /selection-files|selection\.outputs/, `${id} saves nothing and hashes nothing`);
});

test('the selection files check accepts a list inside the checkout and refuses the rest', () => {
  const script = scriptOf(stepsNamed('Check the selection files')[0]);
  const run = (value) => spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { PATH: process.env.PATH, SELECTION_FILES: value } });
  for (const value of [selectionDefault().join('\n'), 'a.json', 'a.json\n\n  b.ts\n', 'pkg/stryker.config.json\n!pkg/skip.json']) {
    const r = run(value);
    assert.equal(r.status, 0, `${JSON.stringify(value)}: ${r.stdout}${r.stderr}`);
  }
  const refused = ['', '  \n', '--follow-symbolic-links\na', '#comment\na', 'a\n/etc/passwd', 'a\n  /abs', 'a\n../b', 'a\nx/../../b', 'a\r\nb', 'a\u0001b'];
  for (const value of refused) {
    const r = run(value);
    assert.equal(r.status, 1, `${JSON.stringify(value)}: ${r.stdout}`);
    assert.match(r.stdout, /^::error title=mutation-full::selection-files /, JSON.stringify(value));
    assert.equal(r.stdout.trim().split('\n').length, 1, 'one error line, the value is never echoed');
  }
});

test('an empty hash fails the run and a hash is exported as is', () => {
  const script = scriptOf(stepsNamed('Hash the selection files')[0]);
  const root = mkdtempSync(join(tmpdir(), 'selection-hash-'));
  try {
    const out = join(root, 'out');
    writeFileSync(out, '');
    const run = (hash) => spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { PATH: process.env.PATH, SELECTION_HASH: hash, GITHUB_OUTPUT: out } });
    const empty = run('');
    assert.equal(empty.status, 1);
    assert.match(empty.stdout, /^::error title=mutation-full::none of the selection-files matches a file/);
    assert.equal(readFileSync(out, 'utf8'), '', 'no key is exported for an empty hash');
    const full = 'f'.repeat(64);
    assert.equal(run(full).status, 0);
    assert.equal(readFileSync(out, 'utf8'), `hash=${full}\n`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// `concurrency` reaches Stryker only through the shard job; the single job runs the caller's own command. A
// value set with one shard must not pass in silence, and the warning must sit in the job that ignores it.
test('the single job warns when concurrency is set, and only the shard job reads it', () => {
  const single = workflow.slice(workflow.indexOf('    name: Full mutation run'), workflow.indexOf('    name: Plan mutation shards'));
  const [warn] = stepsNamed('Warn that concurrency is not read with one shard');
  assert.ok(warn && single.includes(warn), 'the warning step is in the single job');
  assert.match(warn, /if: inputs\.concurrency != 0\n/);
  assert.match(warn, /CONCURRENCY: \$\{\{ inputs\.concurrency \}\}/);
  assert.match(warn, /echo "::warning title=Mutation concurrency::/);
  assert.doesNotMatch(single.replace(warn, ''), /inputs\.concurrency/);
  const reads = [...workflow.matchAll(/\$\{\{ inputs\.concurrency \}\}/g)].length;
  assert.equal(reads, 2, 'the warning and the shard job');
});

// --- working-directory and incremental-file ---------------------------------------------------
//
// A caller may keep the package to mutate in a subdirectory of its checkout. The run steps then run
// there (a job-level default), while the install, the checkout and the cache and artifact paths
// (which are read from the workspace root) must be told where it is.

/** The shell script of a step, indented as it is in the file. */
function scriptOf(step) {
  const lines = step.split('\n');
  const at = lines.findIndex((l) => l === '        run: |');
  assert.notEqual(at, -1, 'the step has a script');
  return lines.slice(at + 1).map((l) => l.slice(10)).join('\n');
}

/** A directory for a `realpath` with the contract of GNU's `-e` where the local one lacks it (macOS). */
function realpathDir(root) {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  if (spawnSync('realpath', ['-e', '--', '/']).status !== 0) {
    writeFileSync(join(bin, 'realpath'), `#!/bin/sh\nexec node -e 'try { console.log(require("fs").realpathSync(process.argv[1])) } catch { process.exit(1) }' "$3"\n`);
    chmodSync(join(bin, 'realpath'), 0o755);
  }
  return bin;
}

const PATHS_STEP = 'Check the working directory and the incremental file';

test('every job that reads the working directory checks it first, with the same text', () => {
  const copies = stepsNamed(PATHS_STEP);
  assert.equal(copies.length, 4, 'one copy in each of full, plan, shard and aggregate');
  for (const copy of copies) assert.equal(copy, copies[0]);
  for (const id of ['full', 'plan', 'shard', 'aggregate']) {
    const job = jobText(id);
    const steps = [...job.matchAll(/^ {6}- (?:name: (.+)|uses: (\S+))$/gm)].map((m) => m[1] ?? m[2]);
    const checkout = steps.findIndex((s) => s.startsWith('actions/checkout@'));
    const at = steps.indexOf(PATHS_STEP);
    assert.ok(at > checkout, `${id}: the check follows the checkout`);
  }
});

test('the check accepts a directory inside the checkout and says where the files are', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'paths-step-')));
  try {
    const bin = realpathDir(root);
    const workspace = join(root, 'ws');
    mkdirSync(join(workspace, 'pkg', 'sub'), { recursive: true });
    for (const d of ['@(x)', '+(x)', '(g)']) mkdirSync(join(workspace, 'pkg', d));
    mkdirSync(join(root, 'outside'));
    writeFileSync(join(workspace, 'pkg', 'file'), '');
    symlinkSync(join(workspace, 'pkg'), join(workspace, 'link-in'));
    symlinkSync(join(root, 'outside'), join(workspace, 'link-out'));
    const script = scriptOf(stepsNamed(PATHS_STEP)[0]);
    const run = (dirInput, fileInput = 'reports/stryker-incremental.json') => {
      const out = join(root, 'out');
      writeFileSync(out, '');
      const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_WORKSPACE: workspace, GITHUB_OUTPUT: out, SCOPE: '', WORKING_DIRECTORY: dirInput, INCREMENTAL_FILE: fileInput } });
      return { ...r, outputs: readFileSync(out, 'utf8').trim().split('\n').filter(Boolean) };
    };
    const ok = [
      ['.', 'reports/stryker-incremental.json', ['prefix=', 'incremental=reports/stryker-incremental.json']],
      ['pkg', './reports/x.json', ['prefix=pkg/', 'incremental=pkg/reports/x.json']],
      ['./pkg/', '././reports/x.json', ['prefix=pkg/', 'incremental=pkg/reports/x.json']],
      ['pkg/sub', 'x.json', ['prefix=pkg/sub/', 'incremental=pkg/sub/x.json']],
      // A parenthesis alone is literal in a cache or artifact glob; only an opener with a sign is not.
      ['pkg/(g)', 'x.json', ['prefix=pkg/(g)/', 'incremental=pkg/(g)/x.json']],
      // A symlink that stays inside is followed, so the cache and artifact paths name the real place.
      ['link-in', 'x.json', ['prefix=pkg/', 'incremental=pkg/x.json']],
    ];
    for (const [dir, file, outputs] of ok) {
      const r = run(dir, file);
      assert.equal(r.status, 0, `${dir} ${file}: ${r.stdout}${r.stderr}`);
      assert.deepEqual(r.outputs, [...outputs, 'suffix='], `${dir} ${file}`);
    }
    const badDirectories = ['', '/etc', join(workspace, 'pkg'), '../outside', 'pkg/../pkg', '..', 'missing', 'pkg/file', 'link-out', 'pk*', 'a[b', 'pkg!', 'p{k}g', 'pkg/@(x)', 'pkg/+(x)'];
    for (const dir of badDirectories) {
      const r = run(dir);
      assert.equal(r.status, 1, `working-directory ${JSON.stringify(dir)}: ${r.stdout}`);
      assert.match(r.stdout, /^::error title=mutation-full::working-directory /, dir);
      assert.deepEqual(r.outputs, [], 'nothing is exported for a directory that is refused');
    }
    const badFiles = ['', 'reports/', '/tmp/x.json', '../x.json', 'a/../b.json', 'a//b.json', 'a/./b.json', 'a*.json', 'x{y}.json', 'x?.json', 'a@(b).json', 'a+(b).json'];
    for (const file of badFiles) {
      const r = run('pkg', file);
      assert.equal(r.status, 1, `incremental-file ${JSON.stringify(file)}: ${r.stdout}`);
      assert.match(r.stdout, /^::error title=mutation-full::incremental-file /, file);
    }
    // The text of a refused value is cleaned before it reaches a workflow command.
    assert.equal(run('a\n::error::injected').stdout.trim().split('\n').length, 1, 'a newline cannot start a second command');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('every job runs its steps in the working directory, and the ones before the checkout do not', () => {
  for (const id of ['full', 'plan', 'shard', 'aggregate']) {
    const job = jobText(id);
    assert.match(job, /\n {4}defaults:\n {6}run:\n {8}working-directory: \$\{\{ inputs\.working-directory \}\}\n/, `${id} defaults to the working directory`);
    const checkoutAt = job.indexOf('actions/checkout@');
    const before = job.slice(0, checkoutAt).split(/\n(?= {6}- )/).filter((s) => /\n {8}run:/.test(s));
    for (const step of before) assert.match(step, /\n {8}working-directory: \$\{\{ github\.workspace \}\}\n/, `${id}: a step before the checkout, where the directory may not exist yet`);
  }
  assert.doesNotMatch(jobText('guard'), /working-directory/, 'the guard job reads nothing from the checkout');
});

test('the cache and the artifacts are read from the workspace root, so their paths carry the working directory', () => {
  for (const step of stepsNamed("Save the incremental baseline for the week's pushes")) {
    assert.match(step, /\n {10}path: \$\{\{ steps\.paths\.outputs\.incremental \}\}\n/);
  }
  const uploads = [...workflow.matchAll(/uses: actions\/upload-artifact@[^\n]*\n {8}with:\n((?: {10}[^\n]*\n| {12}[^\n]*\n)+)/g)].map((m) => m[1]);
  assert.equal(uploads.length, 5, 'the report, the plan, the shard report and its retry, and the merged report');
  for (const body of uploads.filter((u) => !u.includes('runner.temp'))) {
    const paths = body.split('\n').filter((l) => /^ {12}\S|^ {10}path: \S/.test(l)).map((l) => l.replace(/^ {10}path: /, '').trim()).filter((l) => l !== '|');
    assert.ok(paths.length > 0);
    for (const p of paths) assert.ok(p.startsWith('${{ steps.paths.outputs.prefix }}reports/'), `an upload path starts at the working directory: ${p}`);
  }
  assert.doesNotMatch(workflow, /path: reports\//);
  assert.doesNotMatch(workflow, /^ {10}path: reports\/stryker-incremental\.json$/m);
});

test('the inventory is told the working directory and the incremental file, in both jobs that run it', () => {
  const calls = [...workflow.matchAll(/uses: bymaxone\/\.github\/\.github\/actions\/mutation-inventory@v1\n {8}with:\n((?: {10}[^\n]*\n)+)/g)].map((m) => m[1]);
  assert.equal(calls.length, 2);
  for (const body of calls) {
    assert.match(body, /^ {10}report: \$\{\{ inputs\.incremental-file \}\}$/m);
    assert.match(body, /^ {10}working-directory: \$\{\{ inputs\.working-directory \}\}$/m);
  }
  const action = readFileSync(new URL('../../actions/mutation-inventory/action.yml', import.meta.url), 'utf8');
  assert.match(action, /\n {2}working-directory:\n(?: {4}[^\n]*\n)*? {4}default: \.\n/);
  assert.match(action, /shell: bash\n {6}working-directory: \$\{\{ inputs\.working-directory \}\}\n/);
});

test('a sharded run refuses a full-command it would ignore, when it also has a working directory', () => {
  const [step] = stepsNamed('Refuse a full-command that a sharded run would ignore');
  assert.ok(step, 'the step exists, in the plan job');
  assert.ok(jobText('plan').includes(step));
  assert.ok(!jobText('full').includes('Refuse a full-command'), 'the single job runs full-command');
  const script = scriptOf(step);
  const run = (command, directory) => spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { PATH: process.env.PATH, FULL_COMMAND: command, WORKING_DIRECTORY: directory } });
  assert.equal(run('pnpm mutation:full', 'pkg').status, 0, 'the default command is ignored harmlessly');
  assert.equal(run('make mutate', '.').status, 0, 'no working directory, nothing new to refuse');
  const refused = run('make mutate', 'pkg');
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /^::error title=mutation-full::full-command is not run when shards is above 1/);
});

// Scenario: the run is in a subdirectory of the checkout. Rules: a score path is read from there and
// `:/` reaches the repository root; the Node version file is read from the root, where the setup
// action reads it, so a change to it is counted from any directory.
test('the decide step reads score-paths from the working directory, and the version file from the root', () => {
  const [step] = stepsNamed('Decide whether anything can have moved the score');
  const lines = step.split('\n').map((line) => line.slice(10));
  const from = lines.findIndex((line) => line.startsWith('read -r -a score_paths'));
  const script = `set -eo pipefail\n${lines.slice(from, lines.lastIndexOf('fi') + 1).join('\n')}`;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'decide-subdir-')));
  const dir = join(root, 'repo');
  mkdirSync(dir);
  const bin = realpathDir(root);
  try {
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();
    const write = (file, text) => {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    };
    git('init', '-q');
    for (const file of ['pkg/src/a.js', 'pkg/test/t.js', 'other/b.js', '.nvmrc', 'pnpm-lock.yaml', 'pkg/package.json']) write(file, '1');
    symlinkSync(join(dir, '.nvmrc'), join(dir, 'pkg/nvm-link'));
    git('add', '-A');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    // One commit per kind of change, each on top of the base, so a range holds exactly one.
    const change = (file) => {
      git('checkout', '-q', base);
      write(file, '2');
      git('commit', '-qam', `change ${file}`);
      return git('rev-parse', 'HEAD');
    };
    const heads = { other: change('other/b.js'), nvmrc: change('.nvmrc'), lock: change('pnpm-lock.yaml'), source: change('pkg/src/a.js') };
    const decide = (head, paths, versionFile = '', cwd = join(dir, 'pkg')) => {
      git('checkout', '-q', head);
      const out = join(root, 'out');
      writeFileSync(out, '');
      execFileSync('bash', ['-c', script], { cwd, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SCORE_PATHS: paths, NODE_VERSION_FILE: versionFile, GITHUB_WORKSPACE: dir, last: base, GITHUB_OUTPUT: out } });
      return readFileSync(out, 'utf8').trim();
    };
    assert.equal(decide(heads.source, 'src/ test/'), 'run=true', 'a path is read from the working directory');
    assert.equal(decide(heads.other, 'src/ test/'), 'run=false', 'a change outside it is not a change of its score');
    assert.equal(decide(heads.lock, 'src/ package.json pnpm-lock.yaml'), 'run=false', 'the lockfile name alone is read from the working directory too');
    assert.equal(decide(heads.lock, 'src/ package.json pnpm-lock.yaml :/pnpm-lock.yaml'), 'run=true', ':/ names the root lockfile');
    assert.equal(decide(heads.other, 'src/ :/other'), 'run=true', ':/ reaches any path from the root');
    assert.equal(decide(heads.nvmrc, 'src/', '.nvmrc'), 'run=true', 'the version file is read from the root, not from the working directory');
    assert.equal(decide(heads.nvmrc, 'src/', 'pkg/nvm-link'), 'run=true', 'so is the target of a symlink that points at the root');
    assert.equal(decide(heads.other, 'src/', '.nvmrc'), 'run=false', 'an unchanged version file runs nothing');
    // From the root the same inputs read as before.
    assert.equal(decide(heads.nvmrc, 'pkg/src/', '.nvmrc', dir), 'run=true');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A caller at the repository root passes no working-directory, and `pnpm-lock.yaml` is already in
// the default. Adding `:/pnpm-lock.yaml` to the default must not give any such caller a run it did
// not have: from the root both name the same file, so every change decides the same either way.
test('the default score-paths decides the same from the root with and without the root lockfile entry', () => {
  const [step] = stepsNamed('Decide whether anything can have moved the score');
  const lines = step.split('\n').map((line) => line.slice(10));
  const from = lines.findIndex((line) => line.startsWith('read -r -a score_paths'));
  const script = `set -eo pipefail\n${lines.slice(from, lines.lastIndexOf('fi') + 1).join('\n')}`;
  const declared = /score-paths:\n(?: {8}[^\n]*\n)*? {8}default: >-\n((?: {10}[^\n]*\n)+)/.exec(workflow);
  assert.ok(declared, 'the default is found');
  const withEntry = declared[1].split(/\s+/).filter(Boolean).join(' ');
  assert.ok(withEntry.split(' ').includes(':/pnpm-lock.yaml'));
  const without = withEntry.split(' ').filter((p) => p !== ':/pnpm-lock.yaml').join(' ');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'decide-default-')));
  const bin = realpathDir(root);
  const dir = join(root, 'repo');
  mkdirSync(dir);
  try {
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();
    const write = (file) => {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), '1');
    };
    git('init', '-q');
    const files = ['src/a.ts', 'test/a.spec.ts', 'package.json', 'pnpm-lock.yaml', 'stryker.config.json', 'jest.config.ts', 'tsconfig.json', 'docs/readme.md', 'other/x.ts', '.nvmrc'];
    for (const file of files) write(file);
    git('add', '-A');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    const decide = (file, paths, versionFile) => {
      git('checkout', '-q', base);
      writeFileSync(join(dir, file), '2');
      git('commit', '-qam', `change ${file}`);
      const out = join(root, 'out');
      writeFileSync(out, '');
      execFileSync('bash', ['-c', script], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SCORE_PATHS: paths, NODE_VERSION_FILE: versionFile, GITHUB_WORKSPACE: dir, last: base, GITHUB_OUTPUT: out } });
      return readFileSync(out, 'utf8').trim();
    };
    for (const versionFile of ['', '.nvmrc']) {
      for (const file of files) {
        assert.equal(decide(file, withEntry, versionFile), decide(file, without, versionFile), `${file} (version file '${versionFile}')`);
      }
    }
    assert.equal(decide('pnpm-lock.yaml', withEntry, ''), 'run=true');
    assert.equal(decide('docs/readme.md', withEntry, ''), 'run=false');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The self-test is also run on a pull request, to exercise the inputs by local path. The reusable
// workflow refuses any ref but the default branch, so a job that calls it, or that needs one that
// does, would turn the whole run red on every pull request.
test('the self-test jobs that need the default branch do not run on a pull request', () => {
  const selftest = readFileSync(new URL('../../workflows/mutation-full-selftest.yml', import.meta.url), 'utf8');
  const jobs = selftest.slice(selftest.indexOf('\njobs:\n'));
  const jobText = (id) => {
    const rest = jobs.slice(jobs.indexOf(`\n  ${id}:\n`) + 1);
    const next = rest.slice(1).search(/\n {2}[a-z][\w-]*:\n/);
    return next === -1 ? rest : rest.slice(0, next + 1);
  };
  for (const id of ['control', 'sharded', 'compare']) {
    assert.match(jobText(id), /\n {4}if: github\.event_name != 'pull_request'/, `${id} is skipped on a pull request`);
  }
  assert.ok(!/\n {4}if: /.test(jobText('special-paths')), 'the job that runs on a pull request has no condition');
});

test('the selftest accepts a shard that holds only line ranges of a split file', () => {
  const selftest = readFileSync(new URL('../../workflows/mutation-full-selftest.yml', import.meta.url), 'utf8');
  const step = selftest.match(/- name: Every shard holds work, and a cut file reached a shard as ranges\n\s+run: \|\n\s+set -euo pipefail\n\s+node -e '\n([\s\S]*?)\n\s+'\n/);
  assert.ok(step, 'the step is found');
  const run = (shards, splits) => {
    const dir = mkdtempSync(join(tmpdir(), 'selftest-'));
    mkdirSync(join(dir, 'plan'));
    writeFileSync(join(dir, 'plan', 'plan.json'), JSON.stringify({ shards, splits }));
    const result = spawnSync('node', ['-e', step[1]], { encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: dir } });
    rmSync(dir, { recursive: true, force: true });
    return result;
  };
  const range = { file: 'a.js', start: 1, end: 5 };
  // A cut file leaves one shard with ranges and no whole file; that shard has work.
  assert.equal(run([{ index: 1, files: [], ranges: [range], weight: 1 }, { index: 2, files: ['b.js'], weight: 1 }], { 'a.js': { mutants: 3 } }).status, 0);
  assert.equal(run([{ index: 1, files: ['a.js'], weight: 1 }, { index: 2, files: ['b.js'], weight: 1 }]).status, 0);
  // A shard with neither is still refused.
  const empty = run([{ index: 1, files: [], ranges: [], weight: 1 }, { index: 2, files: ['b.js'], weight: 1 }]);
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /a shard has no file/);
  // A plan that names a split file whose ranges no shard holds is refused.
  const lost = run([{ index: 1, files: ['a.js'], weight: 1 }, { index: 2, files: ['b.js'], weight: 1 }], { 'a.js': { mutants: 3 } });
  assert.notEqual(lost.status, 0);
  assert.match(lost.stderr, /no shard holds its ranges/);
  assert.notEqual(run([{ index: 1, files: [], weight: 1 }, { index: 2, files: ['b.js'], weight: 1 }]).status, 0);
});
