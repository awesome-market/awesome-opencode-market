/** VERIFY-FAIL-RULE post-pass — runs on the merged index inside run.ts,
 *  after buildIndex (so prevVer verification restores have landed) and
 *  before the index is written.
 *
 *  Rule 1 (新入库): a PENDING npm entry whose candidate slot terminally
 *  failed verification is rejected outright — tombstoned 'filtered' with
 *  verifyFailedVersion pinning the dead version. run.ts's worker skips
 *  readmission while dist-tags.latest still equals it (same version = same
 *  dead bytes); a newer upstream version re-enters normally.
 *
 *  Rule 2 (已入库): an APPROVED/LEGACY entry whose DISPLAYED slot terminally
 *  failed verification rolls latestVersion back to the closest older
 *  packument version — the served version must be installable. The failed
 *  version joins failedVerifyVersions (hold suppression + walk exclusion),
 *  the rolled-back slot goes 'unverified' so the verify queue re-measures
 *  it, and version-scoped fields (capabilities/contains/features/compat/
 *  integrity/publishedAt) are rebuilt from that version's own tarball +
 *  manifest — never inherited from the failed version's bytes. When no
 *  older version exists the entry delists to pending (fail-closed: nothing
 *  installable is known, so nothing is served).
 *
 *  Scope guards (ops decisions):
 *  - ALL failure levels count (install/load/structure/interactive/render) —
 *    "装测失败" means the verify run failed, matching diagnose's
 *    装测失败 concern scope.
 *  - Forward-only: only failures measured at/after `since` qualify — the
 *    pre-rule failed backlog (hundreds of legacy entries) is grandfathered.
 *  - Harness-error excerpts and egress-blocked failures are excluded —
 *    infrastructure artifacts, not package evidence (same exclusions
 *    diagnose's mechTerminal applies before minting the concern).
 */
import type { PluginEntry, RemovedEntry } from '../../src/schema.ts'
import { fetchPackument, fetchTarball } from '../fetch/npm.ts'
import { scanTarball, fmtFinding } from '../scan/scan.ts'
import { RULESET_VERSION } from '../scan/rules.ts'
import { hasSkillPath } from '../discover/filter.ts'
import { detectFeatures } from '../../src/features.ts'
import { retryable } from './retryable.ts'
import { egressBlockedExcerpt } from './failExplain.ts'
import { harnessFailAmnesty } from './verify.ts'
import { versionCmp } from '../publish/merge.ts'

/** Forward-only cutoff (ISO): only verify failures measured at/after this
 *  timestamp take the reject/rollback path — the pre-rule failed backlog is
 *  grandfathered (ops decision: 只管增量, no mass action on stored failures).
 *  Bump to the actual deploy date if this lands later; VERIFY_FAIL_SINCE env
 *  overrides without a code change. */
export const VERIFY_FAIL_RULE_SINCE = '2026-12-06T00:00:00.000Z'

/** harness:true shard rows never reach index.json, but legacy records can
 *  carry the 'harness error:' excerpt prefix — the package was never
 *  measured, so it must not take the reject/rollback path (mirror of
 *  diagnose.ts isHarnessFailure). */
const isHarnessFail = (v: PluginEntry['verification'] | undefined): boolean =>
  (v?.logExcerpt ?? '').startsWith('harness error:')

/** Terminal verify failure = the attempts budget is spent and the failure
 *  is real package evidence. Retryable slots still belong to the verify
 *  loop; harness/egress artifacts belong to no verdict at all. A failure
 *  eligible for harness amnesty likewise still belongs to the verify loop:
 *  enforcement must wait for the fresh-generation measurement instead of
 *  tombstoning evidence the old harness may have minted falsely. This covers
 *  the pre-gen5 inaccessible-cwd rows whose excerpts were recorded before the
 *  harness learned to throw them as infrastructure errors. */
export const terminalVerifyFail = (v: PluginEntry['verification'] | undefined): boolean =>
  v?.status === 'failed' && !retryable(v) && !isHarnessFail(v)
  && !egressBlockedExcerpt(v.logExcerpt ?? '') && !harnessFailAmnesty(v)

/** Findings that are NOT tarball-scan output — mirror of run.ts
 *  keepFindings/keepFlags: identity/observation signals (sec:*, sec-delta:*)
 *  survive a version-slot rebuild; raw scan findings describe the OLD
 *  version's bytes and must not leak onto the rolled-back one. */
const keepFindings = (caps: PluginEntry['capabilities']): string[] =>
  caps.findings.filter(f => f.startsWith('sec:') || f.startsWith('sec-delta:'))
const keepFlags = (caps: PluginEntry['capabilities']): string[] =>
  caps.redFlags.filter(f => /^sec:[a-z-]+$/.test(f) || f.startsWith('sec-delta:'))

/** Mirror of run.ts replacementOf — kept local to avoid a run.ts import
 *  cycle (run.ts calls into this module). */
const replacementOf = (msg: string | null): string | null => {
  if (!msg) return null
  const m = msg.match(/(?:use|moved to|renamed to|install|migrate to)\s+[`'"]?(@[\w-]+\/[\w.-]+|[\w-]+)/i)
  return m?.[1] ?? null
}

export interface FailRuleDeps {
  now: string
  fetchFn?: typeof fetch | undefined
  /** ISO cutoff — only failures measured at/after this qualify (forward-only
   *  ops decision). Absent verifiedAt/unparseable → not eligible. */
  since?: string | undefined
  /** max display rollbacks per run — each costs packument + tarball + scan */
  rollbackCap?: number | undefined
  /** per-entry candidate attempts — a tarball that won't fetch/scan or yields
   *  no installable payload must not block the walk to deeper versions */
  maxAttempts?: number | undefined
  fetchPackument?: typeof fetchPackument | undefined
  fetchTarball?: typeof fetchTarball | undefined
  scanTarball?: typeof scanTarball | undefined
  log?: ((msg: string) => void) | undefined
}

export interface FailRuleResult {
  plugins: PluginEntry[]
  /** appended to index.removed in place — verify-reject tombstones */
  rejected: Map<string, string>
  rolledBack: string[]
  delisted: string[]
}

/** Build the rolled-back display slot for version `v` of entry `e`.
 *  Returns null when the version yields no installable payload or its
 *  tarball can't be scanned — the caller tries the next candidate. */
async function buildRolledBack(
  e: PluginEntry, v: string,
  pk: NonNullable<Awaited<ReturnType<typeof fetchPackument>>['pk']>,
  deps: FailRuleDeps,
): Promise<PluginEntry | null> {
  const manifest = pk.manifestOf?.[v]
  const url = pk.tarballOf[v]
  const integrity = pk.integrityOf[v]
  if (!url || !integrity) return null
  const ft = deps.fetchTarball ?? fetchTarball
  const st = deps.scanTarball ?? scanTarball
  let r: Awaited<ReturnType<typeof scanTarball>>
  try {
    r = await st(await ft(url, deps.fetchFn ? { fetchFn: deps.fetchFn } : {}))
  } catch {
    return null
  }
  // same contains/features derivation the npm worker applies to a fresh
  // candidate — scanned bytes are present, so 'plugin' requires plugin shape
  const scanFiles = r.files
  const hasSkill = hasSkillPath(new Set(scanFiles.map(f => f.replace(/^package\//, ''))))
  const feats = detectFeatures({ exports: manifest?.exports ?? null, main: manifest?.main ?? null, files: scanFiles })
  const hasEntry = !!(manifest?.main || manifest?.exports)
  const hasPluginShape = r.pluginModule || feats.includes('gui')
  const parts: NonNullable<PluginEntry['contains']> = [
    ...(hasEntry && hasPluginShape ? ['plugin' as const] : []),
    ...(hasSkill ? ['skill' as const] : []),
  ]
  // a shapeless payload is nothing installable — serving it as "the old
  // version" would just move the brokenness backwards
  if (!parts.length) return null
  return {
    ...e,
    latestVersion: v,
    publishedAt: pk.publishedOf?.[v] ?? null,
    integrity,
    compat: pk.compatOf[v] ?? {},
    features: feats,
    contains: parts,
    deprecated: !!manifest?.deprecated,
    deprecatedMessage: manifest?.deprecated ?? null,
    replacement: manifest?.deprecated ? replacementOf(manifest.deprecated) : null,
    source: { ...e.source, version: v },
    capabilities: {
      scannedAt: deps.now,
      rulesetVersion: RULESET_VERSION,
      pluginModule: r.pluginModule,
      skillPayload: hasSkill,
      findings: [...r.findings.map(x => fmtFinding(x)), ...keepFindings(e.capabilities)],
      redFlags: [...r.redFlags.map(x => fmtFinding(x)), ...keepFlags(e.capabilities)],
    },
    // the verify queue only measures the CANDIDATE slot — with no
    // pendingUpdate the entry itself is the candidate, so 'unverified'
    // re-enters planTargets and the old version earns fresh install/load
    // evidence instead of inheriting the failed version's verdict. Red
    // flags do NOT downgrade this to 'skipped' — the honest-label rule
    // reserves 'skipped' for no-payload slots; flagged payloads are
    // measured like any other and flags ride the review surface.
    verification: { status: 'unverified' },
    failedVerifyVersions: [...(e.failedVerifyVersions ?? []), e.latestVersion!].slice(-32),
    // pendingUpdate deliberately untouched: a live hold on a DIFFERENT
    // version keeps its own review lifecycle; the condemned displayed
    // version simply leaves both slots (its evidence stays in verdicts and
    // verify-logs)
  }
}

export async function applyVerifyFailRules(
  plugins: PluginEntry[],
  removed: RemovedEntry[],
  deps: FailRuleDeps,
): Promise<FailRuleResult> {
  const since = deps.since
  const cap = deps.rollbackCap ?? 10
  const maxAttempts = deps.maxAttempts ?? 8
  const fp = deps.fetchPackument ?? fetchPackument
  const log = deps.log ?? (() => {})
  const sinceMs = since ? Date.parse(since) : NaN
  const eligible = (v: PluginEntry['verification']): boolean =>
    terminalVerifyFail(v)
    && (Number.isNaN(sinceMs)
      || (!!v?.verifiedAt && Date.parse(v.verifiedAt) >= sinceMs))
  const rejected = new Map<string, string>()
  const rolledBack: string[] = []
  const delisted: string[] = []
  let rollbacks = 0
  const out: PluginEntry[] = []

  for (const e of plugins) {
    if (!eligible(e.verification)) { out.push(e); continue }
    const failedVer = e.latestVersion

    // rule 1 — pending admission refused outright. Only npm-kind carries a
    // version the tombstone marker can pin; github-kind pending failures
    // stay pending (no version to block readmission on — deferred).
    if (e.approval === 'pending') {
      if (e.source.kind !== 'npm' || !failedVer) { out.push(e); continue }
      removed.push({
        slug: e.slug, name: e.name, lastSource: e.source,
        disappearedAt: deps.now, reason: 'filtered', createdAt: e.createdAt,
        verifyFailedVersion: failedVer,
        // pin the measurement regime too — a harness generation that
        // redefines this level reopens readmission (run.ts amnesty check),
        // so harness fixes stop being permanently lost to the tombstone
        ...(e.verification?.harnessGen != null ? { verifyFailedGen: e.verification.harnessGen } : {}),
        ...(e.verification?.level ? { verifyFailedLevel: e.verification.level } : {}),
      })
      rejected.set(e.name, 'verify-failed')
      log(`[verify-fail-rule] ${e.name}@${failedVer} terminal verify fail → rejected`)
      continue
    }

    if (e.approval !== 'approved' && e.approval !== 'legacy') { out.push(e); continue }
    // idempotent: this exact version was already condemned by an earlier pass
    if (failedVer && e.failedVerifyVersions?.includes(failedVer)) { out.push(e); continue }

    // rule 2 — the DISPLAYED version failed: serve only an installable
    // older version, or delist when none is known.
    if (e.source.kind !== 'npm' || !failedVer) {
      // github-kind has no version walk — delist is the only fail-closed move
      delisted.push(`${e.name}@${failedVer ?? 'null'}`)
      log(`[verify-fail-rule] ${e.name}@${failedVer ?? 'null'} terminal verify fail → delisted (no version walk)`)
      out.push({ ...e, approval: 'pending', approvalReason: 'verify-failed', pendingUpdate: undefined })
      continue
    }
    if (rollbacks >= cap) { out.push(e); continue } // defer overflow to next run

    const { pk } = await fp(e.name, deps.fetchFn ? { fetchFn: deps.fetchFn } : {})
    if (!pk) { out.push(e); continue } // transient — retry next run
    const dead = new Set(e.failedVerifyVersions ?? [])
    dead.add(failedVer)
    const candidates = Object.keys(pk.tarballOf)
      .filter(v => !!pk.integrityOf[v] && !dead.has(v) && versionCmp(v, failedVer) < 0)
      .sort((a, b) => versionCmp(b, a))
    if (!candidates.length) {
      delisted.push(`${e.name}@${failedVer}`)
      log(`[verify-fail-rule] ${e.name}@${failedVer} terminal verify fail, no older version → delisted`)
      out.push({ ...e, approval: 'pending', approvalReason: 'verify-failed', pendingUpdate: undefined })
      continue
    }
    let rebuilt: PluginEntry | null = null
    for (const v of candidates.slice(0, maxAttempts)) {
      rebuilt = await buildRolledBack(e, v, pk, deps)
      if (rebuilt) break
    }
    if (!rebuilt) { out.push(e); continue } // unscannable/shapeless predecessors — retry next run
    rollbacks++
    rolledBack.push(`${e.name}@${failedVer}→${rebuilt.latestVersion}`)
    log(`[verify-fail-rule] ${e.name}@${failedVer} → rolled back to @${rebuilt.latestVersion} (unverified, re-measure queued)`)
    out.push(rebuilt)
  }
  return { plugins: out, rejected, rolledBack, delisted }
}
