export const CODES = { missing: 'MISSING' } as const
export type Code = (typeof CODES)[keyof typeof CODES]
