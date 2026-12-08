/** Batch data patch: detect npm/name collisions for github-kind entries —
 *  the repo's own package.json carries a `name` that npm hosts as a
 *  DIFFERENT work (the HadiAlizade77/opencode-browser-v2 case: the repo and
 *  barrenechea's npm package share a name but neither bytes nor author). A
 *  CLI install by that name fetches the npm artifact, never this repo —
 *  users deserve the warning on the detail page.
 *
 *  Shape mirrors re-features: read the catalog index, patch entries,
 *  idempotent writes, workflow_dispatch runner. Not a per-entry pipeline
 *  stage — collisions are rare and slow-moving, so a batch pass is the
 *  honest cost tradeoff (new entries go unchecked until the next run).
 *
 *  Usage: npx tsx pipeline/namecheck.ts <index.json> [--dry] */
import { readFileSync, writeFileSync } from 'node:fs'
import { CatalogIndex, type PluginEntry } from '../src/schema.ts'
import { normalizeRepoUrl } from './discover/github.ts'
import { withTimeout, readJsonCapped } from './fetch/npm.ts'
import { isMain } from './main-guard.ts'

interface RepoPkg { name?: string }
interface NpmDoc {
  repository?: string | { url?: string }
  versions?: Record<string, { repository?: string | { url?: string } }>
  'dist-tags'?: { latest?: string }
}

export interface NamecheckResult {
  collided: string[]
  cleared: string[]
  checked: number
  failed: string[]
}

/** The collision verdict for one repo/name pair — pure, fetch results in. */
export function collisionOf(
  repo: string, pkgName: string | null, npmDoc: NpmDoc | null,
): { npmName: string; npmRepo: string | null } | null {
  if (!pkgName || !npmDoc) return null       // no name to collide / name free on npm
  const repoField = npmDoc.repository
  const url = typeof repoField === 'string' ? repoField : repoField?.url
  // fall back to the latest version's repository when the top-level is absent
  const latest = npmDoc['dist-tags']?.latest
  const verField = latest ? npmDoc.versions?.[latest]?.repository : undefined
  const verUrl = typeof verField === 'string' ? verField : verField?.url
  const npmRepo = normalizeRepoUrl(url ?? verUrl ?? null)
  if (npmRepo && npmRepo.toLowerCase() === repo.toLowerCase()) return null   // same origin — no confusion
  return { npmName: pkgName, npmRepo }
}

export async function main(file: string, opts: { dry?: boolean; fetchFn?: typeof fetch } = {}): Promise<NamecheckResult> {
  const dry = opts.dry ?? false
  const f = withTimeout(opts.fetchFn ?? fetch, 15_000)
  const idx = CatalogIndex.parse(JSON.parse(readFileSync(file, 'utf8')))
  const res: NamecheckResult = { collided: [], cleared: [], checked: 0, failed: [] }
  const npmCache = new Map<string, NpmDoc | null>()
  const npmDocOf = async (name: string): Promise<NpmDoc | null> => {
    if (npmCache.has(name)) return npmCache.get(name)!
    try {
      const r = await f(`https://registry.npmjs.org/${name.replace('/', '%2f')}`)
      const doc = r.ok ? await readJsonCapped<NpmDoc>(r, 64 * 1024 * 1024) : null
      npmCache.set(name, doc)
      return doc
    } catch { npmCache.set(name, null); return null }
  }

  let changed = false
  const patch = (e: PluginEntry, collision: PluginEntry['nameCollision']) => {
    const had = JSON.stringify(e.nameCollision ?? null)
    const now = JSON.stringify(collision ?? null)
    if (had === now) return
    if (collision) { e.nameCollision = collision; res.collided.push(e.name) }
    else { delete e.nameCollision; res.cleared.push(e.name) }
    changed = true
  }

  for (const e of idx.plugins) {
    if (e.source?.kind !== 'github' || !e.source.id) continue
    const repo = e.source.id
    const ref = e.source.version
    if (!ref) continue                          // unpinned — nothing reviewed to check
    res.checked++
    try {
      const r = await f(`https://raw.githubusercontent.com/${repo}/${ref}/package.json`)
      if (!r.ok) {                            // no package.json at the pin → nothing installable by name
        if (e.nameCollision) { patch(e, undefined) }
        continue
      }
      const pkg = await readJsonCapped<RepoPkg>(r, 1024 * 1024)
      const npmName = typeof pkg.name === 'string' && pkg.name ? pkg.name : null
      if (!npmName) { if (e.nameCollision) patch(e, undefined); continue }
      const collision = collisionOf(repo, npmName, await npmDocOf(npmName))
      patch(e, collision ? { ...collision, checkedAt: new Date().toISOString() } : undefined)
    } catch {
      res.failed.push(e.name)                 // infra failure — entry keeps whatever it had
    }
  }

  if (changed && !dry) writeFileSync(file, JSON.stringify(idx, null, 2) + '\n')
  return res
}

if (isMain(import.meta.url)) {
  const file = process.argv[2]
  if (!file) { console.error('usage: namecheck <index.json> [--dry]'); process.exit(2) }
  const dry = process.argv.includes('--dry')
  main(file, { dry }).then(r => {
    console.log(`checked ${r.checked} github entries — collided: ${r.collided.length}, cleared: ${r.cleared.length}, failed: ${r.failed.length}`)
    for (const n of r.collided) console.log(`  collision: ${n}`)
    if (r.failed.length) console.log(`  failed (unchanged): ${r.failed.join(', ')}`)
  }, e => { console.error(String(e)); process.exit(1) })
}
