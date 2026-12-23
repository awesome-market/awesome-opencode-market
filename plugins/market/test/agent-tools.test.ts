/**
 * Agent-tool surface tests — market_search / market_install / resolution /
 * trust assembly. Design matrix: docs/AI-INSTALL-CHAIN.md §10.
 * Execution seams are injected — no child process ever spawns here.
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { resolveEntry, pinPresent, pinnedSpecFor, trustOf, candidateOf, searchPool, DESC_CAP } from '../src/tools-shared.ts'
import { createSearchTool } from '../src/tools-search.ts'
import { createInstallTool } from '../src/tools-install.ts'
import { setLangMode, type MarketEntry, type MarketIndex } from '../src/catalog.ts'

setLangMode('en')
process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), 'ocm-xdg-tools-'))

const mk = (name: string, over: Partial<MarketEntry> = {}): MarketEntry => ({
  name, slug: name, type: 'plugin', category: [],
  latestVersion: '1.2.3',
  capabilities: { scannedAt: 't', findings: [], redFlags: [] },
  verification: { status: 'verified' },
  contains: ['plugin'],
  approval: 'approved',
  ...over,
})
const idx = (plugins: MarketEntry[]): MarketIndex => ({ version: '1', generatedAt: 't', categories: {}, removed: [], plugins }) as unknown as MarketIndex

// ---------------------------------------------------------------------------
// resolution matrix (design §6.2)
// ---------------------------------------------------------------------------
describe('resolveEntry', () => {
  const entries = [
    mk('@adeerkhan/vitruvius'),
    mk('adeerkhan/vitruvius', { source: { kind: 'github', repo: 'adeerkhan/vitruvius', version: 'a'.repeat(40) }, latestVersion: null }),
    mk('opencode-loop-recover'),
    mk('@other/loop-recover'),
    mk('@another/loop-recover'),
    mk('uniq-tool'),
  ]

  it('exact npm full name hits', () => {
    const r = resolveEntry(entries, '@adeerkhan/vitruvius')
    expect(r.kind).toBe('hit')
    expect((r as { entry: MarketEntry }).entry.name).toBe('@adeerkhan/vitruvius')
  })

  it('exact github owner/repo is case-insensitive', () => {
    const r = resolveEntry(entries, 'Adeerkhan/Vitruvius')
    expect(r.kind).toBe('hit')
    expect((r as { entry: MarketEntry }).entry.name).toBe('adeerkhan/vitruvius')
  })

  it('exact unscoped npm name hits before bare-basename logic', () => {
    const r = resolveEntry(entries, 'opencode-loop-recover')
    expect(r.kind).toBe('hit')
  })

  it('bare basename unique hit resolves', () => {
    const r = resolveEntry(entries, 'uniq-tool')
    expect(r.kind).toBe('hit')
  })

  it('bare basename twin collision goes ambiguous — never guessed', () => {
    const r = resolveEntry(entries, 'vitruvius')
    expect(r.kind).toBe('ambiguous')
    expect((r as { matches: MarketEntry[] }).matches).toHaveLength(2)
  })

  it('bare basename cross-author collision goes ambiguous', () => {
    const r = resolveEntry(entries, 'loop-recover')
    expect(r.kind).toBe('ambiguous')
    expect((r as { matches: MarketEntry[] }).matches.map(e => e.name).sort())
      .toEqual(['@another/loop-recover', '@other/loop-recover'])
  })

  it('zero hits is a miss', () => {
    expect(resolveEntry(entries, 'nonexistent').kind).toBe('miss')
  })

  it('slashed query that misses does NOT fuzzy-match across owners', () => {
    // somebody/missing is a full-name attempt — fuzzy basename matching
    // would be guessing at bytes from the wrong author
    expect(resolveEntry(entries, 'somebody/vitruvius').kind).toBe('miss')
  })

  it('alias resolves to the canonical entry', () => {
    const withAlias = [mk('@real/canonical', { aliases: ['oldname'] }), mk('other')]
    const r = resolveEntry(withAlias, 'oldname')
    expect(r.kind).toBe('hit')
    expect((r as { entry: MarketEntry }).entry.name).toBe('@real/canonical')
  })

  it('alias collision across entries is ambiguous, not first-wins', () => {
    const both = [mk('@a/x', { aliases: ['shared'] }), mk('@b/y', { aliases: ['shared'] })]
    expect(resolveEntry(both, 'shared').kind).toBe('ambiguous')
  })
})

// ---------------------------------------------------------------------------
// pin gate (design §6.4 audit correction — pinSpec bare-name fallback must
// never be reached)
// ---------------------------------------------------------------------------
describe('pin gate', () => {
  it('npm with latestVersion passes and pins name@version', () => {
    const e = mk('@x/y', { latestVersion: '2.0.1' })
    expect(pinPresent(e)).toBe(true)
    expect(pinnedSpecFor(e)).toBe('@x/y@2.0.1')
  })

  it('npm MISSING latestVersion fails the gate — no bare-name fallback', () => {
    const e = mk('@x/y', { latestVersion: null })
    expect(pinPresent(e)).toBe(false)
    expect(() => pinnedSpecFor(e)).toThrow(/no reviewed pin/)
  })

  it('github with full sha passes and pins owner/repo#sha', () => {
    const sha = 'b'.repeat(40)
    const e = mk('o/r', { source: { kind: 'github', repo: 'o/r', version: sha }, latestVersion: null })
    expect(pinPresent(e)).toBe(true)
    expect(pinnedSpecFor(e)).toBe(`o/r#${sha}`)
  })

  it('github missing sha fails closed — floating HEAD is never installed', () => {
    const e = mk('o/r', { source: { kind: 'github', repo: 'o/r' }, latestVersion: null })
    expect(pinPresent(e)).toBe(false)
    expect(() => pinnedSpecFor(e)).toThrow()
  })

  it('github malformed sha fails closed', () => {
    const e = mk('o/r', { source: { kind: 'github', repo: 'o/r', version: 'main' }, latestVersion: null })
    expect(pinPresent(e)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// trust assembly (design §5.3 — the tiered wording is the product)
// ---------------------------------------------------------------------------
describe('trustOf', () => {
  it('verified full-measurement says tested installable', () => {
    expect(trustOf(mk('x')).notes[0]).toMatch(/tested installable/)
  })

  it('verified at STRUCTURE level must not borrow the stronger claim', () => {
    const e = mk('x', { verification: { status: 'verified', level: 'structure' } })
    expect(trustOf(e).notes[0]).toMatch(/structure checked — not installed or run/)
    expect(trustOf(e).notes[0]).not.toMatch(/tested installable/)
  })

  it('unverified / skipped / failed each carry their canonical wording', () => {
    expect(trustOf(mk('x', { verification: { status: 'unverified' } })).notes[0]).toMatch(/not verified yet/)
    expect(trustOf(mk('x', { verification: { status: 'skipped' } })).notes[0]).toMatch(/red flags present, verification not run/)
    expect(trustOf(mk('x', { verification: { status: 'failed' } })).notes[0]).toMatch(/FAILED/)
  })

  it('missing scan always appends the not-scanned honesty note', () => {
    const e = mk('x', { capabilities: { scannedAt: null, findings: [], redFlags: [] } })
    expect(trustOf(e).notes.join(';')).toMatch(/not scanned — this does not mean safe/)
  })

  it('red flags are counted into the notes', () => {
    const e = mk('x', { capabilities: { scannedAt: 't', findings: [], redFlags: ['a', 'b'] } })
    expect(trustOf(e).redFlagCount).toBe(2)
    expect(trustOf(e).notes.join(';')).toMatch(/2 high-risk signal/)
  })

  it('no-pin entries are not installableNow and say why', () => {
    const e = mk('x', { latestVersion: null })
    const t = trustOf(e)
    expect(t.installableNow).toBe(false)
    expect(t.notes.join(';')).toMatch(/not installable right now/)
  })
})

describe('candidateOf', () => {
  it('truncates descriptions at the injection bound', () => {
    const long = 'x'.repeat(DESC_CAP + 200)
    const c = candidateOf(mk('x', { description: { en: long } }))
    expect((c.description.en ?? '').length).toBeLessThanOrEqual(DESC_CAP)
  })

  it('maps real schema fields (sourceKind/metrics)', () => {
    const c = candidateOf(mk('o/r', {
      source: { kind: 'github', repo: 'o/r', version: 'a'.repeat(40) },
      metrics: { stars: 42, npmDownloads30d: 100, downloadsMonth: 100, starsDelta30d: 1 },
    }))
    expect(c.sourceKind).toBe('github')
    expect(c.stars).toBe(42)
  })
})

// ---------------------------------------------------------------------------
// market_search behavior
// ---------------------------------------------------------------------------
describe('market_search', () => {
  const load = (plugins: MarketEntry[]) => async () => idx(plugins)

  it('returns candidates with trust metadata for a matching query', async () => {
    const tool = createSearchTool({ loadIndex: load([mk('token-watch', { description: { en: 'token usage monitor' } })]) })
    const r = await tool.execute({ query: 'token' })
    expect(r.output.candidates).toHaveLength(1)
    expect(r.output.candidates[0].verifyStatus).toBe('verified')
    expect(r.output.candidates[0].note).toMatch(/tested installable/)
  })

  it('pending entries never appear — unreviewed bytes are not recommended', async () => {
    const tool = createSearchTool({ loadIndex: load([mk('held-pkg', { approval: 'pending', description: { en: 'token' } })]) })
    const r = await tool.execute({ query: 'token' })
    expect(r.output.candidates).toHaveLength(0)
  })

  it('deprecated entries are excluded from recommendations', async () => {
    const tool = createSearchTool({ loadIndex: load([mk('old-pkg', { deprecated: true, description: { en: 'token' } })]) })
    const r = await tool.execute({ query: 'token' })
    expect(r.output.candidates).toHaveLength(0)
  })

  it('red-flagged candidates sink below clean ones but stay visible with counts', async () => {
    const tool = createSearchTool({ loadIndex: load([
      mk('flagged', { description: { en: 'token x' }, capabilities: { scannedAt: 't', findings: [], redFlags: ['net'] } }),
      mk('clean', { description: { en: 'token y' }, verification: { status: 'unverified' } }),
    ]) })
    const r = await tool.execute({ query: 'token' })
    expect(r.output.candidates.map((c: { name: string }) => c.name)).toEqual(['clean', 'flagged'])
    expect(r.output.candidates[1].redFlagCount).toBe(1)
  })

  it('catalog unreachable is NOT an empty result — distinct error surface', async () => {
    const tool = createSearchTool({ loadIndex: async () => { throw new Error('ECONNREFUSED') } })
    const r = await tool.execute({ query: 'x' })
    expect(r.output.error).toBe('catalog-unreachable')
    expect(r.output.totalMatches).toBe(-1)
    expect(r.content).toMatch(/do NOT report this as "no matching entries"/)
  })

  it('empty catalog is not a zero-match either', async () => {
    const tool = createSearchTool({ loadIndex: async () => idx([]) })
    const r = await tool.execute({ query: 'x' })
    expect(r.output.error).toBe('catalog-empty')
  })

  it('zero matches is an honest empty candidate list with rephrase guidance', async () => {
    const tool = createSearchTool({ loadIndex: load([mk('token-watch', { description: { en: 'x' } })]) })
    const r = await tool.execute({ query: 'zzzznothing' })
    expect(r.output.candidates).toEqual([])
    expect(r.output.totalMatches).toBe(0)
    expect(r.content).toMatch(/rephrase/)
    expect(r.content).toMatch(/do NOT invent/)
  })

  it('limit caps at 10 and defaults to 5', async () => {
    const many = Array.from({ length: 12 }, (_, i) => mk(`pkg${i}`, { description: { en: 'commonword' } }))
    const tool = createSearchTool({ loadIndex: load(many) })
    const r5 = await tool.execute({ query: 'commonword' })
    expect(r5.output.candidates).toHaveLength(5)
    expect(r5.output.totalMatches).toBe(12)
    const r99 = await tool.execute({ query: 'commonword', limit: 99 })
    expect(r99.output.candidates).toHaveLength(10)
  })

  it('kind filter restricts to skills', async () => {
    const tool = createSearchTool({ loadIndex: load([
      mk('plug', { description: { en: 'w' } }),
      mk('skl', { type: 'skill', contains: ['skill'], description: { en: 'w' } }),
    ]) })
    const r = await tool.execute({ query: 'w', kind: 'skill' })
    expect(r.output.candidates.map((c: { name: string }) => c.name)).toEqual(['skl'])
  })
})

// ---------------------------------------------------------------------------
// market_install behavior — the four-state contract + adversarial rules
// ---------------------------------------------------------------------------
describe('market_install', () => {
  const ghSha = 'c'.repeat(40)
  const goodEntry = mk('@x/tool', { description: { en: 'd' } })
  const mkDeps = (plugins: MarketEntry[], over: Record<string, unknown> = {}) => ({
    loadIndex: async () => idx(plugins),
    execPlugin: async () => ({ ok: true, detail: 'installed' }),
    execSkill: async () => ({ ok: true, detail: 'skill installed' }),
    ...over,
  }) as Parameters<typeof createInstallTool>[0]

  it('miss → rejected with market_search guidance', async () => {
    const tool = createInstallTool(mkDeps([goodEntry]))
    const r = await tool.execute({ name: 'nope' })
    expect(r.output.status).toBe('rejected')
    expect(r.output.reason).toMatch(/market_search/)
  })

  it('bare-name multi-hit → ambiguous, never a guess', async () => {
    const entries = [
      mk('@a/vitruvius'),
      mk('a/vitruvius', { source: { kind: 'github', repo: 'a/vitruvius', version: ghSha }, latestVersion: null }),
    ]
    const tool = createInstallTool(mkDeps(entries))
    const r = await tool.execute({ name: 'vitruvius' })
    expect(r.output.status).toBe('ambiguous')
    expect(r.output.candidates).toHaveLength(2)
    expect(r.output.hint).toMatch(/same project|different works/)
  })

  it('no confirm → plan preview, and NOTHING executes', async () => {
    let ran = false
    const tool = createInstallTool(mkDeps([goodEntry], {
      execPlugin: async () => { ran = true; return { ok: true, detail: 'x' } },
    }))
    const r = await tool.execute({ name: '@x/tool' })
    expect(r.output.status).toBe('plan')
    expect(r.output.spec).toBe('@x/tool@1.2.3')
    expect(r.output.instruction).toMatch(/explicit approval/)
    expect(ran).toBe(false)
  })

  it('confirm:true executes and returns the activation note', async () => {
    let ranWith = ''
    const tool = createInstallTool(mkDeps([goodEntry], {
      execPlugin: async (_e: unknown, spec: string) => { ranWith = spec; return { ok: true, detail: 'installed' } },
    }))
    const r = await tool.execute({ name: '@x/tool', confirm: true }, { sessionID: 'ses_t' })
    expect(ranWith).toBe('@x/tool@1.2.3')
    expect(r.output.status).toBe('installed')
    expect(r.output.activationNote).toMatch(/[Rr]estart/)
  })

  it('permission assert fires with the pinned spec as resource before execution', async () => {
    const calls: { action: string; resources: string[] }[] = []
    const order: string[] = []
    const tool = createInstallTool(mkDeps([goodEntry], {
      assertPermission: async (i: { action: string; resources: string[] }) => { calls.push(i); order.push('assert') },
      execPlugin: async () => { order.push('exec'); return { ok: true, detail: 'x' } },
    }))
    await tool.execute({ name: '@x/tool', confirm: true }, { sessionID: 'ses_t' })
    expect(calls).toEqual([{ sessionID: 'ses_t', action: 'market_install', resources: ['@x/tool@1.2.3'] }])
    expect(order).toEqual(['assert', 'exec'])
  })

  it('pending entries are rejected — under-review bytes never install', async () => {
    const tool = createInstallTool(mkDeps([mk('@x/held', { approval: 'pending' })]))
    const r = await tool.execute({ name: '@x/held', confirm: true }, { sessionID: 's' })
    expect(r.output.status).toBe('rejected')
    expect(r.output.reason).toMatch(/under review/)
  })

  it('no-pin entries are rejected even with confirm — floating bytes never', async () => {
    let ran = false
    const tool = createInstallTool(mkDeps([mk('@x/nopin', { latestVersion: null })], {
      execPlugin: async () => { ran = true; return { ok: true, detail: 'x' } },
    }))
    const r = await tool.execute({ name: '@x/nopin', confirm: true }, { sessionID: 's' })
    expect(r.output.status).toBe('rejected')
    // installPlan's payload gate keys off the same pin presence, so the
    // honest rejection surfaces there first — either way nothing executes
    expect(r.output.reason).toMatch(/no installable payload|no reviewed pin/)
    expect(ran).toBe(false)
  })

  it('deprecated entries reject with replacement guidance', async () => {
    const tool = createInstallTool(mkDeps([mk('@x/old', { deprecated: true, replacement: '@x/new' })]))
    const r = await tool.execute({ name: '@x/old', confirm: true }, { sessionID: 's' })
    expect(r.output.status).toBe('rejected')
    expect(r.output.reason).toMatch(/@x\/new/)
  })

  it('dual payload partial failure reports per half — never averaged', async () => {
    const dual = mk('@x/dual', { contains: ['plugin', 'skill'] })
    const tool = createInstallTool(mkDeps([dual], {
      execPlugin: async () => ({ ok: true, detail: 'installed' }),
      execSkill: async () => ({ ok: false, detail: 'integrity mismatch' }),
    }))
    const r = await tool.execute({ name: '@x/dual', confirm: true }, { sessionID: 's' })
    expect(r.output.status).toBe('partial')
    expect(r.output.results?.plugin.ok).toBe(true)
    expect(r.output.results?.skill.ok).toBe(false)
    expect(r.output.reason).toMatch(/integrity mismatch/)
  })

  it('skill-only entries route to the skill half with no plugin spec', async () => {
    let skillRan = false
    const skillEntry = mk('skiller', {
      type: 'skill', contains: ['skill'],
      source: { kind: 'github', repo: 'o/skiller', version: ghSha }, latestVersion: null,
    })
    const tool = createInstallTool(mkDeps([skillEntry], {
      execSkill: async () => { skillRan = true; return { ok: true, detail: 'skill installed' } },
    }))
    const r = await tool.execute({ name: 'skiller', confirm: true }, { sessionID: 's' })
    expect(skillRan).toBe(true)
    expect(r.output.status).toBe('installed')
  })

  it('catalog outage rejects honestly instead of guessing a spec', async () => {
    const tool = createInstallTool({
      loadIndex: async () => { throw new Error('offline') },
    })
    const r = await tool.execute({ name: '@x/tool', confirm: true }, { sessionID: 's' })
    expect(r.output.status).toBe('rejected')
    expect(r.output.reason).toMatch(/catalog unreachable/)
  })
})

// ---------------------------------------------------------------------------
// searchPool — trust-first ordering (design §5.2 deliberate difference)
// ---------------------------------------------------------------------------
describe('searchPool ordering', () => {
  it('verified outranks unverified even when the unverified name matches better', () => {
    const entries = [
      mk('token', { verification: { status: 'unverified' } }),                       // exact name match
      mk('token-helper-plus', { verification: { status: 'verified' } }),             // weaker match, verified
    ]
    const pool = searchPool(idx(entries), 'token')
    expect(pool[0].verification?.status).toBe('verified')
  })
})
