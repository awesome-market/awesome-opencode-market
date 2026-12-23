/**
 * Agent-tool shared layer — catalog access, entry resolution, trust
 * assembly for market_search / market_install. Design: docs/AI-INSTALL-CHAIN.md.
 *
 * Everything security-critical here is a thin composition over catalog.ts
 * primitives (isVisible/installSpec/installPlan/canInstall) — this layer
 * orchestrates, it never re-implements pin or visibility discipline.
 */
import { search, sortEntries, isVisible, canInstall, installPlan, installSpec, type MarketEntry, type MarketIndex } from './catalog.js'

/** Injection bound — catalog descriptions are public internet text the
 *  model will read. 500 chars is enough for the pitch, too small for a
 *  meaningful injected instruction payload to hide inside comfortably
 *  (design §8). */
export const DESC_CAP = 500

export const trunc = (s: string, n: number): string =>
  s.length <= n ? s : s.slice(0, n - 1) + '…'

// ---------------------------------------------------------------------------
// entry resolution — input is a CATALOG IDENTITY, never an install spec
// (design §6.2). Resolution order: exact full name → alias → bare basename.
// ---------------------------------------------------------------------------

export type Resolution =
  | { kind: 'hit'; entry: MarketEntry }
  | { kind: 'ambiguous'; matches: MarketEntry[] }
  | { kind: 'miss' }

const base = (name: string): string => name.split('/').pop() ?? name
const low = (s: string): string => s.toLowerCase()

/** A bare token has no slash — `@scope/pkg` and `owner/repo` are full
 *  names, `pkg` is a bare basename (possibly an unscoped npm full name —
 *  exact-match rules hit that first). */
export function resolveEntry(entries: MarketEntry[], query: string): Resolution {
  const q = query.trim()
  if (!q) return { kind: 'miss' }
  const lq = low(q)
  // 1. exact full name — case-insensitive covers github owner/repo casing
  const exact = entries.filter(e => low(e.name) === lq)
  if (exact.length === 1) return { kind: 'hit', entry: exact[0] }
  if (exact.length > 1) return { kind: 'ambiguous', matches: exact }
  // 2. alias — resolves to the canonical entry, then same rules
  const alias = entries.filter(e => (e.aliases ?? []).some(a => low(a) === lq))
  if (alias.length === 1) return { kind: 'hit', entry: alias[0] }
  if (alias.length > 1) return { kind: 'ambiguous', matches: alias }
  // 3. bare basename — only when the query carries no slash (a slashed
  //    query is a full-name attempt that missed; fuzzy-matching it across
  //    owners would be guessing)
  if (!q.includes('/')) {
    const bare = entries.filter(e => low(base(e.name)) === lq)
    if (bare.length === 1) return { kind: 'hit', entry: bare[0] }
    if (bare.length > 1) return { kind: 'ambiguous', matches: bare }
  }
  return { kind: 'miss' }
}

// ---------------------------------------------------------------------------
// pin gate — pinSpec falls back to a BARE NAME when latestVersion is absent
// (resolves dist-tags.latest = floating unreviewed bytes). The tool path
// must never enter that fallback: missing pin = rejected, full stop
// (design §6.4 audit correction).
// ---------------------------------------------------------------------------

export function pinPresent(e: MarketEntry): boolean {
  return e.source?.kind === 'github'
    ? typeof e.source?.version === 'string' && /^[0-9a-f]{7,64}$/.test(e.source.version)
    : typeof e.latestVersion === 'string' && e.latestVersion.length > 0
}

/** spec generation with the pin gate enforced — throws on missing pin so
 *  callers fail closed into `rejected` instead of installing floats. */
export function pinnedSpecFor(e: MarketEntry): string {
  if (!pinPresent(e)) throw new Error('catalog entry carries no reviewed pin')
  return installSpec(e)
}

// ---------------------------------------------------------------------------
// trust assembly — the market's unique ammunition (design §5.3). Notes are
// pre-composed compliance text so the model can relay them verbatim; the
// canonical phrasings mirror the shelf's i18n keys, never paraphrased
// stronger than the evidence.
// ---------------------------------------------------------------------------

export interface TrustInfo {
  verifyStatus: string
  verifyLevel: string | undefined
  redFlagCount: number
  installableNow: boolean
  notes: string[]
}

export function trustOf(e: MarketEntry): TrustInfo {
  const status = e.verification?.status ?? 'unverified'
  const level = e.verification?.level
  const redFlagCount = e.capabilities?.redFlags?.length ?? 0
  const notes: string[] = []
  if (status === 'verified' && level === 'structure') notes.push('structure checked — not installed or run (只核对了结构——未实际安装或运行)')
  else if (status === 'verified') notes.push('tested installable (实测可装可用)')
  else if (status === 'skipped') notes.push('red flags present, verification not run (有高危信号没跑)')
  else if (status === 'failed') notes.push('tested — install or load FAILED (装不上或加载失败)')
  else notes.push('not verified yet (还没验)')
  if (redFlagCount > 0) notes.push(`has ${redFlagCount} high-risk signal(s)`)
  if (!e.capabilities?.scannedAt) notes.push('not scanned — this does not mean safe (未扫描，这不等于安全)')
  const plan = installPlan(e)
  const installable = canInstall(e) && pinPresent(e)
  if (!installable) notes.push('not installable right now (no reviewed pin or no installable payload)')
  void plan
  return { verifyStatus: status, verifyLevel: level, redFlagCount, installableNow: installable, notes }
}

// ---------------------------------------------------------------------------
// candidate shape returned to the model (design §5.1). Every field the
// presentation rules speak about is explicit and machine-readable — the
// model never has to infer trust state from prose.
// ---------------------------------------------------------------------------

export interface Candidate {
  name: string
  type: string
  sourceKind: string
  description: { en?: string; zh?: string }
  verifyStatus: string
  verifyLevel?: string
  redFlagCount: number
  stars: number | null
  downloads30d: number | null
  contains: string[]
  installableNow: boolean
  note: string
}

export function candidateOf(e: MarketEntry): Candidate {
  const trust = trustOf(e)
  return {
    name: e.name,
    type: e.type,
    sourceKind: e.source?.kind === 'github' ? 'github' : 'npm',
    description: {
      ...(e.description?.en ? { en: trunc(e.description.en, DESC_CAP) } : {}),
      ...(e.description?.zh ? { zh: trunc(e.description.zh, DESC_CAP) } : {}),
    },
    verifyStatus: trust.verifyStatus,
    ...(trust.verifyLevel ? { verifyLevel: trust.verifyLevel } : {}),
    redFlagCount: trust.redFlagCount,
    stars: e.metrics?.stars ?? null,
    downloads30d: e.metrics?.npmDownloads30d ?? null,
    contains: Array.isArray(e.contains) ? e.contains : [],
    installableNow: trust.installableNow,
    note: trust.notes.join('; '),
  }
}

/** trusted candidate pool — visible (not pending), not deprecated, then
 *  the verified-first/red-flags-sink ordering the shelf itself uses
 *  (sortEntries default key semantics). */
export function trustedPool(index: MarketIndex): MarketEntry[] {
  const all = (index.plugins ?? []).filter(e => isVisible(e) && !e.deprecated)
  return sortEntries(all, 'verified')
}

export function searchPool(index: MarketIndex, query: string): MarketEntry[] {
  const hits = search((index.plugins ?? []).filter(e => isVisible(e) && !e.deprecated), query)
  // stable sort — relevance order inside each verification tier survives,
  // trust dominates across tiers (design §5.2 deliberate difference from
  // the shelf's popularity sort)
  return sortEntries(hits, 'verified')
}
