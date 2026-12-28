// Guards the exits of the scripts that consuming repositories copy: no non-zero `process.exit()` after
// output that can outgrow a pipe.
// Layer: CI tooling. Reads the script templates and the actions' scripts as text; runs nothing.
//
// Why: a gate that wrote its problem list and then called `process.exit(1)` lost most of the list where
// stdout/stderr to a pipe is written asynchronously (macOS: 835 of 40002 lines reached a slow reader).
// Each gate's own late-read test catches that only where pipes are asynchronous, and the runners here
// are Linux, where Node writes pipes synchronously. This test holds on every platform: a non-zero exit
// is allowed only where it follows a single short line, and each such site is listed below with why.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';

const GITHUB = new URL('../../', import.meta.url).pathname;
const ROOTS = ['script-templates', 'actions'];

/** A usage error: one line naming the option, before exit 2. */
const USAGE = 'console.error(`${name} needs a value.`)';
const USAGE_REASON = 'a usage error prints one short line naming the option';

/**
 * The non-zero exits that are allowed, keyed by file and the line right before the exit. Each one
 * follows a single short line, which an empty pipe takes whole: measured, a 305-byte line followed by
 * `process.exit(1)` reached a reader that waited 1 s intact in 3 of 3 runs, while a 70000-byte write was
 * cut at 65536.
 */
const ALLOWED = [
  ['script-templates/check-descriptor-literals/check-descriptor-literals.mjs', USAGE, USAGE_REASON],
  ['script-templates/check-double-assertions/check-double-assertions.mjs', USAGE, USAGE_REASON],
  ['script-templates/check-file-length/check-file-length.mjs', USAGE, USAGE_REASON],
  ['script-templates/check-function-length/check-function-length.mjs', USAGE, USAGE_REASON],
  ['script-templates/check-spec-headers/check-spec-headers.mjs', USAGE, USAGE_REASON],
  ['script-templates/check-suppressions-baseline/check-suppressions-baseline.mjs', USAGE, USAGE_REASON],
  ['script-templates/check-test-comments/check-test-comments.mjs', USAGE, USAGE_REASON],
  [
    'script-templates/check-descriptor-literals/check-descriptor-literals.mjs',
    "console.error('✖ No tracked source file under src/, so nothing was checked.')",
    'one fixed line when there is nothing to check'
  ],
  [
    'script-templates/extract-release-notes/extract-release-notes.mjs',
    "console.error('Usage: node scripts/extract-release-notes.mjs <version> [changelog]')",
    'a usage error prints one short line before exit 2'
  ],
  [
    'script-templates/extract-release-notes/extract-release-notes.mjs',
    "console.error('The changelog has no non-empty section for this version.')",
    'one fixed line when the version has no notes, and nothing was written to standard output'
  ],
  [
    'script-templates/mutate-const-tables/mutate-const-tables.mjs',
    'process.stderr.write(INTERRUPTED)',
    'the signal handler ends the run at once after one fixed line (the INTERRUPTED constant) that is the same whether or not a file was mutated'
  ],
  [
    'script-templates/check-dist-fresh/check-dist-fresh.mjs',
    ';(status === 0 ? console.log : console.error)(status === 0 ? message : `✖ ${message}`)',
    'the gate prints exactly one message line, whatever its status'
  ]
];

/**
 * Every non-zero `process.exit(...)` in `text`, with the line before it.
 *
 * @param {string} text A script's source.
 * @returns {{ line: number, before: string, call: string }[]} One entry per exit whose argument is not 0.
 */
export function nonZeroExits(text) {
  const lines = text.split('\n');
  const exits = [];
  lines.forEach((line, index) => {
    for (const match of line.matchAll(/process\.exit\(([^)]*)\)/g)) {
      if (match[1].trim() === '0') continue;
      let previous = index - 1;
      while (previous >= 0 && lines[previous].trim() === '') previous -= 1;
      exits.push({ line: index + 1, before: previous >= 0 ? lines[previous].trim() : '', call: match[0] });
    }
  });
  return exits;
}

/** Every `.mjs` file under the given directory, recursively. */
function scripts(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : scripts(path);
    return entry.name.endsWith('.mjs') ? [path] : [];
  });
}

test('finds a non-zero exit after a list, and ignores exit 0', () => {
  const found = nonZeroExits(
    'for (const p of problems) console.error(p)\n\nprocess.exit(1)\nconsole.log("ok")\nprocess.exit(0)\n'
  );
  assert.deepEqual(found, [{ line: 3, before: 'for (const p of problems) console.error(p)', call: 'process.exit(1)' }]);
  assert.equal(nonZeroExits('process.exit(status)\n').length, 1);
});

test('every non-zero exit in a copied script follows one short line on the allowlist', () => {
  const used = new Set();
  const offenders = [];
  for (const root of ROOTS) {
    for (const path of scripts(join(GITHUB, root))) {
      const file = relative(GITHUB, path);
      for (const exit of nonZeroExits(readFileSync(path, 'utf8'))) {
        const index = ALLOWED.findIndex(([name, before]) => name === file && before === exit.before);
        if (index === -1) offenders.push(`${file}:${exit.line}: ${exit.call} after \`${exit.before}\``);
        else used.add(index);
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    'A non-zero process.exit() can cut output still being written to a pipe. Set process.exitCode and ' +
      'return instead, or, for an exit after one short line, add the site to ALLOWED with its reason.'
  );
  const stale = ALLOWED.filter((_, index) => !used.has(index)).map(([name, before]) => `${name}: ${before}`);
  assert.deepEqual(stale, [], 'An ALLOWED entry matches no exit any more; remove it.');
});
