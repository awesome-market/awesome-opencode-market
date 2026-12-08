/** audit #3 fresh round (verification-flow, round 7):
 *  host-bump amnesty for terminal failures — a 'failed' slot with its retry
 *  budget spent on an OLD host re-enters the queue once per OPENCODE_VERSION
 *  bump (the failure was measured on a runtime users no longer run). Same
 *  honesty rules as hostStale: 'unknown' host ≠ provably stale, 'structure'-
 *  level fails never ran the host, concern verdicts still veto. */
import { describe, it, expect } from 'vitest'
import { verifyQueued, planTargets } from '../pipeline/verify/plan.ts'
import { OPENCODE_VERSION } from '../pipeline/publish/merge.ts'
import { HARNESS_GEN } from '../pipeline/verify/verify.ts'
import { latestVerdicts, latestHumanVerdicts } from '../pipeline/verdicts.ts'
import type { AiVerdict, PluginEntry } from '../src/schema.ts'

const entry = (over: Partial<PluginEntry> = {}): PluginEntry => ({
  name: 'p', slug: 'o/p', aliases: [], type: 'plugin', discoveredVia: ['npm-keyword'],
  source: { kind: 'npm', id: 'p' }, description: { en: '' }, category: [],
  license: null, deprecated: false, replacement: null, deprecatedMessage: null,
  createdAt: null, modifiedAt: null, maintainers: [], distTags: {},
  firstSeenAt: 't', latestVersion: '2.0.0', publishedAt: null,
  metrics: { stars: null, npmDownloads30d: null, downloadsMonth: null, starsDelta30d: null, checkedAt: 't' },
  capabilities: { scannedAt: 't', findings: [], redFlags: [] },
  // budget burned (3 retries) on an OLD host — the amnesty case
  verification: { status: 'failed', level: 'load', opencodeVersion: 'oc-old',
    verifiedAt: '2026-01-01T00:00:00Z', retries: 3 },
  compat: {}, approval: 'approved', contains: ['plugin'],
  ...over,
})
const idx = (plugins: PluginEntry[]) =>
  ({ plugins, removed: [] }) as unknown as Parameters<typeof planTargets>[0]

describe('hostStaleFail: terminal failure on an old host re-queues once', () => {
  it('failed@3 on oc-old → queued', () => {
    expect(verifyQueued(entry())).toBe(true)
    expect(planTargets(idx([entry()])).map(t => t.name)).toEqual(['p'])
  })
  it('failed@3 on the CURRENT host → stays terminal (no amnesty needed)', () => {
    const e = entry({ verification: { status: 'failed', level: 'load', opencodeVersion: OPENCODE_VERSION, verifiedAt: 't', retries: 3, harnessGen: HARNESS_GEN } })
    expect(verifyQueued(e)).toBe(false)
  })
  it('failed with unknown host → NOT stale (unknown ≠ provably off-host)', () => {
    const e = entry({ verification: { status: 'failed', level: 'load', opencodeVersion: 'unknown', verifiedAt: 't', retries: 3, harnessGen: HARNESS_GEN } })
    expect(verifyQueued(e)).toBe(false)
  })
  it('structure-level fail on old host → stays out (never ran the host)', () => {
    const e = entry({ verification: { status: 'failed', level: 'structure', opencodeVersion: 'oc-old', verifiedAt: 't', retries: 3, harnessGen: HARNESS_GEN } })
    expect(verifyQueued(e)).toBe(false)
  })
  it('budget NOT yet spent on old host → queued via retryable anyway', () => {
    const e = entry({ verification: { status: 'failed', level: 'load', opencodeVersion: 'oc-old', verifiedAt: 't', retries: 1 } })
    expect(verifyQueued(e)).toBe(true)
  })
  it('no recorded host (pre-field legacy verdict) → stale, same rule as hostStale', () => {
    const e = entry({ verification: { status: 'failed', level: 'load', verifiedAt: '2026-01-01T00:00:00Z', retries: 3 } })
    expect(verifyQueued(e)).toBe(true)
  })
  it('a standing concern verdict still vetoes the amnesty', () => {
    const vs: AiVerdict[] = [{ name: 'p', version: '2.0.0', verdict: 'concern', at: '2026-01-02T00:00:00Z', source: 'human' }]
    expect(verifyQueued(entry(), new Date(), latestVerdicts(vs), latestHumanVerdicts(vs), new Map())).toBe(false)
  })
})

describe('harnessStaleFail + mechanical-concern exemption', () => {
  const cur: PluginEntry['verification'] = { status: 'failed', level: 'load',
    opencodeVersion: OPENCODE_VERSION, verifiedAt: '2026-01-01T00:00:00Z', retries: 3 }
  const mechConcern: AiVerdict = { name: 'p', version: '2.0.0', verdict: 'concern',
    at: '2026-01-02T00:00:00Z', source: 'ai',
    reason: '装测失败（verify render 级）：gui 渲染检查未过' }
  const curRender: PluginEntry['verification'] = { ...cur, level: 'render' }
  it('failed@3 on current host but OLD harness gen, render level → queued (amnesty)', () => {
    const e = entry({ verification: { ...curRender, harnessGen: 1 } })
    expect(verifyQueued(e)).toBe(true)
  })
  it('gen-4 scoping: LOAD-level fail on old harness gen → NOT queued (a gui-eval fix cannot flip it)', () => {
    // roll call that motivated the scope: 1743 pre-gen4 fails, only 37 render —
    // re-measuring unflippable levels is pure sandbox burn
    const e = entry({ verification: { ...cur, harnessGen: 1 } })
    expect(verifyQueued(e)).toBe(false)
    const ei = entry({ verification: { ...cur, level: 'install', harnessGen: 1 } })
    expect(verifyQueued(ei)).toBe(false)
  })
  it('failed@3 on current host and current harness gen → terminal', () => {
    const e = entry({ verification: { ...curRender, harnessGen: HARNESS_GEN } })
    expect(verifyQueued(e)).toBe(false)
  })
  it('failed@3 with NO harnessGen (legacy record), render level → treated as old → queued', () => {
    expect(verifyQueued(entry({ verification: { ...curRender } }))).toBe(true)
  })
  it('a mechanical verify-fail concern does NOT veto the amnesty — it is the measurement echoed, not a judgment', () => {
    const e = entry({ verification: { ...curRender, harnessGen: 1 } })
    const vs: AiVerdict[] = [mechConcern]
    expect(verifyQueued(e, new Date(), latestVerdicts(vs), latestHumanVerdicts(vs), new Map())).toBe(true)
  })
  it('an LLM-judged concern still vetoes — it is a judgment, not a measurement echo', () => {
    const vs: AiVerdict[] = [{ ...mechConcern, reason: '红旗在案，AI 判 concern：可疑' }]
    const e = entry({ verification: { ...curRender, harnessGen: 1 } })
    expect(verifyQueued(e, new Date(), latestVerdicts(vs), latestHumanVerdicts(vs), new Map())).toBe(false)
  })
  it('ai-look DETERMINISTIC echo (装测实测 failed) is the same mechanical echo — render amnesty requeues (surfbird deadlock class)', () => {
    // the exact shape concern-look mints: 18/29 of the gen-4 render wave was
    // deadlocked behind this being read as a judgment
    const vs: AiVerdict[] = [{ name: 'p', version: '2.0.0', verdict: 'concern',
      at: '2026-01-03T00:00:00Z', source: 'ai-look' as never,
      reason: '确定性复核坐实指控（装测实测 failed），自动结案扣押（concern-look deterministic）' }]
    const e = entry({ verification: { ...curRender, harnessGen: 1 } })
    expect(verifyQueued(e, new Date(), latestVerdicts(vs), latestHumanVerdicts(vs), new Map())).toBe(true)
  })
  it('ai-look BEHAVIORAL confirmation (oneshot/backfill with feared-behavior evidence) is a judgment — still vetoes', () => {
    const vs: AiVerdict[] = [{ name: 'p', version: '2.0.0', verdict: 'concern',
      at: '2026-01-03T00:00:00Z', source: 'ai-look' as never,
      reason: 'AI 二审坐实指控，自动结案扣押（concern-look oneshot）：已获取代码中可直接证实两处 feared behavior：probeFetch 显式 rejectUnauthorized:false' }]
    const e = entry({ verification: { ...curRender, harnessGen: 1 } })
    expect(verifyQueued(e, new Date(), latestVerdicts(vs), latestHumanVerdicts(vs), new Map())).toBe(false)
  })
  it('a mech concern on CURRENT harness gen with spent budget → still terminal (no churn)', () => {
    const e = entry({ verification: { ...curRender, harnessGen: HARNESS_GEN } })
    const vs: AiVerdict[] = [mechConcern]
    expect(verifyQueued(e, new Date(), latestVerdicts(vs), latestHumanVerdicts(vs), new Map())).toBe(false)
  })
  it('a retag-prefixed mech concern still exempts — emit() prepends the annotation', () => {
    const vs: AiVerdict[] = [{ ...mechConcern,
      reason: '同版本换包（该键曾有人工裁决，re-tag 自动重审）——装测失败（verify render 级）：渲染未过' }]
    const e = entry({ verification: { ...curRender, harnessGen: 1 } })
    expect(verifyQueued(e, new Date(), latestVerdicts(vs), latestHumanVerdicts(vs), new Map())).toBe(true)
  })
  it('a pre-gen-2 human mechanical ratification re-measures an unverified slot', () => {
    const e = entry({ name: '@mastra/opencode', verification: { status: 'unverified' } })
    const oldHuman: AiVerdict = {
      name: '@mastra/opencode', version: '2.0.0', verdict: 'concern',
      at: '2026-11-14T19:23:02.358Z', source: 'human',
      reason: '装测失败（install 级）：包无插件入口，确认非可装插件 → 维持 concern 刹车',
    }
    const vs: AiVerdict[] = [oldHuman]
    expect(verifyQueued(e, new Date(), latestVerdicts(vs), latestHumanVerdicts(vs), new Map())).toBe(true)
  })
  it('a later human mechanical concern remains terminal', () => {
    const e = entry({ name: '@mastra/opencode', verification: { status: 'unverified' } })
    const newerHuman: AiVerdict = {
      name: '@mastra/opencode', version: '2.0.0', verdict: 'concern',
      at: '2026-11-17T12:00:00Z', source: 'human',
      reason: '装测失败（install 级）：确认非可装插件 → 维持 concern 刹车',
    }
    const vs: AiVerdict[] = [newerHuman]
    expect(verifyQueued(e, new Date(), latestVerdicts(vs), latestHumanVerdicts(vs), new Map())).toBe(false)
  })
  it('a lookalike human echo outside the approved cohort remains terminal', () => {
    const e = entry({ verification: { status: 'unverified' } })
    const lookalike: AiVerdict = {
      name: 'p', version: '2.0.0', verdict: 'concern',
      at: '2026-11-14T19:23:02.358Z', source: 'human',
      reason: '装测失败（install 级）：确认非可装插件 → 维持 concern 刹车',
    }
    const vs: AiVerdict[] = [lookalike]
    expect(verifyQueued(e, new Date(), latestVerdicts(vs), latestHumanVerdicts(vs), new Map())).toBe(false)
  })
  it('gen-5 cwd-signature install failure requeues even on the current host', () => {
    const e = entry({ verification: { status: 'failed', level: 'install',
      opencodeVersion: OPENCODE_VERSION, verifiedAt: '2026-01-01T00:00:00Z', retries: 3, harnessGen: HARNESS_GEN - 1,
      logExcerpt: "NpmInstallFailedError: unknown git error\nfatal: failed to stat '/home/runner/work/repo': Permission denied" } })
    expect(verifyQueued(e)).toBe(true)
  })
  it('gen-5 scoping: an ordinary install failure without the cwd signature stays terminal', () => {
    const e = entry({ verification: { status: 'failed', level: 'install',
      opencodeVersion: OPENCODE_VERSION, verifiedAt: '2026-01-01T00:00:00Z', retries: 3, harnessGen: HARNESS_GEN - 1,
      logExcerpt: 'NpmInstallFailedError: unable to resolve dependency tree' } })
    expect(verifyQueued(e)).toBe(false)
  })
  it('the cwd signature does not requeue non-install levels — those installs already succeeded', () => {
    const e = entry({ verification: { status: 'failed', level: 'load',
      opencodeVersion: OPENCODE_VERSION, verifiedAt: '2026-01-01T00:00:00Z', retries: 3, harnessGen: HARNESS_GEN - 1,
      logExcerpt: "fatal: failed to stat '/home/runner/work/repo': Permission denied" } })
    expect(verifyQueued(e)).toBe(false)
  })
})
