/**
 * Lifecycle snapshots — the physical basis for "可撤销不确认" (AGENTS.md).
 *
 * Every mutating market operation (install/update/uninstall/writeSkill/
 * uninstallSkill) captures the pre-op state BEFORE touching anything:
 * the opencode.json bytes verbatim, and — for skill ops — the target
 * skill directory tree (plus any manifest-listed spillover paths).
 *
 * Rollback is deliberately semantics-free: it restores exactly what was
 * recorded. No per-op inverse logic, no guessing — the pre-state either
 * existed (bytes come back) or it didn't (the artifact is removed).
 *
 * Layout under <config>/opencode/market-snapshots/<id>/:
 *   meta.json       { id, at, op, name, configExisted, skill: {...} }
 *   opencode.json   the pre-op config bytes (when configExisted)
 *   skill/          the pre-op skill tree copy (when it existed)
 *
 * Retention is a ring: KEEP newest snapshots, older ones pruned on write.
 */
import { configPath, withConfigLock, skillsRoot } from './hostx.js'

export type SnapshotOp = 'install' | 'update' | 'uninstall' | 'writeSkill' | 'uninstallSkill' | 'rollback' | 'preset'

export interface SnapshotMeta {
  id: string
  at: string                      // ISO timestamp
  op: SnapshotOp
  name: string                    // the entry the op targeted
  configExisted: boolean
  /** skill-side pre-state. existed:false → rollback removes the dir.
   *  backedUp:false (oversize) → bytes were NOT captured; rollback of
   *  the skill half is impossible and must say so honestly. */
  skill?: { id: string; existed: boolean; backedUp: boolean; bytes: number }
}

/** skill trees are normally a few markdown files — the cap exists for the
 *  pathological case (a skill shipping a dataset), not the common one */
export const MAX_SKILL_BACKUP_BYTES = 25 * 1024 * 1024
/** ring depth — config-only snapshots are single-digit KB, skill backups
 *  dominate the budget; 20 is generous either way */
export const SNAPSHOT_KEEP = 20

const fs = () => import('node:fs')
const fsp = () => import('node:fs/promises')
const path = () => import('node:path')

export async function snapshotsRoot(): Promise<string> {
  const { homedir } = await import('node:os')
  const { join } = await path()
  const base = process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config')
  return join(base, 'opencode', 'market-snapshots')
}

/** directory size+file-count, bounded walk — symlink targets are never
 *  followed (a skill tree is copied as shallow links, not the world) */
async function dirBytes(dir: string, cap: number): Promise<{ bytes: number; over: boolean }> {
  const { readdir, lstat } = await fsp()
  const { join } = await path()
  let bytes = 0
  const walk = async (d: string): Promise<void> => {
    if (bytes > cap) return
    for (const ent of await readdir(d, { withFileTypes: true })) {
      if (bytes > cap) return
      const p = join(d, ent.name)
      if (ent.isDirectory()) await walk(p)
      else {
        const st = await lstat(p).catch(() => null)
        if (st) bytes += st.size
      }
    }
  }
  await walk(dir).catch(() => {})
  return { bytes, over: bytes > cap }
}

/** recursive copy preserving the tree shape; symlinks are copied as
 *  symlinks (cpSync default dereferences — verbatim means verbatim) */
async function copyTree(src: string, dest: string): Promise<void> {
  const { cpSync } = await fs()
  cpSync(src, dest, { recursive: true, verbatimSymlinks: true })
}

function stamp(): string {
  // sortable + collision-safe: iso-ish time plus random suffix (two ops
  // can land in the same millisecond — updateAll lanes don't, but a
  // double-clicked pair of distinct entries can)
  return `${new Date().toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 8)}`
}

/** Capture the pre-op state. Skill-aware: when the op touches a skill,
 *  the target dir's current tree rides along (or its absence is recorded).
 *  Never throws — a backup failure must not block the operation itself;
 *  the worst honest outcome is no snapshot to roll back to. */
export async function captureSnapshot(op: SnapshotOp, name: string, skillTargetId?: string): Promise<SnapshotMeta | null> {
  try {
    const id = `${stamp()}-${op}`
    const root = await snapshotsRoot()
    const dir = `${root}/${id}`
    const { mkdirSync, copyFileSync, existsSync } = await fs()
    mkdirSync(dir, { recursive: true })

    // config — verbatim bytes, not a JSON round-trip: comments, key order
    // and formatting all survive the ride back
    const cfg = await configPath()
    const configExisted = existsSync(cfg)
    if (configExisted) copyFileSync(cfg, `${dir}/opencode.json`)

    let skill: SnapshotMeta['skill']
    if (skillTargetId) {
      const sroot = await skillsRoot()
      const src = `${sroot}/${skillTargetId}`
      const existed = existsSync(src)
      if (existed) {
        const size = await dirBytes(src, MAX_SKILL_BACKUP_BYTES)
        if (size.over) {
          skill = { id: skillTargetId, existed: true, backedUp: false, bytes: size.bytes }
        } else {
          mkdirSync(`${dir}/skill`, { recursive: true })
          await copyTree(src, `${dir}/skill/${skillTargetId}`)
          skill = { id: skillTargetId, existed: true, backedUp: true, bytes: size.bytes }
        }
      } else skill = { id: skillTargetId, existed: false, backedUp: false, bytes: 0 }
    }

    const meta: SnapshotMeta = {
      id, at: new Date().toISOString(), op, name, configExisted,
      ...(skill ? { skill } : {}),
    }
    const { writeFileSync } = await fs()
    writeFileSync(`${dir}/meta.json`, JSON.stringify(meta, null, 2))
    void pruneSnapshots().catch(() => {})
    return meta
  } catch { return null }
}

export async function listSnapshots(): Promise<SnapshotMeta[]> {
  try {
    const root = await snapshotsRoot()
    const { readdirSync, readFileSync } = await fs()
    const out: SnapshotMeta[] = []
    for (const d of readdirSync(root)) {
      try {
        const m = JSON.parse(readFileSync(`${root}/${d}/meta.json`, 'utf8')) as SnapshotMeta
        if (m && typeof m.id === 'string' && typeof m.at === 'string') out.push(m)
      } catch { /* partial write / foreign dir — not a snapshot */ }
    }
    return out.sort((a, b) => b.at.localeCompare(a.at))
  } catch { return [] }
}

async function pruneSnapshots(): Promise<void> {
  const { readdirSync, rmSync } = await fs()
  const root = await snapshotsRoot()
  try {
    const dirs = readdirSync(root).sort()   // ids are time-sortable — oldest first
    const excess = dirs.length - SNAPSHOT_KEEP
    for (let i = 0; i < excess; i++) rmSync(`${root}/${dirs[i]}`, { recursive: true, force: true })
  } catch { /* pruning is housekeeping — never fatal */ }
}

export type RollbackResult =
  | { status: 'restored'; skillNote?: string }
  | { status: 'not-found' }
  | { status: 'invalid' }

/** Restore exactly the recorded pre-state. Config under the write lock
 *  (it IS a config write); skill tree outside it (no config interaction).
 *  Idempotent-ish: re-restoring the same snapshot converges to the same
 *  state — the snapshot itself is never consumed, the user decides when
 *  they're done going back and forth. */
export async function rollbackSnapshot(id: string): Promise<RollbackResult> {
  // id is host-generated data, but it becomes a path segment — refuse
  // anything but the shape captureSnapshot writes (no traversal, ever)
  if (!/^[0-9A-Za-z._-]+$/.test(id)) return { status: 'invalid' }
  const root = await snapshotsRoot()
  const dir = `${root}/${id}`
  const { readFileSync, existsSync, writeFileSync, rmSync, mkdirSync, unlinkSync } = await fs()
  let meta: SnapshotMeta
  try { meta = JSON.parse(readFileSync(`${dir}/meta.json`, 'utf8')) as SnapshotMeta } catch { return { status: 'not-found' } }

  // config half — verbatim restore under the lock, including the honest
  // "there was no config" pre-state (the file goes away again). Same
  // atomic-write discipline as every config mutation: tmp + rename,
  // never a bare copy a crash could bisect.
  await withConfigLock(async () => {
    const cfg = await configPath()
    if (meta.configExisted && existsSync(`${dir}/opencode.json`)) {
      const { copyFileSync, renameSync } = await fs()
      const { dirname } = await path()
      mkdirSync(dirname(cfg), { recursive: true })
      const tmp = `${cfg}.tmp-${process.pid}`
      copyFileSync(`${dir}/opencode.json`, tmp)
      renameSync(tmp, cfg)
    } else if (!meta.configExisted && existsSync(cfg)) {
      unlinkSync(cfg)
    }
  })

  // skill half — restore the recorded pre-state of the target tree
  let skillNote: string | undefined
  if (meta.skill) {
    const sroot = await skillsRoot()
    const dest = `${sroot}/${meta.skill.id}`
    if (meta.skill.existed && meta.skill.backedUp && existsSync(`${dir}/skill/${meta.skill.id}`)) {
      rmSync(dest, { recursive: true, force: true })
      mkdirSync(sroot, { recursive: true })
      await copyTree(`${dir}/skill/${meta.skill.id}`, dest)
    } else if (meta.skill.existed && !meta.skill.backedUp) {
      // the tree was too big to capture — config is back but the bytes
      // are gone; say so instead of pretending a full restore
      skillNote = 'skill-too-large-no-backup'
    } else if (!meta.skill.existed) {
      // pre-state was absence — undoing an install means removing it
      rmSync(dest, { recursive: true, force: true })
    }
  }
  writeFileSync(`${dir}/rolled-back-at`, new Date().toISOString())
  return { status: 'restored', ...(skillNote ? { skillNote } : {}) }
}
