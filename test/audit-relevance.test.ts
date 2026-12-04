/** audit-relevance.ts pure logic: stage-1 tiering + blocklist fragment.
 *  The --fetch judge and CLI shell are v8-ignored (live network/fs). */
import { describe, it, expect } from 'vitest'
import { tierOf, stage1Buckets, blocklistFragment } from '../pipeline/audit-relevance.ts'
import type { PluginEntry } from '../src/schema.ts'

const e = (name: string, over: Partial<PluginEntry> = {}): PluginEntry => ({
  name, slug: name.toLowerCase(), aliases: [], type: 'plugin', discoveredVia: [],
  source: { kind: 'npm', id: name, version: '1.0.0' }, description: {}, category: [],
  license: null, deprecated: false, replacement: null, deprecatedMessage: null,
  createdAt: null, modifiedAt: null, maintainers: [], distTags: {},
  firstSeenAt: 't', latestVersion: '1.0.0', publishedAt: null,
  metrics: { stars: null, npmDownloads30d: null, downloadsMonth: null, starsDelta30d: null, checkedAt: 't' },
  capabilities: { scannedAt: 't', findings: [], redFlags: [] },
  verification: { status: 'verified' }, compat: {},
  approval: 'approved',
  ...over,
})
const failed = (retries = 3) => ({ status: 'failed' as const, retries })

describe('audit-relevance tierOf', () => {
  it('T1: terminal-failed + evidence-regressed finding', () => {
    const x = e('a', {
      verification: failed(3),
      capabilities: { scannedAt: 't', findings: ['sec:evidence-regressed@1.0.0'], redFlags: [] },
    })
    expect(tierOf(x)).toBe('T1')
  })
  it('T1 requires TERMINAL failure — retries<3 is still retrying → untiered', () => {
    const x = e('a', {
      verification: failed(2),
      capabilities: { scannedAt: 't', findings: ['sec:evidence-regressed@1.0.0'], redFlags: [] },
    })
    expect(tierOf(x)).toBeNull()   // retry budget unspent → not a verdict yet
  })
  it('T2: terminal-failed without the finding', () => {
    expect(tierOf(e('a', { verification: failed(3) }))).toBe('T2')
    expect(tierOf(e('a', { verification: failed() }))).toBe('T2')  // default retries=3 → terminal
  })
  it('T3: contains=[] explicit empty', () => {
    expect(tierOf(e('a', { contains: [], verification: { status: 'skipped' } }))).toBe('T3')
    // contains absent is NOT T3 — unknown ≠ empty
    expect(tierOf(e('a', { verification: { status: 'skipped' } }))).toBeNull()
    // non-empty contains is not T3
    expect(tierOf(e('a', { contains: ['plugin'], verification: { status: 'skipped' } }))).toBeNull()
  })
  it('T5: verified status', () => {
    expect(tierOf(e('a', { verification: { status: 'verified', level: 'load' } }))).toBe('T5')
  })
  it('untiered: skipped/unverified/retryable-failed without other signals', () => {
    expect(tierOf(e('a', { verification: { status: 'skipped' }, contains: ['plugin'] }))).toBeNull()
    expect(tierOf(e('a', { verification: { status: 'unverified' } }))).toBeNull()
    // retries<3 = still inside the retry budget → not terminal → untiered
    expect(tierOf(e('a', { verification: failed(1) }))).toBeNull()
    expect(tierOf(e('a', { verification: { status: 'failed' } }))).toBeNull()  // absent retries → ??0 → retryable
  })
  it('tier priority: failed+evReg beats contains/verified', () => {
    const x = e('a', {
      contains: [],
      verification: failed(3),
      capabilities: { scannedAt: 't', findings: ['sec:evidence-regressed'], redFlags: [] },
    })
    expect(tierOf(x)).toBe('T1')
  })
})

describe('audit-relevance stage1Buckets', () => {
  it('buckets by approval:tier, counts untiered', () => {
    const plugins = [
      e('a1', { verification: failed(3) }),                                        // approved:T2
      e('a2', { approval: 'legacy', verification: failed(3) }),                   // legacy:T2
      e('a3', { approval: 'pending', contains: [], verification: { status: 'skipped' } }), // pending:T3
      e('ok', { verification: { status: 'skipped' }, contains: ['plugin'] }),     // untiered
    ]
    const { buckets, untiered } = stage1Buckets(plugins)
    expect(buckets.get('approved:T2')).toHaveLength(1)
    expect(buckets.get('legacy:T2')).toHaveLength(1)
    expect(buckets.get('pending:T3')).toHaveLength(1)
    expect(untiered).toBe(1)
  })
})

describe('audit-relevance blocklistFragment', () => {
  it('lowercases, dedupes, drops comments/empties, resolves slugs', () => {
    const plugins = [e('Foo-Bar', { slug: 'foo-bar-slug' })]
    const out = blocklistFragment([' Foo-Bar ', 'FOO-BAR', '# comment', '', 'ghost-name'], plugins)
    expect(out.names).toEqual(['foo-bar', 'ghost-name'])
    expect(out.slugs).toEqual(['foo-bar-slug'])
  })
  it('emits sorted names + slugs for known entries only', () => {
    const plugins = [e('Pkg-A', { slug: 'pkga' }), e('pkg-b', { slug: 'pkgb' })]
    const out = blocklistFragment(['PKG-A', 'pkg-b', 'ghost'], plugins)
    expect(out.names).toEqual(['ghost', 'pkg-a', 'pkg-b'])
    expect(out.slugs).toEqual(['pkga', 'pkgb'])
  })
})
