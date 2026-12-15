/** Release-gate hardening regression coverage (2026-11 audit batch 2):
 *  B2 publishedAt/features no longer inherit displayed-version data on release;
 *  B3 applyMatureVerdicts normalizes pending+pendingUpdate at the source;
 *  G2 verdict.sha is checked against the slot's integrity before release;
 *  G3 first-digest bootstrap windows the backlog announce;
 *  G4 verdicts-compact drops only superseded old AI lines;
 *  G5 legacy entries upgrade on a mature pass;
 *  G6 stale approvalReason resets when a newer pass supersedes;
 *  G8 pkg@* package-level human brake;
 *  G9 verify-merge flagged-slot results land as 'skipped';
 *  L-2 held-slot pu.reason normalizes when its concern verdict is superseded;
 *  L-3 tombstone epoch — a pass predating disappearance cannot release a
 *      recreated/recycled-name entry (concerns still brake, conservatively). */
import { describe, it, expect } from 'vitest'
import { applyMatureVerdicts, digestStateOf, explainEntry, akey } from '../pipeline/verdicts.ts'
import { mergeResults } from '../pipeline/verify/merge.ts'
import type { VerifyResult } from '../pipeline/verify/verify.ts'
import { nextDigestState, renderDigest } from '../pipeline/ai/digest.ts'
import { compactLines } from '../pipeline/verdicts-compact.ts'
import { resolveVerdictEvent } from '../pipeline/human-verdict.ts'
import type { CatalogIndex, PluginEntry, AiVerdict } from '../src/schema.ts'

const mkEntry = (name: string, over: Partial<PluginEntry> = {}): PluginEntry => ({
  name, slug: name.toLowerCase(), aliases: [], type: 'plugin', discoveredVia: ['npm-keyword'],
  source: { kind: 'npm', id: name, version: '1.0.0' }, description: { en: 'd' }, category: [],
  license: 'MIT', deprecated: false, replacement: null,
  deprecatedMessage: null, createdAt: '2020-01-01', modifiedAt: null, maintainers: ['a'], distTags: { latest: '1.0.0' },
  firstSeenAt: '2026-01-01', latestVersion: '1.0.0', publishedAt: '2026-01-01',
  metrics: { stars: null, npmDownloads30d: null, downloadsMonth: null, starsDelta30d: null, checkedAt: '2026-01-01' },
  capabilities: { scannedAt: 't', rulesetVersion: 'r', findings: [], redFlags: [] },
  verification: { status: 'verified', level: 'load' }, compat: {},
  approval: 'approved',
  ...over,
})
const mkIndex = (plugins: PluginEntry[]): CatalogIndex => ({
  version: '1', generatedAt: 't', categories: {}, plugins, removed: [],
})
const mkPu = (version: string, over: Partial<NonNullable<PluginEntry['pendingUpdate']>> = {}) => ({
  version,
  capabilities: { scannedAt: 't2', rulesetVersion: 'r', findings: [], redFlags: [] },
  verification: { status: 'verified' as const, level: 'load' as const },
  heldAt: 'h',
  ...over,
})
const mkVerdict = (name: string, version: string | null, verdict: 'pass' | 'concern', at: string,
  source: 'ai' | 'human' | 'ai-look' = 'ai', reason?: string, sha?: string): AiVerdict => ({
    name, version, verdict, at, source,
    ...(reason ? { reason } : {}), ...(sha ? { sha } : {}),
  })
const DIGEST = '2026-02-01T21:00:00Z'
const BEFORE = '2026-02-01T10:00:00Z'
const AFTER = '2026-02-02T08:00:00Z'

// ————— B2: release must not resurrect displayed-version metadata —————
describe('B2: held release promotes the CANDIDATE\'s own metadata', () => {
  it('absent pu.publishedAt → null, never the old version\'s publish date', () => {
    const e = mkEntry('p', {
      publishedAt: '2020-01-01',
      pendingUpdate: mkPu('1.1.0', { integrity: 'sha512-N' }),
    })
    const v = mkVerdict('p', '1.1.0', 'pass', BEFORE)
    const [out] = applyMatureVerdicts(mkIndex([e]), [v], digestStateOf(DIGEST, [v])).index.plugins
    expect(out!.latestVersion).toBe('1.1.0')
    expect(out!.publishedAt).toBeNull()        // NOT '2020-01-01'
  })
  it('absent pu.features → empty, never the old version\'s feature set', () => {
    const e = mkEntry('p', {
      features: ['tui'],
      pendingUpdate: mkPu('1.1.0', { integrity: 'sha512-N' }),   // no features — legacy hold shape
    })
    const v = mkVerdict('p', '1.1.0', 'pass', BEFORE)
    const [out] = applyMatureVerdicts(mkIndex([e]), [v], digestStateOf(DIGEST, [v])).index.plugins
    expect(out!.features).toEqual([])          // NOT ['tui'] — verify routing stays honest
  })
  it('present pu fields still promote normally', () => {
    const e = mkEntry('p', {
      pendingUpdate: mkPu('1.1.0', { integrity: 'sha512-N', publishedAt: '2026-01-15', features: ['server'], contains: ['plugin', 'skill'] }),
    })
    const v = mkVerdict('p', '1.1.0', 'pass', BEFORE)
    const [out] = applyMatureVerdicts(mkIndex([e]), [v], digestStateOf(DIGEST, [v])).index.plugins
    expect(out!.publishedAt).toBe('2026-01-15')
    expect(out!.features).toEqual(['server'])
    expect(out!.contains).toEqual(['plugin', 'skill'])
    expect(out!.integrity).toBe('sha512-N')
  })
})

// ————— B3: brake normalizes pending+pendingUpdate at the source —————
describe('B3: pending entries never carry pendingUpdate out of applyMatureVerdicts', () => {
  it('displayed-version concern drops the stale hold (matches mergeEntries R-9)', () => {
    const e = mkEntry('p', { pendingUpdate: mkPu('2.0.0') })
    const hc = mkVerdict('p', '1.0.0', 'concern', AFTER, 'human', 'supply chain')
    const r = applyMatureVerdicts(mkIndex([e]), [hc], null)
    const out = r.index.plugins[0]!
    expect(out.approval).toBe('pending')
    expect(out.approvalReason).toBe('升级自动门禁扣押：supply chain')
    expect(out.pendingUpdate).toBeUndefined()  // was: left as an inverted shadow
    expect(r.held).toContain('p@1.0.0')
  })
  it('immature held pass + displayed brake → pending, hold dropped (its verdict survives in jsonl)', () => {
    const e = mkEntry('p', { pendingUpdate: mkPu('2.0.0') })
    const vp = mkVerdict('p', '2.0.0', 'pass', BEFORE, 'ai')          // not announced → immature
    const brake = mkVerdict('p', '1.0.0', 'concern', AFTER, 'human', 'bad maintainer')
    const r = applyMatureVerdicts(mkIndex([e]), [vp, brake], digestStateOf(DIGEST, []))
    const out = r.index.plugins[0]!
    expect(out.approval).toBe('pending')
    expect(out.pendingUpdate).toBeUndefined()
  })
  it('displayed concern brakes before the hold can release past it — "concern 立即生效"', () => {
    const e = mkEntry('p', { pendingUpdate: mkPu('2.0.0') })
    const vp = mkVerdict('p', '2.0.0', 'pass', BEFORE, 'ai')
    const stale = mkVerdict('p', '1.0.0', 'concern', AFTER, 'human', 'old-version issue')
    const r = applyMatureVerdicts(mkIndex([e]), [vp, stale], digestStateOf(DIGEST, [vp]))
    const out = r.index.plugins[0]!
    // the displayed slot judges FIRST: a concern on the version people are
    // seeing right now must take effect — releasing the hold first would
    // promote latestVersion past the concern's key and the brake would
    // land nowhere (its target replaced in the same iteration). The held
    // 2.0.0 is dropped by R-9; its mature pass stays keyed and it releases
    // when 2.0.0 re-enters as a fresh candidate.
    expect(out.approval).toBe('pending')
    expect(out.approvalReason).toBe('升级自动门禁扣押：old-version issue')
    expect(out.latestVersion).toBe('1.0.0')
    expect(out.pendingUpdate).toBeUndefined()
    expect(r.releases).toEqual([])
    expect(r.held).toContain('p@1.0.0')
  })
  it('pre-existing pending+pu input is healed even without touching verdicts', () => {
    const e = mkEntry('p', { approval: 'pending', pendingUpdate: mkPu('2.0.0') })
    const r = applyMatureVerdicts(mkIndex([e]), [mkVerdict('other', '9.9', 'pass', BEFORE)], null)
    expect(r.index.plugins[0]!.pendingUpdate).toBeUndefined()
  })
})

// ————— G2: verdict.sha must match the bytes the slot will ship —————
describe('G2: sha-pinned verdicts refuse to release retagged bytes', () => {
  it('pu release blocked when verdict.sha ≠ pu.integrity', () => {
    const e = mkEntry('p', { pendingUpdate: mkPu('1.1.0', { integrity: 'sha512-PINNED' }) })
    const v = mkVerdict('p', '1.1.0', 'pass', BEFORE, 'ai', undefined, 'sha512-OTHER')
    const r = applyMatureVerdicts(mkIndex([e]), [v], digestStateOf(DIGEST, [v]))
    expect(r.releases).toHaveLength(0)
    expect(r.index.plugins[0]!.pendingUpdate?.version).toBe('1.1.0')
  })
  it('pu releases when verdict.sha === pu.integrity', () => {
    const e = mkEntry('p', { pendingUpdate: mkPu('1.1.0', { integrity: 'sha512-X' }) })
    const v = mkVerdict('p', '1.1.0', 'pass', BEFORE, 'ai', undefined, 'sha512-X')
    const r = applyMatureVerdicts(mkIndex([e]), [v], digestStateOf(DIGEST, [v]))
    expect(r.releases).toEqual(['p@1.1.0'])
    expect(r.index.plugins[0]!.integrity).toBe('sha512-X')
  })
  it('legacy hold (no pu.integrity) is NOT false-blocked by a sha-bearing verdict', () => {
    const e = mkEntry('p', { pendingUpdate: mkPu('1.1.0') })   // no integrity field
    const v = mkVerdict('p', '1.1.0', 'pass', BEFORE, 'ai', undefined, 'sha512-X')
    const r = applyMatureVerdicts(mkIndex([e]), [v], digestStateOf(DIGEST, [v]))
    expect(r.releases).toEqual(['p@1.1.0'])   // e.integrity (old version) is NOT used as the candidate anchor
  })
  it('displayed-slot approve blocked when verdict.sha ≠ e.integrity', () => {
    const e = mkEntry('p', { approval: 'pending', integrity: 'sha512-OLD' })
    const v = mkVerdict('p', '1.0.0', 'pass', BEFORE, 'ai', undefined, 'sha512-NEW')
    const r = applyMatureVerdicts(mkIndex([e]), [v], digestStateOf(DIGEST, [v]))
    expect(r.index.plugins[0]!.approval).toBe('pending')
  })
  it('displayed-slot approve proceeds when sha matches or is absent', () => {
    const e = mkEntry('p', { approval: 'pending', integrity: 'sha512-X' })
    const v1 = mkVerdict('p', '1.0.0', 'pass', BEFORE, 'ai', undefined, 'sha512-X')
    expect(applyMatureVerdicts(mkIndex([e]), [v1], digestStateOf(DIGEST, [v1])).index.plugins[0]!.approval).toBe('approved')
    const v2 = mkVerdict('p', '1.0.0', 'pass', BEFORE)            // sha-less verdict → nothing to compare
    expect(applyMatureVerdicts(mkIndex([e]), [v2], digestStateOf(DIGEST, [v2])).index.plugins[0]!.approval).toBe('approved')
  })
})

// ————— G5: legacy entries complete the approval upgrade —————
describe('G5: legacy + mature pass → approved', () => {
  const legacy = () => mkEntry('p', { approval: 'legacy' })
  it('announced pass + verified upgrades the badge', () => {
    const v = mkVerdict('p', '1.0.0', 'pass', BEFORE, 'human')
    const r = applyMatureVerdicts(mkIndex([legacy()]), [v], digestStateOf(DIGEST, [v]))
    expect(r.index.plugins[0]!.approval).toBe('approved')
    expect(r.releases).toEqual(['p@1.0.0'])
  })
  it('unannounced pass keeps legacy (maturity gate still applies)', () => {
    const v = mkVerdict('p', '1.0.0', 'pass', BEFORE, 'human')
    const r = applyMatureVerdicts(mkIndex([legacy()]), [v], null)
    expect(r.index.plugins[0]!.approval).toBe('legacy')
  })
  it('legacy + concern still brakes into pending (pre-existing behavior kept)', () => {
    const v = mkVerdict('p', '1.0.0', 'concern', BEFORE, 'human', 'bad')
    const r = applyMatureVerdicts(mkIndex([legacy()]), [v], null)
    expect(r.index.plugins[0]!.approval).toBe('pending')
    expect(r.index.plugins[0]!.approvalReason).toBe('升级自动门禁扣押：bad')
  })
  // D3 regression: the G5 cases above hand-build `announced` via digestStateOf,
  // which bypassed the announce layer entirely — heldSlotKeys only listed
  // 'pending' display slots, so a pass on a LEGACY entry's shown version could
  // never enter `announced` and the release branch above was unreachable in
  // production. End-to-end: the real nextDigestState must announce it.
  it('a pass on a legacy display slot is announce-able end-to-end', () => {
    const idx = mkIndex([mkEntry('p', { approval: 'legacy' })])
    const v = mkVerdict('p', '1.0.0', 'pass', BEFORE, 'human')
    const day1 = nextDigestState([v], null, new Date(DIGEST), idx)
    expect(day1.announced).toContain(akey(v))
    // still inside its own render — not yet mature (objection window holds)
    expect(day1.dayAnnounced).toContain(akey(v))
    const day2 = nextDigestState([v], day1, new Date('2026-02-02T21:00:00Z'), idx)
    expect(day2.dayAnnounced).not.toContain(akey(v))
    const r = applyMatureVerdicts(idx, [v], day2)
    expect(r.index.plugins[0]!.approval).toBe('approved')
  })
})

// ————— G6: stale approvalReason resets on a superseding pass —————
describe('G6: a newer pass clears the stale concern reason', () => {
  it('mature pass → approved, reason gone entirely', () => {
    const e = mkEntry('p', { approval: 'pending', approvalReason: 'malware reported' })
    const v = mkVerdict('p', '1.0.0', 'pass', AFTER, 'human')
    const r = applyMatureVerdicts(mkIndex([e]), [v], digestStateOf(DIGEST, [v]))
    expect(r.index.plugins[0]!.approval).toBe('approved')
    expect(r.index.plugins[0]!.approvalReason).toBeUndefined()
  })
  it('immature pass → reason resets to awaiting-review, not the stale concern', () => {
    const e = mkEntry('p', { approval: 'pending', approvalReason: 'malware reported' })
    const v = mkVerdict('p', '1.0.0', 'pass', AFTER, 'human')
    const r = applyMatureVerdicts(mkIndex([e]), [v], null)   // not announced → not mature
    expect(r.index.plugins[0]!.approval).toBe('pending')
    expect(r.index.plugins[0]!.approvalReason).toBe('awaiting-review')
  })
  it('latest concern still wins — no reset', () => {
    const e = mkEntry('p', { approval: 'pending', approvalReason: 'awaiting-review' })
    const v = mkVerdict('p', '1.0.0', 'concern', AFTER, 'human', 'malware')
    const r = applyMatureVerdicts(mkIndex([e]), [v], null)
    expect(r.index.plugins[0]!.approvalReason).toBe('malware')
  })
})


// ————— high-confidence behavioral second look: user-delegated direct release —————
describe('direct ai-look release: high-confidence behavioral dismissal skips only the maturity wait', () => {
  const gated = (over: object = {}): AiVerdict => ({
    ...mkVerdict('p', '1.0.0', 'pass', AFTER, 'ai-look'),
    lookCheck: 'unsupported', lookDepth: 'fetched', claimClass: 'behavioral',
    lookConfidence: 'high', evidenceComplete: true,
    ...over,
  }) as AiVerdict

  it('unannounced high-confidence behavioral ai-look:pass releases a pending slot', () => {
    const e = mkEntry('p', { approval: 'pending', approvalReason: 'credential exfiltration suspected' })
    const r = applyMatureVerdicts(mkIndex([e]), [gated()], null)   // no digest announcement
    expect(r.index.plugins[0]!.approval).toBe('approved')
    expect(r.releases).toEqual(['p@1.0.0'])
  })

  it('medium confidence or incomplete evidence keeps the normal digest maturity gate', () => {
    for (const v of [
      gated({ lookConfidence: 'medium' }),
      gated({ evidenceComplete: false }),
    ]) {
      const e = mkEntry('p', { approval: 'pending' })
      const r = applyMatureVerdicts(mkIndex([e]), [v], null)
      expect(r.index.plugins[0]!.approval).toBe('pending')
      expect(r.releases).toEqual([])
    }
  })

  it('capability ai-look:pass keeps the digest window, then releases through the gated lane', () => {
    const v = gated({ claimClass: 'capability' })
    const e = mkEntry('p', { approval: 'pending', approvalReason: 'manifest capability mismatch' })
    const immature = applyMatureVerdicts(mkIndex([e]), [v], null)
    expect(immature.index.plugins[0]!.approval).toBe('pending')
    expect(immature.releases).toEqual([])
    const mature = applyMatureVerdicts(mkIndex([e]), [v], digestStateOf(DIGEST, [v]))
    expect(mature.index.plugins[0]!.approval).toBe('approved')
    expect(mature.releases).toEqual(['p@1.0.0'])
  })

  it('ungated ai-look:pass stays advisory even when digest-mature', () => {
    const e = mkEntry('p', { approval: 'pending', approvalReason: 'credential exfiltration suspected' })
    const ungated = mkVerdict('p', '1.0.0', 'pass', AFTER, 'ai-look')
    const r = applyMatureVerdicts(mkIndex([e]), [ungated], digestStateOf(DIGEST, [ungated]))
    expect(r.index.plugins[0]!.approval).toBe('pending')
    expect(r.releases).toEqual([])
  })

  it('direct release still fails closed on unverified bytes', () => {
    const e = mkEntry('p', { approval: 'pending', verification: { status: 'unverified' } })
    const r = applyMatureVerdicts(mkIndex([e]), [gated()], null)
    expect(r.index.plugins[0]!.approval).toBe('pending')
    expect(r.releases).toEqual([])
  })

  it('high-confidence behavioral ai-look passes may clear red flags, but never unscanned bytes', () => {
    const flagged = mkEntry('p', {
      approval: 'pending',
      capabilities: { scannedAt: 't', rulesetVersion: 'r', findings: [], redFlags: ['credential-read:package/x.js — L1: x'] },
    })
    const rf = applyMatureVerdicts(mkIndex([flagged]), [gated()], null)
    expect(rf.index.plugins[0]!.approval).toBe('approved')
    expect(rf.releases).toEqual(['p@1.0.0'])

    const unscanned = mkEntry('p', {
      approval: 'pending',
      capabilities: { scannedAt: null, rulesetVersion: 'r', findings: [], redFlags: [] },
    })
    const us = applyMatureVerdicts(mkIndex([unscanned]), [gated()], null)
    expect(us.index.plugins[0]!.approval).toBe('pending')
    expect(us.releases).toEqual([])
  })

  it('high-confidence behavioral ai-look passes never clear identity/supply-chain sec flags', () => {
    for (const flag of ['sec:name-reused', 'sec-delta:lifecycle-script']) {
      const e = mkEntry('p', {
        approval: 'pending',
        capabilities: { scannedAt: 't', rulesetVersion: 'r', findings: [], redFlags: [flag] },
      })
      const r = applyMatureVerdicts(mkIndex([e]), [gated()], null)
      expect(r.index.plugins[0]!.approval).toBe('pending')
      expect(r.releases).toEqual([])
    }
  })

  it('mechanical ai-look passes are not red-flag clearance even after maturing normally', () => {
    const e = mkEntry('p', {
      approval: 'pending',
      capabilities: { scannedAt: 't', rulesetVersion: 'r', findings: [], redFlags: ['credential-read:package/x.js — L1: x'] },
    })
    const v = gated({ claimClass: 'mechanical', lookConfidence: undefined, evidenceComplete: undefined })
    const r = applyMatureVerdicts(mkIndex([e]), [v], digestStateOf(DIGEST, [v]))
    expect(r.index.plugins[0]!.approval).toBe('pending')
    expect(r.releases).toEqual([])
  })

  it('held upgrade: unannounced high-confidence ai-look:pass releases when hard gates pass', () => {
    const e = mkEntry('p', {
      approval: 'approved', contains: ['plugin'],
      pendingUpdate: mkPu('2.0.0', {
        verification: { status: 'skipped' },   // clean skipped: trusted-upgrade fast path refuses, forcing the verdict lane
        contains: ['plugin'],
      }),
    })
    const v = { ...gated(), version: '2.0.0' } as AiVerdict
    const r = applyMatureVerdicts(mkIndex([e]), [v], null)
    expect(r.index.plugins[0]!.latestVersion).toBe('2.0.0')
    expect(r.releases).toEqual(['p@2.0.0'])
  })

  it('explainEntry mirrors the direct lane instead of reporting a spurious maturity wait', () => {
    const e = mkEntry('p', { approval: 'pending' })
    const [s] = explainEntry(e, [gated()], null)
    expect(s!.outcome).toBe('release')
    expect(s!.why).toContain('高置信 ai-look 二审 pass 直接放行')
  })

  it('explainEntry mirrors machine hard gates for ai-look passes', () => {
    const unscanned = mkEntry('p', {
      approval: 'pending',
      capabilities: { scannedAt: null, rulesetVersion: 'r', findings: [], redFlags: [] },
    })
    const [us] = explainEntry(unscanned, [gated()], null)
    expect(us!.outcome).toBe('wait')
    expect(us!.why).toContain('未扫描槽位')

    const flagged = mkEntry('p', {
      approval: 'pending',
      capabilities: { scannedAt: 't', rulesetVersion: 'r', findings: [], redFlags: ['credential-read:package/x.js — L1: x'] },
    })
    const mechanical = gated({ claimClass: 'mechanical', lookConfidence: undefined, evidenceComplete: true })
    const [fs] = explainEntry(flagged, [mechanical], digestStateOf(DIGEST, [mechanical]))
    expect(fs!.outcome).toBe('wait')
    expect(fs!.why).toContain('redFlag 槽位')

    const identity = mkEntry('p', {
      approval: 'pending',
      capabilities: { scannedAt: 't', rulesetVersion: 'r', findings: [], redFlags: ['sec:name-reused'] },
    })
    const [is] = explainEntry(identity, [gated()], null)
    expect(is!.outcome).toBe('wait')
    expect(is!.why).toContain('redFlag 槽位')
  })

  it('held upgrade: even high-confidence ai-look:pass cannot release unscanned bytes', () => {
    const e = mkEntry('p', {
      approval: 'approved',
      pendingUpdate: mkPu('2.0.0', {
        capabilities: { scannedAt: null, rulesetVersion: 'r', findings: [], redFlags: [] },
      }),
    })
    const v = { ...gated(), version: '2.0.0' } as AiVerdict
    const r = applyMatureVerdicts(mkIndex([e]), [v], null)
    expect(r.index.plugins[0]!.latestVersion).toBe('1.0.0')
    expect(r.releases).toEqual([])
  })
})

// ————— G8: pkg@* package-level brake —————
describe('G8: version:null human concern brakes the whole package', () => {
  const brake = (at = BEFORE, reason = 'malicious package') => mkVerdict('p', null, 'concern', at, 'human', reason)
  it('brakes the displayed slot of an approved entry', () => {
    const r = applyMatureVerdicts(mkIndex([mkEntry('p')]), [brake()], null)
    const out = r.index.plugins[0]!
    expect(out.approval).toBe('pending')
    expect(out.approvalReason).toBe('升级自动门禁扣押：malicious package')
  })
  it('brakes BOTH slots — the display is pulled and the hold discarded with it', () => {
    const e = mkEntry('p', { pendingUpdate: mkPu('2.0.0') })
    const r = applyMatureVerdicts(mkIndex([e]), [brake()], null)
    const out = r.index.plugins[0]!
    expect(out.approval).toBe('pending')
    expect(out.pendingUpdate).toBeUndefined()   // held slot's annotation collapses with the hold (B3)
    // the displayed slot is adjudicated first under a package brake — the
    // pull to pending makes the hold dead on arrival (R-9), so annotating
    // it would be bookkeeping on a shadow that no longer exists
    expect(r.held).toContain('p@1.0.0')
  })
  it('a mature ai pass cannot release under a package brake', () => {
    const e = mkEntry('p', { pendingUpdate: mkPu('2.0.0') })
    const vp = mkVerdict('p', '2.0.0', 'pass', AFTER, 'ai')
    const r = applyMatureVerdicts(mkIndex([e]), [brake(BEFORE), vp], digestStateOf(DIGEST, [vp]))
    expect(r.releases).toHaveLength(0)
    expect(r.index.plugins[0]!.approval).toBe('pending')
  })
  it('a NEWER human pass on a slot un-brakes only that version — the brake lands first, the lift releases on re-entry', () => {
    const e = mkEntry('p', { pendingUpdate: mkPu('2.0.0', { integrity: 'sha512-N' }) })
    const vp = mkVerdict('p', '2.0.0', 'pass', AFTER, 'human')           // after the brake
    const verdicts = [brake(BEFORE), vp]
    const digest = digestStateOf(DIGEST, [vp])
    // displayed slot judges first: the standing package brake pulls the
    // shown version to pending — the hold's lift is real but its slot dies
    // with the hold (R-9). The keyed pass survives…
    const r = applyMatureVerdicts(mkIndex([e]), verdicts, digest)
    const out = r.index.plugins[0]!
    expect(out.approval).toBe('pending')
    expect(out.pendingUpdate).toBeUndefined()
    // …and lifts the SAME package brake when 2.0.0 re-enters as the pending
    // candidate (npm still latest=2.0.0 → fresh hold → verified → release)
    const reentered = mkEntry('p', {
      approval: 'pending', approvalReason: 'malicious package',
      latestVersion: '2.0.0', verification: { status: 'verified', level: 'load' },
    })
    const r2 = applyMatureVerdicts(mkIndex([reentered]), verdicts, digest)
    expect(r2.index.plugins[0]!.approval).toBe('approved')
    expect(r2.index.plugins[0]!.latestVersion).toBe('2.0.0')
  })
  it('an OLDER human pass on a slot does not lift the brake', () => {
    const e = mkEntry('p', { pendingUpdate: mkPu('2.0.0') })
    const vp = mkVerdict('p', '2.0.0', 'pass', BEFORE, 'human')          // before the brake at AFTER
    const r = applyMatureVerdicts(mkIndex([e]), [brake(AFTER), vp], digestStateOf(DIGEST, [vp]))
    expect(r.releases).toHaveLength(0)
    expect(r.index.plugins[0]!.approval).toBe('pending')
  })
  it('a newer package-level pass dissolves the brake entirely', () => {
    const unbrake = mkVerdict('p', null, 'pass', AFTER, 'human', 'all clear')
    const r = applyMatureVerdicts(mkIndex([mkEntry('p', { approval: 'pending', approvalReason: 'malicious package' })]),
      [brake(BEFORE), unbrake], null)
    // brake dissolved → slot verdicts evaluate normally; no pass on 1.0.0 → stays pending but reason resets
    expect(r.index.plugins[0]!.approvalReason).toBe('awaiting-review')
  })
  it('github-kind entries keep working — the null key IS their slot', () => {
    const e = mkEntry('o/r', { latestVersion: null, approval: 'approved', source: { kind: 'github', id: 'o/r' } })
    const hc = mkVerdict('o/r', null, 'concern', BEFORE, 'human', 'bad repo')
    const r = applyMatureVerdicts(mkIndex([e]), [hc], null)
    expect(r.index.plugins[0]!.approval).toBe('pending')
    expect(r.index.plugins[0]!.approvalReason).toBe('升级自动门禁扣押：bad repo')
  })
})

// ————— G3: bootstrap windows the backlog announce —————
describe('G3: first digest announces only the recent window', () => {
  const now = new Date('2026-02-20T21:00:00Z')
  const old = mkVerdict('p', '1.0.0', 'pass', '2025-01-01T00:00:00Z')
  const young = mkVerdict('q', '2.0.0', 'pass', '2026-02-19T00:00:00Z')
  it('nextDigestState(prev=null) withholds verdicts older than the window', () => {
    const s = nextDigestState([old, young], null, now)
    expect(s.announced).toEqual([akey(young)])
  })
  it('the withheld backlog announces normally from the next digest', () => {
    const s1 = nextDigestState([old, young], null, now)
    const s2 = nextDigestState([old, young], s1, new Date('2026-02-21T21:00:00Z'))
    expect(s2.announced.sort()).toEqual([akey(old), akey(young)].sort())
  })
  it('a normal (non-bootstrap) render announces everything', () => {
    const prev = nextDigestState([], null, now)
    const s = nextDigestState([old, young], prev, new Date('2026-02-21T21:00:00Z'))
    expect(s.announced.sort()).toEqual([akey(old), akey(young)].sort())
  })
  it('renderDigest surfaces the withheld count in the header', () => {
    const md = renderDigest({ index: mkIndex([]), verdicts: [old, young], prev: null, now })
    expect(md).toContain('首次公告')
    expect(md).toContain('14 天')
    // and the young verdict still renders as today's announce
    expect(md).toContain('q')
    expect(md).not.toContain('| p | 1.0.0')
  })
})

// ————— G4: verdicts-compact —————
describe('G4: compaction drops only superseded old AI lines', () => {
  const NOW = Date.parse('2026-02-20T00:00:00Z')
  const line = (o: Partial<AiVerdict>) => JSON.stringify({ name: 'p', version: '1.0.0', verdict: 'pass', source: 'ai', at: '2025-01-01T00:00:00Z', ...o })
  it('drops old superseded AI lines, keeps latest-per-key + human + fresh + malformed', () => {
    const supersededOld = line({ at: '2025-01-01T00:00:00Z' })
    const supersededMid = line({ at: '2025-01-05T00:00:00Z', verdict: 'concern' })
    const human = line({ at: '2025-01-20T00:00:00Z', source: 'human', verdict: 'pass' })   // superseded too — but human ⇒ keep
    const latestOld = line({ at: '2025-02-01T00:00:00Z' })                                 // top for the key
    const freshSuperseded = line({ name: 'fresh', at: '2026-02-19T00:00:00Z' })
    const freshLatest = line({ name: 'fresh', at: '2026-02-19T01:00:00Z' })
    const malformed = '{"name":"p","version":"1.0.0","verdict":'
    const { lines, dropped } = compactLines(
      [supersededOld, supersededMid, human, latestOld, freshSuperseded, freshLatest, malformed],
      { days: 180, now: NOW })
    expect(dropped).toBe(2)                        // the two old superseded AI lines
    expect(lines).toContain(latestOld)             // latest for key — even though old
    expect(lines).toContain(human)                 // human audit trail untouched even when superseded
    expect(lines).toContain(freshSuperseded)       // inside the window — kept regardless of domination
    expect(lines).toContain(freshLatest)
    expect(lines).toContain(malformed)             // never delete what we can't parse
  })
  it('latestVerdicts/latestHumanVerdicts reconstruct identically after compaction', async () => {
    const { latestVerdicts, latestHumanVerdicts, loadVerdicts } = await import('../pipeline/verdicts.ts')
    const { mkdtempSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const raw = [
      line({ at: '2025-01-01T00:00:00Z' }), line({ at: '2025-02-01T00:00:00Z' }),
      line({ at: '2025-02-10T00:00:00Z', source: 'human', verdict: 'concern' }),
      line({ name: 'q', at: '2026-02-19T00:00:00Z' }),
    ]
    const dir = mkdtempSync(join(tmpdir(), 'vc-'))
    const f = join(dir, 'v.jsonl')
    writeFileSync(f, raw.join('\n') + '\n')
    const { lines } = compactLines(raw, { days: 180, now: NOW })
    writeFileSync(f, lines.join('\n') + '\n')
    const after = loadVerdicts(f)
    const before = raw.map(l => JSON.parse(l) as AiVerdict)
    // same keys, same winners (at is the verdict identity)
    expect([...latestVerdicts(after).values()].map(v => akey(v)).sort())
      .toEqual([...latestVerdicts(before).values()].map(v => akey(v)).sort())
    expect([...latestHumanVerdicts(after).values()].map(v => akey(v)).sort())
      .toEqual([...latestHumanVerdicts(before).values()].map(v => akey(v)).sort())
  })
})

// ————— G9: verify-merge flagged slots land 'skipped', not 'verified' —————
describe('G9: mergeResults honors the honest-label invariant', () => {
  const res = (name: string, version: string, status: 'verified' | 'failed' = 'verified'): VerifyResult => ({
    name, version, status, level: 'load', opencodeVersion: '2.3.0', verifiedAt: 't',
  })
  const flagged = () => mkEntry('p', {
    verification: { status: 'unverified' },
    capabilities: { scannedAt: 't', rulesetVersion: 'r', findings: [], redFlags: ['sec:integrity-drift'] },
  })
  it('displayed slot flagged → verified result stays verified', () => {
    const r = mergeResults(mkIndex([flagged()]), [res('p', '1.0.0')])
    expect(r.plugins[0]!.verification.status).toBe('verified')
  })
  it('held slot flagged → pu result stays verified', () => {
    const e = { ...flagged(), pendingUpdate: mkPu('2.0.0', {
      verification: { status: 'unverified' },
      capabilities: { scannedAt: 't', rulesetVersion: 'r', findings: [], redFlags: ['sec:repo-recreated'] },
    }) }
    const r = mergeResults(mkIndex([e]), [res('p', '2.0.0')])
    expect(r.plugins[0]!.pendingUpdate!.verification.status).toBe('verified')
    // the displayed slot's own unverified state is untouched by the held write
    expect(r.plugins[0]!.verification.status).toBe('unverified')
  })
  it('failed keeps its real outcome even on a flagged slot', () => {
    const r = mergeResults(mkIndex([flagged()]), [res('p', '1.0.0', 'failed')])
    expect(r.plugins[0]!.verification.status).toBe('failed')
  })
  it('unflagged slot still lands verified', () => {
    const r = mergeResults(mkIndex([mkEntry('p', { verification: { status: 'unverified' } })]), [res('p', '1.0.0')])
    expect(r.plugins[0]!.verification.status).toBe('verified')
  })
  it('per-row jobUrl overrides the run-level runUrl param', () => {
    const withJob = { ...res('p', '1.0.0'), jobUrl: 'https://example.com/run/1/job/42' }
    const r = mergeResults(mkIndex([mkEntry('p', { verification: { status: 'unverified' } })]), [withJob], 'https://example.com/run/1')
    expect(r.plugins[0]!.verification.runUrl).toBe('https://example.com/run/1/job/42')
    const noJob = mergeResults(mkIndex([mkEntry('p', { verification: { status: 'unverified' } })]), [res('p', '1.0.0')], 'https://example.com/run/1')
    expect(noJob.plugins[0]!.verification.runUrl).toBe('https://example.com/run/1')
  })
})

// ————— explainEntry mirrors the new gates —————
describe('explainEntry: package brake and sha-mismatch are explained, not hidden', () => {
  it('package brake shows up as the slot verdict with the prefix', () => {
    const e = mkEntry('p')
    const brake = mkVerdict('p', null, 'concern', BEFORE, 'human', 'bad pkg')
    const [s] = explainEntry(e, [brake], null)
    expect(s).toMatchObject({ outcome: 'brake', verdict: 'concern' })
    expect(s!.why).toContain('包级刹车')
  })
  it('sha mismatch reports the pin disagreement', () => {
    const e = mkEntry('p', { approval: 'pending', integrity: 'sha512-OLD' })
    const v = mkVerdict('p', '1.0.0', 'pass', BEFORE, 'ai', undefined, 'sha512-NEW')
    const [s] = explainEntry(e, [v], digestStateOf(DIGEST, [v]))
    expect(s!.outcome).toBe('wait')
    expect(s!.why).toContain('integrity')
  })
})

// ————— pkg@* resolution —————
describe('pkg@* resolves to the package-scope sentinel', () => {
  const ev = (over: object = {}) => ({
    event: 'issue_comment', action: 'created', issueTitle: 'some issue', issueBody: '',
    commentBody: '/concern pkg@* malware', label: '', issueNumber: 1, actor: 'a', ...over,
  })
  it('comment arg preserves *', () => {
    expect(resolveVerdictEvent(ev())).toMatchObject({ name: 'pkg', ver: '*', verdict: 'concern' })
  })
  it('comment arg preserves * on a pass too', () => {
    expect(resolveVerdictEvent(ev({ commentBody: '/approve pkg@* all clear' }))).toMatchObject({ name: 'pkg', ver: '*', verdict: 'pass' })
  })
  it('version field * in the concern form survives', () => {
    const r = resolveVerdictEvent({
      event: 'issues', action: 'opened', issueTitle: '[concern] x', actor: 'a', issueNumber: 1, label: '',
      commentBody: '',
      issueBody: '### npm 包名或 owner/repo\n\npkg\n\n### 版本（可留空）\n\n*\n\n### 操作 / Action\n\n拦截 (concern)\n\n### 理由 / Reason\n\nbad',
    })
    expect(r).toMatchObject({ name: 'pkg', ver: '*' })
  })
  it('blank version still resolves empty (unchanged old behavior)', () => {
    expect(resolveVerdictEvent(ev({ commentBody: '/concern pkg bad' })).ver).toBe('')
  })
})

// ————— L-2: held-slot reason mirror of the displayed slot's G6 reset —————
describe('L-2: pu.reason normalizes when its governing concern is superseded', () => {
  // 'skipped' verification keeps these holds off the trusted-upgrade fast
  // path (strictly 'verified' required) so the verdict-path reason
  // normalization under test still applies — a mature pass WOULD release a
  // skipped slot via RELEASABLE, only the immature one stays held
  const heldPu = (reason?: string) => mkPu('2.0.0', {
    reason,
    verification: { status: 'skipped' as const },
  })
  it('a newer (still-immature) pass resets a stale concern reason on the held slot', () => {
    const v = [
      mkVerdict('p', '2.0.0', 'concern', '2026-01-30T10:00:00Z', 'human', 'flagged'),
      mkVerdict('p', '2.0.0', 'pass', '2026-02-01T10:00:00Z', 'human'),
    ]
    // announced TODAY → still inside the objection window → not mature, the
    // hold stays — but its reason must not keep claiming the dead concern
    const r = applyMatureVerdicts(
      mkIndex([mkEntry('p', { pendingUpdate: heldPu('flagged') })]),
      v, digestStateOf(DIGEST, v, v.map(akey)))
    const e = r.index.plugins[0]!
    expect(e.latestVersion).toBe('1.0.0')
    expect(e.pendingUpdate?.reason).toBe('awaiting-review')
  })
  it('a still-governing concern keeps annotating (no reset)', () => {
    const v = [mkVerdict('p', '2.0.0', 'concern', '2026-02-01T10:00:00Z', 'human', 'still bad')]
    const r = applyMatureVerdicts(
      mkIndex([mkEntry('p', { pendingUpdate: mkPu('2.0.0') })]), v, digestStateOf(DIGEST, v))
    expect(r.index.plugins[0]!.pendingUpdate?.reason).toBe('still bad')
    expect(r.held).toEqual(['p@2.0.0'])
  })
  it('idempotent: a second apply leaves the normalized reason alone', () => {
    const v = [mkVerdict('p', '2.0.0', 'pass', '2026-02-01T10:00:00Z', 'human')]
    const once = applyMatureVerdicts(
      mkIndex([mkEntry('p', { pendingUpdate: heldPu('flagged') })]),
      v, digestStateOf(DIGEST, v, v.map(akey)))
    const twice = applyMatureVerdicts(once.index, v, digestStateOf(DIGEST, v, v.map(akey)))
    expect(twice.index.plugins[0]).toEqual(once.index.plugins[0])
  })
})

// ————— L-3: tombstone epoch — a pass predating disappearance judged a different object —————
describe('L-3: pass predating disappearance does not govern a re-entered entry', () => {
  const tomb = (disappearedAt: string, name = 'p') =>
    ({ slug: name.toLowerCase(), name, disappearedAt, reason: 'npm-404' as const })
  const pendingEntry = () => mkEntry('p', { approval: 'pending', approvalReason: 'awaiting-review' })
  const OLD_PASS = mkVerdict('p', '1.0.0', 'pass', '2026-01-20T10:00:00Z', 'human')

  it('stale pass (pre-tombstone) does not release a pending re-entry', () => {
    const idx = { ...mkIndex([pendingEntry()]), removed: [tomb('2026-02-01T00:00:00Z')] }
    const r = applyMatureVerdicts(idx, [OLD_PASS], digestStateOf(DIGEST, [OLD_PASS]))
    expect(r.releases).toEqual([])
    expect(r.index.plugins[0]!.approval).toBe('pending')
  })
  it('a fresh pass (post-tombstone) still releases — the epoch is not a freeze', () => {
    const v = mkVerdict('p', '1.0.0', 'pass', '2026-02-02T10:00:00Z', 'human')
    const idx = { ...mkIndex([pendingEntry()]), removed: [tomb('2026-02-01T00:00:00Z')] }
    const r = applyMatureVerdicts(idx, [v], digestStateOf(DIGEST, [v]))
    expect(r.releases).toEqual(['p@1.0.0'])
  })
  it('a stale CONCERN still brakes — a recycled name inherits distrust', () => {
    const c = mkVerdict('p', '1.0.0', 'concern', '2026-01-20T10:00:00Z', 'human', 'was bad')
    const idx = { ...mkIndex([pendingEntry()]), removed: [tomb('2026-02-01T00:00:00Z')] }
    const r = applyMatureVerdicts(idx, [c], digestStateOf(DIGEST, [c]))
    expect(r.index.plugins[0]!.approvalReason).toBe('was bad')
    expect(r.held).toEqual(['p@1.0.0'])
  })
  it('no tombstone → the same pass still works (no regression on live entries)', () => {
    const idx = mkIndex([pendingEntry()])
    const r = applyMatureVerdicts(idx, [OLD_PASS], digestStateOf(DIGEST, [OLD_PASS]))
    expect(r.releases).toEqual(['p@1.0.0'])
  })
  it('stale pass on a HELD slot does not release it either', () => {
    const v = mkVerdict('p', '2.0.0', 'pass', '2026-01-20T10:00:00Z', 'human')
    const idx = {
      ...mkIndex([mkEntry('p', {
        // 'skipped' keeps the hold off the trusted-upgrade fast path so the
        // epoch gate under test is what decides — a clean+verified hold
        // would release on mechanical evidence alone, no verdict needed
        pendingUpdate: mkPu('2.0.0', { verification: { status: 'skipped' } }),
      })]),
      removed: [tomb('2026-02-01T00:00:00Z')],
    }
    const r = applyMatureVerdicts(idx, [v], digestStateOf(DIGEST, [v]))
    expect(r.releases).toEqual([])
    expect(r.index.plugins[0]!.pendingUpdate?.version).toBe('2.0.0')
  })
  it('tombstone name match is case-insensitive (recycled repo names)', () => {
    const v = mkVerdict('Owner/Repo', null, 'pass', '2026-01-20T10:00:00Z', 'human')
    const idx = {
      ...mkIndex([mkEntry('Owner/Repo', {
        source: { kind: 'github', id: 'x', version: 'abc' }, latestVersion: null, approval: 'pending',
      })]),
      removed: [tomb('2026-02-01T00:00:00Z', 'owner/repo')],
    }
    const r = applyMatureVerdicts(idx, [v], digestStateOf(DIGEST, [v]))
    expect(r.releases).toEqual([])
  })
  it('explainEntry reports the epoch, not a misleading gate', () => {
    const s = explainEntry(
      mkEntry('p', { approval: 'pending' }), [OLD_PASS], digestStateOf(DIGEST, [OLD_PASS]),
      [tomb('2026-02-01T00:00:00Z')])
    expect(s[0]!.outcome).toBe('wait')
    expect(s[0]!.why).toContain('上一个同名对象')
  })
})

// ————— no grandfather fast-track: objection window applies to every AI pass —————
describe('grandfather fast-track removed (age+stars are manufacturable)', () => {
  const stars = (n: number | null) => ({ stars: n, npmDownloads30d: null, downloadsMonth: null, starsDelta30d: null, checkedAt: 'x' })
  const pending = (over: Partial<PluginEntry> = {}) => mkEntry('p', { approval: 'pending', ...over })
  const pass = () => mkVerdict('p', '1.0.0', 'pass', BEFORE)

  it('old + starred pending entry still WAITS — no digest, no release', () => {
    const e = pending({ metrics: stars(48) })
    const r = applyMatureVerdicts(mkIndex([e]), [pass()], null)
    expect(r.index.plugins[0]!.approval).toBe('pending')
    expect(r.releases).toEqual([])
  })
  it('old + starred announced today still waits for the window to elapse', () => {
    const e = pending({ metrics: stars(48) })
    const v = pass()
    const r = applyMatureVerdicts(mkIndex([e]), [v], digestStateOf(DIGEST, [v], [akey(v)]))
    expect(r.index.plugins[0]!.approval).toBe('pending')
  })
  it('fresh package (<30d) still waits for announcement', () => {
    const e = pending({ createdAt: new Date(Date.now() - 5 * 86400000).toISOString(), metrics: stars(48) })
    expect(applyMatureVerdicts(mkIndex([e]), [pass()], null).index.plugins[0]!.approval).toBe('pending')
  })
  it('stars are irrelevant — old + <10★ waits like everything else', () => {
    const e = pending({ metrics: stars(9) })
    expect(applyMatureVerdicts(mkIndex([e]), [pass()], null).index.plugins[0]!.approval).toBe('pending')
  })
  it('null stars still waits (unverifiable popularity stays in the window)', () => {
    expect(applyMatureVerdicts(mkIndex([pending()]), [pass()], null).index.plugins[0]!.approval).toBe('pending')
  })
  it('old + starred but RED-FLAGGED → ai pass still ignored', () => {
    const e = pending({ metrics: stars(48), capabilities: { scannedAt: 't', rulesetVersion: 'r', findings: ['x'], redFlags: ['network-call:a.ts'] } })
    expect(applyMatureVerdicts(mkIndex([e]), [pass()], null).index.plugins[0]!.approval).toBe('pending')
  })
  it('old + starred but verify=failed → still not releasable', () => {
    const e = pending({ metrics: stars(48), verification: { status: 'failed', level: 'load' } })
    expect(applyMatureVerdicts(mkIndex([e]), [pass()], null).index.plugins[0]!.approval).toBe('pending')
  })
  it('held pendingUpdate on old + starred does NOT skip — promotions keep the window', () => {
    // 'skipped' keeps the hold off the trusted-upgrade fast path (verified-only)
    // so this test isolates the window rule: an immature pass cannot promote
    const e = mkEntry('p', { metrics: stars(48), pendingUpdate: mkPu('1.1.0', { verification: { status: 'skipped', level: 'load' } }) })
    const r = applyMatureVerdicts(mkIndex([e]), [mkVerdict('p', '1.1.0', 'pass', BEFORE)], null)
    expect(r.index.plugins[0]!.latestVersion).toBe('1.0.0')
    expect(r.index.plugins[0]!.pendingUpdate?.version).toBe('1.1.0')
  })
  it('github-kind old + starred pending still waits without announcement', () => {
    const e = pending({
      source: { kind: 'github', id: 'o/r', repo: 'o/r', version: 'abc123' },
      latestVersion: null, metrics: stars(48),
    })
    const v = mkVerdict('p', null, 'pass', BEFORE)
    expect(applyMatureVerdicts(mkIndex([e]), [v], null).index.plugins[0]!.approval).toBe('pending')
  })
  it('explainEntry reports the wait — no exemption text', () => {
    const s = explainEntry(
      mkEntry('p', { approval: 'pending', metrics: stars(48) }), [pass()], null)
    expect(s[0]!.outcome).toBe('wait')
    expect(s[0]!.why).toContain('未成熟')
  })
})

// ————— full-run fast maturity: ≥30d packages release same-day, opt-in only —————
describe('full-run fast maturity (opts.fastMatureAgeMs)', () => {
  const AGE = 30 * 24 * 60 * 60 * 1000
  const OPTS = { fastMatureAgeMs: AGE }
  const stars = (n: number | null) => ({ stars: n, npmDownloads30d: null, downloadsMonth: null, starsDelta30d: null, checkedAt: 'x' })
  const pending = (over: Partial<PluginEntry> = {}) => mkEntry('p', { approval: 'pending', ...over })
  const pass = () => mkVerdict('p', '1.0.0', 'pass', BEFORE)
  // announced TODAY: akey sits in dayAnnounced — the objection window is open
  const announcedToday = (v: AiVerdict) => digestStateOf(DIGEST, [v], [akey(v)])

  it('old + 0-star + announced today → releases under the flag', () => {
    const e = pending({ metrics: stars(0) })
    const v = pass()
    const r = applyMatureVerdicts(mkIndex([e]), [v], announcedToday(v), OPTS)
    expect(r.index.plugins[0]!.approval).toBe('approved')
    expect(r.releases).toEqual(['p@1.0.0'])
  })
  it('same slot WITHOUT the flag → window still applies (daily folds unchanged)', () => {
    const e = pending({ metrics: stars(0) })
    const v = pass()
    expect(applyMatureVerdicts(mkIndex([e]), [v], announcedToday(v)).index.plugins[0]!.approval).toBe('pending')
  })
  it('a <30d package keeps the window even under the flag', () => {
    const e = pending({ createdAt: new Date(Date.now() - 5 * 86400000).toISOString(), metrics: stars(0) })
    const v = pass()
    expect(applyMatureVerdicts(mkIndex([e]), [v], announcedToday(v), OPTS).index.plugins[0]!.approval).toBe('pending')
  })
  it('missing createdAt fails closed — unverifiable age stays in the window', () => {
    const e = pending({ createdAt: null, metrics: stars(0) })
    const v = pass()
    expect(applyMatureVerdicts(mkIndex([e]), [v], announcedToday(v), OPTS).index.plugins[0]!.approval).toBe('pending')
  })
  it('a NEVER-announced pass does not fast-release — 公示后 is required', () => {
    const e = pending({ metrics: stars(0) })
    const v = pass()
    expect(applyMatureVerdicts(mkIndex([e]), [v], null, OPTS).index.plugins[0]!.approval).toBe('pending')
  })
  it('verify=failed is still not releasable — the flag only waives the window', () => {
    const e = pending({ metrics: stars(0), verification: { status: 'failed', level: 'load' } })
    const v = pass()
    expect(applyMatureVerdicts(mkIndex([e]), [v], announcedToday(v), OPTS).index.plugins[0]!.approval).toBe('pending')
  })
  it('sec:maintainer-changed keeps the window — hijack shape is exempt', () => {
    const e = pending({
      metrics: stars(0),
      capabilities: { scannedAt: 't', rulesetVersion: 'r', findings: ['sec:maintainer-changed'], redFlags: [] },
    })
    const v = pass()
    expect(applyMatureVerdicts(mkIndex([e]), [v], announcedToday(v), OPTS).index.plugins[0]!.approval).toBe('pending')
  })
  it('a hollow ai pass on a red-flagged entry stays ignored under the flag', () => {
    const e = pending({
      metrics: stars(0),
      capabilities: { scannedAt: 't', rulesetVersion: 'r', findings: [], redFlags: ['network-call:a.ts'] },
    })
    const v = pass()
    expect(applyMatureVerdicts(mkIndex([e]), [v], announcedToday(v), OPTS).index.plugins[0]!.approval).toBe('pending')
  })
  it('held pendingUpdate keeps its window under the flag — promotions are exempt', () => {
    // 'skipped' keeps the hold off the trusted-upgrade fast path (verified-only)
    const e = mkEntry('p', { metrics: stars(0), pendingUpdate: mkPu('1.1.0', { verification: { status: 'skipped', level: 'load' } }) })
    const v = mkVerdict('p', '1.1.0', 'pass', BEFORE)
    const r = applyMatureVerdicts(mkIndex([e]), [v], announcedToday(v), OPTS)
    expect(r.index.plugins[0]!.latestVersion).toBe('1.0.0')
    expect(r.index.plugins[0]!.pendingUpdate?.version).toBe('1.1.0')
  })
  it('github-kind old entry releases under the flag (skipped verification is releasable)', () => {
    const e = pending({
      source: { kind: 'github', id: 'o/r', repo: 'o/r', version: 'abc123' },
      latestVersion: null, metrics: stars(0),
      verification: { status: 'skipped', level: 'load' },
    })
    const v = mkVerdict('p', null, 'pass', BEFORE)
    const r = applyMatureVerdicts(mkIndex([e]), [v], announcedToday(v), OPTS)
    expect(r.index.plugins[0]!.approval).toBe('approved')
  })
})


// ————— trusted-upgrade fast path (TRUSTED-UPGRADE-PLAN §6) —————
// approved + npm + clean scan + strictly-verified hold + no standing
// objection → releases without the verdict maturity window. 'concern'
// (slot or package brake, ai or human) is the ONLY verdict that still
// blocks; pending/legacy admission review is untouched.
describe('trusted-upgrade fast path: mechanical gates + no objection → release', () => {
  const held = (over: Partial<PluginEntry> = {}) =>
    mkEntry('p', { pendingUpdate: mkPu('2.0.0'), ...over })
  const puSlot = (e: Parameters<typeof explainEntry>[0], verdicts: AiVerdict[] = [], digest = null) =>
    explainEntry(e, verdicts, digest).find(s => s.slot === 'pendingUpdate')!

  it('1. zero verdicts (daemon-dead shape) → fast-path release', () => {
    const r = applyMatureVerdicts(mkIndex([held()]), [], null)
    const out = r.index.plugins[0]!
    expect(out.latestVersion).toBe('2.0.0')
    expect(out.pendingUpdate).toBeUndefined()
    expect(out.source.version).toBe('2.0.0')       // promotePu promoted the candidate's anchor
    expect(r.releases).toEqual(['p@2.0.0'])
    expect(r.fastReleases).toEqual(['p@2.0.0'])
    expect(r.held).toEqual([])
  })
  it('2. immature ai pass → still fast-path release (pass is not an objection)', () => {
    const v = mkVerdict('p', '2.0.0', 'pass', BEFORE, 'ai')   // never announced
    const r = applyMatureVerdicts(mkIndex([held()]), [v], null)
    expect(r.releases).toEqual(['p@2.0.0'])
    expect(r.fastReleases).toEqual(['p@2.0.0'])
  })
  it('3. ai concern on the hold → still held (objection stays human)', () => {
    const v = mkVerdict('p', '2.0.0', 'concern', BEFORE, 'ai', 'suspicious')
    const r = applyMatureVerdicts(mkIndex([held()]), [v], null)
    expect(r.releases).toEqual([])
    expect(r.fastReleases).toEqual([])
    expect(r.index.plugins[0]!.pendingUpdate?.reason).toBe('suspicious')
    expect(r.held).toEqual(['p@2.0.0'])
  })
  it('4a. human concern on the held slot → held', () => {
    const v = mkVerdict('p', '2.0.0', 'concern', BEFORE, 'human', 'bad actor')
    const r = applyMatureVerdicts(mkIndex([held()]), [v], null)
    expect(r.releases).toEqual([])
    expect(r.index.plugins[0]!.pendingUpdate?.reason).toBe('bad actor')
  })
  it('4b. package-level human brake → entry pending, hold dropped (R-9)', () => {
    const v = mkVerdict('p', null, 'concern', BEFORE, 'human', 'malicious package')
    const r = applyMatureVerdicts(mkIndex([held()]), [v], null)
    const out = r.index.plugins[0]!
    expect(r.releases).toEqual([])
    expect(out.approval).toBe('pending')
    expect(out.pendingUpdate).toBeUndefined()
    expect(r.held).toEqual(['p@1.0.0'])
  })
  it('5. red-flagged hold → not eligible, verdict path only', () => {
    const e = held({ pendingUpdate: mkPu('2.0.0', {
      capabilities: { scannedAt: 't2', rulesetVersion: 'r', findings: [], redFlags: ['sec:x'] },
    }) })
    const r = applyMatureVerdicts(mkIndex([e]), [], null)
    expect(r.releases).toEqual([])
    expect(r.index.plugins[0]!.pendingUpdate?.version).toBe('2.0.0')
  })
  it('6. never-scanned hold (scannedAt null) → not eligible', () => {
    const e = held({ pendingUpdate: mkPu('2.0.0', {
      capabilities: { scannedAt: null, rulesetVersion: 'r', findings: [], redFlags: [] },
    }) })
    const r = applyMatureVerdicts(mkIndex([e]), [], null)
    expect(r.releases).toEqual([])
    expect(r.index.plugins[0]!.pendingUpdate?.version).toBe('2.0.0')
  })
  it('7. verification skipped/failed/unverified → not eligible', () => {
    for (const status of ['skipped', 'failed', 'unverified'] as const) {
      const e = held({ pendingUpdate: mkPu('2.0.0', { verification: { status } }) })
      const r = applyMatureVerdicts(mkIndex([e]), [], null)
      expect(r.releases).toEqual([])
      expect(r.fastReleases).toEqual([])
      expect(r.index.plugins[0]!.pendingUpdate?.version).toBe('2.0.0')
    }
  })
  it('7b. skipped + mature ai pass → releases via VERDICT path, not fastReleases', () => {
    // contains:['plugin'] — a payload-carrying skip (flag short-circuit)
    // stays releasable; the empty-payload skip is P2-blocked (see below)
    const e = held({ pendingUpdate: mkPu('2.0.0', {
      verification: { status: 'skipped' }, contains: ['plugin'],
    }) })
    const v = mkVerdict('p', '2.0.0', 'pass', BEFORE, 'ai')
    const r = applyMatureVerdicts(mkIndex([e]), [v], digestStateOf(DIGEST, [v]))
    expect(r.releases).toEqual(['p@2.0.0'])
    expect(r.fastReleases).toEqual([])   // RELEASABLE admits skipped on the verdict path only
  })
  it('8. legacy entry + clean verified hold + no verdict → automatic gate release (legacy is already live)', () => {
    const r = applyMatureVerdicts(mkIndex([held({ approval: 'legacy' })]), [], null)
    expect(r.fastReleases).toEqual(['p@2.0.0'])
    expect(r.index.plugins[0]!.latestVersion).toBe('2.0.0')
  })
  it('9. pending entry + stale hold → R-9 drops it, fast-path unreachable', () => {
    const e = mkEntry('p', { approval: 'pending', pendingUpdate: mkPu('2.0.0') })
    const r = applyMatureVerdicts(mkIndex([e]), [], null)
    expect(r.index.plugins[0]!.pendingUpdate).toBeUndefined()
    expect(r.releases).toEqual([])
    expect(r.fastReleases).toEqual([])
  })
  it('10. displayed-slot concern brakes first → entry pending, hold dropped', () => {
    const v = mkVerdict('p', '1.0.0', 'concern', BEFORE, 'human', 'displayed bad')
    const r = applyMatureVerdicts(mkIndex([held()]), [v], null)
    const out = r.index.plugins[0]!
    expect(out.approval).toBe('pending')
    expect(out.pendingUpdate).toBeUndefined()
    expect(r.fastReleases).toEqual([])
  })
  it('11. human pass + later ai pass same key → fast-path unaffected (no objection)', () => {
    const hp = mkVerdict('p', '2.0.0', 'pass', '2026-01-30T00:00:00Z', 'human')
    const ap = mkVerdict('p', '2.0.0', 'pass', '2026-02-01T00:00:00Z', 'ai')
    const r = applyMatureVerdicts(mkIndex([held()]), [hp, ap], null)
    expect(r.fastReleases).toEqual(['p@2.0.0'])
  })
  it('12. pre-tombstone pass on the hold → epoch filters it; fast-path treats as no-verdict', () => {
    const idx = {
      ...mkIndex([held()]),
      removed: [{ slug: 'p', name: 'p', disappearedAt: '2026-02-01T00:00:00Z', reason: 'npm-404' as const }],
    }
    const v = mkVerdict('p', '2.0.0', 'pass', '2026-01-20T10:00:00Z', 'human')
    const r = applyMatureVerdicts(idx, [v], digestStateOf(DIGEST, [v]))
    expect(r.fastReleases).toEqual(['p@2.0.0'])
    expect(r.index.plugins[0]!.latestVersion).toBe('2.0.0')
  })
  it('14. fastReleases classifies only fast-path promotions; verdict path stays out', () => {
    const fast = held()                                            // 'p' — no verdicts
    const verdictPath = mkEntry('q', {                              // 'q' — skipped + mature pass
      pendingUpdate: mkPu('2.0.0', {
        verification: { status: 'skipped' }, contains: ['plugin'],
      }),
    })
    const v = mkVerdict('q', '2.0.0', 'pass', BEFORE, 'ai')
    const r = applyMatureVerdicts(mkIndex([fast, verdictPath]), [v], digestStateOf(DIGEST, [v]))
    expect(r.releases.sort()).toEqual(['p@2.0.0', 'q@2.0.0'])
    expect(r.fastReleases).toEqual(['p@2.0.0'])
  })
  it('15. github-kind hold → not eligible (npm-only fast path)', () => {
    const e = mkEntry('o/r', {
      source: { kind: 'github', id: 'o/r', repo: 'o/r', version: 'abc' },
      latestVersion: null,
      pendingUpdate: mkPu('2.0.0'),
    })
    const r = applyMatureVerdicts(mkIndex([e]), [], null)
    expect(r.releases).toEqual([])
    expect(r.index.plugins[0]!.pendingUpdate?.version).toBe('2.0.0')
  })
  it('16. standing human pass → fast-path release, no maturity window needed', () => {
    const v = mkVerdict('p', '2.0.0', 'pass', BEFORE, 'human')      // unannounced
    const r = applyMatureVerdicts(mkIndex([held()]), [v], null)
    expect(r.fastReleases).toEqual(['p@2.0.0'])
  })

  it('17. red-flagged hold + flagsReviewed ai pass + payload-carrying skipped verify → fast release', () => {
    const e = held({ pendingUpdate: mkPu('2.0.0', {
      capabilities: { scannedAt: 't2', rulesetVersion: 'r', findings: [], redFlags: ['sec:x'] },
      verification: { status: 'skipped' }, contains: ['plugin'],
    }) })
    const v = { ...mkVerdict('p', '2.0.0', 'pass', BEFORE, 'ai'), flagsReviewed: true }
    const r = applyMatureVerdicts(mkIndex([e]), [v], null)
    expect(r.fastReleases).toEqual(['p@2.0.0'])
  })
  it('18. red-flagged hold + ai pass without flagsReviewed → waits for automatic re-review', () => {
    const e = held({ pendingUpdate: mkPu('2.0.0', {
      capabilities: { scannedAt: 't2', rulesetVersion: 'r', findings: [], redFlags: ['sec:x'] },
    }) })
    const v = mkVerdict('p', '2.0.0', 'pass', BEFORE, 'ai')
    const r = applyMatureVerdicts(mkIndex([e]), [v], null)
    expect(r.releases).toEqual([])
    expect(r.fastReleases).toEqual([])
    expect(r.index.plugins[0]!.pendingUpdate?.version).toBe('2.0.0')
  })
  it('19. red-flagged hold + human pass → fast release (human is informed clearance)', () => {
    const e = held({ pendingUpdate: mkPu('2.0.0', {
      capabilities: { scannedAt: 't2', rulesetVersion: 'r', findings: [], redFlags: ['sec:x'] },
    }) })
    const v = mkVerdict('p', '2.0.0', 'pass', BEFORE, 'human')
    const r = applyMatureVerdicts(mkIndex([e]), [v], null)
    expect(r.fastReleases).toEqual(['p@2.0.0'])
  })

  describe('explainEntry mirrors the fast path', () => {
    it('verified + no objection → release, 免裁决放行', () => {
      const s = puSlot(held())
      expect(s!.outcome).toBe('release')
      expect(s!.why).toContain('免裁决')
      expect(s!.why).toContain('免人工')
    })
    it('unverified/failed → wait on verify, not on a verdict', () => {
      for (const status of ['unverified', 'failed'] as const) {
        const e = held({ pendingUpdate: mkPu('2.0.0', { verification: { status } }) })
        const s = puSlot(e)
        expect(s!.outcome).toBe('wait')
        expect(s!.why).toContain('verify')
      }
    })
    it('skipped → falls through to the verdict chain (none without a verdict)', () => {
      const e = held({ pendingUpdate: mkPu('2.0.0', { verification: { status: 'skipped' } }) })
      expect(puSlot(e).outcome).toBe('none')
    })
    it('concern → concern outcome unchanged (objection still reported)', () => {
      const v = mkVerdict('p', '2.0.0', 'concern', BEFORE, 'ai', 'nope')
      expect(puSlot(held(), [v]).outcome).toBe('concern')
    })
    it('red-flagged holds wait for the automatic AI flag gate; unscanned stays off-path', () => {
      const flagged = held({ pendingUpdate: mkPu('2.0.0', {
        capabilities: { scannedAt: 't2', rulesetVersion: 'r', findings: [], redFlags: ['x'] },
      }) })
      const unscanned = held({ pendingUpdate: mkPu('2.0.0', {
        capabilities: { scannedAt: null, rulesetVersion: 'r', findings: [], redFlags: [] },
      }) })
      expect(puSlot(flagged).outcome).toBe('wait')
      expect(puSlot(flagged).why).toContain('AI 红旗复核')
      expect(puSlot(unscanned).outcome).toBe('none')
    })
    it('legacy entry → same automatic gate (legacy is already live)', () => {
      expect(puSlot(held({ approval: 'legacy' })).outcome).toBe('release')
    })
  })
})

// ————— SEO-SQUAT-FILTER §6 (P2): npm skipped+empty-payload cannot approve —————
describe('P2: displayed-slot release requires a real measurement on empty npm payloads', () => {
  const pending = (over: Partial<PluginEntry> = {}) =>
    mkEntry('p', { approval: 'pending', ...over })
  const maturePass = () => mkVerdict('p', '1.0.0', 'pass', BEFORE)

  it('npm pending + skipped + contains=[] → stays pending (skip certifies nothing)', () => {
    const r = applyMatureVerdicts(mkIndex([pending({
      contains: [], verification: { status: 'skipped' },
    })]), [maturePass()], digestStateOf(DIGEST, [maturePass()]))
    expect(r.index.plugins[0]!.approval).toBe('pending')
    expect(r.releases).toEqual([])
  })
  it('npm pending + skipped + contains absent → stays pending (fail-closed)', () => {
    const r = applyMatureVerdicts(mkIndex([pending({
      verification: { status: 'skipped' },
    })]), [maturePass()], digestStateOf(DIGEST, [maturePass()]))
    expect(r.index.plugins[0]!.approval).toBe('pending')
  })
  it('npm pending + skipped + contains non-empty → approves (flag-skip stays releasable)', () => {
    const r = applyMatureVerdicts(mkIndex([pending({
      contains: ['plugin'], verification: { status: 'skipped' },
    })]), [maturePass()], digestStateOf(DIGEST, [maturePass()]))
    expect(r.index.plugins[0]!.approval).toBe('approved')
  })
  it('npm pending + verified + contains=[] → approves (verified IS the measurement)', () => {
    const r = applyMatureVerdicts(mkIndex([pending({
      contains: [], verification: { status: 'verified' },
    })]), [maturePass()], digestStateOf(DIGEST, [maturePass()]))
    expect(r.index.plugins[0]!.approval).toBe('approved')
  })
  it('github pending + skipped + contains=[] → approves (no install concept)', () => {
    const r = applyMatureVerdicts(mkIndex([pending({
      contains: [],
      source: { kind: 'github', id: 'o/r', repo: 'o/r', version: 'sha' },
      latestVersion: null,
      verification: { status: 'skipped' },
    })]), [mkVerdict('p', null, 'pass', BEFORE)], digestStateOf(DIGEST, [mkVerdict('p', null, 'pass', BEFORE)]))
    expect(r.index.plugins[0]!.approval).toBe('approved')
  })
  it('legacy npm + skipped + contains=[] → stays legacy (displayed gate is uniform)', () => {
    const leg = mkEntry('p', {
      approval: 'legacy', contains: [], verification: { status: 'skipped' },
    })
    const r = applyMatureVerdicts(mkIndex([leg]), [maturePass()], digestStateOf(DIGEST, [maturePass()]))
    expect(r.index.plugins[0]!.approval).toBe('legacy')
  })
  it('human pass does not exempt the empty-payload block (no installable = not a plugin)', () => {
    const hp = mkVerdict('p', '1.0.0', 'pass', BEFORE, 'human')
    const r = applyMatureVerdicts(mkIndex([pending({
      contains: [], verification: { status: 'skipped' },
    })]), [hp], digestStateOf(DIGEST, [hp]))
    expect(r.index.plugins[0]!.approval).toBe('pending')
  })
  // ── pendingUpdate slot: the same skip-certifies-nothing rule governs
  //    promotions — a mature pass must not display a payload-less version ──
  const heldEntry = (over: Partial<PluginEntry> = {}, puOver: Parameters<typeof mkPu>[1] = {}) =>
    mkEntry('p', {
      pendingUpdate: mkPu('2.0.0', { verification: { status: 'skipped' }, ...puOver }),
      ...over,
    })
  const puPass = () => mkVerdict('p', '2.0.0', 'pass', BEFORE)
  it('pu + skipped + contains=[] → hold stays (upgrade path P2)', () => {
    const e = heldEntry({}, { contains: [] })
    const r = applyMatureVerdicts(mkIndex([e]), [puPass()], digestStateOf(DIGEST, [puPass()]))
    expect(r.index.plugins[0]!.pendingUpdate?.version).toBe('2.0.0')
    expect(r.releases).toEqual([])
  })
  it('pu + skipped + contains absent → hold stays (fail-closed)', () => {
    const e = heldEntry()   // neither pu.contains nor e.contains set
    const r = applyMatureVerdicts(mkIndex([e]), [puPass()], digestStateOf(DIGEST, [puPass()]))
    expect(r.index.plugins[0]!.pendingUpdate?.version).toBe('2.0.0')
  })
  it('pu + skipped + contains non-empty → promotes via verdict path', () => {
    const e = heldEntry({}, { contains: ['plugin'] })
    const r = applyMatureVerdicts(mkIndex([e]), [puPass()], digestStateOf(DIGEST, [puPass()]))
    expect(r.index.plugins[0]!.latestVersion).toBe('2.0.0')
    expect(r.releases).toEqual(['p@2.0.0'])
  })
  it('pu + skipped + pu.contains absent falls back to e.contains (promotePu parity)', () => {
    const e = heldEntry({ contains: ['plugin'] })
    const r = applyMatureVerdicts(mkIndex([e]), [puPass()], digestStateOf(DIGEST, [puPass()]))
    expect(r.index.plugins[0]!.latestVersion).toBe('2.0.0')
  })
  it('legacy entry + pu skipped + contains=[] → hold stays (uniform across approval)', () => {
    const e = heldEntry({ approval: 'legacy' }, { contains: [] })
    const r = applyMatureVerdicts(mkIndex([e]), [puPass()], digestStateOf(DIGEST, [puPass()]))
    expect(r.index.plugins[0]!.pendingUpdate?.version).toBe('2.0.0')
  })
})
