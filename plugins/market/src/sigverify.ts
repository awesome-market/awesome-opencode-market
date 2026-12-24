/**
 * Catalog signature verification — the client half of the trust primitive.
 *
 * The pipeline signs index.json's exact bytes with ed25519 (detached sig in
 * index.sig). Because `generatedAt` is INSIDE the signed bytes, replay
 * detection needs no envelope format. The public key is pinned here; the
 * private key lives only in the repo's actions secrets.
 *
 * What this buys: transport stops being a trust boundary. The mirror chain
 * (github.io → release assets → jsdelivr) exists for AVAILABILITY only —
 * no mirror can poison the catalog because none can forge the signature.
 *
 * Verification policy (honest scope):
 *  - sig verification is MANDATORY for the production catalog family
 *    (the default URL and its mirrors). Custom indexUrls are the user's
 *    own trust domain — no sig logic at all (dev forks don't sign).
 *  - no-regress applies to MIRRORS only: a mirror serving generatedAt older
 *    than the cache is refused. The primary stays authoritative — a legit
 *    republication of older bytes (corruption recovery) must not brick updates.
 *  - freshness floor: with NO cache at all, a catalog older than 30 days is
 *    refused. Bounds the replay window for first-boot users behind hostile
 *    networks; a month-long pipeline outage degrading to a clear error is
 *    preferable to silently installing from a month-old snapshot (removed-
 *    malicious entries would reappear in it). Documented tradeoff.
 */

/** production catalog ed25519 public key (spki der base64).
 *  Rotation story: v1 ships one key; rotation = a new client release —
 *  the pipeline must then dual-sign or clients pin both. Honest MVP. */
export const CATALOG_PUBKEY = 'MCowBQYDK2VwAyEAHyWwdgMhpUpWcw4FToaB9FSa/zP9Jj5RugnB7QgLNj4='

/** replay floor — see module docstring */
export const CATALOG_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

/** node builtins arrive by dynamic import — this module is type-reachable
 *  from the webview bundle (catalog.ts is), and a static node:crypto import
 *  would crash the whole module graph at load time there. In practice only
 *  node contexts (server plugin / TUI) ever fetch the catalog; the dynamic
 *  import simply never runs in a webview. */
export async function verifyCatalogSig(bytes: Uint8Array, sigBase64: string, pubkeyBase64 = CATALOG_PUBKEY): Promise<boolean> {
  try {
    const { createPublicKey, verify } = await import('node:crypto')
    const key = createPublicKey({ key: Buffer.from(pubkeyBase64, 'base64'), format: 'der', type: 'spki' })
    return verify(null, bytes, key, Buffer.from(sigBase64.trim(), 'base64'))
  } catch { return false }
}

export async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const { gunzipSync } = await import('node:zlib')
  return new Uint8Array(gunzipSync(bytes))
}

/** one transport for the production catalog — explicit triples, no clever
 *  URL rewriting (the gz variant's sig does NOT sit at a derivable path) */
export interface CatalogSource {
  index: string
  sig: string
  gz: boolean
  /** the primary is health-gated (cheap revalidation); mirrors always cost a
   *  full fetch — acceptable for a disaster path, and their lag means the
   *  health sha would false-mismatch anyway */
  primary?: boolean
}

export const PROD_MIRROR_SOURCES: CatalogSource[] = [
  {
    index: 'https://github.com/awesome-market/awesome-opencode-market/releases/download/catalog-mirror/index.json',
    sig: 'https://github.com/awesome-market/awesome-opencode-market/releases/download/catalog-mirror/index.sig',
    gz: false,
  },
  {
    index: 'https://cdn.jsdelivr.net/gh/awesome-market/awesome-opencode-market@catalog/index.json.gz',
    sig: 'https://cdn.jsdelivr.net/gh/awesome-market/awesome-opencode-market@catalog/index.sig',
    gz: true,
  },
]

/** is this url the production default catalog? mirrors+signing apply only here */
export function isProdCatalogUrl(url: string): boolean {
  return url === 'https://awesome-market.github.io/awesome-opencode-market/index.json'
}
