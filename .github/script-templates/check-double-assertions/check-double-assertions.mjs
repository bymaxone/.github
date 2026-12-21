/**
 * @fileoverview Double-assertion gate: fails when a tracked source or test file holds an
 * `x as unknown as T` (or through `any` or `never`) that is not on a frozen baseline that can only shrink.
 * @layer scripts
 *
 * `AGENTS.md` lists a double assertion laundering a real type error among the blocking findings. A
 * type assertion through `unknown`, `any` or `never` tells the compiler to stop checking, so a fixture or a cast
 * that does not match its type compiles anyway and the test exercises a value the type forbids.
 * The gate is red for what a change introduces; a site is allowed only while its file is on a
 * baseline whose counts can only shrink. The baseline records how many each file holds, and is kept
 * honest from both sides:
 *
 * - a file with a site that is not on the baseline fails (a new offender);
 * - a baselined file that gained a site fails (the baseline cannot widen);
 * - a baselined file that lost sites fails until its entry is lowered to the new count, and an
 *   entry at zero is removed, so a fixed file cannot quietly regress later.
 *
 * With `--base <ref>` the baseline is also compared with the one at that revision, because the
 * baseline in a change is the change's own file and could otherwise admit the site it adds. A
 * revision without the file counts as an empty baseline.
 *
 * The check reads the syntax tree, so a string or a comment that mentions the pattern is not a
 * site, and a double assertion split over lines, wrapped in parentheses, written in angle brackets or
 * carrying a non-null or `satisfies` between the two assertions is.
 *
 * Usage: node scripts/check-double-assertions.mjs [--root <dir>] [--baseline <file>] [--base <ref>]
 *                                                 [--write-baseline]
 */

import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

import ts from 'typescript'

/**
 * Limits on every child process. A hung one is killed outright, since a child can ignore
 * SIGTERM. A synchronous call then fails with ETIMEDOUT; an asynchronous `spawn` closes with a null
 * code and the signal SIGKILL, and emits no error.
 */
const CHILD_LIMITS = { timeout: 30_000, killSignal: 'SIGKILL' }

/** Directories whose TypeScript is checked: the library and its tests. */
const SCOPE = /^(?:src|test)\//

/** Tracked files with these extensions are parsed. */
const SOURCE_EXTENSION = /\.(?:ts|tsx|mts|cts)$/

/** Reads `--name value` from the arguments, or returns the fallback. */
function option(name, fallback) {
  const index = process.argv.indexOf(name)
  if (index === -1) return fallback
  const value = process.argv[index + 1]
  if (value === undefined || value.startsWith('--')) {
    console.error(`${name} needs a value.`)
    process.exit(2)
  }
  return value
}

/**
 * The expression without the wrappers that change nothing at run time: parentheses, a non-null `!` and a
 * `satisfies`. A double assertion stays one when it is written through any of them.
 */
function unwrap(node) {
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
    return unwrap(node.expression)
  }
  return node
}

/** The type without the parentheses around it, so `(unknown)` is `unknown`. */
function unwrapType(node) {
  return ts.isParenthesizedTypeNode(node) ? unwrapType(node.type) : node
}

/** A type assertion in either spelling: `x as T` or, in a `.ts` file, `<T>x`. */
function isAssertion(node) {
  return ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)
}

/** The value of a bigint literal, whatever its radix or separators (`0x10n`, `1_0n`), so `0x10n` and `16n` compare equal. */
function bigintValue(literal) {
  return BigInt(literal.text.replace(/n$/, '').replaceAll('_', ''))
}

/**
 * The primitive a member names and, for a literal, its value: `string` and `number` are domains of their own,
 * `'a'` is a literal of the string domain, `1` of the number domain. Anything else (an object type, a template
 * literal, a union, `null`, `undefined`) is `null`: `null` and `undefined` only reduce under `strictNullChecks`,
 * which this check cannot see, so they are left alone rather than risk a false site.
 */
function primitiveOf(node) {
  const type = unwrapType(node)
  switch (type.kind) {
    case ts.SyntaxKind.StringKeyword:
      return { domain: 'string', value: null }
    case ts.SyntaxKind.NumberKeyword:
      return { domain: 'number', value: null }
    case ts.SyntaxKind.BooleanKeyword:
      return { domain: 'boolean', value: null }
    case ts.SyntaxKind.BigIntKeyword:
      return { domain: 'bigint', value: null }
    case ts.SyntaxKind.SymbolKeyword:
      return { domain: 'symbol', value: null }
  }
  if (!ts.isLiteralTypeNode(type)) return null
  const { literal } = type
  if (ts.isStringLiteral(literal) || ts.isNoSubstitutionTemplateLiteral(literal)) {
    return { domain: 'string', value: literal.text }
  }
  if (ts.isNumericLiteral(literal)) return { domain: 'number', value: String(Number(literal.text)) }
  if (ts.isBigIntLiteral(literal)) return { domain: 'bigint', value: String(bigintValue(literal)) }
  if (literal.kind === ts.SyntaxKind.TrueKeyword) return { domain: 'boolean', value: 'true' }
  if (literal.kind === ts.SyntaxKind.FalseKeyword) return { domain: 'boolean', value: 'false' }
  if (ts.isPrefixUnaryExpression(literal) && literal.operator === ts.SyntaxKind.MinusToken) {
    if (ts.isNumericLiteral(literal.operand)) {
      return { domain: 'number', value: String(-Number(literal.operand.text)) }
    }
    if (ts.isBigIntLiteral(literal.operand))
      return { domain: 'bigint', value: String(-bigintValue(literal.operand)) }
  }
  return null
}

/** Whether two members of an intersection name disjoint primitives, so that the intersection is `never`. */
function hasDisjointValues(members) {
  const seen = members.map(primitiveOf).filter((p) => p !== null)
  return seen.some((a, i) =>
    seen
      .slice(i + 1)
      .some(
        (b) =>
          a.domain !== b.domain || (a.value !== null && b.value !== null && a.value !== b.value)
      )
  )
}

/**
 * What a type collapses to, `any`, `unknown`, `never` or `other`, and the members it brings to an intersection
 * around it. A union is `any` or `unknown` as soon as one member is (`any` first), `never` only when every member
 * is, and otherwise `other`. An intersection is `never` as soon as one member is or two members name disjoint
 * primitives (`string & number`, `'a' & 'b'`), then `any` as soon as one member is, and `unknown` only when every
 * member is, since `unknown` changes nothing in it. TypeScript flattens a nested intersection into the outer one,
 * except one that is already `any`, which it resolves before the outer one sees its parts. Both answers come from
 * one visit of each node, so the cost does not multiply with the depth.
 */
function reduce(node) {
  const type = unwrapType(node)
  const alone = (result) => ({ result, members: [type] })
  if (type.kind === ts.SyntaxKind.AnyKeyword) return alone('any')
  if (type.kind === ts.SyntaxKind.UnknownKeyword) return alone('unknown')
  if (type.kind === ts.SyntaxKind.NeverKeyword) return alone('never')
  if (ts.isUnionTypeNode(type)) {
    const parts = type.types.map((member) => reduce(member).result)
    if (parts.includes('any')) return alone('any')
    if (parts.includes('unknown')) return alone('unknown')
    return alone(parts.every((p) => p === 'never') ? 'never' : 'other')
  }
  if (!ts.isIntersectionTypeNode(type)) return alone('other')
  const parts = type.types.map(reduce)
  const members = parts.flatMap((part, i) =>
    part.result === 'any' ? [type.types[i]] : part.members
  )
  const has = (result) => parts.some((part) => part.result === result)
  if (has('never') || hasDisjointValues(members)) return { result: 'never', members }
  if (has('any')) return { result: 'any', members }
  return { result: parts.every((p) => p.result === 'unknown') ? 'unknown' : 'other', members }
}

/** Whether a type lets the next assertion name any type: it collapses to `any`, `unknown` or `never`. */
function launders(node) {
  return reduce(node).result !== 'other'
}

/** Number of double assertions through `unknown`, `any` or `never` (`x as unknown as T` and its other spellings) in a source text. */
function siteCount(path, text) {
  const kind = path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind)
  let count = 0
  const visit = (node) => {
    if (isAssertion(node)) {
      const inner = unwrap(node.expression)
      if (isAssertion(inner) && launders(inner.type)) {
        count += 1
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return count
}

/** Paths of the tracked files in scope, relative to the root. */
function trackedSources(root) {
  const listing = execFileSync('git', ['ls-files', '-z'], {
    ...CHILD_LIMITS,
    cwd: root,
    encoding: 'utf8'
  })
  return listing.split('\0').filter((p) => SCOPE.test(p) && SOURCE_EXTENSION.test(p))
}

/** Sites per file, for the files that hold at least one. */
function sitesByFile(root) {
  const sites = new Map()
  for (const path of trackedSources(root)) {
    const count = siteCount(path, readFileSync(join(root, path), 'utf8'))
    if (count > 0) sites.set(path, count)
  }
  return sites
}

/** Reads the baseline's `files` table from JSON text as a map, failing loudly on a file that is not one. */
function parseBaseline(text, path) {
  const files = JSON.parse(text)?.files
  if (files === null || typeof files !== 'object' || Array.isArray(files)) {
    throw new Error(`${path}: expected { "files": { "<path>": <count> } }`)
  }
  const table = new Map(Object.entries(files))
  for (const [file, count] of table) {
    if (!Number.isInteger(count) || count < 1) {
      throw new Error(
        `${path}: ${file} must record an integer count of 1 or more, got ${String(count)}`
      )
    }
  }
  return table
}

/** The baseline table at a git revision, empty when that revision has no baseline file. */
function baselineAt(root, ref, path) {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      ...CHILD_LIMITS,
      cwd: root,
      stdio: 'ignore'
    })
  } catch (error) {
    if (error.code === 'ETIMEDOUT') throw error
    throw new Error(`${ref}: not a revision in this repository`, { cause: error })
  }
  // `./` reads the path from `root`; without it git reads it from the top of the repository.
  const spec = `${ref}:./${relative(root, path).split('\\').join('/')}`
  try {
    execFileSync('git', ['cat-file', '-e', spec], { ...CHILD_LIMITS, cwd: root, stdio: 'ignore' })
  } catch (error) {
    if (error.code === 'ETIMEDOUT') throw error
    return new Map()
  }
  return parseBaseline(
    execFileSync('git', ['show', spec], { ...CHILD_LIMITS, cwd: root, encoding: 'utf8' }),
    spec
  )
}

/** Problems with how the baseline differs from the base revision's: it may only lose or lower entries. */
function widening(baseline, base) {
  const problems = []
  for (const [file, count] of baseline) {
    const inBase = base.get(file)
    if (inBase === undefined) {
      problems.push(
        `${file} is on the baseline but the base revision does not have it. A new site is fixed, not listed.`
      )
    } else if (count > inBase) {
      problems.push(`${file} is recorded at ${count} sites, above ${inBase} on the base revision.`)
    }
  }
  return problems
}

/** Compares the sites found with the baseline and returns one message per problem. */
function problemsOf(found, baseline) {
  const problems = []
  for (const [file, count] of found) {
    const recorded = baseline.get(file)
    if (recorded === undefined) {
      problems.push(
        `${file} has ${count} double-assertion site(s). Type the value instead of asserting through unknown, any or never.`
      )
    } else if (count > recorded) {
      problems.push(
        `${file} grew from ${recorded} to ${count} sites. A baselined file may only shrink.`
      )
    } else if (count < recorded) {
      problems.push(
        `${file} now has ${count} site(s). Lower its baseline entry from ${recorded} to ${count}.`
      )
    }
  }
  for (const file of baseline.keys()) {
    if (!found.has(file)) {
      problems.push(
        `${file} is on the baseline but has no site left or is no longer tracked. Remove its entry.`
      )
    }
  }
  return problems
}

const root = resolve(option('--root', process.cwd()))
const baselinePath = resolve(
  option('--baseline', join(root, 'scripts', 'double-assertion-baseline.json'))
)

if (process.argv.includes('--write-baseline')) {
  const files = Object.fromEntries([...sitesByFile(root)].sort(([a], [b]) => a.localeCompare(b)))
  writeFileSync(baselinePath, `${JSON.stringify({ files }, null, 2)}\n`)
  console.log(`Wrote ${Object.keys(files).length} baseline entries to ${baselinePath}.`)
  process.exit(0)
}

const baseline = parseBaseline(readFileSync(baselinePath, 'utf8'), baselinePath)
const baseRef = option('--base', undefined)
const base = baseRef === undefined ? null : baselineAt(root, baseRef, baselinePath)

const problems = [
  ...problemsOf(sitesByFile(root), baseline),
  ...(base === null ? [] : widening(baseline, base))
]

if (problems.length > 0) {
  for (const problem of problems) console.error(`✖ ${problem}`)
  console.error(`\n${problems.length} double-assertion problem(s).`)
  // Not `process.exit`: where stderr is a pipe written asynchronously (on macOS, measured), exiting
  // at once can cut the list short. Setting the code lets Node finish writing first.
  process.exitCode = 1
} else {
  console.log(
    'No tracked source or test file holds a double assertion that is not on the baseline.'
  )
}
