// Guards the `mutation-shards` input of `rust-ci.yml`. Layer: CI tooling.
//
// The workflow is parsed by Ruby's Psych, as the other workflow guards do, and the `run:` script of the
// steps that decide something is executed as written, with the env the workflow gives it. A live call
// cannot be made to fail a shard on demand (a reusable call that fails cannot be marked expected), so the
// fail-closed rules are proved here against the real script text.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const text = readFileSync(new URL('../../workflows/rust-ci.yml', import.meta.url), 'utf8');
const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const doc = JSON.parse(execFileSync('ruby', ['-e', RUBY], { input: text, encoding: 'utf8' }));
const { jobs } = doc;
const step = (job, name) => jobs[job].steps.find((s) => s.name === name);

/** Runs a step's script as written, with the given env, and returns its status, output and outputs. */
function run(script, env) {
  const dir = mkdtempSync(join(tmpdir(), 'rust-shards-'));
  try {
    const outputFile = join(dir, 'output');
    writeFileSync(outputFile, '');
    const r = spawnSync('bash', ['-c', script], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, GITHUB_OUTPUT: outputFile, ...env },
      encoding: 'utf8',
    });
    return { status: r.status, out: r.stdout + r.stderr, outputs: readFileSync(outputFile, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const plan = (shards, command = 'cargo mutants --shard "$MUTATION_SHARD/$MUTATION_SHARDS"') =>
  run(step('mutation-plan', 'Plan the shards').run, { SHARDS: String(shards), MUTATION_COMMAND: command });

test('the default input is one shard, and the input is a number', () => {
  assert.equal((doc.on ?? doc.true).workflow_call.inputs['mutation-shards'].default, 1);
  assert.equal((doc.on ?? doc.true).workflow_call.inputs['mutation-shards'].type, 'number');
});

test('one shard plans exactly shard 0, with a command that never names the shard', () => {
  const r = plan(1, 'cargo mutants --all-features --in-place');
  assert.equal(r.status, 0, r.out);
  assert.equal(r.outputs.trim(), 'shards=[0]');
});

test('each count from 2 to 8 plans one 0-based shard per count', () => {
  for (let n = 2; n <= 8; n += 1) {
    const r = plan(n);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.outputs.trim(), `shards=[${[...Array(n).keys()].join(',')}]`);
  }
});

test('a count that is not an integer from 1 to 8 is refused and plans nothing', () => {
  for (const bad of ['0', '9', '10', '-1', '1.5', '2e0', '', ' 2', 'two', '1;id']) {
    const r = plan(bad);
    assert.equal(r.status, 1, `${JSON.stringify(bad)}: ${r.out}`);
    assert.match(r.out, /mutation-shards must be an integer from 1 to 8/);
    assert.equal(r.outputs, '', `${JSON.stringify(bad)} still planned shards`);
  }
});

test('above one shard, a command that never names MUTATION_SHARD is refused', () => {
  const r = plan(2, 'cargo mutants --all-features --in-place');
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /has no \$MUTATION_SHARD in it/);
  assert.equal(r.outputs, '');
});

test('above one shard, only a command that reads the index variable passes the guard', () => {
  // The guard is for the caller who forgot the split. Naming the count, or the word in text, is not reading the index.
  const refused = [
    'cargo mutants --shard "0/$MUTATION_SHARDS"',
    'cargo mutants --shard "0/${MUTATION_SHARDS}"',
    'echo MUTATION_SHARD; cargo mutants',
    'cargo mutants # MUTATION_SHARD',
    'cargo mutants --shard "$MUTATION_SHARD_INDEX/2"',
  ];
  for (const command of refused) {
    const r = plan(2, command);
    assert.equal(r.status, 1, `${command}: ${r.out}`);
    assert.equal(r.outputs, '', command);
  }
  const accepted = [
    'cargo mutants --shard "$MUTATION_SHARD/$MUTATION_SHARDS"',
    'cargo mutants --shard "${MUTATION_SHARD}/${MUTATION_SHARDS}"',
    'cargo mutants --shard "${MUTATION_SHARD:-0}/2"',
    'cargo mutants --shard 2/$MUTATION_SHARD',
  ];
  for (const command of accepted) {
    const r = plan(2, command);
    assert.equal(r.status, 0, `${command}: ${r.out}`);
  }
});

test('the shard job gives each shard its own index and the count, and keeps the command as it was', () => {
  const s = step('mutation-shard', 'Run mutation testing');
  assert.equal(s.env.MUTATION_SHARD, '${{ matrix.shard }}');
  assert.equal(s.env.MUTATION_SHARDS, '${{ inputs.mutation-shards }}');
  assert.equal(s.run, '${{ inputs.mutation-command }}');
});

test('the shards run side by side, from the plan, and one failure does not stop the others', () => {
  const j = jobs['mutation-shard'];
  assert.equal(j.strategy['fail-fast'], false);
  assert.equal(j.strategy.matrix.shard, '${{ fromJSON(needs.mutation-plan.outputs.shards) }}');
  assert.deepEqual(j.needs, ['test', 'mutation-plan']);
  assert.equal(j['timeout-minutes'], 240);
});

test('a single shard keeps the report name it always had, and several get one each', () => {
  const upload = jobs['mutation-shard'].steps.find((s) => s.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(
    upload.with.name,
    "${{ inputs.mutation-shards == 1 && 'mutants-report' || format('mutants-report-{0}', matrix.shard) }}",
  );
  assert.equal(upload.if, "always() && steps.changes.outputs.run == 'true'");
});

test('the required check name is still reported, by a job that reads the plan and every shard', () => {
  assert.equal(jobs.mutation.name, 'mutation (cargo-mutants)');
  assert.deepEqual(jobs.mutation.needs, ['mutation-plan', 'mutation-shard']);
  assert.match(jobs.mutation.if, /^always\(\) &&\s+inputs\.run-mutation/);
  const { env, run: script } = step('mutation', 'Every shard must have passed');
  assert.equal(env.PLAN, '${{ needs.mutation-plan.result }}');
  assert.equal(env.SHARDS, '${{ needs.mutation-shard.result }}');
  // Only a plan and shards that both succeeded pass; failure, cancelled and skipped fail, on either side.
  const bad = ['failure', 'cancelled', 'skipped', ''];
  for (const shards of bad) {
    const r = run(script, { PLAN: 'success', SHARDS: shards });
    assert.equal(r.status, 1, `shards ${JSON.stringify(shards)}: ${r.out}`);
  }
  for (const plan of bad) {
    // A failed plan leaves every shard skipped; a plan reported alone as success cannot hide that.
    for (const shards of ['success', 'skipped']) {
      const r = run(script, { PLAN: plan, SHARDS: shards });
      assert.equal(r.status, 1, `plan ${JSON.stringify(plan)}, shards ${shards}: ${r.out}`);
    }
  }
  const ok = run(script, { PLAN: 'success', SHARDS: 'success' });
  assert.equal(ok.status, 0, ok.out);
});

test('a failing shard names itself, so the aggregate does not have to say which one missed', () => {
  const s = step('mutation-shard', 'Name the shard that failed');
  assert.match(s.if, /^failure\(\)/);
  const r = run(s.run, { SHARD: '2', SHARDS: '4' });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /::error title=rust-ci::mutation shard 2 of 4 failed/);
  assert.equal(jobs['mutation-shard'].name, 'mutation shard ${{ matrix.shard }}');
});

test('the plan, the shards and the check run on the same trigger, and only on that one', () => {
  const trigger = (j) => jobs[j].if.replace(/^always\(\) &&\s+/, '').replace(/\s+/g, ' ');
  assert.equal(trigger('mutation-plan'), trigger('mutation-shard'));
  assert.equal(trigger('mutation'), trigger('mutation-shard'));
  assert.match(trigger('mutation'), /inputs\.run-mutation/);
  assert.match(trigger('mutation'), /workflow_dispatch/);
});

test('no job was removed or renamed', () => {
  for (const job of ['hygiene', 'test', 'mutation']) assert.ok(jobs[job], `${job} is gone`);
  assert.equal(jobs.mutation.name, 'mutation (cargo-mutants)');
});

test('the refusal says why the shards could not differ, and does not claim what a fixed shard contradicts', () => {
  // `--shard 0/2` has no variable and is refused rightly, but every shard would run the same slice, not every mutant.
  const r = plan(2, 'cargo mutants --shard 0/2');
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /so the shards could not differ/);
  assert.doesNotMatch(r.out, /every mutant/);
});

test('the plan waits for the build and test job, so a failing build spends no runner on it', () => {
  assert.deepEqual(jobs['mutation-plan'].needs, ['test']);
  // The check name and the skip behaviour hold: the aggregate still runs always() and fails on a skipped plan.
  assert.match(jobs.mutation.if, /^always\(\)/);
  assert.deepEqual(jobs.mutation.needs, ['mutation-plan', 'mutation-shard']);
});

test('every toolchain step denies warnings through rustflags alone, which cargo-mutants can cap', () => {
  const steps = Object.values(jobs)
    .flatMap((job) => job.steps ?? [])
    .filter((s) => s.uses?.startsWith('actions-rust-lang/setup-rust-toolchain@'));
  assert.ok(steps.length > 0);
  for (const s of steps) {
    assert.equal(s.with?.rustflags, '-D warnings');
    // Unset, the action exports CARGO_BUILD_WARNINGS=deny, and a mutant with an unused item stops building.
    assert.equal(s.with?.['build-warnings'], '');
  }
});
