// Shared helpers for the sharded mutation run. Layer: CI tooling, loaded only by the sibling
// scripts in this directory; nothing here imports from the caller's code except through the
// two resolvers below, which read the caller's installed dependencies.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Parses `--name value` pairs; a name given more than once collects its values. */
export function parseArgs(argv, multi = []) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const name = arg.slice(2);
    if (multi.includes(name)) {
      args[name] = argv.slice(i + 1).filter((v) => !v.startsWith('--'));
      i += args[name].length;
    } else {
      args[name] = argv[i + 1];
      i += 1;
    }
  }
  return args;
}

export const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

/**
 * The caller's Stryker configuration as a plain object. JSON is parsed; a JS/MJS/CJS config is
 * imported and its default export (or module.exports) is used. A config that is a function, or
 * that holds one, cannot be written back out as JSON and is refused here rather than mangled.
 */
export async function loadStrykerConfig(path) {
  const abs = resolve(path);
  if (extname(abs) === '.json') return readJson(abs);
  const mod = await import(pathToFileURL(abs).href);
  const config = mod.default ?? mod;
  const plain = JSON.parse(JSON.stringify(config));
  if (JSON.stringify(plain) === undefined || typeof config === 'function') {
    throw new Error(`${path} does not export a plain object, so it cannot be sharded.`);
  }
  return plain;
}

/**
 * Resolves a package the way Stryker itself would see it: from the caller's workspace first, then
 * from beside `@stryker-mutator/core`, where pnpm keeps Stryker's own dependencies.
 */
export function resolveFromCaller(request, cwd = process.cwd()) {
  const fromWorkspace = createRequire(resolve(cwd, 'package.json'));
  try {
    return fromWorkspace.resolve(request);
  } catch {
    const core = fromWorkspace.resolve('@stryker-mutator/core');
    return createRequire(core).resolve(request, { paths: [dirname(core)] });
  }
}

/** Statuses whose mutants cost a test run. CompileError and Ignored are decided without one. */
export const TESTED = new Set(['Killed', 'Survived', 'Timeout', 'RuntimeError', 'NoCoverage']);

/** Fields of a Stryker config that a shard config overrides. The merged report restores them. */
export const SHARD_OVERRIDES = [
  'mutate',
  'incremental',
  'force',
  'incrementalFile',
  'reporters',
  'jsonReporter',
  'thresholds',
  'concurrency',
];

// A tracked file becomes one `mutate` entry, and Stryker reads each entry as a glob. Measured on
// Stryker 9.6.1: a backslash escape matches nothing, a `(` matches itself, a `]` outside a class
// matches itself, and a `[` matches itself only as the class `[[]`. So `[` is the one character
// rewritten, and only in the entry; the planned path stays literal because the report keys do.
// What cannot be made literal is refused: a list or glob character, and an extglob opener.
export const encodeMutateEntry = (file) => file.replaceAll('[', '[[]');
export const holdsUnsafeGlob = (file) => /[,*?{}!]|[@+]\(/.test(file);

/** The key a merged report carries its mutant-set fingerprint under. */
export const FINGERPRINT_KEY = 'bymaxMutantSetFingerprint';

const canonical = (value) =>
  JSON.stringify(value, (_key, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );

/**
 * What decides which mutants a run generates, as one hash: the caller's effective Stryker config
 * (mutate, mutator, excludes and every other option) and the version of each Stryker package the
 * caller installs. Two runs with the same hash produce the same mutant set from the same source;
 * a different hash, or none, means a report cannot be trusted to count a file's mutants today.
 * The hash is deliberately wide: a config change that cannot move the set only costs one unsplit run.
 */
export function mutantSetFingerprint(config, versions) {
  return createHash('sha256').update(canonical({ config, versions })).digest('hex');
}

/**
 * The installed version of every `@stryker-mutator/*` package the caller lists, read from the
 * package itself, or null when any of them cannot be read (no fingerprint can then be made).
 */
export function strykerVersions(cwd = process.cwd()) {
  const manifest = resolve(cwd, 'package.json');
  const listed = existsSync(manifest) ? readJson(manifest) : {};
  const names = new Set(['@stryker-mutator/core']);
  for (const group of [listed.dependencies, listed.devDependencies, listed.optionalDependencies]) {
    for (const name of Object.keys(group ?? {})) if (name.startsWith('@stryker-mutator/')) names.add(name);
  }
  const versions = {};
  for (const name of [...names].sort()) {
    try {
      let dir = dirname(resolveFromCaller(name, cwd));
      while (!(existsSync(resolve(dir, 'package.json')) && readJson(resolve(dir, 'package.json')).name === name)) {
        const up = dirname(dir);
        if (up === dir) throw new Error('no manifest');
        dir = up;
      }
      const { version } = readJson(resolve(dir, 'package.json'));
      if (typeof version !== 'string' || version === '') throw new Error('no version');
      versions[name] = version;
    } catch {
      // A package that is listed but cannot be read would let its upgrade go unseen.
      return null;
    }
  }
  return versions;
}
