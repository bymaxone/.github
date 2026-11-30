/**
 * @file Checks that every file a library copies from a script template is already formatted the way the
 * libraries format their code.
 *
 * The libraries run `prettier --check .` in CI and Prettier again at commit, and an adopter copies each
 * template file byte for byte. A file that Prettier would rewrite fails the library's format check, and
 * when Prettier rewrites it at commit the copy no longer matches the template. Here rather than under
 * `.github/scripts` because it needs the Prettier this directory installs, at the version the libraries
 * resolve.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const TEMPLATES = join(ROOT, '.github/script-templates');
const PRETTIER = join(ROOT, 'template-specs/node_modules/prettier/bin/prettier.cjs');
// The libraries' shared `.prettierrc`. Every library carries these values.
const CONFIG = join(ROOT, 'template-specs/adopter.prettierrc.json');

/** The source of every file a template's `template.json` lists, relative to the repository root. */
function copiedFiles() {
  return readdirSync(TEMPLATES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const manifest = JSON.parse(readFileSync(join(TEMPLATES, entry.name, 'template.json'), 'utf8'));
      return manifest.files.map((file) => join('.github/script-templates', entry.name, file.source));
    });
}

test('every copied template file is already formatted under the libraries\' Prettier config', () => {
  const files = copiedFiles();
  assert.ok(files.length > 0, 'no template lists a file to copy');
  // --no-editorconfig: the result must not depend on an .editorconfig this repository happens to carry.
  const run = spawnSync(
    process.execPath,
    [PRETTIER, '--config', CONFIG, '--no-editorconfig', '--check', ...files],
    { cwd: ROOT, encoding: 'utf8' }
  );
  assert.equal(
    run.status,
    0,
    `Prettier would rewrite these files, so a library's format check fails on a byte copy. Run Prettier ` +
      `with --config template-specs/adopter.prettierrc.json --write on them:\n${run.stdout}${run.stderr}`
  );
});
