import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), 'ocm-xdg-chain-'))

// sigverify is module-mocked: cascade logic is what these tests pin down.
// The real ed25519 roundtrip lives in the pipeline sign tests + the direct
// verifyCatalogSig unit test at the bottom of this file.
vi.mock('../src/sigverify.ts', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/sigverify.ts')>()
  return { ...orig, verifyCatalogSig: vi.fn(async () => true) }
})

import { fetchIndexCached, DEFAULT_INDEX_URL } from '../src/catalog.ts'
import { verifyCatalogSig } from '../src/sigverify.ts'

const verifyMock = vi.mocked(verifyCatalogSig)

const MIRROR_A = 'https://github.com/awesome-market/awesome-opencode-market/releases/download/catalog-mirror/index.json'
const MIRROR_A_SIG = 'https://github.com/awesome-market/awesome-opencode-market/releases/download/catalog-mirror/index.sig'
const MIRROR_B = 'https://cdn.jsdelivr.net/gh/awesome-market/awesome-opencode-market@catalog/index.json.gz'
const PRIMARY = DEFAULT_INDEX_URL
const PRIMARY_SIG = 'https://awesome-market.github.io/awesome-opencode-market/index.sig'

const catalogBytes = (generatedAt: string) =>
  new TextEncoder().encode(JSON.stringify({ version: '1', generatedAt, categories: {}, plugins: [], removed: [] }))

const NOW_ISO = new Date().toISOString()
const OLD_ISO = new Date(Date.now() - 31 * 24 * 3600_000).toISOString()
const YESTERDAY_ISO = new Date(Date.now() - 24 * 3600_000).toISOString()

type Behavior =
  | { kind: 'ok'; bytes: Uint8Array; sig?: string }
  | { kind: 'netdead' }
  | { kind: 'http'; status: number }

/** fetch router — keys on url substring; health.json always 404 so the
 *  health gate never interferes with chain scenarios */
function router(map: Record<string, Behavior>, gzUrls: Set<string> = new Set()) {
  const calls: string[] = []
  const fn = async (input: unknown): Promise<Response> => {
    const url = String((input as { href?: string })?.href ?? input)
    calls.push(url)
    if (url.includes('health.json')) return new Response('nf', { status: 404 })
    // match by base prefix — the sig lives at the same base but a DIFFERENT
    // suffix (index.sig vs index.json[.gz]), so startsWith against the full
    // index url can never hit a sig request
    const hit = Object.entries(map).find(([k]) => url.startsWith(k.replace(/index\.json(\.gz)?$/, '')))
    if (!hit) return new Response('nf', { status: 404 })
    const b = hit[1]
    if (b.kind === 'netdead') throw new TypeError('fetch failed')
    if (b.kind === 'http') return new Response('x', { status: b.status })
    if (url.endsWith('.sig')) {
      if (!b.sig) return new Response('nf', { status: 404 })
      return new Response(b.sig, { status: 200 })
    }
    const payload = gzUrls.has(hit[0]) ? new Uint8Array(gzipSync(Buffer.from(b.bytes))) : b.bytes
    return new Response(payload as unknown as BodyInit, { status: 200 })
  }
  return { fn, calls }
}

const freshLocalStorage = () => {
  const m = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
    key: () => null,
    get length() { return m.size },
  })
}

beforeEach(() => {
  verifyMock.mockReset().mockResolvedValue(true)
  freshLocalStorage()
})

const install = (r: { fn: unknown }) => vi.stubGlobal('fetch', r.fn)

describe('catalog chain — prod transport cascade', () => {
  it('primary valid → accept, mirror never consulted', async () => {
    const r = router({
      [PRIMARY]: { kind: 'ok', bytes: catalogBytes(NOW_ISO), sig: 'sig' },
    })
    install(r)
    const idx = await fetchIndexCached(PRIMARY)
    expect(idx.generatedAt).toBe(NOW_ISO)
    expect(r.calls.some(u => u.startsWith(MIRROR_A))).toBe(false)
    expect(verifyMock).toHaveBeenCalled()
  })

  it('primary network-dead → release mirror serves', async () => {
    const r = router({
      [PRIMARY]: { kind: 'netdead' },
      [MIRROR_A]: { kind: 'ok', bytes: catalogBytes(NOW_ISO), sig: 'sig' },
    })
    install(r)
    const idx = await fetchIndexCached(PRIMARY)
    expect(idx.generatedAt).toBe(NOW_ISO)
    expect(r.calls.some(u => u.startsWith(MIRROR_A))).toBe(true)
  })

  it('primary invalid sig → cascades to mirror (sig failure is source rejection)', async () => {
    verifyMock.mockImplementation(async () => false)   // nothing verifies — every source rejected
    const r = router({
      [PRIMARY]: { kind: 'ok', bytes: catalogBytes(NOW_ISO), sig: 'sig' },
      [MIRROR_A]: { kind: 'ok', bytes: catalogBytes(NOW_ISO), sig: 'sig' },
    })
    install(r)
    await expect(fetchIndexCached(PRIMARY)).rejects.toThrow()
    // both transports were tried before giving up
    expect(r.calls.some(u => u.startsWith(MIRROR_A))).toBe(true)
  })

  it('all transports dead, no cache → rejects', async () => {
    const r = router({
      [PRIMARY]: { kind: 'netdead' },
      [MIRROR_A]: { kind: 'netdead' },
      [MIRROR_B]: { kind: 'netdead' },
    })
    install(r)
    await expect(fetchIndexCached(PRIMARY)).rejects.toThrow()
  })

  it('gz mirror: primary + release dead → jsdelivr gz bytes gunzip and serve', async () => {
    const gz = new Set([MIRROR_B])
    const r = router({
      [PRIMARY]: { kind: 'netdead' },
      [MIRROR_A]: { kind: 'netdead' },
      [MIRROR_B]: { kind: 'ok', bytes: catalogBytes(NOW_ISO), sig: 'sig' },
    }, gz)
    install(r)
    const idx = await fetchIndexCached(PRIMARY)
    expect(idx.generatedAt).toBe(NOW_ISO)
  })

  it('floor: no cache + month-old catalog → refused as replay', async () => {
    const r = router({
      [PRIMARY]: { kind: 'ok', bytes: catalogBytes(OLD_ISO), sig: 'sig' },
      [MIRROR_A]: { kind: 'ok', bytes: catalogBytes(OLD_ISO), sig: 'sig' },
    })
    install(r)
    await expect(fetchIndexCached(PRIMARY)).rejects.toThrow(/30 days/)
  })

  it('no-regress: mirror older than cache never replaces it', async () => {
    // prime the cache with TODAY's catalog via a healthy primary
    const r1 = router({ [PRIMARY]: { kind: 'ok', bytes: catalogBytes(NOW_ISO), sig: 'sig' } })
    install(r1)
    await fetchIndexCached(PRIMARY)
    // now the primary dies and the mirror serves YESTERDAY's bytes — force
    // revalidation so the fetch really happens
    const r2 = router({
      [PRIMARY]: { kind: 'netdead' },
      [MIRROR_A]: { kind: 'ok', bytes: catalogBytes(YESTERDAY_ISO), sig: 'sig' },
      [MIRROR_B]: { kind: 'netdead' },
    })
    install(r2)
    const idx = await fetchIndexCached(PRIMARY, /*force*/ true)
    // the cache must not regress — the served copy is still today's
    expect(idx.generatedAt).toBe(NOW_ISO)
  })

  it('sig fetch failure on primary cascades (missing sig = invalid source)', async () => {
    const r = router({
      [PRIMARY]: { kind: 'ok', bytes: catalogBytes(NOW_ISO) },   // no sig field → 404
      [MIRROR_A]: { kind: 'ok', bytes: catalogBytes(NOW_ISO), sig: 'sig' },
    })
    install(r)
    const idx = await fetchIndexCached(PRIMARY)
    expect(idx.generatedAt).toBe(NOW_ISO)
    expect(r.calls.some(u => u === PRIMARY_SIG)).toBe(true)
    expect(r.calls.some(u => u.startsWith(MIRROR_A))).toBe(true)
  })

  it('custom loopback url — no sig logic, single source, mirrors never consulted', async () => {
    const custom = 'http://127.0.0.1:8999/index.json'
    const r = router({ [custom]: { kind: 'ok', bytes: catalogBytes(NOW_ISO) } })
    install(r)
    const idx = await fetchIndexCached(custom)
    expect(idx.generatedAt).toBe(NOW_ISO)
    expect(r.calls.some(u => u.includes('.sig'))).toBe(false)
    expect(verifyMock).not.toHaveBeenCalled()
  })
})

describe('verifyCatalogSig — real ed25519 (importActual bypasses the mock)', () => {
  it('roundtrips true, tamper/wrong-key false', async () => {
    const real = await vi.importActual<typeof import('../src/sigverify.ts')>('../src/sigverify.ts')
    const { generateKeyPairSync, sign } = await import('node:crypto')
    const a = generateKeyPairSync('ed25519')
    const b = generateKeyPairSync('ed25519')
    const pubA = a.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
    const pubB = b.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
    const bytes = new TextEncoder().encode('catalog-bytes')
    const sig = sign(null, bytes, a.privateKey).toString('base64')
    expect(await real.verifyCatalogSig(bytes, sig, pubA)).toBe(true)
    expect(await real.verifyCatalogSig(new TextEncoder().encode('tampered'), sig, pubA)).toBe(false)
    expect(await real.verifyCatalogSig(bytes, sig, pubB)).toBe(false)
    expect(await real.verifyCatalogSig(bytes, 'garbage!!!', pubA)).toBe(false)
  })
})
