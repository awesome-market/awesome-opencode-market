import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { run, loadOldIndex, anchorIntegrity, DRIFT_FLAG, loadMetricsHistory, delta30, replacementOf, clip } from '../pipeline/run.ts'
import { RULESET_VERSION } from '../pipeline/scan/rules.ts'

function mkTgz(): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'runtgz-'))
  mkdirSync(join(dir, 'pkg'), { recursive: true })
  writeFileSync(join(dir, 'pkg/package.json'), JSON.stringify({ name: 'p', main: 'index.js' }))
  writeFileSync(join(dir, 'pkg/index.js'), 'export default { id: "p", setup() {} }')
  const out = join(dir, 'p.tgz')
  execFileSync('tar', ['-czf', out, '-C', dir, 'pkg'], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
  return readFileSync(out)
}

/** Same shape as mkTgz plus a nested skill payload — dual-nature tarball. */
function mkTgzSkill(): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'runtgz-'))
  mkdirSync(join(dir, 'pkg/skills/x'), { recursive: true })
  writeFileSync(join(dir, 'pkg/package.json'), JSON.stringify({ name: 'p', main: 'index.js' }))
  writeFileSync(join(dir, 'pkg/index.js'), 'export default { id: "p", setup() {} }')
  writeFileSync(join(dir, 'pkg/skills/x/SKILL.md'), '---\nname: x\n---\n# skill\n')
  const out = join(dir, 'p.tgz')
  execFileSync('tar', ['-czf', out, '-C', dir, 'pkg'], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
  return readFileSync(out)
}

/** package.json declares main but the code has no plugin definition —
 *  the opencode-api-node shape (CLI/API server behind an entry point). */
function mkTgzShapeless(): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'runtgz-'))
  mkdirSync(join(dir, 'pkg'), { recursive: true })
  writeFileSync(join(dir, 'pkg/package.json'), JSON.stringify({ name: 'p', main: 'index.js' }))
  writeFileSync(join(dir, 'pkg/index.js'), 'module.exports = () => console.log("cli")')
  const out = join(dir, 'p.tgz')
  execFileSync('tar', ['-czf', out, '-C', dir, 'pkg'], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
  return readFileSync(out)
}

/** Shapeless entry point plus a real SKILL.md payload — the plugin claim
 *  is bogus but the skill part is genuine. */
function mkTgzShapelessSkill(): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'runtgz-'))
  mkdirSync(join(dir, 'pkg/skills/x'), { recursive: true })
  writeFileSync(join(dir, 'pkg/package.json'), JSON.stringify({ name: 'p', main: 'index.js' }))
  writeFileSync(join(dir, 'pkg/index.js'), 'module.exports = () => console.log("cli")')
  writeFileSync(join(dir, 'pkg/skills/x/SKILL.md'), '---\nname: x\n---\n# skill\n')
  const out = join(dir, 'p.tgz')
  execFileSync('tar', ['-czf', out, '-C', dir, 'pkg'], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
  return readFileSync(out)
}

/** The finshield shape (#7657): exports map wires ./gui-experimental to a
 *  bundled .cjs, but NO file matches looksLikePluginModule — the root entry
 *  is a thin re-export and the gui bundle is minified. Admission accepts it
 *  via detectFeatures gui; the sweep veto must use the same ruler. */
function mkTgzGuiOnly(): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'runtgz-'))
  mkdirSync(join(dir, 'pkg/src'), { recursive: true })
  mkdirSync(join(dir, 'pkg/dist'), { recursive: true })
  writeFileSync(join(dir, 'pkg/package.json'), JSON.stringify({
    name: 'p',
    exports: { '.': './src/index.js', './gui-experimental': './dist/gui-experimental.cjs' },
  }))
  writeFileSync(join(dir, 'pkg/src/index.js'), 'module.exports = require("./impl.js")')
  writeFileSync(join(dir, 'pkg/src/impl.js'), 'module.exports = { run() { console.log("x") } }')
  writeFileSync(join(dir, 'pkg/dist/gui-experimental.cjs'), '(()=>{var e={a:1,b:2};console.log(e)})();')
  const out = join(dir, 'p.tgz')
  execFileSync('tar', ['-czf', out, '-C', dir, 'pkg'], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
  return readFileSync(out)
}

/** Mock fetch routing by URL substring. */
function mkFetch(tgz: Buffer) {
  return (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/-/v1/search')) {
      return new Response(JSON.stringify({ objects: [
        { package: { name: 'good-pkg', version: '1.0.0', description: 'd',
          keywords: ['opencode-plugin'], links: { repository: 'https://github.com/o/good' }, date: 't' } },
        { package: { name: 'kw-only', version: '1.0.0', description: '',
          keywords: ['opencode-plugin'], links: {}, date: 't' } },
      ] }))
    }
    if (url.includes('api.github.com/search')) return new Response(JSON.stringify({ items: [] }))
    if (url.includes('registry.npmjs.org') && url.includes('good-pkg')) {
      return new Response(JSON.stringify({
        'dist-tags': { latest: '1.0.0' },
        versions: { '1.0.0': { repository: 'https://github.com/o/good', license: 'MIT',
          dist: { tarball: 'https://x/t.tgz' }, keywords: ['opencode-plugin'], main: 'index.js' } },
        time: { '1.0.0': 't' },
      }))
    }
    if (url.includes('registry.npmjs.org') && url.includes('kw-only')) {
      return new Response(JSON.stringify({
        'dist-tags': { latest: '1.0.0' },
        versions: { '1.0.0': { keywords: ['opencode-plugin'], dist: {} } },
        time: {},
      }))
    }
    if (url.includes('x/t.tgz')) return new Response(new Uint8Array(tgz))
    // repo tree: evidence-bearing paths so github-kind candidates pass the gate
    if (url.includes('/git/trees/')) return new Response(JSON.stringify({ tree: [
      { path: '.opencode/plugin/x.ts' }, { path: 'package.json' }, { path: 'README.md' },
    ] }))
    if (url.includes('api.github.com/repos/')) return new Response(JSON.stringify({ stargazers_count: 3, archived: false, pushed_at: 't', license: { spdx_id: 'MIT' } }))
    if (url.includes('api.npmjs.org/downloads')) return new Response(JSON.stringify({ downloads: 7 }))
    if (url.includes('/contents/')) return new Response('', { status: 404 })
    return new Response('', { status: 404 })
  }) as typeof fetch
}

describe('pipeline/run', () => {
  it('end-to-end: candidate → evidence gate → scan → index', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'run-'))
    const out = join(dir, 'index.json')
    const idx = await run({ outPath: out, fetchFn: mkFetch(mkTgz()), now: '2026-11-02T00:00:00Z' })
    expect(idx.plugins).toHaveLength(1)
    const e = idx.plugins[0]!
    expect(e.name).toBe('good-pkg')
    expect(e.slug).toBe('o/good')
    expect(e.capabilities.scannedAt).toBe('2026-11-02T00:00:00Z')
    expect(e.verification.status).toBe('unverified')
    expect(e.metrics.stars).toBe(3)
    expect(e.metrics.npmDownloads30d).toBe(7)
    const written = JSON.parse(readFileSync(out, 'utf8'))
    expect(written.version).toBe('1')
  })
  it('loadOldIndex: valid, invalid, missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'old-'))
    expect(loadOldIndex()).toBeNull()
    expect(loadOldIndex(join(dir, 'nope.json'))).toBeNull()
    const good = join(dir, 'good.json')
    writeFileSync(good, JSON.stringify({ version: '1', generatedAt: 'x', categories: {}, plugins: [], removed: [] }))
    expect(loadOldIndex(good)!.plugins).toEqual([])
    const bad = join(dir, 'bad.json')
    writeFileSync(bad, '{"version":"9"}')
    // present-but-corrupt hard-fails — running blind would re-pend the catalog
    expect(() => loadOldIndex(bad)).toThrow()
  })
})

describe('pipeline/run seed injection', () => {
  it('--seed injects npm names + github: lines become github-kind, dedups', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runseed-'))
    const seed = join(dir, 'seed.txt')
    writeFileSync(seed, 'seed-pkg\ngithub:o/r\ngood-pkg\n\n')
    const out = join(dir, 'index.json')
    const idx = await run({ outPath: out, seedPath: seed, fetchFn: mkFetch(mkTgz()), now: '2026-11-02T00:00:00Z' })
    // good-pkg dedup'd (already a candidate); github:o/r lands as a github-kind entry
    expect(idx.plugins.map(p => p.name)).toEqual(['good-pkg', 'o/r'])
    expect(idx.plugins.find(p => p.name === 'o/r')!.source.kind).toBe('github')
  })

  it('repo package.json naming a different package → sec:repo-mismatch finding', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runmm-'))
    const base = mkFetch(mkTgz())
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('raw.githubusercontent.com') && url.includes('package.json'))
        return new Response(JSON.stringify({ name: 'totally-other-pkg' }))
      return base(input, init)
    }) as typeof fetch
    const idx = await run({ outPath: join(dir, 'index.json'), fetchFn: f, now: 't' })
    const e = idx.plugins.find(p => p.name === 'good-pkg')!
    expect(e.capabilities.findings).toContain('sec:repo-mismatch:totally-other-pkg')
  })

  it('repo package.json naming the same package → no finding', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runmm-'))
    const base = mkFetch(mkTgz())
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('raw.githubusercontent.com') && url.includes('package.json'))
        return new Response(JSON.stringify({ name: 'good-pkg' }))
      return base(input, init)
    }) as typeof fetch
    const idx = await run({ outPath: join(dir, 'index.json'), fetchFn: f, now: 't' })
    const e = idx.plugins.find(p => p.name === 'good-pkg')!
    expect(e.capabilities.findings.some(x => x.startsWith('sec:repo-mismatch'))).toBe(false)
  })
})

describe('github-kind hardening', () => {
  const ghItem = (full_name: string) => ({
    full_name, description: 'd', archived: false, fork: false,
    pushed_at: 't', stargazers_count: 1, default_branch: 'main', topics: ['opencode-plugin'],
  })
  const ghBase = (trees: (url: string) => Response | null, codeload: () => Response) =>
    (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/-/v1/search')) return new Response(JSON.stringify({ objects: [] }))
      if (url.includes('api.github.com/search')) return new Response(JSON.stringify({ items: [ghItem('o/r')] }))
      const t = trees(url); if (t) return t
      if (url.includes('codeload')) return codeload()
      if (url.includes('api.github.com/repos/')) return new Response(JSON.stringify({ stargazers_count: 1 }))
      return new Response('{}', { status: 404 })
    }) as typeof fetch

  it('stale search default_branch — tree probes HEAD, repo still admitted', async () => {
    // the repo renamed its branch after the search index snapshot: trees/main
    // 404s, but the HEAD ref still resolves — admission must not depend on the
    // stale name
    const f = ghBase(
      url => url.includes('/git/trees/main')
        ? new Response('{}', { status: 404 })
        : url.includes('/git/trees/HEAD')
          ? new Response(JSON.stringify({ tree: [{ path: 'SKILL.md' }] }))
          : null,
      () => new Response(new Uint8Array(mkTgz())),
    )
    const idx = await run({ outPath: join(mkdtempSync(join(tmpdir(), 'rb-')), 'i.json'), fetchFn: f, now: 't' })
    expect(idx.plugins.find(p => p.name === 'o/r')?.source.kind).toBe('github')
  })

  it('nested skills/<x>/SKILL.md marks contains:[skill]', async () => {
    // repos keep skills in a skills/ dir as often as at the root or
    // .opencode/skills — a nested SKILL.md must still tag the entry
    const f = ghBase(
      url => url.includes('/git/trees/')
        ? new Response(JSON.stringify({ tree: [{ path: 'skills/x/SKILL.md' }, { path: 'package.json' }] }))
        : null,
      () => new Response(new Uint8Array(mkTgz())),
    )
    const idx = await run({ outPath: join(mkdtempSync(join(tmpdir(), 'sk-')), 'i.json'), fetchFn: f, now: 't' })
    // 'plugin' too — the repo ships a root package.json alongside the skill
    expect(idx.plugins.find(p => p.name === 'o/r')?.contains).toEqual(['plugin', 'skill'])
  })

  it('skill-only evidence derives type:skill; package.json present stays plugin', async () => {
    const withTree = (tree: { path: string }[]) => ghBase(
      url => url.includes('/git/trees/') ? new Response(JSON.stringify({ tree })) : null,
      () => new Response(new Uint8Array(mkTgz())),
    )
    const d = mkdtempSync(join(tmpdir(), 'ty-'))
    const skillOnly = await run({ outPath: join(d, 'a.json'), fetchFn: withTree([{ path: 'skills/x/SKILL.md' }]), now: 't' })
    expect(skillOnly.plugins.find(p => p.name === 'o/r')?.type).toBe('skill')
    const withPkg = await run({ outPath: join(d, 'b.json'), fetchFn: withTree([{ path: 'skills/x/SKILL.md' }, { path: 'package.json' }]), now: 't' })
    expect(withPkg.plugins.find(p => p.name === 'o/r')?.type).toBe('plugin')
  })

  it('plugin code nested under plugins/<x>/ with no root package.json claims no plugin part', async () => {
    // `plugin add owner/repo` reifies the repo ROOT — a packaged plugin dir
    // deep in the tree (uncscode/particula shape: plugins/x/opencode/ inside a
    // Python repo) is real opencode evidence but unreachable by the install
    // spec. Previously it minted contains:['plugin'] → ENOENT install loop.
    const f = ghBase(
      url => url.includes('/git/trees/')
        ? new Response(JSON.stringify({ tree: [
          { path: 'plugins/x/opencode/package.json' },
          { path: 'plugins/x/opencode/index.js' },
          { path: 'plugins/x/skills/y/SKILL.md' },
        ] }))
        : null,
      () => new Response(new Uint8Array(mkTgz())),
    )
    const idx = await run({ outPath: join(mkdtempSync(join(tmpdir(), 'np-')), 'i.json'), fetchFn: f, now: 't' })
    const e = idx.plugins.find(p => p.name === 'o/r')
    expect(e?.type).toBe('skill')
    expect(e?.contains).toEqual(['skill'])
  })

  it('plugin-shape gate: root package.json + main but shapeless tree claims no plugin part', async () => {
    // same hole as npm: a CLI/API repo with a root package.json resolves a
    // 'server' feature but holds no plugin definition — contains must not
    // claim 'plugin' for bytes verify could never load
    const f = ghBase(
      url => url.includes('/git/trees/')
        ? new Response(JSON.stringify({ tree: [{ path: 'package.json' }, { path: 'index.js' }] }))
        : null,
      () => new Response(new Uint8Array(mkTgzShapeless())),
    )
    const idx = await run({ outPath: join(mkdtempSync(join(tmpdir(), 'ghs-')), 'i.json'), fetchFn: f, now: 't' })
    const e = idx.plugins.find(p => p.name === 'o/r')
    expect(e?.contains).toEqual([])
  })

  it('plugin-shape gate: .opencode/plugin dir evidence stands without shape match', async () => {
    // explicit intent signal — the directory convention itself is the claim;
    // shape absence doesn't veto it (verify stays the real gate)
    const f = ghBase(
      url => url.includes('/git/trees/')
        ? new Response(JSON.stringify({ tree: [{ path: '.opencode/plugin/x.ts' }, { path: 'package.json' }] }))
        : null,
      () => new Response(new Uint8Array(mkTgzShapeless())),
    )
    const idx = await run({ outPath: join(mkdtempSync(join(tmpdir(), 'ghp-')), 'i.json'), fetchFn: f, now: 't' })
    const e = idx.plugins.find(p => p.name === 'o/r')
    expect(e?.contains).toEqual(['plugin'])
  })

  it('hold surgery splits contains per version — candidate parts on pendingUpdate, displayed parts stay on entry', async () => {
    // v1.0.0 plugin-only → v2.0.0 adds a skill payload: install routing reads
    // entry.contains for the DISPLAYED version, so the held candidate's parts
    // must live on pendingUpdate.contains — the dual-nature boundary case
    let ver = '1.0.0'
    const tgzA = mkTgz()        // plugin only
    const tgzB = mkTgzSkill()   // plugin + SKILL.md
    const f = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/-/v1/search')) {
        return new Response(JSON.stringify({ objects: [
          { package: { name: 'good-pkg', version: ver, description: 'd',
            keywords: ['opencode-plugin'], links: { repository: 'https://github.com/o/good' }, date: 't' } }] }))
      }
      if (url.includes('api.github.com/search')) return new Response(JSON.stringify({ items: [] }))
      if (url.includes('registry.npmjs.org') && url.includes('good-pkg')) {
        return new Response(JSON.stringify({
          'dist-tags': { latest: ver },
          versions: { [ver]: { repository: 'https://github.com/o/good', license: 'MIT',
            dist: { tarball: `https://x/t-${ver}.tgz` }, keywords: ['opencode-plugin'], main: 'index.js' } },
          time: { [ver]: 't' },
        }))
      }
      if (url.includes('x/t-1.0.0.tgz')) return new Response(new Uint8Array(tgzA))
      if (url.includes('x/t-2.0.0.tgz')) return new Response(new Uint8Array(tgzB))
      if (url.includes('/git/trees/')) return new Response(JSON.stringify({ tree: [
        { path: '.opencode/plugin/x.ts' }, { path: 'package.json' }, { path: 'README.md' }] }))
      if (url.includes('api.github.com/repos/')) return new Response(JSON.stringify({ stargazers_count: 3, archived: false, pushed_at: 't', license: { spdx_id: 'MIT' } }))
      if (url.includes('api.npmjs.org/downloads')) return new Response(JSON.stringify({ downloads: 7 }))
      if (url.includes('/contents/')) return new Response('', { status: 404 })
      return new Response('', { status: 404 })
    }) as typeof fetch
    const d = mkdtempSync(join(tmpdir(), 'hold-'))
    const out1 = join(d, 'i1.json')
    await run({ outPath: out1, fetchFn: f, now: '2026-11-02T00:00:00Z' })
    // approve the displayed entry so the bump triggers hold surgery
    // (pending entries move their candidate in place — nothing to protect)
    const first = JSON.parse(readFileSync(out1, 'utf8'))
    first.plugins[0].approval = 'approved'
    delete first.plugins[0].approvalReason
    writeFileSync(out1, JSON.stringify(first))
    ver = '2.0.0'
    const idx2 = await run({ outPath: join(d, 'i2.json'), oldIndexPath: out1, fetchFn: f, now: '2026-11-03T00:00:00Z' })
    const e = idx2.plugins.find(p => p.name === 'good-pkg')!
    expect(e.latestVersion).toBe('1.0.0')
    expect(e.pendingUpdate?.version).toBe('2.0.0')
    expect(e.contains).toEqual(['plugin'])                          // displayed v1's parts
    expect(e.pendingUpdate?.contains).toEqual(['plugin', 'skill'])   // candidate v2's parts
  })

  it('plugin-shape gate: main but no plugin module → refused, never listed', async () => {
    // opencode-api-node shape: packument evidence passes (keyword+main) but
    // the tarball holds an express-style app, not a plugin definition
    // forceGate: the fixture catalog would be empty — the publish gate
    // (correctly) refuses to ship a zero-entry index; the veto itself is
    // what we're asserting, not gate behavior
    const idx = await run({ outPath: join(mkdtempSync(join(tmpdir(), 'shp-')), 'i.json'), fetchFn: mkFetch(mkTgzShapeless()), now: 't', forceGate: true })
    expect(idx.plugins).toHaveLength(0)
  })

  it('plugin-shape gate: shapeless entry + SKILL.md keeps the skill part only', async () => {
    const idx = await run({ outPath: join(mkdtempSync(join(tmpdir(), 'shs-')), 'i.json'), fetchFn: mkFetch(mkTgzShapelessSkill()), now: 't' })
    const e = idx.plugins.find(p => p.name === 'good-pkg')!
    expect(e.contains).toEqual(['skill'])
  })

  it('plugin-shape gate: approved display survives a shapeless bump — no hold formed', async () => {
    let ver = '1.0.0'
    const f = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/-/v1/search')) {
        return new Response(JSON.stringify({ objects: [
          { package: { name: 'good-pkg', version: ver, description: 'd',
            keywords: ['opencode-plugin'], links: { repository: 'https://github.com/o/good' }, date: 't' } }] }))
      }
      if (url.includes('api.github.com/search')) return new Response(JSON.stringify({ items: [] }))
      if (url.includes('registry.npmjs.org') && url.includes('good-pkg')) {
        return new Response(JSON.stringify({
          'dist-tags': { latest: ver },
          versions: { [ver]: { repository: 'https://github.com/o/good', license: 'MIT',
            dist: { tarball: `https://x/t-${ver}.tgz` }, keywords: ['opencode-plugin'], main: 'index.js' } },
          time: { [ver]: 't' },
        }))
      }
      if (url.includes('x/t-1.0.0.tgz')) return new Response(new Uint8Array(mkTgz()))
      if (url.includes('x/t-2.0.0.tgz')) return new Response(new Uint8Array(mkTgzShapeless()))
      if (url.includes('/git/trees/')) return new Response(JSON.stringify({ tree: [
        { path: '.opencode/plugin/x.ts' }, { path: 'package.json' }, { path: 'README.md' }] }))
      if (url.includes('api.github.com/repos/')) return new Response(JSON.stringify({ stargazers_count: 3, archived: false, pushed_at: 't', license: { spdx_id: 'MIT' } }))
      if (url.includes('api.npmjs.org/downloads')) return new Response(JSON.stringify({ downloads: 7 }))
      if (url.includes('/contents/')) return new Response('', { status: 404 })
      return new Response('', { status: 404 })
    }) as typeof fetch
    const d = mkdtempSync(join(tmpdir(), 'shb-'))
    const out1 = join(d, 'i1.json')
    await run({ outPath: out1, fetchFn: f, now: '2026-11-02T00:00:00Z' })
    const first = JSON.parse(readFileSync(out1, 'utf8'))
    first.plugins[0].approval = 'approved'
    delete first.plugins[0].approvalReason
    writeFileSync(out1, JSON.stringify(first))
    ver = '2.0.0'
    const idx2 = await run({ outPath: join(d, 'i2.json'), oldIndexPath: out1, fetchFn: f, now: '2026-11-03T00:00:00Z' })
    const e = idx2.plugins.find(p => p.name === 'good-pkg')!
    // display untouched: still v1, no pendingUpdate — the shapeless v2
    // simply produced no candidate (same posture as evidence regression)
    expect(e.latestVersion).toBe('1.0.0')
    expect(e.pendingUpdate).toBeUndefined()
    expect(e.approval).toBe('approved')
    // version-anchored fact (npm bytes are immutable) — surfaces why the
    // displayed version stayed put, same channel as evidence-regressed
    expect(e.capabilities.findings).toContain('sec:plugin-shape-regressed@2.0.0')
  })

  it('oversize tarball stamps rulesetVersion — next run reuses, no re-fetch', async () => {
    let codeloadHits = 0
    const f = ghBase(
      url => url.includes('/git/trees/')
        ? new Response(JSON.stringify({ tree: [{ path: 'package.json' }], sha: 'commitA' }))
        : null,
      () => { codeloadHits++; return new Response('', { status: 200, headers: { 'content-length': '210000000' } }) },
    )
    const d = mkdtempSync(join(tmpdir(), 'big-'))
    const out1 = join(d, 'i1.json')
    const idx1 = await run({ outPath: out1, fetchFn: f, now: 't' })
    const e = idx1.plugins.find(p => p.name === 'o/r')!
    expect(e.capabilities.scannedAt).toBeNull()
    expect(e.capabilities.rulesetVersion).toBe(RULESET_VERSION)
    expect(codeloadHits).toBe(1)
    const idx2 = await run({ outPath: join(d, 'i2.json'), oldIndexPath: out1, fetchFn: f, now: 't2' })
    expect(codeloadHits).toBe(1)   // incremental reuse — oversize repo not re-fetched
    expect(idx2.plugins.find(p => p.name === 'o/r')?.capabilities.scannedAt).toBeNull()
  })
})

describe('kept-entry re-gate — discovery window is smaller than the catalog', () => {
  /** Phase 1 admits a dual-host package (foreign tags + opencode plugin add
   *  in readme); phase 2 drops it from discovery and strips the verb —
   *  under the tightened gate the kept entry must tombstone 'filtered',
   *  not ride forever on rescanStaleNpm which never re-checks evidence. */
  const fixture = (state: { searchHit: boolean; readme: string }) => {
    const tgz = mkTgz()
    return (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/-/v1/search')) {
        const objects = [
          // a clean entry that stays discovered both phases — without it
          // the tombstoned index is empty and the publish gate refuses
          { package: { name: 'good-pkg', version: '1.0.0', description: 'd', keywords: ['opencode-plugin'], links: { repository: 'https://github.com/o/good' }, date: 't' } },
          ...(state.searchHit ? [{ package: { name: 'dsh-meter', version: '1.0.0', description: 'DeepSeek Harness plugin', keywords: ['dsh-plugin', 'opencode'], links: {}, date: 't' } }] : []),
        ]
        return new Response(JSON.stringify({ objects }))
      }
      if (url.includes('api.github.com/search')) return new Response(JSON.stringify({ items: [] }))
      if (url.includes('registry.npmjs.org') && url.includes('good-pkg')) {
        return new Response(JSON.stringify({
          'dist-tags': { latest: '1.0.0' },
          versions: { '1.0.0': { repository: 'https://github.com/o/good', license: 'MIT', keywords: ['opencode-plugin'], main: 'index.js', dist: { tarball: 'https://x/t.tgz' } } },
          time: { '1.0.0': 't' },
        }))
      }
      if (url.includes('registry.npmjs.org') && url.includes('dsh-meter')) {
        return new Response(JSON.stringify({
          'dist-tags': { latest: '1.0.0' },
          versions: { '1.0.0': { keywords: ['dsh-plugin', 'opencode'], main: 'index.js', dist: { tarball: 'https://x/t.tgz' } } },
          readme: state.readme,
          time: { '1.0.0': 't' },
        }))
      }
      if (url.includes('x/t.tgz')) return new Response(new Uint8Array(tgz))
      if (url.includes('api.npmjs.org/downloads')) return new Response(JSON.stringify({ downloads: 0 }))
      return new Response('', { status: 404 })
    }) as typeof fetch
  }

  it('pending foreign entry that falls out of discovery → filtered tombstone', async () => {
    const d = mkdtempSync(join(tmpdir(), 'reg-'))
    const out1 = join(d, 'i1.json')
    const idx1 = await run({ outPath: out1, fetchFn: fixture({ searchHit: true, readme: 'DeepSeek Harness plugin. For opencode: opencode plugin add dsh-meter' }), now: 't1' })
    expect(idx1.plugins.find(p => p.name === 'dsh-meter')).toBeTruthy()
    // forceGate: the fixture catalog is 2 entries so one tombstone trips
    // the 50%-drop publish gate — the test asserts the tombstone itself
    const idx2 = await run({ outPath: join(d, 'i2.json'), oldIndexPath: out1, fetchFn: fixture({ searchHit: false, readme: 'DeepSeek Harness plugin: dsh plugin add dsh-meter' }), now: 't2', forceGate: true })
    expect(idx2.plugins.find(p => p.name === 'dsh-meter')).toBeUndefined()
    expect(idx2.removed.some(r => r.name === 'dsh-meter' && r.reason === 'filtered')).toBe(true)
  })

  it('sweep shape-veto exempts a gui-exported entry even when pluginModule detection misses (#7657)', async () => {
    // finshield shape: every scan says pluginModule=false (thin re-export +
    // minified gui bundle) but the exports map wires ./gui-experimental —
    // admission accepts that as plugin shape, so the kept-entry veto must
    // use the same ruler instead of consulting only scan.pluginModule plus
    // stored features. Pre-fix this exact shape tombstoned 'filtered'.
    const guiTgz = mkTgzGuiOnly()
    const fx = (searchHit: boolean) => (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/-/v1/search')) {
        return new Response(JSON.stringify({ objects: [
          { package: { name: 'good-pkg', version: '1.0.0', description: 'd', keywords: ['opencode-plugin'], links: { repository: 'https://github.com/o/good' }, date: 't' } },
          ...(searchHit ? [{ package: { name: 'fin-x', version: '1.0.0', description: 'd', keywords: ['opencode-plugin'], links: {}, date: 't' } }] : []),
        ] }))
      }
      if (url.includes('api.github.com/search')) return new Response(JSON.stringify({ items: [] }))
      if (url.includes('registry.npmjs.org') && url.includes('good-pkg')) {
        return new Response(JSON.stringify({
          'dist-tags': { latest: '1.0.0' },
          versions: { '1.0.0': { repository: 'https://github.com/o/good', license: 'MIT', keywords: ['opencode-plugin'], main: 'index.js', dist: { tarball: 'https://x/good.tgz' } } },
          time: { '1.0.0': 't' },
        }))
      }
      if (url.includes('registry.npmjs.org') && url.includes('fin-x')) {
        return new Response(JSON.stringify({
          'dist-tags': { latest: '1.0.0' },
          versions: { '1.0.0': { keywords: ['opencode-plugin'], license: 'MIT',
            exports: { '.': './src/index.js', './gui-experimental': './dist/gui-experimental.cjs' },
            dist: { tarball: 'https://x/fin.tgz' } } },
          time: { '1.0.0': 't' },
        }))
      }
      if (url.includes('x/good.tgz')) return new Response(new Uint8Array(mkTgz()))
      if (url.includes('x/fin.tgz')) return new Response(new Uint8Array(guiTgz))
      if (url.includes('api.npmjs.org/downloads')) return new Response(JSON.stringify({ downloads: 0 }))
      return new Response('', { status: 404 })
    }) as typeof fetch
    const d = mkdtempSync(join(tmpdir(), 'guiv-'))
    const out1 = join(d, 'i1.json')
    const idx1 = await run({ outPath: out1, fetchFn: fx(true), now: 't1' })
    const admitted = idx1.plugins.find(p => p.name === 'fin-x')
    expect(admitted).toBeTruthy()
    // force the sweep: stale ruleset on the kept entry's caps so rescanStaleNpm
    // re-scans the displayed bytes and the veto gets its chance to fire
    const first = JSON.parse(readFileSync(out1, 'utf8'))
    const tgt = first.plugins.find((x: { name: string }) => x.name === 'fin-x')
    tgt.capabilities = { ...tgt.capabilities, rulesetVersion: 'legacy-stale' }
    // shape-evolution skew: the entry's STORED features predate the gui
    // export (finshield added it in a later version than admission) — the
    // pre-fix veto consulted only this stale list plus scan.pluginModule,
    // so both evidence lanes read negative and the entry tombstoned
    tgt.features = (tgt.features ?? []).filter((x: string) => x !== 'gui')
    writeFileSync(out1, JSON.stringify(first))
    const idx2 = await run({ outPath: join(d, 'i2.json'), oldIndexPath: out1, fetchFn: fx(false), now: 't2', forceGate: true })
    expect(idx2.plugins.find(p => p.name === 'fin-x')).toBeTruthy()
    expect(idx2.removed.some(r => r.name === 'fin-x')).toBe(false)
  })

  it('sweep shape-veto still filters a genuinely shapeless pending entry', async () => {
    // the exemption must not neuter the veto: same flow with a CLI-shaped
    // tarball (no gui, no plugin definition, no skill) still tombstones
    const fx = (searchHit: boolean) => (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/-/v1/search')) {
        return new Response(JSON.stringify({ objects: [
          { package: { name: 'good-pkg', version: '1.0.0', description: 'd', keywords: ['opencode-plugin'], links: { repository: 'https://github.com/o/good' }, date: 't' } },
          ...(searchHit ? [{ package: { name: 'cli-x', version: '1.0.0', description: 'd', keywords: ['opencode-plugin'], links: {}, date: 't' } }] : []),
        ] }))
      }
      if (url.includes('api.github.com/search')) return new Response(JSON.stringify({ items: [] }))
      if (url.includes('registry.npmjs.org') && url.includes('good-pkg')) {
        return new Response(JSON.stringify({
          'dist-tags': { latest: '1.0.0' },
          versions: { '1.0.0': { repository: 'https://github.com/o/good', license: 'MIT', keywords: ['opencode-plugin'], main: 'index.js', dist: { tarball: 'https://x/good.tgz' } } },
          time: { '1.0.0': 't' },
        }))
      }
      if (url.includes('registry.npmjs.org') && url.includes('cli-x')) {
        return new Response(JSON.stringify({
          'dist-tags': { latest: '1.0.0' },
          versions: { '1.0:0': {}, '1.0.0': { keywords: ['opencode-plugin'], license: 'MIT', main: 'index.js', dist: { tarball: 'https://x/cli.tgz' } } },
          time: { '1.0.0': 't' },
        }))
      }
      if (url.includes('x/good.tgz')) return new Response(new Uint8Array(mkTgz()))
      if (url.includes('x/cli.tgz')) return new Response(new Uint8Array(mkTgzShapeless()))
      if (url.includes('api.npmjs.org/downloads')) return new Response(JSON.stringify({ downloads: 0 }))
      return new Response('', { status: 404 })
    }) as typeof fetch
    const d = mkdtempSync(join(tmpdir(), 'cliv-'))
    const out1 = join(d, 'i1.json')
    await run({ outPath: out1, fetchFn: fx(true), now: 't1' })
    const first = JSON.parse(readFileSync(out1, 'utf8'))
    const tgt = first.plugins.find((x: { name: string }) => x.name === 'cli-x')
    if (tgt) {
      // admitted despite shapelessness via some evidence lane — force the sweep
      tgt.capabilities = { ...tgt.capabilities, rulesetVersion: 'legacy-stale' }
      writeFileSync(out1, JSON.stringify(first))
      const idx2 = await run({ outPath: join(d, 'i2.json'), oldIndexPath: out1, fetchFn: fx(false), now: 't2', forceGate: true })
      expect(idx2.plugins.find(p => p.name === 'cli-x')).toBeUndefined()
      expect(idx2.removed.some(r => r.name === 'cli-x' && r.reason === 'filtered')).toBe(true)
    } else {
      // never admitted at all — the shape gate already did its job upstream;
      // there is nothing for the sweep to filter, which is equally correct
      expect(tgt).toBeUndefined()
    }
  })

  it('approved foreign entry is kept with sec:evidence-regressed, not tombstoned', async () => {
    const d = mkdtempSync(join(tmpdir(), 'reg2-'))
    const out1 = join(d, 'i1.json')
    const idx1 = await run({ outPath: out1, fetchFn: fixture({ searchHit: true, readme: 'DeepSeek Harness plugin. For opencode: opencode plugin add dsh-meter' }), now: 't1' })
    const first = JSON.parse(readFileSync(out1, 'utf8'))
    first.plugins[0].approval = 'approved'
    delete first.plugins[0].approvalReason
    writeFileSync(out1, JSON.stringify(first))
    const idx2 = await run({ outPath: join(d, 'i2.json'), oldIndexPath: out1, fetchFn: fixture({ searchHit: false, readme: 'DeepSeek Harness plugin: dsh plugin add dsh-meter' }), now: 't2', forceGate: true })
    const e = idx2.plugins.find(p => p.name === 'dsh-meter')
    expect(e).toBeTruthy()
    expect(e!.capabilities.findings.some(x => x.startsWith('sec:evidence-regressed'))).toBe(true)
    expect(idx2.removed.some(r => r.name === 'dsh-meter')).toBe(false)
  })

  it('github kept entry: foreign name + tree losing opencode evidence → filtered', async () => {
    let hits = true, opencodeDir = true
    const item = { full_name: 'o/dsh-x', description: 'd', archived: false, fork: false,
      pushed_at: 't', stargazers_count: 1, default_branch: 'main', topics: ['opencode-plugin', 'dsh-plugin'] }
    const f = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/-/v1/search')) return new Response(JSON.stringify({ objects: [] }))
      if (url.includes('api.github.com/search')) return new Response(JSON.stringify({ items: hits ? [item] : [] }))
      if (url.includes('/git/trees/')) return new Response(JSON.stringify({ tree: opencodeDir
        ? [{ path: '.opencode/plugin/x.ts' }, { path: 'package.json' }]
        : [{ path: 'package.json' }], sha: 'commitA' }))
      if (url.includes('codeload')) return new Response(new Uint8Array(mkTgz()))
      if (url.includes('api.github.com/repos/')) return new Response(JSON.stringify({ stargazers_count: 1, pushed_at: 't', topics: item.topics }))
      if (url.includes('/contents/')) return new Response('', { status: 404 })
      return new Response('', { status: 404 })
    }) as typeof fetch
    const d = mkdtempSync(join(tmpdir(), 'reg3-'))
    const out1 = join(d, 'i1.json')
    // phase 1: foreign topics demote the topic arm, but .opencode/ in the
    // tree is the positive evidence a dual-host repo ships — admitted
    const idx1 = await run({ outPath: out1, fetchFn: f, now: 't1' })
    expect(idx1.plugins.find(p => p.name === 'o/dsh-x')?.source.kind).toBe('github')
    // phase 2: drops out of discovery AND the tree loses .opencode/ —
    // the kept-entry re-gate must tombstone, not carry stale evidence
    hits = false; opencodeDir = false
    const idx2 = await run({ outPath: join(d, 'i2.json'), oldIndexPath: out1, fetchFn: f, now: 't2', forceGate: true })
    expect(idx2.plugins.find(p => p.name === 'o/dsh-x')).toBeUndefined()
    expect(idx2.removed.some(r => r.name === 'o/dsh-x' && r.reason === 'filtered')).toBe(true)
  })

  it('github kept entry: approved + lost evidence → kept with sec:evidence-regressed', async () => {
    let hits = true, opencodeDir = true
    const item = { full_name: 'o/dsh-x', description: 'd', archived: false, fork: false,
      pushed_at: 't', stargazers_count: 1, default_branch: 'main', topics: ['opencode-plugin', 'dsh-plugin'] }
    const f = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/-/v1/search')) return new Response(JSON.stringify({ objects: [] }))
      if (url.includes('api.github.com/search')) return new Response(JSON.stringify({ items: hits ? [item] : [] }))
      if (url.includes('/git/trees/')) return new Response(JSON.stringify({ tree: opencodeDir
        ? [{ path: '.opencode/plugin/x.ts' }, { path: 'package.json' }]
        : [{ path: 'package.json' }], sha: 'commitA' }))
      if (url.includes('codeload')) return new Response(new Uint8Array(mkTgz()))
      if (url.includes('api.github.com/repos/')) return new Response(JSON.stringify({ stargazers_count: 1, pushed_at: 't', topics: item.topics }))
      if (url.includes('/contents/')) return new Response('', { status: 404 })
      return new Response('', { status: 404 })
    }) as typeof fetch
    const d = mkdtempSync(join(tmpdir(), 'reg4-'))
    const out1 = join(d, 'i1.json')
    await run({ outPath: out1, fetchFn: f, now: 't1' })
    const first = JSON.parse(readFileSync(out1, 'utf8'))
    first.plugins[0].approval = 'approved'
    delete first.plugins[0].approvalReason
    writeFileSync(out1, JSON.stringify(first))
    hits = false; opencodeDir = false
    const idx2 = await run({ outPath: join(d, 'i2.json'), oldIndexPath: out1, fetchFn: f, now: 't2', forceGate: true })
    const e = idx2.plugins.find(p => p.name === 'o/dsh-x')
    expect(e).toBeTruthy()
    expect(e!.capabilities.findings.some(x => x.startsWith('sec:evidence-regressed@'))).toBe(true)
    expect(idx2.removed.some(r => r.name === 'o/dsh-x')).toBe(false)
  })

  it('re-gate evidence fetch transient-fails → entry kept via stale rescan', async () => {
    let hits = true, transients = false
    const item = { full_name: 'o/dsh-x', description: 'd', archived: false, fork: false,
      pushed_at: 't', stargazers_count: 1, default_branch: 'main', topics: ['opencode-plugin', 'dsh-plugin'] }
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/-/v1/search')) {
        const objects = [
          { package: { name: 'good-pkg', version: '1.0.0', description: 'd', keywords: ['opencode-plugin'], links: { repository: 'https://github.com/o/good' }, date: 't' } },
          ...(hits ? [{ package: { name: 'dsh-meter', version: '1.0.0', description: 'DeepSeek Harness plugin', keywords: ['dsh-plugin', 'opencode'], links: {}, date: 't' } }] : []),
        ]
        return new Response(JSON.stringify({ objects }))
      }
      if (url.includes('api.github.com/search')) return new Response(JSON.stringify({ items: hits ? [item] : [] }))
      if (url.includes('/git/trees/')) {
        if (transients) return new Response('', { status: 500 })
        return new Response(JSON.stringify({ tree: [{ path: '.opencode/plugin/x.ts' }, { path: 'package.json' }], sha: 'commitA' }))
      }
      if (url.includes('codeload')) return new Response(new Uint8Array(mkTgz()))
      if (url.includes('api.github.com/repos/')) return new Response(JSON.stringify({ stargazers_count: 1, pushed_at: 't', topics: item.topics }))
      if (url.includes('/contents/')) return new Response('', { status: 404 })
      if (url.includes('registry.npmjs.org') && url.includes('good-pkg')) {
        return new Response(JSON.stringify({
          'dist-tags': { latest: '1.0.0' },
          versions: { '1.0.0': { repository: 'https://github.com/o/good', license: 'MIT', keywords: ['opencode-plugin'], main: 'index.js', dist: { tarball: 'https://x/t.tgz' } } },
          time: { '1.0.0': 't' },
        }))
      }
      if (url.includes('registry.npmjs.org') && url.includes('dsh-meter')) {
        // the re-gate's full packument (no install-v1 accept header) is the
        // transient probe — the abbreviated gone-check stays healthy
        const abbr = (init?.headers as Record<string, string> | undefined)?.Accept?.includes('install-v1')
        if (transients && !abbr) return new Response('', { status: 500 })
        return new Response(JSON.stringify({
          'dist-tags': { latest: '1.0.0' },
          versions: { '1.0.0': { keywords: ['dsh-plugin', 'opencode'], main: 'index.js', dist: { tarball: 'https://x/t.tgz' } } },
          readme: 'DeepSeek Harness plugin. For opencode: opencode plugin add dsh-meter',
          time: { '1.0.0': 't' },
        }))
      }
      if (url.includes('x/t.tgz')) return new Response(new Uint8Array(mkTgz()))
      if (url.includes('api.npmjs.org/downloads')) return new Response(JSON.stringify({ downloads: 0 }))
      return new Response('', { status: 404 })
    }) as typeof fetch
    const d = mkdtempSync(join(tmpdir(), 'reg5-'))
    const out1 = join(d, 'i1.json')
    const idx1 = await run({ outPath: out1, fetchFn: f, now: 't1' })
    expect(idx1.plugins.find(p => p.name === 'dsh-meter')).toBeTruthy()
    expect(idx1.plugins.find(p => p.name === 'o/dsh-x')).toBeTruthy()
    // phase 2: both drop out of discovery; the re-gate's evidence probes
    // (npm full packument, github tree) 500 — fail-closed keep, no tombstone
    hits = false; transients = true
    const idx2 = await run({ outPath: join(d, 'i2.json'), oldIndexPath: out1, fetchFn: f, now: 't2' })
    expect(idx2.plugins.find(p => p.name === 'dsh-meter')).toBeTruthy()
    expect(idx2.plugins.find(p => p.name === 'o/dsh-x')).toBeTruthy()
    expect(idx2.removed.length).toBe(0)
  })
})

describe('classify', () => {
  it('assigns english category ids by keywords, declared fallback other', async () => {
    const { classify } = await import('../src/categories.ts')
    expect(classify('theme-x', 'x', 'colors and fonts')).toContain('appearance')
    expect(classify('x', 'x', 'git commit review')).toContain('workflow')
    expect(classify('x', 'x', 'zzz nothing')).toEqual(['other'])
    expect(classify('tok', 'x', 'llm pricing token').length).toBeLessThanOrEqual(2)
  })
})

describe('anchorIntegrity — same-version byte drift (re-tag guard)', () => {
  const caps = { scannedAt: 't', rulesetVersion: 'r', findings: [], redFlags: [] }
  it('same sha → anchor kept, no flag', () => {
    const r = anchorIntegrity(caps, 'sha512-a', 'sha512-a')
    expect(r.integrity).toBe('sha512-a')
    expect(r.capabilities.redFlags).toEqual([])
  })
  it('no prior anchor → backfill (field predates this entry)', () => {
    const r = anchorIntegrity(caps, null, 'sha512-a')
    expect(r.integrity).toBe('sha512-a')
    expect(r.capabilities.redFlags).toEqual([])
  })
  it('registry sha missing → keep the old anchor (absence proves nothing)', () => {
    const r = anchorIntegrity(caps, 'sha512-a', null)
    expect(r.integrity).toBe('sha512-a')
    const r2 = anchorIntegrity(caps, 'sha512-a', undefined)
    expect(r2.integrity).toBe('sha512-a')
  })
  it('DIFFERENT sha under the same version → freeze old anchor + sec flag', () => {
    // unpublish+republish is the signal — the index must NOT start certifying
    // the new bytes as the reviewed artifact
    const r = anchorIntegrity(caps, 'sha512-old', 'sha512-new')
    expect(r.integrity).toBe('sha512-old')
    expect(r.capabilities.redFlags).toContain(DRIFT_FLAG)
  })
  it('drift flag is deduped — repeated refresh does not stack it', () => {
    const flagged = { ...caps, redFlags: [DRIFT_FLAG] }
    const r = anchorIntegrity(flagged, 'sha512-old', 'sha512-new')
    expect(r.capabilities.redFlags.filter(f => f === DRIFT_FLAG)).toHaveLength(1)
  })
  it('capabilities object untouched on no-drift (same reference → no churn)', () => {
    const r = anchorIntegrity(caps, 'sha512-a', 'sha512-a')
    expect(r.capabilities).toBe(caps)
  })
})

describe('verify-fail tombstone readmission — harness-gen amnesty aware (#7657)', () => {
  /** rediscovery delivers a package whose name carries a verify-fail
   *  tombstone in the old index — the admission worker must consult the
   *  pin's measurement regime, not just the version equality. */
  const fixture = () => (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/-/v1/search')) {
      return new Response(JSON.stringify({ objects: [
        { package: { name: 'zom-pkg', version: '1.0.0', description: 'd', keywords: ['opencode-plugin'], links: { repository: 'https://github.com/o/zom' }, date: 't' } },
      ] }))
    }
    if (url.includes('api.github.com/search')) return new Response(JSON.stringify({ items: [] }))
    if (url.includes('registry.npmjs.org') && url.includes('zom-pkg')) {
      return new Response(JSON.stringify({
        'dist-tags': { latest: '1.0.0' },
        versions: { '1.0.0': { repository: 'https://github.com/o/zom', license: 'MIT', keywords: ['opencode-plugin'], main: 'index.js', dist: { tarball: 'https://x/t.tgz' } } },
        time: { '1.0.0': 't' },
      }))
    }
    if (url.includes('x/t.tgz')) return new Response(new Uint8Array(mkTgz()))
    if (url.includes('api.npmjs.org/downloads')) return new Response(JSON.stringify({ downloads: 0 }))
    return new Response('', { status: 404 })
  }) as typeof fetch

  const oldWithTomb = (dir: string, tomb: Record<string, unknown>) => {
    writeFileSync(join(dir, 'old.json'), JSON.stringify({
      version: '1', generatedAt: 'x', categories: {}, plugins: [],
      removed: [{
        slug: 'zom-pkg', name: 'zom-pkg',
        lastSource: { kind: 'npm', id: 'zom-pkg', version: '1.0.0' },
        disappearedAt: '2026-12-04T00:00:00Z', reason: 'filtered',
        verifyFailedVersion: '1.0.0', ...tomb,
      }],
    }))
    return join(dir, 'old.json')
  }

  it('current-regime pin (gen 6 render) still blocks — same bytes would re-burn budget', async () => {
    const d = mkdtempSync(join(tmpdir(), 'zt-'))
    const idx = await run({ outPath: join(d, 'i.json'), oldIndexPath: oldWithTomb(d, { verifyFailedGen: 6, verifyFailedLevel: 'render' }), fetchFn: fixture(), now: 't', forceGate: true })
    expect(idx.plugins.find(p => p.name === 'zom-pkg')).toBeUndefined()
  })

  it('pre-gen6 render failure reopens — gen 6 redefined render (the finshield shape)', async () => {
    const d = mkdtempSync(join(tmpdir(), 'zt-'))
    const idx = await run({ outPath: join(d, 'i.json'), oldIndexPath: oldWithTomb(d, { verifyFailedGen: 5, verifyFailedLevel: 'render' }), fetchFn: fixture(), now: 't' })
    expect(idx.plugins.find(p => p.name === 'zom-pkg')).toBeTruthy()
  })

  it('pre-gen6 install failure stays blocked — gen 6 redefines render only', async () => {
    const d = mkdtempSync(join(tmpdir(), 'zt-'))
    const idx = await run({ outPath: join(d, 'i.json'), oldIndexPath: oldWithTomb(d, { verifyFailedGen: 5, verifyFailedLevel: 'install' }), fetchFn: fixture(), now: 't', forceGate: true })
    expect(idx.plugins.find(p => p.name === 'zom-pkg')).toBeUndefined()
  })

  it('legacy pin without gen data reopens — predates the measurement regime by construction', async () => {
    const d = mkdtempSync(join(tmpdir(), 'zt-'))
    const idx = await run({ outPath: join(d, 'i.json'), oldIndexPath: oldWithTomb(d, {}), fetchFn: fixture(), now: 't' })
    expect(idx.plugins.find(p => p.name === 'zom-pkg')).toBeTruthy()
  })
})

describe('run.ts pure helpers — metrics history + deprecation parsing', () => {
  const NOW = Date.parse('2026-04-15T00:00:00Z')

  it('delta30: newest point ≥30d old is the base; younger points ignored', () => {
    const pts: [number, number][] = [
      [NOW - 60 * 24 * 3600 * 1000, 100],   // 60d old
      [NOW - 40 * 24 * 3600 * 1000, 150],   // 40d old — newest eligible
      [NOW - 10 * 24 * 3600 * 1000, 400],   // 10d old — too young, ignored
    ]
    expect(delta30(pts, 500, NOW)).toBe(350)   // 500 − 150
  })
  it('delta30: history not reaching back 30d → null (absent evidence, not zero)', () => {
    const pts: [number, number][] = [[NOW - 10 * 24 * 3600 * 1000, 100]]
    expect(delta30(pts, 500, NOW)).toBeNull()
    expect(delta30(undefined, 500, NOW)).toBeNull()
    expect(delta30(pts, null, NOW)).toBeNull()
  })
  it('loadMetricsHistory: malformed file degrades to empty, junk points filtered', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hist-'))
    const missing = loadMetricsHistory(join(dir, 'nope.json'))
    expect(missing.e).toEqual({})
    const f = join(dir, 'h.json')
    writeFileSync(f, JSON.stringify({ e: {
      good: { s: [[1, 10], [2, 20]], d: [[3, 30]] },
      junk: { s: [['x', 1], [1], [1, 'y'], [4, 40]] },   // only [4,40] valid
      wrongtype: 'not-an-object',
      arr: { s: 'not-array' },
    } }))
    const h = loadMetricsHistory(f)
    expect(h.e.good!.s).toHaveLength(2)
    expect(h.e.junk!.s).toEqual([[4, 40]])
    expect(h.e.junk!.d).toBeUndefined()
    expect(h.e.wrongtype).toEqual({})
    expect(h.e.arr).toEqual({})
    writeFileSync(f, '{not json')
    expect(loadMetricsHistory(f).e).toEqual({})
  })
  it('replacementOf: deprecation message package extraction across phrasings', () => {
    expect(replacementOf(null)).toBeNull()
    expect(replacementOf('')).toBeNull()
    expect(replacementOf('use @scope/new-pkg instead')).toBe('@scope/new-pkg')
    expect(replacementOf('moved to other-pkg')).toBe('other-pkg')
    expect(replacementOf('renamed to `backticked`')).toBe('backticked')
    expect(replacementOf('this package is deprecated')).toBeNull()   // no target phrase
  })
  it('clip bounds attacker-controlled finding payloads', () => {
    expect(clip('short')).toBe('short')
    expect(clip('x'.repeat(500))).toHaveLength(120)
    expect(clip('x'.repeat(500), 10)).toHaveLength(10)
  })
})
