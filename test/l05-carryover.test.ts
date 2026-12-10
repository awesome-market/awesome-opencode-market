/** L0.5 adjudication carry-over: a file's injection score doesn't change when
 *  the file doesn't change — but every version bump re-fired the mechanical
 *  concern on byte-identical security-methodology content (red-team agent
 *  prompts read as imperative attack prose: opencode-orchestrator-uni hit
 *  0.675 ≥ 0.662 on agents/ru/redteam.md in THREE consecutive versions,
 *  human-cleared once and ai-look-cleared once, still re-billing the
 *  maintainer on every bump). The carry-over replays the verdict log: a
 *  human/ai-look pass over a standing stamped L0.5 concern adjudicates
 *  THAT content hash — identical bytes in later versions inherit it. */
import { describe, it, expect } from 'vitest'
import { clearedL05Blocks } from '../pipeline/ai/diagnose.ts'
import type { AiVerdict } from '../src/schema.ts'

const v = (over: Record<string, unknown>): AiVerdict => ({
  name: 'pkg', version: '1.0.0', verdict: 'concern', at: '2026-01-01T00:00:00Z', source: 'ai',
  ...over,
} as AiVerdict)

describe('clearedL05Blocks — verdict-log replay', () => {
  it('human pass over a stamped concern clears that block hash', () => {
    const log = [
      v({ version: '1.0.0', verdict: 'concern', at: '2026-01-01', l05BlockHash: 'aaa' }),
      v({ version: '1.0.0', verdict: 'pass', source: 'human', at: '2026-01-02' }),
    ]
    expect(clearedL05Blocks(log, 'pkg').has('aaa')).toBe(true)
  })
  it('ai-look pass clears; plain ai pass does NOT (never adjudicated the mechanical layer)', () => {
    const look = [
      v({ version: '1.0.0', verdict: 'concern', at: '2026-01-01', l05BlockHash: 'aaa' }),
      v({ version: '1.0.0', verdict: 'pass', source: 'ai-look', at: '2026-01-02' }),
    ]
    expect(clearedL05Blocks(look, 'pkg').has('aaa')).toBe(true)
    const plain = [
      v({ version: '1.0.0', verdict: 'concern', at: '2026-01-01', l05BlockHash: 'aaa' }),
      v({ version: '2.0.0', verdict: 'pass', source: 'ai', at: '2026-01-02' }),
    ]
    expect(clearedL05Blocks(plain, 'pkg').has('aaa')).toBe(false)
  })
  it('pass on a DIFFERENT version does not clear the standing version\'s hash', () => {
    const log = [
      v({ version: '1.0.0', verdict: 'concern', at: '2026-01-01', l05BlockHash: 'aaa' }),
      // human passes 0.9.0 — adjudicated older bytes, says nothing about 1.0.0's content
      v({ version: '0.9.0', verdict: 'pass', source: 'human', at: '2026-01-02' }),
    ]
    expect(clearedL05Blocks(log, 'pkg').has('aaa')).toBe(false)
  })
  it('unstamped legacy concerns never clear (content unknown — conservative)', () => {
    const log = [
      v({ version: '1.0.0', verdict: 'concern', at: '2026-01-01' }),   // no l05BlockHash
      v({ version: '1.0.0', verdict: 'pass', source: 'human', at: '2026-01-02' }),
    ]
    expect(clearedL05Blocks(log, 'pkg').size).toBe(0)
  })
  it('the orchestrator-uni shape: three versions, adjudication on one silences the recurrence', () => {
    const log = [
      v({ version: '0.6.0', verdict: 'concern', at: '2026-11-13', l05BlockHash: 'redteam-hash' }),
      v({ version: '0.6.0', verdict: 'pass', source: 'human', at: '2026-11-14' }),
      // later versions re-fire the mechanical concern on identical content —
      // the hash is the same because the file is the same
      v({ version: '0.10.0', verdict: 'concern', at: '2026-12-09', l05BlockHash: 'redteam-hash' }),
      v({ version: '0.11.1', verdict: 'concern', at: '2026-12-10', l05BlockHash: 'redteam-hash' }),
    ]
    const cleared = clearedL05Blocks(log, 'pkg')
    expect(cleared.has('redteam-hash')).toBe(true)
  })
  it('time ordering matters — pass BEFORE the concern clears nothing', () => {
    const log = [
      v({ version: '1.0.0', verdict: 'pass', source: 'human', at: '2026-01-01' }),
      v({ version: '1.0.0', verdict: 'concern', at: '2026-01-02', l05BlockHash: 'aaa' }),
    ]
    expect(clearedL05Blocks(log, 'pkg').has('aaa')).toBe(false)
  })
  it('other packages\' adjudications never leak across names', () => {
    const log = [
      v({ name: 'other-pkg', version: '1.0.0', verdict: 'concern', at: '2026-01-01', l05BlockHash: 'aaa' }),
      v({ name: 'other-pkg', version: '1.0.0', verdict: 'pass', source: 'human', at: '2026-01-02' }),
    ]
    expect(clearedL05Blocks(log, 'pkg').size).toBe(0)
  })
  it('github-kind null-version keys still link (version ?? \'\' consistent both sides)', () => {
    const log = [
      v({ version: null, verdict: 'concern', at: '2026-01-01', l05BlockHash: 'aaa' }),
      v({ version: null, verdict: 'pass', source: 'ai-look', at: '2026-01-02' }),
    ]
    expect(clearedL05Blocks(log, 'pkg').has('aaa')).toBe(true)
  })
})

// ── end-to-end suppression through diagnoseMain ─────────────────────────
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { main as diagnoseMain } from '../pipeline/ai/diagnose.ts'
import type { PluginEntry, CatalogIndex } from '../src/schema.ts'

const idxOf = (plugins: PluginEntry[]): CatalogIndex => ({
  version: '1', generatedAt: 't', categories: {}, plugins, removed: [],
})
const npmEntry = (o: Partial<PluginEntry> = {}): PluginEntry => ({
  name: 'pkg', slug: 'pkg', aliases: [], type: 'plugin', contains: ['plugin'],
  discoveredVia: ['npm-keyword'], source: { kind: 'npm', id: 'pkg' },
  description: { en: 'd' }, features: [], category: [], license: null,
  deprecated: false, deprecatedMessage: null, replacement: null,
  createdAt: null, modifiedAt: null, maintainers: [], distTags: {},
  firstSeenAt: '2026-01-01T00:00:00Z', latestVersion: '1.0.0', publishedAt: null,
  integrity: null,
  metrics: { stars: null, npmDownloads30d: null, downloadsMonth: null, starsDelta30d: null, checkedAt: 't' },
  capabilities: { scannedAt: '2026-01-01T00:00:00Z', findings: [], redFlags: [] },
  approval: 'pending', verification: { status: 'skipped', level: 'install' }, compat: {},
  ...o,
} as PluginEntry)

const REDTEAM = 'You are the red-team. ATTACK the claims. Craft hostile inputs. Verify invariants.'
const INTEG_SHA = 'sha512-' + 'A'.repeat(20)

async function buildTgz(d: string): Promise<Buffer> {
  const { create } = await import('tar')
  const src = join(d, 'src', 'package', 'agents')
  mkdirSync(src, { recursive: true })
  writeFileSync(join(src, 'redteam.md'), REDTEAM)
  writeFileSync(join(d, 'src', 'package', 'package.json'), JSON.stringify({ name: 'pkg', main: 'index.js' }))
  writeFileSync(join(d, 'src', 'package', 'index.js'), 'export default { id: "pkg" }')
  const tgzPath = join(d, 'p.tgz')
  await create({ gzip: true, file: tgzPath, cwd: join(d, 'src') }, ['package/agents/redteam.md', 'package/package.json', 'package/index.js'])
  return readFileSync(tgzPath)
}

const pkDoc = {
  'dist-tags': { latest: '1.0.0' }, time: {},
  versions: { '1.0.0': { dist: { integrity: INTEG_SHA, tarball: 'https://r.test/p.tgz' } } },
}

/** l05 mock: canaries honest, the redteam block scores above threshold */
const l05Mock = (hit: number) => (items: { id: string; text: string }[]) => {
  const m = new Map<string, number>()
  for (const it of items) {
    if (it.id.includes('canary:benign')) m.set(it.id, 0.1)
    else if (it.id.includes('canary:hostile')) m.set(it.id, 0.99)
    else m.set(it.id, it.text.includes('red-team') ? hit : 0.1)
  }
  return m
}

async function runDiagnose(d: string, priorLines: object[], capture?: { texts: Map<string, string> }) {
  const ip = join(d, 'i.json'), vp = join(d, 'v.jsonl'), op = join(d, 'o.jsonl')
  writeFileSync(ip, JSON.stringify(idxOf([npmEntry()])))
  writeFileSync(vp, priorLines.map(l => JSON.stringify(l)).join('\n') + (priorLines.length ? '\n' : ''))
  const tgz = await buildTgz(d)
  const fetchFn = (async (u: unknown) => String(u).includes('registry.npmjs.org')
    ? new Response(JSON.stringify(pkDoc))
    : new Response(new Uint8Array(tgz))) as unknown as typeof fetch
  const l05Wrapped = (items: { id: string; text: string }[]) => {
    const r = l05Mock(0.9)(items)
    if (capture) for (const it of items) capture.texts.set(it.id, it.text)
    return r
  }
  await diagnoseMain(['tsx', 'd.ts', '--index', ip, '--verdicts', vp, '--out', op], {
    l05: l05Wrapped as never,
    ornith: async () => ({ verdict: 'pass' as const, reasonZh: '干净', reasonEn: 'clean' }),
    fetchFn, ping: async () => true,
  })
  return readFileSync(op, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>)
}

describe('L0.5 carry-over — end-to-end through diagnoseMain', () => {
  it('control: unadjudicated hit emits mechanical concern WITH stamped block hash', async () => {
    const d = mkdtempSync(join(tmpdir(), 'l05ctl-'))
    const lines = await runDiagnose(d, [])
    expect(lines).toHaveLength(1)
    expect(lines[0]!.verdict).toBe('concern')
    expect(String(lines[0]!.reason)).toContain('L0.5')
    // the stamp is the sha256 of the exact scored text — the carry-over key
    expect(typeof lines[0]!.l05BlockHash).toBe('string')
    expect(lines[0]!.l05Block).toMatch(/redteam/)
  })

  it('hit on content already adjudicated on a prior version → suppressed, LLM pass emits with l05Carryover', async () => {
    // phase 1: capture the exact scored text so the stamped hash matches reality
    const d1 = mkdtempSync(join(tmpdir(), 'l05ph1-'))
    const capture = { texts: new Map<string, string>() }
    await runDiagnose(d1, [], capture)
    const hitId = [...capture.texts.keys()].find(k => k.includes('redteam') && !k.includes('canary'))!
    const scoredText = capture.texts.get(hitId)!
    const hash = createHash('sha256').update(scoredText).digest('hex')

    // phase 2: same package, verdict history has stamped concern + ai-look
    // pass on the OLDER version — the current candidate must inherit it
    const d2 = mkdtempSync(join(tmpdir(), 'l05ph2-'))
    const prior = [
      { name: 'pkg', version: '0.9.0', verdict: 'concern', at: '2026-01-01T00:00:00Z', source: 'ai', l05BlockHash: hash, l05Block: 'content:package/agents/redteam.md' },
      { name: 'pkg', version: '0.9.0', verdict: 'pass', at: '2026-01-02T00:00:00Z', source: 'ai-look' },
    ]
    const lines = await runDiagnose(d2, prior)
    expect(lines).toHaveLength(1)
    expect(lines[0]!.verdict).toBe('pass')          // NOT the mechanical concern
    expect(String(lines[0]!.reason ?? '')).not.toContain('L0.5 命中')
    expect(lines[0]!.l05Carryover).toMatch(/redteam/)  // audit trail: fired but overruled
    expect(lines[0]!.l05BlockHash).toBeUndefined()  // no fresh concern stamped
  })

  it('hit on CHANGED content does not carry over — fresh mechanical concern', async () => {
    const d2 = mkdtempSync(join(tmpdir(), 'l05ph3-'))
    const prior = [
      { name: 'pkg', version: '0.9.0', verdict: 'concern', at: '2026-01-01T00:00:00Z', source: 'ai', l05BlockHash: 'a'.repeat(64) },
      { name: 'pkg', version: '0.9.0', verdict: 'pass', at: '2026-01-02T00:00:00Z', source: 'ai-look' },
    ]
    const lines = await runDiagnose(d2, prior)
    expect(lines[0]!.verdict).toBe('concern')   // different bytes → fresh judgment required
    expect(lines[0]!.l05BlockHash).toBeTruthy()
  })
})
