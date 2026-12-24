/**
 * Catalog signing — the trust primitive that makes mirrors safe.
 *
 * The catalog's threat model flips once signatures exist: transport stops
 * being a trust boundary. github.io, a release-asset mirror, jsdelivr —
 * none of them can poison the catalog because none can forge ed25519.
 * What gets signed is the exact plaintext bytes of index.json; the
 * signature travels as a detached one-line base64 file `index.sig`
 * alongside it in the catalog branch (and inside every mirror).
 *
 * Monotonicity needs no envelope format: `generatedAt` is already inside
 * the signed bytes, so a replayed old catalog is detectable without any
 * additional metadata channel.
 *
 * Key custody: the private key lives ONLY in the repo's
 * CATALOG_SIGNING_KEY actions secret (base64 pkcs8). Forks without the
 * secret produce unsigned dev catalogs — sign.ts exits 2 (distinct from
 * failure) so the workflow can skip gracefully.
 *
 * WRITER CONTRACT — this bit the pipeline once already (verify merges
 * re-wrote index.json unsigned, bricking verification for every prod
 * client within minutes of each catalog publish): ANY workflow that
 * commits a modified index.json to the catalog branch MUST re-sign AND
 * re-gzip in the same commit, inside its race-retry loop (a re-merge on
 * a lost race changes the bytes). Verification fails closed — a stale
 * sig is strictly worse than no sig. The catalog.yml publish loop is
 * the reference implementation; verify/namecheck/re-features mirror it.
 */
import { createPrivateKey, sign as edSign, createPublicKey, verify as edVerify } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { isMain } from '../main-guard.ts'

/** sign plaintext bytes with a base64-pkcs8 ed25519 key → base64 signature */
export function signBytes(bytes: Buffer, pkcs8Base64: string): string {
  const key = createPrivateKey({ key: Buffer.from(pkcs8Base64, 'base64'), format: 'der', type: 'pkcs8' })
  // ed25519 signs in one shot — the algorithm param must be null per node docs
  return edSign(null, bytes, key).toString('base64')
}

/** verify — exported for roundtrip tests; the CLIENT reimplements this
 *  check against the embedded public key (pipeline never verifies) */
export function verifyBytes(bytes: Buffer, sigBase64: string, spkiBase64: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(spkiBase64, 'base64'), format: 'der', type: 'spki' })
    return edVerify(null, bytes, key, Buffer.from(sigBase64, 'base64'))
  } catch { return false }
}

/** derive the public key (spki base64) from a private key — keygen/audit helper */
export function publicKeyOf(pkcs8Base64: string): string {
  const key = createPrivateKey({ key: Buffer.from(pkcs8Base64, 'base64'), format: 'der', type: 'pkcs8' })
  return createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64')
}

/** CLI: tsx sign.ts <index.json> <out.sig> — key from CATALOG_SIGNING_KEY env.
 *  exit 0 signed · exit 2 no key (unsigned dev catalog, workflow skips) · exit 1 error */
export async function main(argv: string[]): Promise<number> {
  const [indexPath, sigPath] = argv
  const key = process.env.CATALOG_SIGNING_KEY?.trim()
  if (!key) {
    console.log('CATALOG_SIGNING_KEY absent — unsigned catalog (dev fork posture); skipping signing')
    return 2
  }
  if (!indexPath || !sigPath) { console.error('usage: sign.ts <index.json> <out.sig>'); return 1 }
  const bytes = readFileSync(indexPath)
  writeFileSync(sigPath, signBytes(bytes, key) + '\n')
  console.log(`signed ${bytes.length} bytes → ${sigPath}`)
  return 0
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then(rc => process.exit(rc)).catch(x => { console.error(x); process.exit(1) })
}
