// Compares each adopter's copy of a script template with the template, byte for byte.
// Layer: CI tooling for script-family-check.yml.
//
//   node check-family.mjs --list <file> --templates <dir> [--summary <file>]
//
// A template is a directory holding template.json, `{ "files": [{ "source", "target" }] }`: each source is
// the canonical file, each target is where an adopter keeps its copy. A file entry with `"inLint": true` is a test
// the adopter's `pnpm lint` must also run. The adopters are public repositories,
// so `gh api` with the job's own token is enough. Each file is read with `ref=<commit sha>`, resolved from
// the default branch first, so a green report names exactly what it read. Exit code 1 when a copy differs,
// is missing, cannot be read, or must run in `pnpm lint` and does not.
import { appendFileSync, readFileSync, existsSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from '../mutation-shards/lib.mjs';

const REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const NAME = /^[a-z0-9][a-z0-9-]*$/;
const SHA = /^[0-9a-f]{40}$/;
const TARGET = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

/**
 * `{ repo, template }` per line: `owner/name template`, `#` comments and blank lines ignored. A line may end in
 * `private`, which adds `private: true`: the job's token cannot read that repository.
 */
export function readList(text) {
  const entries = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const [repo, template, mark, extra] = line.split(/\s+/);
    if (!REPO.test(repo ?? '') || !NAME.test(template ?? '') || (mark !== undefined && mark !== 'private') || extra !== undefined) {
      throw new Error('A line of the adopter list is not `owner/name template`.');
    }
    entries.push(mark ? { repo, template, private: true } : { repo, template });
  }
  return entries;
}

/** The files a template lists, with their canonical text; throws on a manifest that is not well formed. */
export function readTemplate(dir, name) {
  const manifest = JSON.parse(readFileSync(join(dir, name, 'template.json'), 'utf8'));
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error(`${name}: template.json lists no files.`);
  }
  return manifest.files.map(({ source, target, inLint }) => {
    if (!TARGET.test(source ?? '') || !TARGET.test(target ?? '') || source.split('/').includes('..') || target.split('/').includes('..')) {
      throw new Error(`${name}: a file entry of template.json is not a plain relative path.`);
    }
    const file = { target, text: readFileSync(join(dir, name, source), 'utf8') };
    return inLint === true ? { ...file, inLint } : file;
  });
}

const gh = (args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });

const EXEMPT_PATH = 'scripts/mutation-inventory.exempt.json';

const JEST_CONFIG = 'jest.config.ts';
const TOKEN = /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`|\.\.\.|[A-Za-z_$][\w$]*|[\s\S]/g;

// What may follow a literal that is the whole of its expression; any other token continues or transforms it.
const ENDS = new Set([undefined, ';', 'const', 'export']);

/** The value of a quoted token, or null for a token that is not a plain string. */
function literal(token = '') {
  if (!/^(['"])[\s\S]*\1$/.test(token)) return null;
  const body = token.slice(1, -1);
  // Only an escaped backslash or quote is read; the pairs are taken left to right, so `\\.` is a backslash and a dot.
  return body.replace(/\\[\\'"]/g, '').includes('\\') ? null : body.replace(/\\(.)/g, '$1');
}

/** The strings of the array opening at `tokens[open]`, with `...NAME` read from its `const`; null for anything else. */
function strings(tokens, open, spread = true) {
  if (tokens[open] !== '[') return null;
  const found = [];
  let at = open + 1;
  while (tokens[at] !== ']') {
    if (spread && tokens[at] === '...') {
      const name = tokens[at + 1];
      const uses = tokens.flatMap((token, index) => (token === name ? [index] : []));
      const [declared] = uses;
      // The declaration and this spread, and no other use that could change the list.
      if (uses.length !== 2 || tokens[declared - 1] !== 'const' || tokens[declared + 1] !== '=') return null;
      const inner = strings(tokens, declared + 2, false);
      if (!inner || !ENDS.has(tokens[inner.end + 1])) return null;
      found.push(...inner.values);
      at += 2;
    } else {
      const value = literal(tokens[at]);
      if (value === null) return null;
      found.push(value);
      at += 1;
    }
    if (tokens[at] === ',') at += 1;
    else if (tokens[at] !== ']') return null;
  }
  return { values: found, end: at };
}

/**
 * The index of the `{` of the object a config exports: written at `export default`, or the value of a `const` used
 * nowhere else. -1 for every other form.
 */
function exportedObject(tokens) {
  const at = tokens.indexOf('default');
  if (at !== tokens.lastIndexOf('default') || tokens[at - 1] !== 'export') return -1;
  const name = tokens[at + 1];
  if (name === '{') return at + 1;
  const uses = tokens.flatMap((token, index) => (token === name ? [index] : []));
  const [declared] = uses;
  if (uses.length !== 2 || tokens[declared - 1] !== 'const' || !ENDS.has(tokens[at + 2])) return -1;
  const equals = tokens[declared + 1] === ':' ? declared + 3 : declared + 1;
  return tokens[equals] === '=' && tokens[equals + 1] === '{' ? equals + 1 : -1;
}

/**
 * Where each property value of the object opening at `open` starts, and where the object ends. Null when a property is
 * not a plain `name:` written once, since a spread, a computed or a quoted key can replace another.
 */
function properties(tokens, open) {
  const values = new Map();
  let depth = 0;
  for (let at = open; at < tokens.length; at += 1) {
    const token = tokens[at];
    if (depth === 1 && token !== '}' && ['{', ','].includes(tokens[at - 1])) {
      if (!/^[A-Za-z_$]/.test(token) || tokens[at + 1] !== ':' || values.has(token)) return null;
      values.set(token, at + 2);
    }
    if (['{', '[', '('].includes(token)) depth += 1;
    else if (['}', ']', ')'].includes(token)) depth -= 1;
    if (depth === 0) return { values, end: at };
  }
  return null;
}

/**
 * Whether a Jest config's `testPathIgnorePatterns` keeps `target` out of the unit suite. The text is read, never run:
 * this check executes no code of another repository. It reads the exported object's own literal array of strings, with
 * spreads of literal `const` arrays, and answers no for every other form, which leaves the spec required in the exempt
 * list. A config with `projects`, or with a `/` outside a string or a comment, is one of those forms.
 */
export function jestIgnores(config, target) {
  const tokens = (config.match(TOKEN) ?? []).filter((token) => !/^(\s|\/\/|\/\*)/.test(token));
  // A `/` here opens a regular expression or divides; the tokens of either cannot be trusted.
  if (tokens.includes('/')) return false;
  const open = exportedObject(tokens);
  const object = open === -1 ? null : properties(tokens, open);
  if (!object || !ENDS.has(tokens[object.end + 1]) || object.values.has('projects')) return false;
  const closed = (at) => [',', '}'].includes(tokens[at]);
  const patterns = strings(tokens, object.values.get('testPathIgnorePatterns'));
  if (!patterns || !closed(patterns.end + 1)) return false;
  let rootDir = '.';
  if (object.values.has('rootDir')) {
    const at = object.values.get('rootDir');
    rootDir = literal(tokens[at]);
    if (rootDir === null || !closed(at + 1)) return false;
  }
  const root = posix.join('/repo', rootDir).replace(/\/$/, '');
  try {
    return patterns.values.some((pattern) => new RegExp(pattern.replaceAll('<rootDir>', root)).test(`/repo/${target}`));
  } catch {
    return false;
  }
}

/**
 * The template specs an adopter holds, runs in its unit suite and does not name in its exempt list. The cold mutation
 * run fails a unit test that judges no mutant and is not listed there, and fails a listed spec that is not in the unit
 * suite, and the per-push job does not run that check, so a copy that is not listed fails only at the next release.
 */
function unlistedSpecs(repo, sha, held, fetch) {
  const specs = held.filter((target) => target.endsWith('.spec.ts'));
  if (specs.length === 0) return [];
  const read = (path) => fetch(['api', `repos/${repo}/contents/${path}?ref=${sha}`, '-H', 'Accept: application/vnd.github.raw+json']);
  let config = '';
  try {
    config = read(JEST_CONFIG);
  } catch {
    // No such config: nothing says a spec is outside the unit suite.
  }
  const collected = specs.filter((target) => !jestIgnores(config, target));
  if (collected.length === 0) return [];
  let listed;
  try {
    const entries = JSON.parse(read(EXEMPT_PATH));
    if (!Array.isArray(entries)) throw new Error('not a list');
    listed = new Set(entries.map((entry) => entry?.file));
  } catch {
    return [`${EXEMPT_PATH}: missing or unreadable`];
  }
  return collected.filter((target) => !listed.has(target)).map((target) => `${target}: not in ${EXEMPT_PATH}`);
}

// Shell syntax after which a command may not run, or may fail without failing the script.
const OPERATORS = /\|\||\||;|\n|(?<!&)&(?!&)/;

/**
 * Whether the script `name` runs `node --test` over `target`, following the `pnpm <script>` calls it chains with `&&`.
 * It reads the command's text, and answers no for any command it cannot read that way.
 */
export function lintRuns(scripts, target, name = 'lint', seen = new Set()) {
  const command = scripts?.[name];
  if (typeof command !== 'string' || seen.has(name)) return false;
  seen.add(name);
  const quoted = /'[^']*'|"[^"]*"/g;
  // An `&&` inside quotes would be split on, and what follows a `#`, an `exit` or an `exec` never runs.
  if ((command.match(quoted) ?? []).some((text) => text.includes('&&'))) return false;
  const bare = command.replace(quoted, '');
  if (OPERATORS.test(bare) || /(^|\s)#|(^|&&)\s*(exit|exec)(\s|$)/.test(bare)) return false;
  const sibling = `${posix.dirname(target)}/*.test.mjs`;
  return command.split('&&').some((part) => {
    const [tool, ...args] = part.trim().split(/\s+/);
    if (tool === 'pnpm') {
      const rest = args[0] === 'run' ? args.slice(1) : args;
      return rest.length === 1 && lintRuns(scripts, target, rest[0], seen);
    }
    if (tool !== 'node' || args[0] !== '--test') return false;
    // Another option could narrow what runs (`--test-name-pattern`, `--test-only`).
    const files = args.slice(1).map((arg) => arg.replace(/^(['"])(.*)\1$/, '$2'));
    if (files.some((file) => file.startsWith('-'))) return false;
    return files.some((file) => file === target || (file === sibling && target.endsWith('.test.mjs')));
  });
}

/** The targets that must run in the adopter's `pnpm lint` and do not. */
function unrunInLint(repo, sha, wanted, fetch) {
  if (wanted.length === 0) return [];
  let scripts;
  try {
    scripts = JSON.parse(fetch(['api', `repos/${repo}/contents/package.json?ref=${sha}`, '-H', 'Accept: application/vnd.github.raw+json'])).scripts;
  } catch {
    return ['package.json: missing or unreadable'];
  }
  return wanted.filter((target) => !lintRuns(scripts, target)).map((target) => `${target}: not run by pnpm lint`);
}

/** One result per adopter: `{ repo, template, sha, problems }`; `fetch` is injectable for tests. */
export function checkFamily(entries, templates, fetch = gh) {
  return entries.map(({ repo, template, private: hidden }) => {
    const files = templates.get(template);
    if (!files) return { repo, template, sha: '-', problems: [`${template}: no such template or unreadable manifest`] };
    let sha;
    try {
      const branch = fetch(['api', `repos/${repo}`, '--jq', '.default_branch']).trim();
      sha = fetch(['api', `repos/${repo}/commits/${encodeURIComponent(branch)}`, '--jq', '.sha']).trim();
    } catch {
      // A private repository answers this job's token as a missing one does; it is compared where it can be read.
      if (hidden) return { repo, template, sha: '-', problems: [], note: 'not read here (private)' };
      return { repo, template, sha: '-', problems: ['unreadable'] };
    }
    if (!SHA.test(sha)) return { repo, template, sha: '-', problems: ['unreadable'] };
    const problems = [];
    const held = [];
    const wanted = [];
    for (const { target, text, inLint } of files) {
      let got;
      try {
        got = fetch(['api', `repos/${repo}/contents/${target}?ref=${sha}`, '-H', 'Accept: application/vnd.github.raw+json']);
      } catch {
        problems.push(`${target}: missing`);
        continue;
      }
      held.push(target);
      if (inLint) wanted.push(target);
      if (got !== text) problems.push(`${target}: differs from the template`);
    }
    problems.push(...unlistedSpecs(repo, sha, held, fetch));
    problems.push(...unrunInLint(repo, sha, wanted, fetch));
    return { repo, template, sha, problems };
  });
}

export function report(results) {
  return results
    .map(({ repo, template, sha, problems, note }) => `- ${repo} (${template}) @ ${sha}: ${problems.length === 0 ? (note ?? 'ok') : problems.join(', ')}`)
    .join('\n');
}

export function main(argv, env = process.env) {
  const args = parseArgs(argv);
  const entries = readList(readFileSync(args.list, 'utf8'));
  const templates = new Map();
  for (const { template } of entries) {
    if (templates.has(template)) continue;
    // A template that cannot be read is reported for its adopters, with the rest of the report, not thrown.
    try {
      templates.set(template, readTemplate(args.templates, template));
    } catch {
      templates.set(template, null);
    }
  }
  const results = checkFamily(entries, templates);
  const text = report(results);
  console.log(text);
  const out = args.summary ?? env.GITHUB_STEP_SUMMARY;
  if (out) appendFileSync(out, `### Script template family\n\n${text}\n`);
  const bad = results.filter((r) => r.problems.length > 0);
  if (bad.length > 0) {
    console.log(`::error title=script-family::${bad.length} adopter(s) fail the check of their template copy: ${bad.map((r) => r.repo).join(', ')}`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
