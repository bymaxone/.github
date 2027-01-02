# Changelog

Releases before 1.25.1 are described on the [releases page](https://github.com/bymaxone/.github/releases).

## 1.25.25

- `mutation-full.yml` accepts `shards` up to 256, the most jobs GitHub accepts in one job matrix, where the plan refused
  anything above 60. The last-run warning names a count up to 256 as well (`mutation-shards/plan.mjs`,
  `last-run-timing.mjs`). The last-run timing reads every page of the run's jobs, and the weights step asks for its
  report artifact by name, so a run with more than 100 jobs or 30 artifacts no longer hides its slowest shard or its
  report. No input, job or check name changes; a caller that passes 60 or less plans the same shards as before.

## 1.25.24

- `node-lib-ci.yml` gives the `unit`, `peer-latest` and `peer-floor` jobs 30 minutes instead of 20. Each runs the caller's
  whole test suite, and on a hosted runner a large suite can outgrow 20 minutes. Only the time cap changes:
  no test, threshold or check name does.

## 1.25.23

- Comments in the `mutate-const-tables`, `check-function-length` and `check-api-surface` templates state the rule instead of
  narrating a change: the exit in the signal handler, the plain `path::name` baseline key and the alternative spelling of
  the compatibility note. Only comments and test titles change: the scripts, the assertions and the spec files'
  behaviour are the same.

## 1.25.22

- The comment above the `--scripts` case in the `check-function-length` spec states the rule instead of narrating how
  the flag came about. Only a comment changes: the script, the test titles and the assertions are the same.

## 1.25.21

- The `check-function-length` template accepts `--scripts`, which adds the tracked `.ts`, `.tsx`, `.mjs`, `.cjs` and
  `.js` files under `scripts/` to what the gate reads. It is off by default: without the flag nothing under `scripts/`
  is read, so a copy that does not pass it behaves as before. A repository turns it on once nothing in `scripts/` is over
  the limit. An adopter's copy differs from the template until it is recopied.
- New script template `mutate-const-tables` (the script and its test). It mutates the entries
  of the `as const` tables in `src/` one at a time and reports those no test notices. Each run of the test command is
  limited to 300 s (`CONST_TABLES_TIMEOUT_MS`); a library that held an older copy gains that limit. A library's spec for
  it stays its own. No workflow, input, job or check name changes.

## 1.25.20

- Each shard of `mutation-full.yml` (`shards` above 1) stops Stryker 120 s before `timeout-minutes` instead of being
  cancelled by it. Stryker writes its incremental file only when a run ends, so a cancelled shard left a log and no data.
  A stopped shard is red and has no score: it removes its incremental file, uploads a marker `shard-incomplete-N.json`
  (mutants tested and planned) and `shard-N.partial.ndjson` (one line per tested mutant, written by a reporter added after
  the caller's own), and `collect.mjs` refuses a marker. The plan job refuses a `timeout-minutes` of 2 or less.
  A call with `shards` at 1 is unchanged. No input, job or check name changes.

## 1.25.19

- `mutation-full.yml` accepts `shards` up to 60, where the plan refused anything above 30. The last-run warning names a
  higher count up to 60 as well (`mutation-shards/plan.mjs`, `last-run-timing.mjs`). No input, job or check name changes;
  a caller that passes 30 or less plans the same shards as before.
- The `check-api-surface` template no longer reads every registry 404 as a first release. `npm view` also answers 404
  for a wrong registry, a scope mapped to another one and a token without access, and then the gate passed having
  compared nothing. A 404 now counts as a first release only where neither the CHANGELOG (`## [x.y.z]`) nor a git tag
  records an earlier release; otherwise it fails and says what to check. `--first-release` accepts the 404 for a package
  released outside the registry. An adopter's copy differs until it is recopied.

## 1.25.18

- Comment-only: the `check-api-surface` template spec, and some of this repository's own tests, state the constraint a test
  protects instead of the failure it once fixed. No code, assertion or test title changes. An adopter's copy of the spec
  differs from the template until it is recopied.

## 1.25.17

- The `check-api-surface` template diffs large declaration files in bounded memory. Its line diff kept one `Map` entry
  per pair of lines, so two large files that differ in many places stopped the gate with
  `RangeError: Map maximum size exceeded` before it gave a verdict. It now uses a typed-array table while that fits,
  and a linear-space Myers diff beyond it; the output is the same minimal diff. The template spec gains a case for it.
  An adopter's copy differs from the template until it is recopied.

## 1.25.16

- `mutation-full.yml` accepts `shards` up to 30, where the plan refused anything above 20. The last-run warning names a
  higher count up to 30 as well (`mutation-shards/plan.mjs`, `last-run-timing.mjs`). No input, job or check name changes;
  a caller that passes 20 or less plans the same shards as before.

## 1.25.15

- `mutation-full.yml` warns, in the plan job, when the last default-branch run's slowest shard of the same call took 80% or more of
  `timeout-minutes` (`mutation-shards/last-run-timing.mjs`). At 95% or more, or when the timeout cut a shard short, the
  warning also names a higher `shards` count, or says to raise `timeout-minutes` when no count would fit. A warning
  only, never a failure; without a warning it prints one plain line saying what was compared, or that nothing could be
  (#319).
- The shards also run Stryker's `progress-append-only` reporter, so a shard the timeout cancels shows in its log how far
  it got. No input, job or check name changes.

## 1.25.14

- The `extract-release-notes` script-template takes the corrected header comment from nest-realtime.
  Comment only; the code is unchanged.

## 1.25.13

- New script-template `extract-release-notes`, the script the `npm-release` workflow template already called and that
  `.github` did not ship. Adopters are listed in `script-adopters.txt`.
- The `npm-release` workflow template runs `pnpm prepublishOnly` where it ran `pnpm verify`, and
  `references.test.mjs` follows. Templates are copied, not referenced: no caller changes, and no
  input, job or check name changes.

## 1.25.12

- `mutation-full.yml` balances the shards by the last run's summed mutant duration plus a fixed cost for every mutant
  that is not `Ignored` (`MUTANT_OVERHEAD_MS` in `mutation-shards/plan.mjs`), and weighs the ranges of a split file in
  the same unit. The duration alone omitted what each mutant costs the checker and the runner, so shards of equal
  summed duration ran very different wall times (#317). No input, job or check name changes.

## 1.25.11

- `script-adopters.txt` lists nest-subscription as an adopter of `check-test-comments`, so `script-family-check` compares
  its copy with the template; a missing copy is red. No input, job or check name changes.

## 1.25.10

- Every `step-security/harden-runner` pin moves from v2.24.0 (`a0aec960`) to v2.24.1 (`2729a7c6`), in
  `.github/workflow-templates/npm-release.yml` and in this repository's own workflows, so the template and the repository
  agree. The release family check compares an adopter's pin with the template's, so a library that has not taken the new
  pin is reported `publish:stale-sha` until its next CI pull request does.
  No input, job or check name changes.

## 1.25.9

- `mutation-full.yml` prints one line in the single job (when it runs mutants) and in every shard job, after Node is set up:
  `runtime node=<version> icu=<version> locale=<tag>`. Two runs that disagree about a mutant can now be told apart by
  the Node, ICU and default locale each ran on. A new test fails when either job lacks the step or its command
  stops printing the line. No input, job or check name changes.

## 1.25.8

- The spec of the `check-api-surface` script template now opens with `@fileoverview` and `@layer` tags, so a library that recopies it passes its own `check-spec-headers` gate. A new test fails when any
  `*.spec.ts` under `script-templates` lacks either tag. A library that already recopied the spec byte for byte takes
  the new header with its next recopy.

## 1.25.7

- `node-lib-ci.yml` takes an optional input `package-gates-command` (default empty). When it is set, a new job
  `package-gates` builds, packs the checked-out commit with `npm pack --ignore-scripts` as a release does, puts a copy
  of the tarball at `PACKAGE_TARBALL` and runs the command. The gates of a release workflow that read the tarball (type
  resolution, the dogfood smoke test, the size budget) ran nowhere else, so one that went stale passed every pull
  request and failed the release. A library points both its release step and this input at one `package.json` script.
  The release family check reports an adopter whose `ci.yml` sets the input to a script its `release.yml` gate step does
  not call (`package-gates-differs`). No existing job, input or check name changes, and a caller that does not set the
  input gets no new job.
- The gate step of `workflow-templates/npm-release.yml` now runs `pnpm check:package` instead of four commands. A library
  that recopies the template must define `check:package` in the same pull request, running its old `check:exports`,
  `check:runtime`, dogfood smoke test and `size` commands in that order, or its release fails.

## 1.25.6

- `check-api-surface` ignores the quote style of a string literal. The printer keeps the quotes of the source, so a
  formatter or bundler that changed only `'ready'` to `"ready"` made the gate demand a compatibility note for a
  release with identical types. A literal with a different value still fails. A repository that copies the template
  picks the change up at its next recopy.

## 1.25.5

- The comment above `CHILD_LIMITS` in the script and spec templates says what a killed child looks like in both
  cases: a synchronous call fails with `ETIMEDOUT`, while an asynchronous `spawn` closes with a null code and the
  signal `SIGKILL` and emits no error. It said only the first, which a reader of a `spawn` call would take for the
  second. The README note on the `worker` label of the shard memory line now covers every sample taken while no
  worker is inside a sandbox, not only one taken before a sandbox exists. No code, input or check name changes; a
  repository that copies a template picks the comment up at its next recopy.
- New script template `check-api-surface`, the gate that compares the built public declarations with the previous
  published version. The libraries' copies had drifted: some treated a first release (npm `E404`) as a failure of the check, some ran
  the nested `npm pack` with the `npm_config_dry_run` of a publish, and the spec sat at different depths. The template
  handles the first two, puts `CHILD_LIMITS` on the child process, and says why the baseline is strictly below the
  current version. A spec that walks up to find the script replaces the locations. Nothing changes for a repository until it
  recopies.

## 1.25.4

- The release family check gains an own-shape mode for a repository whose `release.yml` is not the template's shape
  and cannot carry its forward-only step verbatim. Such a
  repository goes in the new `release-adopters-own-shape.txt` and gets every rule of the check, the pin, the egress
  list of a job that holds the token and `GH_TELEMETRY` included, except that step, which it replaces with a step whose
  id is `forward-only`, live and ahead of the first `npm publish`. The check requires the step to be there and where it
  stands, not what it runs: the repository writes that against its own outputs and tests it. The list starts empty, so
  no adopter changes and no check name or input does.

## 1.25.3

- Every step that starts Stryker switches off V8's fast `JSON.stringify` path first. Stryker 10 on Node 26 aborts
  with `Zone Allocation failed` while it serializes the checker group request of a large mutant plan, and Node
  refuses `--no-json-stringify-fast-path` inside `NODE_OPTIONS`, so a small preload written under `RUNNER_TEMP`
  sets the flag and is appended to the job's own `NODE_OPTIONS`, never replacing it. Only serialization changes: the score is the same measurement. A test
  scans every workflow and action for a line that starts Stryker and fails when one lacks the snippet before it, so a
  new step cannot be missed. No input, no check name and no caller change.

## 1.25.2

- Every child process the script templates start (the scripts, and the specs and tests that run them)
  has a timeout and is killed with SIGKILL when it passes it, so a hung `git` or `node` fails the
  gate with `ETIMEDOUT` and no longer holds the job. A copy changes, so each adopter recopies it.
  A script's limit is 30 s and a spec's is 60 s, so a script whose `git` hangs fails and kills it before
  the spec that runs it gives up and leaves it behind; a spec that started the script with `spawn` sees a
  `null` close code and a `SIGKILL` signal, not `ETIMEDOUT`.

Inputs and check names are unchanged.

## 1.25.1

- `mutation-full` shards raise the runner's swap to at most 8 GiB in total, and go on without it
  when the disk cannot spare the file.
- Each shard samples swap in use and the memory of each Stryker process, and the run summary gives
  its lowest available memory, with a warning under 1 GiB.

Inputs and check names are unchanged.
