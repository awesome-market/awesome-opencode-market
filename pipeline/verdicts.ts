/** AI verdict consumption (AI-DIAGNOSIS §4/§10): load catalog-branch
 *  ai-verdicts.jsonl and apply mature verdicts to the OLD index at the start
 *  of a catalog run — BEFORE discovery comparison, so a high-frequency
 *  package's reviewed-but-unreleased version gets a deterministic release
 *  window instead of being starved by the next version bump. */
import { readFileSync } from 'node:fs'
import { AiVerdict, DigestState, type CatalogIndex, type PluginEntry, type PendingUpdate, type RemovedEntry } from '../src/schema.ts'

export function loadVerdicts(path?: string, sink?: { bad: number }): AiVerdict[] {
  if (!path) return []
  try {
    let bad = 0
    const out = readFileSync(path, 'utf8').split('\n').map(l => l.trim()).filter(Boolean)
      .flatMap(l => {
        try {
          const v = AiVerdict.parse(JSON.parse(l))
          // normalize NON-Z `at` (offset stamps like '+08:00') at the read
          // boundary: `z.iso.datetime()` accepts them, and every downstream
          // compare is lexicographic (akey membership, at<=now) — an offset
          // instant akeys differently from the same instant in Z and would
          // announce twice. Z-form strings stay VERBATIM: `at` is the line's
          // identity — rewriting '...:00Z' to '...:00.000Z' changes akey and
          // invalidates every digest-state entry recorded under the original
          // spelling (Bug-4).
          if (!v.at.endsWith('Z')) v.at = new Date(v.at).toISOString()
          return [v]
        } catch { bad++; return [] }
      })
    // append-only audit log: a corrupt line (truncated write, merge artifact)
    // must not silently vanish — count it so ops can notice. `sink.bad` lets
    // a caller surface the count in its own output (digest header); without
    // it the only trace is this warn line in a CI log nobody reads.
    if (bad) console.warn(`[verdicts] dropped ${bad} malformed line(s) from ${path}`)
    if (sink) sink.bad = bad
    return out
  } catch { return [] }
}

/** Full digest-state.json — null on missing/unreadable (fail-closed: every
 *  pass verdict stays frozen until the first digest exists). */
export function loadDigestState(path?: string): DigestState | null {
  if (!path) return null
  try {
    return DigestState.parse(JSON.parse(readFileSync(path, 'utf8')))
  } catch { return null }
}

export function loadLastDigestAt(path?: string): string | null {
  return loadDigestState(path)?.lastDigestAt ?? null
}

/** verdict lookup key — NUL separator (a '@' join collides with scoped names
 *  like @kyan-plugins/x@1.0 and silently broke diagnose's seen-check: every
 *  entry always looked unreviewed → re-reviewed every tick). The name side is
 *  canonicalized lowercase so case can never split a verdict from its entry:
 *  catalog entries keep canonical casing ('Owner/Repo' for github-kind,
 *  lowercase npm names) while verdict lines arrive with typed/mixed casing
 *  ('owner/repo' from a lowercased submission, 'Owner/Repo' from a
 *  maintainer's title). Every keying surface (slotVerdict, packageBrake,
 *  maturity akey, docket, submission-status) goes through this function. */
export const vkey = (name: string, version: string | null | undefined) => `${name.toLowerCase()}\0${version ?? ''}`

/** The version currently under review (K-12): a hold's own version, else the
 *  pinned display version when the entry itself is the pending candidate.
 *  Shared by diagnose (queue selection) and docket (review-target resolution)
 *  so the two never drift apart again. Order is load-bearing: a pending
 *  entry's candidate IS latestVersion — a residual pendingUpdate is the B3
 *  inverted state applyMatureVerdicts refuses to adjudicate (and drops), so
 *  the stale hold must not shadow the real candidate here either. */
export const candidateVer = (e: Pick<PluginEntry, 'approval' | 'latestVersion' | 'pendingUpdate'>) =>
  e.approval === 'pending' ? e.latestVersion : e.pendingUpdate?.version ?? undefined

/** The pendingUpdate slot ONLY when it is the version under review — the
 *  object half of candidateVer's rule. A pending entry's candidate is the
 *  entry itself, so a leftover hold (the B3 inverted state applyMatureVerdicts
 *  refuses to adjudicate and publish-merge drops) must not feed review
 *  material, verdict keys, or part routing: its fields describe bytes nobody
 *  is reviewing. Consumers read `candidateSlot(e)?.x ?? e.x` — never
 *  `e.pendingUpdate?.x` directly. */
export const candidateSlot = (e: Pick<PluginEntry, 'approval' | 'pendingUpdate'>) =>
  e.approval === 'pending' ? null : e.pendingUpdate ?? null

/** `at` ordering must be chronological, not lexicographic — ISO strings with
 *  non-Z offsets ('+08:00') misorder under string compare. Numeric parse wins;
 *  string tiebreak keeps same-ms appends deterministic (later line wins). */
export const atCmp = (a: string, b: string) => {
  const d = Date.parse(a) - Date.parse(b)
  return d !== 0 ? d : a < b ? -1 : a > b ? 1 : 0
}

/** announcement key — identifies a verdict LINE, not just the target: a new
 *  judgment on the same name@version must be announced again before it can
 *  mature. Stored in DigestState.announced. */
export const akey = (v: Pick<AiVerdict, 'name' | 'version' | 'at'>) => `${vkey(v.name, v.version)}\0${v.at}`

/** Test/tooling helper: build the DigestState a digest render would write for
 *  `verdicts` at anchor `lastDigestAt` — all of them announced on an EARLIER
 *  day (dayAnnounced empty) so they satisfy the maturity rule, not merely
 *  the announcement rule. Pass `dayAnnounced` overrides via spread for
 *  same-day-window tests. */
export function digestStateOf(lastDigestAt: string, verdicts: AiVerdict[], dayAnnounced: string[] = []): DigestState {
  return { lastDigestAt, announced: verdicts.map(akey), day: lastDigestAt.slice(0, 10), dayAnnounced }
}

/** A line stamped beyond a clock-skew grace never ranks as latest: `at` is
 *  the ranking key, so a far-future stamp (writer bug, ms-vs-s confusion, a
 *  hand-edited line) would pin one judgment on top of EVERY later real
 *  verdict until wall-clock catches up — effectively forever. The line stays
 *  in the log (digest header surfaces it); it just can't govern. */
const FUTURE_GRACE_MS = 10 * 60 * 1000
// unparseable `at` stays rankable: production lines passed AiVerdict.parse's
// iso check (always a real date), and caller-built test fixtures stamp 't'
export const rankable = (at: string, now: number) => { const t = Date.parse(at); return !Number.isFinite(t) || t <= now + FUTURE_GRACE_MS }

/** Newest verdict per name@version — the file is append-only, `at` wins. */
export function latestVerdicts(verdicts: AiVerdict[]): Map<string, AiVerdict> {
  const m = new Map<string, AiVerdict>()
  const now = Date.now()
  for (const v of verdicts) {
    if (!rankable(v.at, now)) continue
    const k = vkey(v.name, v.version)
    const cur = m.get(k)
    if (!cur || atCmp(v.at, cur.at) >= 0) m.set(k, v)
  }
  return m
}

/** ai-look pass records the brake layer may treat as adjudication. The
 *  fields are re-verified here rather than trusting the writer: mechanical
 *  dismissals may use deterministic/fetched evidence; behavioral and
 *  capability-delivery dismissals must be fetched, high-confidence, and
 *  evidence-complete because their refutation rests on package bytes. */
export const gatedAiLookPass = (v: AiVerdict): boolean =>
  v.verdict === 'pass' && v.lookCheck === 'unsupported'
  && (v.lookDepth === 'fetched' || v.lookDepth === 'deterministic')
  && ((v.claimClass === 'mechanical'
      // deterministic installability decisions need no file evidence — the
      // verify result is the ground truth; a fetched mechanical dismissal
      // must carry the same deterministic evidence-complete attestation as
      // a behavioral one, otherwise "depth:fetched" can be a fetch round
      // that pulled zero bytes.
      && (v.lookDepth === 'deterministic' || v.evidenceComplete === true))
    || ((v.claimClass === 'behavioral' || v.claimClass === 'capability') && v.lookDepth === 'fetched'
      && v.lookConfidence === 'high' && v.evidenceComplete === true))

/** High-confidence behavioral second-look passes are the user-delegated
 *  direct-release lane: the second reviewer has already examined the exact
 *  evidence the first concern cited, so the digest objection window is not
 *  an additional review. Mechanical passes keep the normal window. */
export const directAiLookPass = (v: AiVerdict | undefined): boolean =>
  !!v && v.source === 'ai-look' && v.verdict === 'pass'
  && v.claimClass === 'behavioral' && v.lookCheck === 'unsupported'
  && v.lookDepth === 'fetched' && v.lookConfidence === 'high'
  && v.evidenceComplete === true

/** Deterministic verify-fail second-look wrap. Unlike a behavioral or
 *  evidence-backed concern-look, this line adds no judgment beyond the
 *  verify measurement it echoes: verification=failed is already a hard
 *  release gate, and a fresh measurement re-opens review through
 *  staleVerifyFail. Treating the echo itself as sticky human authority
 *  makes that fresh AI verdict structurally unable to lift the stale
 *  mechanical hold — the exact deadlock the re-review exists to break. */
export const VERIFY_FAIL_LOOK_RE = /确定性复核坐实指控（装测实测 \w+），自动结案扣押（concern-look deterministic）/
export const isVerifyFailLookEcho = (v: AiVerdict | undefined): boolean =>
  v?.verdict === 'concern' && v.source === 'ai-look' && VERIFY_FAIL_LOOK_RE.test(v.reason ?? '')

/** Latest HUMAN verdict per key — the brake layer under latestVerdicts.
 *  Shared by applyMatureVerdicts (R-4 stickiness) and display surfaces
 *  (docket/digest) that need to show "a human brake stands" context. */
export function latestHumanVerdicts(verdicts: AiVerdict[]): Map<string, AiVerdict> {
  const m = new Map<string, AiVerdict>()
  const now = Date.now()
  for (const v of verdicts) {
    // 'ai-look' joins the brake layer in the hold direction always, and in
    // the release direction ONLY when the verdict itself carries the gate
    // inputs: an evidence-backed (fetched-tier) dismissal of a mechanical
    // claim — verify/install/contract claims judge mostly from the verify
    // log, where package content has little injection surface — or a
    // high-confidence behavioral/capability dismissal with complete required
    // evidence. The brake
    // re-verifies the fields rather than trusting the writer: an
    // ai-look:pass missing any gate field is advisory forever.
    const aiLookBrake = v.source === 'ai-look'
      && ((v.verdict === 'concern' && !isVerifyFailLookEcho(v)) || gatedAiLookPass(v))
    if (v.source !== 'human' && !aiLookBrake) continue
    if (!rankable(v.at, now)) continue
    const k = vkey(v.name, v.version)
    const cur = m.get(k)
    if (!cur || atCmp(v.at, cur.at) >= 0) m.set(k, v)
  }
  return m
}

/** R-4: an ai 'pass' can never outrank a human 'concern' on the same key —
 *  only a newer HUMAN verdict lifts a human brake. An ai 'concern' may still
 *  override a human 'pass' (conservative direction stays open). */
export function effectiveVerdict(v: AiVerdict | undefined, human: Map<string, AiVerdict>): AiVerdict | undefined {
  const h = v ? human.get(vkey(v.name, v.version)) : undefined
  // an ai-look:pass missing the independently-checked gate fields is advisory
  // forever — it must not become release authority merely by surviving the
  // digest window. It also must not shadow an existing human/gated pass: an
  // advisory line is evidence prose, not a newer adjudication.
  if (v?.source === 'ai-look' && v.verdict === 'pass' && !gatedAiLookPass(v)) return h
  return v?.verdict === 'pass' && v.source === 'ai' && h?.verdict === 'concern' ? h : v
}

/** Package-level brake: a HUMAN verdict on name@null brakes every slot of
 *  the package — version-less concern means "this package", not "this
 *  version". Lifting needs a newer human verdict on the exact slot key, or a
 *  newer human verdict on name@null itself (which flips latestHuman back to
 *  non-concern and dissolves the brake). Human-only by construction: AI
 *  never writes the null key for npm packages.
 *  NOTE: for github-kind entries the null key IS the slot's own verdict —
 *  callers must not ask packageBrake about a null-VERSION slot. */
export function packageBrake(human: Map<string, AiVerdict>, name: string): AiVerdict | undefined {
  const h = human.get(vkey(name, null))
  return h?.verdict === 'concern' ? h : undefined
}

/** Latest disappearance epoch per name — a name can cycle in and out of the
 *  index, so the most recent tombstone marks the identity break any verdict
 *  is judged against (release flow's stale-pass gate). */
export function tombEpochs(removed: RemovedEntry[] | undefined): Map<string, string> {
  const m = new Map<string, string>()
  for (const r of removed ?? []) {
    const k = r.name.toLowerCase()
    const cur = m.get(k)
    if (!cur || Date.parse(r.disappearedAt) > Date.parse(cur)) m.set(k, r.disappearedAt)
  }
  return m
}

/** Is `v` a governing decision for THIS incarnation of `name`? A 'pass'
 *  predating the name's latest tombstone judged a DIFFERENT object — a
 *  recreated package / recycled name re-entering under the same
 *  name@version key must not be covered by the old object's pass anywhere
 *  (release gate, docket targets, diagnose queue, digest phases — one
 *  predicate so "decided" can't drift per callsite). 'concern' is exempt:
 *  a recycled name SHOULD inherit distrust (conservative direction).
 *  Returns the verdict when it governs, undefined otherwise — so
 *  `epochGoverning(map.get(key), name, tomb)` drops straight into the
 *  "no governing verdict" path at every consumer. */
export const epochGoverning = (
  v: AiVerdict | undefined, name: string, tomb: Map<string, string>,
): AiVerdict | undefined => {
  if (!v) return undefined
  if (v.verdict !== 'pass') return v
  const t = tomb.get(name.toLowerCase())
  return !t || Date.parse(v.at) >= Date.parse(t) ? v : undefined
}

/** Lift-aware slot brake — the package brake LINE when it applies to
 *  (name, version), else undefined: a newer human 'pass' on the exact slot
 *  key lifts it for that slot only. version===null slots (github-kind) own
 *  the null key — it is their slot verdict, never a package brake.
 *  THE shared "is this slot under the standing package decision" check:
 *  unreviewedTargets / the drift sweep skip braked slots so AI never burns
 *  tokens on a verdict the gate overrides forever, and §⑤/digest/docket
 *  report the brake instead of an impossible release phase. */
export function brakeFor(
  human: Map<string, AiVerdict>, name: string, version: string | null,
  tomb?: Map<string, string>,
): AiVerdict | undefined {
  if (version === null) return undefined
  const brake = packageBrake(human, name)
  if (!brake) return undefined
  const slotHuman = human.get(vkey(name, version))
  // the lifting pass must itself be able to govern: a pass predating the
  // name's tombstone judged a DEAD incarnation — letting it dissolve the
  // brake would drop the brake on a recycled name, exactly the name a
  // concern is meant to keep inherited distrust on (epochGoverning is the
  // shared per-line gate; omitting `tomb` keeps the pre-fix behavior for
  // callers that have no removed-list context)
  if (slotHuman?.verdict === 'pass' && atCmp(slotHuman.at, brake.at) > 0
      && (!tomb || epochGoverning(slotHuman, name, tomb))) return undefined
  return brake
}

/** github-kind slots live on the null key — for them the slot IS the
 *  package, so a brake-layer concern on vkey(name, null) is the standing
 *  decision itself. brakeFor() can't express this case: it reads the null
 *  key as the npm package brake and deliberately opts out for null
 *  versions, which left github-kind slots with no brake protection at all
 *  — the drift sweep re-reviewed them on every commit move and the AI
 *  passes it minted could never apply (R-4: only a human or a gated
 *  ai-look pass lifts the brake). Production measured the burn at 2546
 *  inapplicable verdicts across 149 braked entries before this fix.
 *  Newest-wins on the key already encodes the lift rules: a later human
 *  pass or gated ai-look pass on the slot replaces the concern in the
 *  brake layer, so the entry reviews normally again. No tombstone-epoch
 *  argument: 'concern' is direction-exempt in epochGoverning — recycled
 *  names inherit distrust by design. */
export function githubSlotBrake(
  human: Map<string, AiVerdict>, name: string,
): AiVerdict | undefined {
  const brake = human.get(vkey(name, null))
  return brake?.verdict === 'concern' ? brake : undefined
}

/** A standing HUMAN pass on this exact key — release authority for slots an
 *  AI pass can't legitimately release (never-scanned, or flagged without a
 *  flagsReviewed mark). The "ai pass on flagged = ignored" gate exists for
 *  HOLLOW ai verdicts (no flag engagement recorded) — but when a human
 *  already passed the same key, a LATER ai pass of the same verdict must
 *  not shadow that decision back into 'ignored' forever: the same
 *  human-stickiness principle as R-4, applied to passes. Epoch-gated like
 *  every pass: a pass on a previous incarnation (pre-tombstone) does not
 *  cover a recycled name's bytes. */
export const humanPassCovers = (
  human: Map<string, AiVerdict>, name: string, version: string | null,
  tomb: Map<string, string>,
): boolean => {
  const h = human.get(vkey(name, version))
  return h?.verdict === 'pass' && epochGoverning(h, name, tomb) !== undefined
}

/** The verdict that actually governs one (name, version) slot — the single
 *  semantic every consumer must share (release gate, run.ts pin checks,
 *  digest phases, docket):
 *    1. a standing package-level human brake overrides the slot UNLESS a
 *       newer human pass landed on the exact slot key;
 *    2. otherwise R-4 human stickiness applies to the slot's own latest.
 *  Returns undefined when nothing governs the slot. For version===null
 *  (github-kind) the null key is the slot's own verdict — no brake lookup. */
export function slotVerdict(
  latest: Map<string, AiVerdict>, human: Map<string, AiVerdict>,
  name: string, version: string | null,
  tomb?: Map<string, string>,
): AiVerdict | undefined {
  const v = effectiveVerdict(latest.get(vkey(name, version)), human)
  return brakeFor(human, name, version, tomb) ?? v
}

/** Release gate (AI-DIAGNOSIS §10): the target version's own verification must
 *  have run. 'verified' = install/load passed. 'skipped' = deliberately not
 *  run (red-flag short-circuit, or no-install-concept kinds like github entries)
 *  — a hollow ai pass on a flagged entry is intercepted below, but a
 *  flag-REVIEWED ai pass or a human pass can release a skipped slot: both
 *  are informed, audited decisions.
 *  'unverified'/'failed' = never releasable — a verify outage freezes releases
 *  rather than letting anything through (fail-closed). */
const RELEASABLE = new Set(['verified', 'skipped'])

/** Release gate shared by the displayed slot and the pendingUpdate slot
 *  (SEO-SQUAT-FILTER §6): 'skipped' on an npm slot with contains=[] is not
 *  "ran and passed" — verify saw no installable payload and declined to
 *  run, so the skip certifies nothing. Approval then requires a REAL
 *  measurement ('verified') or a skipped slot that at least carries an
 *  installable part (flag-short-circuit skips stay releasable — the
 *  flag-review gates above govern those). github-kind unaffected: no
 *  install concept, 'skipped' is legitimate. contains absent = "not
 *  computed" → fail-closed, same as empty. Callers pass the contains the
 *  slot will actually display (pu.contains ?? e.contains — the same
 *  fallback promotePu applies). */
const releasableFor = (slot: {
  verification: { status: string }
  source?: { kind?: string | null } | null | undefined
  contains?: readonly string[] | null | undefined
}): boolean =>
  RELEASABLE.has(slot.verification.status)
  && !(slot.verification.status === 'skipped' && slot.source?.kind === 'npm'
    && (slot.contains?.length ?? 0) === 0)

/** Grandfathered release (ops policy): a pass on a package that has been
 *  publicly live ≥ GRANDFATHER_AGE and carries ≥ GRANDFATHER_STARS releases
 *  WITHOUT waiting for the digest-announcement window. The objection window
 *  exists for fresh names and low-reputation releases — an established,
 *  starred package already earned its public track record. DISPLAYED slots
 *  only: a held pendingUpdate on an established name is exactly the shape a
 *  maintainer-account hijack takes, so version promotions keep their window.
 *  Every other gate still applies (ai pass on flagged-without-review or
 *  unscanned slots stays ignored, sha pinning is unchanged, verification
 *  must be releasable). */
export const GRANDFATHER_AGE_MS = 30 * 24 * 60 * 60 * 1000
// no grandfathered-release path: the objection window applies to every
// AI pass — age+stars are signals an attacker can manufacture (aged
// packages exist; stars are purchasable), so a maturity fast-track built
// on them is a fast lane, not a maturity signal

/** Full-run fast maturity (ops policy): a pass on a package publicly live ≥
 *  `ms` releases in the same run it is announced — the objection window
 *  exists for fresh names; months of public presence don't need the extra
 *  day. Stricter than `grandfathered` in one respect: the announcement is
 *  still required ('公示后'放行) — a never-announced verdict stays held.
 *  Enabled only via applyMatureVerdicts' opts (full-run.yml's opt-in
 *  fast_mature input), so daily folds keep the full window; unverifiable
 *  age (no createdAt) fails closed, and a changed maintainer roster
 *  (sec:maintainer-changed — the account-hijack shape the window exists
 *  for) keeps the wait. Same displayed-slot-only scoping as
 *  grandfathered — a held pendingUpdate keeps its window. */
export const establishedAge = (
  e: { createdAt?: string | null | undefined }, ms: number,
  now = Date.now(),
): boolean => {
  const t = Date.parse(e.createdAt ?? '')
  return Number.isFinite(t) && t <= now - ms
}

/** Trusted-upgrade automatic gate: an APPROVED entry's held pendingUpdate
 *  may release without the verdict-maturity window or a human review issue.
 *  Admission review for pending/legacy entries is unchanged; this gate only
 *  covers upgrades of a package already live in the catalog (approved or legacy).
 *
 *  Mechanical half only:
 *  - approval is 'approved' or 'legacy' (both are already live), and source.kind==='npm'
 *  - scannedAt!=null — 没扫到 ≠ 安全
 *  - verification is releasable for the payload ('verified', or a legitimate
 *    payload-carrying 'skipped'; failed/unverified/empty-payload skipped wait)
 *
 *  Red-flag/AI half is applied by the caller because it needs the merged
 *  verdict chain: a clean upgrade needs no verdict at all; a flagged upgrade
 *  needs an explicit pass that engaged the flag evidence (AI flagsReviewed)
 *  or a human pass. Any standing concern remains a hold. */
const trustedUpgradeVerificationOk = (
  pu: Pick<PendingUpdate, 'capabilities' | 'verification' | 'contains'>,
  e: { source?: { kind?: string | null } | null | undefined; contains?: readonly string[] | null | undefined },
): boolean =>
  pu.verification.status === 'verified'
  // Red-flagged candidates are deliberately verify-skipped; once the AI flag
  // gate clears them as benign, the same informed-skip release rule the old
  // verdict path used applies. A CLEAN skipped slot has no such excuse and
  // still needs a real measurement.
  || (pu.capabilities.redFlags.length > 0 && releasableFor({
    verification: pu.verification,
    source: e.source,
    contains: pu.contains ?? e.contains,
  }))

export const trustedUpgradeEligible = (e: {
  approval: string
  pendingUpdate?: Pick<PendingUpdate, 'capabilities' | 'verification' | 'contains'> | null | undefined
  source?: { kind?: string | null } | null | undefined
  contains?: readonly string[] | null | undefined
}): boolean => {
  const pu = e.pendingUpdate
  if (!pu || (e.approval !== 'approved' && e.approval !== 'legacy') || e.source?.kind !== 'npm') return false
  return pu.capabilities.scannedAt != null && trustedUpgradeVerificationOk(pu, e)
}

/** Automatic red-flag clearance for trusted upgrades. Clean upgrades need no
 *  AI review; flagged upgrades require an informed pass. An AI pass without
 *  flagsReviewed did not engage the flag evidence, so it is not clearance. */
const trustedUpgradeFlagCleared = (
  pu: Pick<PendingUpdate, 'capabilities'>,
  v: AiVerdict | undefined,
  humanCover: boolean,
): boolean =>
  pu.capabilities.redFlags.length === 0
  || (v?.verdict === 'pass' && (v.source === 'human' || v.flagsReviewed === true || humanCover))

export const UPGRADE_HOLD_REASON_PREFIX = '升级自动门禁扣押'

/** Promote a held pendingUpdate to the displayed slot — shared by the
 *  verdict path (mature pass + all gates) and the trusted-upgrade fast
 *  path (mechanical gates + no standing objection). Every promoted field
 *  describes the CANDIDATE's bytes, never the previously displayed
 *  version's — the per-field notes are the version-scoping contract. */
const promotePu = (e: PluginEntry, pu: PendingUpdate): PluginEntry => ({
  ...e,
  approval: 'approved',
  approvalReason: undefined,
  latestVersion: pu.version,
  // pu.publishedAt null means the CANDIDATE has no publish stamp —
  // falling back to e.publishedAt would display the OLD version's
  // date on the new release; null is the honest value
  publishedAt: pu.publishedAt ?? null,
  capabilities: pu.capabilities,
  verification: pu.verification,
  // legacy holds predate pu.features — promoting the displayed
  // version's features would misroute verify for the new release;
  // absent features verify as feature-less (same as a fresh entry
  // with no detected features)
  features: pu.features ?? [],
  // promote the HELD version's parts — e.contains still describes the
  // previously displayed release while the hold was in place
  contains: pu.contains ?? e.contains,
  // same version-scoped rule for engines/peer: pu.compat describes the
  // candidate ({} = honestly unconstrained); legacy holds lack the
  // field → keep the displayed version's compat (status quo)
  compat: pu.compat ?? e.compat,
  // the released version's own SRI — e.integrity pins the DISPLAYED
  // tarball while held, so it can NEVER describe the new version's
  // bytes. Legacy holds lack pu.integrity → publish the honest null:
  // shaOk already passed (missing side = unverifiable), and the
  // next metrics refresh backfills the real SRI via anchorIntegrity
  // (null old-anchor is a backfill, not a drift). Falling back to
  // e.integrity would pin the NEW version against the OLD tarball's
  // hash — installs fail closed, and the next anchorIntegrity
  // "heals" it as a false sec:integrity-drift flag that freezes the
  // wrong anchor forever
  integrity: pu.integrity ?? null,
  source: { ...e.source, version: pu.version },
  pendingUpdate: undefined,
})

export interface VerdictApplyResult {
  index: CatalogIndex
  /** "name@version" promoted to display by this application */
  releases: string[]
  /** subset of releases promoted via the trusted-upgrade fast path
   *  (no verdict maturity required) — attribution for run/release logs */
  fastReleases: string[]
  /** "name@version" concern-annotated (or braked back to pending) */
  held: string[]
}

/** Release-scope checks for machine passes, decomposed so explainEntry can
 *  report exactly which structural gate fired. AI passes are hollow unless a
 *  human/ai-look pass already covers the key; an ai-look pass is itself
 *  machine evidence, so it never gets the human escape hatch. Machine passes
 *  never release never-scanned bytes. Red flags normally require an explicit
 *  flagsReviewed mark; the single delegated exception is the high-confidence
 *  evidence-complete BEHAVIORAL second look — that lane exists precisely to
 *  adjudicate the flagged behavior, unlike a mechanical install/contract
 *  second look, which proves nothing about red-flag evidence. */
const machinePassBlockers = (
  v: AiVerdict, human: Map<string, AiVerdict>, name: string, version: string | null,
  tomb: Map<string, string>, redFlags: readonly string[], unscanned: boolean,
): { flags: boolean; noScan: boolean } => {
  const machine = v.verdict === 'pass'
    && (v.source === 'ai-look' || (v.source === 'ai' && !humanPassCovers(human, name, version, tomb)))
  // The behavioral second look can stand in for review of scanner evidence
  // it actually adjudicated, but not for identity/supply-chain flags. A
  // credential-exfil dismissal says nothing about sec:name-reused,
  // repo-recreated, integrity drift, or sec-delta:* bytes that appeared
  // after review — those still need flagsReviewed/human clearance.
  const identityFlagged = redFlags.some(f => f.startsWith('sec:') || f.startsWith('sec-delta:'))
  const aiLookClearsFlags = directAiLookPass(v) && !identityFlagged
  return {
    flags: machine && redFlags.length > 0 && !v.flagsReviewed && !aiLookClearsFlags,
    noScan: machine && unscanned,
  }
}
const machinePassBlocked = (...args: Parameters<typeof machinePassBlockers>): boolean => {
  const b = machinePassBlockers(...args)
  return b.flags || b.noScan
}

/** Apply mature verdicts to an index. Semantics per AI-DIAGNOSIS §10:
 *  - `pass` matures only when its exact verdict LINE appears in
 *    `digest.announced` — set membership, not a timestamp check
 *  - `concern` applies immediately (conservative direction needs no window)
 *  - `source:ai` pass landing on a red-flagged entry is ignored UNLESS the
 *    verdict carries `flagsReviewed` (the model engaged the flag evidence —
 *    defense in depth against hollow passes); `source:human` pass is always
 *    allowed (stamped by our writers, audited)
 *  - concern on the DISPLAYED version → approval back to pending (human brake;
 *    the AI only audits pending targets, so this can only be a human verdict)
 *  - human stickiness: `latest` ranks by `at` alone, so an ai 'pass' stamped
 *    after a human 'concern' (skewed writer clock, or just a later re-review)
 *    would otherwise outrank the brake and release over it. Only a newer
 *    HUMAN verdict lifts a human concern; an ai 'concern' may still override
 *    a human 'pass' — the conservative direction stays open. */
export function applyMatureVerdicts(
  index: CatalogIndex,
  verdicts: AiVerdict[],
  digest: DigestState | null,
  opts: { fastMatureAgeMs?: number | undefined } = {},
): VerdictApplyResult {
  const latest = latestVerdicts(verdicts)
  const releases: string[] = []
  const fastReleases: string[] = []
  const held: string[] = []
  // NO early return on empty verdicts: the per-entry pass below also carries
  // the R-9 source invariant (a pending entry never keeps a pendingUpdate) —
  // skipping it would let a hand-built/legacy inverted index pass through
  // untouched exactly when there is nothing else to adjudicate
  const latestHuman = latestHumanVerdicts(verdicts)
  // Maturity = the verdict LINE was announced in a digest — membership, not a
  // timestamp comparison. A verdict pushed late with an old `at` can never
  // slip under the anchor; it must appear in a future digest first.
  // Objection window (R-6 upgrade): the line must have appeared in a digest
  // BEFORE the current one — dayAnnounced holds the latest render's fresh
  // announcements, so announce→release can never collapse to the ~6h
  // announce→next-catalog minimum. The window is announce→next digest
  // (~24h) + catalog lag; a dead digest freezes maturity too (dayAnnounced
  // only clears on the next successful render — fail-closed, watchdog's
  // digest-state leg fires at 36h).
  const announced = new Set(digest?.announced ?? [])
  const dayAnnounced = new Set(digest?.dayAnnounced ?? [])
  const mature = (v: AiVerdict) => announced.has(akey(v)) && !dayAnnounced.has(akey(v))
  const concernOf = (v: AiVerdict) => v.reason ?? 'concern'
  // sha pins the REVIEWED bytes: a same-version registry re-tag after the
  // verdict was written means the judgment no longer describes what would
  // ship — the release gate refuses rather than certify new bytes. Missing
  // sha (legacy verdicts) or missing anchor (unpinned/legacy slots) can't be
  // compared → allowed; run.ts's anchorIntegrity drift flag is the scheduled
  // backstop for those.
  const shaOk = (v: AiVerdict, integrity: string | null | undefined) =>
    !v.sha || !integrity || v.sha === integrity
  // github-kind entries carry no tarball SRI — their reviewed-byte anchor is
  // the pinned commit (`source.version`, the ref-resolved tree sha). Repo
  // verdicts written through submit/concern now stamp that sha into `v.sha`,
  // giving repo entries the same pin discipline npm gets from dist.integrity:
  // a human pass on commit A must not release commit B.
  const shaAnchor = (e: PluginEntry): string | null | undefined =>
    e.source.kind === 'github' ? e.source.version : e.integrity
  // stale-identity epoch (tombstone gate): a verdict predating this name's
  // last disappearance judged a DIFFERENT object — a recreated package /
  // recycled name re-entering under the same name@version key must not be
  // released by the old object's pass. shaOk already refuses sha-bearing
  // mismatches, but sha-less legacy verdicts have no anchor to compare —
  // the tombstone's disappearedAt is the epoch. CONCERN lines are exempt:
  // a recycled name SHOULD inherit distrust (the conservative direction).
  // Verdicts stamped during the gone window can't be produced by the
  // guarded channels — index membership is required to write one.
  // Shared predicate: epochGoverning — the same gate docket/diagnose/digest
  // apply so "which verdict counts" can't drift per callsite.
  const latestTomb = tombEpochs(index.removed)
  // package-level brake + R-4 stickiness: shared with every other surface
  // (run.ts pin checks, digest phases, docket) via slotVerdict so "which
  // verdict governs this key" cannot drift into per-callsite semantics
  const verdictFor = (name: string, version: string | null): AiVerdict | undefined =>
    epochGoverning(slotVerdict(latest, latestHuman, name, version, latestTomb), name, latestTomb)

  const plugins = index.plugins.map(entry => {
    let e = entry
    // the INPUT approval is load-bearing: a pending entry's pendingUpdate is
    // always a stale shadow (source invariant "pending 永不带 pu" — the B3
    // inverted state merge drops). Snapshot it before any release flips
    // approval so the shadow can't launder into a legitimate hold on the
    // freshly approved entry, and so the pu-slot guard below refuses to
    // adjudicate it.
    const wasPending = e.approval === 'pending'
    // 1. displayed-version slot FIRST (conservative direction): a concern on
    //    the currently-displayed version must take effect. Evaluating the
    //    hold first lets a mature hold-pass promote e.latestVersion past a
    //    same-batch concern on the old displayed version — after promotion
    //    this lookup queries the NEW version's key, so the old version's
    //    concern is never adjudicated: the brake lands nowhere. Braking
    //    first drops the hold via R-9 instead; the hold's verdict stays
    //    keyed and the version re-enters as a fresh candidate.
    const v = verdictFor(e.name, e.latestVersion)
    // a package-level human pass (name@null) just dissolved a brake — with
    // no slot verdict to drive the reset the stale concern reason would
    // linger on a pending entry; clear it to the neutral awaiting state
    const pkgPass = !v && epochGoverning(latestHuman.get(vkey(e.name, null)), e.name, latestTomb)?.verdict === 'pass'
    if (v) {
      if (e.approval === 'pending' || e.approval === 'legacy') {
        if (v.verdict === 'concern') {
          const reason = concernOf(v)
          if (e.approval === 'legacy') {
            // legacy entries are displayed-but-unreviewed: a concern on the
            // shown version brakes them into the normal pending flow
            e = { ...e, approval: 'pending', approvalReason: `${UPGRADE_HOLD_REASON_PREFIX}：${reason}` }
            held.push(`${e.name}@${e.latestVersion ?? 'null'}`)
          } else if (e.approvalReason !== reason) {
            e = { ...e, approvalReason: reason }
            held.push(`${e.name}@${e.latestVersion ?? 'null'}`)
          }
        } else {
          // a newer pass superseded the concern that set approvalReason —
          // the entry is awaiting maturity/re-verification now, not held by
          // that stale rationale
          if (e.approvalReason && e.approvalReason !== 'awaiting-review')
            e = { ...e, approvalReason: 'awaiting-review' }
          if ((mature(v) || directAiLookPass(v)
            || (opts.fastMatureAgeMs !== undefined && announced.has(akey(v)) && establishedAge(e, opts.fastMatureAgeMs)
              // a changed maintainer roster is the account-hijack shape the
              // window exists for — sec:maintainer-changed keeps the wait
              && !e.capabilities.findings.includes('sec:maintainer-changed')))
            && !machinePassBlocked(v, latestHuman, e.name, e.latestVersion, latestTomb,
              e.capabilities.redFlags, e.capabilities.scannedAt === null)
            && shaOk(v, shaAnchor(e))
            && releasableFor(e)) {
            e = { ...e, approval: 'approved', approvalReason: undefined }
            releases.push(`${e.name}@${e.latestVersion ?? 'null'}`)
          }
        }
      } else if (v.verdict === 'concern') {
        e = { ...e, approval: 'pending', approvalReason: `${UPGRADE_HOLD_REASON_PREFIX}：${concernOf(v)}` }
        held.push(`${e.name}@${e.latestVersion ?? 'null'}`)
      }
    } else if (pkgPass && (e.approval === 'pending' || e.approval === 'legacy')
        && e.approvalReason && e.approvalReason !== 'awaiting-review') {
      e = { ...e, approvalReason: 'awaiting-review' }
    }
    // 2. held-version slot — pendingUpdate releases only via its own keyed
    //    verdict. Never on a pending entry (input OR output): on input the
    //    pu is the B3 shadow above; on output a displayed-version concern
    //    just braked the entry — adjudicating the hold after the brake would
    //    let the held version release over the standing concern.
    if (e.pendingUpdate && !wasPending && e.approval !== 'pending') {
      const pu = e.pendingUpdate
      const v = verdictFor(e.name, pu.version)
      // trusted-upgrade fast path (TRUSTED-UPGRADE-PLAN §3.2): an approved
      // entry's mechanically-clean hold releases without the verdict
      // maturity window — a dead diagnose daemon and the no-verdict backlog
      // stop freezing clean upgrades. 'concern' (slot-level or package
      // brake, ai or human — verdictFor already merged them) is the ONLY
      // verdict that still blocks; pass and no-verdict both qualify.
      // shaOk stays on the fast path too: a sha-pinned verdict that can't
      // describe the pinned bytes blocks here exactly like on the verdict
      // path (G2). Mechanical gates live in trustedUpgradeEligible.
      if (v?.verdict !== 'concern' && (!v || shaOk(v, pu.integrity)) && trustedUpgradeEligible(e)
        && trustedUpgradeFlagCleared(pu, v, humanPassCovers(latestHuman, e.name, pu.version, latestTomb))) {
        e = promotePu(e, pu)
        releases.push(`${e.name}@${pu.version}`)
        fastReleases.push(`${e.name}@${pu.version}`)
      } else if (v?.verdict === 'concern') {
        const reason = concernOf(v)
        if (pu.reason !== reason) {
          e = { ...e, pendingUpdate: { ...pu, reason } }
          held.push(`${e.name}@${pu.version}`)
        }
      } else if (v && (mature(v) || directAiLookPass(v))
        // 没扫到 ≠ 安全: an AI pass may not release a slot the scanner never
        // ran on (scannedAt null) — same treatment as red flags. Human pass
        // stays an informed-decision escape hatch — and a standing one must
        // not be shadowed by a later AI pass of the same verdict (the ignore
        // exists for hollow AI verdicts, not to un-release human decisions)
        && !machinePassBlocked(v, latestHuman, e.name, pu.version, latestTomb,
          pu.capabilities.redFlags, pu.capabilities.scannedAt === null)
        // only pu.integrity describes the CANDIDATE's bytes — e.integrity
        // pins the displayed version and would false-block every legacy
        // hold (pre-pu.integrity) whose verdict carries a sha
        && shaOk(v, pu.integrity)
        && releasableFor({
          verification: pu.verification,
          source: e.source,
          // same fallback promotePu applies — the gate judges the parts
          // the promotion would actually display
          contains: pu.contains ?? e.contains,
        })) {
        e = promotePu(e, pu)
        releases.push(`${e.name}@${pu.version}`)
      } else if (pu.reason && pu.reason !== 'awaiting-review') {
        // held-slot mirror of the displayed slot's G6 reset: the verdict that
        // annotated this hold no longer governs (a newer pass superseded the
        // concern and is awaiting maturity) — a lifted brake must not keep
        // rendering as if still standing on the digest/§② surfaces
        e = { ...e, pendingUpdate: { ...pu, reason: 'awaiting-review' } }
      }
    }
    // R-9 at the source: a pending entry's latestVersion IS the candidate —
    // a leftover pendingUpdate is always a stale shadow (brake on the shown
    // version, superseded hold). Drop it when the entry WAS pending (stale
    // shadow — including a pending→approved release this iteration, where
    // output approval no longer reads 'pending') or IS pending now (a brake
    // just pulled it back). mergeEntries drops it at publish-merge; doing
    // it here keeps indexes written by release.ts valid too.
    if ((wasPending || e.approval === 'pending') && e.pendingUpdate)
      e = { ...e, pendingUpdate: undefined }
    return e
  })
  return { index: { ...index, plugins }, releases, fastReleases, held }
}

export interface SlotExplain {
  slot: 'displayed' | 'pendingUpdate'
  version: string | null
  verdict: 'pass' | 'concern' | null
  source: 'ai' | 'human' | 'ai-look' | null
  /** the winning line's `at` — what an announced/dedupe check keys on */
  at: string | null
  /** exact verdict line ∈ digest.announced — the maturity predicate */
  announced: boolean
  /** ai 'pass' outranked by a human 'concern' on the same key (R-4) */
  stickyHuman: boolean
  /** ai 'pass' landing on a red-flagged slot — ignored by the gate */
  aiBlockedByFlags: boolean
  /** ai 'pass' landing on a never-scanned slot — ignored by the gate (没扫到≠安全) */
  aiBlockedByNoScan: boolean
  verification: string
  outcome: 'release' | 'brake' | 'concern' | 'wait' | 'none'
  why: string
}

/** Decision-chain explainer for ops: per held/displayed slot, which verdict
 *  won, whether it is announced, and why it did (or did not) apply — the same
 *  gates applyMatureVerdicts evaluates, decomposed for `release.ts --explain`
 *  instead of a bare releases/held count. */
export function explainEntry(
  e: Pick<PluginEntry, 'name' | 'latestVersion' | 'approval' | 'capabilities' | 'verification' | 'integrity' | 'contains'>
    & { pendingUpdate?: Pick<PendingUpdate, 'version' | 'capabilities' | 'verification' | 'integrity' | 'contains'> | undefined
      // optional so test/partial fixtures stay valid — same shaAnchor rule as
      // applyMatureVerdicts: github-kind verdicts pin source.version, not SRI
      source?: Pick<PluginEntry['source'], 'kind' | 'version'> | undefined
      // optional for the same reason — feed the grandfathered-release explain
      createdAt?: string | null | undefined
      metrics?: { stars?: number | null | undefined } | null | undefined },
  verdicts: AiVerdict[],
  digest: DigestState | null,
  /** index.removed — the stale-pass epoch gate applyMatureVerdicts applies:
   *  a pass predating this name's last tombstone judged a different object */
  removed: RemovedEntry[] = [],
): SlotExplain[] {
  const latest = latestVerdicts(verdicts)
  const latestHuman = latestHumanVerdicts(verdicts)
  const announced = new Set(digest?.announced ?? [])
  const dayAnnounced = new Set(digest?.dayAnnounced ?? [])
  const tombs = tombEpochs(removed)
  const tomb = tombs.get(e.name.toLowerCase())
  // mirror applyMatureVerdicts' package brake (shared helpers): a human
  // concern on name@null overrides every slot unless a newer human pass
  // exists on that slot key
  const brake = packageBrake(latestHuman, e.name)
  const verdictFor = (version: string | null): { v: AiVerdict | undefined; packageBrake: boolean } => {
    // version===null (github-kind): the null key IS this slot's own verdict,
    // not a package-level override — don't mislabel it as a brake
    if (!brake || version === null)
      return { v: effectiveVerdict(latest.get(vkey(e.name, version)), latestHuman), packageBrake: false }
    const v = slotVerdict(latest, latestHuman, e.name, version, tombs)
    return v === brake ? { v, packageBrake: true } : { v, packageBrake: false }
  }
  const slotOf = (
    slot: SlotExplain['slot'], version: string | null,
    redFlags: readonly string[], unscanned: boolean, verification: string,
    integrity?: string | null,
  ): SlotExplain => {
    const { v, packageBrake } = verdictFor(version)
    const raw = latest.get(vkey(e.name, version))
    const gf = false
    // a standing human pass covers the ai-pass-on-flagged ignore — the gate
    // releases under the human's authority, so '被拦截' would lie
    const humanCover = v?.verdict === 'pass' && v.source === 'ai'
      && humanPassCovers(latestHuman, e.name, version, tombs)
    const machineBlockers = v?.verdict === 'pass'
      ? machinePassBlockers(v, latestHuman, e.name, version, tombs, redFlags, unscanned)
      : { flags: false, noScan: false }
    const direct = v?.verdict === 'pass' && directAiLookPass(v)
    const base = {
      slot, version,
      verdict: v?.verdict ?? null,
      source: v?.source ?? null,
      at: v?.at ?? null,
      announced: v ? announced.has(akey(v)) : false,
      stickyHuman: raw !== undefined && raw !== v && !packageBrake,
      aiBlockedByFlags: machineBlockers.flags,
      aiBlockedByNoScan: machineBlockers.noScan,
      verification,
    }
    // trusted-upgrade automatic-gate mirror — MUST precede the !v early
    // return: a clean eligible hold needs no verdict at all, and a flagged
    // eligible hold waits for the automatic AI flag review rather than for
    // a human docket issue.
    if (slot === 'pendingUpdate' && v?.verdict !== 'concern' && (e.approval === 'approved' || e.approval === 'legacy')
        && e.source?.kind === 'npm' && e.pendingUpdate
        && e.pendingUpdate.capabilities.scannedAt != null
        && (!v || !v.sha || !integrity || v.sha === integrity)) {
      const pu = e.pendingUpdate
      const puReleasable = trustedUpgradeVerificationOk(pu, e)
      const flagCleared = trustedUpgradeFlagCleared(pu, v,
        humanPassCovers(latestHuman, e.name, version, tombs))
      if (puReleasable && flagCleared)
        return { ...base, outcome: 'release',
          why: '可信升级：已上架+自动扫描/验证通过+红旗已自动清零或无红旗 → 免裁决/免人工放行' }
      if (puReleasable && !flagCleared)
        return { ...base, outcome: 'wait',
          why: '等 AI 红旗复核（升级自动门禁，不进人工队列）' }
      if (verification !== 'skipped')
        return { ...base, outcome: 'wait',
          why: `等 verify 实测（升级自动门禁，不进人工队列；当前 verification=${verification}）` }
    }
    if (!v) return { ...base, outcome: 'none', why: '无裁决 — 等评审' }
    const pre = packageBrake ? '包级刹车（version=null human concern）→ ' : ''
    if (v.verdict === 'concern') {
      // legacy included: applyMatureVerdicts pulls legacy→pending on a
      // displayed-slot concern too — that IS a brake, not a quiet hold
      const braking = slot === 'displayed' && e.approval !== 'pending'
      return { ...base, outcome: braking ? 'brake' : 'concern',
        why: `${pre}${braking ? 'concern 命中展示版 → 回 pending（刹车）' : `concern → 保持 hold（${v.reason ?? ''}）`}` }
    }
    // pass on an ALREADY-LIVE display slot is a no-op verdict: nothing is
    // being asked to mature, so "未成熟" would be misleading — it released
    // long ago (that's why the slot is displayed)
    if (slot === 'displayed' && e.approval !== 'pending' && e.approval !== 'legacy')
      return { ...base, outcome: 'release', why: '展示版已上架（pass 无需再生效）' }
    // stale-identity epoch: the pass predates this name's last tombstone —
    // applyMatureVerdicts treats it as no verdict at all; say so instead of
    // reporting whichever gate happens to fire first
    if (v.verdict === 'pass' && tomb && Date.parse(v.at) < Date.parse(tomb))
      return { ...base, outcome: 'wait', why: `${pre}pass 早于本条目上次消失（${tomb.slice(0, 10)}）— 判的是上一个同名对象，不生效，需重裁` }
    // pass: run the release gates in order and report the first blocker.
    // Structural impossibilities (flags/no-scan — AI can never release this
    // slot regardless of timing; sha-mismatch — THIS line's bytes can never
    // be these bytes again) outrank the temporal gates or the report would
    // promise a release "soon" that no wait can produce.
    if (base.aiBlockedByFlags) return { ...base, outcome: 'wait', why: `${pre}ai pass 落在 redFlag 槽位 — 被忽略` }
    if (base.aiBlockedByNoScan) return { ...base, outcome: 'wait', why: `${pre}ai pass 落在未扫描槽位 — 没扫到 ≠ 安全，被忽略` }
    if (v.sha && integrity && v.sha !== integrity)
      return { ...base, outcome: 'wait', why: `${pre}verdict 钉的字节（${v.sha.slice(0, 20)}…）与槽位锚（integrity / github commit）不符 — 疑似同版本换包或仓库前移，等复审` }
    if (!base.announced && !gf && !direct) return { ...base, outcome: 'wait', why: `${pre}pass 未成熟 — verdict 行未进 digest 公示` }
    // announced in the LATEST digest — the objection window is still open:
    // maturity needs the line to survive one more render (dayAnnounced
    // membership), same gate applyMatureVerdicts applies. A high-confidence
    // evidence-complete behavioral ai-look pass is the delegated direct lane:
    // it skips ONLY this temporal objection window, never the hard gates above.
    if (!gf && !direct && dayAnnounced.has(akey(v!))) return { ...base, outcome: 'wait', why: `${pre}pass 已进最新日报 — 异议窗开放中，下期日报后成熟` }
    if (!RELEASABLE.has(verification)) return { ...base, outcome: 'wait', why: `${pre}verification=${verification} 不可放行` }
    return { ...base, outcome: 'release',
      why: `${pre}${direct ? '高置信 ai-look 二审 pass 直接放行' : 'pass 成熟'} + 可放行 → 生效${humanCover ? '（人工 pass 覆盖旗标/未扫描豁免）' : ''}` }
  }
  const displayed = slotOf('displayed', e.latestVersion, e.capabilities.redFlags,
    e.capabilities.scannedAt === null, e.verification.status,
    e.source?.kind === 'github' ? e.source.version : e.integrity)
  const out: SlotExplain[] = []
  // pending + pendingUpdate is the B3 inverted state applyMatureVerdicts
  // refuses to adjudicate (pu dropped via the R-9 cleanup) — reporting a
  // chain for a slot the gate discards would mislead ops
  if (e.pendingUpdate && e.approval !== 'pending') {
    const pu = slotOf('pendingUpdate', e.pendingUpdate.version,
      e.pendingUpdate.capabilities.redFlags, e.pendingUpdate.capabilities.scannedAt === null,
      e.pendingUpdate.verification.status, e.pendingUpdate.integrity)
    // applyMatureVerdicts adjudicates the DISPLAYED slot first: a brake there
    // pulls the entry back to pending and the R-9 source invariant drops the
    // hold before the held slot's own verdicts are ever consulted — its raw
    // chain ('release' above all) would promise a promotion the gate cannot
    // perform. Report the preemption; the slot's own chain stays appended
    // for context and the keyed verdicts survive for re-entry.
    out.push(displayed.outcome === 'brake'
      ? { ...pu, outcome: 'wait',
          why: `展示版刹车先生效 → 条目回 pending、在押槽被 R-9 归一丢弃，本槽位判定不落地（判词仍键存，版本重入为新候选）；槽位自身链：${pu.why}` }
      : pu)
  }
  out.push(displayed)
  return out
}

/** Mechanical-flag verdict reasons historically embedded the raw flag
 *  enumeration — issue/digest/site surfaces now render the flag list once
 *  themselves, so a stored reason's trailing `type:path; type:path; …`
 *  enumeration is triplication noise. Strips ONLY a tail that is purely
 *  flag-shaped items (real prose ends with words, not `a:b` pairs), keeping
 *  the annotation in front of it — `（AI 草稿，LLM 判 pass）`, `(LLM draft
 *  failed)` — which is the information the tail-less reason actually carries. */
const FLAG_ITEM = String.raw`[\w:.*+\-]+:[\w/@.~*+\-]+`
// a mid-write slice can cut the LAST item anywhere — mid-type (`; cred`) or
// mid-path (`:package/dist/sea`) — so the tail may end in a fragment
const FLAG_FRAG = String.raw`[\w:.*+\-]+(?::[\w/@.~*+\-]*)?`
export const stripFlagTail = (s: string): string =>
  s.replace(new RegExp(`[：:][\\s　]*(?:${FLAG_ITEM}[\\s　]*;[\\s　]*)*(?:${FLAG_FRAG})?$`), '')
