/**
 * @fileoverview A guard in the shape the check-guard-shape spec passes: every reference it uses when
 * it checks is captured, uncurried, while the module loads; its loops are indexed; it counts string and
 * symbol keys on `Object.prototype`; and it exempts the jest key by identity, only while non-enumerable.
 *
 * @layer utils
 */

const uncurry = Function.prototype.bind.bind(Function.prototype.call) as <A extends unknown[], R>(
  fn: (...args: A) => R
) => (self: unknown, ...args: A) => R

const ROOT: object = Object.prototype
const namesOf = Object.getOwnPropertyNames
const symbolsOf = Object.getOwnPropertySymbols
const descriptorOf = Object.getOwnPropertyDescriptor
const same = Object.is
const ownsKey = uncurry(Object.prototype.hasOwnProperty as (key: PropertyKey) => boolean)
const Failure = TypeError
const fail = (message: string): Error => new Failure(message)
const JEST_PROTECT = Symbol.for('$$jest-protect-from-deletion')
const STANDARD = namesOf(ROOT).length

/** Throws when `Object.prototype` holds a key the standard realm does not. */
export function assertStandardRealmRoot(): void {
  if (namesOf(ROOT).length !== STANDARD) throw fail('a string key was planted')
  const symbols = symbolsOf(ROOT)
  for (let at = 0; at < symbols.length; at += 1) {
    const key = symbols[at] as symbol
    const descriptor = descriptorOf(ROOT, key)
    const protects =
      same(key, JEST_PROTECT) &&
      descriptor !== undefined &&
      ownsKey(descriptor, 'enumerable') &&
      descriptor.enumerable === false
    if (!protects) throw fail('a symbol key was planted')
  }
}
