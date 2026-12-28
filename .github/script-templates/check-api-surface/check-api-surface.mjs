/**
 * @fileoverview Public-declaration gate — proves a release that changes the public
 * declarations says so in its CHANGELOG section.
 * @layer scripts
 *
 * "Nothing in index.ts changed" is a claim read by eye, and it is the claim that lets a new
 * public method ship unannounced. This script makes it a measurement: it compares the
 * declaration files under `dist/` (`.d.ts` and `.d.cts`) with the same files of the previous
 * published version, after both are normalized, and always prints what differs.
 *
 * The version number carries no compatibility information in this family: a release of any
 * level may change the API, and the "Apply to a derived backend" note in the CHANGELOG is the
 * compatibility contract. So a difference passes only when the CHANGELOG section of the
 * version being released holds that note, and fails otherwise, naming the declarations that
 * changed. The bump level is printed and never decides the verdict.
 *
 * Normalization is the TypeScript printer with comments removed, so whitespace and JSDoc
 * never count, while the triple-slash reference directives (which decide what the file
 * type-checks against) and every member, signature, modifier and the order of declarations,
 * members and overloads does. A bundler may spell the same exports as `export { A, type B }` or
 * as `export { A }; export type { B }`; both export the same names, so both must normalize
 * identically. The lists are flattened to one record per specifier (type-only flag, local name,
 * exported name), sorted and printed once, so the exported names, their aliases and their
 * type-only-ness still count.
 *
 * There is deliberately no flag that waives a difference: one without its note is resolved by
 * writing the note, never by switching the check off. `--first-release` only answers a registry
 * 404 for a package that has history on record, and never replaces a comparison npm can make.
 *
 * Necessary, not sufficient: declarations carry no behaviour and no default values, so a
 * pass here proves the type surface is unchanged and nothing else about the release.
 *
 * Usage (run from the package root, which holds `package.json`, `dist/` and `CHANGELOG.md`):
 *   node scripts/check-api-surface.mjs                   previous version from the registry
 *   node scripts/check-api-surface.mjs --against <path>  a directory holding `dist/`, or a
 *                                                        package tarball (offline)
 *   node scripts/check-api-surface.mjs --first-release   accept a registry 404 although the
 *                                                        repository records earlier releases
 */

import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const ts = require('typescript')

/**
 * Limits on every child process. A hung one is killed outright, since a child can ignore
 * SIGTERM. A synchronous call then fails with ETIMEDOUT; an asynchronous `spawn` closes with a null
 * code and the signal SIGKILL, and emits no error.
 */
const CHILD_LIMITS = { timeout: 30_000, killSignal: 'SIGKILL' }

const DECLARATION_FILE_RE = /\.d\.c?ts$/
const STABLE_VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/

/**
 * Prints one statement without comments, with every string literal rewritten to one quote style.
 * The printer keeps the quotes of the source, and a formatter or bundler that changes only them
 * leaves the types as they were.
 *
 * @param {import('typescript').Printer} printer - Printer that drops comments.
 * @param {import('typescript').Statement} statement - Statement of `source`.
 * @param {import('typescript').SourceFile} source - File that holds `statement`.
 * @returns {string} The statement's text.
 */
function printStatement(printer, statement, source) {
  const requote = (context) => {
    const visit = (node) =>
      ts.isStringLiteral(node)
        ? ts.factory.createStringLiteral(node.text, false)
        : ts.visitEachChild(node, visit, context)
    return (root) => ts.visitNode(root, visit)
  }
  const [rewritten] = ts.transform(statement, [requote]).transformed
  return printer.printNode(ts.EmitHint.Unspecified, rewritten, source)
}

/**
 * Prints one declaration file in a form that ignores comments and formatting.
 *
 * @param {string} text - Contents of a `.d.ts` or `.d.cts` file.
 * @returns {string} Normalized text, ending with one canonical `exports:` line.
 */
export function normalizeDeclarations(text) {
  const source = ts.createSourceFile(
    'input.d.ts',
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  )
  const printer = ts.createPrinter({ removeComments: true })
  const specifiers = []
  const kept = []
  for (const statement of source.statements) {
    if (isLocalNamedExport(statement)) {
      for (const element of statement.exportClause.elements) {
        const local = (element.propertyName ?? element.name).text
        const typeOnly = statement.isTypeOnly || element.isTypeOnly
        // One JSON record per specifier, so no name, however it is spelled, can run into the
        // next record or into a keyword the way a space- or comma-joined string could.
        specifiers.push(JSON.stringify([typeOnly, local, element.name.text]))
      }
    } else {
      kept.push(printStatement(printer, statement, source))
    }
  }
  const directives = referenceDirectives(text)
  // Flattening the export lists can leave nothing behind, and `export {}` is what makes a file
  // a module instead of a script whose declarations are global, so that status is kept.
  const kind = ts.isExternalModule(source) ? 'module' : 'script'
  return `${directives.join('\n')}\n${kind}\n${kept.join('\n')}\nexports:\n${specifiers.sort().join('\n')}\n`
}

/** `/// <tag name="value" … />`: the tag, then the attributes with either quote style. */
const DIRECTIVE_RE = /^\/\/\/\s*<\s*([\w-]+)((?:\s+[\w:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*\/?>\s*$/
const ATTRIBUTE_RE = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g

/**
 * The triple-slash directives at the top of a file, one normalized line each, in source order.
 * They are comments to the printer yet they decide which ambient declarations the file
 * type-checks against, and the order of the files they pull in can decide how declarations
 * merge. Every `/// <…>` line counts, whatever its kind or attributes (`path`, `types`, `lib`,
 * `no-default-lib`, `amd-module`, `amd-dependency`, `resolution-mode`, `preserve`), so adding,
 * removing, reordering or changing one differs. Only the spacing and the quote style around
 * the attributes are normalized; an attribute's value is kept exactly as written, and a
 * directive that does not parse is kept verbatim.
 */
function referenceDirectives(text) {
  return (ts.getLeadingCommentRanges(text, 0) ?? [])
    .map((range) => text.slice(range.pos, range.end))
    .filter((comment) => /^\/\/\/\s*</.test(comment))
    .map(normalizeDirective)
}

/** One directive as `/// <tag name="value" … />`, with each value JSON-quoted and untouched. */
function normalizeDirective(comment) {
  const match = DIRECTIVE_RE.exec(comment)
  if (match === null) return comment.trim()
  const attributes = [...match[2].matchAll(ATTRIBUTE_RE)].map(
    (attribute) => `${attribute[1]}=${JSON.stringify(attribute[2] ?? attribute[3])}`
  )
  return `/// <${[match[1], ...attributes].join(' ')} />`
}

/** A top-level `export { … }` that re-exports local names, with no `from`. */
function isLocalNamedExport(statement) {
  return (
    ts.isExportDeclaration(statement) &&
    !statement.moduleSpecifier &&
    statement.exportClause !== undefined &&
    ts.isNamedExports(statement.exportClause)
  )
}

/**
 * The top-level declarations of a declaration file by name, for naming what changed. It prints
 * with the same printer as `normalizeDeclarations` and splits the same statements, so a name
 * is reported exactly when its text differs there.
 *
 * @param {string} text - Contents of a `.d.ts` or `.d.cts` file.
 * @returns {Map<string, string>} Declaration name to its normalized text, in source order; the
 *   statements of one name (overloads, merged declarations) are joined in source order. Export
 *   records, reference directives and the module-or-script kind appear under pseudo-names.
 */
export function declarationsByName(text) {
  const source = ts.createSourceFile(
    'input.d.ts',
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  )
  const printer = ts.createPrinter({ removeComments: true })
  const byName = new Map()
  const add = (name, body) =>
    byName.set(name, byName.has(name) ? `${byName.get(name)}\n${body}` : body)
  for (const statement of source.statements) {
    if (isLocalNamedExport(statement)) {
      for (const element of statement.exportClause.elements) {
        const typeOnly = statement.isTypeOnly || element.isTypeOnly
        add(
          `export ${element.name.text}`,
          JSON.stringify([typeOnly, (element.propertyName ?? element.name).text, element.name.text])
        )
      }
    } else {
      add(statementName(statement), printStatement(printer, statement, source))
    }
  }
  add('reference directives', referenceDirectives(text).join('\n'))
  add('module or script kind', ts.isExternalModule(source) ? 'module' : 'script')
  return byName
}

/** A readable name for one top-level statement. */
function statementName(statement) {
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.map((d) => d.name.getText()).join(', ')
  }
  if (statement.name !== undefined) return statement.name.getText()
  if (ts.isExportAssignment(statement))
    return statement.isExportEquals ? 'export =' : 'export default'
  if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) {
    return `${ts.isImportDeclaration(statement) ? 'import' : 'export'} from ${statement.moduleSpecifier?.getText() ?? '(local)'}`
  }
  return ts.SyntaxKind[statement.kind]
}

/**
 * The names whose declarations differ between two declaration files: present on one side only,
 * or with different text.
 */
function changedNames(before, after) {
  const left = declarationsByName(before)
  const right = declarationsByName(after)
  return [...new Set([...left.keys(), ...right.keys()])].filter(
    (name) => left.get(name) !== right.get(name)
  )
}

/**
 * The CHANGELOG section of one version: from the line that opens with `## [version]` to the
 * next `## [` line. The match is a literal prefix, so the dots of `1.4.5` match only dots and
 * only the heading's own first bracket counts, as in the release workflow's extraction.
 *
 * @param {string} changelog - Contents of CHANGELOG.md.
 * @param {string} version - Version being released, `x.y.z`.
 * @returns {string | undefined} The section body, or `undefined` when there is no such heading.
 */
export function changelogSection(changelog, version) {
  const lines = changelog.split('\n')
  const start = lines.findIndex((line) => line.startsWith(`## [${version}]`))
  if (start === -1) return undefined
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => line.startsWith('## ['))
  return (end === -1 ? rest : rest.slice(0, end)).join('\n')
}

/**
 * The family's compatibility note: "Apply to a derived backend", or its alternative spelling
 * "Apply to a consumer", as a markdown heading of any level (an emoji may precede it) or as a bold
 * lead-in, optionally after a list dash, at the start of a line.
 */
const COMPATIBILITY_NOTE_RE =
  /^[ \t]*(?:[-*][ \t]+)?(?:#{1,6}[ \t]*(?:\p{Extended_Pictographic}\uFE0F?[ \t]*)?|\*\*(?:\p{Extended_Pictographic}\uFE0F?[ \t]*)?)Apply to a (?:derived backend|consumer)\b/imu

/** @param {string} section - A CHANGELOG section body. */
export function hasCompatibilityNote(section) {
  return COMPATIBILITY_NOTE_RE.test(section)
}

/**
 * Classifies the bump from `previous` to `current`.
 *
 * @param {string} previous - Previous published version, `x.y.z`.
 * @param {string} current - Version being released, `x.y.z`.
 * @returns {'major' | 'minor' | 'patch'} `patch` only when major and minor are unchanged.
 */
export function classifyBump(previous, current) {
  const [prevMajor, prevMinor] = parseVersion(previous)
  const [curMajor, curMinor] = parseVersion(current)
  if (curMajor !== prevMajor) return 'major'
  if (curMinor !== prevMinor) return 'minor'
  return 'patch'
}

/** @returns {[number, number, number]} The numeric parts of a stable `x.y.z` version. */
function parseVersion(version) {
  const match = STABLE_VERSION_RE.exec(version)
  if (match === null) throw new Error(`"${version}" is not a stable x.y.z version`)
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** Orders two stable versions, ascending. */
function compareVersions(a, b) {
  const [x, y] = [parseVersion(a), parseVersion(b)]
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
}

/**
 * The highest stable version below `current`, or `undefined` when there is none.
 *
 * Strictly below `current`: this gate runs on the release PR, where `current` is not published yet,
 * so the baseline is the last release. Run by hand between releases (package.json still holds the
 * published version) it compares against the version before that, a superset of what changed.
 *
 * @param {readonly string[]} published - Every published version.
 * @param {string} current - Version being released.
 */
export function previousVersion(published, current) {
  return published
    .filter((v) => STABLE_VERSION_RE.test(v) && compareVersions(v, current) < 0)
    .sort(compareVersions)
    .at(-1)
}

/** Declaration files under `root`, as paths relative to it, in a stable order. */
function declarationFiles(root) {
  const found = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry)
      if (statSync(path).isDirectory()) walk(path)
      else if (DECLARATION_FILE_RE.test(entry)) found.push(relative(root, path))
    }
  }
  if (existsSync(root)) walk(root)
  return found.sort()
}

/**
 * Compares two `dist/` directories.
 *
 * @param {string} previousDist - `dist/` of the previous published version.
 * @param {string} currentDist - `dist/` of this tree.
 * @returns {{ file: string, diff: string, changed: string[] }[]} One entry per declaration file
 *   that differs, with the names of the declarations that changed; a file present on one side only
 *   is reported as such.
 */
export function compareDist(previousDist, currentDist) {
  const names = [
    ...new Set([...declarationFiles(previousDist), ...declarationFiles(currentDist)])
  ].sort()
  const differences = []
  for (const file of names) {
    const before = join(previousDist, file)
    const after = join(currentDist, file)
    if (!existsSync(before) || !existsSync(after)) {
      differences.push({ file, diff: existsSync(before) ? 'removed' : 'added', changed: [] })
      continue
    }
    const textBefore = readFileSync(before, 'utf8')
    const textAfter = readFileSync(after, 'utf8')
    const left = normalizeDeclarations(textBefore)
    const right = normalizeDeclarations(textAfter)
    if (left !== right) {
      differences.push({
        file,
        diff: lineDiff(left, right),
        changed: changedNames(textBefore, textAfter)
      })
    }
  }
  return differences
}

/** The most table cells the exact line diff may allocate; a larger difference falls back to Myers. */
const MAX_TABLE_CELLS = 2 ** 24

/**
 * A line diff of two texts: `-` for removed lines, `+` for added ones, in file order.
 *
 * The lines both texts share at the start are never compared again. What is left is diffed with a
 * longest-common-subsequence table when it fits `MAX_TABLE_CELLS`. When it does not, the shared
 * end is trimmed too, and a remainder that still does not fit goes to a linear-space Myers diff,
 * so a large declaration file with many changes neither exhausts memory nor reaches the size
 * limit of a `Map`. Every path gives a minimal diff.
 */
function lineDiff(left, right) {
  const a = left.split('\n')
  const b = right.split('\n')
  let head = 0
  while (head < a.length && head < b.length && a.at(head) === b.at(head)) head++
  const lines = []
  const fits = (n, m) => (n + 1) * (m + 1) <= MAX_TABLE_CELLS
  if (fits(a.length - head, b.length - head)) {
    tableDiff(a.slice(head), b.slice(head), lines)
    return lines.join('\n')
  }
  let tail = 0
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a.at(a.length - 1 - tail) === b.at(b.length - 1 - tail)
  ) {
    tail++
  }
  const from = a.slice(head, a.length - tail)
  const to = b.slice(head, b.length - tail)
  if (fits(from.length, to.length)) tableDiff(from, to, lines)
  else myersDiff(from, 0, from.length, to, 0, to.length, lines)
  return lines.join('\n')
}

/** Appends the `-` and `+` lines of the exact longest-common-subsequence diff of two line lists. */
function tableDiff(a, b, lines) {
  const width = b.length + 1
  // Longest-common-subsequence lengths of the suffixes a[i..] and b[j..], at i * width + j.
  const common = new Uint32Array((a.length + 1) * width)
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i * width + j] =
        a.at(i) === b.at(j)
          ? common[(i + 1) * width + j + 1] + 1
          : Math.max(common[(i + 1) * width + j], common[i * width + j + 1])
    }
  }
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a.at(i) === b.at(j)) {
      i++
      j++
    } else if (
      j < b.length &&
      (i === a.length || common[i * width + j + 1] >= common[(i + 1) * width + j])
    ) {
      lines.push(`+ ${b.at(j++)}`)
    } else {
      lines.push(`- ${a.at(i++)}`)
    }
  }
}

/**
 * Appends the `-` and `+` lines of a minimal diff of a[aLo..aHi) and b[bLo..bHi) in linear space:
 * the middle snake of Myers' algorithm splits the problem in two, and each half is solved the same
 * way until one side is empty.
 */
function myersDiff(a, aLo, aHi, b, bLo, bHi, lines) {
  while (aLo < aHi && bLo < bHi && a.at(aLo) === b.at(bLo)) {
    aLo++
    bLo++
  }
  while (aLo < aHi && bLo < bHi && a.at(aHi - 1) === b.at(bHi - 1)) {
    aHi--
    bHi--
  }
  if (aLo === aHi) {
    for (let j = bLo; j < bHi; j++) lines.push(`+ ${b.at(j)}`)
    return
  }
  if (bLo === bHi) {
    for (let i = aLo; i < aHi; i++) lines.push(`- ${a.at(i)}`)
    return
  }
  const [x0, y0, x1, y1] = middleSnake(a, aLo, aHi, b, bLo, bHi)
  myersDiff(a, aLo, aLo + x0, b, bLo, bLo + y0, lines)
  myersDiff(a, aLo + x1, aHi, b, bLo + y1, bHi, lines)
}

/**
 * The middle snake of a[aLo..aHi) against b[bLo..bHi), as `[x0, y0, x1, y1]` offsets from the two
 * starts: the diagonal run of equal lines where the forward and the backward search first meet.
 * Both searches keep only the furthest x of each diagonal, so the memory used is linear.
 */
function middleSnake(a, aLo, aHi, b, bLo, bHi) {
  const n = aHi - aLo
  const m = bHi - bLo
  const delta = n - m
  const odd = (delta & 1) === 1
  const reach = Math.ceil((n + m) / 2)
  const offset = reach + 1
  const forward = new Int32Array(2 * reach + 3)
  const backward = new Int32Array(2 * reach + 3)
  for (let d = 0; d <= reach; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && forward[offset + k - 1] < forward[offset + k + 1])
          ? forward[offset + k + 1]
          : forward[offset + k - 1] + 1
      let y = x - k
      const startX = x
      const startY = y
      while (x < n && y < m && a.at(aLo + x) === b.at(bLo + y)) {
        x++
        y++
      }
      forward[offset + k] = x
      const mirror = delta - k
      if (odd && mirror >= -(d - 1) && mirror <= d - 1 && x + backward[offset + mirror] >= n) {
        return [startX, startY, x, y]
      }
    }
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && backward[offset + k - 1] < backward[offset + k + 1])
          ? backward[offset + k + 1]
          : backward[offset + k - 1] + 1
      let y = x - k
      const startX = x
      const startY = y
      while (x < n && y < m && a.at(aHi - 1 - x) === b.at(bHi - 1 - y)) {
        x++
        y++
      }
      backward[offset + k] = x
      const mirror = delta - k
      if (!odd && mirror >= -d && mirror <= d && x + forward[offset + mirror] >= n) {
        return [n - x, m - y, n - startX, m - startY]
      }
    }
  }
  throw new Error('the diff of two line lists always has a middle snake')
}

/**
 * The environment for the nested `npm pack` of the previous version. A `npm publish --dry-run`
 * exports `npm_config_dry_run` to its lifecycle scripts, and a pack that inherits it writes no
 * file, so it is removed. The given environment is not changed.
 *
 * @param {NodeJS.ProcessEnv} env - The environment to copy.
 * @returns {NodeJS.ProcessEnv} A copy without `npm_config_dry_run`.
 */
export function packEnvironment(env) {
  const copy = { ...env }
  delete copy['npm_config_dry_run']
  return copy
}

/** Runs a command and returns its stdout, throwing with its stderr on failure. */
function run(command, args, cwd, env = process.env) {
  const result = spawnSync(command, args, {
    ...CHILD_LIMITS,
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  })
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed: ${result.stderr || result.error}`)
  }
  return result.stdout
}

/** Extracts a package tarball and returns the directory holding its `dist/`. */
function unpack(tarball) {
  const target = mkdtempSync(join(tmpdir(), 'api-surface-'))
  mkdirSync(target, { recursive: true })
  run('tar', ['-xzf', tarball, '-C', target])
  return join(target, 'package', 'dist')
}

/**
 * The tags of the repository the working directory belongs to, or none where git cannot list them
 * (not a checkout, or no git). The variables of a git hook name the hook's repository, which is not
 * necessarily this one, so none of them is passed on.
 */
function gitTags() {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
  )
  const result = spawnSync('git', ['tag', '--list'], { ...CHILD_LIMITS, env, encoding: 'utf8' })
  return result.status === 0 ? result.stdout.split('\n').filter((tag) => tag !== '') : []
}

/**
 * The latest stable release below `current` that the repository itself records: a git tag `x.y.z` or
 * `vx.y.z`, or a CHANGELOG heading `## [x.y.z]`.
 *
 * @param {readonly string[]} tags - Every tag of the repository.
 * @param {string} changelog - Contents of CHANGELOG.md, empty when there is none.
 * @param {string} current - Version being released.
 * @returns {string | undefined} That version, or `undefined` when the repository records none.
 */
export function recordedRelease(tags, changelog, current) {
  const headings = [...changelog.matchAll(/^## \[(\d+\.\d+\.\d+)\]/gm)].map((match) => match[1])
  return previousVersion([...tags.map((tag) => tag.replace(/^v/, '')), ...headings], current)
}

/**
 * Resolves the `dist/` to compare against: `--against`, else the previous published version.
 *
 * @param {string} name - Package name.
 * @param {string} current - Version being released.
 * @param {string | undefined} against - A directory or tarball to compare against instead.
 * @param {boolean} firstRelease - Accept a registry 404 although earlier releases are on record.
 */
function resolvePrevious(name, current, against, firstRelease) {
  if (against !== undefined) {
    const path = resolve(against)
    if (statSync(path).isDirectory()) return { dist: join(path, 'dist'), label: path }
    return { dist: unpack(path), label: path }
  }
  // A package that has never been published answers `npm view` with E404, and that is the state of
  // the first release: nothing to compare against. A wrong registry, a scope mapped elsewhere and a
  // missing token answer the same, and there the gate would pass having compared nothing. So a 404
  // counts as a first release only where the repository records no earlier one.
  let published
  try {
    published = JSON.parse(run('npm', ['view', name, 'versions', '--json']))
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('E404')) throw error
    const changelog = existsSync('CHANGELOG.md') ? readFileSync('CHANGELOG.md', 'utf8') : ''
    const recorded = firstRelease ? undefined : recordedRelease(gitTags(), changelog, current)
    if (recorded === undefined) return undefined
    throw new Error(
      `npm answered E404 for ${name}, but this repository records release ${recorded} before ${current}, ` +
        'so the 404 is not read as a first release. It also comes from the wrong registry, a scope mapped ' +
        'to another one or a token without access: check `npm config get registry`, the scope registry ' +
        `and the access of this job. If ${name} was in fact never published, run with --first-release.`,
      { cause: error }
    )
  }
  const previous = previousVersion(Array.isArray(published) ? published : [published], current)
  if (previous === undefined) return undefined
  const scratch = mkdtempSync(join(tmpdir(), 'api-surface-pack-'))
  const packed = JSON.parse(
    run(
      'npm',
      ['pack', `${name}@${previous}`, '--ignore-scripts', '--json', '--pack-destination', scratch],
      undefined,
      packEnvironment(process.env)
    )
  )
  return {
    dist: unpack(join(scratch, packed[0].filename)),
    label: `${name}@${previous}`,
    version: previous
  }
}

function main() {
  const args = process.argv.slice(2)
  const flag = args.indexOf('--against')
  const against = flag === -1 ? undefined : args[flag + 1]
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
  const previous = resolvePrevious(
    manifest.name,
    manifest.version,
    against,
    args.includes('--first-release')
  )
  if (previous === undefined) {
    console.log(`No earlier published version of ${manifest.name}: nothing to compare against.`)
    return 0
  }
  const previousVersionNumber =
    previous.version ??
    JSON.parse(readFileSync(join(previous.dist, '..', 'package.json'), 'utf8')).version
  const bump = classifyBump(previousVersionNumber, manifest.version)
  const differences = compareDist(previous.dist, resolve('dist'))
  console.log(
    `Public declarations ${manifest.version} against ${previous.label} (${previousVersionNumber}): ${bump} bump, ` +
      `${differences.length === 0 ? 'no difference' : `${differences.length} file(s) differ`}.`
  )
  for (const { file, diff } of differences) console.log(`\n--- ${file}\n${diff}`)
  if (differences.length === 0) {
    console.log('This check is necessary, not sufficient: it sees the type surface only.')
    return 0
  }
  const changed = [...new Set(differences.flatMap((d) => d.changed))]
  const changelog = existsSync('CHANGELOG.md') ? readFileSync('CHANGELOG.md', 'utf8') : ''
  const section = changelogSection(changelog, manifest.version)
  if (section !== undefined && hasCompatibilityNote(section)) {
    console.log(
      `\nThe CHANGELOG section for ${manifest.version} carries the "Apply to a derived backend" note.`
    )
    return 0
  }
  console.error(
    `\nThe public declarations changed${changed.length > 0 ? `: ${changed.join(', ')}` : ''}. ` +
      `The CHANGELOG section for ${manifest.version} ` +
      `${section === undefined ? 'does not exist' : 'has no "Apply to a derived backend" note'}, ` +
      'and that note is the compatibility contract: a version number carries none. ' +
      `Add ${section === undefined ? 'the section, with' : 'to it'} a "#### Apply to a derived backend" ` +
      'note that names the change. This check is ' +
      'necessary, not sufficient: it sees the type surface only, never behaviour or defaults.'
  )
  return 1
}

/** Whether Node was started on this module, comparing real paths so a symlinked spelling counts. */
function isEntryPoint() {
  const entry = process.argv[1]
  return (
    entry !== undefined &&
    existsSync(entry) &&
    realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  )
}

if (isEntryPoint()) {
  process.exitCode = main()
}
