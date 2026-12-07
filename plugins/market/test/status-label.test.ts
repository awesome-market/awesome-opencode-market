/** Verify label + skill-only routing: a 'verified' result at level 'structure'
 *  only checked the tarball layout and must not claim 实测可装可用; a plugin-
 *  type entry whose contains lists only the skill part must say so. */
import { describe, it, expect } from 'vitest'
import { verifyKeyOf, skillOnlyOf, type MarketEntry } from '../src/catalog.ts'

const mk = (over: Partial<MarketEntry> = {}): MarketEntry =>
  ({ name: 'p', slug: 'p', type: 'plugin', category: [], ...over }) as MarketEntry

describe('verifyKeyOf', () => {
  it('structure-level verified gets its own key', () => {
    expect(verifyKeyOf({ status: 'verified', level: 'structure' })).toBe('verifiedStructure')
  })
  it('install/load verified keeps the 实测 claim key', () => {
    expect(verifyKeyOf({ status: 'verified', level: 'load' })).toBe('verified')
    expect(verifyKeyOf({ status: 'verified', level: 'install' })).toBe('verified')
  })
  it('failed/skipped pass through; missing or unknown status is unverified', () => {
    expect(verifyKeyOf({ status: 'failed', level: 'load' })).toBe('failed')
    expect(verifyKeyOf({ status: 'skipped' })).toBe('skipped')
    expect(verifyKeyOf(undefined)).toBe('unverified')
    expect(verifyKeyOf({ status: 'weird' })).toBe('unverified')
  })
})

describe('skillOnlyOf', () => {
  it('plugin-type entry whose contains lists only skill is skill-only', () => {
    expect(skillOnlyOf(mk({ contains: ['skill'] }))).toBe(true)
  })
  it('a plugin part present, a pure skill entry, or no explicit contains is not skill-only', () => {
    expect(skillOnlyOf(mk({ contains: ['plugin', 'skill'] }))).toBe(false)
    expect(skillOnlyOf(mk({ contains: ['plugin'] }))).toBe(false)
    expect(skillOnlyOf(mk({ type: 'skill', contains: ['skill'] }))).toBe(false)
    expect(skillOnlyOf(mk({ contains: undefined }))).toBe(false)
  })
})
