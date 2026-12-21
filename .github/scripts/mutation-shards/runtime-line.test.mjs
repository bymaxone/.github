// Guards the line that names the runtime in every job of mutation-full.yml that runs mutants. Layer: CI tooling.
//
// Two runs that disagree about a mutant can only be told apart if each log says which Node, ICU and
// default locale it ran on. The step must sit in the single job and in every shard job, after the
// job's setup-node-pnpm step (so it reports the Node the mutants run on), and print one plain line.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workflow = readFileSync(new URL('../../workflows/mutation-full.yml', import.meta.url), 'utf8');
const LIMITS = { timeout: 60_000, killSignal: 'SIGKILL', encoding: 'utf8' };
const JOBS_THAT_RUN_MUTANTS = ['full', 'shard'];

/** The text of one top-level job of the workflow, up to the next job. */
function jobText(id) {
  const lines = workflow.split('\n');
  const start = lines.findIndex((line) => line === `  ${id}:`);
  assert.notEqual(start, -1, `job ${id} exists`);
  let end = start + 1;
  while (end < lines.length && !/^ {2}[a-z][\w-]*:$/.test(lines[end])) end += 1;
  return lines.slice(start, end).join('\n');
}

/** The `run:` line of the step named 'Print the runtime' in a job, or null. */
function runtimeCommand(id) {
  const match = /^ {6}- name: Print the runtime\n(?: {8}.*\n)*? {8}run: (.*)$/m.exec(jobText(id));
  return match === null ? null : match[1];
}

// A job that runs mutants without the line leaves its log unable to say which runtime it ran on.
test('every job that runs mutants has the Print the runtime step, after the setup step', () => {
  for (const id of JOBS_THAT_RUN_MUTANTS) {
    const text = jobText(id);
    const setup = text.indexOf('setup-node-pnpm@v1');
    const print = text.indexOf('- name: Print the runtime');
    assert.ok(setup !== -1 && print > setup, `${id}: the step follows setup-node-pnpm`);
    assert.notEqual(runtimeCommand(id), null, `${id}: the step has a run line`);
  }
});

// The command is run for real: one line, with the node version, the ICU version and a locale tag.
test('the command prints one plain line with node, icu and locale', () => {
  for (const id of JOBS_THAT_RUN_MUTANTS) {
    const run = spawnSync('bash', ['-c', runtimeCommand(id)], LIMITS);
    assert.equal(run.status, 0, `${id}: ${run.stderr}`);
    assert.match(run.stdout, /^runtime node=v\d+\.\d+\.\d+ icu=[\d.]+ locale=[A-Za-z]{2,3}(-[A-Za-z0-9]+)*\n$/, `${id}: ${run.stdout}`);
  }
});
