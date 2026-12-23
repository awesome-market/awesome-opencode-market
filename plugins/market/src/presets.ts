/**
 * Named composition presets — 命名组合（工作模式/演示模式一键切换）。
 *
 * A preset captures the current composition: the config plugins[] specs
 * verbatim, plus the ids of market-managed skills (dirs carrying the
 * `.market-skills.json` manifest). Applying a preset reconciles ONLY
 * market territory:
 *
 *   plugins — entries the oracle (catalog names, or union-of-presets as
 *     the offline fallback) recognizes as market-known are rewritten to
 *     exactly the preset list; foreign entries (user's own local/private
 *     plugins) are never touched.
 *   skills  — market-managed dirs not in the preset are PARKED (moved to
 *     <config>/opencode/market-parked/), not deleted: switching back is
 *     a rename, no network, no data loss. In-preset parked dirs move
 *     back. Never-installed members report as missing honestly.
 *
 * Safety: apply captures a config snapshot first (op 'preset'), and
 * parking is inherently reversible — nothing here is a one-way door.
 */
import { configPath, withConfigLock, skillsRoot, readJson, writeJsonAtomic } from './hostx.js'
import { captureSnapshot } from './snapshots.js'
import { cleanSpec, pluginSpec } from './spec.js'

export interface Preset {
  name: string
  at: string
  /** config plugins[] entries VERBATIM — strings AND {package,options} objects;
   *  copying the shape means applying never degrades a user's object-form entry */
  plugins: unknown[]
  skills: string[]
}

const fs = () => import('node:fs')
const fsp = () => import('node:fs/promises')
const path = () => import('node:path')

async function configRoot(): Promise<string> {
  const { homedir } = await import('node:os')
  const { join } = await path()
  const base = process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config')
  return join(base, 'opencode')
}

export async function presetsPath(): Promise<string> {
  const { join } = await path()
  return join(await configRoot(), 'market-presets.json')
}

export async function parkedRoot(): Promise<string> {
  const { join } = await path()
  return join(await configRoot(), 'market-parked')
}

/** config-entry identity for oracle matching — the spec's cleanSpec form.
 *  null = unmodelable entry (neither string nor {package} object): always
 *  treated as foreign and preserved (dropping it would delete config we
 *  can't interpret — spec.ts's own discipline) */
function entryKey(e: unknown): string | null {
  const spec = pluginSpec(e)
  return spec === null ? null : cleanSpec(spec)
}

export async function listPresets(): Promise<Preset[]> {
  const d = await readJson(await presetsPath()).catch(() => null)
  if (!d || typeof d !== 'object') return []
  const arr = (d as { presets?: unknown }).presets
  if (!Array.isArray(arr)) return []
  return arr.filter((p): p is Preset =>
    !!p && typeof p === 'object'
    && typeof (p as Preset).name === 'string'
    && Array.isArray((p as Preset).plugins)
    && Array.isArray((p as Preset).skills))
}

async function writePresets(list: Preset[]): Promise<void> {
  await writeJsonAtomic(await presetsPath(), { presets: list })
}

const NAME_RE = /^[a-z0-9][a-z0-9-_ ]{0,60}$/i

/** market-managed skill ids currently active: dirs in skillsRoot carrying
 *  the install manifest. Foreign (user-written) skills are not territory. */
export async function managedSkillIds(): Promise<string[]> {
  const { readdir } = await fsp()
  const { existsSync } = await fs()
  const { join } = await path()
  const root = await skillsRoot()
  const out: string[] = []
  for (const d of await readdir(root).catch(() => [] as string[])) {
    if (d.startsWith('.') || d.startsWith('_')) continue
    if (existsSync(join(root, d, '.market-skills.json'))) out.push(d)
  }
  return out.sort()
}

/** current composition capture — plugin specs verbatim (foreign entries
 *  included: they're part of what the user runs, and keeping them in the
 *  preset means applying never strips them), market-managed skill ids */
export async function savePreset(name: string): Promise<{ status: 'saved' | 'invalid-name'; preset?: Preset }> {
  if (!NAME_RE.test(name)) return { status: 'invalid-name' }
  const cfg = (await readJson(await configPath()).catch(() => null)) as { plugins?: unknown } | null
  const plugins = Array.isArray(cfg?.plugins) ? [...cfg.plugins] : []
  const preset: Preset = { name, at: new Date().toISOString(), plugins, skills: await managedSkillIds() }
  const list = await listPresets()
  const idx = list.findIndex(p => p.name === name)
  if (idx >= 0) list[idx] = preset
  else list.push(preset)
  await writePresets(list)
  return { status: 'saved', preset }
}

export async function deletePreset(name: string): Promise<{ status: 'deleted' | 'not-found' }> {
  const list = await listPresets()
  const next = list.filter(p => p.name !== name)
  if (next.length === list.length) return { status: 'not-found' }
  await writePresets(next)
  return { status: 'deleted' }
}

/** apply a preset — reconcile market territory to the preset composition.
 *  `oracleNames` = catalog entry names when reachable; the union of ALL
 *  presets' plugin names always joins the oracle (a name the user once
 *  saved is market-evidence even when the catalog is unreachable). */
export async function applyPreset(
  name: string,
  oracleNames: Set<string>,
): Promise<{
  status: 'applied' | 'not-found'
  missingSkills?: string[]
  parked?: string[]
  unparked?: string[]
}> {
  const list = await listPresets()
  const preset = list.find(p => p.name === name)
  if (!preset) return { status: 'not-found' }

  // snapshot BEFORE touching anything — the preset apply itself becomes undoable
  await captureSnapshot('preset', name)

  // oracle widened by every preset on file — offline-safe market evidence
  const oracle = new Set(oracleNames)
  for (const p of list) for (const e of p.plugins) { const k = entryKey(e); if (k !== null) oracle.add(k) }

  // ── plugin half: rewrite market-known entries to the preset, keep foreign ──
  await withConfigLock(async () => {
    const cp = await configPath()
    const cfg = ((await readJson(cp).catch(() => null)) ?? {}) as Record<string, unknown>
    const cur = Array.isArray(cfg.plugins) ? (cfg.plugins as unknown[]) : []
    const foreign = cur.filter(e => { const k = entryKey(e); return k === null || !oracle.has(k) })
    const merged = [...preset.plugins]
    const seen = new Set(merged.map(entryKey).filter((k): k is string => k !== null))
    for (const f of foreign) {
      const k = entryKey(f)
      if (k !== null && seen.has(k)) continue   // same package in a second spelling — preset's own verbatim form wins
      merged.push(f)
      if (k !== null) seen.add(k)
    }
    cfg.plugins = merged
    await writeJsonAtomic(cp, cfg)
  })

  // ── skill half: park / unpark, never delete ──
  const { rename, rm, mkdir, readdir } = await fsp()
  const { existsSync } = await fs()
  const { join } = await path()
  const root = await skillsRoot()
  const parked = await parkedRoot()
  await mkdir(parked, { recursive: true })
  const active = await managedSkillIds()
  const parkedIds = (await readdir(parked).catch(() => [] as string[])).filter(d => !d.startsWith('.'))
  const parkedNow: string[] = []
  const unparkedNow: string[] = []
  for (const id of active) {
    if (preset.skills.includes(id)) continue
    const dest = join(parked, id)
    if (existsSync(dest)) await rm(dest, { recursive: true, force: true })   // stale duplicate — active wins
    await rename(join(root, id), dest).catch(() => {})
    if (existsSync(dest)) parkedNow.push(id)
  }
  for (const id of parkedIds) {
    if (!preset.skills.includes(id)) continue
    const dest = join(root, id)
    if (existsSync(dest)) await rm(dest, { recursive: true, force: true })
    await rename(join(parked, id), dest).catch(() => {})
    if (existsSync(dest)) unparkedNow.push(id)
  }
  const missing = preset.skills.filter(id => !active.includes(id) && !unparkedNow.includes(id))
  return { status: 'applied', missingSkills: missing, parked: parkedNow, unparked: unparkedNow }
}
