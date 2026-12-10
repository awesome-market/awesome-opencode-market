/** namecheck batch patch: collisionOf pure verdicts + main() end-to-end with
 *  a mocked fetch — the HadiAlizade77/opencode-browser-v2 shape is the canary:
 *  repo package.json names a package npm hosts under a different author. */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collisionOf, main } from '../pipeline/namecheck.ts'

const SHA = 'a'.repeat(40)

const entry = (over: Record<string, unknown> = {}) => ({
  name: 'browser-v2-repo', slug: 'hadi/opencode-browser-v2', aliases: [], type: 'plugin',
  discoveredVia: ['github-topic'],
  source: { kind: 'github', id: 'HadiAlizade77/opencode-browser-v2', version: SHA },
  description: { en: '' }, category: [], license: null, deprecated: false,
  replacement: null, deprecatedMessage: null, createdAt: null, modifiedAt: null,
  maintainers: [], distTags: {}, firstSeenAt: 't', latestVersion: null, publishedAt: null,
  metrics: { stars: 1, npmDownloads30d: null, downloadsMonth: null, starsDelta30d: null, checkedAt: 't' },
  capabilities: { scannedAt: 't', findings: [], redFlags: [] },
  verification: { status: 'verified' }, compat: {}, approval: 'approved',
  contains: ['skill'],
  ...over,
})
const idxOf = (plugins: unknown[]) => JSON.stringify({ version: '1', generatedAt: 't', categories: {}, plugins, removed: [] })

/** routed fake fetch — keys on url shape */
const fetchOf = (routes: { raw?: Record<string, unknown | null>; npm?: Record<string, unknown | null> }) =>
  (async (url: string) => {
    const raw = url.match(/raw\.githubusercontent\.com\/([^/]+\/[^/]+)\//)?.[1]
    if (raw) {
      const body = routes.raw?.[raw]
      return { ok: body != null, headers: { get: () => null }, text: async () => JSON.stringify(body), body: null } as never
    }
    const npm = url.match(/registry\.npmjs\.org\/(.+)/)?.[1]?.replace('%2f', '/')
    if (npm) {
      const body = routes.npm?.[npm]
      return { ok: body != null, headers: { get: () => null }, text: async () => JSON.stringify(body), body: null } as never
    }
    return { ok: false } as never
  }) as never

describe('collisionOf — pure verdicts', () => {
  it('different repository on npm → collision', () => {
    const c = collisionOf('a/r', 'pkg', { repository: { url: 'https://github.com/someone/else' } })
    expect(c).toEqual({ npmName: 'pkg', npmRepo: 'someone/else' })
  })
  it('same repository on npm → no collision', () => {
    expect(collisionOf('a/r', 'pkg', { repository: { url: 'git+https://github.com/A/r.git' } })).toBeNull()
  })
  it('npm package declares no repository → collision (same name, no shared origin)', () => {
    expect(collisionOf('a/r', 'pkg', {})).toEqual({ npmName: 'pkg', npmRepo: null })
  })
  it('name absent from npm → no collision', () => {
    expect(collisionOf('a/r', 'pkg', null)).toBeNull()
  })
  it('repo package.json has no name → no collision possible', () => {
    expect(collisionOf('a/r', null, { repository: 'x' })).toBeNull()
  })
  it('falls back to the latest version repository field', () => {
    const doc = { 'dist-tags': { latest: '1.0.0' },
      versions: { '1.0.0': { repository: { url: 'https://github.com/a/r' } } } }
    expect(collisionOf('a/r', 'pkg', doc as never)).toBeNull()
  })
})

describe('namecheck main — end-to-end patch', () => {
  it('writes nameCollision on mismatch, leaves clean entries untouched, clears stale ones', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nc-'))
    const file = join(dir, 'index.json')
    const stale = entry({ name: 'stale-one', slug: 'x/stale',
      source: { kind: 'github', id: 'x/stale', version: SHA },
      nameCollision: { npmName: 'old', npmRepo: null, checkedAt: 't' } })
    const npmEntry = entry({ name: 'npm-only', source: { kind: 'npm', id: 'npm-only' } })
    writeFileSync(file, idxOf([entry(), stale, npmEntry]))
    try {
      const r = await main(file, {
        fetchFn: fetchOf({
          raw: {
            'HadiAlizade77/opencode-browser-v2': { name: 'opencode-browser-v2' },
            'x/stale': { name: 'free-name-never-registered' },
          },
          npm: {
            'opencode-browser-v2': { repository: { url: 'https://github.com/barrenechea/opencode-browser' } },
            // free-name-never-registered absent → 404 → no collision
          },
        }),
      })
      expect(r.collided).toEqual(['browser-v2-repo'])
      expect(r.cleared).toEqual(['stale-one'])
      const written = JSON.parse(readFileSync(file, 'utf8'))
      const byName = Object.fromEntries(written.plugins.map((p: { name: string }) => [p.name, p]))
      expect(byName['browser-v2-repo'].nameCollision.npmName).toBe('opencode-browser-v2')
      expect(byName['browser-v2-repo'].nameCollision.npmRepo).toBe('barrenechea/opencode-browser')
      expect(byName['stale-one'].nameCollision).toBeUndefined()
      expect(byName['npm-only'].nameCollision).toBeUndefined()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('cache/apply round-trip: decisions replay network-free; re-pinned slots skip', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nc-'))
    const file = join(dir, 'index.json')
    const cache = join(dir, 'cache.json')
    try {
      writeFileSync(file, idxOf([entry()]))
      const fetchMock = fetchOf({
        raw: { 'HadiAlizade77/opencode-browser-v2': { name: 'opencode-browser-v2' } },
        npm: { 'opencode-browser-v2': { repository: { url: 'https://github.com/barrenechea/opencode-browser' } } },
      })
      await main(file, { fetchFn: fetchMock, cache })
      const decisions = JSON.parse(readFileSync(cache, 'utf8'))
      expect(decisions['browser-v2-repo'].version).toBe(SHA)
      expect(decisions['browser-v2-repo'].collision.npmName).toBe('opencode-browser-v2')

      // apply onto a FRESH base (same pin) with a fetch that always throws —
      // apply must not touch the network at all
      writeFileSync(file, idxOf([entry()]))
      const dead = (async () => { throw new Error('network must not be consulted') }) as never
      const r = await main(file, { apply: cache, fetchFn: dead })
      expect(r.collided).toEqual(['browser-v2-repo'])
      const written = JSON.parse(readFileSync(file, 'utf8'))
      expect(written.plugins[0].nameCollision.npmRepo).toBe('barrenechea/opencode-browser')

      // a slot re-pinned since the check is skipped — its bytes changed, the
      // cached decision no longer describes them
      const repinned = entry({ source: { kind: 'github', id: 'HadiAlizade77/opencode-browser-v2', repo: 'HadiAlizade77/opencode-browser-v2', version: 'b'.repeat(40) } })
      writeFileSync(file, idxOf([repinned]))
      const r2 = await main(file, { apply: cache, fetchFn: dead })
      expect(r2.collided).toEqual([])
      const written2 = JSON.parse(readFileSync(file, 'utf8'))
      expect(written2.plugins[0].nameCollision).toBeUndefined()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('a fetch failure leaves the entry untouched (infra ≠ clean)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nc-'))
    const file = join(dir, 'index.json')
    writeFileSync(file, idxOf([entry()]))
    try {
      const r = await main(file, {
        fetchFn: (async () => { throw new Error('network down') }) as never,
      })
      expect(r.failed).toEqual(['browser-v2-repo'])
      expect(r.collided).toEqual([])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('--dry reports without writing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nc-'))
    const file = join(dir, 'index.json')
    writeFileSync(file, idxOf([entry()]))
    try {
      const before = readFileSync(file, 'utf8')
      await main(file, { dry: true, fetchFn: fetchOf({
        raw: { 'HadiAlizade77/opencode-browser-v2': { name: 'opencode-browser-v2' } },
        npm: { 'opencode-browser-v2': {} },
      }) })
      expect(readFileSync(file, 'utf8')).toBe(before)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('namecheck — uncovered edge paths', () => {
  const fileWith = (dir: string, plugins: unknown[]) => {
    const file = join(dir, 'index.json')
    writeFileSync(file, idxOf(plugins))
    return file
  }

  it('unpinned github entries are skipped — nothing reviewed to check', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nc-'))
    try {
      const unpinned = entry({ source: { kind: 'github', id: 'x/unpinned' } })
      const file = fileWith(dir, [unpinned])
      let fetchCount = 0
      const counting = (async (u: string) => { fetchCount++; return { ok: false } }) as never
      const r = await main(file, { fetchFn: counting })
      expect(r.checked).toBe(0)
      expect(fetchCount).toBe(0)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('no package.json at the pin → collision cleared (nothing installable by name)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nc-'))
    try {
      const collided = entry({
        source: { kind: 'github', id: 'x/nopkg', version: SHA },
        nameCollision: { npmName: 'old', npmRepo: null, checkedAt: 't' },
      })
      const file = fileWith(dir, [collided])
      const r = await main(file, { fetchFn: fetchOf({ raw: { 'x/nopkg': null } }) })
      expect(r.cleared).toEqual(['browser-v2-repo'])
      const written = JSON.parse(readFileSync(file, 'utf8'))
      expect(written.plugins[0].nameCollision).toBeUndefined()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('idempotent re-run reports no changes — patch is a no-op when state matches', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nc-'))
    try {
      const file = fileWith(dir, [entry()])
      const routes = {
        raw: { 'HadiAlizade77/opencode-browser-v2': { name: 'opencode-browser-v2' } },
        npm: { 'opencode-browser-v2': { repository: { url: 'https://github.com/barrenechea/opencode-browser' } } },
      }
      await main(file, { fetchFn: fetchOf(routes) })
      // second run over the already-patched index: the collision VERDICT is
      // stable — same npmName/npmRepo, nothing cleared. (checkedAt refreshes
      // per run — evidence freshness — so the report may count the rewrite;
      // timestamp equality across a second boundary is not the invariant)
      const r2 = await main(file, { fetchFn: fetchOf(routes) })
      expect(r2.checked).toBe(1)
      expect(r2.cleared).toEqual([])
      const after = JSON.parse(readFileSync(file, 'utf8'))
      const c = after.plugins[0].nameCollision
      expect(c.npmName).toBe('opencode-browser-v2')
      expect(c.npmRepo).toBe('barrenechea/opencode-browser')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('npm registry failure must NOT clear an existing collision (fail-closed, like the raw side)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nc-'))
    try {
      const collided = entry({
        source: { kind: 'github', id: 'HadiAlizade77/opencode-browser-v2', version: SHA },
        nameCollision: { npmName: 'opencode-browser-v2', npmRepo: 'barrenechea/opencode-browser', checkedAt: 't' },
      })
      const file = fileWith(dir, [collided])
      // raw fetch fine, npm lookup throws — a network failure is not "name free"
      const fetchMock = (async (url: string) => {
        if (url.includes('raw.githubusercontent.com')) {
          return { ok: true, headers: { get: () => null }, text: async () => JSON.stringify({ name: 'opencode-browser-v2' }), body: null } as never
        }
        throw new Error('npm registry down')
      }) as never
      const r = await main(file, { fetchFn: fetchMock })
      const written = JSON.parse(readFileSync(file, 'utf8'))
      expect(written.plugins[0].nameCollision).toBeDefined()
      expect(r.failed).toEqual(['browser-v2-repo'])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
