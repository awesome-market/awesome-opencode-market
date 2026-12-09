/** Daily pipeline orchestrator: discover → fetch → scan → assemble entries → merge+gate → index.json */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { discoverNpm } from './discover/npm.ts'
import { discoverGithub, normalizeRepoUrl } from './discover/github.ts'
import { preAdmit, looksLikeTemplateSpam, hasPluginEvidence, hasRepoEvidence, hasSkillPath, foreignHostDeclared } from './discover/filter.ts'
import { fetchPackument, fetchTarball, fetchDownloads30d, fetchDownloadsMonth, compatStrings, type PackumentResult } from './fetch/npm.ts'
import { fetchRepoMeta, fetchMarketMeta, fetchRepoTree, fetchRepoPackage, fetchRepoPackageName, unsafeRepoDir, type RepoMetaStatus } from './fetch/github.ts'
import { scanTarball, fmtFinding } from './scan/scan.ts'
import { RULESET_VERSION } from './scan/rules.ts'
import { buildIndex, OPENCODE_VERSION } from './publish/merge.ts'
import { loadVerdicts, loadDigestState, applyMatureVerdicts, latestVerdicts, latestHumanVerdicts, slotVerdict, vkey, tombEpochs, candidateSlot, GRANDFATHER_AGE_MS } from './verdicts.ts'
import { retryable, verifyPartsOf } from './verify/plan.ts'
import { harnessFailAmnesty } from './verify/verify.ts'
import { applyVerifyFailRules, VERIFY_FAIL_RULE_SINCE } from './verify/fail-rule.ts'
import { mapPool } from './pool.ts'
import { slugOf } from './publish/slug.ts'
import { CatalogIndex, type PluginEntry, type RemovedEntry, type AiVerdict } from '../src/schema.ts'
import { classify, catId, CAT_NAMES } from '../src/categories.ts'
import { detectFeatures } from '../src/features.ts'
import { isMain } from './main-guard.ts'

export interface RunOptions {
  seedPath?: string | undefined
  oldIndexPath?: string | undefined
  blocklistPath?: string | undefined
  outPath?: string | undefined
  ghToken?: string | undefined
  maxEntries?: number | undefined
  now?: string | undefined
  fetchFn?: typeof fetch | undefined
  /** catalog-branch ai-verdicts.jsonl (AI-DIAGNOSIS §4) */
  verdictsPath?: string | undefined
  /** catalog-branch digest-state.json — pass verdict maturity anchor */
  digestStatePath?: string | undefined
  /** workflow_dispatch escape hatch: publish despite a red corruption gate
   *  (legitimate mass-deprecation/removal events otherwise dead-lock every run) */
  forceGate?: boolean | undefined
  /** full-run fast maturity: passes announced THIS run on packages publicly
   *  live ≥ this age release in the same fold ('公示后直接放行'). Daily
   *  folds pass nothing and keep the full objection window. */
  fastMatureAgeMs?: number | undefined
  /** catalog-branch metrics-history.json — rolling ~95d per-entry snapshots
   *  of {stars, npmDownloads30d}; read+updated+rewritten each run so
   *  metrics.starsDelta30d is computable (absent → history feature off) */
  metricsHistPath?: string | undefined
  /** optional output: {submissionKey: rejectionCode} for seed rows the
   *  admission path rejected this run — the publish job stamps them onto
   *  submissions.txt so the issue's status comment can explain WHY the
   *  package isn't queueing instead of leaving it 'queued' for 14 days */
  seedOutcomesPath?: string | undefined
  /** shape-veto dry run (env CATALOG_VETO_DRY_RUN): pending kept-entries
   *  that WOULD be tombstoned by the rescan plugin-shape gate are reported
   *  but left untouched — preview the ruleset-sweep blast radius first */
  vetoDryRun?: boolean | undefined
  /** JSON audit of every shape-veto action this run (filtered tombstones,
   *  contains rewrites, dry-run would-hits) — written whenever provided */
  vetoReportPath?: string | undefined
}

export function loadOldIndex(path?: string): CatalogIndex | null {
  if (!path || !existsSync(path)) return null
  // a present-but-unreadable index must hard-fail: running blind would publish
  // a fresh index that re-pends every approval and wipes verification state
  // (same WF-1 posture the workflow enforces — defense in depth, C-4)
  return CatalogIndex.parse(JSON.parse(readFileSync(path, 'utf8')))
}

interface Blocklist { names: string[]; slugs: string[] }

function loadBlocklist(path?: string): Blocklist | null {
  if (!path || !existsSync(path)) return null
  try {
    const b = JSON.parse(readFileSync(path, 'utf8')) as { names?: unknown; slugs?: unknown }
    // normalize to lowercase AT LOAD — lookups lowercase their side too, so a
    // row written with display casing ('Owner/Repo') must still hit; leaving
    // the file's casing authoritative would make the list silently not-block
    return {
      names: Array.isArray(b.names) ? b.names.filter(x => typeof x === 'string').map(s => s.toLowerCase()) as string[] : [],
      slugs: Array.isArray(b.slugs) ? b.slugs.filter(x => typeof x === 'string').map(s => s.toLowerCase()) as string[] : [],
    }
  } catch (e) {
    // corrupt blocklist must not silently disable blocking (fail-open) — abort
    // the run rather than re-admitting blocked entries (C-4)
    throw new Error(`blocklist unreadable at ${path} — refusing to run without it: ${(e as Error).message}`)
  }
}

/** Best-effort replacement extraction from npm deprecate message ("use X instead"). */
export function replacementOf(msg: string | null): string | null {
  if (!msg) return null
  const m = msg.match(/(?:use|moved to|renamed to|install|migrate to)\s+[`'"]?(@[\w-]+\/[\w.-]+|[\w-]+)/i)
  return m?.[1] ?? null
}

/** Re-tag guard: `integrity` must describe the bytes REVIEWED, not whatever
 *  the registry serves now. Same version string + different SRI =
 *  unpublish/republish — the single most suspicious supply-chain signal, so
 *  freeze the reviewed anchor and flag the slot instead of silently
 *  re-certifying new bytes. `sec:integrity-drift` rides the normal
 *  sec:* → trustFlags/docket-flag surface; the release gate's flagsReviewed
 *  requirement holds the slot until a human decides — verification itself
 *  still measures the pinned bytes.
 *  oldSha null → backfill (nothing to compare — anchors didn't exist yet);
 *  newSha null → keep the old anchor (a missing registry value proves nothing). */
export const DRIFT_FLAG = 'sec:integrity-drift'

/** Bounded interpolation for attacker-adjacent values inside `sec:*` finding
 *  strings — a packument's repository.url or a repo package.json `name` is
 *  author-controlled and unbounded; without the cap a 1MB field becomes a
 *  1MB finding carried in index.json, issue comments, and review surfaces. */
export const clip = (s: string, n = 120): string => (s.length > n ? s.slice(0, n) : s)

export function anchorIntegrity(
  capabilities: PluginEntry['capabilities'],
  oldSha: string | null | undefined,
  newSha: string | null | undefined,
): { integrity: string | null; capabilities: PluginEntry['capabilities'] } {
  if (newSha == null) return { integrity: oldSha ?? null, capabilities }
  if (oldSha == null || oldSha === newSha) return { integrity: newSha, capabilities }
  return { integrity: oldSha, capabilities: { ...capabilities, redFlags: [...new Set([...capabilities.redFlags, DRIFT_FLAG])] } }
}

const METRICS_STALE_MS = 7 * 24 * 3600 * 1000

// ---- metrics history sidecar --------------------------------------------
type HistPts = [number, number][]
interface MetricsHist { v: 1; e: Record<string, { s?: HistPts | undefined; d?: HistPts | undefined }> }
const HIST_WINDOW_MS = 95 * 24 * 3600 * 1000
const DELTA_MS = 30 * 24 * 3600 * 1000

/** Tolerant reader — a missing/malformed file degrades to an empty history
 *  (same contract as loadVerdicts: a dirty sidecar must not kill the run). */
export function loadMetricsHistory(path: string): MetricsHist {
  try {
    const j = JSON.parse(readFileSync(path, 'utf8')) as unknown
    const e = j && typeof j === 'object' && !Array.isArray(j) ? (j as { e?: unknown }).e : null
    const out: MetricsHist['e'] = {}
    if (e && typeof e === 'object' && !Array.isArray(e)) {
      for (const [k, v] of Object.entries(e as Record<string, unknown>)) {
        const rec = v && typeof v === 'object' && !Array.isArray(v) ? v as { s?: unknown; d?: unknown } : {}
        const pts = (x: unknown): HistPts | undefined => Array.isArray(x)
          ? x.filter((p): p is [number, number] => Array.isArray(p) && p.length === 2 && typeof p[0] === 'number' && typeof p[1] === 'number')
          : undefined
        const s = pts(rec.s), d = pts(rec.d)
        out[k] = {}
        if (s?.length) out[k]!.s = s
        if (d?.length) out[k]!.d = d
      }
    }
    return { v: 1, e: out }
  } catch { return { v: 1, e: {} } }
}

/** current − newest point that is itself ≥30d old; null when the history
 *  doesn't reach that far back (absent evidence, not a zero delta). */
export function delta30(pts: HistPts | undefined, cur: number | null, nowMs: number): number | null {
  if (cur == null || !pts?.length) return null
  const cutoff = nowMs - DELTA_MS
  let base: number | null = null
  for (const [t, v] of pts) if (t <= cutoff) base = v
  return base === null ? null : cur - base
}

export async function run(opts: RunOptions = {}) {
  const f = opts.fetchFn ?? fetch
  const now = opts.now ?? new Date().toISOString()
  // Order is load-bearing (AI-DIAGNOSIS §10): mature verdicts apply to the OLD
  // index BEFORE discovery comparison — a reviewed-but-unreleased version gets
  // its release window here, otherwise the next npm bump would overwrite the
  // pendingUpdate slot and high-frequency packages would starve forever.
  let old = loadOldIndex(opts.oldIndexPath)
  // verdict lookups are also used by the worker for R-1 pin decisions — hoisted.
  // The raw-latest map alone can't express "which verdict governs this key"
  // (R-4 human stickiness + package brake) — slotVerdict needs both layers
  const latestByKey = new Map<string, AiVerdict>()
  const latestHumanByKey = new Map<string, AiVerdict>()
  if (old) {
    const verdictBad = { bad: 0 }
    const verdicts = loadVerdicts(opts.verdictsPath, verdictBad)
    for (const [k, v] of latestVerdicts(verdicts)) latestByKey.set(k, v)
    for (const [k, v] of latestHumanVerdicts(verdicts)) latestHumanByKey.set(k, v)
    const digest = loadDigestState(opts.digestStatePath)
    if (verdicts.length || digest !== null || verdictBad.bad) {
      const applied = applyMatureVerdicts(old, verdicts, digest, { fastMatureAgeMs: opts.fastMatureAgeMs })
      old = applied.index
      console.log(`verdicts: ${verdicts.length} loaded${verdictBad.bad ? `, malformed=${verdictBad.bad}` : ''}, lastDigestAt=${digest?.lastDigestAt ?? '-inf'} announced=${digest?.announced.length ?? 0} → released [${applied.releases.join(', ')}] (${applied.fastReleases.length} fast-path), held ${applied.held.length}`)
    }
  }
  // name keys are canonical lowercase — a github entry stored as 'Owner/Repo'
  // must still match a 'owner/repo' candidate on a later run (GitHub's API is
  // case-insensitive, our maps must be too). npm names are already lowercase.
  const oldByName = new Map((old?.plugins ?? []).map(e => [e.name.toLowerCase(), e]))
  // latest tombstone per name — the re-entry identity check compares against
  // the most recent disappearance (a package can cycle in and out)
  const removedByName = new Map<string, RemovedEntry>()
  for (const r of old?.removed ?? []) {
    const key = r.name.toLowerCase()
    const cur = removedByName.get(key)
    if (!cur || r.disappearedAt > cur.disappearedAt) removedByName.set(key, r)
  }
  // epoch map for the shared verdict predicates (slotVerdict) — keeps the
  // worker's hold-pin checks on the same tombstone rules as the release gate
  // (named tombAt — `tomb` is already the worker's per-name RemovedEntry)
  const tombAt = tombEpochs(old?.removed)
  // repo back-match for npm packages that declare no repository: github-kind
  // entries carry `pkgName` — the `name` of the repo's OWN package.json. A
  // repo whose manifest names the npm package IS that package's repo —
  // verified-by-content inference, same evidence class as a declared link.
  const repoByPkgName = new Map<string, string>()
  for (const e of old?.plugins ?? []) {
    if (e.source?.kind === 'github' && typeof e.pkgName === 'string' && e.pkgName && e.source.repo) {
      repoByPkgName.set(e.pkgName.toLowerCase(), e.source.repo)
    }
  }
  const blocklist = loadBlocklist(opts.blocklistPath)
  const isBlocked = (name: string, slug?: string) =>
    !!blocklist && (blocklist.names.includes(name) || (!!slug && blocklist.slugs.includes(slug)))
  // github fullName carries display case ('Owner/Repo') while slugs and
  // hand-written blocklist rows are lowercase — a case-variant name must not
  // slip past the list. npm names are registry-lowercase already.
  const isBlockedAnyCase = (name: string, slug?: string) =>
    isBlocked(name, slug) || isBlocked(name.toLowerCase(), slug)

  // 1. discover (+ optional seed file: one npm name or github:owner/repo per line)
  const [npmCands, ghCands] = await Promise.all([
    discoverNpm(undefined, { fetchFn: f }),
    discoverGithub(undefined, { token: opts.ghToken, fetchFn: f }),
  ])
  // seeds: submissions.txt lines — JSONL (issue-form submissions carry declared
  // metadata) or legacy plain names or github:owner/repo
  interface SeedMeta {
    type?: string; category?: string[]; desc?: Record<string, string>
    /** reviewed artifact identity: npm version or repo commit sha — repo seeds
     *  use it for moved-since-review drift detection */
    version?: string; pkg?: string; issue?: number; author?: string
    /** submission-declared repo (npm seeds) — refreshMeta re-derives
     *  sec:repo-declared-mismatch from it on the reuse path */
    repo?: string
  }
  const seedMeta = new Map<string, SeedMeta>()
  // repo-only submissions (name:null) keep declared metadata too — keyed by repo
  const seedRepoMeta = new Map<string, SeedMeta>()
  const seedNames = new Set<string>()
  // per-seed rejection reasons — the status comment contract promises "届时会
  // 在本 issue 说明原因"; this map is what makes that promise true
  const seedOutcomes = new Map<string, string>()
  if (opts.seedPath && !existsSync(opts.seedPath)) {
    // consistent with every other optional input (old index, blocklist):
    // warn and continue rather than hard-fail — a mistyped local path must
    // not nuke the run, and the workflow always touches the file anyway
    console.warn(`seed file not found: ${opts.seedPath} — continuing without submissions`)
  }
  if (opts.seedPath && existsSync(opts.seedPath)) {
    let seeded = 0
    const lines = readFileSync(opts.seedPath, 'utf8').split('\n').map(s => s.trim()).filter(Boolean)
    for (const line of lines) {
      let name: string | null = null
      let repo: string | null = null
      if (line.startsWith('{')) {
        try {
          const s = JSON.parse(line) as { name?: string | null; repo?: string | null; type?: string; category?: unknown; desc?: Record<string, unknown>; version?: string; pkg?: string; issue?: number; author?: string; dead?: boolean; notified?: boolean }
          // dead = withdrawn/expired; notified = landed + submitter told — both
          // terminal. A notified row re-injected every run kept paying the full
          // repo probe + codeload + scan for a submission already resolved.
          if (s.dead || s.notified) continue
          name = typeof s.name === 'string' ? s.name.toLowerCase() : null
          // repo feeds RAW into api.github.com/raw.githubusercontent.com/codeload
          // URL paths AND the entry slug — it must be canonical owner/repo, the
          // same gate the npm-side repository field passes through. A malformed
          // value ('../repos/o/r') would path-normalize onto a DIFFERENT repo's
          // endpoints; a name+repo seed drops just the bad hint (the npm package
          // still resolves its own packument repo), a repo-only seed is dead.
          const repoNorm = typeof s.repo === 'string' ? normalizeRepoUrl(s.repo) : null
          if (s.repo != null && !repoNorm) {
            if (!name) seedOutcomes.set(String(s.repo).toLowerCase(), 'invalid-repo')
            // name+repo seed: the bad hint drops but the name still ingests —
            // say so, a silently-lost repo hint is invisible drift otherwise
            else console.warn(`seed '${name}': repo hint rejected (${String(s.repo).slice(0, 80)}) — name seed still ingested`)
          }
          repo = repoNorm?.toLowerCase() ?? null
          // seed metadata is attacker-adjacent (issue-form fields, editable) —
          // cap counts/lengths like fetchMarketMeta does (F-4)
          const desc: Record<string, string> = {}
          for (const [k, v] of Object.entries(s.desc ?? {})) if (typeof v === 'string' && v) desc[k] = v.slice(0, 4_000)
          const cats = Array.isArray(s.category)
            ? s.category.map(c => typeof c === 'string' ? c.slice(0, 80) : '').filter(Boolean).slice(0, 8)
            : []
          const meta: SeedMeta = {
            ...(s.type ? { type: s.type } : {}),
            ...(repo ? { repo } : {}),
            ...(cats.length ? { category: cats } : {}),
            ...(Object.keys(desc).length ? { desc } : {}),
            ...(s.version ? { version: s.version.slice(0, 80) } : {}),
            ...(s.pkg ? { pkg: s.pkg.slice(0, 214) } : {}),
            ...(s.issue ? { issue: s.issue } : {}),
            ...(s.author ? { author: s.author.slice(0, 100) } : {}),
          }
          if (name) seedMeta.set(name, meta)
          else if (repo) seedRepoMeta.set(repo, meta)
        } catch { continue }
      } else if (line.startsWith('github:')) {
        // legacy seed form — same canonicalization gate as JSONL repo fields
        const r = normalizeRepoUrl(line.slice(7))
        if (r) repo = r.toLowerCase()
        else console.warn(`seed: ignoring malformed github: line '${line.slice(0, 80)}'`)
      } else {
        name = line.toLowerCase()
      }
      if (name) seedNames.add(name)
      if (name && !npmCands.has(name)) {
        npmCands.set(name, {
          name, version: '', description: '', keywords: [], repoUrl: repo, publishedAt: null,
          discoveredVia: ['submission' as const],
        } as never)
        seeded++
      } else if (name) {
        // already discovered organically — still record the submission channel
        const ex = npmCands.get(name)!
        if (!ex.discoveredVia.includes('submission')) ex.discoveredVia.push('submission')
      } else if (!name && repo) {
        const ex = ghCands.get(repo)
        if (ex) {
          // topic search found it first — still record the submission channel
          // so seedRepoMeta hooks (desc/type/drift check) stay armed
          if (!ex.discoveredVia.includes('submission')) ex.discoveredVia.push('submission')
        } else {
          // repo-only submission (e.g. a skill with no npm package) → github-kind.
          // Identity fields are fabricated here — ghWorker backfills them via
          // fetchRepoMeta before the evidence gate (repoId/pushedAt/createdAt
          // are needed for repojacking, reuse, and tombstone checks)
          ghCands.set(repo, {
            fullName: repo, description: '', archived: false, fork: false, pushedAt: null,
            stars: 0, defaultBranch: 'HEAD', id: null, createdAt: null, license: null, topics: [],
            discoveredVia: ['submission' as const],
          })
          seeded++
        }
      }
    }
    console.log(`seed: ${seeded} entries injected`)
  }
  console.log(`discover: ${npmCands.size} npm + ${ghCands.size} github candidates`)

  // 2. cheap admission filters
  // npm candidates carry no archived/fork signals — preAdmit applies to GitHub side only
  const npmList = [...npmCands.values()]
  const rejectedGh = new Set<string>()
  const ghList = [...ghCands.values()].filter(c => {
    const ok = preAdmit({ name: c.fullName, repoUrl: c.fullName, archived: c.archived, fork: c.fork }).admit
    if (!ok) {
      rejectedGh.add(c.fullName.toLowerCase())
      if (c.discoveredVia.includes('submission')) seedOutcomes.set(c.fullName.toLowerCase(), 'archived-or-fork')
    }
    return ok
  })
  const byOwner = new Map<string, string[]>()
  for (const c of npmList) {
    const owner = normalizeRepoUrl(c.repoUrl)?.split('/')[0]?.toLowerCase() ?? c.name.split('/')[0]!
    byOwner.set(owner, [...(byOwner.get(owner) ?? []), c.name])
  }
  const spamOwners = new Set([...byOwner.entries()].filter(([, ns]) => looksLikeTemplateSpam(ns)).map(([o]) => o))
  const rejectedNpm = new Set<string>()
  // entries dropped this run because their FRESH identity is blocklisted — a
  // packument whose repository field repoints to a banned repo has a stored
  // name/slug that predates the repoint, so gone-check's stored-field probe
  // can't see the reason; without this set the tombstone pass would probe the
  // (still-live) packument and keep the banned entry forever
  const blockedFresh = new Set<string>()
  const admitted = npmList.filter(c => {
    const owner = normalizeRepoUrl(c.repoUrl)?.split('/')[0]?.toLowerCase() ?? c.name.split('/')[0]!
    if (spamOwners.has(owner)) {
      rejectedNpm.add(c.name)
      if (seedNames.has(c.name)) seedOutcomes.set(c.name, 'template-spam')
      return false
    }
    return true
  })
  // same template-spam heuristic on the gh side — a burst of near-identical
  // repo names under one owner is the same fingerprint with a different
  // surface (evidence gate still backs it up, cheap insurance)
  const byGhOwner = new Map<string, string[]>()
  for (const c of ghList) {
    const owner = c.fullName.split('/')[0]!.toLowerCase()
    byGhOwner.set(owner, [...(byGhOwner.get(owner) ?? []), c.fullName])
  }
  const ghSpamOwners = new Set([...byGhOwner.entries()].filter(([, ns]) => looksLikeTemplateSpam(ns)).map(([o]) => o))
  const ghAdmitted = ghList.filter(c => {
    const owner = c.fullName.split('/')[0]!.toLowerCase()
    if (ghSpamOwners.has(owner)) {
      rejectedGh.add(c.fullName.toLowerCase())
      if (c.discoveredVia.includes('submission')) seedOutcomes.set(c.fullName.toLowerCase(), 'template-spam')
      return false
    }
    return true
  })
  console.log(`admitted: ${admitted.length} npm + ${ghAdmitted.length} github (spam owners: ${[...spamOwners, ...ghSpamOwners].join(', ') || 'none'})`)

  // deterministic admission order: name asc — the slice cap must not flap (PIPELINE-ISSUES §F-1).
  // The cap bounds NEW-discovery work, not catalog size: entries already in the
  // index bypass it like seeds do — they mostly hit the no-fetch reuse path, so
  // processing them is cheap, and tombstoning live entries for alphabetical
  // position silently evicts the catalog tail once discovery outgrows --max (C-1).
  const limit = opts.maxEntries ?? 500
  const sorted = [...admitted].sort((a, b) => a.name.localeCompare(b.name))
  const existing = sorted.filter(c => oldByName.has(c.name.toLowerCase()))
  const newbies = sorted.filter(c => !oldByName.has(c.name.toLowerCase()))
  // the cap bounds NEW-discovery work per run, not catalog size — existing
  // entries don't consume the budget (DATA-FLOWS §1: 已在 index 里的条目 +
  // 投稿 seed 全部豁免). Otherwise a large catalog would starve new
  // discovery to zero without any signal.
  const queue = [...existing, ...newbies.slice(0, limit)]
  // submissions bypass the cap — a human-reviewed seed must not starve behind
  // alphabetical truncation (E2E rehearsal: 'oc-market-…' sorts past the cap)
  const queued = new Set(queue.map(c => c.name))
  for (const c of sorted) if (seedNames.has(c.name) && !queued.has(c.name)) queue.push(c)
  // seeds front-run the queue — a human asked for them; under a worker time
  // budget the tail position could starve a submission for runs. sort is
  // stable, so each tier keeps its deterministic name-asc order.
  queue.sort((a, b) => Number(seedNames.has(b.name)) - Number(seedNames.has(a.name)))
  const cappedOut = new Set(newbies.slice(limit).map(c => c.name).filter(n => !seedNames.has(n)))

  // github side gets the same deterministic cap — a topic-search burst must not
  // silently grow the index past maxEntries. Submissions and existing entries bypass.
  const isSeedRepo = (c: (typeof ghAdmitted)[number]) => c.discoveredVia.includes('submission')
  const ghSorted = [...ghAdmitted].sort((a, b) => a.fullName.localeCompare(b.fullName))
  const ghExisting = ghSorted.filter(c => oldByName.has(c.fullName.toLowerCase()))
  const ghNew = ghSorted.filter(c => !oldByName.has(c.fullName.toLowerCase()))
  const ghQueue = [...ghExisting, ...ghNew.slice(0, limit)]
  const ghQueued = new Set(ghQueue.map(c => c.fullName))
  for (const c of ghSorted) if (isSeedRepo(c) && !ghQueued.has(c.fullName)) ghQueue.push(c)
  ghQueue.sort((a, b) => Number(isSeedRepo(b)) - Number(isSeedRepo(a)))
  for (const c of ghNew.slice(limit)) if (!isSeedRepo(c)) cappedOut.add(c.fullName.toLowerCase())

  // 3. fetch + evidence gate + scan — concurrent batches of 10.
  //    Incremental short-circuit (S-2): name@version unchanged in old index → reuse
  //    the whole entry; only metrics get a rolling refresh (>7d stale).
  const entries: PluginEntry[] = []
  const reusedNames = new Set<string>()
  let rateLimitedCalls = 0

  const addFinding = (caps: PluginEntry['capabilities'], f: string): PluginEntry['capabilities'] =>
    caps.findings.includes(f) ? caps : { ...caps, findings: [...caps.findings, f] }

  /** Findings that are NOT tarball-scan output — identity/observation signals
   *  other layers wrote (sec:repo-*, sec:evidence-regressed, tree-truncated)
   *  or merge-derived deltas (sec-delta:*). A ruleset rescan rebuilds
   *  capabilities from scan output alone; without unioning these back, a
   *  gone-check-kept entry silently loses signals nothing re-derives for it
   *  (and flaggedAt resets, so the docket re-asks decided questions). */
  const keepFindings = (caps: PluginEntry['capabilities']): string[] =>
    caps.findings.filter(f => f.startsWith('sec:') || f.startsWith('sec-delta:'))

  /** The redFlag half of keepFindings — same evaporation hole, worse blast
   *  radius: a rescan rebuilds redFlags from scan output alone, and the
   *  identity-level flags there are the standing brakes. `sec:repo-recreated`
   *  (repojack distrust) is re-derived by trustFlags ONLY while the two repoIds
   *  still differ — once the merged entry carries the new id, consecutive
   *  runs see repoId-equal and nothing re-fires the flag, so a ruleset rescan
   *  would silently un-brake a hijacked identity and let a mature AI pass
   *  release it. `sec-delta:*` strong-rule markers vanish the same way (the
   *  raw rule flag survives — it IS scan output — but the "newly appeared"
   *  signal is gone). name-reused/version-rollback/integrity-drift re-derive
   *  every run (trustFlags/anchorIntegrity) so keeping them is a stable dup
   *  at worst. Payload-carrying flags are EXCLUDED: repo-moved-since-* and
   *  repo-pkg-changed embed the sha/name that was observed — rescanStaleGh
   *  re-derives them with CURRENT values, and keeping the old payload would
   *  double-flag every move. */
  const keepFlags = (caps: PluginEntry['capabilities']): string[] =>
    caps.redFlags.filter(f => /^sec:[a-z-]+$/.test(f) || f.startsWith('sec-delta:'))

  // bounded worker pool (was 10-at-a-time batches): a slow candidate stalled
  // a whole batch's barrier — the pool lets the next candidate start as soon
  // as any worker frees, same concurrency without the tail latency
  const POOL = 10
  const pool = <T>(items: T[], fn: (x: T) => Promise<void>) => mapPool(items, POOL, fn)

  const refreshMeta = async (e: PluginEntry): Promise<PluginEntry> => {
    // the npm version is pinned — but the REPO keeps moving underneath it:
    // .opencode-market.json (author-declared desc/category) and the repo's
    // own package.json name drift between version bumps, so the reuse path
    // refreshes them too, same as the pin path (O-8's twin). Both probes hit
    // raw.githubusercontent (CDN, no API quota).
    // npm probes only for npm-kind entries: a github-kind 'owner/repo' name
    // can never resolve a packument ('/' isn't a valid unscoped npm name) —
    // both calls would be guaranteed 404s, and pk null collapses repo
    // resolution onto the stored source.repo (the correct anchor for gh).
    const isNpm = e.source.kind === 'npm'
    const pkResP: Promise<PackumentResult> = isNpm
      ? fetchPackument(e.name, { fetchFn: f })
      : Promise.resolve({ pk: null, status: 'not-found' })
    // the packument's repository field is authoritative — resolve the repo
    // anchor from the FRESH packument, falling back to the stored source.repo
    // only when the field is absent or unusable. A repointed repository field
    // would otherwise stay invisible on the reuse path: repoMeta/marketMeta/
    // repoPkg would keep probing the stale repo forever and repoId could never
    // drift onto a different repo, so sec:repo-recreated could never fire.
    const repoP = pkResP.then(({ pk }) =>
      normalizeRepoUrl(pk?.repository ?? null)
        ?? normalizeRepoUrl(pk?.homepage ?? null)
        ?? normalizeRepoUrl(pk?.bugs ?? null)
        ?? repoByPkgName.get(e.name.toLowerCase())
        ?? e.source.repo ?? null)
    const [pkRes, repoMetaRes, downloads, downloadsMo, marketMeta, repoPkg] = await Promise.all([
      pkResP,
      repoP.then(r => r ? fetchRepoMeta(r, { token: opts.ghToken, fetchFn: f }) : null),
      isNpm ? fetchDownloads30d(e.name, { fetchFn: f }) : Promise.resolve(null),
      isNpm ? fetchDownloadsMonth(e.name, { fetchFn: f }) : Promise.resolve(null),
      repoP.then(r => r ? fetchMarketMeta(r, { token: opts.ghToken, fetchFn: f }) : null),
      repoP.then(repo => pkResP.then(({ pk }) => repo && pk?.repositoryDir
        ? fetchRepoPackageName(repo, { dir: pk.repositoryDir, fetchFn: f })
        : repo ? fetchRepoPackageName(repo, { fetchFn: f }) : null)),
    ])
    const { pk } = pkRes
    const repo = await repoP
    if (repoMetaRes?.status === 'rate-limited') rateLimitedCalls++
    // a refresh where EVERY probe failed refreshed nothing — stamping `now`
    // into checkedAt anyway froze dead metrics for another week and lied to
    // the catalog about when the entry was last seen healthy. Bail unchanged
    // so the next run retries (a missing .opencode-market.json returns null
    // too — treating that as failure errs on the cheap side: one extra probe)
    if (pk === null && repoMetaRes?.meta == null && downloads === null
        && marketMeta === null && repoPkg?.status !== 'ok') return e
    // SRI pins the DISPLAYED version's tarball (R-1) — but it must describe
    // the bytes REVIEWED: a same-version registry re-tag freezes the old
    // anchor + flags the slot rather than silently re-certifying new bytes.
    // The held slot gets the same check via pu.integrity.
    const disp = pk && e.latestVersion
      ? anchorIntegrity(e.capabilities, e.integrity, pk.integrityOf[e.latestVersion] ?? null)
      : { integrity: e.integrity ?? null, capabilities: e.capabilities }
    const eSlot = candidateSlot(e)
    const held = pk && eSlot
      ? anchorIntegrity(eSlot.capabilities, eSlot.integrity ?? null,
          pk.integrityOf[eSlot.version] ?? null)
      : null
    // identity findings re-derive with the fresh packument — a repo
    // package.json rename or repository-url drift must not freeze until the
    // next version bump. Only when the probes answered: a failed fetch keeps
    // the prior findings (absence of evidence isn't a verdict either way)
    let caps = disp.capabilities
    if (pk && repo) {
      caps = { ...caps, findings: caps.findings.filter(x =>
        !x.startsWith('sec:repo-mismatch') && x !== 'sec:repo-dir-traversal' && !x.startsWith('sec:repo-declared-mismatch')) }
      const dir = pk.repositoryDir ?? undefined
      if (unsafeRepoDir(dir)) {
        caps = addFinding(caps, 'sec:repo-dir-traversal')
      } else if (repoPkg?.status === 'ok' && repoPkg.pkgName
          && repoPkg.pkgName !== e.name && repoPkg.pkgName !== e.name.split('/').pop()) {
        caps = addFinding(caps, `sec:repo-mismatch:${clip(repoPkg.pkgName)}`)
      }
      const declaredRepo = seedMeta.get(e.name)?.repo ?? null
      if (declaredRepo && declaredRepo.toLowerCase() !== repo.toLowerCase())
        caps = addFinding(caps, `sec:repo-declared-mismatch:${clip(declaredRepo)}`)
    }
    const sub = seedMeta.get(e.name)
    // evidence-regression re-derives on the refresh cadence too — the pin path
    // strips+re-checks it (the worker evidence gate already ran upstream), but
    // a reuse-path entry only ever sees this function: a keyword/entrypoint
    // regression on the pinned latest, or its restoration, must not wait for
    // the next version bump to show up. Same gate as the worker (packument
    // metadata only); pending entries skip — the full path decides them
    // (reject → 'filtered' tombstone)
    if (pk && pk.latest !== null && e.approval !== 'pending') {
      caps = { ...caps, findings: caps.findings.filter(x => !x.startsWith('sec:evidence-regressed')) }
      const evOk = hasPluginEvidence({ name: pk.name, keywords: pk.keywords, main: pk.main ?? undefined, exports: pk.exports, readme: pk.readme ?? undefined }).ok
      if (!evOk) caps = addFinding(caps, `sec:evidence-regressed@${pk.latest}`)
    }
    const claimedCats = (marketMeta?.category ?? sub?.category ?? [])
      .map(catId).filter(cc => CAT_NAMES[cc] !== undefined)
    return {
      ...e,
      ...(pk ? {
        deprecated: pk.deprecated,
        deprecatedMessage: pk.deprecatedMessage,
        replacement: pk.deprecated ? replacementOf(pk.deprecatedMessage) : e.replacement,
        createdAt: pk.createdAt ?? e.createdAt,
        modifiedAt: pk.modifiedAt ?? e.modifiedAt,
        maintainers: pk.maintainers.length ? pk.maintainers : e.maintainers,
        distTags: Object.keys(pk.distTags).length ? pk.distTags : e.distTags,
      } : {}),
      // author-declared fields precedence, same as build/pin paths:
      // repo .opencode-market.json > issue submission > prior auto-derived
      description: {
        en: marketMeta?.description?.en ?? sub?.desc?.en ?? e.description.en,
        ...(marketMeta?.description?.zh || sub?.desc?.zh
          ? { zh: marketMeta?.description?.zh ?? sub?.desc?.zh }
          : e.description.zh ? { zh: e.description.zh } : {}),
      },
      category: claimedCats.length ? claimedCats : e.category,
      license: pk?.license ?? repoMetaRes?.meta?.license ?? e.license,
      metrics: {
        stars: repoMetaRes?.meta?.stars ?? e.metrics.stars,
        npmDownloads30d: downloads ?? e.metrics.npmDownloads30d,
        downloadsMonth: downloadsMo ?? e.metrics.downloadsMonth,
        starsDelta30d: e.metrics.starsDelta30d ?? null,
        checkedAt: now,
      },
      // backfill SRI for entries that predate the integrity field — the field
      // pins the DISPLAYED version's tarball (R-1)
      integrity: disp.integrity,
      capabilities: caps,
      ...(held ? { pendingUpdate: { ...eSlot!, capabilities: held.capabilities, integrity: held.integrity } } : {}),
      // refresh repoId so repojacking detection works on reused entries too —
      // and write the packument-resolved repo back so a repoint actually lands
      // (repoId then describes the NEW repo's identity; if its id differs from
      // the stored one, merge's trustFlags emit sec:repo-recreated). Keeping
      // the old repoId when the new repo's meta hasn't answered yet preserves
      // the "different identity observed" signal for the next run.
      source: {
        ...e.source,
        ...(repo ? { repo } : {}),
        ...(repoMetaRes?.meta?.id ? { repoId: repoMetaRes.meta.id } : {}),
      },
      // compat follows the DISPLAYED version — packument carries every
      // version's engines/peerDependencies, so refreshing is free
      compat: pk?.compatOf[e.latestVersion ?? ''] ?? e.compat,
    }
  }

  const worker = async (cand: (typeof admitted)[number]) => {
    try {
      const prev = oldByName.get(cand.name.toLowerCase())
      // seed candidates carry no version — without one the incremental
      // short-circuit can never hit, so a submission row would refetch the
      // full packument + tarball every run for its ~90d seed life. One
      // abbreviated packument call buys dist-tags.latest cheaply; a match
      // then reuses the entry like any rediscovered candidate.
      let candVersion = cand.version
      if (!candVersion && prev) {
        const { pk: abbr } = await fetchPackument(cand.name, { fetchFn: f, abbreviated: true })
        candVersion = abbr?.latest ?? ''
      }
      // incremental short-circuit: same version + same ruleset → reuse wholesale.
      // Under hold-by-default the candidate to compare is the HELD version —
      // a held bump already carries that version's scan in pendingUpdate.
      // The ruleset check must read the capabilities of the slot the candidate
      // version ACTUALLY occupies: a scan-failed pendingUpdate carries no
      // rulesetVersion, and the old `?? prev.capabilities` fallback borrowed
      // the displayed slot's ruleset — failed held scans froze forever.
      // candidateSlot, not raw pendingUpdate: on a pending entry a leftover
      // hold is the B3 inverted state — its version/caps describe bytes
      // nobody reviews, so matching it here would short-circuit reuse of an
      // entry whose REAL candidate (latestVersion) was never re-evaluated
      const prevSlot = prev ? candidateSlot(prev) : null
      const prevCandVer = prevSlot?.version ?? prev?.latestVersion
      const slotCaps = prev && candVersion && prevCandVer === candVersion
        ? prevSlot?.capabilities ?? prev.capabilities
        : null
      if (prev && candVersion && candVersion === prevCandVer
          && slotCaps?.rulesetVersion === RULESET_VERSION
          && !isBlocked(cand.name, prev.slug)) {
        const stale = Date.parse(now) - Date.parse(prev.metrics.checkedAt) > METRICS_STALE_MS
        // entries that predate the integrity field need one packument fetch to
        // backfill the SRI — otherwise they'd stay sha-less until the next bump.
        // Same for held slots whose hold predates pendingUpdate.integrity.
        const needsIntegrity = (!prev.integrity && !!prev.latestVersion)
          || (prevSlot !== null && !prevSlot.integrity)
        const next = stale || needsIntegrity ? await refreshMeta(prev) : prev
        // repo back-match runs on the reuse path too — a repo that names the
        // package in ITS OWN package.json needs no fresh probing to adopt
        if (!next.source.repo) {
          const inferred = repoByPkgName.get(next.name.toLowerCase())
          if (inferred) next.source = { ...next.source, repo: inferred }
        }
        // refreshMeta re-resolves packument.repository — a repoint onto a
        // blocklisted repo must not keep publishing just because the stored
        // name/slug aren't on the list. Lowercase: slugs/list rows are lc.
        if (isBlockedAnyCase(next.name, next.source.repo?.toLowerCase() ?? next.slug)) {
          blockedFresh.add(next.name.toLowerCase())
          return
        }
        entries.push(next)
        reusedNames.add(cand.name)
        return
      }

      const { pk, status: pkStatus } = await fetchPackument(cand.name, { fetchFn: f })
      if (!pk) {
        // transient failure ≠ disappearance — keep the old entry rather than
        // letting the candidate vanish into gone-check (which would double-fetch)
        if (pkStatus === 'error' && prev && !isBlocked(prev.name, prev.slug)) {
          entries.push(prev)
          reusedNames.add(prev.name)
        } else if (seedNames.has(cand.name)) {
          // a submitted package that 404s is dead on arrival — the issue gets
          // no notify-published comment, so at least make it visible (R-5)
          console.warn(`submission ${cand.name}: packument ${pkStatus} — submission not admitted`)
          seedOutcomes.set(cand.name, pkStatus === 'error' ? 'fetch-error' : 'pkg-not-found')
        }
        return
      }
      // verify-reject tombstone (VERIFY-FAIL-RULE): this exact version
      // already burned its install/load attempts — same version = same dead
      // bytes, re-admission would only re-burn the verify budget on a known
      // failure. A newer upstream release (pk.latest moved) re-enters
      // normally; the marker pins only the failed version string.
      // verify-fail tombstones block readmission only while the failure
      // still stands under the CURRENT measurement regime. The pin carries
      // the failing harness gen/level: a later generation that redefines
      // that level reopens the door — harnessFailAmnesty parity — because
      // the old measurement is exactly what the harness fix invalidated
      // (finshield's render failure predated the gen-6 tuple semantics and
      // blocked re-admission even though the premise was gone, #7657).
      // Pre-gen-aware tombstones carry no pin data: they predate the
      // current regime by construction, so they re-enter too — verify
      // re-measures as ground truth and fail-rule re-tombstones genuine
      // breakage within a cycle, keeping the noise loop self-limiting.
      const vtomb = removedByName.get(cand.name.toLowerCase())
      const vtombTerminal = vtomb?.verifyFailedVersion === pk.latest
        && vtomb.verifyFailedGen != null
        && !harnessFailAmnesty({ status: 'failed', level: vtomb.verifyFailedLevel, harnessGen: vtomb.verifyFailedGen })
      if (vtombTerminal) {
        if (seedNames.has(cand.name)) seedOutcomes.set(cand.name, 'verify-failed')
        return
      }
      const ev = hasPluginEvidence({ name: pk.name, keywords: pk.keywords, main: pk.main ?? undefined, exports: pk.exports, readme: pk.readme ?? undefined })
      // the gate reads LATEST-version metadata — a regression (author drops
      // the opencode keyword, renames main) must not tombstone an existing
      // entry's still-valid approved slot. Keep the entry, surface the
      // regression as a finding, and drop a hold pinned to the regressed
      // version so merge re-evaluates instead of releasing evidence-less code.
      if (!ev.ok) {
        // fresh-identity check first: a repointed repository field can land
        // the entry on a blocklisted repo even though the stored name/slug
        // aren't listed — that removal is 'manual', not the generic
        // evidence-filter tombstone, and it beats the approved-slot keep
        const freshSlug = slugOf({ repo: normalizeRepoUrl(pk.repository) ?? undefined, npmName: cand.name })
        if (isBlocked(cand.name, freshSlug)) blockedFresh.add(cand.name.toLowerCase())
        // only an APPROVED slot is worth protecting — a still-pending entry
        // that loses its evidence tombstones normally (nothing displayed)
        else if (prev && prev.approval !== 'pending' && !isBlocked(prev.name, prev.slug)) {
          const base = prev.pendingUpdate?.version === pk.latest
            ? (() => { const { pendingUpdate: _pu, ...r } = prev; return r })()
            : prev
          entries.push({ ...base, capabilities: addFinding(base.capabilities, `sec:evidence-regressed@${pk.latest}`) })
          reusedNames.add(cand.name)
        } else {
          rejectedNpm.add(cand.name)
          if (seedNames.has(cand.name)) seedOutcomes.set(cand.name, 'no-plugin-evidence')
        }
        return
      }

      // packument.repository is authoritative; the submission-declared repo is
      // the fallback — and a disagreement between them is itself a signal.
      // The DECLARED value lives in seedMeta — reading cand.repoUrl here was
      // wrong for organically-discovered candidates that also carry a
      // submission: repoUrl there is the search hit's links.repository (the
      // same packument-derived field), so the check either no-oped or flagged
      // stale search index drift while the actual submitted repo hint was
      // never compared (refreshMeta's reuse path already reads seedMeta).
      const declaredRepo = seedMeta.get(cand.name)?.repo ?? null
      const repo = normalizeRepoUrl(pk.repository)
        ?? normalizeRepoUrl(pk.homepage)
        ?? normalizeRepoUrl(pk.bugs)
        ?? repoByPkgName.get(cand.name.toLowerCase())
        ?? declaredRepo
      const slug = slugOf({ repo: repo ?? undefined, npmName: cand.name })
      if (isBlocked(cand.name, slug)) {
        // the stored identity may not show the block (repointed repo) — tell
        // gone-check so it tombstones 'manual' instead of keeping the entry
        blockedFresh.add(cand.name.toLowerCase())
        if (seedNames.has(cand.name)) seedOutcomes.set(cand.name, 'blocklisted')
        return
      }

      // R-1 pin-until-terminal: a live hold keeps its version across upstream
      // bumps — verification, in-flight review state and heldAt are all keyed
      // to that version, so retargeting on every npm bump would starve
      // fast-publishing packages forever (each retarget wiped verify results,
      // reset the 48h review defer, and orphaned the keyed verdict). The hold
      // re-targets only when terminal (concern verdict on the held version,
      // or failed verification with retries exhausted) or when a HUMAN
      // verdict already exists for the newer upstream version. Pinned entries
      // refresh registry-level metadata only — the tarball fetch/scan and
      // repo-evidence probes for the non-held version are skipped entirely
      // (a ruleset upgrade still re-scans the HELD tarball in place — a
      // release must not be judged by retired rules); distTags.latest still
      // records the true upstream version.
      const heldPrev = prev && prev.approval !== 'pending' && pk.latest !== prev.latestVersion && prev.pendingUpdate
        ? prev : null
      if (heldPrev) {
        const heldPin = heldPrev.pendingUpdate!
        // "the held version is decided" must evaluate through the SAME lens
        // applyMatureVerdicts uses: raw latestByKey ranks by `at` alone, so an
        // ai pass stamped after a human concern (drift re-review, --force,
        // clock skew) would read "not terminal" and pin the hold forever
        // while the release gate still treats the slot as braked (R-4). The
        // tomb map keeps the pin check on the same epoch rules as the gate —
        // a pre-tombstone pass must not dissolve a live brake here either.
        const terminal = slotVerdict(latestByKey, latestHumanByKey, cand.name, heldPin.version, tombAt)?.verdict === 'concern'
          || (heldPin.verification.status === 'failed' && !retryable(heldPin.verification))
        const humanOnLatest = pk.latest !== null
          && slotVerdict(latestByKey, latestHumanByKey, cand.name, pk.latest, tombAt)?.source === 'human'
        if (!terminal && !humanOnLatest) {
          // the pin path used to skip every repo/metadata probe — a held
          // entry's description/category/license froze for as long as the
          // hold lasted (upstream bumps re-pin indefinitely). Same refresh
          // the fresh-entry path gets: repoMeta + marketMeta + downloads +
          // the npm↔repo package-name correspondence check (dir-traversal
          // guard included — repository.directory is attacker-controlled)
          const dir = pk.repositoryDir ?? undefined
          const dirTraversal = unsafeRepoDir(dir)
          const [repoMetaRes, downloads, downloadsMo, marketMeta, repoPkg] = await Promise.all([
            repo ? fetchRepoMeta(repo, { token: opts.ghToken, fetchFn: f }) : Promise.resolve(null),
            fetchDownloads30d(cand.name, { fetchFn: f }),
            fetchDownloadsMonth(cand.name, { fetchFn: f }),
            repo ? fetchMarketMeta(repo, { token: opts.ghToken, fetchFn: f }) : Promise.resolve(null),
            repo && !dirTraversal
              ? fetchRepoPackageName(repo, { dir, fetchFn: f })
              : Promise.resolve({ pkgName: null, status: 'not-found' as RepoMetaStatus }),
          ])
          if (repoMetaRes?.status === 'rate-limited') rateLimitedCalls++
          // ruleset staleness OR a byte-swap on a pinned hold: the held
          // version never re-enters the full scan path, so a ruleset upgrade
          // would leave it permanently judged by retired rules and a same-
          // version re-tag (unpublish+republish) would carry the OLD scan and
          // verdicts onto NEW bytes. Re-scan the HELD tarball in place; a
          // confirmed integrity drift also flags the slot (redFlag → the
          // release gate holds until a human decides) and re-anchors to the
          // bytes actually scanned. verification/heldAt/verdict annotations
          // stay keyed to the version; the redFlag holds the slot at the
          // release gate while verification re-measures the re-anchored bytes.
          let puCaps = heldPin.capabilities
          let puIntegrity = heldPin.integrity ?? null
          const regSha = pk.integrityOf[heldPin.version] ?? null
          const puDrift = puIntegrity !== null && regSha !== null && puIntegrity !== regSha
          if (puCaps.rulesetVersion !== RULESET_VERSION || puDrift) {
            const url = pk.tarballOf[heldPin.version]
            if (url) {
              try {
                const r = await scanTarball(await fetchTarball(url, { fetchFn: f }))
                puCaps = {
                  scannedAt: now,
                  rulesetVersion: RULESET_VERSION,
                  pluginModule: r.pluginModule,
                  skillPayload: hasSkillPath(new Set(r.files.map(f => f.replace(/^package\//, '')))),
                  findings: [...new Set([...r.findings.map(x => fmtFinding(x)), ...keepFindings(heldPin.capabilities)])],
                  // a confirmed re-tag stays flagged even after the fresh
                  // scan — "bytes changed under a stable version" is the
                  // signal a reviewer must see; keepFlags unions back the
                  // persistent identity/delta flags nothing re-derives
                  redFlags: [...new Set([...r.redFlags.map(x => fmtFinding(x)), ...keepFlags(heldPin.capabilities), ...(puDrift ? [DRIFT_FLAG] : [])])],
                }
                puIntegrity = regSha ?? puIntegrity  // anchor the bytes just scanned
              } catch (e) {
                console.warn(`hold re-scan failed ${cand.name}@${heldPin.version}:`, (e as Error).message)
                // rescan unavailable ≠ drift excused: flag on the stale caps
                if (puDrift) puCaps = { ...puCaps, redFlags: [...new Set([...puCaps.redFlags, DRIFT_FLAG])] }
              }
            } else if (puDrift) {
              puCaps = { ...puCaps, redFlags: [...new Set([...puCaps.redFlags, DRIFT_FLAG])] }
            }
          }
          // legacy holds predate pu.integrity — backfill the current anchor so
          // drift detection engages going forward
          puIntegrity = puIntegrity ?? regSha
          // the DISPLAYED version can re-tag too — same freeze+flag rule as
          // refreshMeta; its anchor only ever describes the reviewed bytes
          const dispA = heldPrev.latestVersion
            ? anchorIntegrity(heldPrev.capabilities, heldPrev.integrity, pk.integrityOf[heldPrev.latestVersion] ?? null)
            : { integrity: heldPrev.integrity ?? null, capabilities: heldPrev.capabilities }
          // repo-evidence findings ride the displayed slot's caps — same
          // checks the fresh-entry path runs (identity-level, not scan-level).
          // Re-derivable findings are dropped first (same set refreshMeta
          // filters, plus the version-anchored evidence-regressed marker):
          // a fixed repo name or moved-on regression must not linger as a
          // stale signal while the hold pins the display slot.
          let dispCaps = { ...dispA.capabilities, findings: dispA.capabilities.findings.filter(x =>
            !x.startsWith('sec:repo-mismatch') && x !== 'sec:repo-dir-traversal' &&
            !x.startsWith('sec:repo-declared-mismatch') && !x.startsWith('sec:evidence-regressed')) }
          if (dirTraversal) dispCaps = addFinding(dispCaps, 'sec:repo-dir-traversal')
          else if (repoPkg.status === 'ok' && repoPkg.pkgName && repoPkg.pkgName !== cand.name && repoPkg.pkgName !== cand.name.split('/').pop()) {
            dispCaps = addFinding(dispCaps, `sec:repo-mismatch:${clip(repoPkg.pkgName)}`)
          }
          if (declaredRepo && repo && declaredRepo.toLowerCase() !== repo.toLowerCase()) {
            dispCaps = addFinding(dispCaps, `sec:repo-declared-mismatch:${clip(declaredRepo)}`)
          }
          const puChanged = puCaps !== heldPin.capabilities || puIntegrity !== (heldPin.integrity ?? null)
          // long-held entries still refresh author-declared metadata — a
          // pinned display must not keep describing what the repo looked
          // like at hold time (submission-declared values keep precedence
          // over nothing, marketMeta wins over both)
          const sub = seedMeta.get(cand.name)
          const heldCats = (marketMeta?.category ?? sub?.category ?? [])
            .map(catId).filter(cc => CAT_NAMES[cc] !== undefined)
          entries.push({
            ...heldPrev,
            ...(puChanged
              ? { pendingUpdate: { ...heldPin, capabilities: puCaps, integrity: puIntegrity } }
              : {}),
            capabilities: dispCaps,
            description: {
              en: marketMeta?.description?.en ?? sub?.desc?.en ?? heldPrev.description.en,
              ...(marketMeta?.description?.zh || sub?.desc?.zh
                ? { zh: marketMeta?.description?.zh ?? sub?.desc?.zh }
                : heldPrev.description.zh ? { zh: heldPrev.description.zh } : {}),
            },
            category: heldCats.length ? heldCats : heldPrev.category,
            license: pk.license ?? repoMetaRes?.meta?.license ?? heldPrev.license,
            distTags: Object.keys(pk.distTags).length ? pk.distTags : heldPrev.distTags,
            modifiedAt: pk.modifiedAt ?? heldPrev.modifiedAt,
            maintainers: pk.maintainers.length ? pk.maintainers : heldPrev.maintainers,
            deprecated: pk.deprecated,
            deprecatedMessage: pk.deprecatedMessage,
            replacement: pk.deprecated ? replacementOf(pk.deprecatedMessage) : heldPrev.replacement,
            source: { ...heldPrev.source, ...(repo ? { repo } : {}), ...(repoMetaRes?.meta?.id ? { repoId: repoMetaRes.meta.id } : {}) },
            integrity: dispA.integrity,
            compat: pk.compatOf[heldPrev.latestVersion ?? ''] ?? heldPrev.compat,
            metrics: { stars: repoMetaRes?.meta?.stars ?? heldPrev.metrics.stars, npmDownloads30d: downloads ?? heldPrev.metrics.npmDownloads30d, downloadsMonth: downloadsMo ?? heldPrev.metrics.downloadsMonth, starsDelta30d: heldPrev.metrics.starsDelta30d ?? null, checkedAt: now },
          })
          reusedNames.add(cand.name)
          console.log(`  [${entries.length}] ${cand.name} (hold pinned at v${heldPin.version}; upstream ${pk.latest})`)
          return
        }
      }

      let scan = { scannedAt: null as string | null, rulesetVersion: undefined as string | undefined, findings: [] as string[], redFlags: [] as string[] }
      let scanFiles: string[] = []
      let pluginModule = false
      if (pk.tarballUrl) {
        try {
          const tgz = await fetchTarball(pk.tarballUrl, { fetchFn: f })
          const r = await scanTarball(tgz)
          scanFiles = r.files
          pluginModule = r.pluginModule
          scan = {
            scannedAt: now,
            rulesetVersion: RULESET_VERSION,
            findings: r.findings.map(x => fmtFinding(x)),
            redFlags: r.redFlags.map(x => fmtFinding(x)),
          }
        } catch (e) {
          const msg = (e as Error).message
          console.warn(`scan failed ${cand.name}:`, msg)
          // oversize tarballs fail deterministically — stamp the ruleset so
          // the incremental short-circuit skips the doomed refetch every run
          // (retries resume on any version bump, which carries no stamp)
          if (/too large/.test(msg)) scan.rulesetVersion = RULESET_VERSION
        }
      }

      // independent metadata probes run concurrently — repoMeta/downloads/
      // marketMeta don't depend on each other and the serial awaits were pure
      // queue latency (the dead fetchRepoTree call that used to sit here only
      // fed a truncated-warning; skill detection uses tarball scanFiles)
      const [repoMetaRes, downloads, downloadsMo, marketMeta] = await Promise.all([
        repo ? fetchRepoMeta(repo, { token: opts.ghToken, fetchFn: f }) : Promise.resolve(null),
        fetchDownloads30d(cand.name, { fetchFn: f }),
        fetchDownloadsMonth(cand.name, { fetchFn: f }),
        repo ? fetchMarketMeta(repo, { token: opts.ghToken, fetchFn: f }) : Promise.resolve(null),
      ])
      if (repoMetaRes?.status === 'rate-limited') rateLimitedCalls++
      const repoMeta = repoMetaRes?.meta ?? null
      const hasSkill = hasSkillPath(new Set(scanFiles.map(f => f.replace(/^package\//, ''))))
      // npm↔repo correspondence: the repo's own package.json should name this
      // package. A positive mismatch (claiming an unrelated popular repo to
      // borrow its stars/trust) → finding; absence of evidence isn't proof.
      if (repo) {
        const dir = pk.repositoryDir ?? undefined
        const dirTraversal = unsafeRepoDir(dir)
        if (dirTraversal) scan.findings.push('sec:repo-dir-traversal')
        const { pkgName, status: pjStatus } = dirTraversal
          ? { pkgName: null, status: 'error' as const }
          : await fetchRepoPackageName(repo, { dir, fetchFn: f })
        if (pjStatus === 'ok' && pkgName && pkgName !== cand.name && pkgName !== cand.name.split('/').pop()) {
          scan.findings.push(`sec:repo-mismatch:${clip(pkgName)}`)
        }
      }
      if (declaredRepo && repo && declaredRepo.toLowerCase() !== repo.toLowerCase())
        scan.findings.push(`sec:repo-declared-mismatch:${clip(declaredRepo)}`)
      // tombstone identity check: a same-name package re-entering after a
      // disappearance is compared against the tombstone record — a different
      // repoId on the same repo or a NEWER package createdAt means the
      // recycled name is a new object, not a resurrection (name-reuse
      // detection the live-path trustFlags can't see across the tombstone gap)
      const tomb = removedByName.get(cand.name.toLowerCase())
      if (tomb?.lastSource?.kind === 'npm') {
        if (pk.createdAt && tomb.createdAt && Date.parse(pk.createdAt) > Date.parse(tomb.createdAt) + 1000) {
          scan.redFlags.push('sec:name-reused')
        }
        const tombRepo = tomb.lastSource.repo
        if (repo && tombRepo && repo.toLowerCase() === tombRepo.toLowerCase()
            && repoMeta?.id && tomb.lastSource.repoId && repoMeta.id !== tomb.lastSource.repoId) {
          scan.redFlags.push('sec:repo-recreated')
        }
      }
      // author-claimed fields precedence: repo .opencode-market.json > issue submission > auto-derived
      const sub = seedMeta.get(cand.name)

      // contains claims only what the artifacts support: an npm 'plugin' part
      // requires an entry point (main/exports — what opencode loads) AND
      // plugin-shaped code — `main` alone can't tell a plugin from a CLI or
      // API server (opencode-api-node shipped an express app behind `main`).
      // A resolved ./gui-experimental entrypoint stands alone: GUI bundles
      // carry a different contract (no {id,setup} schema — module.ts gives
      // them the package-name id). A FAILED scan is absent evidence, not
      // proof of shapelessness — the veto only fires on scanned bytes.
      // The author-DECLARED type never strips a real entry point's plugin
      // part — a 'skill'-labeled package that ships main/exports still goes
      // through install+load verification (the label sets the badge, not
      // the verification level).
      const feats = detectFeatures({ exports: pk.exports, main: pk.main, files: scanFiles })
      const hasEntry = !!(pk.main || pk.exports)
      const scanned = scan.scannedAt !== null
      const hasPluginShape = pluginModule || feats.includes('gui')
      const shapelessPlugin = scanned && hasEntry && !hasSkill && !hasPluginShape
      if (shapelessPlugin) {
        // same posture as the packument evidence gate above: an APPROVED
        // display is never touched — the shapeless bump simply produces no
        // candidate (a later shapely version re-enters the normal hold
        // flow); a pending or brand-new entry is refused outright — a
        // 'filtered' tombstone, and the submission issue gets the reason
        if (prev && prev.approval !== 'pending' && !isBlocked(prev.name, prev.slug)) {
          const base = prev.pendingUpdate?.version === pk.latest
            ? (() => { const { pendingUpdate: _pu, ...r } = prev; return r })()
            : prev
          entries.push({ ...base, capabilities: addFinding(base.capabilities, `sec:plugin-shape-regressed@${pk.latest}`) })
          reusedNames.add(cand.name)
          console.log(`  [${entries.length}] ${cand.name} (no plugin-shaped module at v${pk.latest}; approved display kept)`)
        } else {
          rejectedNpm.add(cand.name)
          if (seedNames.has(cand.name)) seedOutcomes.set(cand.name, 'no-plugin-shape')
        }
        return
      }
      const parts: NonNullable<PluginEntry['contains']> = [
        ...(hasEntry && (!scanned || hasPluginShape) ? ['plugin' as const] : []),
        ...(hasSkill ? ['skill' as const] : []),
      ]
      // marketMeta/submission category strings are author-controlled — only
      // canonical taxonomy ids may bind; an unrecognized claim falls back to
      // the classifier instead of minting a global category
      const claimedCats = (marketMeta?.category ?? sub?.category ?? [])
        .map(catId).filter(c => CAT_NAMES[c] !== undefined)
      const entry: PluginEntry = {
        name: cand.name,
        slug,
        aliases: [],
        type: (sub?.type === 'skill' ? 'skill' : 'plugin'),
        contains: parts,
        discoveredVia: cand.discoveredVia as PluginEntry['discoveredVia'],
        source: { kind: 'npm', id: cand.name, ...(repo ? { repo } : {}), ...(repoMeta?.id ? { repoId: repoMeta.id } : {}), ...(pk.latest ? { version: pk.latest } : {}) },
        description: {
          en: marketMeta?.description?.en ?? sub?.desc?.en ?? cand.description,
          ...(marketMeta?.description?.zh || sub?.desc?.zh ? { zh: marketMeta?.description?.zh ?? sub?.desc?.zh } : {}),
        },
        features: feats,
        category: claimedCats.length ? claimedCats
          : classify(cand.name, slug, cand.description ?? '', [...pk.keywords, ...(repoMeta?.topics ?? [])]),
        license: pk.license ?? repoMeta?.license ?? null,
        deprecated: pk.deprecated,
        deprecatedMessage: pk.deprecatedMessage,
        replacement: replacementOf(pk.deprecatedMessage),
        createdAt: pk.createdAt,
        modifiedAt: pk.modifiedAt,
        maintainers: pk.maintainers,
        distTags: pk.distTags,
        firstSeenAt: now,
        latestVersion: pk.latest,
        publishedAt: pk.latestPublishedAt,
        integrity: pk.integrityOf[pk.latest ?? ''] ?? null,
        metrics: { stars: repoMeta?.stars ?? null, npmDownloads30d: downloads, downloadsMonth: downloadsMo, starsDelta30d: null, checkedAt: now },
        // pluginModule/skillPayload describe this version's bytes — same
        // persisted shape evidence the github side records (undefined on a
        // failed scan = absent evidence, never a veto ground)
        capabilities: {
          ...scan,
          pluginModule: scan.scannedAt !== null ? pluginModule : undefined,
          skillPayload: hasSkill,
        },
        // no installable payload → 'skipped' like repo-only entries: the
        // release gate treats it as "deliberately not run", and verifyPartsOf
        // honors the explicit empty contains (never queues). Red flags do not
        // gate the queue — they inform review while the sandbox measures.
        verification: parts.length === 0
          ? { status: 'skipped', level: 'install' }
          : { status: 'unverified' },
        // engines/peerDependencies from the packument's latest version —
        // the field the site/client render as the 兼容性 row (was always {})
        compat: pk.compatOf[pk.latest ?? ''] ?? {},
        approval: 'pending',
        approvalReason: 'awaiting-review',
      }
      // hold-by-default (AI-DIAGNOSIS §4): a version bump on a DISPLAYED entry
      // holds the new version in pendingUpdate and pins display fields to the
      // last approved version. A bump on a pending entry just moves the
      // candidate in place (nothing displayed to protect).
      // VERIFY-FAIL-RULE: a pk.latest already condemned by terminal verify
      // failure must NOT open a hold — the hold would make the dead bytes the
      // verify/review candidate while the rolled-back display (the real
      // candidate under re-measurement) starves unverified. Treat it like
      // "no usable latest": pin display state and keep the blacklist.
      const condemnedLatest = !!pk.latest && !!prev?.failedVerifyVersions?.includes(pk.latest)
      if (prev && prev.approval !== 'pending' && pk.latest !== prev.latestVersion) {
        if (pk.latest && !condemnedLatest) {
          entry.pendingUpdate = {
            version: pk.latest,
            capabilities: entry.capabilities,
            verification: entry.verification,
            ...(entry.features ? { features: entry.features } : {}),
            // the CANDIDATE's parts must be captured before display pinning —
            // entry.contains is about to be rewound to the displayed version;
            // explicit [] means "no installable payload" and must survive
            contains: entry.contains,
            // same for the candidate's engines/peer — entry.compat is about to
            // be pinned to the displayed version below; an empty {} is still
            // the candidate's truth ("no constraints") and must promote, not
            // fall back to the displayed version's compat
            compat: entry.compat,
            // same for the candidate's tarball SRI — entry.integrity is about
            // to be pinned to the displayed version below; release promotes it
            integrity: pk.integrityOf[pk.latest ?? ''] ?? null,
            publishedAt: entry.publishedAt,
            reason: 'awaiting-review',
            heldAt: now,
          }
          entry.approval = prev.approval
          entry.approvalReason = prev.approvalReason
          entry.latestVersion = prev.latestVersion
          entry.publishedAt = prev.publishedAt
          entry.capabilities = prev.capabilities
          entry.verification = prev.verification
          entry.features = prev.features
          // contains is version-scoped like capabilities/verification: pin it
          // to the DISPLAYED version's parts so install routing never offers
          // the held candidate's payload shape for the shown release
          entry.contains = prev.contains
          // compat describes the DISPLAYED version too — the packument
          // carries every version's fields, so pinning is free
          entry.compat = pk.compatOf[prev.latestVersion ?? ''] ?? prev.compat
          entry.source = { ...entry.source, ...(prev.source.version ? { version: prev.source.version } : {}) }
        } else {
          // npm has no latest tag at all, or latest is verify-condemned
          // (VERIFY-FAIL-RULE) — carry the whole display state
          entry.approval = prev.approval
          entry.approvalReason = prev.approvalReason
          entry.pendingUpdate = prev.pendingUpdate
          entry.latestVersion = prev.latestVersion
          entry.publishedAt = prev.publishedAt
          entry.capabilities = prev.capabilities
          entry.verification = prev.verification
          entry.features = prev.features
          entry.contains = prev.contains
          entry.compat = pk.compatOf[prev.latestVersion ?? ''] ?? prev.compat
          entry.source = { ...entry.source, ...(prev.source.version ? { version: prev.source.version } : {}) }
        }
      } else if (prev) {
        entry.approval = prev.approval
        if (prev.approval !== 'pending') {
          // npm latest rolled back to the displayed version — hold survives
          entry.pendingUpdate = prev.pendingUpdate
          entry.approvalReason = prev.approvalReason
        } else {
          // pending candidate updated in place — the old concern reason
          // described the previous candidate version, so reset it. A rebuild
          // at the SAME version (e.g. ruleset upgrade) keeps the annotation.
          entry.approvalReason = pk.latest !== prev.latestVersion ? 'awaiting-review' : prev.approvalReason
        }
      }
      // integrity follows the DISPLAYED version — a held entry pins the approved
      // tarball's SRI, not the pending one (packument carries every version).
      // Compare against the prior anchor ONLY when it described the same
      // version string: a held bump re-tags the DISPLAYED version under its
      // own name (drift → freeze + flag); a candidate bump re-anchors fresh
      // and comparing across versions would false-positive every release.
      if (prev && entry.latestVersion === prev.latestVersion) {
        const dispA = anchorIntegrity(entry.capabilities, prev.integrity,
          entry.latestVersion ? pk.integrityOf[entry.latestVersion] ?? null : null)
        entry.integrity = dispA.integrity
        entry.capabilities = dispA.capabilities
      } else {
        entry.integrity = (entry.latestVersion ? pk.integrityOf[entry.latestVersion] : null) ?? null
      }
      entries.push(entry)
      console.log(`  [${entries.length}] ${cand.name}`)
    } catch (e) {
      console.warn(`candidate ${cand.name} failed:`, (e as Error).message)
      // a crashed seed still owes its issue an explanation — without an
      // outcome the status comment sits at '排队中' until the 30d dead-close
      if (seedNames.has(cand.name)) seedOutcomes.set(cand.name, 'run-error')
    }
  }
  await pool(queue, worker)

  // 3b. github-topic candidates with no npm counterpart (D-1: ghList wiring).
  //     Search results already carry id/stars/createdAt/license/topics — the tree
  //     call doubles as the evidence gate, and the codeload tarball gets the same
  //     static scan npm packages get. fetchMarketMeta/package.json hit
  //     raw.githubusercontent (CDN, uncounted) so they stay free under API quota
  //     exhaustion.
  // npm↔gh dedup compares repo identity case-insensitively — GitHub's display
  // case ('Owner/Repo') vs the packument-normalized value must not slip a
  // duplicate through. The covered filter drops NEW gh candidates only —
  // an EXISTING gh entry is the canonical record for its repo and keeps
  // flowing through ghWorker for metrics/scan freshness (slug-dedup merges
  // the two views at publish); before this exemption it was filtered here
  // and re-added by gone-check every run — a wasted probe with frozen
  // metrics. Submission seeds are exempt too: a human asked for the repo
  // even when an npm twin exists.
  const coveredRepos = new Set(entries.map(e => e.source.repo?.toLowerCase()).filter(Boolean))
  const ghMissing = ghQueue.filter(c => {
    if (coveredRepos.has(c.fullName.toLowerCase())
        && !oldByName.has(c.fullName.toLowerCase())
        && !isSeedRepo(c)) return false
    if (isBlockedAnyCase(c.fullName, c.fullName.toLowerCase())) {
      if (c.discoveredVia.includes('submission')) seedOutcomes.set(c.fullName.toLowerCase(), 'blocklisted')
      return false
    }
    return true
  })
  // admission audit counters — gate outcomes must be countable, not just silent
  // nulls. 'covered' counts only npm-covered candidates; blocklist drops get
  // their own counter (the old math lumped them into covered).
  const ghStats = {
    covered: ghQueue.length - ghMissing.length
      - ghQueue.filter(c => isBlockedAnyCase(c.fullName, c.fullName.toLowerCase())).length,
    blocked: 0, reused: 0, treeTransient: 0, treeEmpty: 0, truncated: 0, archived: 0,
    evidenceRejected: 0, scanFailed: 0, scanOversize: 0, admitted: 0,
  }
  ghStats.blocked = ghQueue.filter(c => isBlockedAnyCase(c.fullName, c.fullName.toLowerCase())).length
  const ghWorker = async (c: (typeof ghMissing)[number]) => {
      // every identity comparison keys on the canonical lowercase repo name —
      // display casing ('Owner/Repo') is kept for the entry NAME only
      const lower = c.fullName.toLowerCase()
      const ghPrev = oldByName.get(lower)
      let cand = c
      let canonicalName: string | null = null
      // submission seeds arrive with fabricated metadata (id:null, stars:0,
      // pushedAt:null, archived:false) — one meta call anchors them to real
      // identity: repoId for repojacking, createdAt for name-reuse
      // tombstones, pushedAt for incremental reuse, canonical casing, and a
      // truthful archived flag (the fake 'false' previously let an archived
      // submission slip past preAdmit). The gate keys on missing identity
      // fields rather than isSeedRepo: code-search results can also arrive
      // with partial repo objects (missing pushed_at or id), and any
      // candidate without both can't reuse-check or repojack-check anyway.
      if (cand.pushedAt == null || cand.id == null) {
        const metaRes = await fetchRepoMeta(cand.fullName, { token: opts.ghToken, fetchFn: f })
        if (metaRes.status === 'rate-limited') rateLimitedCalls++
        if (metaRes.meta) {
          const m = metaRes.meta
          if (m.archived || m.fork) {
            ghStats.archived++
            rejectedGh.add(lower)
            // submissions must nominate the maintained canonical repo — a
            // fork inherits the parent's tree/evidence wholesale
            if (isSeedRepo(cand)) seedOutcomes.set(lower, m.fork ? 'archived-or-fork' : 'archived')
            return null
          }
          canonicalName = m.fullName
          cand = {
            ...cand,
            id: m.id ?? cand.id,
            createdAt: cand.createdAt ?? m.createdAt,
            stars: cand.stars || m.stars,
            pushedAt: cand.pushedAt ?? m.pushedAt,
            license: cand.license ?? m.license,
            topics: cand.topics.length ? cand.topics : m.topics,
            archived: m.archived,
            defaultBranch: cand.defaultBranch === 'HEAD' ? (m.defaultBranch ?? cand.defaultBranch) : cand.defaultBranch,
          }
        } else if (metaRes.status === 'not-found') {
          // definitive 404 — let the tree probe record the repo-not-found
          // rejection below (two endpoints agreeing beats one)
        } else {
          // 'error'/'rate-limited': the identity probe FAILED — proceeding
          // would evaluate every gate below on the fabricated values
          // (archived:false, fork:false, id:null, createdAt:null), silently
          // bypassing the archived/fork guard, repojack repoId check and
          // name-reuse createdAt tombstone. Same posture as a tree failure:
          // keep the old entry / defer a new seed to the next run — with the
          // same pinned-bytes shape heal the tree-transient branch applies.
          ghStats.treeTransient++
          if (isSeedRepo(cand)) seedOutcomes.set(lower, 'repo-fetch-error')
          if (ghPrev) {
            const healed = await healKeptGh(ghPrev, lower)
            if (healed === null && isSeedRepo(cand)) seedOutcomes.set(lower, 'no-plugin-shape')
            return healed
          }
          return null
        }
      }
      // fork guard for candidates that never entered the backfill branch —
      // their payload (code-search/topic hit) already carried pushedAt+id so
      // meta wasn't re-fetched; a truthful fork bit must still reject the same
      // way (preAdmit's fork arm only fires on proven no-own-commits)
      if (cand.fork) {
        rejectedGh.add(lower)
        if (isSeedRepo(cand)) seedOutcomes.set(lower, 'archived-or-fork')
        return null
      }
      // incremental reuse: pushedAt unchanged + same ruleset → carry the prior
      // scan. modifiedAt stores last-seen pushedAt for github-kind entries.
      if (ghPrev && cand.pushedAt && ghPrev.modifiedAt === cand.pushedAt
          && ghPrev.capabilities.rulesetVersion === RULESET_VERSION
          // a github-kind carry-over with no source.version has no byte
          // anchor — verify can't pin what was never recorded, and reuse
          // would preserve the gap forever (pre-anchor legacy rows). Fall
          // through to the full path once: the rebuilt entry anchors
          // source.version = the scanned commit and the slot heals.
          && (ghPrev.source?.kind !== 'github' || !!ghPrev.source.version)
          && !isBlockedAnyCase(cand.fullName, ghPrev.slug)) {
        ghStats.reused++
        reusedNames.add(lower)
        // pushedAt unchanged means the BYTES are identical — but stars move
        // while code doesn't; refresh the metrics stamp from the search hit
        // (free: already in memory) instead of freezing it forever
        return { ...ghPrev, metrics: { ...ghPrev.metrics, stars: cand.stars, checkedAt: now } }
      }
      // evidence gate: a topic tag alone never admits — the tree must show an
      // opencode-specific signal AND an installable artifact. 'HEAD' resolves
      // the default branch server-side — a search-index-stale defaultBranch
      // (branch rename) would 404 a named-ref fetch and falsely filter the repo.
      const treeRes = await fetchRepoTree(cand.fullName, 'HEAD', { token: opts.ghToken, fetchFn: f })
      if (treeRes.status === 'rate-limited') rateLimitedCalls++
      if (treeRes.status === 'error' || treeRes.status === 'rate-limited') {
        // transient failure ≠ junk — keep the old entry rather than dropping it
        // into gone-check on a network hiccup
        ghStats.treeTransient++
        // stamp the outcome like the meta-probe failure above does — a seed
        // repo whose tree keeps erroring must not sit 'queued' unexplained
        // until the 30-day dead cutoff
        if (isSeedRepo(cand)) seedOutcomes.set(lower, 'repo-fetch-error')
        // the tree probe failed but codeload didn't — heal the kept entry's
        // stale 'plugin' claim against its PINNED bytes (different quota),
        // or tombstone it when they prove shapeless + skill-less. Without
        // this a rate-limit storm freezes every kept claim indefinitely.
        if (ghPrev) {
          const healed = await healKeptGh(ghPrev, lower)
          if (healed === null && isSeedRepo(cand)) seedOutcomes.set(lower, 'no-plugin-shape')
          return healed
        }
        return null
      }
      if (!treeRes.paths || treeRes.paths.size === 0) {
        // 404/409 → paths null (gone); a 200 with zero entries is a real repo
        // with no files — equally unusable, and now counted the same instead of
        // leaking into evidenceRejected and mislabeling the audit line
        ghStats.treeEmpty++
        rejectedGh.add(lower)
        if (isSeedRepo(cand)) seedOutcomes.set(lower, treeRes.paths?.size === 0 ? 'no-opencode-evidence' : 'repo-not-found')
        return null
      }   // gone/empty — gone-check decides
      // a truncated tree is INCOMPLETE data, not a verdict — the API cut the
      // deep paths, so evidence judged on the front of the tree alone gets a
      // visible counter (and a finding on the admitted entry), instead of a
      // silent 'evidence-rejected' against partial information
      if (treeRes.truncated) ghStats.truncated++
      const ev = hasRepoEvidence(treeRes.paths, cand.topics, cand.fullName, cand.description)
      if (!ev.ok) {
        // mirror the npm-side rule (hasPluginEvidence above): an APPROVED
        // slot's pinned commit still describes reviewed bytes — HEAD losing
        // its opencode signals must not tombstone the displayed entry (a
        // temporary .opencode/ move or a truncated tree would otherwise
        // delist a live plugin and reset its review state on return).
        // modifiedAt stays stale on purpose: the reuse fast-path must not
        // skip re-evaluation, so a restored tree heals the entry next run.
        if (ghPrev && ghPrev.approval !== 'pending' && !isBlockedAnyCase(ghPrev.name, ghPrev.slug)) {
          return {
            ...ghPrev,
            metrics: { ...ghPrev.metrics, stars: cand.stars, checkedAt: now },
            capabilities: addFinding(ghPrev.capabilities, `sec:evidence-regressed@${(treeRes.sha ?? 'HEAD').slice(0, 12)}`),
          }
        }
        ghStats.evidenceRejected++
        rejectedGh.add(lower)
        if (isSeedRepo(cand)) seedOutcomes.set(lower, 'no-opencode-evidence')
        return null
      }
      // the tree already told us whether a package.json exists — a 404 fetch
      // would only burn a raw.githubusercontent round-trip to learn the same
      const [marketMeta, repoPkg] = await Promise.all([
        fetchMarketMeta(cand.fullName, { token: opts.ghToken, fetchFn: f }),
        treeRes.paths.has('package.json')
          ? fetchRepoPackage(cand.fullName, { fetchFn: f })
          : Promise.resolve<{ pkg: null; status: RepoMetaStatus }>({ pkg: null, status: 'not-found' }),
      ])
      // scan the bytes the resolved sha anchors — the tree call above pinned
      // treeRes.sha (a commit); a second HEAD resolution here races a push and
      // would scan code the recorded pin doesn't describe (codeload accepts a
      // commit sha verbatim — archives are immutable)
      let scan = { scannedAt: null as string | null, rulesetVersion: undefined as string | undefined, findings: [] as string[], redFlags: [] as string[] }
      let scanFiles: string[] = []
      let pluginModule = false
      try {
        // github repo archives carry the whole tree (docs/assets/vendored
        // bits) — 3× the npm cap is routine, and MAX_UNPACKED still bounds
        // what actually inflates in memory
        const tgz = await fetchTarball(`https://codeload.github.com/${cand.fullName}/tar.gz/${treeRes.sha ?? 'HEAD'}`, { fetchFn: f, maxBytes: 192 * 1024 * 1024 })
        const r = await scanTarball(tgz)
        pluginModule = r.pluginModule
        const strip = (p: string) => p.replace(/^[^/]+\//, '')   // owner-repo-sha/ prefix
        scanFiles = r.files.map(strip)
        scan = {
          scannedAt: now,
          rulesetVersion: RULESET_VERSION,
          findings: r.findings.map(x => fmtFinding(x, strip)),
          redFlags: r.redFlags.map(x => fmtFinding(x, strip)),
        }
      } catch (e) {
        const msg = (e as Error).message
        console.warn(`scan failed ${cand.fullName}:`, msg)
        ghStats.scanFailed++
        // oversize repos fail deterministically — stamp the ruleset so the
        // incremental-reuse check above skips re-fetching them every run
        // (retries resume naturally when pushedAt changes). Mark WHY in
        // findings: 'scan failed' alone leaves the issue/diagnose material
        // blind to the cause.
        if (/too large/.test(msg)) { scan.rulesetVersion = RULESET_VERSION; ghStats.scanOversize++; scan.findings.push('scan:oversize-repo') }
      }
      ghStats.admitted++
      // an admitted entry built on a truncated tree says so — deep paths the
      // API never returned could hide evidence the gate didn't see
      if (treeRes.truncated) scan.findings.push('sec:tree-truncated')
      const hasSkill = hasSkillPath(treeRes.paths) || hasSkillPath(new Set(scanFiles))
      const sub = seedRepoMeta.get(lower)
      // repo drift, review anchor: the submission review scanned tree
      // `sub.version`; if HEAD's tree hash moved, the bytes a reviewer saw are
      // gone. This is an identity-level signal → redFlag, not finding: while
      // the entry is still pending it must fail-closed into the human-review
      // surface (sec:* → flaggedAt → docket flag target → release-gate
      // flagsReviewed), the same surface sec:integrity-drift rides on npm.
      // Once the entry is
      // released the verdict-sha anchor (below) takes over — the seed row's
      // stale review sha would otherwise flag forever.
      const drifted = !!(sub?.version && treeRes.sha && sub.version !== treeRes.sha
        && (ghPrev?.approval ?? 'pending') === 'pending')
      // sha embedded for the same reason as the release variant below — a
      // second move while still pending is a NEW flag set, so flaggedAt
      // re-stamps and the docket re-asks instead of inheriting "decided"
      if (drifted && treeRes.sha) scan.redFlags.push(`sec:repo-moved-since-review:${treeRes.sha.slice(0, 12)}`)
      // repo drift, release anchor: a standing human pass stamped sha X at
      // verdict time (submit/concern now record it) but HEAD moved — the
      // displayed install pin now points at bytes no decision covers.
      // Embedding the new sha makes each move a NEW flag set, so flaggedAt
      // re-stamps and every move re-asks the question on the flag surface
      // (a bare flag name would stay "decided" by the last verdict).
      const hvPass = latestHumanByKey.get(vkey(ghPrev?.name ?? canonicalName ?? cand.fullName, null))
      if (hvPass?.verdict === 'pass' && hvPass.sha && treeRes.sha && hvPass.sha !== treeRes.sha
          && (ghPrev?.approval === 'approved' || ghPrev?.approval === 'legacy')) {
        scan.redFlags.push(`sec:repo-moved-since-release:${treeRes.sha.slice(0, 12)}`)
      }
      // same signal one level down: the package.json `name` the review saw
      // differs from what's at HEAD now — reviewed artifact identity changed
      if (sub?.pkg && repoPkg.pkg?.name && sub.pkg !== repoPkg.pkg.name)
        scan.redFlags.push(`sec:repo-pkg-changed:${clip(repoPkg.pkg.name)}`)
      // tombstone identity: a same-name repo reappearing with a different
      // repoId (or a newer createdAt) is a recreated repo under a recycled
      // fullName, not a resurrection
      const tomb = removedByName.get(lower)
      if (tomb?.lastSource?.kind === 'github') {
        if (cand.id && tomb.lastSource.repoId && cand.id !== tomb.lastSource.repoId) {
          scan.redFlags.push('sec:repo-recreated')
        }
        if (tomb.createdAt && cand.createdAt && Date.parse(cand.createdAt) > Date.parse(tomb.createdAt) + 1000) {
          scan.redFlags.push('sec:name-reused')
        }
      }
      // type drives the site badge: declared wins; otherwise a repo whose only
      // artifact is skills is a skill repo, not a plugin
      const pluginArtifact = [...treeRes.paths].some(p => /(^|\/)\.opencode\/(plugin|plugins)\//.test(p))
      const feats = detectFeatures({ exports: repoPkg.pkg?.exports, main: repoPkg.pkg?.main ?? null, files: scanFiles })
      // 'plugin add owner/repo' installs the repo ROOT — npm git specs carry
      // no subdirectory syntax, so a plugin package nested under
      // plugins/<x>/ or a .opencode/ dir below root can never satisfy it.
      // The 'plugin' part requires a ROOT package.json; nested-only plugin
      // evidence previously minted entries that could never verify (every
      // install attempt ends ENOENT package.json → mechanical concern loop).
      // feats (entrypoint resolution) still needs plugin-shaped code — a
      // root package.json `main` can't tell plugin from CLI, the same hole
      // npm had. .opencode/plugin(s)/ dirs are explicit intent and stand
      // alone; a ./gui-experimental bundle carries a different contract.
      // Approved displays keep their claim — contains must not change under
      // a live listing (moved-bytes questions belong to the flag surface).
      // A failed scan is absent evidence — the gate only fires on scanned
      // bytes, and a shapeless pending repo keeps an honest empty contains
      // rather than a 'plugin' claim verify could never satisfy.
      const ghShapeOk = pluginModule || feats.includes('gui') || scan.scannedAt === null
        || !!(ghPrev && ghPrev.approval !== 'pending')
      const pluginPart = treeRes.paths.has('package.json') && (pluginArtifact || (feats.length > 0 && ghShapeOk))
      // badge: a root package.json makes `plugin add o/r` installable at all,
      // so a root-package repo stays plugin-shaped even when nothing yet marks
      // it as a plugin (contains stays evidence-gated below); nested-only
      // evidence with no root package can only ever be skill/manual material
      const type: PluginEntry['type'] = sub?.type === 'skill' ? 'skill'
        : (treeRes.paths.has('package.json') ? 'plugin' : 'skill')
      // contains = parts list: 'plugin' for a root-installable package, plus
      // 'skill' for skill artifacts — drives client install routing
      const ghParts: NonNullable<PluginEntry['contains']> = [
        ...(pluginPart ? ['plugin' as const] : []),
        ...(hasSkill ? ['skill' as const] : []),
      ]
      // github parity with the npm shapelessPlugin gate: a repo that declares
      // a loadable entry (root package.json main/exports — what `plugin add
      // o/r` resolves) but whose scanned bytes hold no plugin-shaped module,
      // no SKILL.md and no explicit .opencode/plugin artifact is a CLI /
      // server / plain lib wearing opencode signals — refused for pending
      // entries ('filtered' via gone-check when the name was already listed).
      // Approved/legacy displays are never touched: they keep their listing
      // and gain a regression finding instead (npm parity). A failed scan is
      // absent evidence — the veto only fires on scanned bytes; a repo with
      // no declared entry stays admissible as honest contains:[] material.
      const ghHasEntry = !!(repoPkg.pkg?.main || repoPkg.pkg?.exports)
      const ghShapeless = scan.scannedAt !== null && ghHasEntry && !hasSkill
        && !pluginModule && !feats.includes('gui') && !pluginArtifact
      if (ghShapeless) {
        if (ghPrev && ghPrev.approval !== 'pending' && !isBlockedAnyCase(ghPrev.name, ghPrev.slug)) {
          return {
            ...ghPrev,
            metrics: { ...ghPrev.metrics, stars: cand.stars, checkedAt: now },
            capabilities: addFinding(ghPrev.capabilities, `sec:plugin-shape-regressed@${(treeRes.sha ?? 'HEAD').slice(0, 12)}`),
          }
        }
        rejectedGh.add(lower)
        if (isSeedRepo(cand)) seedOutcomes.set(lower, 'no-plugin-shape')
        return null
      }
      // marketMeta/submission categories are author-controlled — whitelist
      // to the canonical taxonomy (unrecognized claims fall back to classify)
      const ghClaimedCats = (marketMeta?.category ?? sub?.category ?? [])
        .map(catId).filter(cc => CAT_NAMES[cc] !== undefined)
      // name stability beats case freshness: an existing entry keeps its
      // established name (a display-case-only rename doesn't fork identity);
      // new entries get the API's canonical casing when we fetched meta
      const entryName = ghPrev?.name ?? canonicalName ?? cand.fullName
      const entry: PluginEntry = {
        name: entryName,
        slug: lower,
        aliases: [],
        type,
        contains: ghParts,
        discoveredVia: cand.discoveredVia as PluginEntry['discoveredVia'],
        source: { kind: 'github', id: entryName, repo: canonicalName ?? cand.fullName, ...(cand.id ? { repoId: cand.id } : {}), ...(treeRes.sha ? { version: treeRes.sha } : {}) },
        description: {
          en: marketMeta?.description?.en ?? sub?.desc?.en ?? cand.description,
          ...(marketMeta?.description?.zh || sub?.desc?.zh ? { zh: marketMeta?.description?.zh ?? sub?.desc?.zh } : {}),
        },
        features: feats,
        category: ghClaimedCats.length ? ghClaimedCats
          : classify(cand.fullName, lower, cand.description, cand.topics),
        license: cand.license,
        deprecated: false,
        deprecatedMessage: null,
        replacement: null,
        createdAt: cand.createdAt,
        modifiedAt: cand.pushedAt,
        maintainers: [],
        distTags: {},
        firstSeenAt: ghPrev?.firstSeenAt ?? now,
        latestVersion: null,
        publishedAt: null,
        integrity: null,
        metrics: { stars: cand.stars, npmDownloads30d: null, downloadsMonth: null, starsDelta30d: null, checkedAt: now },
        // pluginModule/skillPayload describe the PINNED bytes — persisted so
        // shape-heal can re-judge kept entries without any api.github.com
        // call. A failed scan leaves pluginModule undefined (absent evidence,
        // never a veto ground); skillPayload still records the tree-side
        // SKILL.md check which doesn't need the tarball.
        capabilities: {
          ...scan,
          pluginModule: scan.scannedAt !== null ? pluginModule : undefined,
          skillPayload: hasSkill,
        },
        // parts-aware initial state: an installable payload (plugin/skill) is
        // 'unverified' and enters the shard queue — github-kind now verifies
        // via `plugin add owner/repo#<commit>` / codeload structure checks.
        // Only an entry with NO installable parts stays 'skipped' — the
        // "deliberately not run" state RELEASABLE admits so a human pass can
        // still release a docs-only repo. Red flags no longer gate the queue:
        // they inform review while the sandbox measures every payload.
        // Display layers render latestVersion===null as "nothing to install".
        verification: {
          status: ghParts.length === 0 ? 'skipped' : 'unverified',
          level: 'install',
        },
        // repo-root package.json carries engines/peerDependencies too
        compat: compatStrings(repoPkg.pkg?.engines, repoPkg.pkg?.peerDependencies),
        // drift is enforced, not just noted: the sec:repo-moved-* redFlags
        // above ride the flag review surface (flaggedAt → docket/digest), and
        // repo verdicts stamped with the reviewed sha get refused by shaOk
        // when the pinned commit moved — same pin discipline npm gets from
        // dist.integrity, keyed on name@'' (repo verdicts have no version
        // slot).
        approval: ghPrev?.approval ?? 'pending',
        ...(ghPrev?.approvalReason ? { approvalReason: ghPrev.approvalReason } : {}),
      }
      return entry
  }

  // gone-check bookkeeping + the pending shape-veto live here (before the
  // worker pool) because ghWorker's transient branch heals kept entries
  // through the same judgment — a rate-limited tree/meta probe must not
  // freeze a stale 'plugin' claim forever.
  const removedNow: RemovedEntry[] = []
  /** names already tombstoned by shape-heal this run — goneCheck must not
   *  resurrect them when the discovery probe that follows also fails */
  const healedOut = new Set<string>()
  /** per-run cap on heal codeload scans — each is a full repo tarball, so
   *  the backfill of pre-field entries spreads across runs instead of
   *  bursting the runner's bandwidth in one pass */
  let healBudget = Math.max(0, Number(process.env.CATALOG_HEAL_BUDGET ?? 100) || 0)
  // CATALOG_VETO_DRY_RUN=1 previews the pending shape-veto the rescan path
  // applies (the kept-entry counterpart of the candidate-path gate) —
  // report only, no tombstones, so a ruleset bump can be rehearsed first
  const vetoDryRun = opts.vetoDryRun ?? /^(1|true)$/i.test(process.env.CATALOG_VETO_DRY_RUN ?? '')
  const vetoReport: { name: string; version: string | null; kind: 'npm' | 'github'; action: string }[] = []

  /** pinned-bytes shape heal for kept github entries the api.github.com
   *  budget can't reach. Rate-limit storms freeze tree/meta probes, but
   *  codeload tarballs ride a different quota — the pending 'plugin' claim
   *  can still be re-judged against the PINNED commit (immutable archive,
   *  same bytes source.version anchors). capabilities.pluginModule /
   *  skillPayload persist the verdict so repeat checks are free; a bounded
   *  codeload scan backfills entries scanned before the fields existed.
   *  Returns the entry (possibly contains/capabilities-corrected), or null
   *  when the pinned bytes prove shapeless + no skill payload — the caller
   *  turns that into a 'filtered' tombstone. Absent evidence (scan failure,
   *  budget exhausted, unpinned entry) keeps the entry unchanged: a failed
   *  probe is never proof of shapelessness. */
  const healGhShape = async (e: PluginEntry): Promise<PluginEntry | null> => {
    if (e.source.kind !== 'github' || e.approval !== 'pending'
        || e.features?.includes('gui') || !e.source.version
        || !verifyPartsOf(e).includes('plugin')) return e
    let cur = e
    let pm = cur.capabilities.pluginModule
    let sp = cur.capabilities.skillPayload
    if (pm === undefined || (pm === false && sp === undefined)) {
      if (healBudget <= 0) return e
      healBudget--
      try {
        const repo = cur.source.repo ?? cur.name
        const tgz = await fetchTarball(`https://codeload.github.com/${repo}/tar.gz/${cur.source.version}`, { fetchFn: f, maxBytes: 192 * 1024 * 1024 })
        const r = await scanTarball(tgz)
        // gui-entrypoint evidence stands alongside pluginModule — admission
        // parity (detectFeatures on the same bytes), or a gui-only package
        // heals into a 'filtered' tombstone it never deserved (#7657)
        pm = r.pluginModule || detectFeatures({ exports: r.pkgExports ?? null, main: r.pkgMain ?? null, files: r.files }).includes('gui')
        sp = hasSkillPath(new Set(r.files.map(p => p.replace(/^[^/]+\//, ''))))
        cur = { ...cur, capabilities: { ...cur.capabilities, pluginModule: pm, skillPayload: sp } }
      } catch { return e }
    }
    if (pm !== false) return cur
    // shapeless on the pinned bytes — the same judgment rescanStaleGh and
    // the npm kept-entry veto apply: a skill payload keeps an honest
    // ['skill'] claim, skill-less shapeless is refused outright
    const parts = verifyPartsOf(cur).filter(p => p !== 'plugin')
    if (sp === true) {
      if (!parts.includes('skill')) parts.push('skill')
      vetoReport.push({ name: cur.name, version: null, kind: 'github', action: `${vetoDryRun ? 'would-' : ''}contains→[${parts.join(',')}]` })
      console.log(`  shape-heal ${cur.name}: plugin claim unsupported → contains [${parts.join(',')}]${vetoDryRun ? ' (dry-run)' : ''}`)
      return vetoDryRun ? cur : { ...cur, contains: parts }
    }
    vetoReport.push({ name: cur.name, version: null, kind: 'github', action: `${vetoDryRun ? 'would-' : ''}filter` })
    console.log(`  shape-heal ${cur.name}: no plugin-shaped module → ${vetoDryRun ? 'WOULD filter (dry-run)' : 'filtered'}`)
    return vetoDryRun ? cur : null
  }

  /** heal + tombstone bookkeeping for a kept github entry whose api probe
   *  failed — returns the healed entry, or null after recording the
   *  'filtered' tombstone (healedOut blocks goneCheck resurrection) */
  const healKeptGh = async (e: PluginEntry, lower: string): Promise<PluginEntry | null> => {
    const healed = await healGhShape(e)
    if (healed !== null) return healed
    healedOut.add(lower)
    removedNow.push({
      slug: e.slug, name: e.name, lastSource: e.source,
      disappearedAt: now, reason: 'filtered', createdAt: e.createdAt,
    })
    return null
  }

  await pool(ghMissing, async c => {
    try {
      const e = await ghWorker(c)
      if (e) entries.push(e)
    } catch (err) {
      // same per-candidate isolation as the npm worker — one malformed repo
      // must not fail the whole generate after the npm side already produced
      console.warn(`github candidate ${c.fullName} failed:`, (err as Error).message)
      if (isSeedRepo(c)) seedOutcomes.set(c.fullName.toLowerCase(), 'run-error')
    }
  })
  console.log(`github-kind: ${ghStats.admitted} admitted (${ghStats.reused} reused, ${ghStats.covered} npm-covered, ` +
    `${ghStats.blocked} blocked, ${ghStats.evidenceRejected} evidence-rejected, ${ghStats.archived} archived-or-fork, ` +
    `${ghStats.treeTransient} transient-kept, ${ghStats.treeEmpty} empty, ${ghStats.truncated} truncated-tree, ` +
    `${ghStats.scanFailed} scan-failed of which ${ghStats.scanOversize} oversize)`)
  if (rateLimitedCalls > 0) {
    console.warn(`github api rate-limited on ${rateLimitedCalls} call(s) — repoId/tree coverage partial; heals on subsequent runs`)
  }

  // 4. gone-check: old entries missing from fresh set — probe before tombstoning (F-2).
  //    'filtered' requires POSITIVE rejection evidence (admission gate actually
  //    saw and rejected it this run). A live entry the discovery surface simply
  //    missed — search truncated, topic sort window passed, worker crash — is
  //    kept, not tombstoned: absence from a paginated search result is not
  //    evidence of anything (R-3). Real departures still tombstone via 404.
  const freshNames = new Set(entries.map(e => e.name.toLowerCase()))

  // periodic ruleset sweep (bounded slice per run): carried-over entries whose
  // scan predates the current ruleset never re-enter discovery, so without a
  // sweep a ruleset upgrade would leave them judged by retired rules forever.
  // Failed scans stay retryable (undefined rulesetVersion is stale by
  // definition); the oversize stamp exempts itself since it IS current-rules.
  // CATALOG_RESCAN_BUDGET lets a manual dispatch run a bulk sweep instead of
  // grinding through thousands of stale entries at 20/hour.
  let rescanBudget = Math.max(0, Number(process.env.CATALOG_RESCAN_BUDGET ?? 20) || 20)
  const staleCaps = (c: PluginEntry['capabilities'] | undefined) =>
    c !== undefined && c.rulesetVersion !== RULESET_VERSION
  // returns null when the pending shape-veto refuses the entry — the
  // caller (goneCheck) turns that into a 'filtered' tombstone
  const rescanStaleNpm = async (e: PluginEntry, pk: { tarballOf: Record<string, string | undefined>; integrityOf: Record<string, string | undefined> } | null): Promise<PluginEntry | null> => {
    if (!pk) return e
    // candidateSlot: a pending entry's leftover hold is the B3 inverted
    // state — rescanning/drift-checking it burns budget on dead bytes and
    // keeps the shadow alive; the candidate slot is what needs fresh rules
    const pu = candidateSlot(e)
    const needScan = staleCaps(e.capabilities) || staleCaps(pu?.capabilities)
    let caps = e.capabilities
    let puCaps = pu?.capabilities
    let puScanned = false
    // fresh-scan shape evidence for the DISPLAYED slot — the pending
    // plugin-shape veto below consumes it (worker parity: a ruleset rescan
    // must re-judge the plugin claim, not just refresh findings). null =
    // scan didn't run/succeed → absent evidence, never a veto
    let dispShape: { pluginModule: boolean; files: string[]; pkgExports?: unknown; pkgMain?: string | null } | null = null
    let puShape: { pluginModule: boolean; files: string[]; pkgExports?: unknown; pkgMain?: string | null } | null = null
    if (needScan && rescanBudget > 0) {
      rescanBudget--
      const scanOf = async (ver: string | null, c: PluginEntry['capabilities']): Promise<{
        caps: PluginEntry['capabilities']
        shape: { pluginModule: boolean; files: string[]; pkgExports?: unknown; pkgMain?: string | null } | null
      }> => {
        if (!staleCaps(c) || !ver) return { caps: c, shape: null }
        const url = pk.tarballOf[ver]
        if (!url) return { caps: c, shape: null }
        try {
          const r = await scanTarball(await fetchTarball(url, { fetchFn: f }))
          return {
            caps: {
              scannedAt: now, rulesetVersion: RULESET_VERSION,
              // shape evidence for this slot's bytes — same fields the
              // github side persists (absent-evidence = undefined, and a
              // successful scan always writes a definite boolean)
              pluginModule: r.pluginModule,
              skillPayload: hasSkillPath(new Set(r.files.map(f => f.replace(/^package\//, '')))),
              findings: [...new Set([...r.findings.map(x => fmtFinding(x)), ...keepFindings(c)])],
              // union the persistent flags — sec:repo-recreated/sec-delta:* are
              // re-derived by NO layer once repoId/findings converge (keepFlags)
              redFlags: [...new Set([...r.redFlags.map(x => fmtFinding(x)), ...keepFlags(c)])],
            },
            shape: { pluginModule: r.pluginModule, files: r.files, ...(r.pkgExports !== undefined ? { pkgExports: r.pkgExports } : {}), ...(r.pkgMain !== undefined ? { pkgMain: r.pkgMain } : {}) },
          }
        } catch { return { caps: c, shape: null } }
      }
      const dispScan = await scanOf(e.latestVersion, caps)
      caps = dispScan.caps
      dispShape = dispScan.shape
      if (pu) {
        const next = await scanOf(pu.version, puCaps!)
        if (next.caps !== puCaps) { puCaps = next.caps; puScanned = true }
        puShape = next.shape
      }
    }
    // integrity drift check is free — the gone-probe already fetched pk, and
    // an entry dropped from discovery never reaches refreshMeta/pin paths, so
    // this sweep is the only place a re-tag here can be caught. Displayed slot
    // freezes its anchor (install SRI fails closed on the swapped bytes); the
    // held slot re-anchors to whatever bytes the current caps describe — the
    // rescanned tarball when a rescan ran, else the previously anchored ones.
    const dispA = e.latestVersion
      ? anchorIntegrity(caps, e.integrity ?? null, pk.integrityOf[e.latestVersion] ?? null)
      : { integrity: e.integrity ?? null, capabilities: caps }
    let puIntegrity = pu?.integrity ?? null
    if (pu) {
      const regSha = pk.integrityOf[pu.version] ?? null
      const drift = puIntegrity !== null && regSha !== null && puIntegrity !== regSha
      if (drift) puCaps = { ...puCaps!, redFlags: [...new Set([...puCaps!.redFlags, DRIFT_FLAG])] }
      puIntegrity = puScanned ? (regSha ?? puIntegrity) : (puIntegrity ?? regSha)
    }
    const puChanged = pu !== null
      && (puCaps !== pu.capabilities || puIntegrity !== (pu.integrity ?? null))
    // plugin-shape veto for PENDING kept entries — the same judgment the
    // candidate worker applies to new packages: displayed bytes scanned,
    // a 'plugin' part claimed (contains, or the type fallback), but no
    // plugin-shaped module and no SKILL.md/GUI exemption → the claim is
    // unsupported. A skill payload keeps an honest ['skill'] (worker
    // parity — shapeless+skill is not a rejection); a skill-less shapeless
    // pending entry is refused outright (null → 'filtered' tombstone).
    // Approved/legacy displays are never touched: rescan re-judges bytes
    // already on display, and those were admitted under older rules —
    // removal decisions for them belong to the human docket, not a sweep.
    // shape judgment parity with the admission worker: hasPluginShape there
    // is `pluginModule || detectFeatures(...).includes('gui')` on the SAME
    // bytes — the sweep veto originally consulted only scan pluginModule plus
    // the entry's STORED features, so a package whose shape evolved after
    // admission (finshield added its gui export in a later version) was
    // vetoed on evidence admission would have accepted (#7657). The pending
    // slot is evidence too: a shapely candidate means the package IS a
    // plugin — the shapeless display is a versioning artifact, not proof
    // the claim is unsupported.
    const shapeFeatsOf = (sh: typeof dispShape) => sh
      ? detectFeatures({ exports: sh.pkgExports ?? null, main: sh.pkgMain ?? null, files: sh.files })
      : []
    const shapelyEvidence = (sh: typeof dispShape) =>
      !!sh && (sh.pluginModule || shapeFeatsOf(sh).includes('gui'))
    const puShapely = shapelyEvidence(puShape) || puCaps?.pluginModule === true
    let vetoContains: PluginEntry['contains'] | undefined
    if (e.approval === 'pending' && dispShape && !shapelyEvidence(dispShape) && !puShapely
        && !e.features?.includes('gui') && verifyPartsOf(e).includes('plugin')) {
      const skillPaths = new Set(dispShape.files.map(f => f.replace(/^package\//, '')))
      const kept = verifyPartsOf(e).filter(p => p !== 'plugin')
      if (hasSkillPath(skillPaths)) {
        if (!kept.includes('skill')) kept.push('skill')
        vetoReport.push({ name: e.name, version: e.latestVersion, kind: 'npm', action: `${vetoDryRun ? 'would-' : ''}contains→[${kept.join(',')}]` })
        console.log(`  shape-veto ${e.name}@${e.latestVersion}: plugin claim unsupported → contains [${kept.join(',')}]${vetoDryRun ? ' (dry-run)' : ''}`)
        if (!vetoDryRun) vetoContains = kept
      } else {
        const ev = `pluginModule=false gui=false${puShape ? ' pu-shapeless' : ' pu-no-evidence'} feats=[${shapeFeatsOf(dispShape).join(',')}]`
        vetoReport.push({ name: e.name, version: e.latestVersion, kind: 'npm', action: `${vetoDryRun ? 'would-' : ''}filter (${ev})` })
        console.log(`  shape-veto ${e.name}@${e.latestVersion}: no plugin-shaped module (${ev}) → ${vetoDryRun ? 'WOULD filter (dry-run)' : 'filtered'}`)
        if (!vetoDryRun) return null
      }
    }
    return {
      ...e, capabilities: dispA.capabilities, integrity: dispA.integrity,
      ...(vetoContains !== undefined ? { contains: vetoContains } : {}),
      ...(pu && puChanged ? { pendingUpdate: { ...pu, capabilities: puCaps!, integrity: puIntegrity } } : {}),
    }
  }
  // rescanStaleNpm returns null on a pending shape-veto — the kept entry
  // falls through to the 'filtered' tombstone below instead of surviving
  const keepRescannedNpm = async (e: PluginEntry, pk: Parameters<typeof rescanStaleNpm>[1]) => {
    const re = await rescanStaleNpm(e, pk)
    if (re === null) return false
    entries.push(re)
    return true
  }
  const rescanStaleGh = async (e: PluginEntry, pushedAt: string | null): Promise<PluginEntry | null> => {
    // two triggers share the budget: a ruleset bump owes every kept entry a
    // re-scan, and an upstream push owes it fresh drift flags + a re-anchored
    // pin. Without the pushedAt arm a fallen-out-of-discovery repo could move
    // forever while its entry kept the last scanned commit and yesterday's
    // flags — npm kept-entries get the same drift check free every run via
    // the abbreviated packument's integrityOf, and discovered gh entries
    // re-derive on every pushedAt hit in ghWorker.
    const upstreamMoved = pushedAt !== null && e.modifiedAt !== pushedAt
    if (rescanBudget <= 0 || (!staleCaps(e.capabilities) && !upstreamMoved)) return e
    rescanBudget--
    try {
      const repo = e.source.repo ?? e.name
      const tree = await fetchRepoTree(repo, 'HEAD', { token: opts.ghToken, fetchFn: f })
      if (tree.status === 'rate-limited') rateLimitedCalls++
      if (!tree.paths) return e
      // same pin discipline as ghWorker: scan the resolved commit, not a
      // second HEAD resolution that could have moved between the two calls
      const tgz = await fetchTarball(`https://codeload.github.com/${repo}/tar.gz/${tree.sha ?? 'HEAD'}`, { fetchFn: f })
      const r = await scanTarball(tgz)
      const strip = (p: string) => p.replace(/^[^/]+\//, '')
      const redFlags = r.redFlags.map(x => fmtFinding(x, strip))
      // an aged-out entry never sees ghWorker — mirror its drift flags here
      // or a moved HEAD re-anchors source.version silently (reviewed commit →
      // unreviewed pin with nothing for the flag/docket surfaces to catch)
      const sub = seedRepoMeta.get(repo.toLowerCase())
      if (sub?.version && tree.sha && sub.version !== tree.sha
          && (e.approval ?? 'pending') === 'pending') {
        redFlags.push(`sec:repo-moved-since-review:${tree.sha.slice(0, 12)}`)
      }
      const hvPass = latestHumanByKey.get(vkey(e.name, null))
      if (tree.sha && hvPass?.verdict === 'pass' && hvPass.sha && hvPass.sha !== tree.sha
          && (e.approval === 'approved' || e.approval === 'legacy')) {
        redFlags.push(`sec:repo-moved-since-release:${tree.sha.slice(0, 12)}`)
      }
      if (sub?.pkg && tree.paths.has('package.json')) {
        const repoPkg = await fetchRepoPackage(repo, { fetchFn: f })
        if (repoPkg.pkg?.name && sub.pkg !== repoPkg.pkg.name)
          redFlags.push(`sec:repo-pkg-changed:${clip(repoPkg.pkg.name)}`)
      }
      // plugin-shape honesty for PENDING kept repos — ghWorker parity: a
      // 'plugin' contains claim needs plugin-shaped code unless explicit
      // .opencode/plugin(s) artifact evidence or a GUI entrypoint stands.
      // Fresh shapeless candidates are admitted with honest contains rather
      // than tombstoned, so the keep-path rewrites the stale claim the same
      // way — except a shapeless + skill-less pending entry, which is
      // refused outright (null → 'filtered' tombstone, npm parity). Approved/
      // legacy displays keep their claim: contains must not change under a
      // live listing.
      let vetoContains: PluginEntry['contains'] | undefined
      // skillPaths is computed once — the veto judges it and the
      // capabilities stamp below persists the same evidence (skillPayload
      // describes the pinned bytes for shape-heal's free re-checks)
      const skillPaths = new Set([...tree.paths, ...r.files.map(strip)])
      const ghFeats = detectFeatures({ exports: r.pkgExports ?? null, main: r.pkgMain ?? null, files: r.files })
      if (e.approval === 'pending' && !r.pluginModule && !ghFeats.includes('gui') && !e.features?.includes('gui')
          && verifyPartsOf(e).includes('plugin')
          && ![...tree.paths].some(p => /(^|\/)\.opencode\/(plugin|plugins)\//.test(p))) {
        const kept = verifyPartsOf(e).filter(p => p !== 'plugin')
        if (hasSkillPath(skillPaths)) {
          if (!kept.includes('skill')) kept.push('skill')
          vetoReport.push({ name: e.name, version: null, kind: 'github', action: `${vetoDryRun ? 'would-' : ''}contains→[${kept.join(',')}]` })
          console.log(`  shape-veto ${e.name}: plugin claim unsupported → contains [${kept.join(',')}]${vetoDryRun ? ' (dry-run)' : ''}`)
          if (!vetoDryRun) vetoContains = kept
        } else {
          vetoReport.push({ name: e.name, version: null, kind: 'github', action: `${vetoDryRun ? 'would-' : ''}filter` })
          console.log(`  shape-veto ${e.name}: no plugin-shaped module → ${vetoDryRun ? 'WOULD filter (dry-run)' : 'filtered'}`)
          if (!vetoDryRun) return null
        }
      }
      // the pinned commit moved → the carried verification measured DIFFERENT
      // bytes. Reset to unverified so plan re-queues the new sha (merge's
      // samePinnedBytes gate can't help here — the stale status arrives
      // inside this fresh entry, not via the prevVer restore). Evidence
      // fields (verifiedAt/runUrl/integrity) stay as the audit trail of what
      // WAS measured; any redFlags on the slot hold it at the release gate.
      const moved = !!(tree.sha && e.source.version && tree.sha !== e.source.version)
      // reset only for slots plan can actually re-queue — a no-payload entry
      // (contains:[], or only command/agent/mcp parts) flipped to 'unverified'
      // sits "还没验" forever: verifyQueued requires plugin/skill parts, so
      // its prior status was the honest one
      const ghParts = vetoContains ?? verifyPartsOf(e)
      const reverify = moved && (ghParts.includes('plugin') || ghParts.includes('skill'))
      return {
        ...e,
        ...(vetoContains !== undefined ? { contains: vetoContains } : {}),
        capabilities: {
          scannedAt: now, rulesetVersion: RULESET_VERSION,
          // shape evidence for this pinned commit — shape-heal re-judges
          // kept entries from these fields without any api.github.com call
          pluginModule: r.pluginModule,
          skillPayload: hasSkillPath(skillPaths),
          // non-scan findings union back in (repo-mismatch/drift/delta signals
          // nothing re-derives on this keep-path); tree-truncated is the one
          // exception — it describes THIS probe's completeness, so it
          // re-derives fresh below instead of carrying a stale marker
          findings: [...new Set([
            ...r.findings.map(x => fmtFinding(x, strip)),
            ...keepFindings(e.capabilities).filter(f => f !== 'sec:tree-truncated'),
            ...(tree.truncated ? ['sec:tree-truncated'] : []),
          ])],
          // same for redFlags — sec:repo-recreated (repojack distrust) is
          // re-derived by no layer after repoId converges; the moved-since-*/
          // pkg-changed payload flags are re-derived fresh above, so the old
          // values are deliberately NOT kept
          redFlags: [...new Set([...redFlags, ...keepFlags(e.capabilities)])],
        },
        ...(reverify ? { verification: { ...e.verification, status: 'unverified' as const } } : {}),
        ...(tree.sha ? { source: { ...e.source, version: tree.sha } } : {}),
        // modifiedAt IS last-seen pushedAt for github-kind entries — record
        // the observed value so the moved-trigger doesn't refire every run
        ...(pushedAt !== null ? { modifiedAt: pushedAt } : {}),
      }
    } catch { return e }
  }

  const goneCheck = async (e: PluginEntry) => {
    const lower = e.name.toLowerCase()
    // shape-heal already tombstoned this name in ghWorker's transient
    // branch — re-probing it here could only resurrect a proven shapeless
    // entry when the same rate limit that triggered the heal persists
    if (healedOut.has(lower)) return
    let reason: RemovedEntry['reason'] = 'unknown'
    if (cappedOut.has(lower)) reason = 'capped'
    else if (isBlockedAnyCase(e.name, e.slug) || blockedFresh.has(lower)) reason = 'manual'
    else if (e.source.kind === 'npm') {
      // abbreviated packument — the probe only needs existence + dist.tarball
      const { pk, status } = await fetchPackument(e.name, { fetchFn: f, abbreviated: true })
      if (status === 'error') {
        // transient failure (429/5xx/network) is NOT proof of disappearance —
        // keep the stale entry rather than emitting a false tombstone (F-2).
        entries.push(e)
        return
      }
      if (status === 'ok' && !rejectedNpm.has(lower)) {
        // kept-entry re-gate: keyword windows can't hold every package
        // (keywords:opencode alone answers 10k+ hits against a 2.5k page
        // budget), so an aged-out entry never re-sees the admission gate —
        // a gate tightening (foreign-host demotion) would never reach it.
        // The name/desc/repo-slug prefilter is free; a self-declared
        // foreign host costs one full packument so the real gate's
        // keywords/readme arms decide (abbreviated has neither field).
        const descText = `${e.description?.en ?? ''} ${e.description?.zh ?? ''}`
        if (foreignHostDeclared({ name: e.name, text: descText })
            || foreignHostDeclared({ name: e.source.repo ?? '' })) {
          const { pk: full } = await fetchPackument(e.name, { fetchFn: f })
          const evOk = full ? hasPluginEvidence({ name: full.name, keywords: full.keywords, main: full.main ?? undefined, exports: full.exports, readme: full.readme ?? undefined }).ok : null
          if (evOk === false && e.approval === 'pending') { reason = 'filtered' }
          else if (evOk === false) { entries.push({ ...e, capabilities: addFinding(e.capabilities, `sec:evidence-regressed@${pk?.latest ?? 'kept'}`) }); return }
          else if (await keepRescannedNpm(e, pk)) return
        } else if (await keepRescannedNpm(e, pk)) return
      }
      reason = status === 'not-found' ? 'npm-404' : 'filtered'
    }
    // github-kind entries never pass through the candidate filters — but a
    // discovery-side rate-limit/error silently truncates search results, so a
    // missing entry needs a live re-probe before the tombstone (same fail-closed
    // posture as the npm side)
    else if (e.source.kind === 'github') {
      const { status, meta } = await fetchRepoMeta(e.source.repo ?? e.name, { token: opts.ghToken, fetchFn: f })
      if (status === 'rate-limited') rateLimitedCalls++
      if (status === 'error' || status === 'rate-limited') {
        // the meta probe failed but codeload didn't — heal the pending
        // 'plugin' claim against the PINNED bytes before keeping the entry
        // frozen. null = shapeless + skill-less proven → 'filtered' below.
        const healed = await healGhShape(e)
        if (healed !== null) {
          entries.push(healed)
          return
        }
      }
      if (status === 'ok' && !rejectedGh.has(lower)) {
        // same kept-entry re-gate as the npm arm — repo topics/name/desc
        // declare the foreign host for free; only those cost a tree fetch
        // so the real gate's .opencode/ + opencode.json arms can decide
        const repo = e.source.repo ?? e.name
        const descText = `${e.description?.en ?? ''} ${e.description?.zh ?? ''}`
        if (foreignHostDeclared({ topics: meta?.topics, name: repo, text: descText })) {
          const tree = await fetchRepoTree(repo, 'HEAD', { token: opts.ghToken, fetchFn: f })
          const evOk = tree.paths ? hasRepoEvidence(tree.paths, meta?.topics ?? [], repo, descText).ok : null
          if (evOk === false && e.approval === 'pending') { reason = 'filtered' }
          else if (evOk === false) { entries.push({ ...e, capabilities: addFinding(e.capabilities, `sec:evidence-regressed@${(tree.sha ?? 'HEAD').slice(0, 12)}`) }); return }
          else {
            // rescanStaleGh returns null on the pending shape-veto — fall
            // through to the 'filtered' tombstone below (npm parity)
            const re = await rescanStaleGh(e, meta?.pushedAt ?? null)
            if (re !== null) { entries.push(re); return }
          }
        } else {
          const re = await rescanStaleGh(e, meta?.pushedAt ?? null)
          if (re !== null) { entries.push(re); return }
        }
      }
      reason = status === 'not-found' ? 'repo-404' : 'filtered'
    }
    removedNow.push({
      slug: e.slug, name: e.name, lastSource: e.source,
      disappearedAt: now, reason,
      // the birth stamp lets a future same-name re-entry tell "resurrected
      // object" from "recycled name" (name-reuse detection, P1-5)
      createdAt: e.createdAt,
    })
  }
  const missing = (old?.plugins ?? []).filter(e => !freshNames.has(e.name.toLowerCase()))
  // flagged-first order: entries carrying red flags are what actually gate
  // the human review queue — under a new ruleset their flags may demote,
  // so they must not queue behind thousands of clean entries for the same
  // 20-per-run budget
  const flagN = (e: PluginEntry) =>
    (e.capabilities?.redFlags.length ?? 0) + (candidateSlot(e)?.capabilities?.redFlags.length ?? 0)
  missing.sort((a, b) => flagN(b) - flagN(a))
  await pool(missing, goneCheck)
  if (removedNow.length) {
    console.log(`removed: ${removedNow.length} (${removedNow.map(r => `${r.name}:${r.reason}`).join(', ')})`)
  }

  // 5. build index (merge + corruption gate)
  const { index, gate } = buildIndex(entries, old, {
    opencodeVersion: OPENCODE_VERSION, now, rulesetVersion: RULESET_VERSION, removed: removedNow,
  })
  if (!gate.ok && !opts.forceGate) throw new Error(`publish gate: ${gate.reason}`)
  if (!gate.ok) console.error(`publish gate: ${gate.reason} — overridden by --force-gate`)

  // VERIFY-FAIL-RULE post-pass (pipeline/verify/fail-rule.ts): terminal
  // verify failures act on the merged index — pending candidates are
  // rejected outright (tombstone + verifyFailedVersion pin, stamped onto
  // seed submissions below), displayed versions roll back to the closest
  // installable older release or delist when the packument has none.
  const failRule = await applyVerifyFailRules(index.plugins, index.removed, {
    now, fetchFn: f,
    since: process.env.VERIFY_FAIL_SINCE || VERIFY_FAIL_RULE_SINCE,
    rollbackCap: process.env.VERIFY_ROLLBACK_CAP ? Number(process.env.VERIFY_ROLLBACK_CAP) : undefined,
    log: m => console.log(m),
  })
  index.plugins = failRule.plugins
  for (const [k, v] of failRule.rejected) seedOutcomes.set(k, v)
  if (failRule.rolledBack.length || failRule.delisted.length)
    console.log(`verify-fail-rule: rolled back ${failRule.rolledBack.length} [${failRule.rolledBack.join(', ')}], delisted ${failRule.delisted.length} [${failRule.delisted.join(', ')}]`)

  // seed rejection receipts — the publish job stamps these onto submissions.txt
  // rows so a rejected submission's status comment says why, not '排队中'
  if (opts.seedOutcomesPath) {
    writeFileSync(opts.seedOutcomesPath, JSON.stringify(Object.fromEntries(seedOutcomes)))
    if (seedOutcomes.size) console.log(`seed outcomes: ${[...seedOutcomes].map(([k, v]) => `${k}→${v}`).join(', ')}`)
  }

  // shape-veto audit — every kept-entry plugin-shape action this run
  // (filtered tombstones, contains rewrites, dry-run would-hits). Always
  // written when a path is given so the artifact exists even when empty.
  if (opts.vetoReportPath) {
    writeFileSync(opts.vetoReportPath, JSON.stringify(vetoReport, null, 2))
    if (vetoReport.length) console.log(`shape-veto report: ${vetoReport.length} action(s) → ${opts.vetoReportPath}`)
  }

  // metrics-history sidecar: snapshot {stars, npmDownloads30d} only on runs
  // that actually re-probed (checkedAt === now marks a fresh fetch — reused
  // entries keep their cadence points without duping a week-old reading),
  // keep a ~95d window, and derive starsDelta30d from the newest point that
  // is itself ≥30d old. Until ~30d of snapshots accumulate, delta is null —
  // honestly absent, not zero.
  if (opts.metricsHistPath) {
    const hist = loadMetricsHistory(opts.metricsHistPath)
    const nowMs = Date.parse(now)
    const today = now.slice(0, 10)
    const live = new Set(index.plugins.map(e => e.name))
    for (const k of Object.keys(hist.e)) if (!live.has(k)) delete hist.e[k]
    for (const e of index.plugins) {
      const rec = hist.e[e.name] ??= {}
      if (e.metrics.checkedAt === now) {
        const put = (a: HistPts | undefined, v: number | null): HistPts | undefined => {
          if (v == null) return a
          const out = a ?? []
          const last = out[out.length - 1]
          if (last && new Date(last[0]).toISOString().slice(0, 10) === today) { last[0] = nowMs; last[1] = v }
          else out.push([nowMs, v])
          return out
        }
        rec.s = put(rec.s, e.metrics.stars)
        rec.d = put(rec.d, e.metrics.npmDownloads30d)
      }
      for (const k of ['s', 'd'] as const) {
        const a = rec[k]
        if (a) {
          const keep = a.filter(p => nowMs - p[0] <= HIST_WINDOW_MS)
          if (keep.length) rec[k] = keep; else delete rec[k]
        }
      }
      e.metrics.starsDelta30d = delta30(rec.s, e.metrics.stars, nowMs)
    }
    try { writeFileSync(opts.metricsHistPath, JSON.stringify(hist)) }
    catch (x) { console.warn(`metrics-history write failed (${String(x).slice(0, 80)}) — deltas stay null next run`) }
  }

  // 6. write
  const out = opts.outPath ?? 'dist/index.json'
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, JSON.stringify(index, null, 2))
  console.log(`index.json: ${index.plugins.length} entries (${reusedNames.size} reused, ${removedNow.length} removed) → ${out}`)
  return index
}

// CLI entry (untestable in vitest — excluded from coverage)
/* v8 ignore next 16 */
if (isMain(import.meta.url)) {
  const arg = (k: string) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : undefined }
  const max = arg('--max') !== undefined ? Number(arg('--max')) : undefined
  if (max !== undefined && (!Number.isFinite(max) || max <= 0)) {
    console.error('--max must be a positive number')
    process.exit(2)
  }
  run({
    ghToken: process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN,
    outPath: arg('--out'),
    oldIndexPath: arg('--old'),
    seedPath: arg('--seed'),
    blocklistPath: arg('--blocklist'),
    ...(max !== undefined ? { maxEntries: max } : {}),
    verdictsPath: arg('--verdicts'),
    digestStatePath: arg('--digest-state'),
    seedOutcomesPath: arg('--seed-outcomes'),
    metricsHistPath: arg('--metrics-history'),
    vetoReportPath: arg('--veto-report'),
    ...(process.argv.includes('--veto-dry-run') ? { vetoDryRun: true } : {}),
    ...(process.argv.includes('--force-gate') ? { forceGate: true } : {}),
    ...(process.argv.includes('--fast-mature') ? { fastMatureAgeMs: GRANDFATHER_AGE_MS } : {}),
  }).catch(e => { console.error(e); process.exit(1) })
}
