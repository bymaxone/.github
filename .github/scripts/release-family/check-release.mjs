// The rule behind the family check of the npm release template. Layer: CI tooling.
//
// An adopter copies `.github/workflow-templates/npm-release.yml` into its own `release.yml`. The
// template starts every job that holds the release with a `step-security/harden-runner` pinned to a
// commit (DEC-164). A copy cannot be updated from here, so the rule is checked on the
// copies: which jobs must carry the step, that it is the FIRST step, that it is pinned to the commit
// the template carries, that it audits or blocks with a list, and that it is not made conditional.
// A job that holds the token must also block with the template's own publish list: the same `with`, the
// endpoints compared as a set, so a host added in a copy is reported rather than allowed.
//
// Every job whose effective permissions hold the token must also carry the template's forward-only step,
// the one whose script refuses a release that does not move forward: the same step as a parsed object
// (name, env, run, no other key), with no `if` or `continue-on-error`, ahead of the first step that
// downloads the build's artifact, with only the template's own steps ahead of it. A copy that keeps the name and changes what the step does differs, and
// the template's own test of that script (forward-only.test.mjs) is then a test of every copy.
//
// An adopter whose release.yml has its own shape (its own jobs, no `build` job to take a version from) cannot carry
// that step verbatim. For such an adopter, `ownShape`, the job that holds the token must instead carry a step with
// the id `forward-only` (OWN_FORWARD_ID) ahead of the first `npm publish`, live like the template's. That the step
// is there and where it stands is what is checked; what it does is the adopter's own test to prove, since a
// downgrade check that nothing requires is one that can be dropped unseen (DEC-238). Every other rule stays.
//
// The workflow is read by a real YAML parser (Ruby's Psych, which the GitHub-hosted Ubuntu images
// ship), not by line rules: quoted keys, flow style, comments, anchors and aliases are then the
// parser's problem, and the rule is plain checks on the resulting object. A comment is not part of
// the parsed object, so the version comment next to the pin is not checked; the pin itself is.
import { execFileSync } from 'node:child_process';

export const ACTION = 'step-security/harden-runner';

const NAMED_RELEASE_JOBS = new Set(['build', 'publish']);

// The file arrives on stdin, never on the command line, so nothing in it can reach a shell.
// `date` is required explicitly: after `require 'yaml'` Ruby 3.2 (the Ubuntu 24.04 image) has no `Date`, and naming
// it in `permitted_classes` raised NameError, which read as every file being unparseable.
const RUBY = "require 'yaml'; require 'json'; require 'date'; puts JSON.generate(YAML.safe_load($stdin.read, permitted_classes: [Date, Time], aliases: true))";

/**
 * The parsed workflow as `{ workflow }`, or `{ error }` with the first line Ruby printed when the text is
 * not YAML Psych accepts or Ruby failed: a Ruby problem must not read as a problem of the adopter's file.
 */
export function parseWorkflowResult(text) {
  try {
    const out = execFileSync('ruby', ['-e', RUBY], { input: text, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 1 << 26 });
    const parsed = JSON.parse(out);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return { workflow: parsed };
    return { error: 'the file is not a mapping' };
  } catch (error) {
    const stderr = typeof error?.stderr === 'string' ? error.stderr : '';
    return { error: (stderr.split('\n').find((line) => line.trim() !== '') ?? String(error?.message ?? error)).slice(0, 160) };
  }
}

/** The parsed workflow, or `null` when it could not be parsed (see `parseWorkflowResult`). */
export const parseWorkflow = (text) => parseWorkflowResult(text).workflow ?? null;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Whether a `permissions` value holds the OIDC token: `write-all`, or a map with `id-token: write`. */
function grantsIdToken(permissions) {
  if (permissions === 'write-all') return true;
  return isObject(permissions) && permissions['id-token'] === 'write';
}

/**
 * Whether a job holds the release: its own `permissions`, or the workflow's when it declares none (a job
 * that sets `permissions` replaces the workflow's, it does not add to it).
 */
function holdsIdToken(workflow, job) {
  return grantsIdToken(isObject(job) && 'permissions' in job ? job.permissions : workflow.permissions);
}

/** The jobs the rule applies to: those named `build` or `publish`, and any that holds `id-token: write`. */
export function releaseJobs(workflow) {
  const jobs = isObject(workflow?.jobs) ? workflow.jobs : {};
  return Object.entries(jobs)
    .filter(([id, job]) => NAMED_RELEASE_JOBS.has(id) || holdsIdToken(workflow, job))
    .map(([id, job]) => ({ id, job }));
}

const stepUses = (step) => (isObject(step) && typeof step.uses === 'string' ? step.uses : '');

export const FORWARD_STEP = 'Require a release that moves forward';

/**
 * The template's forward-only rule as `{ step, before }`: the step as the parsed object, and the steps of its
 * publish job that stand ahead of it. Null when the template's publish job has no such step.
 */
export function forwardRule(workflow) {
  const steps = isObject(workflow?.jobs?.publish) && Array.isArray(workflow.jobs.publish.steps) ? workflow.jobs.publish.steps : [];
  const at = steps.findIndex((s) => isObject(s) && s.name === FORWARD_STEP && typeof s.run === 'string');
  return at === -1 ? null : { step: steps[at], before: steps.slice(0, at) };
}

const isDownload = (step) => stepUses(step).startsWith('actions/download-artifact@');

/** Deep equality of two parsed YAML values (objects, arrays, strings, numbers, booleans, null). */
const sameValue = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys) : isObject(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);

/**
 * What is wrong with the forward-only step of one job that holds the token, as codes. The step is found
 * by its name and then must be the template's step as a parsed object, key for key.
 *   `no-forward-step`          no step of that name;
 *   `forward-step-conditional` it carries `if` or `continue-on-error`, so it may not run or may fail unnoticed;
 *   `forward-step-differs`     it is not the template's step (run, env or any other key);
 *   `no-download-step`         the job never downloads the build's artifact, so it is not the template's shape;
 *   `forward-step-late`        it comes after the first step that does;
 *   `forward-step-preceded`    a step ahead of it is not one of the template's steps ahead of it (any order), so
 *                              something else ran with the token first. A first step that is a harden-runner is
 *                              exempt, because the pin rule judges that one;
 *   `no-package-name`          `PACKAGE_NAME` is absent, empty or the template's placeholder in the job's env.
 * Placement is anchored on the download rather than on the publish command: the publish job has no checkout
 * and no install, so nothing it publishes exists before the download, whatever the command is spelled like.
 */
function checkForwardStep(job, { step: forward, before }) {
  const steps = Array.isArray(job.steps) ? job.steps : [];
  const at = steps.findIndex((s) => isObject(s) && s.name === FORWARD_STEP);
  if (at === -1) return ['no-forward-step'];
  const step = steps[at];
  const codes = [];
  if ('if' in step || 'continue-on-error' in step) codes.push('forward-step-conditional');
  else if (!sameValue(step, forward)) codes.push('forward-step-differs');
  const downloadAt = steps.findIndex(isDownload);
  if (downloadAt === -1) codes.push('no-download-step');
  else if (at > downloadAt) codes.push('forward-step-late');
  // The download anchor rests on the publish job running nothing of its own ahead of the step: a checkout and a
  // publish ahead of it, with the download moved behind, would pass it. Membership, not order. A step that is
  // already late is reported as late only, since everything up to the download then stands ahead of it.
  const late = downloadAt !== -1 && at > downloadAt;
  if (!late && steps.slice(0, at).some((s, i) => !(i === 0 && isHardenRunner(s)) && !before.some((b) => sameValue(s, b)))) codes.push('forward-step-preceded');
  const name = isObject(job.env) ? job.env.PACKAGE_NAME : undefined;
  if (typeof name !== 'string' || name === '' || name.includes('CHANGE-ME')) codes.push('no-package-name');
  return codes;
}

/** The id of the forward-only step an own-shape adopter writes against its own outputs. */
export const OWN_FORWARD_ID = 'forward-only';

const PUBLISH = /\b(?:npm|pnpm|yarn)\s+publish\b/;

/**
 * What is wrong with the forward-only step of one own-shape job that holds the token, as codes.
 *   `no-own-forward-step`          no step carries the id `forward-only`;
 *   `own-forward-step-conditional` it carries `if` or `continue-on-error`, so it may not run or may fail unnoticed;
 *   `no-publish-step`              no step runs `npm publish` (or pnpm or yarn), so there is nothing to place it before;
 *   `own-forward-step-late`        it is the first publishing step or comes after it, so no step stands ahead of the publish.
 */
function checkOwnForwardStep(job) {
  const steps = Array.isArray(job.steps) ? job.steps : [];
  const at = steps.findIndex((s) => isObject(s) && s.id === OWN_FORWARD_ID);
  if (at === -1) return ['no-own-forward-step'];
  const codes = [];
  if ('if' in steps[at] || 'continue-on-error' in steps[at]) codes.push('own-forward-step-conditional');
  const publishAt = steps.findIndex((s) => isObject(s) && typeof s.run === 'string' && PUBLISH.test(s.run));
  if (publishAt === -1) codes.push('no-publish-step');
  else if (at >= publishAt) codes.push('own-forward-step-late');
  return codes;
}

const isHardenRunner = (step) => stepUses(step).startsWith(`${ACTION}@`);

/** Whether the step's `with` audits egress, or blocks it with a list of endpoints: a block with no list is not one. */
function hasEgressPolicy(inputs) {
  if (!isObject(inputs)) return false;
  if (inputs['egress-policy'] === 'audit') return true;
  const allowed = inputs['allowed-endpoints'];
  return inputs['egress-policy'] === 'block' && typeof allowed === 'string' && allowed.trim() !== '';
}

/** The endpoints of an `allowed-endpoints` value as a sorted set, or the value itself when it is not text. */
const endpointSet = (value) => (typeof value === 'string' ? [...new Set(value.trim().split(/\s+/))].sort() : value);
const egressOf = (inputs) => (isObject(inputs) ? { ...inputs, 'allowed-endpoints': endpointSet(inputs['allowed-endpoints']) } : inputs);

/**
 * The `with` of the harden-runner step that starts the template's publish job, when it blocks with a list;
 * null otherwise. A job that holds the token must carry this `with`.
 */
export function publishEgress(workflow) {
  const first = isObject(workflow?.jobs?.publish) && Array.isArray(workflow.jobs.publish.steps) ? workflow.jobs.publish.steps[0] : undefined;
  if (!isHardenRunner(first) || !hasEgressPolicy(first.with) || first.with['egress-policy'] !== 'block') return null;
  return first.with;
}

/**
 * What the template sets for `GH_TELEMETRY` in its workflow-level `env`, as the text the runner sees, or
 * null when it sets nothing. A copy must carry the same value at the workflow level: `gh` 2.91.0 and later
 * sends sampled telemetry unless it is told not to, and the workflow-level `env` reaches every job and
 * step, including the ones a copy adds later.
 */
export function telemetryRule(workflow) {
  const value = isObject(workflow?.env) ? workflow.env.GH_TELEMETRY : undefined;
  return value === undefined || value === null ? null : String(value);
}

const setsTelemetry = (env, telemetry) => isObject(env) && 'GH_TELEMETRY' in env && String(env.GH_TELEMETRY) !== telemetry;

/**
 * The ids of the jobs that override the workflow-level value: a job-level `env`, or the `env` of any of its
 * steps, that sets `GH_TELEMETRY` to something other than `telemetry`. The values are compared as text, so an
 * expression is reported. Known limit: a write to `$GITHUB_ENV` or an `export` inside a script is not seen.
 */
export function telemetryOverrides(workflow, telemetry) {
  const jobs = isObject(workflow?.jobs) ? Object.entries(workflow.jobs) : [];
  return jobs
    .filter(([, job]) => isObject(job) && (setsTelemetry(job.env, telemetry) || (Array.isArray(job.steps) && job.steps.some((step) => isObject(step) && setsTelemetry(step.env, telemetry)))))
    .map(([id]) => id);
}

/** The commit the template pins `harden-runner` to: the first such step of its first job, or null. */
export function pinnedSha(workflow) {
  const jobs = isObject(workflow?.jobs) ? Object.values(workflow.jobs) : [];
  for (const job of jobs) {
    const first = Array.isArray(job?.steps) ? job.steps[0] : undefined;
    if (isHardenRunner(first)) {
      const sha = stepUses(first).slice(ACTION.length + 1);
      return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
    }
  }
  return null;
}

/**
 * What is wrong with one release workflow, as `{ job, code }` entries; empty when it satisfies the rule.
 * Codes: `unparseable` (not YAML Psych accepts), `no-release-jobs` (no job holds `id-token: write`),
 * `no-steps`, `missing` (no harden-runner step in the job), `not-first` (the step is there but another
 * precedes it), `not-pinned` (not a 40-hex commit), `stale-sha` (a commit other than the template's),
 * `wrong-policy` (neither `egress-policy: audit` nor `block` with a non-empty `allowed-endpoints`), `conditional` (the step carries an `if` or
 * `continue-on-error`, so it may not run or may fail unnoticed), `egress-differs` (given `egress`, a job that holds
 * the token does not block with exactly the template's publish `with`; the endpoints are compared as a set),
 * `telemetry-differs` (given `telemetry`, the workflow-level `env` does not set `GH_TELEMETRY` to the template's value, job '-',
 * or a job's own `env` or one of its steps' `env` sets it to another value, the job's id).
 */
export function checkRelease(workflow, expectedSha, forward = null, egress = null, telemetry = null, ownShape = false) {
  if (!isObject(workflow)) return [{ job: '-', code: 'unparseable' }];
  const problems = [];
  if (telemetry !== null) {
    if (telemetryRule(workflow) !== telemetry) problems.push({ job: '-', code: 'telemetry-differs' });
    for (const id of telemetryOverrides(workflow, telemetry)) problems.push({ job: id, code: 'telemetry-differs' });
  }
  const jobs = isObject(workflow.jobs) ? workflow.jobs : {};
  for (const { id, job } of releaseJobs(workflow)) {
    const steps = isObject(job) && Array.isArray(job.steps) ? job.steps : [];
    if (steps.length === 0) {
      problems.push({ job: id, code: 'no-steps' });
      continue;
    }
    if (holdsIdToken(workflow, job)) {
      const codes = ownShape ? checkOwnForwardStep(job) : forward ? checkForwardStep(job, forward) : [];
      for (const code of codes) problems.push({ job: id, code });
    }
    const first = steps[0];
    if (!isHardenRunner(first)) {
      problems.push({ job: id, code: steps.slice(1).some(isHardenRunner) ? 'not-first' : 'missing' });
      continue;
    }
    const sha = stepUses(first).slice(ACTION.length + 1);
    if (!/^[0-9a-f]{40}$/.test(sha)) problems.push({ job: id, code: 'not-pinned' });
    else if (sha !== expectedSha) problems.push({ job: id, code: 'stale-sha' });
    if (!hasEgressPolicy(first.with)) problems.push({ job: id, code: 'wrong-policy' });
    else if (egress && holdsIdToken(workflow, job) && !sameValue(egressOf(first.with), egressOf(egress))) problems.push({ job: id, code: 'egress-differs' });
    if ('if' in first || 'continue-on-error' in first) problems.push({ job: id, code: 'conditional' });
  }
  if (!Object.entries(jobs).some(([, job]) => holdsIdToken(workflow, job))) problems.push({ job: '-', code: 'no-release-jobs' });
  return problems;
}
