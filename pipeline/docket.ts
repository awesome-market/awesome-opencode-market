/** review-docket — keeps one open [review] issue per pending decision so the
 *  maintainer can rule from a phone: open issue → Labels → tap verdict:pass /
 *  verdict:concern → concern.yml writes the human verdict back.
 *
 *  Targets (four kinds):
 *    - held version whose LATEST verdict is ai-sourced — pass awaiting the
 *      announce+release window, or concern awaiting possible override.
 *      `maturity` (from digest-state.announced) tells the maintainer which
 *      gate the pass is sitting at (D-W)
 *    - 'flag': a LIVE (non-pending) entry whose displayed slot carries
 *      identity-level sec:* redFlags — AI never re-reviews a displayed
 *      version, so the standing issue is the only surface; a human verdict
 *      on the displayed key retires it ONLY if it postdates the flag's
 *      first-observed stamp (flaggedAt) — a verdict older than the signal
 *      decided the bytes, not the repojack (R-14 follow-up)
 *    - 'none' repo-only pendings — AI never reviews version-less entries
 *      (aggregate standing issue: per-entry issues at 500+ scale are
 *      tracker spam)
 *    - 'none' versioned holds that out-aged the diagnose queue — review
 *      backlog or a stalled launchd; surfaced per-issue while small, but
 *      beyond NONE_ISSUE_CAP (or whenever diagnose.paused declares the
 *      local queue stopped) they fold into ONE (unreviewed backlog)
 *      aggregate — a stalled queue must be visible, not a flood
 *
 *  Human verdicts are decisions already → excluded → issue auto-closes.
 *
 *  Usage: tsx pipeline/docket.ts --index index.json --verdicts ai-verdicts.jsonl
 *    [--digest-state digest-state.json] [--dry]
 *    (gh cli + GH_TOKEN env; GH_REPO=owner/repo) */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { exit, env } from 'node:process'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { CatalogIndex, AiVerdict, DigestState } from '../src/schema.ts'
import type { PluginEntry } from '../src/schema.ts'
import { vkey, akey, atCmp, candidateVer, candidateSlot, latestVerdicts, latestHumanVerdicts, loadVerdicts, loadDigestState, brakeFor, tombEpochs, epochGoverning, stripFlagTail } from './verdicts.ts'
import { titleTarget } from './human-verdict.ts'
import { candidateHeldAt } from './ai/diagnose.ts'
import { isMain } from './main-guard.ts'
import { fetchCompare, classifyDelta, isRiskyDeltaPath, type DeltaCompare } from './delta.ts'
import { explainFlag } from './scan/flagExplain.ts'
import { pickFailLine, unwrapLogLine, explainVerifyFail, isHarnessNoise, upstreamGitDepFail, UPSTREAM_GIT_DEP_WHY } from './verify/failExplain.ts'
import { loadAssessments, latestAssessments, deadAssessmentKeys, type FlagAssessment } from './ai/flag-delta.ts'
import { loadFlagContexts, latestFlagContexts, deadContextKeys, SCAN_FLAG_RE, FLAGS_PER_ENTRY, FINDINGS_PER_ENTRY, type FlagContext } from './ai/flag-context.ts'
import { loadConcernLooks, latestConcernLooks, type ConcernLook } from './ai/concern-look.ts'
import { verifyPartsOf } from './verify/plan.ts'

export interface DocketTarget {
  name: string
  version: string | null
  /** 'flag' = identity-level sec redFlags on the displayed slot of a live
   *  entry (the only review surface for repojack-class signals);
   *  'none' = no verdict yet — repo-only pending or a hold that out-aged
   *  the diagnose queue */
  verdict: 'pass' | 'concern' | 'none' | 'flag'
  /** `at` of the governing AI verdict — concern-look records carry the
   *  verdictAt they answer, and stale second-look evidence from an older
   *  claim must not render under a newer one on the same slot */
  verdictAt?: string
  reason?: string
  reasonEn?: string
  verification?: string
  /** latest human verdict on this key, when one exists — the issue body must
   *  show a standing human brake (R-4) instead of implying the AI verdict is
   *  the only word on the table */
  humanVerdict?: AiVerdict
  /** the governing AI pass engaged the flag evidence — the release gate
   *  exempts it from the flagged-slot lock, so the slot is NOT human-only.
   *  Without it the same pass is ignored on a flagged slot (humanRequired) */
  flagsReviewed?: boolean
  /** digest-announce phase for ai verdicts — '已裁决·待日报公告' vs
   *  '已公告·待放行闸' vs 'maturing' (in the LATEST digest — the objection
   *  window is still open; maturity arrives with the next render) so the
   *  maintainer sees WHY a pass isn't live yet */
  maturity?: 'announced' | 'maturing' | 'pending-announce'
  /** evidence surface for the phone decision — detail-page link, scan
   *  counters, hold age, publish date */
  slug?: string
  findings?: number
  redFlags?: number
  /** the slot was never scanned — same human-only posture as red flags */
  unscanned?: boolean
  /** scan stamp for the "0 findings" case — an empty result must still show
   *  WHEN it was scanned or the reviewer can't tell clean from never-ran */
  scannedAt?: string | null
  /** ruleset the scan ran under — an empty r4 result is weaker evidence
   *  than an empty r9 one (demotions only landed recently) */
  rulesetVersion?: string
  heldAt?: string
  publishedAt?: string | undefined
  /** verdict line's pinned tarball sha vs the slot's live integrity anchor —
   *  a same-version re-tag means the judgment no longer covers the bytes
   *  that would ship (applyMatureVerdicts' shaOk gate refuses the release) */
  verdictSha?: string
  integrity?: string | null
  /** flag targets only: when the current sec-flag set was FIRST observed —
   *  the body pairs it with a pre-signal human verdict so the maintainer
   *  sees "the bytes were judged, the signal arrived later" explicitly */
  flaggedAt?: string
  /** repo-moved-since-release flags only: the sha pair a compare link needs —
   *  oldSha = the human verdict's reviewed-bytes anchor, newSha = the live
   *  install pin the entry drifted to. Either may be absent (legacy verdicts
   *  predate sha stamping) → the body falls back to flag-name-only display */
  flagDelta?: { repo: string; oldSha?: string; newSha?: string }
  /** bounded scan excerpt (redFlags first) — the phone reviewer sees WHAT
   *  without opening the detail page */
  scanPreview?: string[]
  /** files carrying the most scan findings — the "where's the risk" map.
   *  Rendered with per-source links (github blob@judged-sha / npm unpkg)
   *  so the reviewer taps into the suspicious file, not index.json */
  hotFiles?: { path: string; rules: string; n: number; doc: boolean; line?: number;
    /** raw finding strings behind this row — flag-context lookup keys,
     *  not rendered directly */
    findings?: string[] }[]
  /** findings inside doc-like paths — separates signal (code hits) from
   *  the doc-example noise AI reasons keep citing */
  docFindings?: number
  /** verify failure evidence — '装不上' without the log is unauditable */
  verifyLog?: string
  verifyRunUrl?: string
  /** per-package full log blob on catalog — preferred 完整日志 target over
   *  the shard-job runUrl (a job page batches ~12 targets of output) */
  verifyLogUrl?: string
  /** package source for out-of-issue links — npm → npmjs/unpkg, github →
   *  repo + blob@pin links */
  src?: { kind: 'npm' | 'github'; id: string; repo?: string; version?: string }
  /** the package's own claimed description — AI mismatch objections are
   *  judged against this text, so the reviewer needs it verbatim */
  description?: string
  /** pendingUpdate slots only: the RELEASED ref this update replaces —
   *  npm → last approved version, github → last pinned sha. Renders the
   *  diff/compare link that answers "what changed" without a tarball pull */
  prevRef?: { kind: 'version' | 'sha'; value: string }
  stars?: number | null
  /** full red-flag enumeration (bounded at render, not here) — the flags are
   *  the substance of a mechanical-flag issue; a 4-item excerpt can't carry
   *  the case and the reason text's embedded copy triples it into noise */
  redFlagList?: string[]
  /** entry renders a site detail page (mirrors site build's isVisible:
   *  approval !== 'pending') — the 详情页 link must only be emitted for
   *  pages that will actually exist, or every pending-entry issue 404s */
  sitePage?: boolean
  /** the reviewed payload carries a skill — drives the `type:skill` issue
   *  label so a SKILL.md-pack review doesn't read as a plugin review.
   *  Candidate-scoped for held versions (verifyPartsOf), displayed-scoped
   *  for flag targets; absent on aggregate backlog issues */
  skill?: boolean
  /** the reviewed payload's installable parts — every part earns a
   *  `type:<part>` issue label (type:plugin/type:skill/type:mcp/…) so the
   *  queue is filterable by what the bytes actually ship. Same scoping as
   *  `skill`; absent on aggregate backlog issues, whose rows are mixed */
  parts?: string[]
  /** aggregate backlog — a per-entry standing issue per target floods the
   *  tracker (hundreds of rows and growing); the aggregate carries the queue
   *  in ONE issue whose body regenerates. Versioned 'none' rows carry
   *  version+verification; repo-only rows are name-only. redFlags/findings
   *  counts let the maintainer triage risky rows first (a red-flagged repo
   *  must not read identical to a clean one). */
  backlog?: {
    name: string
    version?: string | null
    heldAt?: string
    unscanned?: boolean
    redFlags?: number
    findings?: number
    verification?: string
  }[]
}

/** Reserved names for aggregate standing issues — parentheses can't collide
 *  with npm names or owner/repo ids, and titleTarget's /^\(.*\)$/ guard makes
 *  them un-targetable so comments on the aggregate route per-line instead. */
export const REPO_BACKLOG = '(repo-only backlog)'
/** Same sentinel for versioned held slots with NO verdict — the diagnose
 *  queue is behind or the local job is stopped; at scale these aggregate
 *  into one standing issue instead of flooding the tracker. */
export const NONE_BACKLOG = '(unreviewed backlog)'
/** Below this count a versioned 'none' target still earns its own issue —
 *  a handful of aged holds is individually actionable (full evidence
 *  surface); past the cap per-version issues are spam, not signal. */
export const NONE_ISSUE_CAP = 8

export const issueTitle = (t: Pick<DocketTarget, 'name' | 'version'>) =>
  `[review] ${t.name}${t.version ? `@${t.version}` : ''}`

/** How long a versioned hold may sit verdict-less before it gets a standing
 *  issue — aligned with diagnose's 48h degraded-review window so entries the
 *  AI queue merely defers don't immediately spam the human one. */
export const NO_VERDICT_AGE_MS = 48 * 3600e3

/** The candidate-version clock's STRING form, mirroring candidateHeldAt's
 *  source order (pendingUpdate.heldAt → candidate capabilities.scannedAt →
 *  firstSeenAt): returns the first stamp that actually parses. firstSeenAt
 *  alone undercounts a pending entry re-scanned after a version bump — the
 *  scan stamp IS the candidate's birth, and the 48h window below must measure
 *  the same clock diagnose's degraded-review window does. */
function heldStamp(e: PluginEntry): string | undefined {
  // candidateSlot, not raw pendingUpdate: on a pending entry a leftover
  // hold is the B3 inverted state — its heldAt/scannedAt describe dead
  // bytes, not the candidate whose 48h clock this stamp feeds
  const slot = candidateSlot(e)
  const caps = slot?.capabilities ?? e.capabilities
  for (const s of [slot?.heldAt, caps.scannedAt, e.firstSeenAt])
    if (s && Number.isFinite(Date.parse(s))) return s
  // every stamp unparseable → omit the line entirely: rendering a garbage
  // date is worse than no date (aging still fails visible via candidateHeldAt)
  return undefined
}

/** Installable parts of the DISPLAYED release — flag targets judge the live
 *  slot's bytes, not a held candidate's. contains (incl. []) authoritative,
 *  type fallback — same rule as site build's entryParts / verify's
 *  verifyPartsOf; only the skill check consumes it here. */
const displayedParts = (e: PluginEntry): string[] =>
  e.contains !== undefined ? e.contains
    : e.type === 'skill' ? ['skill']
    : e.type === 'plugin' ? ['plugin']
    : []

/** Pending targets that need a human surface: latest verdict came from AI,
 *  a live entry carries identity sec flags, or no verdict exists past the
 *  age threshold. */
export function docketTargets(
  index: CatalogIndex,
  verdicts: AiVerdict[],
  digest?: DigestState | null,
  opts: { now?: string; paused?: boolean; assessments?: Map<string, FlagAssessment> | undefined } = {},
): DocketTarget[] {
  const now = Date.parse(opts.now ?? new Date().toISOString())
  const latest = latestVerdicts(verdicts)
  const human = latestHumanVerdicts(verdicts)
  // stale-identity epoch (same gate as applyMatureVerdicts): a 'pass'
  // predating the name's latest tombstone judged a different object — it
  // must not count as a decision here either, or a recycled entry never
  // resurfaces (no release AND no review surface)
  const tomb = tombEpochs(index.removed)
  const announced = new Set(digest?.announced ?? [])
  const dayAnnounced = new Set(digest?.dayAnnounced ?? [])
  const out: DocketTarget[] = []
  const repoOnly: NonNullable<DocketTarget['backlog']> = []
  type SlotMeta = Omit<DocketTarget, 'name' | 'version' | 'verdict'>
  /** aged verdict-less holds — per-issue vs aggregate decided after the loop */
  const noneVer: DocketTarget[] = []
  /** Package-level human brake — applyMatureVerdicts' verdictFor overrides
   *  EVERY slot of the package with a human concern on name@null until a
   *  newer human pass lands on that slot key. Mirrored here via the SHARED
   *  release-gate predicate (brakeFor) so a braked package doesn't spawn
   *  per-version issues whose release the gate will never grant — the
   *  brake itself is the standing decision. (version=null keys are
   *  github-kind SLOTS, not package brakes — brakeFor skips them.) */
  const pkgBrake = (name: string, ver: string): AiVerdict | undefined =>
    brakeFor(human, name, ver, tomb)
  for (const e of index.plugins) {
    // slot = what the issue is about: the candidate slot when held (the
    // pendingUpdate on a displayed entry), else the entry itself —
    // candidateSlot keeps the B3 inverted state (pending + leftover hold)
    // reading the ENTRY's own fields, matching the `ver` key below
    const slot = candidateSlot(e) ?? e
    const held = heldStamp(e)
    // findings-only excerpt with flag-listed items removed: the red flags
    // render their own complete section (红旗清单) — a signal printed in
    // both sections is the same triplication this file exists to kill
    const flagSet = new Set(slot.capabilities.redFlags)
    // 8 items ≈ cover the typical findings set in-issue — the reviewer's
    // standard is judging from evidence lines without downloading the pkg
    // doc-path findings are CONTEXT (install-pipe examples, fixture IPs),
    // not behavior — alphabetical order buried real code signals under
    // CHANGELOG.md/docs/ entries. Excerpt sorts code paths first, stable.
    const DOCISH = /\.(md|mdx|markdown|txt|rst|adoc)$/i
    const DOCDIR = /(^|\/)(docs?|examples?|tests?|__tests__|fixtures?|site)\//i
    const findingPath = (f: string): string => {
      const ci = f.indexOf(':')
      const li = f.indexOf(' — L')
      return (ci > 0 ? f.slice(ci + 1) : f).slice(0, li > ci ? li - ci - 1 : undefined).trim()
    }
    const preview = [...new Set(slot.capabilities.findings.filter(f => !flagSet.has(f)))]
      .map((f, i) => ({ f, i, doc: DOCISH.test(findingPath(f)) || DOCDIR.test(findingPath(f)) }))
      .sort((a, b) => Number(a.doc) - Number(b.doc) || a.i - b.i)
      .slice(0, 8)
      .map(x => x.f)
    // per-file rollup of the SAME findings — "which files are risky" is the
    // reviewer's first question and 8 flat excerpt lines can't answer it.
    // Format is `rule:path — L<n>: <code>` (scan.ts fmtFinding); rule ends
    // at the first ':', path runs to the ' — L' evidence marker.
    const byFile = new Map<string, { rules: Set<string>; n: number; line: number; findings: string[] }>()
    let docFindings = 0
    for (const f of slot.capabilities.findings) {
      if (flagSet.has(f)) continue
      const ci = f.indexOf(':')
      const li = f.indexOf(' — L')
      const rule = ci > 0 ? f.slice(0, ci) : f
      const path = findingPath(f)
      if (!path) continue
      const rec = byFile.get(path) ?? { rules: new Set<string>(), n: 0, line: 0, findings: [] as string[] }
      rec.rules.add(rule); rec.n++; rec.findings.push(f)
      // first finding line per file — renders as :L<n> and anchors github links
      if (!rec.line && li > ci) rec.line = parseInt(f.slice(li + 4), 10) || 0
      byFile.set(path, rec)
      if (DOCISH.test(path) || DOCDIR.test(path)) docFindings++
    }
    const hotFiles = [...byFile.entries()]
      .sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0]))
      .slice(0, 10)
      .map(([path, r]) => ({
        path, n: r.n, rules: [...r.rules].slice(0, 4).join(' '),
        doc: DOCISH.test(path) || DOCDIR.test(path),
        ...(r.line ? { line: r.line } : {}),
        findings: r.findings,
      }))
    const meta: SlotMeta = {
      findings: slot.capabilities.findings.length,
      redFlags: slot.capabilities.redFlags.length,
      // 没扫到 ≠ 安全: a null scannedAt means the scanner never ran — the
      // reviewer must decide blind, same human-only posture as red flags
      ...(slot.capabilities.scannedAt === null ? { unscanned: true } : {}),
      ...(slot.capabilities.scannedAt !== null ? { scannedAt: slot.capabilities.scannedAt } : {}),
      ...(slot.capabilities.rulesetVersion ? { rulesetVersion: slot.capabilities.rulesetVersion } : {}),
      verification: slot.verification.status,
      ...(e.slug ? { slug: e.slug } : {}),
      ...(held ? { heldAt: held } : {}),
      ...(slot.publishedAt ? { publishedAt: slot.publishedAt } : {}),
      ...(slot.integrity ? { integrity: slot.integrity } : {}),
      ...(slot.capabilities.redFlags.length ? { redFlagList: slot.capabilities.redFlags } : {}),
      ...(e.approval !== 'pending' ? { sitePage: true } : {}),
      ...(preview.length ? { scanPreview: preview.map(s => s.slice(0, 160)) } : {}),
      ...(hotFiles.length ? { hotFiles } : {}),
      ...(docFindings ? { docFindings } : {}),
      // verify evidence — a failed/skipped verdict without the log asks the
      // maintainer to trust a black box; logExcerpt is already bounded (2KB)
      // upstream, clean() bounds it again at render
      ...(slot.verification.logExcerpt ? { verifyLog: slot.verification.logExcerpt } : {}),
      ...(slot.verification.runUrl ? { verifyRunUrl: slot.verification.runUrl } : {}),
      ...(slot.verification.logUrl ? { verifyLogUrl: slot.verification.logUrl } : {}),
      // source identity for package links — slot (pendingUpdate) doesn't
      // carry source, the ENTRY does
      ...(e.source?.kind ? { src: {
        kind: e.source.kind,
        id: e.source.id,
        ...(e.source.repo ? { repo: e.source.repo } : {}),
        ...(e.source.version ? { version: e.source.version } : {}),
      } } : {}),
      ...(e.description?.en ?? e.description?.zh
        ? { description: (e.description.en ?? e.description.zh) as string }
        : {}),
      // held slot → the issue is about the UPDATE, so carry the released ref
      // it replaces: npm lastVersion / github pin sha — the diff link needs
      // BOTH ends, and the candidate half is already t.version
      ...(slot !== e && (e.latestVersion || e.source?.version)
        ? { prevRef: e.source?.kind === 'github'
            ? { kind: 'sha' as const, value: e.source.version ?? '' }
            : { kind: 'version' as const, value: e.latestVersion ?? '' } }
        : {}),
      ...(e.metrics?.stars != null ? { stars: e.metrics.stars } : {}),
      // candidate-scoped parts — the type:skill label follows what the
      // ISSUE reviews (a held skill update on a plugin display still
      // earns the label; verifyPartsOf owns the contains/type rule)
      ...(verifyPartsOf(e).includes('skill') ? { skill: true } : {}),
      ...(verifyPartsOf(e).length ? { parts: verifyPartsOf(e) as string[] } : {}),
    }
    // flag target: identity-level sec:* redFlags on the DISPLAYED slot of a
    // live entry. Held entries already have a review channel (the held
    // version); a displayed version never gets one — the AI doesn't re-review
    // it and the held filter doesn't see it. A human verdict on the displayed
    // key retires the flag ONLY when it postdates the flag's first-observed
    // stamp (flaggedAt): a repojack/integrity-drift signal can arrive long
    // after a human passed the bytes, and the older verdict can't count as a
    // decision about a signal that didn't exist yet. Missing flaggedAt = the
    // flag predates the field or was never stamped → treat as fresh (surface).
    if (e.approval !== 'pending') {
      const flags = e.capabilities.redFlags.filter(f => f.startsWith('sec:'))
      // epochGoverning like every other human-verdict read in this file —
      // flaggedAt freshness already rejects pre-tombstone verdicts in the
      // normal case, but a recycled name whose flag stamp predates a stale
      // pass's timestamp would otherwise let dead-incarnation bytes count
      // as the decision (the shared gate makes "decided" drift-proof)
      const hv = epochGoverning(human.get(vkey(e.name, e.latestVersion)), e.name, tomb)
      // a PACKAGE-level human verdict (name\0null — `pkg@*` concern/pass) also
      // retires the flag: it is a ruling on the whole entry, and a maintainer
      // answering with pkg@* must not leave an immortal review issue behind.
      // For github-kind latestVersion is null so this is the same lookup as
      // the slot key above — only npm entries gain a second key here.
      const hvPkg = e.latestVersion === null ? hv : epochGoverning(human.get(vkey(e.name, null)), e.name, tomb)
      const flag = e.capabilities.flaggedAt
      const postdates = (v: AiVerdict | undefined) =>
        v !== undefined && flag !== undefined && atCmp(v.at, flag) > 0
      // repo-moved drift itself is now owned by the automatic upgrade gate;
      // only a post-flag human verdict retires independent sec:* surfaces here.
      // assessment key mirrors latestAssessments: name\0flag — retained for
      // the AI-evidence rendering below, not as a human-decision shortcut.
      const aKey = (f: string) => `${e.name.toLowerCase()}\0${f}`
      const decided = postdates(hv) || postdates(hvPkg)
      // repo-moved-since-release is the GitHub upgrade signal. Upgrades are
      // owned by the automatic gate now: pass/autoResolved drift simply stays
      // live, and an AI-risk verdict brakes the entry through the normal
      // verdict path. The signal therefore no longer opens a human review
      // issue when it is the only flag; other independent sec:* identity
      // flags (integrity drift, repo recreation, name reuse, …) still do.
      const humanFlags = flags.filter(f => !f.startsWith('sec:repo-moved-since-release:'))
      if (flags.length && humanFlags.length && !decided) {
        const prior = hv ?? hvPkg
        // repo-moved-since-release carries its own evidence need: WHICH
        // bytes the standing verdict covered vs which bytes the pin drifted
        // to. Both shas already exist on the entry/verdict — surface them so
        // the body can link a GitHub compare instead of asking the
        // maintainer to diff blind. Other payload flags (pkg-changed,
        // integrity-drift) have no sha pair — they stay flag-name-only.
        const moved = flags.some(f => f.startsWith('sec:repo-moved-since-release:'))
        const ghSrc = e.source?.kind === 'github' ? e.source : undefined
        out.push({
          name: e.name, version: e.latestVersion, verdict: 'flag',
          reason: flags.join(' '),
          ...(moved && ghSrc?.version
            ? { flagDelta: {
                repo: ghSrc.repo ?? e.name,
                ...(prior?.sha ? { oldSha: prior.sha } : {}),
                newSha: ghSrc.version,
              } }
            : {}),
          verification: e.verification.status,
          // which bytes verification actually covered — install follows
          // HEAD so the pin may have drifted past the verified sha; the
          // body pairs this with newSha to say "验的是哪份字节"
          ...(e.verification.integrity ? { integrity: e.verification.integrity } : {}),
          findings: e.capabilities.findings.length,
          redFlags: e.capabilities.redFlags.length,
          redFlagList: e.capabilities.redFlags,
          sitePage: true, // flag targets exist only on non-pending entries
          ...(e.capabilities.scannedAt === null ? { unscanned: true } : {}),
          ...(e.capabilities.scannedAt !== null ? { scannedAt: e.capabilities.scannedAt } : {}),
          ...(e.capabilities.rulesetVersion ? { rulesetVersion: e.capabilities.rulesetVersion } : {}),
          ...(e.slug ? { slug: e.slug } : {}),
          ...(e.publishedAt ? { publishedAt: e.publishedAt } : {}),
          // a pre-signal verdict is CONTEXT, not a decision — the body
          // states the ordering so it can't read as "already reviewed"
          ...(prior ? { humanVerdict: prior } : {}),
          ...(flag ? { flaggedAt: flag } : {}),
          // the flag judges the DISPLAYED release — its own contains/type,
          // not a held candidate's (displayedParts mirrors entryParts)
          ...(displayedParts(e).includes('skill') ? { skill: true } : {}),
        })
      }
    }
    // A live entry already detained by the upgrade-delta AI gate must not
    // re-enter the human queue as a fresh pending admission: the brake is
    // the terminal automatic action. A later human pass can still release it
    // through the normal verdict path; the issue surface itself would only
    // recreate the upgrade-review backlog the policy removed.
    if (e.approval === 'pending' && (e.approvalReason?.startsWith('升级自动门禁扣押') || e.approvalReason?.startsWith('升级 delta 自动复核判定有风险'))) continue

    // GitHub entries are versionless: once approved/legacy, every AI pass/
    // concern on the displayed null-version slot is upgrade re-review, not
    // initial admission. The automatic gate owns it; independent sec:* flags
    // above still surface because that block runs first.
    if ((e.approval === 'approved' || e.approval === 'legacy') && e.source.kind === 'github') continue

    // Trusted-upgrade automation owns held updates on already-live (approved/legacy)
    // entries: clean/verified upgrades release without a verdict, flagged
    // ones wait for the automatic AI flag gate, and AI risk holds them.
    // None of those states is a human-review target — opening [review]
    // issues here recreates the upgrade backlog the policy removed. The
    // DISPLAYED slot's independent sec:* flag handling above still runs.
    if (slot !== e && (e.approval === 'approved' || e.approval === 'legacy')) continue

    const ver = candidateVer(e) ?? null
    if (!ver) {
      // repo-only pending (latestVersion null): the github slot verdict keys
      // on name@'' — AI reviews at the pinned commit sha now, so a verdicted
      // entry surfaces like a versioned target (AI concern → per-entry
      // issue, AI pass → announce track). Only the still-UNVERDICTED tail
      // aggregates into the standing backlog issue: at real scale (500+
      // repo-only pendings) per-entry issues for "queue not yet drained"
      // are tracker spam the maintainer can't act on anyway.
      // !latestVersion (not === null): a malformed '' pending would
      // otherwise fall through BOTH branches — no versioned target AND
      // no backlog row — invisible forever. Empty reads as version-less.
      if (e.approval === 'pending' && !e.latestVersion) {
        const rec = epochGoverning(latest.get(vkey(e.name, null)), e.name, tomb)
        if (!rec) {
          repoOnly.push({
            name: e.name,
            ...(held ? { heldAt: held } : {}),
            ...(meta.unscanned ? { unscanned: true } : {}),
            ...(meta.redFlags ? { redFlags: meta.redFlags } : {}),
            ...(meta.findings ? { findings: meta.findings } : {}),
          })
        } else if (rec.source === 'ai') {
          // mirror the versioned-target row: a human verdict on the same
          // slot attaches as context; `version: null` renders [review] name
          // with no @suffix — the github slot's own issue
          const hv = epochGoverning(human.get(vkey(e.name, null)), e.name, tomb)
          out.push({
            name: e.name, version: null, verdict: rec.verdict,
            verdictAt: rec.at,
            ...(rec.reason ? { reason: rec.reason } : {}),
            ...(rec.reasonEn ? { reasonEn: rec.reasonEn } : {}),
            ...(hv ? { humanVerdict: hv } : {}),
            ...(rec.sha ? { verdictSha: rec.sha } : {}),
            ...(rec.flagsReviewed ? { flagsReviewed: true } : {}),
            maturity: !announced.has(akey(rec)) ? 'pending-announce'
              : dayAnnounced.has(akey(rec)) ? 'maturing' : 'announced',
            ...meta,
          })
        }
        // rec.source === 'human': slot is decided — no row, no backlog
      }
      continue
    }
    // 包级人工 concern = 覆盖所有槽位的 standing decision——该版本没有独立
    // 的"未决"状态可呈现（与同键人工裁决同等终局语义）；槽位上更新的人工
    // pass 已按 verdictFor 规则解除了刹车，不在此列
    if (pkgBrake(e.name, ver)) continue
    const rec = epochGoverning(latest.get(vkey(e.name, ver)), e.name, tomb)
    if (!rec) {
      // no verdict AT ALL on a held version: the diagnose queue is behind or
      // dead (launchd pause). Young holds stay AI's job; aged ones get the
      // same standing-issue channel as repo-only so they can't go invisible.
      // candidateHeldAt — the SAME clock diagnose's 48h degraded window and
      // digest §② use (pendingUpdate.heldAt → candidate scannedAt →
      // firstSeenAt): firstSeenAt alone would flag a freshly-bumped pending
      // entry as instantly overdue. Unparseable stamps → NaN → treated as
      // AGED, not invisible — a corrupt clock must surface a human issue,
      // never silently suppress one (fail-visible, matching diagnose).
      const heldMs = candidateHeldAt(e)
      if (!Number.isFinite(heldMs) || now - heldMs >= NO_VERDICT_AGE_MS) {
        noneVer.push({ name: e.name, version: ver, verdict: 'none', ...meta })
      }
      continue
    }
    if (rec.source !== 'ai') continue
    const hv = epochGoverning(human.get(vkey(e.name, ver)), e.name, tomb)
    out.push({
      name: e.name, version: ver, verdict: rec.verdict,
      verdictAt: rec.at,
      ...(rec.reason ? { reason: rec.reason } : {}),
      ...(rec.reasonEn ? { reasonEn: rec.reasonEn } : {}),
      ...(hv ? { humanVerdict: hv } : {}),
      ...(rec.sha ? { verdictSha: rec.sha } : {}),
      ...(rec.flagsReviewed ? { flagsReviewed: true } : {}),
      maturity: !announced.has(akey(rec)) ? 'pending-announce'
        : dayAnnounced.has(akey(rec)) ? 'maturing' : 'announced',
      ...meta,
    })
  }
  // Creation order = severity so the freshest issues on the phone are the
  // ones needing real action: pass (veto window) → none (waiting) →
  // concern (blocked, decide) → flag (live entry, identity signal). Ties:
  // oldest-held first, matching diagnose FIFO.
  // Versioned 'none' targets aggregate the same way repo-only does — while
  // the local diagnose job is stopped (diagnose.paused) EVERY aged hold is
  // queue overflow, not an actionable one-off: one standing issue the
  // maintainer can work through beats N identical "AI is behind" pages.
  // Below the cap the per-version issue stays — it carries the full
  // evidence surface (scan preview, sha drift) the aggregate must summarize.
  // Per-line verdicts still route: `/concern name@ver` resolves name+version
  // explicitly against the aggregate's own key.
  if (opts.paused || noneVer.length > NONE_ISSUE_CAP) {
    if (noneVer.length) {
      // heldAt only reaches the row when it parsed — a missing stamp means
      // the whole clock chain was garbage, which candidateHeldAt already
      // treats as AGED (fail-visible). `|| 0` puts those rows FIRST instead
      // of degrading the comparator to NaN→insertion-order: unknown-age
      // reads as most-suspect, and the order stays deterministic
      const rows = noneVer
        .sort((a, b) => (Date.parse(a.heldAt ?? '') || 0) - (Date.parse(b.heldAt ?? '') || 0))
        .map(t => ({
          name: t.name, version: t.version,
          ...(t.heldAt ? { heldAt: t.heldAt } : {}),
          ...(t.unscanned ? { unscanned: true } : {}),
          ...(t.redFlags ? { redFlags: t.redFlags } : {}),
          ...(t.findings ? { findings: t.findings } : {}),
          ...(t.verification ? { verification: t.verification } : {}),
        }))
      out.push({ name: NONE_BACKLOG, version: null, verdict: 'none', backlog: rows })
    }
  } else {
    out.push(...noneVer)
  }
  if (repoOnly.length) {
    // same clock rule as the versioned aggregate: missing heldAt = broken
    // stamp chain = sort first (unknown age reads as most-suspect), never
    // NaN-degenerate insertion order
    repoOnly.sort((a, b) => (Date.parse(a.heldAt ?? '') || 0) - (Date.parse(b.heldAt ?? '') || 0))
    out.push({ name: REPO_BACKLOG, version: null, verdict: 'none', backlog: repoOnly })
  }
  const rank = { pass: 0, none: 1, concern: 2, flag: 3 } as const
  const heldKey = (t: DocketTarget) => Date.parse(t.heldAt ?? '') || 0
  out.sort((a, b) => rank[a.verdict] - rank[b.verdict] || heldKey(a) - heldKey(b))
  return out
}

const execFileP = promisify(execFile)

/* v8 ignore next 8 -- the real gh CLI is never invoked under unit tests */
const gh = async (args: string[]): Promise<string> => {
  const { stdout } = await execFileP('gh', args, {
    encoding: 'utf8',
    // `issue list --json body` × a full queue is multi-MB — the 1MB default
    // would crash the sync permanently once the backlog outgrows it
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GH_TOKEN: env.GITHUB_TOKEN ?? env.GH_TOKEN },
  })
  return stdout
}

/** gh may be sync (tests) or async (real execFile) — await unwraps both. */
type GhFn = (args: string[]) => string | Promise<string>

interface OpenIssue {
  number: number
  title: string
  state?: string
  labels?: { name: string }[]
  body?: string
  assignees?: { login: string }[]
}

/** compare-API evidence for a repo-moved flag — what the maintainer needs
 *  to judge "normal release vs suspicious drift" without leaving the issue.
 *  Fetched at render time (main), bounded, untrusted-content-cleaned at
 *  display. */
export interface CompareInfo {
  url: string
  filesUrl: string
  aheadBy: number
  commitsTotal: number
  commits: { sha: string; msg: string }[]
  filesTotal: number
  additions: number
  deletions: number
  files: { path: string; status: string; add: number; del: number; risky: boolean }[]
  riskyCount: number
  truncated: boolean
}

export interface IssueBodyOpts {
  repo?: string | null
  pagesBase?: string | null
  /** repo-moved flag compare evidence — absent when the sha pair or the
   *  API fetch is unavailable (body degrades to flag-name-only) */
  compare?: CompareInfo | null
  /** flag-delta assessments keyed "name\0flag" — the AI/rules pre-screen for
   *  repo-moved flags. Advisory evidence for the human verdict, never a
   *  substitute: the freshness gate still requires source:human. */
  assessments?: Map<string, FlagAssessment> | null
  /** flag-context per-flag AI pre-reads keyed "name\0version\0flag" — the
   *  judge's "去向本地还是外发" answer for each scan flag. Advisory like
   *  assessments: the flag still wants a human verdict. */
  flagContexts?: Map<string, FlagContext> | null
  /** concern-look agentic second-looks keyed "name\0version" — the sandboxed
   *  reviewer's advisory on whether the AI concern CLAIM held up under
   *  deeper evidence. Advisory like flagContexts: it informs the human
   *  verdict, it can never substitute for one. */
  concernLooks?: Map<string, ConcernLook> | null
  // keys that exhausted every retry (deadContextKeys) — render an explicit
  // "unjudged" marker so a bare row never masquerades as "not yet pre-read"
  deadCtx?: Set<string> | null
  deadDelta?: Set<string> | null
  /** a decision label (verdict:pass/concern) is stuck on the issue but no
   *  human verdict landed in the jsonl — the write-back job failed; the
   *  label event won't re-fire, so say so on the body instead of letting
   *  the issue look decided */
  stuckLabel?: string | null
  /** diagnose.paused exists on the catalog branch — the AI queue is off on
   *  purpose; say so instead of implying a broken pipeline */
  paused?: boolean
}

/** AGENTS.md 检验规则 — 裸枚举不是用户语言：verified→已实测可装可用 etc. */
const VERI_ZH: Record<string, string> = {
  verified: '已实测可装可用', failed: '装不上或加载失败',
  skipped: '有高危信号没跑', unverified: '还没验',
}

/** Deterministic body (no timestamps) — the sync loop regenerates it for open
 *  issues and only edits when it actually differs, so verify-status changes,
 *  verdict flips, maturity transitions and stuck-label states propagate
 *  instead of leaving creation-time text stale. */
/** flags + findings a package's AI pre-read covers — the set issueBody
 * uses to mark overflow rows and the create-gate uses to hold issues back */
const prereadKeys = (t: DocketTarget): string[] => {
  const scan = (t.redFlagList ?? []).filter(f => SCAN_FLAG_RE.test(f)).slice(0, FLAGS_PER_ENTRY)
  const hot = (t.hotFiles ?? []).flatMap(h => h.findings ?? [])
  return [...scan, ...hot].slice(0, FLAGS_PER_ENTRY + FINDINGS_PER_ENTRY)
}
/** sec:repo-moved flags are pre-read by flag-DELTA, not flag-context — a
 *  gate that only watches context keys lets identity issues open bare
 *  (exactly the #6541 complaint). Key shape here is name\0flag. */
const prereadDeltaKeys = (t: DocketTarget): string[] =>
  (t.redFlagList ?? []).filter(f => f.startsWith('sec:repo-moved-since-release:'))
    .map(f => `${t.name.toLowerCase()}\0${f}`)

export function issueBody(t: DocketTarget, opts: IssueBodyOpts = {}): string {
  const L: string[] = [`## 审核单 ${t.name}${t.version ? `@${t.version}` : ''}`, '']
  /** set by the flag branch's compare block — how many flagged FILES the
   *  delta touched; the standing-flag group below reads it to say "已覆盖"
   *  instead of re-dumping paths at the maintainer */
  let deltaFlagTouched: { flagged: number; touched: number } | null = null
  // reason/scan text is model- or plugin-influenced content rendered into
  // the maintainer's highest-trust surface — escape markdown/HTML the same
  // way digest.ts does (links, code spans, fake headings all stay inert),
  // collapse whitespace (kills block-level markers: #, -, lists), bound
  // length (prompt-injection / formatting defense). The punctuation set
  // goes past digest's escMd: `* _ ~ ` | @` would otherwise let a crafted
  // reason fake emphasis/code-spans, break a table pipe, or ping a
  // collaborator with an @mention — all render literally after the escape.
  // (Bare URLs still autolink — GitHub lexical behavior, no escape exists.)
  const clean = (s: string, max = 300) => s
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/([\\[\]`*_|~@])/g, '\\$1')
    .replace(/\s+/g, ' ').trim().slice(0, max)
  if (t.backlog) {
    const versioned = t.backlog.some(r => r.version != null)
    if (versioned) {
      // aggregate unreviewed-hold standing issue — the diagnose queue is
      // behind or the local job is stopped; per-version issues at this
      // scale are tracker spam the maintainer can't act on anyway. Rows
      // carry the same scan counters a per-entry issue would (没扫到 ≠ 安全:
      // an unscanned/red-flagged row must not look identical to a clean one).
      L.push('- 本单是 **未评审积压总单**：下列版本在押超 48h 且无任何裁决——AI 评审排队过久' +
        (opts.paused ? '，且本地诊断已**声明暂停**（catalog 分支 `diagnose.paused`）' : '或诊断已停摆') +
        '。判词落地后该版本自动移出本单并立单版审核单。', '')
      L.push('- This is the **unreviewed-backlog aggregate issue**: the versions below have been held over 48h with no verdict — the AI review queue is behind' +
        (opts.paused ? ' and local diagnosis is **declared-paused** (`diagnose.paused` on the catalog branch)' : ' or diagnosis has stalled') +
        '. Once a verdict lands the version leaves this issue automatically and gets its own per-version review issue.', '')
      L.push(`待裁决 ${t.backlog.length} 条（在押久者优先）/ awaiting verdict, longest-held first:`)
      const SHOW = 60
      for (const r of t.backlog.slice(0, SHOW)) {
        const marks = [
          r.unscanned ? '⚠️ 未跑过静态扫描 / never static-scanned（不等于安全 / not-safe-is-not-proven）' : null,
          (r.redFlags ?? 0) > 0 ? `⚠️ 红旗 redFlags ${r.redFlags}` : null,
          (r.findings ?? 0) > 0 ? `findings ${r.findings}` : null,
          r.verification ? (VERI_ZH[r.verification] ?? r.verification) : null,
        ].filter(Boolean).join(' / ')
        L.push(`- \`${r.name}@${r.version}\`${marks ? `（${marks}）` : ''}${r.heldAt ? ` — 在押自 held since ${r.heldAt.slice(0, 10)}` : ''}`)
      }
      if (t.backlog.length > SHOW) L.push(`- …另 ${t.backlog.length - SHOW} 条见 index.json / more in index.json`)
      L.push('',
        '### 裁决方式 / how to adjudicate',
        '逐条评论：`/approve 包名@版本` 放行，`/concern 包名@版本 理由` 拦截（写回 `ai-verdicts.jsonl`，该版本即移出本单）。',
        'Comment per row: `/approve pkg@version` to release, `/concern pkg@version reason` to block (written back to `ai-verdicts.jsonl`; the version leaves this issue).',
        opts.paused
          ? '本地诊断已声明暂停——恢复：删除 catalog 分支 `diagnose.paused`（`bin/ai-diagnose.sh resume`）。本单自身不适用 verdict 标签；积压清空时自动关闭。\n\nLocal diagnosis is declared-paused — resume by deleting `diagnose.paused` on the catalog branch (`bin/ai-diagnose.sh resume`). Verdict labels do not apply to this aggregate issue itself; it auto-closes when the backlog drains.'
          : '若队列长期不动，检查本地 launchd `ai-diagnose` 是否停摆；声明暂停可推 `diagnose.paused` 到 catalog 分支（`bin/ai-diagnose.sh pause`）。本单自身不适用 verdict 标签；积压清空时自动关闭。\n\nIf the queue does not move for a long time, check whether the local launchd `ai-diagnose` job has stalled; to declare a pause push `diagnose.paused` to the catalog branch (`bin/ai-diagnose.sh pause`). Verdict labels do not apply to this aggregate issue itself; it auto-closes when the backlog drains.')
      if (opts.repo) {
        L.push('', `- 数据 data：[index.json](https://github.com/${opts.repo}/blob/catalog/index.json) / [最新日报 latest digest](https://github.com/${opts.repo}/tree/catalog/digest)`)
      } else {
        L.push('', '- 数据 data：catalog 分支 `index.json` / `digest/`')
      }
      // a verdict:* label on a sentinel issue can NEVER land — [review] (
      // titles resolve no target by design — so the usual "re-apply" advice
      // is wrong here; say the label is inert and name the real channel
      if (opts.stuckLabel) {
        L.push('',
          `> ⚠️ 本单已贴 \`${opts.stuckLabel}\`——聚合总单不适用 verdict 标签（哨兵目标无法解析，标签永不会写盘）——请摘除该标签；逐条裁决请按上方指引评论。 / This issue carries \`${opts.stuckLabel}\` but verdict labels do not apply to aggregate issues (the sentinel target cannot resolve, so the label never persists) — please remove it; adjudicate per-row as instructed above.`)
      }
      return L.join('\n')
    }
    // aggregate repo-only standing issue — per-entry issues at this scale are
    // tracker spam; the body regenerates every sync so the list stays live
    L.push('- 本单是 **repo-only 在押积压总单**：下列条目没有可装 npm 包（latestVersion 为空），AI 不审——只能逐条人工裁决。', '')
    L.push('- This is the **repo-only held-backlog aggregate issue**: the entries below have no installable npm package (latestVersion empty), the AI does not review them — human adjudication row by row only.', '')
    L.push(`待裁决 ${t.backlog.length} 条（在押久者优先）/ awaiting verdict, longest-held first:`)
    const SHOW = 40
    for (const r of t.backlog.slice(0, SHOW)) {
      const marks = [
        r.unscanned ? '⚠️ 未跑过静态扫描 / never static-scanned（不等于安全 / not-safe-is-not-proven）' : null,
        (r.redFlags ?? 0) > 0 ? `⚠️ 红旗 redFlags ${r.redFlags}` : null,
        (r.findings ?? 0) > 0 ? `findings ${r.findings}` : null,
        r.verification ? (VERI_ZH[r.verification] ?? r.verification) : null,
      ].filter(Boolean).join(' / ')
      L.push(`- \`${versioned ? `${r.name}@${r.version ?? '?'}` : r.name}\`${marks ? `（${marks}）` : ''}${r.heldAt ? ` — 在押自 held since ${r.heldAt.slice(0, 10)}` : ''}`)
    }
    if (t.backlog.length > SHOW) L.push(`- …另 ${t.backlog.length - SHOW} 条见 index.json / more in index.json`)
    L.push('',
      '### 裁决方式 / how to adjudicate',
      versioned
        ? '逐条评论：`/approve 条目名@版本` 放行，`/concern 条目名@版本 理由` 拦截（写回 `ai-verdicts.jsonl`，该条目即移出本单）。\n\nComment per row: `/approve name@version` to release, `/concern name@version reason` to block (written back to `ai-verdicts.jsonl`; the entry leaves this issue).'
        : '逐条评论：`/approve 条目名` 放行，`/concern 条目名 理由` 拦截（写回 `ai-verdicts.jsonl`，该条目即移出本单）。\n\nComment per row: `/approve name` to release, `/concern name reason` to block (written back to `ai-verdicts.jsonl`; the entry leaves this issue).',
      '本单自身**不适用** verdict 标签——标签只作用于单版本审核单；本单在积压清空时自动关闭。\n\nVerdict labels **do not apply** to this aggregate issue itself — labels act on per-version review issues only; this issue auto-closes when the backlog drains.')
    if (opts.repo) {
      L.push('', `- 数据 data：[index.json](https://github.com/${opts.repo}/blob/catalog/index.json) / [最新日报 latest digest](https://github.com/${opts.repo}/tree/catalog/digest)`)
    } else {
      L.push('', '- 数据 data：catalog 分支 `index.json` / `digest/`')
    }
    // same inert-label surface as the versioned aggregate — a sentinel
    // title resolves no target, so the label can never land
    if (opts.stuckLabel) {
      L.push('',
        `> ⚠️ 本单已贴 \`${opts.stuckLabel}\`——聚合总单不适用 verdict 标签（哨兵目标无法解析，标签永不会写盘）——请摘除该标签；逐条裁决请按上方指引评论。`)
    }
    return L.join('\n')
  }
  if (t.verdict === 'none') {
    L.push(t.version === null
      ? '- 当前 AI 判定：**无**（repo-only 条目无可装 npm 包，AI 不审——只能人工裁决） / current AI verdict: **none** (repo-only entry has no installable npm package; the AI does not review it — human adjudication only)'
      : '- 当前 AI 判定：**无**（评审积压或诊断已停摆——可人工先行裁决，或等 AI 判词；判词落地后本单自动更新） / current AI verdict: **none** (review backlog or stalled diagnosis — adjudicate manually now, or wait for the AI verdict; this issue updates automatically when it lands)')
  } else if (t.verdict === 'flag') {
    // flag names are scanner-generated [a-z0-9:-] — clean() escapes would
    // render LITERALLY inside this code span; the constant fallback bypasses
    // it ('sec:*' is ours, not external text) so it doesn't degrade to sec:\*
    const flagReason = clean(t.reason ?? '') || 'sec:*'
    // plain words first — WHAT happened and WHAT'S asked; the sec:* id
    // drops to a detail line. A maintainer should be able to act on the
    // opener alone instead of parsing flag-name jargon.
    const flagExpl = t.reason ? explainFlag(t.reason) : null
    L.push(flagExpl
      ? `- 发生了什么 / what happened：${clean(flagExpl.zh, 240)}`
      : `- 发生了什么 / what happened：**已上架**条目命中身份级信号 \`${flagReason}\`——需要人工核实 / a **published** entry hit an identity-level signal — human verification needed`,
      '- 要你做什么 / what to do：对照下方证据判断——`verdict:pass` 确认良性保持上架，`verdict:concern` 立即回 pending 下架 / judge against the evidence below — `verdict:pass` confirms benign and keeps it published, `verdict:concern` pulls it back to pending immediately',
      `  ↳ 信号 signal：\`${flagReason}\`（身份级信号——AI 不复审已上架版本，只有人工判词能解除 / identity-level: the AI does not re-review published versions; only a human verdict clears it）`)
    // with flaggedAt set, a shown verdict provably predates the flag (a
    // postdating one would have decided it) — evidence about the bytes,
    // not this signal; render the ordering explicitly, or admit it's
    // unknowable when the stamp is missing, so it can't read as decided
    if (t.humanVerdict) {
      L.push(`- 此前人工裁决：**${t.humanVerdict.verdict}**（${(t.humanVerdict.at ?? '').slice(0, 10)}${t.humanVerdict.reason ? ` — ${clean(t.humanVerdict.reason)}` : ''}）——` +
        (t.flaggedAt
          ? `信号首次观察 ${t.flaggedAt.slice(0, 10)}，裁决早于信号——判的是字节，不是该信号 / signal first observed ${t.flaggedAt.slice(0, 10)}, verdict predates it — the judgment covered the bytes, not this signal`
          : '信号首次观察时点无记录（flaggedAt 缺失）——无法确认该判词是否覆盖此信号，需就该信号再判一次 / no record of when the signal was first observed (flaggedAt missing) — cannot confirm the verdict covers this signal; re-judge it'))
    }
    // the decision core a flag name can't carry: WHICH commits/files the pin
    // drifted through. Commit subjects + risky-file marks answer "routine
    // release vs suspicious change" in one glance; the compare links hand
    // the full diff to GitHub's own paginated view (issue bodies cap at
    // 64KB — never inline patches here).
    const cmp = opts.compare
    if (cmp) {
      L.push('', '### 🔍 这次变了什么 / what changed',
        `- 规模 size：**${cmp.aheadBy} commits** · ${cmp.filesTotal} files · +${cmp.additions}/-${cmp.deletions}` +
          (cmp.truncated ? '（列表已截断——全量看下方对比页 / list truncated — see the compare page for all）' : ''))
      if (cmp.riskyCount > 0) {
        const risky = cmp.files.filter(f => f.risky).slice(0, 8).map(f => `\`${clean(f.path, 120)}\``)
        L.push(`- ⚠️ 风险文件 risky files ${cmp.riskyCount} 个：${risky.join('、')}${cmp.riskyCount > 8 ? ' …' : ''}（依赖/生命周期脚本/workflow/凭据路径类——优先看这些 / dependency/lifecycle-script/workflow/credential paths — check these first）`)
      }
      if (cmp.commits.length) {
        L.push('- 提交备注 commit subjects：')
        for (const c of cmp.commits.slice(0, 10)) L.push(`  · \`${c.sha}\` ${clean(c.msg, 120) || '(no subject)'}`)
        if (cmp.commitsTotal > cmp.commits.length) L.push(`  · …共 ${cmp.commitsTotal} commits total`)
      }
      L.push(`- 对比 compare：${cmp.url} · [文件视图 files](${cmp.filesUrl})`)
      // crossed evidence: the standing flags pin FILES (`rule:path — L<n>`);
      // intersecting them with the delta's file list answers "did the
      // flagged code change" — the question the flag list alone can't. A
      // truncated compare only saw its first files, so '未触及' there is
      // scoped honesty, not a clean bill.
      const flagFiles = new Set(
        (t.redFlagList ?? [])
          .filter(f => !f.startsWith('sec:') && !f.startsWith('sec-delta:'))
          .map(f => f.split(' — ')[0]!.slice(f.indexOf(':') + 1)),
      )
      if (flagFiles.size) {
        const touched = cmp.files.filter(f => flagFiles.has(f.path))
        deltaFlagTouched = { flagged: flagFiles.size, touched: touched.length }
        L.push(touched.length === 0
          ? `- ✅ 本次 delta 未触及已 flag 文件 / no flagged files touched（${flagFiles.size} 个——被标记的代码未变 / flagged code unchanged${cmp.truncated ? `；compare 截断，仅核对前 ${cmp.files.length} 个文件 / truncated compare, only the first ${cmp.files.length} files checked` : ''}）`
          : `- ⚠️ 本次 delta 触及 ${touched.length} 个已 flag 文件 / flagged files touched：${touched.slice(0, 5).map(f => `\`${clean(f.path, 120)}\``).join('、')}${touched.length > 5 ? ' …' : ''}——被标记的代码有改动，重点对照 / flagged code changed — compare closely`)
      }
    } else if (t.flagDelta?.oldSha && t.flagDelta.newSha) {
      // sha pair known but compare fetch failed — the delta block and AI
      // pre-read both depend on it, so say the body is evidence-thin, that
      // the fetch retries itself, and that deferring the verdict beats a
      // blind call. Still hand over the manual link.
      L.push('',
        '- ⚠️ 对比取数失败（API 临时故障——下轮渲染自动重试）：判断材料（delta 明细与 AI 判读）随取数补齐 / compare fetch failed (transient API fault — auto-retried next render): the decision material (delta detail and AI read) arrives with the data',
        `- 可以暂缓裁决等补齐，或手动打开 / defer the verdict until it completes, or open manually：https://github.com/${clean(t.flagDelta.repo, 140)}/compare/${t.flagDelta.oldSha}...${t.flagDelta.newSha}`)
    }
    // AI 初筛: flag-delta's assessment of THIS flag's commit range. Advisory
    // only — rendered as evidence for the human verdict, explicitly labelled
    // so an ai:pass here can't be mistaken for the deciding verdict (the
    // freshness gate only accepts source:human postdating flaggedAt).
    const assess = opts.assessments
      ? (t.redFlagList ?? []).filter(f => f.startsWith('sec:repo-moved-since-release:'))
          // key format mirrors latestAssessments: "name\0flag"
          .map(f => opts.assessments!.get(`${t.name.toLowerCase()}\0${f}`)).find(Boolean)
      : undefined
    if (assess) {
      const a = assess
      L.push('', '### 🤖 AI 初筛 AI pre-read（advisory——身份信号仍需人工裁决 / identity signals still need a human verdict）')
      if (a.ai) {
        L.push(`- 判定 verdict：**${a.ai.verdict}**（${a.at.slice(0, 10)} · 本地模型 local model）` +
          (a.ai.reasonZh ? ` — ${clean(a.ai.reasonZh, 300)}` : ''))
        if (a.ai.reasonEn) L.push(`  · EN: ${clean(a.ai.reasonEn, 300)}`)
      } else {
        L.push(`- AI 判词暂缺（${clean(a.aiNote ?? 'judge unavailable', 120)}——下轮自动重试）；以下为机械规则+统计 / AI verdict unavailable — auto-retried next round; below are mechanical rules + statistics`)
      }
      L.push(`- delta 规模 scale：${a.aheadBy} commits · ${a.filesChanged} files · +${a.additions}/-${a.deletions}` +
        ` · 纯文档类改动 docs-only: ${a.trivial ? '是 yes' : '否 no'} · compare 数据截断 truncated: ${a.truncated ? '是 yes' : '否 no'}`)
      if (a.riskyFiles.length) {
        const rf = a.riskyFiles.slice(0, 8).map(p => `\`${clean(p, 120)}\``)
        L.push(`- ⚠️ 规则命中风险路径 rule-hit risky paths ${a.riskyFiles.length} 个：${rf.join('、')}${a.riskyFiles.length > 8 ? ' …' : ''}`)
      }
      const noPatch = a.files.filter(f => f.patchOmitted).length
      if (noPatch || a.truncated) {
        L.push(`- ⚠️ 覆盖不全 incomplete coverage：${noPatch ? `${noPatch} 个文件无 patch（大文件省略 / large files omitted）` : ''}${noPatch && a.truncated ? '；' : ''}${a.truncated ? 'compare 负载被截断 / compare payload truncated' : ''}——AI 只看到了拿到的部分，**这不等于安全** / the AI only saw what was fetched — **this does not mean safe**`)
      }
      if (a.ai?.verdict === 'concern') {
        L.push('- 下一步 next step：对照上方风险文件/对比页核实 check the risky files/compare above → 确认则 `verdict:concern` 下架回炉 delist；误报则 `verdict:pass` 放行 release')
      } else if (a.ai?.verdict === 'pass') {
        L.push('- 下一步 next step：AI 初筛未见明显风险 no obvious risk——仍请扫一眼提交备注与风险文件 still skim the commit subjects and risky files（advisory 不构成放行依据 / is not release authority）→ `verdict:pass` / `verdict:concern`')
      }
    }
  } else {
    // stripFlagTail: mechanical-flag reasons embed the raw flag enumeration —
    // the body renders that list once (红旗清单 below), so drop the stored
    // tail and keep the annotation in front of it (LLM draft context etc.)
    const reasonZh = t.reason ? clean(stripFlagTail(t.reason)) : ''
    L.push(`- 当前 AI 判定 current AI verdict：**${t.verdict}**${reasonZh ? ` — ${reasonZh}` : ''}`)
    const reasonEn = t.reasonEn ? clean(stripFlagTail(t.reasonEn)) : ''
    if (reasonEn) L.push(`  - ${reasonEn}`)
    // LLM 判 pass 被机械规则拦下 ≠ AI 主动判 concern——判词理由里嵌着
    // "LLM 判 pass" 标记。点名这层区别：审查者只需抽查拦截信号本身，
    // 不用重审整包——这是队列里最快的可放行集合
    if (t.verdict === 'concern' && /LLM 判 pass/.test(t.reason ?? ''))
      L.push('- 🟢 **AI 判词本体为 pass**——本单仅被机械信号（红旗清单/L0.5 注入检测等）拦下：抽查下方对应证据行，确认误报即 `verdict:pass` 放行 / the AI verdict itself is pass — this issue is only blocked by mechanical signals (flag list / L0.5 injection detection): spot-check the matching evidence rows below; if it is a false positive, `verdict:pass` releases it')
    if (t.verdict === 'pass' && (t.redFlags ?? 0) > 0) {
      // two exemptions keep a flagged slot off the human path — a standing
      // human pass COVERS the flag lock (§7 humanPassCovers), and a
      // flagsReviewed pass engaged the flag evidence and holds release
      // authority itself. "只能人工放行" on either would tell the maintainer
      // to act on a slot that already resolves itself
      L.push(t.flagsReviewed
        ? `- ⚠️ 静态扫描红旗 ${t.redFlags} 项——AI 判词已复核红旗证据（flagsReviewed），对旗标槽有放行权，按成熟相位放行 / the AI verdict already engaged the flag evidence (flagsReviewed) and holds release authority for flagged slots — releases on maturity phase`
        : t.humanVerdict?.verdict === 'pass'
        ? `- ⚠️ 静态扫描红旗 ${t.redFlags} 项——人工 pass 已就此槽位判过：AI 对旗标槽无放行权，但人工判词覆盖豁免，按成熟相位放行 / a human pass already judged this slot: the AI has no release authority on flagged slots, but the human verdict covers it — releases on maturity phase`
        : `- ⚠️ 静态扫描红旗 ${t.redFlags} 项：AI pass 已被忽略规则拦截——本版本**只能人工放行**（勾 \`verdict:pass\`）或维持拦截（勾 \`verdict:concern\`） / static-scan red flags: the AI pass is intercepted by the ignore rule — this version **can only be released by a human** (tick \`verdict:pass\`) or stay blocked (tick \`verdict:concern\`)`)
    } else if (t.verdict === 'pass' && t.unscanned) {
      L.push(t.humanVerdict?.verdict === 'pass'
        ? '- ⚠️ 本版本**从未跑过静态扫描**——没扫到不等于安全：AI 对未扫描槽无放行权，但人工 pass 已判，覆盖豁免按成熟相位放行 / this version was **never static-scanned** — not scanned ≠ safe: the AI has no release authority on unscanned slots, but a human pass covers it — releases on maturity phase'
        : '- ⚠️ 本版本**从未跑过静态扫描**（扫描失败或超限）——没扫到不等于安全：AI pass 已被忽略规则拦截，**只能人工放行**（勾 `verdict:pass`）或维持拦截（勾 `verdict:concern`） / this version was **never static-scanned** (scan failed or over budget) — not scanned ≠ safe: the AI pass is intercepted, **human-only release** (tick `verdict:pass`) or stay blocked (tick `verdict:concern`)')
    } else if (t.verdict === 'concern' && !/LLM 判 pass/.test(t.reason ?? '')) {
      // 🟢 line already fired above for LLM-pass-mechanical-block concerns —
      // "AI concern 已拦截" would contradict it (the LLM didn't concern)
      L.push('- AI concern 已拦截放行——无人翻案则该版本保持 held；人工 pass 可放行，人工 concern 锁死。 / the AI concern has intercepted release — the version stays held unless overturned; a human pass releases it, a human concern locks it.')
    }
    // agentic second-look — only meaningful on a live AI concern (a human
    // verdict or a pass verdict retires the question). Rendered as advisory
    // evidence with its own honesty labels: 复审未成 ≠ 复审通过.
    if (t.verdict === 'concern') {
      const candidateLook = opts.concernLooks?.get(`${t.name.toLowerCase()}\0${t.version ?? ''}`)
      // Looks are indexed by slot, but they answer a specific verdict line.
      // A same-slot re-review (repo drift → newer concern) must not inherit
      // the previous claim's second-look evidence — otherwise an old
      // "insufficient" or even "unsupported" note is rendered as if it
      // adjudicated the new accusation.
      const look = candidateLook && (!t.verdictAt || !candidateLook.verdictAt || candidateLook.verdictAt === t.verdictAt)
        ? candidateLook
        : undefined
      if (look?.aiNote) {
        L.push(`- 🔍 AI 复审 second-look：**未完成 incomplete**（${look.aiNote}，${(look.at ?? '').slice(0, 10)}）——沙箱审查未产出结论，concern 维持原判 / the sandboxed review produced no conclusion; the concern stands`)
      } else if (look?.claimCheck) {
        const sug = look.suggestion === 'pass' ? '倾向误报 leans false-positive' : look.suggestion === 'concern' ? '维持疑虑 upholds concern' : '无明确建议 no clear suggestion'
        const claim = look.claimCheck === 'unsupported' ? '指控不成立 claim unsupported'
          : look.claimCheck === 'supported' ? '指控成立 claim supported'
          : '证据不足无法判定 insufficient evidence'
        const why = look.reasonZh ? `——${clean(look.reasonZh, 200)}` : ''
        const weakUnsupported = look.claimCheck === 'unsupported' && look.depth === 'material'
        const shownClaim = weakUnsupported ? '模型倾向认为指控不成立 model leans unsupported' : claim
        const conf = look.confidence === 'high' ? '高 high' : look.confidence === 'medium' ? '中 medium' : look.confidence === 'low' ? '低 low' : null
        const autoGate = look.claimCheck === 'unsupported' && look.suggestion === 'pass'
          && look.depth === 'fetched' && look.confidence === 'high' && look.evidenceComplete === true
        const authority = autoGate
          ? '达到高置信自动放行门槛，是否上架仍由装测/扫描等放行闸决定 / meets the high-confidence auto-release bar; publishing still depends on the verify/scan release gates'
          : 'advisory 证据，放行仍需人工 verdict / advisory evidence; release still needs a human verdict'
        L.push(`- 🔍 AI 复审（agentic 二审，${(look.at ?? '').slice(0, 10)}）：**${shownClaim}** · 建议${sug}${conf ? ` · 置信度${conf}` : ''}${why}——${authority}`)
        // reviewer spot-check surface: which evidence tier answered and
        // exactly which package files it pulled — one click opens the same
        // bytes the judge saw. 'material' = tier-0 judged without new
        // files — say so, that's a shallower signal to lean on
        if (look.depth === 'material') {
          L.push(`  ↳ 仅凭既有材料复核，未抓新文件——证据较浅 / re-judged on existing material only, no new files fetched — shallow evidence`)
        } else if (look.depth === 'deterministic') {
          L.push(`  ↳ 确定性复核：对照目录装测实测状态判定，未经模型——指控针对装测本身，实测状态即证据 / deterministic re-check: judged against the catalog verify status without a model — the claim targets verification itself, so the measured status IS the evidence`)
        } else if (look.depth === 'fetched') {
          const links = (look.fetched ?? []).map(x =>
            `[${clean(x.path, 60)}](${x.url.replace(/\s|\(|\)/g, c => encodeURIComponent(c))})`)
          L.push(`  ↳ 二审证据文件 second-look evidence files：${links.length ? links.join(' · ') : '（抓取轮未获得新文件 / no new files fetched）'}——点开可对照判词抽查 / open to spot-check the judgment`)
        }
      }
    }
  }
  const vs = t.verification ?? 'unverified'
  if (t.verdict === 'pass' && t.humanVerdict?.verdict !== 'concern' && t.maturity) {
    // an announced AI pass that can NEVER release must not promise "按班放行"
    // — the gate refuses flagged/unscanned slots outright, failed/unverified
    // slots until verify converges, and sha-mismatched judgments until drift
    // re-review (same honesty rule as digest's phase tag). Report the FIRST
    // blocker in gate order and always name the next action.
    const shaMismatch = t.verdictSha !== undefined && t.integrity != null && t.verdictSha !== t.integrity
    // the flag lock only binds a pass that never engaged the flag evidence
    // (no flagsReviewed) while no human pass covers the key — a covered or
    // flag-reviewed slot releases on the normal phase
    const blocker =
      (((t.redFlags ?? 0) > 0 && !t.flagsReviewed) || t.unscanned) && t.humanVerdict?.verdict !== 'pass'
        ? '但放行闸被旗标/未扫描锁定：AI 对该槽位无放行权，只能人工 verdict:pass 放行 / but the release gate is locked by flags/unscanned status: the AI has no release authority on this slot — only a human verdict:pass releases it'
      : vs === 'failed' ? '但装测未过——放行闸不会按此裁决生效：修复后评论 `/retest` 重验，或人工改判 / but install-test failed — the gate will not act on this verdict: fix and comment `/retest`, or re-judge manually'
      : vs === 'unverified' ? '但还没验——装测通过前放行闸不会放行（等 verify 班或人工 verdict:pass） / but not verified yet — the gate will not release before the install-test passes (wait for the verify run or human verdict:pass)'
      : shaMismatch ? '但裁决字节与现槽位不符（疑似 re-tag）——等 drift 复审或人工重判 / but the judged bytes differ from the current slot (suspected re-tag) — wait for drift re-review or re-judge manually'
      : null
    // three-way like the clear path: 'maturing' was announced in the LATEST
    // digest (objection window open) — collapsing it into 待日报公告 would
    // claim the verdict isn't public yet when it already is
    const phase = t.maturity === 'announced' ? '已公告·待放行闸 announced·awaiting release gate'
      : t.maturity === 'maturing' ? '已进最新日报公示·异议窗开放 in latest digest·objection window open'
      : '已裁决·待日报公告 adjudicated·awaiting digest announcement'
    L.push(`- 成熟相位：${blocker
      ? `${phase}——${blocker}`
      : t.maturity === 'announced'
        ? '已公告·待放行闸——无人操作时按班放行（本单为异议窗口） / announced·awaiting gate — releases on schedule if nobody acts (this issue is the objection window)'
        : t.maturity === 'maturing'
          ? '已进最新日报公示——异议窗开放中，下期日报后按班放行 / in the latest digest — objection window open, releases on schedule after the next digest'
          : '已裁决·待日报公告——公示后才进入放行闸（本单为异议窗口） / adjudicated·awaiting digest — enters the release gate only after announcement (this issue is the objection window)'}`)
  }
  // flag targets render their own pre-signal context line above — the
  // generic "最新人工判词" phrasing would read as decided there
  if (t.humanVerdict && t.verdict !== 'flag') {
    // latestHumanVerdicts deliberately admits gated ai-look lines into the
    // brake layer. Calling those "human" on the issue is actively misleading:
    // the reader needs to know whether a person clicked a verdict or the
    // evidence-gated second look wrote it automatically.
    const verdictLabel = t.humanVerdict.source === 'ai-look'
      ? '最新自动二审判词 latest gated AI second-look verdict'
      : '最新人工判词 latest human verdict'
    L.push(`- ${verdictLabel}：**${t.humanVerdict.verdict}**${t.humanVerdict.reason ? ` — ${clean(t.humanVerdict.reason)}` : ''}` +
      (t.humanVerdict.verdict === 'concern' && t.verdict === 'pass'
        ? '（在押刹车——AI 新判 pass 不会自动放行，本单为复审 / held brake — a fresh AI pass does not auto-release; this issue is the re-review）' : ''))
  }
  if (t.verdict === 'flag') {
    // install follows HEAD — the status describes the CURRENT pin's bytes,
    // and a verify-merge can land between the docket's index snapshot and
    // the read. Name whose bytes were measured or "已上架 + 还没验" reads
    // as a contradiction (the released entry was tested; the drifted pin
    // is what's pending).
    const pin = t.flagDelta?.newSha?.slice(0, 10)
    const verSha = t.integrity?.slice(0, 10)
    const mismatch = verSha && pin && verSha !== pin
      ? `——装测覆盖的是 ${verSha}…，非当前钉版 / the install-test covered ${verSha}…, not the current pin` : ''
    const pend = vs === 'unverified' ? '——verify 班按新 HEAD 跑，结果落地后本单自动更新 / the verify run tests the new HEAD; this issue updates when results land' : ''
    L.push(`- 验证状态 verification（当前钉版 current pin${pin ? ` \`${pin}…\`` : ''}）：${VERI_ZH[vs] ?? vs}${VERI_ZH[vs] ? `（${vs}）` : ''}${mismatch}${pend}`)
  } else {
    L.push(`- 验证状态 verification：${VERI_ZH[vs] ?? vs}${VERI_ZH[vs] ? `（${vs}）` : ''}`)
  }
  // verify evidence — '装不上/跳过' without the log asks the maintainer to
  // trust a black box. logExcerpt is env-sanitized upstream (xdgEnv strips
  // tokens before plugin code runs) + stripControls'd at merge — publishable.
  if ((vs === 'failed' || vs === 'skipped') && t.verifyLog) {
    L.push('- 装测日志摘要 install-test log excerpt：')
    // 失败速读 — the reviewer shouldn't have to parse runner log syntax to
    // learn "PluginModule.LoadError = 插件没适配新版宿主". pickFailLine skips
    // section markers and harness noise; explainVerifyFail turns the
    // signature into one sentence. Old excerpts (pre-noise-filter merges)
    // also benefit because the pick/unwrap happens at render time.
    const failLine = pickFailLine(t.verifyLog)
    // upstream git-dep bug annotation outranks the generic npm signature —
    // "plugin add 必失败（上游 bug）" is not a package defect
    const why = upstreamGitDepFail(t.verifyLog)
      ? UPSTREAM_GIT_DEP_WHY
      : (failLine ? explainVerifyFail(undefined, failLine) : '')
    if (failLine) {
      L.push(`  - 失败速读 failure digest：${why ? `${why} — ` : ''}${clean(unwrapLogLine(failLine).slice(0, 240), 240)}`)
    }
    // strip `timestamp= level= run=` boilerplate — the message/cause fields
    // carry the meaning and the prefix was eating most of the line budget,
    // truncating `cause=` mid-word exactly where the error class lives.
    // Harness noise baked into legacy excerpts is dropped here too.
    const vlogLines = t.verifyLog.split('\n')
      .filter(l => !isHarnessNoise(l))
      .map(l => clean(unwrapLogLine(l.trim()).slice(0, 260), 260)).filter(Boolean)
    for (const l of vlogLines.slice(0, 8)) L.push(`  - ${l}`)
    if (vlogLines.length > 8) L.push(`  - …共 ${vlogLines.length} 行 total`)
    if (t.verifyLogUrl ?? t.verifyRunUrl)
      L.push(`  - [本次装测完整日志 full verify log](${clean(t.verifyLogUrl ?? t.verifyRunUrl!, 300)})` +
        `${t.verifyLogUrl && t.verifyRunUrl ? `（[装测 job verify job](${clean(t.verifyRunUrl, 300)})）` : ''}`)
  }
  // payload kind — a skill entry's verify is SKILL.md structure, not a
  // plugin load; without the marker the reviewer expects install evidence
  // that was never the bar for this category
  if (t.skill) L.push('- 条目类型 type：skill（结构级验证，非插件安装实测 / structure-level validation, not a plugin install test）')
  // package identity — "这是什么" before "安不安全". Pending entries have
  // no site page, so the npm/GitHub link IS the only way to see the package.
  if (t.src) {
    const pkg = t.src.kind === 'npm'
      ? `[npm 包页 npm page](https://www.npmjs.com/package/${t.src.id})`
      : `[GitHub 仓库 repo](https://github.com/${t.src.repo ?? t.src.id})`
    const bits = [
      t.publishedAt ? `发布于 published ${t.publishedAt.slice(0, 10)}` : null,
      t.stars != null ? `★${t.stars.toLocaleString('en-US')}` : null,
    ].filter(Boolean).join(' · ')
    L.push(`- 包来源 source：${pkg}${bits ? ` · ${bits}` : ''}`)
  }
  // the claimed description verbatim — "描述与功能不符" objections can't be
  // checked without the text the AI objected to
  if (t.description) L.push(`- 清单自述 self-description：「${clean(t.description, 300)}」`)
  // held-update targets: WHAT changed is the review subject — a blind
  // "new version" verdict asks the maintainer to diff two tarballs by hand
  if (t.prevRef?.value && t.src) {
    if (t.prevRef.kind === 'version')
      // diff.intrinsic.com is dead (NXDOMAIN since ~2026-11) and no hosted
      // npm-diff service replaced it — two browsable version trees + the
      // one-command local diff are what actually open on a phone
      L.push(`- 更新内容 what changed：[${clean(t.prevRef.value, 40)} 文件树 tree](https://app.unpkg.com/${t.src.id}@${encodeURIComponent(t.prevRef.value)}/files) → [${clean(t.version ?? '?', 40)} 文件树 tree](https://app.unpkg.com/${t.src.id}@${encodeURIComponent(t.version ?? '')}/files) · 精确 diff exact diff：\`npm diff --diff=${t.src.id}@${t.prevRef.value} --diff=${t.src.id}@${t.version ?? ''}\``)
    else if (t.src.kind === 'github')
      L.push(`- 更新内容 what changed：[${t.prevRef.value.slice(0, 10)}… → ${(t.version ?? '?').slice(0, 10)}… 变更对比 compare](https://github.com/${t.src.repo ?? t.src.id}/compare/${encodeURIComponent(t.prevRef.value)}...${encodeURIComponent(t.version ?? '')})`)
  }
  if (t.unscanned) {
    L.push('- 静态扫描 static scan：**未运行 not run**（findings/redFlags 为空是缺数据，不是无发现 / empty findings means missing data, not no findings）')
  } else {
    // 0/0 must render too — "clean scan" and "never scanned" are different
    // facts and the AGENTS rule says 没扫到 ≠ 安全 has to be spelled out.
    // The stamp lets the reviewer see a stale-ruleset empty result for what
    // it is rather than reading it as fresh evidence.
    const scanAt = t.scannedAt ? `（${t.scannedAt.slice(0, 10)}${t.rulesetVersion ? ` · ${t.rulesetVersion}` : ''} 扫过 scanned）` : ''
    L.push(`- 静态扫描 static scan：redFlags ${t.redFlags ?? 0} / findings ${t.findings ?? 0}${scanAt}${(t.redFlags ?? 0) + (t.findings ?? 0) === 0 ? '——零命中，**没扫到不等于安全** / zero hits — **not scanned ≠ safe**' : ''}`)
  }
  const detailPage = t.slug && opts.pagesBase && t.sitePage
  // file links into the judged bytes: github blob@verdictSha (the exact
  // reviewed commit) or npm app.unpkg.com (rendered code with line
  // numbers — unpkg.com/<path> serves a raw text wall that is unreadable
  // on a phone). Shared by the flag list and the hot-file map below.
  const fileHref = (path: string, line?: number): string | undefined => {
    if (t.src?.kind === 'github') {
      const repo = t.src.repo ?? t.src.id
      const sha = t.verdictSha ?? t.src.version
      const p = path.split('/').map(encodeURIComponent).join('/')
      return sha
        ? `https://github.com/${repo}/blob/${sha}/${p}${line ? `#L${line}` : ''}`
        : `https://github.com/${repo}/tree/HEAD/${p}`
    }
    if (t.src?.kind === 'npm') {
      // npm tarballs wrap every file under package/ — the finding path
      // carries that prefix but unpkg serves the prefix-stripped tree,
      // so /pkg@ver/package/x.ts is a 404 while /pkg@ver/x.ts resolves
      const rel = path.startsWith('package/') ? path.slice(8) : path
      const p = rel.split('/').map(encodeURIComponent).join('/')
      const v = t.version ?? t.src.version
      return v ? `https://app.unpkg.com/${t.src.id}@${v}/files/${p}` : `https://app.unpkg.com/${t.src.id}/files/${p}`
    }
    return undefined
  }
  // rule:path — L<n>: excerpt → make the path a tap-target to the rendered
  // file; raw text walls made "spot-check the flagged line" impossible on
  // mobile (the whole point of the flag list)
  const FLAG_LINK_RE = /^[a-z][a-z0-9-]*:((?:package\/)?\S+?\.\w+) — L(\d+)/
  const linkify = (f: string): string => {
    const m = FLAG_LINK_RE.exec(f)
    const p = m?.[1]
    if (!m || !p) return clean(f, 300)
    const href = fileHref(p, +m[2]!)
    if (!href) return clean(f, 300)
    const body = clean(f, 300)
    const i = body.indexOf(p)
    return i < 0 ? body : `${body.slice(0, i)}[${p}](${href})${body.slice(i + p.length)}`
  }
  // the flags ARE the case file for a flagged target — show the whole list
  // (bounded for tracker sanity), not a 4-item excerpt + a truncated copy
  // embedded twice inside the bilingual reason text
  if (t.redFlagList?.length) {
    const preKeys = new Set(prereadKeys(t))
    const item = (f: string) => {
      L.push(`  - ${linkify(f)}`)
      // `sec:repo-moved-since-release:<sha>` alone tells a maintainer
      // nothing — the explainer carries "为什么报警 + 去核实什么"
      const ex = explainFlag(f)
      if (ex) L.push(`    ↳ ${clean(ex.zh, 240)}`)
      // flag-context AI pre-read — the judge's one-line answer to the
      // explainer's question (去向本地还是外发), so the human spot-check
      // confirms instead of reconstructs. Key mirrors latestFlagContexts.
      const fkey = `${t.name.toLowerCase()}\0${t.version ?? ''}\0${f}`
      const fc = opts.flagContexts?.get(fkey)
      if (fc?.ai) L.push(`    ↳ AI 初筛 pre-read：${fc.ai.verdict === 'pass' ? '倾向良性 leans benign' : '⚠️ 疑似异常 suspected anomalous'}——${clean(fc.ai.reasonZh, 240)}`)
      else if (opts.deadCtx?.has(fkey)) L.push('    ↳ AI 初筛不可用——多次判定失败，请人工看原文 / AI pre-read unavailable — repeated judge failures, please read the source')
      else if (opts.deadDelta?.has(`${t.name.toLowerCase()}\0${f}`))
        L.push('    ↳ AI 差异初筛不可用——多次拉取对比失败，请人工看原文 / AI delta pre-read unavailable — repeated compare-fetch failures, please read the source')
      else if (SCAN_FLAG_RE.test(f) && !preKeys.has(f) && opts.flagContexts)
        L.push(`    ↳ 超出 AI 预读上限（${FLAGS_PER_ENTRY} 条/包 per package）——未判，请人工看原文 / beyond the AI pre-read cap — unjudged, please read the source`)
      if (fc?.call) L.push(`    ↳ 实际调用 actual call L${fc.call.line}: ${clean(fc.call.text, 160)}`)
      if (fc?.script) L.push(`    ↳ 预读脚本 pre-read script：\`${clean(fc.script, 120)}\`——判词覆盖其入口逻辑 / the judgment covers its entry logic`)
    }
    // two provenances share one list: sec:* identity signals (the trigger)
    // vs static-scan hits (standing evidence on the whole tree). Flat-mixed
    // they read as N fresh alarms — a maintainer sees "3 doc commits" next
    // to "6 red flags" and can't tell which the delta introduced.
    const ident = t.redFlagList.filter(f => f.startsWith('sec:') || f.startsWith('sec-delta:'))
    const scan = t.redFlagList.filter(f => !f.startsWith('sec:') && !f.startsWith('sec-delta:'))
    if (ident.length && scan.length) {
      L.push(`- 红旗清单 red-flag list（${t.redFlagList.length} 条 · 两类来源 two sources）：`)
      L.push(`  · 身份/触发信号 identity/trigger signals（${ident.length} 条——裁决须晚于信号观察时点 verdict must postdate signal observation）：`)
      for (const f of ident.slice(0, 10)) item(f)
      if (ident.length > 10) L.push(`  · …另 ${ident.length - 10} 条 more`)
      const covered = deltaFlagTouched?.touched === 0 && t.humanVerdict !== undefined
      const coverNote = covered
        ? '；被标记代码自人工裁决以来未变——判词覆盖仍有效，不用重看 / flagged code unchanged since the human verdict — coverage still valid, no need to re-read'
        : t.humanVerdict ? '；是否被此前人工判词覆盖请对照上方 / check above whether a prior human verdict covers these' : ''
      L.push(`  · 存量扫描旗标 standing scan flags（${scan.length} 条 · 整树静态规则命中——非本次触发信号 whole-tree static hits — not this run's trigger${coverNote}）：`)
      if (scan.length > 3) {
        // a path dump is audit data, not a reading list — rule counts up
        // front, the full enumeration lives one tap away
        const byRule = new Map<string, number>()
        for (const f of scan) { const r = f.split(':')[0] ?? f; byRule.set(r, (byRule.get(r) ?? 0) + 1) }
        L.push(`    按规则 by rule：${[...byRule].map(([r, n]) => `${r} ×${n}`).join('、')}——逐条清单见${detailPage ? '详情页 detail page' : 'index.json'} / per-flag enumeration there`)
      } else {
        for (const f of scan) item(f)
      }
    } else {
      L.push(`- 红旗清单 red-flag list（${t.redFlagList.length} 条）：`)
      for (const f of t.redFlagList.slice(0, 20)) item(f)
      if (t.redFlagList.length > 20) L.push(`  - …另 ${t.redFlagList.length - 20} 条见 index.json / more in index.json`)
    }
  }
  if (t.scanPreview?.length) {
    const preKeys = new Set(prereadKeys(t))
    L.push(`- 扫描摘录 scan excerpts（前几条 first few，完整清单见 full list in ${detailPage ? '详情页 detail page' : 'index.json'}）：`)
    for (const s of t.scanPreview) {
      // same rule:path — L<n> shape as flag rows → same pinned deep link;
      // a phone reader taps the path instead of hunting the file tree
      const m = SCAN_FLAG_RE.exec(s)
      const href = m ? fileHref(m[2]!, +m[3]!) : null
      L.push(`  - ${href ? clean(s, 160).replace(`${m![2]}`, `[${m![2]}](${href})`) : clean(s, 160)}`)
      // every flagged excerpt carries the same three-state pre-read as the
      // flag list — judged verdict, honest failure marker, or cap notice
      if (m) {
        const ekey = `${t.name.toLowerCase()}\0${t.version ?? ''}\0${s}`
        const fc = opts.flagContexts?.get(ekey)
        if (fc?.ai) L.push(`    ↳ AI 初筛 pre-read：${fc.ai.verdict === 'pass' ? '倾向良性 leans benign' : '⚠️ 疑似异常 suspected anomalous'}——${clean(fc.ai.reasonZh, 200)}`)
        else if (opts.deadCtx?.has(ekey)) L.push('    ↳ AI 初筛不可用——多次判定失败，请人工看原文 / AI pre-read unavailable — repeated judge failures, please read the source')
        else if (!preKeys.has(s) && opts.flagContexts) L.push(`    ↳ 超出 AI 预读上限 beyond pre-read cap——未判，请人工看原文 / unjudged, please read the source`)
        if (fc?.call) L.push(`    ↳ 实际调用 actual call L${fc.call.line}: ${clean(fc.call.text, 160)}`)
      }
    }
  }
  // 风险文件地图 — findings grouped by path answers "WHERE is the risk",
  // which 8 flat excerpt lines can't. Each file links into the judged
  // bytes via the shared fileHref above.
  // 📄 marks doc-like paths: the usual FP source, still worth a glance.
  if (t.hotFiles?.length) {
    const codeN = t.hotFiles.filter(f => !f.doc).length
    L.push(`- 风险文件 risky files TOP${t.hotFiles.length >= 10 ? '+' : ''}（代码 ${codeN} / 文档类 docs ${t.hotFiles.length - codeN}` +
      `${(t.docFindings ?? 0) > 0 ? `；全部 findings 中文档路径 doc-path findings ${t.docFindings} 条` : ''}）：`)
    for (const f of t.hotFiles) {
      const href = fileHref(f.path, f.line)
      const name = `\`${clean(f.path, 120)}${f.line ? `:L${f.line}` : ''}\``
      L.push(`  - ${href ? `[${name}](${href})` : name} — ${clean(f.rules, 80)} ×${f.n}${f.doc ? ' 📄' : ''}`)
      // per-finding AI pre-reads (flag-context): the same "confirm a one-line
      // answer instead of opening a code wall on mobile" as the flag list.
      // Any ⚠️ concern outranks passes — one line per file, worst first.
      const ctxs = (f.findings ?? [])
        .map(fx => opts.flagContexts?.get(`${t.name.toLowerCase()}\0${t.version ?? ''}\0${fx}`))
        .filter((c): c is FlagContext => !!c?.ai)
      const bad = ctxs.find(c => c.ai!.verdict === 'concern')
      if (bad) L.push(`    ↳ AI 初筛 pre-read：⚠️ 疑似异常 suspected anomalous——${clean(bad.ai!.reasonZh, 200)}`)
      else if (ctxs.length) L.push(`    ↳ AI 初筛 pre-read：${ctxs.length === f.n ? '全部 all ' : `${ctxs.length} 处 `}倾向良性 lean benign——${clean(ctxs[0]!.ai!.reasonZh, 200)}`)
      const shownCtx = bad ?? ctxs[0]
      if (shownCtx?.script) L.push(`    ↳ 预读脚本 pre-read script：\`${clean(shownCtx.script, 120)}\`——判词覆盖其入口逻辑 / the judgment covers its entry logic`)
      else if ((f.findings ?? []).length &&
               (f.findings ?? []).every(fx => opts.deadCtx?.has(`${t.name.toLowerCase()}\0${t.version ?? ''}\0${fx}`)))
        L.push('    ↳ AI 初筛不可用——多次判定失败，请人工看原文 / AI pre-read unavailable — repeated judge failures, please read the source')
      const callSite = (bad ?? ctxs[0])?.call
      if (callSite) L.push(`    ↳ 实际调用 actual call L${callSite.line}: ${clean(callSite.text, 160)}`)
    }
  }
  if (t.verdictSha && t.integrity && t.verdictSha !== t.integrity) {
    L.push('- ⚠️ 裁决钉的字节与当前槽位完整性指纹不一致——疑似同版本换包（re-tag）：放行闸会拒绝按此裁决生效，等 drift 复审或人工重判 / the pinned bytes differ from the slot integrity fingerprint — suspected re-tag: the release gate refuses this verdict; wait for drift re-review or re-judge manually')
  } else if (t.verdictSha) {
    // always name the pinned bytes — "AI said pass" is unverifiable prose
    // until the reviewer can see WHICH commit/tarball it judged. github
    // entries (name = owner/repo, sha = commit) get a tree link so the
    // exact judged source opens in a browser tab, no download needed.
    const gh = !t.name.startsWith('@') && t.name.includes('/')
    L.push(`- 裁决钉版 verdict pin：\`${t.verdictSha.slice(0, 12)}\`——${t.integrity ? '与槽位指纹一致 matches slot fingerprint' : '判词覆盖的字节 the bytes the verdict covers'}${gh ? `（[浏览这份源码 browse this source](https://github.com/${t.name}/tree/${t.verdictSha})）` : ''}`)
  }
  if (t.heldAt) {
    L.push(`- 在押自 held since：${t.heldAt.slice(0, 10)}${t.publishedAt ? `；npm 发布于 published ${t.publishedAt.slice(0, 10)}` : ''}`)
  }
  if (opts.repo) {
    L.push(`- 数据 data：[index.json](https://github.com/${opts.repo}/blob/catalog/index.json) / [ai-verdicts.jsonl](https://github.com/${opts.repo}/blob/catalog/ai-verdicts.jsonl)`)
    // the digest is the complete announcement surface — review issues are
    // per-target views INTO it; without this link the objection window has
    // no readable entry point (G1)
    L.push(`- 预告面 announcement surface：[最新日报 latest digest](https://github.com/${opts.repo}/tree/catalog/digest)（所有将放行版本在此公示 / all versions about to release are announced here）`)
    // pending entries never render on the site — linking them here 404s
    // (systematic, every concern/none issue); the flag-list/excerpt above
    // already carries the evidence when there is no page to point at
    if (detailPage) L.push(`- 详情页 detail page：${opts.pagesBase}/p/${t.slug}.html`)
  } else {
    L.push('- 数据 data：catalog 分支 `index.json` / `ai-verdicts.jsonl`')
  }
  if (opts.stuckLabel) {
    L.push('',
      `> ⚠️ 本单已贴 \`${opts.stuckLabel}\` 但裁决未写盘（写盘失败或目标未解析——verdict:blocked 即解析失败标记）——标签事件不会重发：请摘除标签重贴（重新触发裁决），或评论 \`/approve\` / \`/concern 理由\` 显式下达。 / This issue carries \`${opts.stuckLabel}\` but the verdict was not persisted (write failure or unresolvable target — verdict:blocked is the resolution-failure marker) — label events do not refire: remove and re-apply the label (re-triggers adjudication), or comment \`/approve\` / \`/concern reason\` explicitly.`)
  }
  const phoneLabels =
    t.verdict === 'flag' ? [
      '- `verdict:pass` — 确认身份信号无风险（条目保持上架）/ confirm the identity signal is benign (entry stays published)',
      '- `verdict:concern` — 人工刹车（条目立即回 pending 下架）/ human brake (entry returns to pending immediately)',
    ] : t.verdict === 'none' ? [
      '- `verdict:pass` — 人工放行（无 AI 判词，直接进入公告/放行链）/ human release (no AI verdict; enters the announce/release chain directly)',
      '- `verdict:concern` — 人工拦截（锁死该版本）/ human interception (locks the version)',
    ] : t.verdict === 'pass' ? [
      '- `verdict:pass` — 人工放行（与 AI 判定一致，即刻进入公告/放行链）/ human release (agrees with the AI verdict; enters the announce/release chain immediately)',
      '- `verdict:concern` — 人工拦截（推翻 AI pass，锁死该版本）/ human interception (overturns the AI pass, locks the version)',
    ] : [
      '- `verdict:pass` — 人工放行（覆盖 AI concern）/ human release (overrides the AI concern)',
      '- `verdict:concern` — 人工拦截（锁死该版本）',
    ]
  L.push('',
    '### 📱 手机裁决 mobile adjudication（点选，零打字 tap-only）',
    '本 issue → **Labels** → 勾选其一 tick one：',
    ...phoneLabels,
    '',
    '打标签后 verdict job 自动写回 `ai-verdicts.jsonl` 并关闭本单。也可评论 `/approve` 或 `/concern 理由`。 / After labeling, the verdict job writes back to `ai-verdicts.jsonl` and closes this issue. You may also comment `/approve` or `/concern reason`.')
  return L.join('\n')
}

export async function main(
  args: string[] = process.argv,
  ghFn: GhFn = gh,
): Promise<void> {
  const arg = (k: string) => { const i = args.indexOf(k); return i > -1 ? args[i + 1] : undefined }
  const [idxPath, verdictsPath, digestPath] = ['--index', '--verdicts', '--digest-state'].map(arg)
  const dry = args.includes('--dry')
  const repo = env.GH_REPO
  if (!idxPath || !verdictsPath || !repo)
    throw new Error('usage: --index <p> --verdicts <p> [--digest-state <p>] [--dry]   (GH_REPO=owner/repo required)')

  const index = CatalogIndex.parse(JSON.parse(readFileSync(idxPath, 'utf8')))
  // exists-but-corrupt ≠ empty: the workflow's git-layer probe covers
  // "exists but git show fails"; a file that fetches fine yet holds ZERO
  // parseable lines is corrupt input — syncing against it strips every
  // ai:* label, rewrites every body to 'none', and regresses announced
  // passes a full maturity phase (the same churn the defer guard exists
  // to prevent, one layer down). index.json already fails closed via
  // JSON.parse/schema — the aux files get the same gate here. A missing
  // file at THIS layer is operator error (the workflow touches the
  // absent-on-branch case into existence) — fail fast either way.
  const sink = { bad: 0 }
  const verdicts = loadVerdicts(verdictsPath, sink)
  // loadVerdicts swallows read failures into [] — probe directly so an
  // exists-but-unreadable file can't masquerade as empty either
  const verdictsRaw = (() => { try { return readFileSync(verdictsPath, 'utf8') } catch { return null } })()
  if (verdictsRaw === null || (sink.bad > 0 && verdicts.length === 0))
    throw new Error(`[docket] verdicts file ${verdictsPath} ${verdictsRaw === null ? 'is missing/unreadable' : `contains only malformed lines (${sink.bad})`} — refusing to sync against a corrupt/empty verdict log`)
  const digest = loadDigestState(digestPath)
  const digestRaw = (() => { try { return digestPath ? readFileSync(digestPath, 'utf8') : null } catch { return null } })()
  if (digestPath && !digest && (digestRaw === null || digestRaw.trim()))
    throw new Error(`[docket] digest-state ${digestPath} ${digestRaw === null ? 'is missing/unreadable' : 'is malformed'} — refusing to regress announced maturity to empty`)
  // flag-delta assessments — advisory render data only (the freshness gate
  // still requires source:human), so a missing/corrupt file degrades to "no
  // AI 初筛 block" with a warning rather than failing the whole sync. The
  // workflow touches the absent-on-branch case into existence.
  const assessPath = arg('--assessments')
  const assessments = assessPath ? latestAssessments(loadAssessments(assessPath)) : undefined
  if (assessPath) {
    const raw = (() => { try { return readFileSync(assessPath, 'utf8') } catch { return null } })()
    if (raw === null) console.warn(`[docket] assessments ${assessPath} missing/unreadable — rendering without AI 初筛`)
    else if (raw.trim() && assessments!.size === 0) console.warn(`[docket] assessments ${assessPath} has content but zero parseable lines — rendering without AI 初筛`)
  }
  // flag-context per-flag AI pre-reads — same advisory posture: absent/
  // corrupt degrades to "no 初筛 line", never a sync failure
  const ctxPath = arg('--contexts')
  const ctxList = ctxPath ? loadFlagContexts(ctxPath) : []
  const flagContexts = ctxPath ? latestFlagContexts(ctxList) : undefined
  const deadCtx = deadContextKeys(ctxList)
  const deadDelta = assessPath ? deadAssessmentKeys(loadAssessments(assessPath)) : new Set<string>()
  // the pre-read pipeline is considered ALIVE while any context line is
  // <3h old — a drained queue can't produce uncovered keys, so a stale file
  // only ever coincides with a dead daemon (fail-visible: open anyway).
  const ctxFreshAt = ctxList.reduce((m, a) => (a.at > m ? a.at : m), '')
  const prereadAlive = !!ctxPath && !!ctxFreshAt && Date.now() - Date.parse(ctxFreshAt) < 3 * 3_600_000
  // concern-look agentic second-looks — advisory render data, same posture:
  // absent/corrupt degrades to "no 复审 line", never a sync failure
  const looksPath = arg('--looks')
  const lookList = looksPath ? loadConcernLooks(looksPath) : []
  const concernLooks = looksPath ? latestConcernLooks(lookList) : undefined
  /** scan-format flag+finding keys this target's issue would look up —
   *  mirrors flag-context's per-entry candidate caps so the gate never
   *  waits on keys that will never be judged. */
  /** keys without a verdict yet that aren't permanently dead — the reason
   *  to hold an issue back until its pre-reads land (or give up waiting) */
  const prereadUncovered = (t: DocketTarget): number => {
    if (!prereadAlive) return 0
    const pfx = `${t.name.toLowerCase()}\0${t.version ?? ''}\0`
    const ctxN = prereadKeys(t).filter(f => !flagContexts!.get(pfx + f)?.ai && !deadCtx.has(pfx + f)).length
    const delN = prereadDeltaKeys(t).filter(k => !assessments?.get(k)?.ai && !deadDelta.has(k)).length
    return ctxN + delN
  }
  // closeReason needs the raw maps too — claiming "verdict 已决议" without
  // checking the key is how a version-bumped/clock-reset issue used to close
  // with a pointer to a judgment that never existed
  const latestV = latestVerdicts(verdicts)
  const humanV = latestHumanVerdicts(verdicts)
  const tomb = tombEpochs(index.removed)
  // diagnose.paused on the catalog branch = the local AI queue is stopped on
  // PURPOSE (declared by bin/ai-diagnose.sh pause) — every aged 'none' hold
  // then aggregates into the standing issue instead of spamming per-version
  // ones, and the body says "declared pause" rather than "looks dead"
  const paused = existsSync(join(dirname(idxPath), 'diagnose.paused'))
  const targets = docketTargets(index, verdicts, digest, { paused, assessments })
  // mechanical 装测失败 concerns never become issues — they're measurement
  // echoes that drain via re-measure, not human decisions. The rolling
  // surface is docs/reports/verify-fail.md + the standing 日报 issue; here
  // they're filtered OUT of wanted so existing concern:verify issues fall
  // into the close pass with a pointer instead of lingering.
  const isMech = (t: DocketTarget) => t.verdict === 'concern' && ((t.reason ?? '').startsWith('装测失败') || (t.reason ?? '').startsWith('实测：'))
  // verify:failed bytes can't ship no matter what the security verdict
  // says — adjudicating their safety changes nothing, so pass/concern/none
  // targets all fold into the same verify-fail日报 surface as mechanical
  // concerns; 翻案靠重测/上游修复. FLAG targets stay: they surface identity
  // signals on the displayed release, orthogonal to installability (#8034).
  const isDeadPass = (t: DocketTarget) => t.verdict !== 'flag' && t.verification === 'failed'
  const issued = targets.filter(t => !isMech(t) && !isDeadPass(t))
  // keyed name\0ver (the aggregated-key pattern) so a same-name flag or
  // version-less issue title doesn't inherit the dead-pass close reason
  const skippedDeadPass = new Set(targets.filter(isDeadPass).map(t => `${t.name.toLowerCase()}\0${t.version ?? ''}`))
  // last-write-wins per title: targets arrive in rank order pass→none→
  // concern→flag, so on a same-title collision (reachable when an approved
  // entry's pendingUpdate.version === latestVersion — flag target and held
  // target share name@ver) the FLAG target, the most urgent surface, owns
  // the issue body. First-wins would let a routine hold shadow a live
  // sec:* signal — wrong direction for the highest-trust surface.
  const wanted = new Map(issued.map(t => [issueTitle(t), t]))
  // first-write-wins by NAME for closeReason's "当前：" pointer — deliberately
  // NOT the same winner as `wanted`: naming the routine held-version target
  // is more informative there than naming the flag twin (and for true
  // same-name@ver collisions issueTitle() renders identically either way).
  // Keys lowercase — a hand-drifted title's casing must still find the live
  // target (vkey already canonicalizes verdict identity the same way)
  const wantedByName = new Map<string, DocketTarget>()
  for (const t of issued) { const k = t.name.toLowerCase(); if (!wantedByName.has(k)) wantedByName.set(k, t) }
  // repo-moved flag evidence: fetch each target's compare ONCE per sync —
  // flag targets are rare (identity signals), so a handful of API calls per
  // hourly tick is nothing next to the issue-list call already made. A
  // failed fetch degrades that one body to the manual-link fallback, never
  // fails the sync.
  const compareOf = new Map<string, CompareInfo>()
  await Promise.all(targets.map(async t => {
    const d = t.flagDelta
    if (!d?.oldSha || !d.newSha || !d.repo) return
    // prefer the persisted flag-delta assessment — it already fetched
    // THIS compare and stored commits+files+patchOmitted. Rendering from
    // it: ONE fetch total, delta block and AI 初筛 guaranteed the same
    // snapshot, and the body never goes bare from a render-time hiccup
    // (#6296/#6320). Live fetch stays the fallback for unassessed flags.
    const asmt = (t.redFlagList ?? [])
      .filter(f => f.startsWith('sec:repo-moved-since-release:'))
      .map(f => assessments?.get(`${t.name.toLowerCase()}\0${f}`))
      .find(Boolean)
    if (asmt && asmt.files.length > 0) {
      const base = `https://github.com/${d.repo}/compare/${d.oldSha}...${d.newSha}`
      compareOf.set(issueTitle(t), {
        url: base, filesUrl: `${base}/files`,
        aheadBy: asmt.aheadBy, commitsTotal: asmt.commitsTotal,
        commits: asmt.commits, filesTotal: asmt.filesChanged,
        additions: asmt.additions, deletions: asmt.deletions,
        files: asmt.files.map(f => ({ path: f.path, status: f.status, add: f.add, del: f.del, risky: f.risky })),
        riskyCount: asmt.riskyFiles.length, truncated: asmt.truncated,
      })
      return
    }
    const cmp = await fetchCompare(d.repo, d.oldSha, d.newSha, async a => String(await ghFn(a)))
    if (!cmp) return
    const cls = classifyDelta(cmp.files)
    compareOf.set(issueTitle(t), {
      url: `https://github.com/${d.repo}/compare/${d.oldSha}...${d.newSha}`,
      filesUrl: `https://github.com/${d.repo}/compare/${d.oldSha}...${d.newSha}/files`,
      aheadBy: cmp.aheadBy, commitsTotal: cmp.commitsTotal,
      commits: cmp.commits, filesTotal: cmp.filesTotal,
      additions: cmp.additions, deletions: cmp.deletions,
      files: cmp.files.map(f => ({ path: f.path, status: f.status, add: f.add, del: f.del, risky: isRiskyDeltaPath(f.path) })),
      riskyCount: cls.riskyFiles.length, truncated: cmp.truncated,
    })
  }))
  const pagesBase = env.MARKET_PAGES_URL
    ?? `https://${repo.split('/')[0]}.github.io/${repo.split('/')[1]}`

  // flag/concern issues are decisions waiting on a human — assign them so
  // GitHub pushes a notification (the phone-decision loop's missing link).
  // pass/none stay quiet: they're objection windows, not asks. Configured
  // via the DOCKET_ASSIGNEE repo variable (comma-separated logins); unset =
  // feature off. Assignment is best-effort — a rejected assignee must never
  // fail the verdict sync itself.
  const assignees = (env.DOCKET_ASSIGNEE ?? '').split(',').map(s => s.trim()).filter(Boolean)
  // the paused aggregate is the ONE 'none' that is an ask, not a window:
  // the AI queue is declared stopped, so every row inside needs a human —
  // exactly what the assignee push exists for
  const urgent = (t: DocketTarget) =>
    t.verdict === 'flag' || t.verdict === 'concern' || (paused && t.name === NONE_BACKLOG)
  // flagged/unscanned slot carrying only an AI pass — the release gate refuses
  // AI authority on it (same first-blocker check as the body 放行闸 line), so
  // the issue can ONLY converge via a human verdict:pass. Two escapes keep the
  // slot off the human path: a covering human pass releases under the human's
  // authority (a human concern is already decided — neither still needs a
  // human); a pass carrying flagsReviewed engaged the flag evidence and holds
  // release authority itself (unscanned has no such exemption — no review
  // conjures a scan).
  const humanRequired = (t: DocketTarget) =>
    t.verdict === 'pass'
    && t.humanVerdict?.verdict !== 'pass' && t.humanVerdict?.verdict !== 'concern'
    && (((t.redFlags ?? 0) > 0 && !t.flagsReviewed) || !!t.unscanned)
  // concern-class labels — searchable buckets under ai:concern so the maintainer
  // can triage "mechanical vs needs-eyes" without reading every body:
  //   concern:verify = mechanical 装测失败 — LEGACY label: targets no longer
  //                    mint issues (docs/reports/verify-fail.md is the live
  //                    surface); old ones converge closed via closeReason
  //   concern:l05    = L0.5 injection-signal hit (human)
  //   concern:flags  = flag evidence awaiting a human (机械红旗 placeholder,
  //                    or the flag-kind target itself)
  //   concern:llm    = LLM-judged concern (human)
  const concernLabel = (t: DocketTarget): string | null => {
    if (t.verdict === 'flag') return 'concern:flags'
    if (t.verdict !== 'concern') return null
    const r = t.reason ?? ''
    if (r.startsWith('装测失败') || r.startsWith('实测：')) return 'concern:verify'
    if (r.startsWith('L0.5 命中')) return 'concern:l05'
    if (r.startsWith('机械红旗')) return 'concern:flags'
    return 'concern:llm'
  }
  const assignBestEffort = async (issue: string | number, only?: string[]) => {
    if (!assignees.length) return
    const want = only ?? assignees
    if (!want.length) return
    try {
      await ghFn(['issue', 'edit', '-R', repo, String(issue), '--add-assignee', want.join(',')])
      console.log(`[docket] assigned #${issue} → ${want.join(',')}`)
    } catch (err) {
      console.warn(`[docket] assignee write failed for #${issue} (non-fatal):`, err)
    }
  }

  // Enumerate open issues without --search/--label so gh uses the repository
  // issue connection rather than search — search is eventually-consistent and
  // could double-create within an index-lag window. Keep the returned state as
  // a defensive filter too: GitHub list/search surfaces have contradicted the
  // issue record before (#2484). title-prefix filter, not label filter: an
  // issue whose review:pending label was stripped by hand still converges
  // (K-5). The cap covers EVERY open issue, not just review ones — warn loudly
  // at the bound so truncation is visible instead of silently dropping tails.
  const LIST_LIMIT = 4000
  const listed = (JSON.parse(await ghFn(['issue', 'list', '-R', repo,
    '--state', 'open', '--json', 'number,state,title,labels,body,assignees',
    '--limit', String(LIST_LIMIT)])) as OpenIssue[])
  const listCapped = listed.length >= LIST_LIMIT
  if (listCapped) {
    console.warn(`[docket] open-issue listing hit limit ${LIST_LIMIT} — issues past the bound are not synced this tick`)
  }
  const openListed = listed.filter(i => !i.state || i.state.toUpperCase() === 'OPEN')
  if (openListed.length !== listed.length)
    console.warn(`[docket] ignored ${listed.length - openListed.length} non-open issue(s) returned by the open-issue listing`)
  const open = openListed.filter(i => i.title.startsWith('[review]'))
  const openByTitle = new Map<string, OpenIssue[]>()
  for (const i of open) {
    const l = openByTitle.get(i.title)
    if (l) l.push(i); else openByTitle.set(i.title, [i])
  }
  // canonical = NEWEST issue per title — issue numbers are monotonic, so
  // max(number) is the deterministic pick and doesn't depend on the API's
  // sort order (gh lists newest-first today; relying on array position was
  // how the "keep newest" comment drifted from behavior). Older same-title
  // duplicates get closed below instead of pinning the queue forever.
  const canonical = new Map<string, OpenIssue>()
  for (const [title, l] of openByTitle)
    canonical.set(title, l.reduce((a, b) => (b.number > a.number ? b : a)))
  // newest open issue per NAME (titleTarget-parsed) — the version-drift
  // fallback. A version bump used to close the old issue + open a fresh one,
  // losing discussion and churning hundreds of tickets per release wave;
  // now the same-name issue is retitled in place. Sentinel titles
  // (parenthesized aggregates) return null from titleTarget and can never
  // be name-claimed — they only exact-match.
  const canonicalByName = new Map<string, OpenIssue>()
  for (const i of open) {
    const t = titleTarget(i.title)
    if (!t) continue
    const k = t.name.toLowerCase()
    const cur = canonicalByName.get(k)
    if (!cur || i.number > cur.number) canonicalByName.set(k, i)
  }
  // issue numbers the wanted loop adopted via name-fallback — the close
  // pass must skip them (their stale title is not in `wanted`)
  const claimed = new Set<number>()

  const created: string[] = []
  const updated: string[] = []
  const closed: string[] = []
  interface Op { kind: 'create' | 'update' | 'close'; title: string; run: () => Promise<unknown> | unknown }
  const ops: Op[] = []

  for (const [title, t] of wanted) {
    let ex = canonical.get(title)
    // version-drift adoption: no exact-title issue, but the same package
    // has an open ticket at an older version — retitle it in place instead
    // of close+create. Only the name's rank-canonical target may claim
    // (wantedByName is first-write-wins in pass→none→concern→flag order),
    // and never steal an issue whose own title is still wanted — a name
    // with two live slots (e.g. candidate + pendingUpdate) keeps one
    // ticket per slot.
    let retitle = false
    if (!ex && wantedByName.get(t.name.toLowerCase()) === t) {
      const byName = canonicalByName.get(t.name.toLowerCase())
      // but never adopt a ticket whose OWN key was already decided — a
      // verdict landing on pkg@1.0.0 completes that ticket's lifecycle; it
      // must close '已决议', not morph into the next version's review. Same
      // governing check closeReason uses, so the two paths can't disagree.
      const tt = byName ? titleTarget(byName.title) : null
      const issueDecided = !!tt && !!(epochGoverning(latestV.get(vkey(tt.name, tt.ver || null)), tt.name, tomb)
        || brakeFor(humanV, tt.name, tt.ver || null, tomb))
      if (byName && !wanted.has(byName.title) && !issueDecided) {
        ex = byName
        retitle = true
        claimed.add(byName.number)
      }
    }
    if (!ex) {
      // pre-read completeness gate: a flag/finding-bearing review issue is
      // "half-baked" until its AI 初筛 lines exist — hold the CREATE until
      // the daemon's contexts cover this target's keys (or the keys are
      // dead: retries exhausted = permanently unjudgeable). Escapes: no
      // --contexts (degraded run), contexts file >3h stale (daemon dead —
      // hiding the review would be worse than shipping without pre-reads).
      const unready = prereadUncovered(t)
      if (unready) { console.log(`[docket] defer ${title} — AI 初筛 pending ×${unready}`); continue }
      console.log(`[docket] create ${title}`)
      const cl = concernLabel(t)
      const args = ['issue', 'create', '-R', repo, '--title', title,
        '--label', 'review:pending', ...(t.verdict === 'pass' || t.verdict === 'concern' ? ['--label', `ai:${t.verdict}`] : []),
        ...(cl ? ['--label', cl] : []),
        ...(t.parts ?? (t.skill ? ['skill'] : [])).flatMap(pt => ['--label', `type:${pt}`]),
        ...(humanRequired(t) ? ['--label', 'review:human'] : []),
        '--body', issueBody(t, { repo, pagesBase, paused, compare: compareOf.get(issueTitle(t)) ?? null, assessments: assessments ?? null, flagContexts: flagContexts ?? null, concernLooks: concernLooks ?? null, deadCtx, deadDelta })]
      if (dry) { created.push(title); continue }
      ops.push({ kind: 'create', title, run: async () => {
        const url = String(await ghFn(args))
        created.push(title)
        // gh issue create prints the issue URL — parse the number back for
        // the best-effort assignee pass (a mock/empty stdout just skips it)
        const num = url.match(/(\d+)\s*$/)?.[1]
        if (urgent(t) && num) await assignBestEffort(num)
      } })
      continue
    }
    // drift-sync (K-2): the ai:* label and the body must track the CURRENT
    // verdict — a flip (ai:pass → ai:concern, or a verify landing) must not
    // leave creation-time text asking the maintainer to act on stale info.
    // EVERY stale ai:* label goes, not just the first match — multi-label
    // drift otherwise never converges. A stuck verdict:pass/concern label
    // (applied but never written to the jsonl — write-back job failed) is
    // folded into the body too: the label event can't re-fire.
    const curLabels = new Set((ex.labels ?? []).map(l => l.name))
    const wantAi = t.verdict === 'pass' || t.verdict === 'concern' ? `ai:${t.verdict}` : null
    const staleAi = [...curLabels].filter(l => l.startsWith('ai:') && l !== wantAi)
    const missingAi = wantAi && !curLabels.has(wantAi) ? wantAi : null
    // concern-class labels ride the same drift rule — a re-measure flipping
    // 装测失败 → llm-judged (or concern → pass) must not leave the old bucket
    const wantConcern = concernLabel(t)
    const staleConcern = [...curLabels].filter(l => l.startsWith('concern:') && l !== wantConcern)
    const missingConcern = wantConcern && !curLabels.has(wantConcern) ? wantConcern : null
    // type:* labels follow the same drift rule — a contains/type change
    // (or a hand-added label) converges. Every installable part mints a
    // type:<part> label; issues predating the scheme converge on the next pass
    const wantTypes = new Set((t.parts ?? (t.skill ? ['skill'] : [])).map(pt => `type:${pt}`))
    const staleType = [...curLabels].filter(l => l.startsWith('type:') && !wantTypes.has(l))
    const missingType = [...wantTypes].filter(l => !curLabels.has(l))
    // EVERY stuck verdict:* label folds into the body, not just the first —
    // verdict:blocked counts too: it means the last label attempt failed to
    // resolve (concern.yml already commented once, but the standing body is
    // where a returning maintainer looks). Sorted for a deterministic render.
    const stuckList = [...curLabels]
      .filter(l => l === 'verdict:pass' || l === 'verdict:concern' || l === 'verdict:blocked')
      .sort()
    const stuck = stuckList.length ? stuckList.join('`, `') : null
    const body = issueBody(t, { repo, pagesBase, stuckLabel: stuck, paused, compare: compareOf.get(issueTitle(t)) ?? null, assessments: assessments ?? null, flagContexts: flagContexts ?? null, concernLooks: concernLooks ?? null, deadCtx, deadDelta })
    // REST returns body:null for empty bodies — ?? '' keeps .trim() safe and
    // an empty existing body correctly reads as drift against a non-empty one
    const bodyDrift = (ex.body ?? '').trim() !== body.trim()
    const edit = ['issue', 'edit', '-R', repo, String(ex.number)]
    // adopted via name-fallback: the title itself is the drift — retitle in
    // place so the ticket's comments/number carry forward to the new key
    if (retitle) edit.push('--title', title)
    for (const l of staleAi) edit.push('--remove-label', l)
    if (missingAi) edit.push('--add-label', missingAi)
    for (const l of staleConcern) edit.push('--remove-label', l)
    if (missingConcern) edit.push('--add-label', missingConcern)
    for (const l of staleType) edit.push('--remove-label', l)
    for (const l of missingType) edit.push('--add-label', l)
    if (!curLabels.has('review:pending')) edit.push('--add-label', 'review:pending')
    // same drift rule as ai:* — a rescan clearing the flags (or a landing
    // human verdict) retires the human-only gate, so the label must follow
    const wantHuman = humanRequired(t)
    if (wantHuman && !curLabels.has('review:human')) edit.push('--add-label', 'review:human')
    if (!wantHuman && curLabels.has('review:human')) edit.push('--remove-label', 'review:human')
    // a wanted issue must not keep the terminal decided label — a reopened
    // or hand-labeled issue would otherwise carry pending+decided at once
    // (the close path converges to decided; the update path mirrors it)
    if (curLabels.has('review:decided')) edit.push('--remove-label', 'review:decided')
    if (bodyDrift) edit.push('--body', body)
    if (edit.length > 5) {
      console.log(`[docket] update #${ex.number} ${retitle ? `${ex.title} → ` : ''}${title}${staleAi.length || missingAi ? ` (ai → ${wantAi ?? 'none'})` : ''}${bodyDrift ? ' (body drift)' : ''}${stuck ? ` (stuck ${stuck})` : ''}`)
      if (dry) { updated.push(title); continue }
      const curAssignees = new Set((ex.assignees ?? []).map(a => a.login))
      ops.push({ kind: 'update', title, run: async () => {
        await ghFn(edit)
        updated.push(title)
        if (urgent(t)) {
          const missing = assignees.filter(a => !curAssignees.has(a))
          if (missing.length) await assignBestEffort(ex.number, missing)
        }
      } })
    } else if (urgent(t) && assignees.length) {
      // no drift but the notification assignee is missing — still worth one
      // best-effort write so an old issue picks up the ping
      const missing = assignees.filter(a => !(ex.assignees ?? []).some(x => x.login === a))
      if (missing.length && !dry) {
        ops.push({ kind: 'update', title, run: async () => {
          await assignBestEffort(ex.number, missing)
          updated.push(title)
        } })
      }
    }
  }

  // lowercase keys like vkey: a hand-drifted title's casing must still find
  // the entry for an honest close reason (npm names are lowercase; github
  // owner/repo casing is cosmetic to GitHub itself)
  const byName = new Map(index.plugins.map(e => [e.name.toLowerCase(), e]))
  // slots folded into the unreviewed aggregate this tick — an individual
  // 'none' issue closing because its target joined the standing issue must
  // say so, not claim a verdict happened (name\0ver keys: same package may
  // re-enter the queue at a newer version, where it is NOT the same row)
  const aggregated = new Set(
    (wanted.get(issueTitle({ name: NONE_BACKLOG, version: null }))?.backlog ?? [])
      .map(r => `${r.name.toLowerCase()}\0${r.version ?? ''}`),
  )
  /** why an open [review] issue is out of the wanted set — the close comment
   *  must say WHICH, since "tombstoned" and "released" read very differently */
  const closeReason = (i: OpenIssue): string => {
    if (i.title === issueTitle({ name: REPO_BACKLOG, version: null })) return 'repo-only 积压已清空'
    if (i.title === issueTitle({ name: NONE_BACKLOG, version: null })) return '未评审积压已清空（回落逐条单规模或全部获判）'
    const t = titleTarget(i.title)
    // the aggregate check precedes same-name: a row inside the standing
    // issue is the precise reason, "target changed" only when it isn't one
    if (t && aggregated.has(`${t.name.toLowerCase()}\0${t.ver}`)) return '并入未评审积压总单'
    // mechanical verify-fail issues retired in favour of the rolling日报 —
    // say WHERE the list lives, not the generic "verdict decided" (the entry
    // is still pending and still failing; its surface just moved)
    if ((i.labels ?? []).some(l => l.name === 'concern:verify'))
      return '机械装测失败并入装测日报：docs/reports/verify-fail.md + 日报 issue（翻案靠重测或人工 verdict）'
    const e = t ? byName.get(t.name.toLowerCase()) : undefined
    if (!t || !e) return '该版本/条目已不在 catalog 索引中'
    // ai:pass + verify:failed — 判词没问题但装不上，issue 永远不可能是
    // 放行闸；与机械装测失败同一日报面，翻案靠重测/上游修复/人工 verdict
    if (skippedDeadPass.has(`${t.name.toLowerCase()}\0${t.ver ?? ''}`))
      return 'AI 判词已过但装不上——并入装测日报（docs/reports/verify-fail.md + 日报 issue）——翻案靠重测、上游修复或人工 verdict'
    // "verdict 已决议" must be TRUE — read the ISSUE's own key, so a
    // candidate-key move (npm bump, ruleset rescan refreshing the hold
    // clock) that dropped the target with zero verdicts never gets a
    // pointer to a judgment that doesn't exist. epoch gate matches
    // docketTargets: a stale pre-tombstone pass is not a decision about
    // this incarnation — same honest "left the queue" reason
    const decided = !!(epochGoverning(latestV.get(vkey(t.name, t.ver || null)), t.name, tomb)
      || brakeFor(humanV, t.name, t.ver || null, tomb))
    if (decided) {
      // the one shape where '已放行' is the precise reason: a stale issue
      // whose version RELEASED (approved, flags gone). When the displayed
      // slot still carries sec:* flags this was a flag issue the verdict
      // retired — '已放行' would describe a release that didn't happen this
      // tick (the degraded-apply window leaves the entry approved+flagged
      // while the verdict already rules it)
      if (!(e.approval === 'pending' || e.pendingUpdate)
          && !e.capabilities.redFlags.some(f => f.startsWith('sec:')))
        return '该版本已放行'
      return 'verdict 已决议（见 catalog 分支 ai-verdicts.jsonl）'
    }
    const still = wantedByName.get(t.name.toLowerCase())
    if (still) return `评审目标已变更（当前：${issueTitle(still)}）`
    // per-entry issue superseded by an aggregate — say so instead of the
    // generic verdicted reason (the entry is still pending!). `!latestVersion`
    // mirrors docketTargets' repo-only test: a malformed '' reads as
    // version-less there, so it must read as version-less here too
    if (e.approval === 'pending' && !e.latestVersion) return '并入 repo-only 积压总单'
    if (!(e.approval === 'pending' || e.pendingUpdate)) {
      // a live entry whose sec:* flag retired by a PROVABLY-inert drift —
      // say the flag resolved itself, not the vague "已放行" (no release
      // happened) or the scarier "尚无裁决"
      const auto = e.capabilities.redFlags.filter(f => f.startsWith('sec:'))
        .some(f => assessments?.get(`${e.name.toLowerCase()}\0${f}`)?.autoResolved === 'trivial')
      if (auto) return 'delta 机械判定无执行面变化（全文档/资源类、compare 未截断、AI 初筛 pass）——flag 自动解除'
      return '该版本已放行'
    }
    return '评审目标已离开队列（版本位移或在押时钟重置），该版本尚无裁决——如需先行人工裁决请在本单评论'
  }

  for (const i of open) {
    if (wanted.has(i.title) && canonical.get(i.title) === i) continue
    // name-fallback adoption already retitles this ticket — its stale title
    // isn't in `wanted`, but the issue is very much alive
    if (claimed.has(i.number)) continue
    const why = wanted.has(i.title) ? '重复审核单（同目标已有在办单）' : closeReason(i)
    console.log(`[docket] close #${i.number} ${i.title} (${why})`)
    if (dry) { closed.push(i.title); continue }
    // per-issue ordering preserved inside one op: labels → comment → close
    ops.push({ kind: 'close', title: i.title, run: async () => {
      // converge to the same terminal label the concern.yml ack sets —
      // otherwise closed issues keep `review:pending` forever and label
      // filters see a false queue. verdict:* labels (incl. verdict:blocked)
      // are also stale the moment the issue closes — the jsonl is the audit
      // truth; a closed issue must not keep a "decision pending" signal.
      const cur = new Set((i.labels ?? []).map(l => l.name))
      const largs: string[] = []
      if (cur.has('review:pending')) largs.push('--remove-label', 'review:pending')
      if (cur.has('review:human')) largs.push('--remove-label', 'review:human')
      if (!cur.has('review:decided')) largs.push('--add-label', 'review:decided')
      for (const l of cur) if (l.startsWith('verdict:')) largs.push('--remove-label', l)
      if (largs.length) await ghFn(['issue', 'edit', '-R', repo, String(i.number), ...largs])
      // idempotent under retry: a close that died mid-op last tick (labels
      // and comment posted, close call failed) reruns the whole op. Scan
      // EVERY comment for the note prefix, not just the last — a human
      // follow-up after our note used to make the check miss it and
      // re-post the same close comment each retry
      const noted = String(await ghFn(['issue', 'view', '-R', repo, String(i.number),
        '--json', 'comments', '--jq',
        '[.comments[]? | (.body // "") | select(startswith("该版本的审核单已自动关闭"))] | length > 0'])).trim()
      if (noted !== 'true') {
        await ghFn(['issue', 'comment', '-R', repo, String(i.number),
          '--body', `该版本的审核单已自动关闭：${why}。\n\nThis version's review issue has been closed automatically: ${why}.`])
      }
      await ghFn(['issue', 'close', '-R', repo, String(i.number)])
      closed.push(i.title)
    } })
  }

  // bounded concurrency: serial gh calls made large backlogs brush the 10min
  // timeout; 4-wide keeps mutation bursts under GitHub's secondary rate
  // limits ("was submitted too quickly" fires on rapid write bursts even
  // when primary quota is nowhere near) while the job-level review-docket
  // group still serializes whole runs. A failed op doesn't cancel siblings —
  // independent issues still converge this tick — but failures are collected
  // and thrown AFTER the summary so the alert job still sees a red run (no
  // silent partial sync).
  const GH_POOL = 4
  const failures: string[] = []
  let cursor = 0
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
  await Promise.all(Array.from({ length: Math.min(GH_POOL, ops.length) }, async () => {
    while (cursor < ops.length) {
      const op = ops[cursor++]!
      try { await op.run() } catch (err) {
        // secondary-rate-limit bursts are transient pacing, not real
        // failures — back off with growing waits and retry before recording,
        // or a single sustained burst fails a whole close batch the next
        // tick has to redo (run 43673747835: one 20s retry wasn't enough
        // during mass-close churn → pipeline-alert #3936)
        let last: unknown = err
        // 'non-200 OK status code: 499' is gh's surface for the same
        // secondary-throttle bursts during mass write batches
        const transient = (x: unknown) => /too quickly|rate.?limit|secondary|status code: 4\d\d/i.test(String(x))
        if (transient(err)) {
          for (const wait of [20_000, 40_000, 60_000]) {
            await sleep(wait)
            try { await op.run(); last = null; break } catch (e2) {
              last = e2
              if (!transient(e2)) break
            }
          }
        }
        if (last) {
          failures.push(`${op.kind} ${op.title}`)
          console.error(`[docket] ${op.kind} failed: ${op.title}`, last)
        }
      }
    }
  }))

  console.log(`[docket] ${wanted.size} open-decision targets, ${open.length} review issues open` +
    (failures.length ? `, ${failures.length} write failure(s)` : ''))
  const summary = env.GITHUB_STEP_SUMMARY
  if (summary) {
    appendFileSync(summary, [
      '## review-docket', '',
      ...(dry ? ['- **dry-run 预演**——下列动作均未实际执行', ''] : []),
      `- 待决目标 ${wanted.size} / 在办单 ${open.length}`,
      `- 新开 ${created.length} / 更新 ${updated.length} / 关闭 ${closed.length}`,
      ...(listCapped ? [`- ⚠️ open issue 列表触顶 ${LIST_LIMIT}——超出部分本轮未同步，下一轮续收敛`] : []),
      ...(failures.length ? [`- ⚠️ 写操作失败 ${failures.length}：${failures.join('; ')}`] : []),
      '', ...(created.length ? [`新开：${created.join(', ')}`, ''] : []),
    ].join('\n'))
  }
  if (failures.length) throw new Error(`[docket] ${failures.length} write op(s) failed — ${failures.join('; ')}`)
}

/* v8 ignore next 4 */
if (isMain(import.meta.url)) {
  main().catch(x => { console.error(x); exit(1) })
}
