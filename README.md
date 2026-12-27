<div align="center">

<img src="https://avatars.githubusercontent.com/u/274851014?s=120" alt="Bymax One logo" width="110" height="110" />

# `.github` · Organization Defaults

### 🏛️ The special repository that powers every Bymax One repo.

Org-wide defaults live **here, once** — the public profile, shared CI, workflow
templates, and community health files. Community health files apply to every
repository automatically; the reusable workflows are picked up through `@v1`, and the
templates are copied into a repository when it adopts them.

[![Org profile](https://img.shields.io/badge/🏠_Org_profile-bymaxone-0ea5e9?style=flat-square)](https://github.com/bymaxone)
[![Website](https://img.shields.io/badge/🌐_Website-bymax.one-0ea5e9?style=flat-square)](https://bymax.one)
[![License](https://img.shields.io/badge/License-MIT-000000?style=flat-square)](LICENSE)

</div>

---

## ℹ️ Why this repo exists

`bymaxone/.github` is GitHub's **special organization repository**. Files placed here
become **defaults for every repo in the org** that doesn't define its own — so we
maintain them in one place instead of copy-pasting across dozens of repositories.
It is public because organization-wide defaults require a public repo.

---

## 📂 What lives here

| Path                                                                                                                                            | What it is                                                                                                                                              | Shows up…                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| 🏠 [`profile/README.md`](profile/README.md)                                                                                                     | The **organization profile**                                                                                                                            | On the [org overview page](https://github.com/bymaxone)    |
| 🔁 [`.github/workflows/node-ci.yml`](.github/workflows/node-ci.yml)                                                                             | **Reusable CI — Node example apps** — lint · typecheck · format · coverage · e2e · export-audit · mutation                                              | Called by each `nest-*-example` repo's `ci.yml`            |
| 📚 [`.github/workflows/node-lib-ci.yml`](.github/workflows/node-lib-ci.yml)                                                                     | **Reusable CI — Node libraries** — lint · typecheck · format · unit+coverage · build · mutation                                                         | Called by each `@bymax-one/nest-*` library's `ci.yml`      |
| 🦀 [`.github/workflows/rust-ci.yml`](.github/workflows/rust-ci.yml)                                                                             | **Reusable CI — Rust workspaces** — fmt · clippy · build & test · llvm-cov · MSRV · cargo-mutants                                                       | Called by `rust-auth` / `rust-auth-example`                |
| 🛡️ [`.github/workflows/security.yml`](.github/workflows/security.yml)                                                                           | **Reusable dependency-review** (GitHub-owned action only)                                                                                               | Called on public-repo pull requests                        |
| 🗓️ [`.github/workflows/peer-advisory-drift.yml`](.github/workflows/peer-advisory-drift.yml)                                                     | **Reusable advisory-drift audit** — cross-checks the ranges a package _declares_ against the advisory database; files and closes its own tracking issue | Called weekly by each publishable repo                     |
| 🔎 [`.github/workflows/osv-scanner.yml`](.github/workflows/osv-scanner.yml)                                                                     | **Reusable OSV-Scanner** — scans the full resolved dependency tree (lockfile) against the OSV database; the audit dependency-review (PR diff) and peer-advisory-drift (declared ranges) don't do        | Being wired into each library and the template — on push/PR + weekly |
| 🔄 [`.github/workflows/agents-sync.yml`](.github/workflows/agents-sync.yml)                                                                 | **Reusable AGENTS.md sync** — rewrites only the marked shared block of a repository's `AGENTS.md` from the canonical copy here, and opens a pull request when it moved                                        | Called weekly by each repo that adopted the block   |
| 🏷️ [`.github/workflows/pr-title.yml`](.github/workflows/pr-title.yml)                                                                           | **Reusable PR-title check** — Conventional Commits grammar on the pull-request title, which squash merges turn into the commit subject                  | Called by each repo's `pr-title.yml` on every title change |
| 🚫 [`.github/workflows/no-ai-attribution.yml`](.github/workflows/no-ai-attribution.yml) | **Reusable no-AI-attribution check** — fails a pull request whose title, body or commit messages name an AI tool as author or reviewer, with the patterns the organisation rulesets carry (`.github/ai-attribution/patterns.json`); a squash merge builds the commit message from the title and body, which the ruleset alone sees only at merge | Called by each repo's `no-ai-attribution.yml` ([starter](.github/workflow-templates/no-ai-attribution.yml)), on `opened`, `edited`, `synchronize` and `reopened` |
| 📦 [`.github/workflows/container-scan.yml`](.github/workflows/container-scan.yml) | **Reusable container gate** — Hadolint on the Dockerfile; builds it without pushing, fails on fixable HIGH or CRITICAL vulnerabilities (Trivy), writes a CycloneDX SBOM, and requires a non-root `USER` and a `HEALTHCHECK` | Called by every repository that ships a Dockerfile |
| 🧬 [`.github/workflows/mutation-dispatch.yml`](.github/workflows/mutation-dispatch.yml) | **Dispatch of the full mutation run** — starts the caller's full mutation run on the default branch and names the run it started, with that run's commit when it can be read back; holds `actions: write` | Called by a library's `ci.yml` when node-lib-ci sets `mutation-full-needed` |
| 🧪 [`.github/workflows/mutation-pr.yml`](.github/workflows/mutation-pr.yml) | **Reusable pull-request mutation gate** — the sharded, incremental run on a pull request: measures nothing when the merge commit changes none of `gate-paths`, otherwise re-measures in shards from the default branch's baseline (read-only, never saved) and holds the merged score to the break threshold; its final job `mutation-pr-result` is the one check to require and fails on any failed, cancelled or skipped job | Called by a library's `ci.yml` on `pull_request`; see [`mutation-pr` inputs](#-mutation-pr-inputs-pull-request-mutation-gate) |
| 🔬 [`.github/workflows/codeql.yml`](.github/workflows/codeql.yml)                                                                               | **Reusable CodeQL analysis** — gated on the repository being public, since code scanning is free there and licensed on private repos                    | Called by each public repo's `codeql.yml`                  |
| 🚀 [`.github/workflows/release-major-alias.yml`](.github/workflows/release-major-alias.yml)                                                     | **Release** — on a pushed `vN.Y.Z` tag, moves the `vN` alias onto it. The only thing that moves `v1`, with a token of the `bymaxone-v1-alias` App minted in the `v1-alias` environment; merging to `main` publishes nothing               | Runs here, on every release                                |
| 🧩 [`.github/actions/setup-node-pnpm`](.github/actions/setup-node-pnpm)                                                                         | **Composite action** — pnpm + Node + cache + local `file:` lib build + install                                                                          | Used by the reusable jobs                                  |
| 📋 [`.github/workflow-templates/`](.github/workflow-templates)                                                                                  | **Starter workflows + `dependabot.yml`**                                                                                                                | In the repo "New workflow" gallery                         |
| 📦 [`.github/workflow-templates/npm-release.yml`](.github/workflow-templates/npm-release.yml) | **Canonical npm release** — a build job without a credential packs once and runs the package gates on that tarball through one `pnpm check:package` script, which a library that recopies the template defines in the same pull request (its tarball gates, in order) or its release fails; a publish job holds the OIDC token, installs nothing and publishes exactly that file after checking its digest, that the commit is on the default branch and that the release moves forward (the template states the rule); the provenance of a tarball publish was measured (nest-telemetry 1.0.4) and names the commit, while the registry entry has no `gitHead` | Copied into each library as `release.yml`; the file explains the npm trusted-publisher constraints. [`egress-baseline.json`](.github/workflow-templates/egress-baseline.json) beside it lists the hosts a release is expected to reach, to read a harden-runner report against (documentation; the publish job's step blocks by its own list, the build job's only audits) |
| 🔎 [`.github/workflows/release-family-check.yml`](.github/workflows/release-family-check.yml) | **Release template family check** — weekly, reads each repository in [`release-adopters.txt`](.github/release-adopters.txt) at the commit its default branch points to, and fails when a release job does not start with `harden-runner` pinned as the template pins it, auditing egress or blocking it with a list of endpoints, and in a job that holds the OIDC token blocking it with the template's own publish list (the file is read by a real YAML parse; the step is checked, not proven to run); a job that holds the OIDC token must also carry the template's forward-only step, identical to it and live, ahead of the artifact download and behind nothing but the template's own steps; a repository of [`release-adopters-own-shape.txt`](.github/release-adopters-own-shape.txt), whose release.yml has its own shape, carries instead a live step with the id `forward-only` ahead of the first `npm publish`, which it writes and tests itself; the workflow-level `env` must set `GH_TELEMETRY` to the template's value; at the same commit, a `ci.yml` job that runs mutation through `node-lib-ci` must pass `mutation-inventory: enforce` and `mutation-dispatch: true`, with the job that calls `mutation-dispatch.yml`, and the dispatched workflow must call `mutation-full` with `inventory: enforce` and the same inventory inputs; a `ci.yml` job that passes `package-gates-command` to `node-lib-ci` must pass one `package.json` script that the gate step of `release.yml` (the step that reads `PACKAGE_TARBALL`) also calls; the commit read is printed per repository | Scheduled here, dispatched on the default branch; add a repository in the PR that adopts the template |
| 🔗 [`.github/workflows/link-gate-family.yml`](.github/workflows/link-gate-family.yml) | **Link gate family** — runs a matrix of cases on the link check of each library in [`link-gate-libraries.txt`](.github/link-gate-libraries.txt), read at the commit its default branch points to, with the network stubbed, against the cases of [`matrix.mjs`](.github/scripts/link-gate/matrix.mjs); a link check it cannot find is red. It runs code from other repositories, so each check gets an empty environment, a timeout, a network namespace and the `nobody` user | Scheduled (Mondays 06:53 UTC) and dispatched, on the default branch |
| 📜 [`.github/workflows/script-family-check.yml`](.github/workflows/script-family-check.yml) | **Script template family** — compares each copy of a script template of [`script-templates/`](.github/script-templates) with the template, byte for byte, in every repository of [`script-adopters.txt`](.github/script-adopters.txt), read at the commit its default branch points to; a copy that differs or is missing is red, and so is a test a template requires in `pnpm lint` that lint does not run. Two reminders, which warn and never fail, run after it: an `ignoreUntil` date in an adopter's `osv-scanner.toml` that ends soon (or already has; the window is in the workflow), and an attribution in the last week's comments of the public repositories. It only reads and compares, so no code from another repository runs | Scheduled (Mondays 07:17 UTC) and dispatched, on the default branch |
| 📜 [`.github/workflows/script-template-lint.yml`](.github/workflows/script-template-lint.yml) | **Script template lint** — lints each public adopter's copies of a script template with the library's own ESLint and Prettier config: a checkout of its default branch, an install without lifecycle scripts, a lint of its own copies, then a lint of the template bytes written over them. A problem the template bytes add is red; one the library's own copy already has is a notice. Private adopters are a notice, since the job's token cannot read them. Read-only token, no secret | Scheduled (Mondays 07:41 UTC) and dispatched; on a pull request that changes a template, only that template's copies |
| 🧪 [`template-specs/`](template-specs) | **Template specs under Jest** — the `.spec.ts` guards of [`script-templates/`](.github/script-templates) run in a throwaway repository laid out as an adopter's, found from each `template.json` by [`run.mjs`](.github/scripts/template-specs/run.mjs); a spec that does not run, a skipped test or an unlisted spec file is red. What a spec expects the adopter to own comes from `fixtures/<template>/`. Locally: `pnpm install --frozen-lockfile` in that directory, then `node .github/scripts/template-specs/run.mjs` | The `Template specs pass under Jest` job of `repo-guards`, here only |
| 📐 [`agents/code-review-rules.md`](agents/code-review-rules.md)                                                                                 | **Canonical shared review rules** — the half of `AGENTS.md` that must not vary between repositories; distributed by `agents-sync`, never edited in a consumer      | Spliced into each repo's `AGENTS.md`               |
| 🤖 [`.github/copilot-instructions.md`](.github/copilot-instructions.md) · [`instructions/`](.github/instructions) · [`agents/`](.github/agents) | **Copilot code-review reference set** — org baseline + per-stack rules + reviewer agent                                                                 | Copied into a repo (does **not** auto-propagate)           |

> 🩺 **Community health files** (`CONTRIBUTING`, `CODE_OF_CONDUCT`, `SECURITY`, issue/PR
> templates) also belong here — they are the next addition and will apply org-wide.

---

## 🤖 Copilot code review

Two independent layers configure Copilot review across the org:

1. **Automatic trigger** — the org ruleset **`copilot-code-review`** requests a
   Copilot review on the default branch of **every** repo (`~ALL`), new ones
   included. No per-repo setup.
2. **The rules Copilot applies** — split by reach:

| Layer                          | Where it lives                                                                                    | Applies to                |
| ------------------------------ | ------------------------------------------------------------------------------------------------- | ------------------------- |
| **Universal baseline**         | **Org → Settings → Copilot → Custom instructions**                                                | Every repo, automatically |
| **Per-repo instruction files** | each repo's own `.github/copilot-instructions.md` · `.github/instructions/*` · `.github/agents/*` | Only that repo            |

> ⚠️ **Unlike community health files, Copilot instruction files do _not_ propagate
> from this repo.** GitHub reads them only from the repository under review. The set
> below is the **canonical reference** — copy what a new repo needs, then append its
> domain rules (supply-chain contract, crypto/tenant, PII, pixel parity, fiscal math…).

| File                                                                                             | For                                            |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------- |
| [`copilot-instructions.md`](.github/copilot-instructions.md)                                     | org baseline (mirror of the org-settings text) |
| [`instructions/code.rust.instructions.md`](.github/instructions/code.rust.instructions.md)       | Rust crates                                    |
| [`instructions/code.library.instructions.md`](.github/instructions/code.library.instructions.md) | `@bymax-one/*` libraries                       |
| [`instructions/code.app.instructions.md`](.github/instructions/code.app.instructions.md)         | apps consuming those libraries                 |
| [`instructions/tests.instructions.md`](.github/instructions/tests.instructions.md)               | test suites                                    |
| [`agents/agent-code-reviewer.agent.md`](.github/agents/agent-code-reviewer.agent.md)             | reviewer agent definition                      |

---

## 🔁 Shared CI

Define the toolchain and pipeline **once**; each repo becomes a thin caller. Fixing a
step (a Node bump, an action allow-list workaround, a cache tweak) is a one-line change
here that every repo inherits.

### 💸 Cost philosophy

- ⏱️ **Tests never run on a schedule** — unit, e2e, and mutation are event-driven
  (push / pull_request) or on-demand (`workflow_dispatch`).
- 🧬 **Mutation is the deepest gate** — it runs **only** on a default-branch push (or
  manual dispatch), and only when application source changed (Stryker incremental for
  Node, `cargo-mutants` for Rust). PRs stay gated by 100% coverage + e2e,
  which is fast. No mutation runs on a schedule or on the PR path anywhere in the org.
- 🤖 **Third-party dependency/security updates are handled by Dependabot** on GitHub
  infrastructure (≈ zero Action minutes) — not a cron CI job.
- 🗓️ **One cron CI job exists**, and only because Dependabot structurally cannot answer
  the question: [`peer-advisory-drift.yml`](.github/workflows/peer-advisory-drift.yml).
  Dependabot audits what is **installed** in a repo — the lockfile — and stays quiet
  while a published `peerDependencies` range still admits a version with an advisory.
  The range never changes and becomes wrong anyway, because the advisory database is
  what moves; the drift arrives with no commit and no alert. That is why it is
  scheduled rather than event-driven: the degradation happens **between** releases,
  when nothing is being pushed. It costs a handful of read-only GraphQL queries; it
  never builds, and never installs the **caller's** dependency tree — only `semver`,
  into a throwaway `$RUNNER_TEMP` directory, so the workspace it audits is left
  untouched.

### 🚀 Using it in a repo

```yaml
# .github/workflows/ci.yml
name: CI
on:
  push: { branches: [main] }
  pull_request: { branches: [main] }
  workflow_dispatch:

concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: true

permissions:
  contents: read

jobs:
  ci:
    uses: bymaxone/.github/.github/workflows/node-ci.yml@v1
    with:
      library-repo: bymaxone/nest-cache # a sibling file: dep; "" to skip
      has-web: true
      run-export-audit: true
      run-mutation: true

  security:
    if: github.event_name == 'pull_request'
    uses: bymaxone/.github/.github/workflows/security.yml@v1
```

The [starter](.github/workflow-templates/node-ci.yml) also adds a `ci-pass` job, reported as `CI passed`.
Require that one check in the branch ruleset: it fails unless `ci` succeeded and `security` succeeded or
was skipped, while GitHub reports a skipped job as
["Success"](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-jobs-with-conditions).
It adds one short job to every run.

Then copy [`.github/workflow-templates/dependabot.yml`](.github/workflow-templates/dependabot.yml)
to your repo's `.github/dependabot.yml`.

### ⚙️ `node-ci` inputs

| Input                   | Default           | Notes                                          |
| ----------------------- | ----------------- | ---------------------------------------------- |
| `node-version`          | `26`              |                                                |
| `library-repo`          | `""`              | sibling `file:` library to check out + build   |
| `has-web`               | `true`            | web build + web coverage + Playwright e2e      |
| `run-format-check`      | `true`            | `pnpm format:check`                            |
| `run-e2e-api`           | `true`            | `pnpm test:e2e:api` (Testcontainers)           |
| `run-e2e-web`           | `true`            | Playwright web smoke (needs `has-web`)         |
| `run-export-audit`      | `true`            | `pnpm audit:exports` (library export contract) |
| `run-mutation`          | `false`           | Stryker on default-branch push / dispatch only |
| `mutation-source-globs` | api/web/src regex | which changed paths trigger mutation           |
| `run-unit`              | `true`            | the unit test + coverage job; `false` skips it |
| `e2e-api-command`       | `pnpm test:e2e:api` | the API e2e command, run as a shell command: a literal, never event text |
| `redis-image`           | `redis:7-alpine`  | Redis image for the web e2e service            |
| `api-port`, `web-port`  | `3001`, `3000`    | ports the API and the web app listen on during the web e2e |

These are the common inputs; the [`on.workflow_call.inputs`](.github/workflows/node-ci.yml)
block of the workflow is the complete list, with defaults.

### 📚 `node-lib-ci` inputs (libraries)

A library caller routes the generic jobs (lint · typecheck · format · unit+coverage ·
build · mutation) through `node-lib-ci.yml` and keeps repo-specific jobs (`verify`
build+integrity+size, Testcontainers `e2e`, `secret-scan`) local, plus a
visibility-gated `security` job.

| Input                   | Default         | Notes                                                                      |
| ----------------------- | --------------- | -------------------------------------------------------------------------- |
| `node-version`          | `26`            | not used when `node-version-file` is set                                   |
| `node-version-file`     | `""`            | a file in the repository naming the Node version (`.nvmrc`, `.node-version`, `.tool-versions`, `package.json`); when set it wins over `node-version` wherever Node is set up, and with `mutation-dispatch` a change to it counts as a verdict file, and a path that goes through a symlink (the file, a link on the way to it, or a linked directory) always counts, since retargeting a link moves the version under a name git does not list; a path that is not a regular file inside the workspace makes the mutation job run, so the setup reports it instead of the job skipping quietly |
| `library-repo`          | `""`            | sibling `file:` library to check out + build (usually empty for a library) |
| `run-format-check`      | `true`          | `pnpm format:check`                                                        |
| `unit-command`          | `pnpm test:cov` | the gated unit+coverage command (e.g. `pnpm test:cov:all`)                 |
| `build-command`         | `pnpm build`    | the library build command                                                  |
| `run-build`             | `true`          | run the build job (set `false` when a local `verify` job builds)           |
| `package-gates-command` | `""`            | the command the release workflow runs on the tarball (a `package.json` script both call). When set, the `package-gates` job builds, packs with `npm pack --ignore-scripts` and runs it with `PACKAGE_TARBALL` set; empty skips the job. `check-api-surface` is not part of it |
| `database-url`          | `""`            | `DATABASE_URL` for libs with a Prisma client (empty to skip)               |
| `post-install`          | `""`            | command after install in every job (e.g. `prisma generate`)                |
| `run-mutation`          | `false`         | Stryker on default-branch push / dispatch only                             |
| `mutation-source-globs` | `^(src/)`       | which changed source paths trigger mutation                                 |
| `mutation-inventory`    | `off`           | compare the unit suite with the tests the mutation run ran: `off`, `warn` or `enforce` |
| `mutation-inventory-exempt` | `scripts/mutation-inventory.exempt.json` | spec files the mutation run may leave out |
| `mutation-inventory-jest-config` | `jest.config.ts` | the unit Jest config the inventory compares with |
| `mutation-inventory-node-options` | `""`           | Node flags the unit suite needs for the inventory   |
| `mutation-dispatch`     | `false`         | opt in to verdict files and leave cold runs to the full run (below)        |
| `mutation-timeout-minutes` | `45`         | ceiling of the mutation job                                               |
| `peer-latest`           | `""`            | peers to test at the newest version in range. Non-blocking: a library that opted in must show `peer-latest` green, or a recorded known limit, in its release PR |
| `peer-floor`            | `""`            | peers to test at the lowest version their range declares. Blocking: the job fails the calling job |

`mutation-dispatch` is `false` by default: only `mutation-source-globs` starts mutation on a push,
and the restored baseline is used as it is. Set to `true`, the mutation job also runs when a push
changes a verdict file, as the `Detect source changes` step of
[`node-lib-ci.yml`](.github/workflows/node-lib-ci.yml) defines one. The files named by
`mutation-inventory-exempt`, `mutation-inventory-jest-config` and `node-version-file` are among them. Stryker's incremental
mode does not see such changes, so the job then drops a cached baseline made under other verdict
files. So is the lockfile, `pnpm-lock.yaml`.

With the opt-in, a run on the default branch that has no usable baseline runs no Stryker and no
inventory: it sets `mutation-full-needed`, and a job of
the caller starts the full run through
[`mutation-dispatch.yml`](.github/workflows/mutation-dispatch.yml), whose header shows that job. The
full run is at the head of the default branch, checks the inventory itself and saves the baseline the
next push restores. The run stays cold here on any other ref, and for a caller that passes
`library-repo`, `post-install`, `node-version-file` or another `node-version`: the full run takes no library or
post-install setup, and the per-push job cannot know which Node version the library's full-run
caller passes.

Known limit: the dispatch job is green once the full run is started, not once it passes. A full run
that fails shows only in that run, which the dispatch job names; nothing in the pushing commit's checks
waits for it. Reporting its result back to that commit as a status is planned for v2.0.

A library that runs mutation here must pass `mutation-inventory: enforce` and `mutation-dispatch: true`,
with the dispatch job under the `if` of that header. Its full run must declare `workflow_dispatch`, call
`mutation-full` in jobs with no `if` and no `needs`, and pass `inventory: enforce` and the same inventory
Jest config and exempt list. The weekly family check reports a listed release adopter that does not.

`peer-latest: ioredis` adds a `Latest peers in range` job: after the frozen install it moves each
named peer to the newest version its `peerDependencies` range and the repository's pnpm settings
(such as `minimumReleaseAge`) allow. Nothing is committed. The job sets `continue-on-error`, so its
failure leaves the calling job green: read this job itself, and do not add it to a branch ruleset.

`peer-floor: ioredis` adds a `Declared peer floors` job: after the frozen install it installs each
named peer at exactly the lowest version its `peerDependencies` range declares (`^6.0.0` is
`6.0.0`; with `||`, the lowest alternative), then runs `pnpm typecheck` and `unit-command`. Nothing
is committed. A failure
fails the calling job, so a `ci-pass` that needs that job covers it.

### 🦀 `rust-ci` inputs (Rust workspaces)

A Rust caller routes the universal Cargo gates (fmt · clippy · build & test ·
`cargo-llvm-cov` · MSRV · `cargo-mutants`) through `rust-ci.yml` and keeps every
bespoke job (wasm, fuzz, feature matrix, supply-chain, public-api, npm/web bundles,
e2e) local.

| Input                   | Default                                   | Notes                                                  |
| ----------------------- | ----------------------------------------- | ------------------------------------------------------ |
| `run-build`             | `true`                                    | `cargo build` before the test job                      |
| `run-coverage`          | `true`                                    | `cargo llvm-cov` line+function gate                    |
| `coverage-fail-under`   | `100`                                     | minimum line & function coverage percent               |
| `run-msrv`              | `true`                                    | build on the declared MSRV floor                       |
| `msrv-version`          | `1.90`                                    | the MSRV toolchain (matches `rust-version`)            |
| `run-mutation`          | `false`                                   | `cargo-mutants` on default-branch push / dispatch only |
| `mutation-command`      | `cargo mutants --all-features --in-place` | the mutation command                                   |
| `mutation-source-globs` | `^(crates/\|src/\|bindings/)`             | which changed paths trigger mutation                   |
| `mutation-shards`       | `1`                                       | split the mutation run into 1–8 parallel shards        |

**Sharding the mutation run.** With `mutation-shards` above `1`, the run becomes that many parallel
jobs, one per shard, each with `MUTATION_SHARD` (its 0-based index) and `MUTATION_SHARDS` (the count)
in the environment of `mutation-command`. The split is the command's to make, because cargo-mutants
shards only when told to:

```yaml
with:
  run-mutation: true
  mutation-shards: 4
  mutation-command: cargo mutants --all-features --in-place --shard "$MUTATION_SHARD/$MUTATION_SHARDS"
```

The caller passes `--shard "$MUTATION_SHARD/$MUTATION_SHARDS"` itself; the workflow never adds it. At `1` the
command, the trigger, the check name and the report name (`mutants-report`) are the same as before, and the two
variables are only extra environment (`0` and `1`); the plan and the check run as small jobs of their own.
A command with no `$MUTATION_SHARD` in its text is refused before any shard starts, since the shards
could not differ. That is a check for the omission, not proof of use: a comment or a quoted string passes
it, so make sure the command really passes the index to `--shard`. A count outside 1–8 is refused too.
A failing shard does not stop the others, and each uploads its own report (`mutants-report-<k>`;
a single shard keeps the name `mutants-report`).
The check callers require stays `mutation (cargo-mutants)`: it is a job of its own that fails unless
every shard passed, so a missed mutant, a timeout or a failed shard in any of them fails the run.
At `1` this differs from before in one case: when `build & test` fails, the check now fails, where it used
to be skipped. A skipped required check reads as passing, so a failing build no longer shows a green gate.

### 🗓️ `peer-advisory-drift` inputs (publishable packages)

Audits the ranges a package **declares** — what consumers are told they may install —
rather than what its own lockfile pins. Reports one row per declared range with the
floor to move to, opens a tracking issue, rewrites it as findings change, and **closes
it automatically** once every range is clear.

| Input                | Default               | Notes                                                                                                                  |
| -------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `manifest-path`      | `package.json`        | the manifest whose declared ranges are audited                                                                         |
| `dependency-types`   | `peerDependencies`    | comma-separated manifest fields; every field listed is a public claim of support                                       |
| `severity-threshold` | `low`                 | lowest advisory severity to report — raise per repo rather than discovering later that a moderate finding was filtered |
| `issue-label`        | `peer-advisory-drift` | label on the tracking issue, and the key used to find it again                                                         |
| `fail-on-drift`      | `true`                | also fail the job, after the tracking issue is written; `false` leaves the issue as the only signal                    |

| Output           | Notes                                                                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `drift-count`    | number of declared **ranges** that admit a vulnerable version — the number of lines to edit, not the number of advisories behind them |
| `advisory-count` | total advisory matches, for reporting                                                                                                 |

The caller must grant `issues: write`: permissions on a reusable workflow can only
narrow what the caller granted.

```yaml
# .github/workflows/peer-advisory-drift.yml
name: Peer Advisory Drift

on:
  schedule:
    - cron: "17 6 * * 1"
  workflow_dispatch:

# Single-flight across the repository, deliberately NOT keyed by `github.ref`: the
# shared state is one tracking issue per repo, so a ref-scoped group would put a
# dispatch and the scheduled run in different groups and leave the race intact.
concurrency:
  group: peer-advisory-drift
  cancel-in-progress: false

permissions:
  contents: read
  issues: write

jobs:
  drift:
    # `workflow_dispatch` can fire from any branch; auditing an unmerged manifest
    # would write findings that do not describe what the package declares.
    if: github.ref_name == github.event.repository.default_branch
    uses: bymaxone/.github/.github/workflows/peer-advisory-drift.yml@v1
```

### 🔎 `osv-scanner` inputs (dependency-tree audit)

Scans the whole resolved dependency tree — every package the lockfile pins, direct and
transitive — against the OSV database. This is the audit `dependency-review` (which only
sees a PR's added dependencies) and `peer-advisory-drift` (which only reads declared
ranges) leave uncovered: a transitive package already installed that turns vulnerable
between releases. The scanner surfaces findings in the log and fails the run; it uploads
nothing, so it is callable from private repos (the template included) as-is.

| Input       | Default            | Notes                                                                                          |
| ----------- | ------------------ | ---------------------------------------------------------------------------------------------- |
| `scan-args` | `--recursive` `./` | newline-separated OSV-Scanner arguments; the default scans the whole checkout recursively      |

The job **blocks** egress to the hosts it was seen to reach ([`audited-hosts.json`](.github/scripts/osv-egress/audited-hosts.json): `api.osv.dev`, `github.com` and the runner's own service hosts); a test keeps the list covering every host in those runs except `api.snapcraft.io`, the runner image's own traffic. A scan that needs a host outside it fails in the caller, visibly, and the host is added to the list. A `--scan-args` that points the scanner at another source (a private registry, say) is outside what was measured.

```yaml
# .github/workflows/osv-scanner.yml
name: OSV-Scanner

on:
  push:
    branches: [main]
  pull_request:
    branches: [main]
  schedule:
    # Weekly, off the hour so the scheduled run does not cluster at :00.
    - cron: "42 6 * * 3"

permissions:
  contents: read

jobs:
  scan:
    uses: bymaxone/.github/.github/workflows/osv-scanner.yml@v1
```

### 🧪 `mutation-pr` inputs (pull-request mutation gate)

The pull-request side of [`mutation-full`](#-mutation-full-inputs-cold-mutation-run): `mutation-full` measures cold
on the default branch and saves the baseline; this workflow reads that baseline on a pull request and never writes
one. A pull request that changes none of `gate-paths` measures nothing and passes.

```yaml
on:
  pull_request:

jobs:
  # The required check is `<this job's name: if set, else its id> / mutation-pr-result`: here
  # `mutation-pr / mutation-pr-result`, since no `name:` is set. Keep the name (or the id) fixed. Renaming it
  # renames the check, and a ruleset that requires the old name then waits forever.
  mutation-pr:
    concurrency:
      group: mutation-pr-${{ github.ref }}
      cancel-in-progress: true
    permissions:
      contents: read
    uses: bymaxone/.github/.github/workflows/mutation-pr.yml@v1
    with:
      selection-files: |
        stryker.config.json
        jest.stryker.config.ts
        jest.config.ts
```

- **Trigger: `pull_request` only.** Any other event (`pull_request_target`, `push`, a dispatch) fails the first job,
  and so `mutation-pr-result`. `pull_request_target` would run the head's code with the base repository's token.
- **The check to require** is `mutation-pr-result`, reported as `<calling job's name: if it sets one, else its id> / mutation-pr-result` (a job named "Docs-only pull request" reports `Docs-only pull request / mutation-pr-result`). It always runs,
  and passes only when the change gate found nothing to measure, or when `plan`, every shard and `aggregate` all
  succeeded. A shard that failed, was cancelled or was skipped fails it. Adding it to a ruleset is a repository-settings
  change the owner makes; the workflow does not depend on it to measure.
- **The baseline** is the newest cache the default branch saved under `stryker-incremental-<hash of selection-files>-`.
  `selection-files`, `working-directory` and `incremental-file` must match the `mutation-full` call that saves it. With
  none found, the shards measure cold and the run says so (a warning, and an empty `baseline` output). Nothing here
  saves a cache: a pull request's ref cannot write a baseline the default branch reads. The baseline is used only if no
  verdict file changed between its commit (read off the key) and the merge commit; the step
  `Keep the baseline only if no verdict file changed since its commit` holds the list. Put the file `node-version-file`
  names in `selection-files` as well, so the baseline `mutation-full` saves is keyed to it too. Otherwise, and when the commit cannot be fetched or `working-directory` is not the root, the shards
  measure cold and the run says why.
- **The gate** diffs the pull request's merge commit against its first parent over `gate-paths` (default: `mutation-full`'s
  `score-paths`). An unreadable diff, a missing parent, an empty list or a version file that does not resolve measures.
- Every other input and the outputs are documented, with their defaults, in the `workflow_call` block of
  [`mutation-pr.yml`](.github/workflows/mutation-pr.yml).
- Cancelling a superseded run is the caller's: the snippet's `concurrency` block on the calling job does it.

[`mutation-pr-selftest.yml`](.github/workflows/mutation-pr-selftest.yml) calls the reusable on the pull requests its
`paths` filter selects. What a live run cannot show is proved by
[`mutation-pr.test.mjs`](.github/scripts/mutation-pr/mutation-pr.test.mjs), which runs the workflow's own scripts.

### 🧬 `mutation-full` inputs (cold mutation run)

The weekly cold Stryker run that also refreshes the baseline the per-push job restores. It saves
the baseline as `stryker-incremental-<hash>-<sha>-full<suffix>-<run>-<attempt>`, where `<hash>` is the
`hashFiles` of `selection-files`, so a per-push job that already saved `stryker-incremental-<sha>`
for the same commit does not block it, and a restore that hashes the same files finds it. It
runs as one job by default. When a library's mutant count stops fitting one runner (a Stryker
worker grows to several GiB over a long run, and a lost runner reports no error), set
`shards` above 1 and the run is split across runners and merged.

Two caller choices need a measurement, not a guess. `timeout-minutes` should be at least 1.5
times the wall time of the last cold run (the slowest shard, when sharded), with the run and its
minutes in a comment beside the value. Size `concurrency` per shard from the peak memory measured on a cold run, with no
out-of-memory restart of a worker as the target. Each shard raises the runner's swap to at most
8 GiB when the disk can spare it, and the run summary gives each shard's lowest available memory,
with a warning under 1 GiB. In its list of largest processes,
`worker` is a Stryker worker sampled while none was inside a sandbox, before the runner moved into one or in a run
that uses none, and a test runner sampled as it starts can count as `checker`. With a checker configured, Stryker 9.6.1 treats
`concurrency` 1 and 2 alike: one checker and one test runner, then two test runners once checking ends.

| Input             | Default                    | What it does                                                                      |
| ----------------- | -------------------------- | --------------------------------------------------------------------------------- |
| `shards`          | `1`                        | `1` is the single job. Above 1: plan, one cold job per shard, one aggregate job   |
| `concurrency`     | `0`                        | Stryker workers per shard; `0` keeps the caller's config. Size it to one runner   |
| `stryker-config`  | `stryker.config.json`      | Read for `mutate`, and written back with per-shard overrides (a plain object)      |
| `break-threshold` | _(config's `thresholds.break`)_ | Enforced once, on the merged score, because a shard scores only its slice    |
| `inventory`       | `warn`                     | `warn`, `enforce` or `off`; compares the unit suite with the merged report, and in the `changes` job warns (never fails, even under `enforce`) on a spec the pull request added or moved that imports nothing from `src/` (a text check: `src/`, `@/` or `~/` in an import specifier counts; an exempt entry silences it) |
| `full-command`    | `pnpm mutation:full`       | the command that runs the suite cold; it must delete the incremental file first, and runs as a shell command: a literal, never event text |
| `score-paths`     | _(see the workflow)_ | pathspecs that can move the score; wider than the per-push glob on purpose (a changed test moves it too) |
| `inventory-exempt` | `scripts/mutation-inventory.exempt.json` | spec files the run may leave out, as `[{ "file", "reason" }]` |
| `inventory-jest-config` | `jest.config.ts`      | the unit Jest config whose tests the mutation run must have run |
| `inventory-node-options` | `""`                 | Node flags the unit suite needs, such as `--experimental-vm-modules` |
| `node-version`    | `26`                       | the Node the run uses; pass the version the library's CI runs. A change to this value in the caller's workflow file is not a change the run can see, so use `node-version-file` to have a version change counted |
| `node-version-file` | `""`                   | a file in the repository naming the version; when set it wins over `node-version`, the file, and the target it points to when it is a symlink, count as a change that can move the score whatever `score-paths` says (a link in the middle of a chain of links is not followed), and a path with a `..` component, one that resolves outside the workspace, or one that is not a regular file fails the run, which the schedule never skips past |
| `working-directory` | `.`                      | the package to mutate, a directory inside the checkout; the run and the paths it reads are relative to it, and in `score-paths` `:/` names a path from the repository root. Dependencies are installed from the repository root, so the supported layout is a pnpm workspace with the root lockfile; a standalone package with a lockfile of its own is not supported. A value that is not a directory inside the checkout fails the run before it starts. The check uses `realpath -e`, so this input needs a Linux runner. With `shards` above 1, a `full-command` other than the default together with a non-default `working-directory` fails the run, since a sharded run does not run that command |
| `incremental-file` | `reports/stryker-incremental.json` | where the cold run leaves Stryker's incremental file, relative to `working-directory`; it must be the `incrementalFile` of the caller's Stryker configuration. The restore path of a per-push job must name the same file, spelled as the section on a caller with several scopes shows |
| `selection-files` | `stryker.config.json`, `jest.stryker.config.ts`, `jest.config.ts` (one per line) | the files whose hash goes into the saved key, one pattern per line, relative to the repository root (`hashFiles` reads from the workspace root, not from `working-directory`). At least one pattern must match a file or the run fails before it starts; a pattern that is absolute, has a `..` component, or a first line starting with `--` or `#` is refused. A caller whose restore hashes other files passes the same list here |
| `scope` | `''` | a name that lets one run call this workflow more than once (say, for two packages): it is appended as `-<scope>` to every artifact (`mutation-full`, `mutation-plan`, `mutation-shard-N` and its `-retry`) and to the baseline cache key, and the plan reads the previous weights from the report of the same scope. Lowercase letters, digits and hyphens, at most 40 characters; `retry` and `retry-…` are refused, because a scope `retry-x` would name the same artifact as the retry upload of scope `x`. Empty keeps every name as it has always been. Give each call in a run its own `working-directory` as well as its own scope: the per-push cache restore reads one fixed path, so only one scope's baseline can serve it |
| `runtime-errors` | `warn` | with `shards` above 1, every RuntimeError mutant is listed (`file:line:column`, mutator) as a warning and in the job summary. Stryker leaves these out of the score's denominator, so a run that errors on many mutants can score well while measuring little. `warn` never fails on them; `enforce` fails the merge job on any that `runtime-errors-exempt` does not name |
| `runtime-errors-exempt` | `scripts/mutation-runtime-errors.exempt.json` | the RuntimeError mutants `enforce` accepts, as `[{ "file", "line", "column", "mutator", "reason" }]`, one entry per mutant as the summary prints it (two mutants of one expression that share file, line, column and mutator need two entries; each entry exempts one); an entry that matches none is a warning, so a stale one gets removed. Absent at the default path means none; absent at a path you chose is an error |
| `post-merge-command` | `""` | with `shards` above 1, a command run in the merge job after the merged report is scored and the inventory checked, before the baseline is saved; the report's path is in `MUTATION_REPORT`, relative to `working-directory`. A nonzero exit fails the job. It runs as a shell command: a literal, never event text |


A caller with several scopes (one `working-directory` each) restores one baseline per scope. The cache
version is a hash of the `path`, so an entry is found only by a restore that names the same path as the
save, and a single restore cannot serve two packages:

```yaml
- name: Restore the auth baseline
  uses: actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0
  with:
    path: packages/auth/reports/stryker-incremental.json # the save's path, see below
    key: stryker-incremental-${{ github.sha }}
    restore-keys: |
      stryker-incremental-${{ hashFiles('stryker.config.json', 'jest.stryker.config.ts', 'jest.config.ts') }}-
      stryker-incremental-
```

Repeat it with the other scope's path; each step finds only the entries saved under its own path. Pass to `hashFiles`
the same patterns as `selection-files`: the save puts that hash first in its key, so the first restore key takes this
selection's baseline. A restore without the hash, the second key, takes the newest baseline saved under that path
whichever selection it was measured on, which may be another selection. The path is the
one the save uses: the working directory relative to the checkout, resolved, with no leading `./`, then
`incremental-file` with its leading `./` removed. A caller with `working-directory: ./packages/auth` and
`incremental-file: ./reports/stryker-incremental.json` restores `packages/auth/reports/stryker-incremental.json`,
not `./packages/auth/./reports/stryker-incremental.json`; a restore that spells it differently finds nothing,
and the run starts without a baseline.

A file whose path holds `[` (a Next.js `app/[id]/page.js`) is run: the plan writes it into Stryker's
`mutate` as `[[]`, because with Stryker 9.6.1 (measured) a plain `[id]` matches nothing and a backslash escape
is refused; `(` and `)` match themselves and need nothing. A path with `,`, `*`, `?`, `{`, `}`, `!` or `(`
after `@`, `+` fails the plan, since no encoding makes those literal.

Dispatch it on the default branch: on any other ref every job would be skipped, so a `guard` job fails the run
with a message instead. Use scoped Stryker on the changed files for a pre-merge check.

When `shards` is above 1, the plan job also compares the slowest shard of the last default-branch run, among the jobs of the same
calling job, with `timeout-minutes` and warns when it came close; when it came very close, or the timeout cancelled a shard, the warning
names the `shards` count that would bring it back under the warning threshold (the thresholds are in `last-run-timing.mjs`).
It is a warning and never fails the run. A call with `shards` at 1 is not covered.

When `shards` is above 1, each shard also stops Stryker 120 s before `timeout-minutes`, counted from the first step of the
job, instead of letting the timeout cancel the job. Stryker writes its incremental file only when a run ends, so a shard the
timeout cancels leaves nothing to read; a shard stopped here is red, has no score, and uploads a marker
(`shard-incomplete-N.json`, with the mutants it tested and planned) and `shard-N.partial.ndjson`, one line per mutant it
tested, next to its log. The aggregate does not run after a red shard and refuses a marker. A `timeout-minutes` of 2 or
less is refused by the plan job, since it leaves no time to run. The reserve and what it covers are in `run-shard.mjs`.

The split is balanced by the time the last run that left a report measured (the newest recent completed run on the default branch that left one, whatever its conclusion): per file, the sum of the durations of
its mutants that ran tests, plus a fixed cost for each mutant that is not `Ignored` (the type checker and the runner,
which a duration does not hold). A mutant's `duration` is in the report of Stryker 10; a report without
durations (Stryker 9) is balanced by the test executions its mutants cost (`testsCompleted`), and a
report with neither by the number of mutants that cost a test run. With durations or test executions,
a file the report gives no weight takes the median of the others.
A file heavier than one shard's share (total weight over the shard count) is cut into line ranges,
`file.ts:start-end`, placed like files. A
cut falls only on a line no mutant spans, because Stryker selects a mutant for a range only when its whole
location lies inside it, so the lines one mutant spans stay in one range, however far above a share that is.
Where the mutants lie, and how many there are, is read from the file's current source with the
caller's own instrumenter (the `@stryker-mutator/instrumenter` beside its `core`, with its `mutator`
plugins and excluded mutations), with no test run, so an edited file is still cut. The cost of each
mutant comes from the report only when the report was measured on that source, by the same Stryker
config and versions (the merge stamps the report with a hash of the effective config and the installed
`@stryker-mutator/*` versions, and the plan compares it with its own); otherwise each range takes the
share, by mutant count, of the file's weight, which is less even. As a control, a
file the report measured as it is now must be instrumented to the report's own mutants, and the plan
log says whether that passed, failed or had no file to run on. If it fails, the instrumenter cannot
be loaded or run, or the config lists `ignorers`, only a file whose report matches its source and config is cut, from the report.
A file stays whole when no line can be cut, and the plan says why; with a weight that came from file
size nothing is cut. The merge then takes the ranges of a
split file from several shards and fails unless their mutant counts add up to what the plan counted.
With no previous report it falls back to file size. The plan prints which weight it used and the
predicted weight of each shard, so a run's shard times can be compared with it. Each
shard pays its own dry run, so total CPU rises by about that per extra shard. The scripts the
sharded jobs run are fetched from this repository at the commit of the workflow file itself,
so they cannot differ from it.

Each shard writes its score, counts by status and files to the job summary before uploading its
report, and uploads a second time under `mutation-shard-N-retry` if the first upload fails; the
aggregate takes exactly one of the two per shard and names any that is missing.

The `node-version-file` input belongs to the setup action the run uses,
[`setup-node-pnpm`](.github/actions/setup-node-pnpm), which
[`setup-node-pnpm-selftest.yml`](.github/workflows/setup-node-pnpm-selftest.yml) runs by local
path on every pull request that changes it: the version in the file is the Node the job gets, and a
path through `..` or a symlink out of the workspace fails the action.

This repository carries a small root package (`package.json`, `fixture/`, `stryker.config.json`)
that exists only to be mutated by [`mutation-full-selftest.yml`](.github/workflows/mutation-full-selftest.yml),
which calls the reusable workflow on the default branch and checks that a sharded run gives what a
single run gives. Nothing consumes or publishes it. It runs with `ignoreStatic: false` so that a
mutant of the table an `it.each` is built from runs: when it empties the table, Jest reports one
test under the unformatted title, and the shard merge has to map that id
back to the rows the unmutated run lists. The runner also prints a symbol without its description (`Symbol()` where Jest keeps `Symbol(description)`),
so the merge compares such titles with the description removed on both sides. An id that still equals no listed test fails the merge on purpose: a spec title that interpolates a value a mutant changes (a string literal) renames its test under mutation, and the fix is a fixed title. The self-test does not exercise the single
`full` job (it compares against a plain job running the same command, because two calls would
upload the same artifact name); that job is proven by every caller's weekly run.

### 🔄 `agents-sync` inputs (shared review rules)

Keeps the **shared** half of a repository's `AGENTS.md` in step with the canonical copy
in [`agents/code-review-rules.md`](agents/code-review-rules.md). Codex reads `AGENTS.md`
from the file tree of the repository it reviews — there is no org-level inheritance and
no remote include, so a shared rule has to exist as a real file in every repository. This
is the difference between it drifting silently and being offered as a pull request.

Only the content between the `<!-- shared:begin -->` and `<!-- shared:end -->` markers is
rewritten. A repository's own rules live outside the block and are never read. A
repository with no `AGENTS.md`, or one carrying no markers, is reported as a notice and
skipped — adoption is opt-in.

| Input           | Default             | Notes                                                                                                            |
| --------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `agents-path`   | `AGENTS.md`         | the file whose shared block is synchronised                                                                      |
| `canonical-ref` | `v1`                | ref of `bymaxone/.github` the block is taken from; pin it only to hold a repository back deliberately            |
| `branch`        | `chore/agents-sync` | branch the pull request is opened from, and reused while it stays open. Force-pushed, so it must not be the default branch and must not be a branch anything else writes to |
| `fail-on-drift` | `false`             | also fail the job; off by default because the pull request is the signal and a red scheduled run is unactionable |

| Secret       | Notes                                                                                                                                                                                       |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app-private-key` | the private key of a GitHub App installed on the repository with `contents: write` and `pull_requests: write`; preferred over `sync-token` because the token is minted per run and expires within the hour. The App is named by the organisation variable `AGENTS_SYNC_CLIENT_ID` |
| `app-id` | deprecated: the numeric App ID, read only while that variable is empty; kept so a caller that still maps it does not fail |
| `sync-token` | optional, and worth supplying: a pull request opened with the default `GITHUB_TOKEN` starts no workflow runs, so in a repository whose ruleset requires checks it cannot be merged until someone pushes to it |

The caller must grant `contents: write` and `pull-requests: write` **on the calling job**:
permissions on a reusable workflow can only narrow what the caller granted, so without
them the default-token path fails at the push or at the pull-request creation.

```yaml
# .github/workflows/agents-sync.yml
name: Agents Sync

on:
  schedule:
    - cron: "23 6 * * 1"
  workflow_dispatch:

permissions:
  contents: read

jobs:
  sync:
    permissions:
      contents: write
      pull-requests: write
    # Pinned to a commit, unlike the other reusables: this is the one that receives the sync App's
    # private key. Dependabot moves the SHA (see the note below).
    uses: bymaxone/.github/.github/workflows/agents-sync.yml@72b72000861c62666355a2ec3e2931e295c66ded # v1.10.4
    secrets:
      app-id: ${{ secrets.AGENTS_SYNC_APP_ID }}
      app-private-key: ${{ secrets.AGENTS_SYNC_PRIVATE_KEY }}
```

**Why this one is pinned.** A fix landing everywhere at once is the point of the `@v1` alias.
`agents-sync` is handed the App's private key, which can write to the repositories the App is
installed on: whatever `v1` resolves to would run with it. Pinning only this reference keeps the
Dependabot cost to this one workflow. Take the SHA from the release tag (`git rev-parse vX.Y.Z^{commit}`),
write the tag in the trailing comment, and copy the Dependabot group from
[`.github/workflow-templates/dependabot.yml`](.github/workflow-templates/dependabot.yml) so the bump
arrives as its own pull request. Leave `canonical-ref` at `v1`: it only chooses which text is
offered as a pull request, and a person reviews that.

The job refuses to run on any ref but the default branch, before it reads the key: dispatch it there.
That stops a dispatch on the wrong ref. Keeping the key from a workflow someone pushes to another
branch is the job of scoping the secret to an environment, which is a repository setting.

### 🚫 `no-ai-attribution` inputs (pull request text and commits)

Fails a pull request whose title, body or any commit message names an AI tool as its author or reviewer. It reads the
patterns and its script from the tarball at the workflow's own commit, so a change to the patterns reaches a caller on
`@v1` at the next release; nothing is run from the pull request's branch. A squash merge builds the commit message from
the title and the body, which is why the check runs on `edited` as well as `synchronize`.

| Input | Default | Meaning |
| --- | --- | --- |
| `profile` | `auto` | `strict`, `narrow` or `auto`. `auto` reads the repository name: the repositories in `narrowRepos` of [`patterns.json`](.github/ai-attribution/patterns.json) get the narrow profile, every other repository the strict one |

No secrets, no outputs. The calling job needs `contents: read` and `pull-requests: read`, and the caller's file is the
[starter](.github/workflow-templates/no-ai-attribution.yml), which also
declares `permissions: {}` at the top of the file, so a job gets only what it asks for itself.
The two profiles, the limits and how a repository moves to the narrow list are in
[`.github/ai-attribution/README.md`](.github/ai-attribution/README.md).

### 📦 `container-scan` inputs (repositories that ship a Dockerfile)

Two read-only jobs, named `Hadolint` and `Image`: a caller's checks read `<caller job id> / Hadolint` and `<caller job id> / Image`. Nothing is pushed and no secret is
involved: the Dockerfile is built on the runner with the caller's own context and the image is discarded. No gate reads a
report or parses the Dockerfile: Trivy decides on its own exit status, and the user is measured by running the image.

| Job | What it checks | Fails when |
| --- | --- | --- |
| `Hadolint` | The Dockerfile, read from stdin by a Hadolint image pinned by digest | A rule at or above `hadolint-failure-threshold` fires, and it is not in `hadolint-ignore` |
| `Image` | Builds the Dockerfile; scans the image with Trivy (vulnerabilities only, HIGH and CRITICAL, only those with a fixed version); writes a CycloneDX SBOM and the JSON report and uploads both; runs `id -u` in the image and reads its `HEALTHCHECK` | Trivy exits non-zero, which it does for a fixable HIGH or CRITICAL vulnerability and for a scan that could not run; the image does not run as a non-root user (or as `expected-uid`, when set); the image declares no `HEALTHCHECK` (or `HEALTHCHECK NONE`) |

| Input | Default | Meaning |
| --- | --- | --- |
| `dockerfile` | `Dockerfile` | Path of the Dockerfile in the checkout. A relative path of letters, digits, `.`, `-`, `_` and `/`; a regular file, not a symlink |
| `context` | `.` | Build context directory in the checkout, with the same path rules |
| `trivyignore` | `""` | A Trivy ignore file in the checkout (`.trivyignore` or `.trivyignore.yaml`) for vulnerabilities accepted on purpose. Empty uses none. Mounted read-only |
| `hadolint-ignore` | `""` | Whitespace-separated rule ids to ignore, each `DL` or `SC` and four digits (`DL3008 SC2086`) |
| `hadolint-failure-threshold` | `warning` | Lowest Hadolint severity that fails: `error`, `warning`, `info` or `style` |
| `expected-uid` | `""` | A decimal uid other than zero the image must run as. Empty only requires a non-zero uid. Set it for an image with no `id` (distroless, scratch), where the configured `USER` must then be exactly this number |
| `sbom-artifact-name` | `container-sbom` | Artifact name for `sbom.cdx.json` and `trivy.json` (the report honours `trivyignore`). Give each call a distinct name when one run calls the workflow more than once |

Every input reaches the shell through the environment, and a value that is not a safe path, a known id or a plain number
is refused before anything runs. No secrets and no outputs. The caller grants `contents: read` and nothing else.

```yaml
# .github/workflows/container.yml
name: Container
on:
  pull_request: { branches: [main] }
  push: { branches: [main] }

permissions:
  contents: read

jobs:
  container:
    uses: bymaxone/.github/.github/workflows/container-scan.yml@v1
    with:
      dockerfile: Dockerfile
      trivyignore: .trivyignore # optional
```

What it does not do. The user is measured with the image's own `id` binary, so the check catches a Dockerfile mistake and
not a hostile image, which can print any uid. It reads the uid and not the group, so `USER 1000:0` (root group) passes.
An entrypoint script that later drops to another user, or a different one, is not seen. An image with no `id` fails closed unless `expected-uid` is set and its configured `USER` is exactly that uid. It does not read a
`.hadolint.yaml` from the repository, because the Dockerfile reaches Hadolint on stdin with no mount; use `hadolint-ignore`
and `hadolint-failure-threshold`. It scans the OS and language packages Trivy reads from the image and says nothing about
secrets or misconfiguration in it. It builds for the runner's platform only, and it gives the build no secrets or build
arguments, so a Dockerfile that needs either has to be built by the caller's own workflow. The Hadolint and Trivy images are
pinned by digest and move only by a pull request here, so a new rule reaches callers at the next release.

### 🏷️ Versioning

Point callers at **`@v1`** (a moving major alias): a deliberate `v1.x` release propagates
to every repo, while a breaking change lands as `v2` behind an explicit bump. Never point
a caller at `@main`.

**Do not pin these references to a commit SHA** (the one exception is `agents-sync`, which is handed
a private key: see its section above). It was tried and reverted — see
[AGENTS.md](AGENTS.md#how-consuming-repositories-should-reference-this). Propagating one
change becomes ~58 Dependabot pull requests across the libraries, which removes the only
reason this repository exists. The opposite rule holds for **third-party** actions: those
are pinned to a full SHA with the version in a trailing comment, because that is where the
supply-chain risk actually is.

---

## 🧭 Project types

| Stack                                                           | Reusable                                                       | Status          |
| --------------------------------------------------------------- | -------------------------------------------------------------- | --------------- |
| 🟢 **Node libraries** — `@bymax-one/nest-*`                     | `node-lib-ci.yml` · `security.yml` · `peer-advisory-drift.yml` | ✅ Live (`@v1`) |
| 🟢 **Node example apps** — `nest-*-example`                     | `node-ci.yml` · `security.yml`                                 | ✅ Live (`@v1`) |
| 🦀 **Rust** — `rust-auth` (library) + `rust-auth-example` (app) | `rust-ci.yml` · `security.yml`                                 | ✅ Live (`@v1`) |

> 🗓️ **`peer-advisory-drift` is Node-only.** Example apps are not published, so nothing
> reads the ranges they declare. Rust is a genuine gap rather than an exclusion: the
> advisory database exposes the same data under `ecosystem: RUST`, but auditing it means
> parsing `Cargo.toml` and `[workspace.dependencies]` and honouring Cargo's version
> semantics, where a bare `"1.2"` already means `^1.2`. `cargo-audit` covers the
> **installed** side there — the same blind spot Dependabot has on the Node side.

---

## 🔒 Third-party action allow-list

The org restricts Actions to **GitHub-owned + verified-marketplace + an explicit
pattern allow-list** (`orgs/bymaxone/actions/permissions/selected-actions`). GitHub's
**verified-creator** flag does **not** cover several actions the Node and Rust pipelines
depend on, so those are pattern-allowed explicitly. Current `patterns_allowed`:

```
pnpm/action-setup@*                          actions-rust-lang/setup-rust-toolchain@*
Swatinem/rust-cache@*                         taiki-e/install-action@*
ossf/scorecard-action@*                       dtolnay/rust-toolchain@*
dorny/paths-filter@*                          stefanzweifel/git-auto-commit-action@*
docker/build-push-action@*                    docker/login-action@*
docker/metadata-action@*                      docker/setup-buildx-action@*
trufflesecurity/trufflehog@*
```

Workflows still pin every action to a full commit SHA — `@*` here only **permits** the
action, it does not relax the pin.

---

## 🩹 Gotchas / operational notes

Hard-won lessons from rolling these reusables across every repo — read before touching
org-level Actions settings or a repo's security workflows.

### The allow-list `PUT` is destructive — always merge

`gh api --method PUT orgs/bymaxone/actions/permissions/selected-actions` **replaces the
entire policy**. A `PUT` that sends only the one pattern you're adding silently drops all
the others. A workflow that references a now-blocked action fails at **startup**
(`startup_failure`, "workflow file issue") with **no job logs** — and, worst of all, the
PR shows a **misleading `CLEAN` mergeStateStatus** with an empty check-run list, so it
would merge with **zero CI**. Always read the current `patterns_allowed`, append, and
`PUT` the full set. (`verified_allowed: true` does **not** cover `taiki-e/install-action`,
`Swatinem/rust-cache`, `actions-rust-lang/setup-rust-toolchain`, `dtolnay/rust-toolchain`,
`dorny/paths-filter`, `ossf/scorecard-action`, `stefanzweifel/*`, or `docker/*` — they
must be explicit.)

### 🔬 `codeql` inputs

| Input | Default | Notes |
| ----- | ------- | ----- |
| `languages` | `["javascript-typescript","actions"]` | a JSON array of CodeQL languages, one job each |
| `build-mode` | `none` | `none` suits interpreted languages; a compiled one needs `autobuild` or `manual` |
| `queries` | _(empty: the default suite)_ | the query suite handed to the init action; a caller that omits `security-extended` where it ran before analyses less |
| `harden-runner` | `true` | run `step-security/harden-runner` first: it **blocks** egress with a fixed list on the `javascript-typescript` and `actions` legs when `build-mode` is `none`, and audits on every other leg or build mode |
| `allow-private` | `false` | also analyse a private or internal repository; set it only where the repository has GitHub Code Security, since the SARIF upload is refused without it |

The block list was read from harden-runner reports of real runs ([`audited-hosts.json`](.github/scripts/codeql-egress/audited-hosts.json)); a test keeps the list covering every host in them. A host the list misses fails the analysis in the caller, visibly; the leg then needs that host added here. A caller that runs its own build (`autobuild` or `manual`) is not blocked.

On the `actions` leg the workflow adds `bymaxone` to the trusted owners of `actions/unpinned-tag`, so a caller's `@v1` reference to these reusables is not reported. [`codeql-selftest.yml`](.github/workflows/codeql-selftest.yml) proves it on a real analysis, with a third-party tag reference that is still reported.

### CodeQL: default setup vs. a version-controlled `codeql.yml`

A repo cannot run **both** the code-scanning **default setup** and an advanced
`.github/workflows/codeql.yml`. When both are on, the advanced workflow fails its SARIF
upload with _"CodeQL analyses from advanced configurations cannot be processed when the
default setup is enabled."_ Since the workflow is the source of truth, disable default
setup:

```bash
gh api --method PATCH repos/OWNER/REPO/code-scanning/default-setup -f state=not-configured
```

### Dependency review is gated on visibility

`actions/dependency-review-action` needs the dependency graph, which is free only on
**public** repos (or private + GitHub Advanced Security). Gate the `security` caller so it
stays green while a repo is private and activates automatically once it's public:

```yaml
security:
  if: github.event_name == 'pull_request' && github.event.repository.visibility == 'public'
  uses: bymaxone/.github/.github/workflows/security.yml@v1
```

A private repository that has Code Security can run the analysis too: pass `allow-private: true` to
`codeql.yml`. Without it a non-public repository is skipped.

A private repository **without** Code Security can still run the `security` caller on pull requests, for
the other jobs, with `dependency-review: false`. That skips only the dependency review (it needs the
dependency graph) and leaves `signatures` and `semgrep` as they are. On a public repository the input
is deprecated: `false` fails the dependency-review check.

```yaml
security:
  if: github.event_name == 'pull_request'
  uses: bymaxone/.github/.github/workflows/security.yml@v1
  with:
    dependency-review: false
    signatures: enforce
```

### Registry signatures (opt-in)

`security.yml` can also check what the lockfile installs: `signatures: warn` (or `enforce`) installs
the repository and runs `npm audit signatures`, which verifies the registry signature of every
installed package and the provenance of those that publish one. It is off by default. `warn` writes the
failure to the job summary and stays green; `enforce` fails the check, so move to it once a repository
runs clean. Unlike the dependency review it needs no dependency graph, so it works on a private repository.

```yaml
security:
  uses: bymaxone/.github/.github/workflows/security.yml@v1
  with:
    signatures: warn
```

### `security` inputs

| Input              | Default | Notes                                                                                                                         |
| ------------------ | ------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `fail-on-severity` | `low`   | minimum severity that fails the dependency review                                                                             |
| `deny-licenses`    | `""`    | comma-separated SPDX licenses to reject                                                                                       |
| `dependency-review` | `true` | `false` skips only the dependency-review job, on a private repository without Code Security; on a public one it is deprecated and fails the check |
| `signatures`       | `off`   | `off`, `warn` or `enforce`: `npm audit signatures` over the lockfile                                                          |
| `semgrep`          | `off`   | `off`, `warn` or `enforce`: Semgrep over the whole checkout, see below                                                        |
| `semgrep-config`   | `""`    | whitespace-separated registry packs, each one `--config` value (`p/<name>` or `r/<path>`); empty uses the vendored rules alone |

### Semgrep (opt-in)

`semgrep: warn` (or `enforce`) runs Semgrep in a pinned, non-root image
(pinned by digest in the workflow) over the **whole** checkout. The workspace is mounted
read-only, which rules out the diff-aware `--baseline-commit` mode (it writes to `.git`), so every run
scans everything. Inline `nosemgrep` comments in the scanned tree are not honoured. The job holds `contents: read` only and uses no secret; it uploads no SARIF, which
would need `security-events: write`. The verdict is the job's exit code, and the findings are in the
log and the job summary. `warn` annotates a warning and stays green, `enforce` fails the check, so roll
out as `warn` and move to `enforce` once the repository runs clean.

A scan that could not fetch its rules (a registry outage or a mistyped pack) is not a clean scan. It
is reported on its own: the summary says **NOT SCANNED**, `warn` annotates
`semgrep unavailable` and stays green, and `enforce` fails closed with the same title.

A scan that finished is read through its report, and two more cases are reported on their own. A rule that failed
to load or parse (ours or a pack's) is a **RULE ERROR**: the scan did not apply every rule, `warn` annotates
`semgrep rule error` and stays green, `enforce` fails. A file the scan skipped or only partly parsed (too big,
a parse problem, a timeout) is **PARTIAL**: the summary lists it and a `semgrep partial` warning says how many,
and a clean scan says "no findings in what was scanned" and not that it covered the whole tree. A file the
target's ignore rules leave out is not counted, and a partial scan never turns `enforce` red by itself.

The rules come from two places. The registry packs are not vendored (their licence forbids
redistribution): a caller names them in `semgrep-config`, validated against `p/<name>` and `r/<path>`
before use. The rules in [`.github/semgrep/rules`](.github/semgrep/rules) are always applied, read at
the commit of the workflow itself, so they move with `v1` and a caller changes nothing to get a new
rule.

Example with registry packs:

```yaml
security:
  uses: bymaxone/.github/.github/workflows/security.yml@v1
  with:
    semgrep: warn
    semgrep-config: p/typescript p/nodejs p/expressjs p/jwt p/secrets p/dockerfile p/docker-compose p/github-actions
```

### Publishing a change — never move `@v1` by hand

Merging to `main` publishes **nothing**. Callers run `@v1`, and `v1` only moves when a
version tag is pushed:

```bash
git checkout main && git pull
git tag v1.5.0 && git push origin v1.5.0
```

[`release-major-alias.yml`](.github/workflows/release-major-alias.yml) picks that up,
verifies the tag is on `main`, and moves `v1` onto it.

**Do not run `git push -f origin v1`.** That was the old instruction and it is what made
`v1` a synonym for `main`: eight merges became eight silent deploys to every consuming
repository in a single day. The version tag is the gate — `v*.*.*` is immutable by
ruleset, so a caller pinning one gets the same bytes forever.

Breaking changes get `v2` and a new alias rather than a `v1` move. Renaming a job counts
as breaking: the job id prefixes the reported check name, and repositories require those
names in their rulesets.

Full contract, including what to check before touching a reusable: [AGENTS.md](AGENTS.md).

---

<div align="center">

**Bymax One** — architecting AI-native systems for production.
[🏠 Profile](https://github.com/bymaxone) · [🌐 bymax.one](https://bymax.one)

</div>
