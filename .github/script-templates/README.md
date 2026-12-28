# Script templates

A script or a spec that every library copies, kept here once so that a copy that drifts is named.

- A template is a directory with a `template.json` listing `{ source, target }` files: the canonical file here,
  and where a library keeps its copy.
- A library adopts a template by copying the files byte for byte and adding itself to
  [`script-adopters.txt`](../script-adopters.txt) in a pull request here. `script-family-check.yml` then
  compares its copy with the template every week.
- Data a template reads (a baseline, a list of exclusions) stays in the library and is not compared.
- Every child process a template starts, in a script or in a spec, carries `CHILD_LIMITS`, a constant with a `timeout`
  and `killSignal: 'SIGKILL'`: 30 s in a script, 60 s in a spec.
  SIGKILL, because a child can ignore the default SIGTERM and then outlast the limit. A script lets the
  `ETIMEDOUT` error end it rather than reading a git failure as a missing baseline, and a spec reads `result.error`
  before `result.status`. A spec that starts a script with `spawn` sees a `null` close code and a `SIGKILL` signal, not
  `ETIMEDOUT`. SIGKILL reaches only the child it was sent to, so the script's limit sits under the spec's: a script
  whose `git` hangs fails at 30 s and kills that `git` itself, before the spec's 60 s would orphan it.
  `template-child-limits.test.mjs` fails a call without the constant, or one that loosens it.
  One call is registered as bounded by a limit of its own: the `spawn` of the library's test command in
  `mutate-const-tables`, which runs the library's own Jest suite and would be killed at 30 s while valid. It is bounded
  by `RUN_TIMEOUT_MS` (300 s, `CONST_TABLES_TIMEOUT_MS`) with SIGKILL to the process group. An entry in `OWN_LIMIT`
  names the file, the starter and the function holding the call, never the whole file; a second unbounded call there is
  still refused, and an entry that matches no call fails as stale.
- A copy is never reformatted to suit the library, since an edit breaks the comparison. A library whose Prettier or ESLint
  configuration differs from the template's (for example `trailingComma: 'all'`) lists the copied files in `.prettierignore` and
  in its ESLint ignores instead.
- To change a template, change it here, then update each adopter's copy. The check is red for an adopter
  until it has.
- A pull request that changes a template is linted by `script-template-lint.yml` in every public library that
  adopts it. For each library, it takes a checkout of the library's default branch and installs its dependencies.
  It lints the library's own copies, then copies the new bytes per `template.json` and lints again with that
  library's own ESLint and Prettier config; [`lint-copies.mjs`](../scripts/script-lint/lint-copies.mjs) holds the
  commands and the summary it writes. A problem the new bytes add fails that library's job. A problem the
  library's own copy already has is a notice. A private adopter cannot be read by the job: it is a notice, and
  the pull request carries that library's result by hand, run the same way.
- Wire a template's spec the way the repository wires its other tooling specs. Every spec a template carries judges
  no mutant. Where `testPathIgnorePatterns` of `jest.config.ts` keeps it out of the unit suite (through a list such
  as `REPOSITORY_SPECS`), it takes no exempt entry. Where the unit suite runs it, list it in
  `scripts/mutation-inventory.exempt.json` (see the table at the end); the family check reports an unlisted spec with
  the repository's name. The check reads that config as text: the exported object's own literal array of strings,
  with spreads of literal `const` arrays; any other form leaves the spec required.

## check-api-surface

Compares the built public declarations (`dist/**/*.d.ts` and `.d.cts`) with those of the previous published version,
after both are normalized (comments, formatting, the quote style of a string literal, a redundant export alias and how export lists are grouped are ignored), and always prints what
differs. A difference fails unless the CHANGELOG section of the released version holds an "Apply to a derived backend"
note. A package never published (`npm view` answers E404) has nothing to compare against and passes, unless the CHANGELOG or a git tag records an earlier release: a wrong registry, a scope mapped elsewhere or a token without access answer the same 404, so there the gate fails and names the release it found. `--first-release` accepts the 404 for a package that was released outside the registry. The baseline is the
highest stable version strictly below the one in `package.json`: the gate runs on the release PR, where that version is
not published yet. Run by hand between releases it compares against the version before the published one, a superset
of what changed. `--against <dir or tarball>` names a baseline instead. The nested `npm pack` runs without
`npm_config_dry_run`, which `npm publish --dry-run` exports and which makes a pack write no file. The script needs
`typescript`. Wire it as `"check:api-surface": "node scripts/check-api-surface.mjs"` and run it only on a release pull
request, where the version in `package.json` moved. The spec finds the script by walking up from its own directory, so
a library whose spec sat deeper (`test/tooling/`, `src/server/`) moves it to `src/check-api-surface.spec.ts` when it adopts.

## check-abort-on-error

Fails when a spec boots Nest through `NestFactory` without `abortOnError: false` written in the options at the call:
with the default, a provider that throws while the application initialises ends the process instead of failing the
test. The script and its test hold which files, calls and option shapes it reads; it has no baseline and no
exemption, so a library takes it once its specs are clean, and a repository with no spec under `src/` or `test/`
fails. It needs `typescript`. Wire it as `"check:abort-on-error": "node scripts/check-abort-on-error.mjs"`, run it
in the CI job that runs the other `check:*` scripts, and run its test with
`node --test scripts/check-abort-on-error.test.mjs`.

## check-dist-fresh

Fails when `dist/` is older than the sources it was built from, so a script that measures the build (the size budget,
an export check) does not report on a stale one, and so does not pass or fail on code that is gone. The check
compares the oldest file under `dist/` with the newest file under `src/` that is not a spec or a test, and with
`tsup.config.ts` and `package.json` (a dependency bump changes the bundle, and so does any other edit of the file, such as a version bump); a source newer than the oldest output is a stale build and exits 1, a missing `dist/` exits 1, a bad
option exits 2. `--src <dir>` (repeatable), `--dist <dir>` and `--also <file>` (repeatable, replacing the defaults) change what is compared.
`--tarball-ok` is for a library whose measuring script reads the tarball named by `PACKAGE_TARBALL` instead of `dist/`: with it, and
with the variable set, the check passes when that file exists and fails when it does not. Without the flag the variable is ignored. Plain Node with no
dependencies; its test is a `node:test` file that builds throwaway directories. Wire it ahead of the script it guards,
as `"size": "node scripts/check-dist-fresh.mjs && node scripts/check-size.mjs"`, and run its test with
`node --test scripts/check-dist-fresh.test.mjs`. The comparison uses file times, so it is a guard against forgetting to
build, not a proof of what was built.
A library copies the template byte for byte.

## check-descriptor-literals

Fails when shipped `src/` TypeScript hands `Object.defineProperty`, `Reflect.defineProperty`,
`Object.defineProperties` or `Object.create` a descriptor that the source does not show to be null-prototype, and
is not on a baseline that can only shrink (`scripts/descriptor-literal-baseline.json`, written with
`--write-baseline`). The engine reads a descriptor's fields through its prototype chain, so a planted
`Object.prototype.get` breaks an ordinary `{ value }` literal. The script's header lists the accepted forms; the
plain fix is `{ __proto__: null, value }`. Specs, `__tests__`, `__mocks__` and `test/` directories are not read. It
needs `typescript`, and its spec a jest that matches `src/**/*.spec.ts`. Wire it as
`"check:descriptor-literals": "node scripts/check-descriptor-literals.mjs"` and run it in the CI job that runs the other
`check:*` scripts, with `--base origin/<default branch>` on pull requests. With `--base`, a revision without the baseline file counts as an empty baseline, so the change that introduces the file
may list no entry. To adopt the gate over sites that already exist, fix them first, or merge the baseline with the gate
wired without `--base` and add `--base` in a later change.

## check-descriptor-read

Reports a read of `value`, `get` or `set` off the result of `getOwnPropertyDescriptor` (`Object` or `Reflect`, or a
name a `const` binds to either) that the same function does not test as an own field of that descriptor, for
example with `Object.hasOwn(descriptor, 'value')`. A descriptor is an ordinary object, so a field the descriptor does
not own resolves through `Object.prototype`, where a plant can supply it. It scans the shipped TypeScript under `src/` (not specs, tests
or declaration files) and takes no configuration: `node scripts/check-descriptor-read.mjs [--root <dir>] [--json]`. The
report is per field: a test of `value` does not clear a read of `get`. It exits 0 whatever it finds, and 2 when the
root has no `src` directory. It needs `typescript` and carries no spec, so it gates nothing until a library adds one;
run the test with `node --test scripts/check-descriptor-read.test.mjs`. It does not list a read of a descriptor that
arrived through a parameter, a property, a return value or a later assignment, a read by a key that is not written
out, or a read off `getOwnPropertyDescriptors`, and an own-field test anywhere in the same function clears a read,
even one placed after it. Its header lists the known limits.

## check-prototype-restore

Reports a spec that plants something on a prototype and does not put it back: an assignment to a member of a
`.prototype` (`Object.prototype.polluted = 1`, `Foo.prototype['x'] = 1`), or `Object.defineProperty`,
`Object.defineProperties`, `Object.assign`, `Reflect.defineProperty` or `Reflect.set` called on one. A plant stays for
every later test in the same worker, so a later test passes or fails because of it. It is restored, and not reported, when
the `finally` of the `try` holding it or of a `try` that follows it in the same block, or an `afterEach`, `afterAll` or `after` hook of the block holding it or of a block
around that one, assigns, deletes or defines the same prototype and property. It scans the specs under `src/` and
`test/` (`*.spec.ts`, `*.test.ts`, `*.e2e-spec.ts`, `__tests__` and `test/` directories) and takes no configuration:
`node scripts/check-prototype-restore.mjs [--root <dir>] [--json]`. It exits 0 whatever it finds, and 2 when the root has
neither a `src` nor a `test` directory. It needs `typescript` and carries no spec, so it gates nothing until a library adds
one; run the test with `node --test scripts/check-prototype-restore.test.mjs`. It does not see a plant made by a spy
(`jest.spyOn`, `vi.stubGlobal`), `Object.setPrototypeOf`, `__proto__`, a destructuring target, a replaced
`.prototype`, an alias of the prototype held in a variable, or a `delete`. Its header lists the known limits.

## check-builtin-calls

Lists every call in the library's sources that goes through a built-in: a static call on a global (`Object.keys(x)`,
`JSON.parse(s)`) and a call of a method name some built-in prototype has (`xs.map(f)`, `s.startsWith(p)`). Each one is
listed until `scripts/builtin-calls.exempt.json` accepts it with a reason, one entry per global (`"static": { "Object": "why" }`)
and one per method name (`"methods": { "map": { "reason": "why", "files": ["src/x.ts"] } }`, `files` optional); a reason
may not be empty, and an entry that no call matches any more is reported as stale. The names are enumerated from the
running Node when the script runs, so the report prints the Node version and the counts, and warns, without failing, when
the running major is not the one `.nvmrc` or `engines.node` pins: run it on the pinned Node. It is report-only and exits 0
whatever it finds; `--strict` exits 1 while anything is listed or stale, and it exits 2 when the scan cannot run.
`node scripts/check-builtin-calls.mjs [--root <dir>] [--config <path>] [--strict] [--json]`. The mutant side of Stryker's
`stryMutAct_*()` conditionals is skipped. The scan is syntactic, with no receiver type, so a first
run is an inventory to size the exemption list, not a list of defects. It also does not see a call through an alias
(`const keys = Object.keys`), a destructured binding or a computed key, so an empty report does not show that the
sources call no built-in. It needs `typescript`; run its test with
`node --test scripts/check-builtin-calls.test.mjs`. Its header lists the known limits.

## check-guard-live-reads

Reports, and never fails on, every place in the library's sources outside its guard module that reads a guarded
global at run time, by name or through the global object. The guard compares those globals with its baseline only
when it checks, so a source that reads one at each use takes what the global holds after the check. Which positions
count as a read, and which are skipped, is in the script's header and its test. The configuration is
`scripts/guard-live-reads.json` (or the path given as the first argument): `guard`, the module allowed to read the
globals; `globals`, the name of a `const NAME = ['A', ...]` in the guard or the names as an array; `roots`, default
`["src"]`; and `loadTime`, regular expressions per file for sites that read a global once while the module loads.
An exempt site is blanked in place, so the other reads keep their lines, and a pattern that matches nothing, or names
a file that is not scanned, is reported as stale. A read through an alias of the global object or a computed key is
not seen; a local that shadows a guarded name is reported, the safe side for a report. It needs `typescript`; run it
as `node scripts/check-guard-live-reads.mjs` and its test with `node --test scripts/check-guard-live-reads.test.mjs`.
The exit status is 0 whatever it finds, and 2 when the scan cannot run, as when the configuration or the guard's
list cannot be read. Unlike check-guard-shape it does not skip the mutant side of Stryker's `stryMutAct_*()`
conditionals, so a spec built on it must strip them first, or stay out of the Stryker run through
`testPathIgnorePatterns`.

## check-guard-shape

Reports the shapes that let a plant on a shared prototype, or a replaced global, change what the library's prototype
guard does when it checks. In the functions that run at check time (the configured `entries`, default each guard
module's exported functions, and the functions they reach by name in the listed modules) it lists every member call, every global
read by name, and every iteration that is not an indexed loop.
Over the whole guard it lists a key count that does not cover both string and symbol keys, and a
`$$jest-protect-from-deletion` exemption made by the key's text or with no read of `enumerable`. Code Stryker
instrumented is read as the original. Beyond the entries, a function that only a property, a namespace import or a
module not listed in `guard` reaches is not read, so nothing it looks up is listed; a member call that reaches it
is. The script's header and its test list the exact rules and limits.

The configuration is `scripts/guard-shape.json` (or the path given as the first argument): `guard`, the guard module
or an array of modules judged as one guard, and `entries`, optional. An entry that is no function of a guard module is
reported as stale. The script reports and exits 0, or 2 when the scan cannot run; `src/check-guard-shape.spec.ts` is
the gate, failing while the report lists anything. It needs `typescript` and a jest that matches `src/**/*.spec.ts`.
Run the test with `node --test scripts/check-guard-shape.test.mjs`. Add the spec to `testPathIgnorePatterns` in the
Jest configuration Stryker runs, since it judges no mutant, and list it in `scripts/mutation-inventory.exempt.json`
(see [Exempt entries](#exempt-entries)). Do both in the same pull request that introduces the spec, and do the same
for any spec that reads the text of `src/**/*.ts` and counts what it finds: Stryker's sandbox holds instrumented
copies of the sources, so such a count is taken over the instrumented text and fails the dry run before a mutant is
judged. This script reads such a copy as the original, because it skips the mutant side of each `stryMutAct_*()`
conditional.

## check-double-assertions

Fails when a tracked `src/` or `test/` TypeScript file holds an `x as unknown as T` that is not on a baseline
that can only shrink (`scripts/double-assertion-baseline.json`, written with `--write-baseline`). Its spec runs
the script against throwaway git repositories under the library's own jest, so it needs `typescript` and a jest
that matches `src/**/*.spec.ts`. Wire it as `"check:double-assertions": "node scripts/check-double-assertions.mjs"`
and run it in the CI job that runs the other `check:*` scripts, with `--base origin/<default branch>` on pull requests.
With `--base`, a revision without the baseline file counts as an empty baseline, so the change that introduces the file
may list no entry. To adopt the gate over sites that already exist, fix them first, or merge the baseline with the gate
wired without `--base` and add `--base` in a later change.

## check-file-length

Fails when a tracked source file is longer than 800 lines, unless it is on a baseline that can only shrink
(`scripts/file-length-baseline.json`, `{ "files": { "<path>": <length> } }`). The same file may list
`"generated": ["src/server/openapi/generated/"]`: directory prefixes ending in `generated/` whose files are not
counted. With `--base <ref>` an entry the base revision did not have, or a raised one, fails; a revision without the
file counts as an empty baseline, so the change that introduces the file may list no entry. Wire it as
`"check:file-length": "node scripts/check-file-length.mjs"` and run it in the CI job that runs the other `check:*`
scripts, with `--base` on a pull request.

When recopying over a script that names its generated directories itself (a `GENERATED_OUTPUT` list or a `GENERATED`
pattern), first list each directory in the baseline's `generated`: the template exempts nothing else.

## check-function-length

Fails when a function, a method or a test body in a tracked `src/` or `test/` TypeScript file spans more than 50
lines and is not on a baseline that can only shrink (`scripts/function-length-baseline.json`, written with
`--write-baseline`). A setup or teardown hook (`beforeEach`, `afterEach`, `beforeAll`, `afterAll`) is measured like
a test body; only the callback of a `describe`-style grouping is a container. Same-named offenders are numbered
in document order and a function within the limit is not counted, so adding a small function never renames an entry,
while an offender that drops to the limit renumbers the same-named offenders after it. Wire it as
`"check:function-length": "node scripts/check-function-length.mjs"`, with `--base origin/<default branch>` on pull requests.
With `--base`, a revision without the baseline file counts as an empty baseline, so the change that introduces the file may list no entry.

`--scripts` adds the tracked `.ts`, `.tsx`, `.mjs`, `.cjs` and `.js` files under `scripts/` to what the gate reads, for the check,
for `--write-baseline` and for `--base`; the script is the same file in every repository, and the repository's `package.json` line
says whether it applies (`"check:function-length": "node scripts/check-function-length.mjs --scripts"`). Without the flag nothing
under `scripts/` is read, and a baseline that names a `scripts/` entry fails. A repository turns the flag on only with nothing over
the limit in `scripts/`: `--base` refuses a baseline entry the base revision did not have, so the change that turns it on cannot
list a long script function, and the functions are split first. A repository whose `AGENTS.md` does not cover `scripts/` leaves it off.

## mutate-const-tables

A development tool, not a gate: it mutates the entries of the `as const` tables in a library's source one at a time (it
removes the entry, and adds one to a plain integer) and runs the library's test command against each mutant, then lists
the mutants no test noticed. A table entry that can be dropped or drifted with every test green is a case the suite does
not pin. It reads the tracked source files through `git ls-files`, restores each file after its run (also on SIGINT or
SIGTERM) and exits 0 when every mutant was killed, 1 when one survived, crashed without a test summary, failed to load or
timed out, and 2 when the run could not be completed: a usage error, a file listing that fails, an `--only` that matches
no table, a command that fails on an unmutated file, a file edited before its turn, or SIGINT or SIGTERM. The success line carries the counts. Each library
names its own command and wiring; the script's header holds the options.

Each run of the library's test command is limited to 300 s, set with `CONST_TABLES_TIMEOUT_MS`; a run that outlives it
has its process group killed and is listed as `TIMEOUT`, which is not a kill. `--forceExit` is added only to a command
that runs jest. This limit is not the 30 s of `CHILD_LIMITS` above, because the child here is the library's own test suite;
`OWN_LIMIT` in `template-child-limits.test.mjs` registers that one call.

The template ships the script and its own test (`scripts/mutate-const-tables.test.mjs`), which `pnpm lint` runs. The spec
that pins the script from inside the library's Jest suite (`src/mutate-const-tables.spec.ts`, or the library's own
tooling directory) is **not** a template: each library keeps its own, because its header convention and its cases differ,
and the family check does not compare it. It runs the script as a child process and imports nothing from `src/`, so it
takes an exempt entry (see the table at the end).

## check-mutation-directives

Fails when a comment in a production source under `src/` that opens a Stryker directive is one Stryker cannot parse,
names a mutator the installed Stryker does not have, or disables without a reason on its line: a directive that is
wrong either silences nothing or reaches the report without its justification. The script and its test hold which
files and comment forms it reads. A `// webpackIgnore:` or `// webpackChunkName:` line right under a directive is read
as the rest of its reason and fails the check; write it as a block comment, or move it. It needs
`@stryker-mutator/core` and `typescript` installed and has no baseline. Wire it as
`"check:mutants": "node scripts/check-mutation-directives.mjs"`, run it in the CI job that runs the other `check:*`
scripts, and run its test with `node --test scripts/check-mutation-directives.test.mjs`.

## git-env-isolation

Fails when a tracked test file that starts git changes the index (its flags included), `HEAD`, refs or configuration
of the repository `GIT_DIR` names. Git exports `GIT_DIR` and `GIT_INDEX_FILE` to a hook, so a test that makes a
throwaway repository and inherits them commits into the repository being committed to instead. The test selects every
other tracked `*.test.mjs`, `*.spec.ts` and `*.e2e-spec.ts` whose text holds a literal `spawn`, `exec` or `execFile`
call (or its `Sync` form) of `git`, runs each one with both variables naming a scratch repository, and requires that
repository unchanged in those and the run green. A `.mjs` file runs under `node --test`, and a spec by path under the
library's jest; [the test](git-env-isolation/git-env-isolation.test.mjs) holds which Jest configuration a spec runs
with. It has no baseline and no exemption, and fails when it selects nothing. It does not see git started through a
wrapper, a script or another file. A test that only reads through git can fail too when it inherits the variables,
because it reads the scratch repository. Fix either kind by passing its git children an environment without the `GIT_`
variables.

Plain Node with no dependencies of its own. It must run in `pnpm lint`, the script the shared CI runs:
`node --test scripts/git-env-isolation.test.mjs` as a part of it joined by `&&`, directly or through
`pnpm <script>`. The family check reports an adopter whose lint it cannot see running the file; `lintRuns` in
[`check-family.mjs`](../scripts/script-family/check-family.mjs) holds the command forms it reads.

## check-suppressions-baseline

Fails when `eslint-suppressions.json` (ESLint's bulk suppressions) holds a count above the base revision's, or an
entry the base does not have: ESLint fails on what a change adds, but nothing stops the file from being
regenerated with `--suppress-rule` after a new violation, which turns that violation into inherited debt. Plain Node
with no dependencies; its test is a `node:test` file that builds throwaway git repositories. Wire it as
`"check:suppressions": "node scripts/check-suppressions-baseline.mjs"` and run it in the CI job that runs the other
`check:*` scripts with `--base origin/<default branch>` on pull requests, and the test with
`node --test scripts/check-suppressions-baseline.test.mjs`. With `--base`, a revision without the file counts as an
empty baseline, so the change that introduces the file may list no suppression. To adopt the gate over suppressions
that already exist, remove them first, or merge the file with the gate wired without `--base` and add `--base` in a
later change. A library copies the template byte for byte.

## extract-release-notes

Writes the notes of one version to standard output, taken from the changelog: the lines under the heading that opens
with `## [<version>]`, up to the next line that opens with `## [`. The `npm-release` workflow template runs it before
the pack step and writes the output to a file, so the GitHub Release body is the section reviewed in the release pull
request and nothing inside the changelog reaches a shell. The version is matched as a literal (`1.2.1` does not open
`1.2.14`, a dot matches only a dot) and only a heading's first bracket names its version. A version with no non-empty
section, or a changelog that cannot be read, stops the release before anything reaches the registry, and the error
never names the version, which comes from a tag name. Plain Node with no dependencies. Run it as
`node scripts/extract-release-notes.mjs "${GITHUB_REF_NAME#v}" > "$RUNNER_TEMP/package/release-notes.md"`.

## check-test-comments

Fails when a test call (`it`, `test`, with `.only`, `.skip`, `.todo`, `.concurrent`, `.failing` or `.each`) in a tracked
`src/` or `test/` spec has no comment directly above it, or only an empty comment or a tool directive, unless its file
is on a baseline that can only shrink (`scripts/test-comment-baseline.json`, written with `--write-baseline`). The
script needs `typescript`. Wire it as
`"check:test-comments": "node scripts/check-test-comments.mjs"` and run it in the CI job that runs the other `check:*`
scripts, with `--base origin/<default branch>` on pull requests, and the test with
`node --test scripts/check-test-comments.test.mjs`. Not handled, on purpose: `xit`/`fit`, a test call wrapped in
`await`, `void` or parentheses, a locally shadowed `it`, and whether the comment states a scenario and a rule. With
`--base`, a revision without the baseline file counts as an empty baseline, so the change that introduces the file may
list no entry. To adopt the gate over uncommented tests, comment them first, or merge the baseline with the gate wired
without `--base` and add `--base` in a later change.

## check-trufflehog-version

Fails when a step that uses `trufflesecurity/trufflehog` does not set `with.version` to the release named in the
`# vX.Y.Z` comment of its pin. The action runs the scanner image tagged by that input, which defaults to `latest`, so
the commit pin alone does not fix the binary, and a Dependabot SHA bump moves the comment and leaves the input as it
was. The script and its test hold which files and step shapes it reads; a repository with no such step fails. Wire it
as `"check:trufflehog-version": "node scripts/check-trufflehog-version.mjs"`, run it in the CI job that runs the other
`check:*` scripts, and run its test with `node --test scripts/check-trufflehog-version.test.mjs`. Only
a library that uses the action takes it.

## commitlint-no-ai-attribution

A commitlint plugin with one rule, `no-ai-attribution`, that refuses a commit message naming an AI tool as its author or its
reviewer at commit time. Copy it to
`scripts/commitlint-no-ai-attribution.cjs` and wire it in the commitlint configuration:
`plugins: [require('./scripts/commitlint-no-ai-attribution.cjs')]` and `rules: { 'no-ai-attribution': [2, 'always'] }`. A repository
on the narrow profile uses `require('./scripts/commitlint-no-ai-attribution.cjs').build('narrow')` in `plugins` instead. The
patterns are embedded in the file, so a change to them reaches an adopter only when it re-copies the file.
In an ESM or flat configuration, `import plugin, { build } from './scripts/commitlint-no-ai-attribution.cjs'` gives the same plugin and
`build`. The rule reads the header, body and footer commitlint gives it, and the raw text up to the scissors line when it gives none. A line starting with `#` given with `git commit -m` or `-F` stays in the commit, but the local hook does not read it; the pull-request job and the organisation ruleset read every line and refuse it. The rule has an
`always` form only; any other form throws. commitlint keeps only one inline plugin object, so merge the `rules` maps of any other inline plugin into one.
A `.cjs` file under ESLint's `strictTypeChecked` needs the `module` and `require` globals declared and `@typescript-eslint/no-require-imports` off for `**/*.cjs`.

## no-ai-attribution-caller

The caller of the shared `no-ai-attribution` workflow, copied to `.github/workflows/no-ai-attribution.yml`. It lives in its own file
because an edit of a pull request's title or body must run the job again. It is a workflow, not a script, and ships no spec. It declares `permissions: {}` at the top of the file, so a job gets only what it asks for itself.

## published-surface-links

The link check of a library's published-surface gate, as a module of its own that exports exactly
`checkLinks({ readme, root, fail })` and uses Node built-ins only. It checks every link of the README: anchors
against its headings (fenced code ignored), relative paths against the repository (confined to `root`), and
external URLs over the network. A non-https, loopback, private or IP-literal target, a name that resolves to a
private address, and a redirect into one fail without being requested. HTTP 404, 410, 403 and 401 fail. A 5xx, a 429
that survives the GET retry, and a transport error are notes, never failures: the gate guards `prepublishOnly`, and
someone else's outage must not block a release. An npmjs.com package page is asked of the registry, where a 404 is a
note until the first publish.

To adopt: copy `published-surface-links.mjs` to `scripts/` byte for byte, delete the embedded link-check block
(from `/** Slug a Markdown heading` to the end of `checkLinks`) from `scripts/check-published-surface.mjs`, add
`import { checkLinks } from './published-surface-links.mjs'`, and keep calling it as the script did, now with the
context: `await checkLinks({ readme, root, fail })`. Remove imports the script no longer uses (`lookup`, `existsSync`,
`resolve`, `sep`), then add the library to `script-adopters.txt`. A library that checks more than the README (several
documents, links into other pages) does not fit this signature and keeps its own check until the template grows one.

The link-gate family check (`link-gate-family.yml`) measures a library that keeps this module by running it, in module
form, against the cases of the matrix with `fetch` and DNS stubbed.

## check-spec-headers

Fails when a tracked spec does not open with a `/** */` block comment that says what it tests in at least a few
words and names its layer (`@layer <layer>` opening its own line, or `Layer: <layer>.`), unless the spec is on a
baseline that can only shrink (`scripts/spec-header-baseline.json`). A shebang line ahead of the comment is skipped.
It is plain Node with no dependencies; the spec needs a jest that matches `src/**/*.spec.ts`. Wire it as
`"check:spec-headers": "node scripts/check-spec-headers.mjs"`. With `--base`, a revision without the baseline file counts as an empty baseline, so the change that introduces the file may list no entry.

## stryker-scope

A jest spec that pins the mutation-testing scope to the code that ships. The shipped source is the closure of the
relative imports of the package entries in `tsup.config.ts`; every file in it must be selected by `mutate` in
`stryker.config.json` or be listed, with a reason, in the library's data file. It copies to `src/stryker-scope.spec.ts`
and needs `typescript`, a jest that matches `src/**/*.spec.ts`, a `tsup.config.ts` whose entries are written
`entry: { 'name': 'path' }`, and a `stryker.config.json` with a `mutate` array.

`EXPECTED.shipped` is exact, so a change that adds a file to the closure or removes one updates it in the same change.

The spec holds the engine and every generic check. What differs between libraries lives in a sibling file,
`src/stryker-scope.data.ts`, which the library owns and the family check does not compare (it is not in
`template.json`). The spec imports these exports from `./stryker-scope.data`:

| Export          | Type                                                                          | Meaning                                                                                                             |
| --------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `EXCLUSIONS`    | `readonly Exclusion[]`                                                        | Every shipped file `mutate` leaves out: `{ kind, reason, files, ownedBy? }`, `files` being paths or `*` / `**` globs |
| `EXPECTED`      | `{ entries: number; includes: readonly string[]; shipped: number }`           | Entry count, files that must be in the closure, and the exact number of files in it                                 |
| `SHIPPED_DATA`  | `readonly { path: string; tsupNeedle: string }[]`                             | Non-TypeScript files the build copies; `[]` when none                                                               |
| `E2E_OWNED`     | `{ suites: readonly string[]; subpath: string } \| null`                      | Suites (repository-relative paths) that must mention `subpath`; `null` when no exclusion is `e2e-owned`             |

**Where the types live.** `Exclusion` and `ExclusionKind` are declared in `src/stryker-scope.types.ts`, the second file
of the template, and the data file brings them in with `import type { Exclusion } from './stryker-scope.types'`. That
keeps one declaration, so the union of kinds cannot drift between libraries, and keeps the spec, with its Jest globals,
out of the TypeScript build. The spec re-exports both types, so a data file that still imports them from the spec
compiles under Jest.

Kinds, each checked against the files it covers:

- `barrel`: re-exports only (a leading `'use client'` is allowed).
- `types`: the compiler emits no statement for the file.
- `constants`: no logic (an optional `ownedBy` names the package
  script and the file that judge the table instead of Stryker, and both must exist).
- `const-table`: only type declarations and exported `as const` literals.
- `e2e-owned`: judged by an end-to-end suite; `E2E_OWNED` must name suites that mention the subpath.

Notes. The self-tests of the constants and const-table detectors run in every library, because the detectors are part
of the byte-identical file; they are cheap and need no library data. A library that gains a kind it did not use before
(for example its first `const-table`) needs only a data edit.

To adopt: copy `stryker-scope.spec.ts` and `stryker-scope.types.ts` to `src/`, write `src/stryker-scope.data.ts` from the library's current
exclusions, delete the old spec, run `jest src/stryker-scope.spec.ts`, and add the library to `script-adopters.txt` here.
A library whose `mutate` selects `src/**/*.ts` adds `!src/stryker-scope.data.ts` and `!src/stryker-scope.types.ts`,
which are not shipped and are not specs.
Every pair of an `entry: { ... }` object in `tsup.config.ts` counts, with a quoted or a bare key.

## Specs run here too

Every spec a template carries runs in this repository under Jest, in a layout built from its `template.json`
(`../scripts/template-specs/run.mjs`). If a spec reads a file the adopter owns, add that
file under `../../template-specs/fixtures/<template>/` at its repository path; a fixture cannot replace a template file.

A template's tests, Jest or `node:test`, also run here with the variables a git hook exports pointed at another
repository, which they must leave unchanged. `git-env-isolation` reads the repository it sits in, so
[its harness](../scripts/git-env-isolation/git-env-isolation.test.mjs) lays one out around it instead. A test that runs git strips every `GIT_` variable first; under Jest
it passes the stripped environment to each child, since deleting from `process.env` there does not reach them.

## Exempt entries

One entry per spec, `{ "file": "<spec>", "reason": "<line>" }`, in `scripts/mutation-inventory.exempt.json`. The family check
reads the `file` of each entry; the reason is the line below.

| Template | Spec files | Reason |
| --- | --- | --- |
| `check-api-surface` | `src/check-api-surface.spec.ts` | Runs `scripts/check-api-surface.mjs` as a child process and imports nothing from `src/`, so it judges no mutant. |
| `check-abort-on-error` | none | Its test is `scripts/check-abort-on-error.test.mjs`, not a `src/` spec, so the mutation inventory does not list it. |
| `check-descriptor-literals` | `src/check-descriptor-literals.spec.ts` | Runs `scripts/check-descriptor-literals.mjs` as a child process and imports nothing from `src/`, so it judges no mutant. |
| `check-dist-fresh` | none | Its test is `scripts/check-dist-fresh.test.mjs`, not a `src/` spec, so the mutation inventory does not list it. |
| `check-double-assertions` | `src/check-double-assertions.spec.ts` | Runs `scripts/check-double-assertions.mjs` as a child process and imports nothing from `src/`, so it judges no mutant. |
| `check-mutation-directives` | none | Its test is `scripts/check-mutation-directives.test.mjs`, not a `src/` spec, so the mutation inventory does not list it. |
| `mutate-const-tables` | `src/mutate-const-tables.spec.ts` | Runs `scripts/mutate-const-tables.mjs` as a child process and imports nothing from `src/`, so it judges no mutant. |
| `git-env-isolation` | none | Its test is `scripts/git-env-isolation.test.mjs`, not a `src/` spec, so the mutation inventory does not list it. |
| `check-guard-shape` | `src/check-guard-shape.spec.ts` | Runs `scripts/check-guard-shape.mjs` as a child process and imports nothing from `src/`, so it judges no mutant. |
| `check-file-length` | `src/check-file-length.spec.ts` | Runs `scripts/check-file-length.mjs` as a child process and imports nothing from `src/`, so it judges no mutant. |
| `check-function-length` | `src/check-function-length.spec.ts`, `src/check-function-length.baseline.spec.ts`, `src/check-function-length.key.spec.ts` | Runs `scripts/check-function-length.mjs` (or `scripts/function-length-key.mjs`) as a child process and imports nothing from `src/`, so it judges no mutant. |
| `check-spec-headers` | `src/check-spec-headers.spec.ts` | Runs `scripts/check-spec-headers.mjs` as a child process and imports nothing from `src/`, so it judges no mutant. |
| `stryker-scope` | `src/stryker-scope.spec.ts` | Reads the repository's tsup and Stryker configuration and its source closure as files and imports nothing it mutates, so it judges no mutant. |
| `check-suppressions-baseline` | none | Its test is `scripts/check-suppressions-baseline.test.mjs`, not a `src/` spec, so the mutation inventory does not list it. |
| `extract-release-notes` | none | Its test is `extract-release-notes.test.mjs`, not a `src/` spec, so the mutation inventory does not list it. |
| `check-test-comments` | none | Its test is `scripts/check-test-comments.test.mjs`, not a `src/` spec, so the mutation inventory does not list it. |
| `commitlint-no-ai-attribution` | none | It ships a plugin and no spec, so the mutation inventory lists nothing for it. |
| `no-ai-attribution-caller` | none | It ships a workflow and no spec, so the mutation inventory lists nothing for it. |

## Local variants

A repository that keeps its own version of a template is not listed in `script-adopters.txt` for it, so the family check does not compare it. Each is recorded here with the reason:

| Repository | Template | Why it differs |
| --- | --- | --- |
| `bymaxone/nest-logger` | `check-spec-headers` | its `scripts/check-spec-headers.mjs` enforces a `LAYERS` whitelist that includes `tests`, which the template dropped |
| `bymaxone/nest-subscription` | `check-spec-headers` | its `scripts/check-spec-headers.mjs` enforces a fixed `LAYERS` whitelist and also reads `*.test.ts`; it walks `src/` and `test/` from disk, takes the root as its only argument, and has no baseline, `--base`, minimum word count or shebang skip |
| `bymaxone/nest-cache` | `check-spec-headers` | its `scripts/check-spec-headers.mjs` enforces a `LAYERS` whitelist of the package's own layers; it walks `src/` and has no baseline |
| `bymaxone/nest-telemetry` | `check-spec-headers` | its `scripts/check-spec-headers.mjs` enforces a `LAYERS` whitelist of the package's own layers, walks `src/` and `test/`, fails when it finds no spec and has no baseline |
| `bymaxone/nest-ai-tokens` | `check-spec-headers` | its `scripts/check-spec-headers.mjs` enforces a `LAYERS` whitelist of the package's own layers; it has no shebang skip or minimum word count and does not read `*.tsx` specs |
| `bymaxone/nest-auth` | `npm-release` (workflow template) | its `release.yml` splits the release gates into parallel jobs that `publish` needs, where the template runs one serial `pnpm prepublishOnly` step in a single job. The serial chain takes most of the template's job limit, which is lasting for this package; a library whose chain takes a fraction of it keeps the template's single job, and the template does not change. Its own `release.yml` and `scripts/check-release-workflow.test.mjs` say how the split differs and what holds it. A later change to the template does not reach this file by itself: carry it by hand, starting from the template's `publish` job (its permissions, environment and steps), the single pack with its sha256 output, the `harden-runner` pin and the workflow-level `GH_TELEMETRY`. |

A variant of the `npm-release` workflow template stays in the release family check: it is listed in `release-adopters.txt` when it carries the template's forward-only step, and in `release-adopters-own-shape.txt` when it cannot.

