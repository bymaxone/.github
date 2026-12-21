// Reads every adopter's release.yml at the commit its default branch points to and applies the rule of
// check-release.mjs, and reads its ci.yml at the same commit: a library that runs mutation per push
// through node-lib-ci.yml enforces the mutation inventory, there and in the full run it dispatches.
// Layer: CI tooling for release-family-check.yml.
//
//   node check-family.mjs --list <file> --template <file> [--own-shape-list <file>] [--summary <file>]
//
// The adopters are public repositories, so `gh api` with the job's own token is enough. Each file is
// read through the contents API with `ref=<commit sha>`, resolved from the default branch first, so a
// green report names exactly what it read. Exit code 1 when any adopter breaks the rule.
import { appendFileSync, readFileSync, existsSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from '../mutation-shards/lib.mjs';
import { checkRelease, forwardRule, parseWorkflow, parseWorkflowResult, pinnedSha, publishEgress, telemetryRule } from './check-release.mjs';

const REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SHA = /^[0-9a-f]{40}$/;
const RELEASE_PATH = '.github/workflows/release.yml';
const CI_PATH = '.github/workflows/ci.yml';
const LIB_CI = 'bymaxone/.github/.github/workflows/node-lib-ci.yml@';
const DISPATCH = 'bymaxone/.github/.github/workflows/mutation-dispatch.yml@';
const FULL = 'bymaxone/.github/.github/workflows/mutation-full.yml@';
// The inventory inputs of node-lib-ci.yml, the same inputs of mutation-full.yml, and the default both give them.
const SAME_INVENTORY = [
  ['mutation-inventory-jest-config', 'inventory-jest-config', 'jest.config.ts'],
  ['mutation-inventory-exempt', 'inventory-exempt', 'scripts/mutation-inventory.exempt.json'],
  ['mutation-inventory-node-options', 'inventory-node-options', ''],
];
// A job's `if` without the optional expression braces.
const condition = (job) => String(job.if ?? '').trim().replace(/^\$\{\{\s*(.*?)\s*\}\}$/s, '$1');
const clean = (text) => String(text).replace(/[\u0000-\u001f\u007f]/g, '');

/** Repositories from the list file: one `owner/name` per line, `#` comments and blank lines ignored. */
export function readList(text) {
  const repos = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    if (!REPO.test(line)) throw new Error('A line of the adopter list is not owner/name.');
    repos.push(line);
  }
  return repos;
}

const gh = (args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const readAt = (repo, path, sha, fetch) => fetch(['api', `repos/${repo}/contents/${path}?ref=${sha}`, '-H', 'Accept: application/vnd.github.raw+json']);

/** `{ sha, text }` for a repository, or `{ error }`; `fetch` is injectable for tests. */
export function readRelease(repo, fetch = gh) {
  let sha;
  try {
    const branch = fetch(['api', `repos/${repo}`, '--jq', '.default_branch']).trim();
    sha = fetch(['api', `repos/${repo}/commits/${encodeURIComponent(branch)}`, '--jq', '.sha']).trim();
  } catch {
    return { error: 'unreadable' };
  }
  if (!SHA.test(sha)) return { error: 'unreadable' };
  try {
    return { sha, text: readAt(repo, RELEASE_PATH, sha, fetch) };
  } catch {
    return { sha, error: 'no-release-file' };
  }
}

/** Whether a workflow's `on` names `workflow_dispatch`. A YAML 1.1 parser reads the `on` key as true. */
function dispatchable(workflow) {
  const on = workflow.on ?? workflow.true;
  if (on === null || typeof on !== 'object') return on === 'workflow_dispatch';
  return Array.isArray(on) ? on.includes('workflow_dispatch') : Object.hasOwn(on, 'workflow_dispatch');
}

/**
 * What is wrong with the full run one dispatch job starts: on that path the per-push job runs no
 * mutation and no inventory, so the full run has to run when dispatched and check the same inventory.
 */
function fullRunCodes(repo, sha, fetch, perPush, dispatcher) {
  const file = String(dispatcher.with?.workflow ?? 'mutation-full.yml');
  // The name comes from the adopter's file and goes into an API path.
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*\.ya?ml$/.test(file)) return ['full-run-unreadable'];
  let parsed;
  try {
    parsed = parseWorkflowResult(readAt(repo, `.github/workflows/${file}`, sha, fetch));
  } catch {
    return ['full-run-unreadable'];
  }
  if (parsed.error !== undefined) return ['full-run-unreadable'];
  const runs = Object.values(parsed.workflow.jobs ?? {}).filter((job) => String(job?.uses ?? '').startsWith(FULL));
  if (runs.length === 0 || runs.some((job) => job.with?.inventory !== 'enforce')) return ['full-run-inventory-not-enforced'];
  if (!dispatchable(parsed.workflow) || runs.some((job) => 'if' in job || 'needs' in job)) return ['full-run-may-not-run'];
  const differs = runs.some((job) =>
    SAME_INVENTORY.some(([here, there, fallback]) => String(perPush.with[here] ?? fallback) !== String(job.with[there] ?? fallback)),
  );
  return differs ? ['full-run-inventory-differs'] : [];
}

// A command that is one package.json script: `pnpm <script>` or `pnpm run <script>`.
const SCRIPT_CALL = /^\s*pnpm\s+(?:run\s+)?([A-Za-z0-9:_.-]+)\s*$/;

/** The package.json scripts the gate steps of a release workflow call: the steps that read `PACKAGE_TARBALL`. */
function releaseGateScripts(release) {
  const steps = Object.values(release?.jobs ?? {}).flatMap((job) => (Array.isArray(job?.steps) ? job.steps : []));
  const gates = steps.filter((step) => String(step?.run ?? '').includes('PACKAGE_TARBALL'));
  const called = gates.flatMap((step) => String(step.run).split('\n').map((line) => SCRIPT_CALL.exec(line)?.[1]));
  return { gates: gates.length, scripts: new Set(called.filter(Boolean)) };
}

/**
 * What is wrong with the `package-gates-command` a ci.yml job passes to node-lib-ci.yml: it must be one
 * package.json script, and the release workflow's gate step on the tarball must call that same script, so
 * the gate a pull request runs and the one the release runs cannot drift apart.
 */
function packageGatesCodes(job, release) {
  const command = String(job.with?.['package-gates-command'] ?? '').trim();
  if (command === '') return [];
  const script = SCRIPT_CALL.exec(command)?.[1];
  if (script === undefined) return ['package-gates-not-a-script'];
  const { gates, scripts } = releaseGateScripts(release);
  if (gates === 0) return ['package-gates-no-release-step'];
  return scripts.has(script) ? [] : ['package-gates-differs'];
}

/** What is wrong, by job, with the way a ci.yml runs mutation through node-lib-ci.yml. */
function checkCi(repo, sha, fetch, release) {
  let text;
  try {
    text = readAt(repo, CI_PATH, sha, fetch);
  } catch {
    return [{ job: '-', code: 'no-ci-file' }];
  }
  const parsed = parseWorkflowResult(text);
  if (parsed.error !== undefined) return [{ job: '-', code: 'ci-unparseable', detail: clean(parsed.error) }];
  const jobs = Object.entries(parsed.workflow.jobs ?? {});
  // The jobs that start the full run when this one asks for it.
  const dispatchers = (id) =>
    jobs.filter(
      ([, job]) =>
        String(job?.uses ?? '').startsWith(DISPATCH) &&
        [job.needs].flat().includes(id) &&
        condition(job) === `!cancelled() && needs.${id}.outputs.mutation-full-needed == 'true'`,
    );
  const callers = jobs.filter(([, job]) => String(job?.uses ?? '').startsWith(LIB_CI));
  const gateProblems = callers.flatMap(([id, job]) => packageGatesCodes(job, release).map((code) => ({ job: clean(id), code })));
  const mutationProblems = callers
    .filter(([, job]) => String(job.with?.['run-mutation']) === 'true')
    .flatMap(([id, job]) => {
      const codes = [];
      if (job.with['mutation-inventory'] !== 'enforce') codes.push('inventory-not-enforced');
      if (String(job.with['mutation-dispatch']) !== 'true') codes.push('dispatch-not-opted-in');
      else if (dispatchers(id).length === 0) codes.push('no-dispatch-job');
      else codes.push(...new Set(dispatchers(id).flatMap(([, dispatcher]) => fullRunCodes(repo, sha, fetch, job, dispatcher))));
      return codes.map((code) => ({ job: clean(id), code }));
    });
  return [...mutationProblems, ...gateProblems];
}

/** One result per repository: `{ repo, sha, problems }`. */
export function checkFamily(repos, expectedSha, fetch = gh, forward = null, egress = null, telemetry = null, ownShape = []) {
  return repos.map((repo) => {
    const got = readRelease(repo, fetch);
    if (got.error) return { repo, sha: got.sha ?? '-', problems: [{ job: '-', code: got.error }] };
    const parsed = parseWorkflowResult(got.text);
    // What Ruby printed comes from the adopter's file: one line, control characters removed.
    const release =
      parsed.error !== undefined
        ? [{ job: '-', code: 'unparseable', detail: clean(parsed.error) }]
        : checkRelease(parsed.workflow, expectedSha, forward, egress, telemetry, ownShape.includes(repo));
    return { repo, sha: got.sha, ownShape: ownShape.includes(repo), problems: [...release, ...checkCi(repo, got.sha, fetch, parsed.error === undefined ? parsed.workflow : null)] };
  });
}

export function report(results, expectedSha) {
  const lines = [`Template harden-runner pin: ${expectedSha}`, ''];
  for (const { repo, sha, problems, ownShape } of results) {
    const state = problems.length === 0 ? 'ok' : problems.map((p) => `${p.job}:${p.code}${p.detail ? ` (${p.detail})` : ''}`).join(', ');
    lines.push(`- ${repo}${ownShape ? ' (own shape)' : ''} @ ${sha}: ${state}`);
  }
  return lines.join('\n');
}

export function main(argv, env = process.env) {
  const args = parseArgs(argv);
  // The workflows are read by Ruby's YAML parser; without it every repository would read as unparseable.
  try {
    execFileSync('ruby', ['-v'], { stdio: 'ignore' });
  } catch {
    throw new Error('ruby is required to read the workflows and was not found.');
  }
  const expected = pinnedSha(parseWorkflow(readFileSync(args.template, 'utf8')));
  if (!expected) throw new Error('The template carries no pinned harden-runner step.');
  const forward = forwardRule(parseWorkflow(readFileSync(args.template, 'utf8')));
  if (!forward) throw new Error('The template carries no forward-only step in its publish job.');
  const egress = publishEgress(parseWorkflow(readFileSync(args.template, 'utf8')));
  if (!egress) throw new Error('The publish job of the template does not block egress with a list.');
  const telemetry = telemetryRule(parseWorkflow(readFileSync(args.template, 'utf8')));
  if (telemetry === null) throw new Error('The template sets no GH_TELEMETRY in its workflow-level env.');
  const template = readList(readFileSync(args.list, 'utf8'));
  const own = args['own-shape-list'] === undefined ? [] : readList(readFileSync(args['own-shape-list'], 'utf8'));
  const twice = own.filter((repo) => template.includes(repo));
  if (twice.length > 0) throw new Error('A repository is in both adopter lists.');
  const results = checkFamily([...template, ...own], expected, gh, forward, egress, telemetry, own);
  const text = report(results, expected);
  console.log(text);
  const out = args.summary ?? env.GITHUB_STEP_SUMMARY;
  if (out) appendFileSync(out, `### Library family\n\n${text}\n`);
  const bad = results.filter((r) => r.problems.length > 0);
  if (bad.length > 0) {
    console.log(`::error title=release-family::${bad.length} adopter(s) break a family rule: ${bad.map((r) => r.repo).join(', ')}`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
