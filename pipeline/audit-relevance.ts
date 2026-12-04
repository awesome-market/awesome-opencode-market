#!/usr/bin/env tsx
/** SEO-squat relevance audit — docs/SEO-SQUAT-FILTER-PLAN.md §3.
 *
 *  Stage 1 (default): index-only tiering — zero fetches, instant. Buckets
 *    every entry by approval × suspicion tier so the false-positive surface
 *    is visible BEFORE any gate change.
 *  Stage 2 (--fetch): re-judges T2/T3/T5 candidates' CURRENT evidence with
 *    the tightened predicates (hasPluginEvidenceTight/hasRepoEvidenceTight)
 *    — the dry-run that must precede the filter.ts merge. T1 goes straight
 *    to the review list (already the hardest suspects).
 *  --emit-blocklist <file>: format human-confirmed entry names as the
 *    {"names","slugs"} JSON blocklist.ts consumes (names matched lowercase;
 *    slugs pulled from the index when the name resolves there).
 *
 *  Usage:
 *    npx tsx pipeline/audit-relevance.ts <index.json> [--limit N]
 *        [--json report.json] [--md report.md]
 *    npx tsx pipeline/audit-relevance.ts <index.json> --fetch [--limit N] ...
 *    npx tsx pipeline/audit-relevance.ts <index.json> --emit-blocklist confirmed.txt
 *
 *  Env: GH_TOKEN raises the GitHub API budget for stage-2 (unauthenticated
 *  core = 60 req/hr — enough for a --limit sample, not a full sweep).
 */
import { readFileSync, writeFileSync } from 'node:fs'
import type { PluginEntry } from '../src/schema.ts'
import { fetchPackument } from './fetch/npm.ts'
import { fetchRepoMeta, fetchRepoTree } from './fetch/github.ts'
import { hasPluginEvidence, hasRepoEvidenceTight } from './discover/filter.ts'
import { retryable } from './verify/retryable.ts'
import { isMain } from './main-guard.ts'

type Tier = 'T1' | 'T2' | 'T3' | 'T5'
const TIER_ORDER: Tier[] = ['T1', 'T2', 'T3', 'T5']
const APPROVALS = ['approved', 'legacy', 'pending'] as const

/** Stage-1 suspicion tier (SEO-SQUAT-FILTER §3.1). Displayed-slot signals
 *  only — a held pendingUpdate is judged when it releases, not now. */
export function tierOf(e: PluginEntry): Tier | null {
  const evReg = e.capabilities.findings.some(f => f.startsWith('sec:evidence-regressed'))
  const failedTerminal = e.verification.status === 'failed' && !retryable(e.verification)
  if (failedTerminal && evReg) return 'T1'
  if (failedTerminal) return 'T2'
  if (Array.isArray(e.contains) && e.contains.length === 0) return 'T3'
  if (e.verification.status === 'verified') return 'T5'
  return null
}

export interface Stage1 { buckets: Map<string, PluginEntry[]>; untiered: number }

/** approval:tier buckets + the untiered remainder (approved-only count is
 *  rendered separately — pending/legacy untiered are not displayed-suspect). */
export function stage1Buckets(plugins: PluginEntry[]): Stage1 {
  const buckets = new Map<string, PluginEntry[]>()
  let untiered = 0
  for (const e of plugins) {
    const t = tierOf(e)
    if (!t) { untiered++; continue }
    const key = `${e.approval}:${t}`
    const arr = buckets.get(key) ?? []
    arr.push(e)
    buckets.set(key, arr)
  }
  return { buckets, untiered }
}

/** Human-confirmed names → the {"names","slugs"} blocklist fragment
 *  run.ts loadBlocklist consumes (matching is lowercase; slugs resolve
 *  through the index when the name is found there). */
export function blocklistFragment(names: string[], plugins: PluginEntry[]): { names: string[]; slugs: string[] } {
  const byName = new Map(plugins.map(p => [p.name.toLowerCase(), p]))
  const clean = [...new Set(names.map(s => s.trim().toLowerCase()).filter(s => s && !s.startsWith('#')))]
  const slugs = [...new Set(clean.map(n => byName.get(n)?.slug).filter((s): s is string => !!s))]
  return { names: clean.sort(), slugs: slugs.sort() }
}

interface Stage2Row {
  name: string
  approval: string
  kind: string
  tier: Tier
  verdict: 'admit' | 'reject' | 'uncertain'
  via: string[]
  detail?: string
}

/* v8 ignore next 10 — bounded worker pool, exercised only via --fetch */
async function pool<T, R>(items: T[], n: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let i = 0
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const j = i++
      out[j] = await fn(items[j]!, j)
    }
  }))
  return out
}

/* v8 ignore next 20 — live-network judge: packument/repo fetch + tight predicate */
async function judge(e: PluginEntry, ghToken: string | undefined): Promise<Stage2Row> {
  const base = { name: e.name, approval: e.approval, kind: e.source.kind, tier: tierOf(e) ?? 'T5' }
  if (e.source.kind === 'npm') {
    const { pk, status } = await fetchPackument(e.name)
    if (!pk) return { ...base, verdict: 'uncertain', via: [], detail: `packument:${status}` }
    const ev = hasPluginEvidence({
      name: pk.name, keywords: pk.keywords,
      main: pk.main ?? undefined, exports: pk.exports,
      readme: pk.readme ?? undefined,
    })
    return { ...base, verdict: ev.ok ? 'admit' : 'reject', via: ev.via }
  }
  const repo = e.source.repo ?? e.source.id
  const desc = `${e.description?.en ?? ''} ${e.description?.zh ?? ''}`
  const [metaRes, treeRes] = await Promise.all([
    fetchRepoMeta(repo, { token: ghToken }),
    fetchRepoTree(repo, 'HEAD', { token: ghToken }),
  ])
  if (!treeRes.paths) return { ...base, verdict: 'uncertain', via: [], detail: `tree:${treeRes.status}` }
  const ev = hasRepoEvidenceTight(treeRes.paths, metaRes.meta?.topics ?? [], metaRes.meta?.fullName ?? repo, desc)
  return { ...base, verdict: ev.ok ? 'admit' : 'reject', via: ev.via }
}

/* v8 ignore next 15 — argv shell */
function parseArgs(argv: string[]) {
  const args = { index: '', fetch: false, limit: 0, json: '', md: '', emit: '', ghToken: process.env.GH_TOKEN, approvals: '', kind: '' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--fetch') args.fetch = true
    else if (a === '--limit') args.limit = Number(argv[++i]) || 0
    else if (a === '--json') args.json = argv[++i] ?? ''
    else if (a === '--md') args.md = argv[++i] ?? ''
    else if (a === '--emit-blocklist') args.emit = argv[++i] ?? ''
    else if (a === '--gh-token') args.ghToken = argv[++i]
    else if (a === '--approval') args.approvals = argv[++i] ?? ''
    else if (a === '--kind') args.kind = argv[++i] ?? ''
    else if (!a.startsWith('--')) args.index = a
  }
  return args
}

/* v8 ignore next 8 — human-confirmed names file → blocklist fragment */
function emitBlocklist(indexPath: string, namesPath: string) {
  const doc = JSON.parse(readFileSync(indexPath, 'utf8')) as { plugins?: PluginEntry[] }
  const names = readFileSync(namesPath, 'utf8').split('\n')
  console.log(JSON.stringify(blocklistFragment(names, doc.plugins ?? []), null, 2))
}

/* v8 ignore next 110 — CLI shell: argv/fs/report rendering (logic lives in tierOf/stage1Buckets/blocklistFragment/judge) */
async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.index) {
    console.error('usage: audit-relevance.ts <index.json> [--fetch] [--limit N] [--json f] [--md f] [--emit-blocklist f]')
    process.exit(2)
  }

  if (args.emit) {
    emitBlocklist(args.index, args.emit)
    return
  }

  const doc = JSON.parse(readFileSync(args.index, 'utf8')) as { plugins?: PluginEntry[]; generatedAt?: string }
  const plugins = doc.plugins ?? []

  // ── stage 1: tiering ──────────────────────────────────────────────────
  const { buckets, untiered } = stage1Buckets(plugins)

  const lines: string[] = []
  lines.push(`# SEO-squat relevance audit — ${doc.generatedAt ?? 'index'} (${plugins.length} entries)`)
  lines.push('')
  lines.push('| approval | T1 hard | T2 failed | T3 no-payload | T5 verified | untiered |')
  lines.push('|---|---|---|---|---|---|')
  const counts: Record<string, Record<Tier, number>> = {}
  for (const a of APPROVALS) {
    counts[a] = { T1: 0, T2: 0, T3: 0, T5: 0 }
    for (const t of TIER_ORDER) counts[a][t] = buckets.get(`${a}:${t}`)?.length ?? 0
  }
  for (const a of APPROVALS) {
    const row = counts[a]!
    lines.push(`| ${a} | ${row.T1} | ${row.T2} | ${row.T3} | ${row.T5} | ${a === 'approved' ? untiered : ''} |`)
  }
  lines.push('')
  lines.push('T1 = approved/legacy + terminal-failed verify + `sec:evidence-regressed` finding (review list).')
  lines.push('T2 = terminal-failed verify, no evidence finding. T3 = `contains: []` (no installable payload).')
  lines.push('T5 = `verified` — loads in opencode; relevance is the open question (generic-but-loadable).')
  lines.push('untiered counts approved only in this column; pending/legacy untiered are not displayed-suspect.')
  lines.push('')

  // name samples per bucket for eyeballing
  for (const a of APPROVALS) {
    for (const t of TIER_ORDER) {
      const arr = buckets.get(`${a}:${t}`) ?? []
      if (!arr.length) continue
      lines.push(`## ${a} / ${t} — ${arr.length}`)
      lines.push('')
      for (const e of arr.slice(0, 40)) lines.push(`- \`${e.name}\` (${e.source.kind}${e.verification.level ? `/${e.verification.level}` : ''})`)
      if (arr.length > 40) lines.push(`- … +${arr.length - 40} more`)
      lines.push('')
    }
  }

  // ── stage 2: tightened-predicate re-judgment ──────────────────────────
  const stage2Rows: Stage2Row[] = []
  if (args.fetch) {
    const allow = args.approvals ? new Set(args.approvals.split(',').map(s => s.trim())) : null
    const candidates = [...buckets.entries()]
      .filter(([k]) => !k.endsWith(':T1'))
      .flatMap(([, arr]) => arr)
      .filter(e => !allow || allow.has(e.approval))
      .filter(e => !args.kind || e.source.kind === args.kind)
      .sort((a, b) => a.name.localeCompare(b.name))
    const picked = args.limit > 0 ? candidates.slice(0, args.limit) : candidates
    lines.push(`## stage-2 (--fetch): ${picked.length} candidates re-judged with tightened predicates`)
    lines.push('')
    const rows = await pool(picked, 6, e => judge(e, args.ghToken))
    stage2Rows.push(...rows)
    const tally = { admit: 0, reject: 0, uncertain: 0 }
    for (const r of rows) tally[r.verdict]++
    lines.push(`admit=${tally.admit} reject=${tally.reject} uncertain=${tally.uncertain}`)
    lines.push('')
    lines.push('| verdict | count | sample |')
    lines.push('|---|---|---|')
    for (const v of ['reject', 'uncertain', 'admit'] as const) {
      const rs = rows.filter(r => r.verdict === v)
      lines.push(`| ${v} | ${rs.length} | ${rs.slice(0, 15).map(r => `\`${r.name}\``).join(' ')} |`)
    }
    lines.push('')
    const report = {
      generatedAt: new Date().toISOString(),
      index: args.index,
      tiers: counts,
      stage2: stage2Rows,
    }
    if (args.json) writeFileSync(args.json, JSON.stringify(report, null, 2))
    else writeFileSync('/tmp/audit-relevance-report.json', JSON.stringify(report, null, 2))
    lines.push(`full stage-2 rows → ${args.json || '/tmp/audit-relevance-report.json'}`)
  }

  const md = lines.join('\n')
  if (args.md) writeFileSync(args.md, md + '\n')
  console.log(md)
}

if (isMain(import.meta.url)) {
  main().catch(e => { console.error(e); process.exit(1) })
}
