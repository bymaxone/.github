// Guards the specs shipped under script-templates: each opens with a block comment that carries the
// `@fileoverview` and `@layer` tags, so a library that copies one byte for byte passes its own
// check-spec-headers gate. Layer: CI tooling. Plain file reads, no child process.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const ROOT = new URL('../../script-templates/', import.meta.url).pathname;

/** Every `*.spec.ts` below the templates directory, as a path relative to it. */
function specs(dir = '') {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return specs(path);
    return entry.name.endsWith('.spec.ts') ? [path] : [];
  });
}

/** The first block comment of a file, or '' when the file does not open with one. */
function header(path) {
  const source = readFileSync(join(ROOT, path), 'utf8');
  const match = /^\s*\/\*\*[\s\S]*?\*\//.exec(source);
  return match === null ? '' : match[0];
}

// The tree holds the specs the test is about; an empty list would pass the next test for nothing.
test('the templates directory holds spec files to check', () => {
  assert.ok(specs().length >= 10, `found ${specs().length} template specs`);
});

// A header without both tags fails a recopying library's check-spec-headers gate on the copied file.
test('every template spec opens with a header that carries @fileoverview and @layer', () => {
  const missing = specs().flatMap((path) => {
    const text = header(path);
    const lacking = ['@fileoverview', '@layer'].filter((tag) => !new RegExp(`^\\s*\\*?\\s*${tag}\\b`, 'm').test(text));
    return lacking.length === 0 ? [] : [`${path}: no ${lacking.join(' or ')}`];
  });
  assert.deepEqual(missing, []);
});
