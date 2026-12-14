#!/usr/bin/env bash
# Proves the line-range split of the planner on a real Stryker run, on the fixture package at the
# repository root. Run from a clean checkout with dependencies installed (the fixture's workspace
# spec fails on any untracked root entry), with a writable work directory as the only argument.
#
#   1. Cold run -> baseline W0 -> a weighted plan that cuts a file -> real run of that plan -> W1:
#      the per-range mutant counts add up to the plan's count and to W0's, and W0 and W1 give every
#      mutant the same status.
#   2. W0 and W1, each restored as the incremental file, are read by Stryker on the unchanged tree
#      and reuse the same number of results, so the stamped key does not upset the loader.
#   3. The plan under an edited file: the file is still cut, from its current source, the control runs on
#      an unchanged file, and the split run gives every mutant the status an unsplit cold run gives.
#   4. The same report planned under a different Stryker config still cuts the file from its current
#      source; no file is shown to be measured by that config, so the plan says the control did not run.
set -euo pipefail
M=.github/scripts/mutation-shards
FILE=fixture/src/text.js

shards() { # <plan dir> <label> [shard count]: runs every shard of the plan, keeps its report
  local i
  # Each plan starts from nothing: a shard run reads the previous plan's incremental file otherwise.
  rm -rf reports
  mkdir -p reports
  for i in $(seq 1 "${3:-2}"); do
    node "$M/shard-config.mjs" --config stryker.config.json --plan "$1/plan.json" --index "$i" --concurrency 2 --out ".stryker-shard-$i.json"
    pnpm exec stryker run ".stryker-shard-$i.json" > "$work/$2-shard-$i.log" 2>&1
    cp "reports/stryker-shard-$i.json" "$work/$2-shard-$i.json"
  done
}

# <report>: leaves in REUSED how many results Stryker reuses from it on the unchanged tree. Fails when
# Stryker fails or its log has no "N of M mutant result(s) are reused" line, so an unreadable log can
# never read as a pass. Called as a command of its own, never inside a substitution.
reused() {
  mkdir -p reports
  cp "$1" reports/stryker-incremental.json
  if ! pnpm exec stryker run > "$work/reuse.log" 2>&1; then
    echo "stryker run failed; see $work/reuse.log" >&2
    return 1
  fi
  REUSED=$(sed 's/\x1b\[[0-9;]*m//g' "$work/reuse.log" | sed -nE 's/^.*[^0-9]([0-9]+) of [0-9]+ mutant result\(s\) are reused.*/\1/p' | tail -n 1)
  if [ -z "$REUSED" ]; then
    echo "no 'N of M mutant result(s) are reused' line in $work/reuse.log" >&2
    return 1
  fi
}

main() {
  work=${1:?usage: split-canary.sh <work dir>}
  mkdir -p "$work"
  echo "== cold plan, real shards, merge: baseline"
  node "$M/plan.mjs" --config stryker.config.json --shards 2 --out "$work/plan0"
  shards "$work/plan0" cold
  node "$M/merge.mjs" --plan "$work/plan0/plan.json" --config stryker.config.json --out "$work/W0.json" \
    --shards "$work/cold-shard-1.json" "$work/cold-shard-2.json"

  echo "== plan weighted by the baseline, run, merge"
  # The planner prefers each mutant's duration, and on a fixture this small the timings would decide
  # which file is cut. Tests run per mutant are the same on every runner.
  node -e 'const fs = require("node:fs"); const [from, to] = process.argv.slice(1); const r = JSON.parse(fs.readFileSync(from, "utf8")); for (const f of Object.values(r.files)) for (const m of f.mutants) delete m.duration; fs.writeFileSync(to, JSON.stringify(r));' "$work/W0.json" "$work/W0.untimed.json"
  node "$M/plan.mjs" --config stryker.config.json --shards 2 --weights "$work/W0.untimed.json" --out "$work/plan1" | tee "$work/plan1.txt"
  grep -q 'weight source: tests' "$work/plan1.txt"
  grep -q "$FILE is split into" "$work/plan1.txt"
  grep -q "Instrumentation control passed: .*$FILE" "$work/plan1.txt"
  shards "$work/plan1" split
  node "$M/merge.mjs" --plan "$work/plan1/plan.json" --config stryker.config.json --out "$work/W1.json" \
    --shards "$work/split-shard-1.json" "$work/split-shard-2.json"

  node - "$work" "$FILE" <<'JS'
  const fs = require('node:fs');
  const [work, file] = process.argv.slice(2);
  const read = (name) => JSON.parse(fs.readFileSync(`${work}/${name}`, 'utf8'));
  const plan = read('plan1/plan.json');
  const w0 = read('W0.json');
  const w1 = read('W1.json');
  const parts = [1, 2].map((i) => read(`split-shard-${i}.json`).files[file]?.mutants.length ?? 0);
  const sum = parts.reduce((a, b) => a + b, 0);
  console.log(`per-range counts ${parts.join(' + ')} = ${sum}; plan ${plan.splits[file].mutants}; baseline ${w0.files[file].mutants.length}; merged ${w1.files[file].mutants.length}`);
  if (parts.some((n) => n === 0)) throw new Error('a range ran no mutant of the split file');
  if (sum !== plan.splits[file].mutants || sum !== w0.files[file].mutants.length || sum !== w1.files[file].mutants.length) throw new Error('the per-range counts do not add up');
  const key = (m) => [m.location.start.line, m.location.start.column, m.location.end.line, m.location.end.column, m.mutatorName, m.replacement].join('|');
  const statuses = (report) => Object.fromEntries(Object.entries(report.files).flatMap(([f, data]) => data.mutants.map((m) => [`${f}|${key(m)}`, m.status])));
  const a = statuses(w0);
  const b = statuses(w1);
  const differing = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]);
  if (differing.length > 0) throw new Error(`the split run changed ${differing.length} mutant statuses, first: ${differing[0]}`);
  if (typeof w1.bymaxMutantSetFingerprint !== 'string' || w1.bymaxMutantSetFingerprint !== w0.bymaxMutantSetFingerprint) throw new Error('the merged report does not carry the baseline fingerprint');
  console.log(`${Object.keys(a).length} mutants, same status in both runs`);
JS

  echo "== Stryker reads the stamped reports"
  reused "$work/W0.json"
  base=$REUSED
  reused "$work/W1.json"
  split=$REUSED
  echo "results reused from the unsplit baseline: $base; from the split run's report: $split"
  [ "$base" -gt 0 ]
  [ "$base" = "$split" ]

  echo "== an edited file is still cut, and runs as it does unsplit"
  cp "$FILE" "$work/original.js"
  # The edit is undone however the script ends, so a local run leaves the tree as it found it.
  trap 'cp "$work/original.js" "$FILE"' EXIT
  # A function above every other one, so each mutant of the file moves and the count grows.
  node -e 'const fs = require("node:fs"); const f = process.argv[1]; fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("function initials", "function doubled(n) {\n  return n + n;\n}\n\nfunction initials"));' "$FILE"
  if cmp -s "$FILE" "$work/original.js"; then
    echo "the edit of $FILE changed nothing" >&2
    return 1
  fi
  node "$M/plan.mjs" --config stryker.config.json --shards 2 --weights "$work/W0.untimed.json" --out "$work/plan2" | tee "$work/plan2.txt"
  grep -q 'Instrumentation control passed' "$work/plan2.txt"
  grep -q "$FILE is split into .*weighted by mutant count" "$work/plan2.txt"
  shards "$work/plan2" edited
  node "$M/merge.mjs" --plan "$work/plan2/plan.json" --config stryker.config.json --out "$work/W2.json" \
    --shards "$work/edited-shard-1.json" "$work/edited-shard-2.json"
  node "$M/plan.mjs" --config stryker.config.json --shards 1 --out "$work/plan3"
  shards "$work/plan3" whole 1
  node - "$work" "$FILE" <<'JS'
  const fs = require('node:fs');
  const [work, file] = process.argv.slice(2);
  const read = (name) => JSON.parse(fs.readFileSync(`${work}/${name}`, 'utf8'));
  const key = (m) => [m.location.start.line, m.location.start.column, m.location.end.line, m.location.end.column, m.mutatorName, m.replacement].join('|');
  const statuses = (report) => Object.fromEntries(Object.entries(report.files).flatMap(([f, data]) => data.mutants.map((m) => [`${f}|${key(m)}`, m.status])));
  const split = statuses(read('W2.json'));
  const whole = statuses(read('whole-shard-1.json'));
  const differing = [...new Set([...Object.keys(split), ...Object.keys(whole)])].filter((k) => split[k] !== whole[k]);
  if (differing.length > 0) throw new Error(`the split run of the edited file differs in ${differing.length} mutants, first: ${differing[0]}`);
  const counted = read('plan2/plan.json').splits[file].mutants;
  const before = read('W0.json').files[file].mutants.length;
  const now = read('W2.json').files[file].mutants.length;
  console.log(`${file}: ${before} mutants before the edit, ${counted} instrumented, ${now} run`);
  if (counted !== now || now <= before) throw new Error('the instrumented count is not the count that ran');
JS
  cp "$work/original.js" "$FILE"

  echo "== a different Stryker config cuts from the current source, unchecked"
  node -e 'const c = require("./stryker.config.json"); c.mutator = { excludedMutations: ["StringLiteral"] }; require("node:fs").writeFileSync(process.argv[1], JSON.stringify(c));' "$work/other.stryker.json"
  node "$M/plan.mjs" --config "$work/other.stryker.json" --shards 2 --weights "$work/W0.untimed.json" --out "$work/plan4" | tee "$work/plan4.txt"
  grep -q 'Instrumentation control not run' "$work/plan4.txt"
  grep -q "$FILE is split into .*weighted by mutant count" "$work/plan4.txt"
  # An excluded mutation is still listed, as Ignored, so the count is the baseline's.
  node -e 'const [plan, report, file] = process.argv.slice(1); const got = require(plan).splits[file].mutants; const want = require(report).files[file].mutants.length; if (got !== want) throw new Error(got + " instrumented, " + want + " in the baseline");' "$work/plan4/plan.json" "$work/W1.json" "$FILE"
  echo "split canary passed"
}

# Sourced by a test, which calls `reused` alone.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main "$@"
fi
