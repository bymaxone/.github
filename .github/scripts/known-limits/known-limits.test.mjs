// Holds limits `.github/script-templates/README.md` states for its gates to what each script does.
// Layer: CI tooling. Each case lays out a throwaway directory around a copy of the script. When a script
// no longer has a limit, change the README sentence together with the case.
//
// Each blind spot sits next to a control the gate does report, so a scan that read nothing cannot pass.
// Some of the scripts read the TypeScript syntax tree: the repo-guards workflow fetches `typescript` before this runs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const TEMPLATES = fileURLToPath(new URL('../../script-templates/', import.meta.url));
const TYPESCRIPT = dirname(createRequire(import.meta.url).resolve('typescript/package.json'));

/** Stand-ins for the Stryker packages the directive gate reads its mutator names from. */
const STRYKER = {
  'node_modules/@stryker-mutator/core/index.js': '',
  'node_modules/@stryker-mutator/instrumenter/index.js': '',
  'node_modules/@stryker-mutator/instrumenter/mutators/index.js': "export const allMutators = [{ name: 'StringLiteral' }]\n"
};

/** The environment without `GIT_*`, which a hook exports and which would point git at the real repository. */
const ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));

function write(root, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/** A throwaway directory holding `scripts/` of one template and `files`, removed after `body`. */
function withLibrary(gate, files, body) {
  const root = mkdtempSync(join(tmpdir(), 'known-limit-'));
  try {
    mkdirSync(join(root, 'node_modules'));
    symlinkSync(TYPESCRIPT, join(root, 'node_modules', 'typescript'));
    cpSync(join(TEMPLATES, gate), join(root, 'scripts'), { recursive: true });
    write(root, files);
    return body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function run(root, gate, args = []) {
  const result = spawnSync(process.execPath, [join(root, 'scripts', `${gate}.mjs`), ...args], {
    cwd: root,
    env: ENV,
    encoding: 'utf8',
    timeout: 60_000
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/** The findings a report-only gate prints under `--json`, over `files`. */
function findings(gate, files, args = []) {
  return withLibrary(gate, files, (root) => {
    const { status, output } = run(root, gate, [...args, '--json']);
    assert.equal(status, 0, output);
    return JSON.parse(output).findings;
  });
}

test('check-mutation-directives reads a webpack magic comment under a directive as the rest of its reason', () => {
  const verdict = (below) =>
    withLibrary(
      'check-mutation-directives',
      { ...STRYKER, 'src/a.ts': `// Stryker disable next-line StringLiteral: only a log label\n${below}\nexport const a = 'a'\n` },
      (root) => run(root, 'check-mutation-directives')
    );
  // Controls: another tool's directive is left alone, and so is the block comment the README suggests.
  assert.equal(verdict('// eslint-disable-next-line no-console').status, 0);
  assert.equal(verdict('/* webpackIgnore: true */').status, 0);
  for (const comment of ['// webpackIgnore: true', '// webpackChunkName: "a"']) {
    const { status, output } = verdict(comment);
    assert.equal(status, 1, output);
    assert.match(output, /src\/a\.ts/);
  }
});

test('check-builtin-calls does not see a call through an alias, a destructured binding or a computed key', () => {
  const listed = (text) =>
    withLibrary('check-builtin-calls', { 'src/a.ts': text }, (root) => run(root, 'check-builtin-calls').output);
  assert.match(listed('export const a = (o: object) => Object.keys(o)\n'), /src\/a\.ts:1 static Object\.keys/);
  const hidden = [
    'const keys = Object.keys\nexport const a = (o: object) => keys(o)\n',
    'const { entries } = Object\nexport const a = (o: object) => entries(o)\n',
    "export const a = (o: object, n: 'values') => Object[n](o)\n"
  ];
  for (const text of hidden) assert.match(listed(text), /0 unlisted call\(s\) of 0 built-in call\(s\)/, text);
});

test('check-descriptor-read does not follow a descriptor out of the const or let that took it', () => {
  const reads = (text) => findings('check-descriptor-read', { 'src/a.ts': text }).length;
  const call = "Object.getOwnPropertyDescriptor(o, 'x')";
  assert.equal(reads(`export function a(o: object) { const d = ${call}; return d?.value }\n`), 1);
  const hidden = {
    parameter: `const read = (d?: PropertyDescriptor) => d?.value\nexport function a(o: object) { const d = ${call}; return read(d) }\n`,
    property: `export function a(o: object) { const h = { d: ${call} }; return h.d?.value }\n`,
    returned: `const take = (o: object) => ${call}\nexport function a(o: object) { const d = take(o); return d?.value }\n`,
    assigned: `export function a(o: object) { let d; d = ${call}; return d?.value }\n`,
    computed: `export function a(o: object, k: 'value') { const d = ${call}; return d?.[k] }\n`,
    plural: 'export function a(o: object) { const d = Object.getOwnPropertyDescriptors(o); return d.x?.value }\n',
    testedAfter: `export function a(o: object) { const d = ${call}; const v = d?.value; Object.hasOwn(d!, 'value'); return v }\n`
  };
  for (const [form, text] of Object.entries(hidden)) assert.equal(reads(text), 0, form);
});

test('check-guard-shape does not read a function reached by anything but its name or a named import', () => {
  const config = { 'scripts/guard-shape.json': JSON.stringify({ guard: ['src/guard.ts', 'src/other.ts'], entries: ['check'] }) };
  const report = (guard) =>
    findings('check-guard-shape', {
      ...config,
      'src/guard.ts': guard,
      'src/other.ts': 'export function helper() { return Object.keys({}) }\n',
      'src/unlisted.ts': 'export function outside() { return Object.keys({}) }\n'
    })
      .filter(({ rule }) => rule !== 'key-count')
      .map(({ path, rule, detail }) => `${path} ${rule} ${detail}`);
  const inHelper = (lines) => lines.some((line) => line.startsWith('src/other.ts'));

  assert.ok(inHelper(report("import { helper } from './other'\nexport function check() { return helper() }\n")));
  assert.deepEqual(report("import * as ns from './other'\nexport function check() { return ns.helper() }\n"), [
    'src/guard.ts member-call ns.helper'
  ]);
  assert.deepEqual(
    report("import { helper } from './other'\nconst table = { run: helper }\nexport function check() { return table.run() }\n"),
    ['src/guard.ts member-call table.run']
  );
  assert.deepEqual(report("import { outside } from './unlisted'\nexport function check() { return outside() }\n"), []);
});

test('check-prototype-restore does not see a plant made by a spy, setPrototypeOf, __proto__ or another name', () => {
  const plants = (body) => findings('check-prototype-restore', { 'test/a.spec.ts': `it('a', () => { ${body} })\n` }).length;
  assert.equal(plants('Object.prototype.polluted = 1'), 1);
  const hidden = [
    "jest.spyOn(Array.prototype, 'map')",
    "vi.stubGlobal('Array', {})",
    'Object.setPrototypeOf(Array.prototype, { x: 1 })',
    '({}).__proto__.polluted = 1',
    '[Array.prototype.at] = [undefined]',
    'Foo.prototype = {}',
    'const p = Object.prototype; p.polluted = 1',
    'delete Array.prototype.at'
  ];
  for (const body of hidden) assert.equal(plants(body), 0, body);
});
