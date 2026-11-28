// Guards the defaults a caller gets when it passes nothing: each gate below starts on, or at its
// strictest, so that a new caller cannot begin with it off by omission.
// Layer: CI tooling. The workflows are parsed by Ruby's Psych, as the other guards do.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const RUBY = "require 'yaml'; require 'json'; puts JSON.generate(YAML.safe_load($stdin.read, aliases: true))";
const read = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const inputsOf = (name) => {
  const doc = JSON.parse(execFileSync('ruby', ['-e', RUBY], { input: read(`.github/workflows/${name}`), encoding: 'utf8' }));
  return (doc.on ?? doc.true).workflow_call.inputs;
};

// [workflow, input, default, the README section that tabulates it]
const DEFAULTS = [
  ['security.yml', 'fail-on-severity', 'low', '### `security` inputs'],
  ['codeql.yml', 'languages', '["javascript-typescript","actions"]', '### 🔬 `codeql` inputs'],
  ['node-ci.yml', 'run-export-audit', true, '`node-ci` inputs'],
  ['node-lib-ci.yml', 'run-mutation', true, '`node-lib-ci` inputs'],
  ['rust-ci.yml', 'run-mutation', true, '`rust-ci` inputs'],
  ['peer-advisory-drift.yml', 'fail-on-drift', true, '`peer-advisory-drift` inputs'],
];

for (const [workflow, name, expected, heading] of DEFAULTS) {
  test(`${workflow}: ${name} defaults to ${expected}, and the README says so`, () => {
    assert.equal(inputsOf(workflow)[name].default, expected);
    const readme = read('README.md');
    const from = readme.indexOf(heading);
    assert.notEqual(from, -1, `README section ${heading}`);
    const next = readme.indexOf('\n### ', from + heading.length);
    const row = readme.slice(from, next === -1 ? undefined : next).split('\n').find((line) => line.startsWith(`| \`${name}\``));
    assert.ok(row, `README row for ${name}`);
    assert.equal(row.split('|')[2].trim(), `\`${expected}\``);
  });
}

test('the node-ci starter leaves the dependency review threshold to the default', () => {
  assert.doesNotMatch(read('.github/workflow-templates/node-ci.yml'), /fail-on-severity/);
});
