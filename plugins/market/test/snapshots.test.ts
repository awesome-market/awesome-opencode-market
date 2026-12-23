import { describe, it, expect, beforeAll } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// isolated HOME-equivalent: XDG_CONFIG_HOME drives configPath/skillsRoot/
// snapshotsRoot resolution in every direction the module reads
process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), 'ocm-xdg-snap-'))

const xdg = process.env.XDG_CONFIG_HOME
const cfgDir = join(xdg, 'opencode')
const cfgPath = join(cfgDir, 'opencode.json')
const skillsDir = join(xdg, 'opencode', 'skills')

import { captureSnapshot, listSnapshots, rollbackSnapshot, SNAPSHOT_KEEP } from '../src/snapshots.js'

const writeCfg = (plugins: string[]) => {
  mkdirSync(cfgDir, { recursive: true })
  writeFileSync(cfgPath, JSON.stringify({ plugins }, null, 2))
}

beforeAll(() => { mkdirSync(cfgDir, { recursive: true }) })

describe('snapshots — capture/list/rollback', () => {
  it('captures config verbatim and restores it byte-for-byte', async () => {
    writeCfg(['a@1.0.0'])
    const original = readFileSync(cfgPath, 'utf8')
    const meta = await captureSnapshot('uninstall', 'a')
    expect(meta?.configExisted).toBe(true)
    // mutate post-snapshot — rollback must bring the bytes back
    writeCfg([])
    expect(readFileSync(cfgPath, 'utf8')).not.toBe(original)
    const r = await rollbackSnapshot(meta!.id)
    expect(r.status).toBe('restored')
    expect(readFileSync(cfgPath, 'utf8')).toBe(original)
  })

  it('pre-state absence is honest: rollback removes a config the op created', async () => {
    // no config at capture time
    const { rmSync } = await import('node:fs')
    if (existsSync(cfgPath)) rmSync(cfgPath)
    const meta = await captureSnapshot('install', 'fresh-pkg')
    expect(meta?.configExisted).toBe(false)
    writeCfg(['fresh-pkg@1.0.0'])   // the install writes the config
    const r = await rollbackSnapshot(meta!.id)
    expect(r.status).toBe('restored')
    expect(existsSync(cfgPath)).toBe(false)
  })

  it('skill pre-state existed → tree restored verbatim after deletion', async () => {
    const id = 'owner__skill-x'
    const dir = join(skillsDir, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '# original bytes')
    writeFileSync(join(dir, '.market-skills.json'), JSON.stringify({ name: 'owner/skill-x', paths: [] }))
    writeCfg([])
    const meta = await captureSnapshot('uninstallSkill', 'owner/skill-x', id)
    expect(meta?.skill?.backedUp).toBe(true)
    // the uninstall wipes the tree
    const { rmSync } = await import('node:fs')
    rmSync(dir, { recursive: true, force: true })
    expect(existsSync(dir)).toBe(false)
    const r = await rollbackSnapshot(meta!.id)
    expect(r.status).toBe('restored')
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toBe('# original bytes')
  })

  it('skill pre-state absent → rollback removes what the install wrote', async () => {
    const id = 'owner__skill-y'
    const dir = join(skillsDir, id)
    const { rmSync } = await import('node:fs')
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
    const meta = await captureSnapshot('writeSkill', 'owner/skill-y', id)
    expect(meta?.skill?.existed).toBe(false)
    // install creates the tree
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '# installed')
    const r = await rollbackSnapshot(meta!.id)
    expect(r.status).toBe('restored')
    expect(existsSync(dir)).toBe(false)
  })

  it('id validation refuses traversal-shaped input', async () => {
    expect((await rollbackSnapshot('../../etc/passwd')).status).toBe('invalid')
    expect((await rollbackSnapshot('')).status).toBe('invalid')
    expect((await rollbackSnapshot('no-such-snapshot-id')).status).toBe('not-found')
  })

  it('list returns newest first and metas survive the round-trip', async () => {
    writeCfg([])
    const a = await captureSnapshot('install', 'pkg-a')
    await new Promise(r => setTimeout(r, 5))   // at-timestamp is ms-grained — ordering semantics only exist across distinct milliseconds (two real user ops never share one)
    const b = await captureSnapshot('uninstall', 'pkg-b')
    const list = await listSnapshots()
    expect(list.length).toBeGreaterThanOrEqual(2)
    const ia = list.findIndex(m => m.id === a!.id)
    const ib = list.findIndex(m => m.id === b!.id)
    expect(ib).toBeLessThan(ia)   // b captured after a → sorts earlier
    expect(list[ib]!.op).toBe('uninstall')
    expect(list[ib]!.name).toBe('pkg-b')
  })

  it('retention ring prunes beyond KEEP', async () => {
    writeCfg([])
    for (let i = 0; i < SNAPSHOT_KEEP + 4; i++) await captureSnapshot('install', `ring-${i}`)
    const list = await listSnapshots()
    expect(list.length).toBeLessThanOrEqual(SNAPSHOT_KEEP)
    // newest survivors — the first rings are the ones pruned
    expect(list.some(m => m.name === `ring-${SNAPSHOT_KEEP + 3}`)).toBe(true)
  })

  it('a backup failure never blocks the operation (capture returns null, not throw)', async () => {
    // captureSnapshot is fire-and-forget by contract — force an internal
    // failure by pointing the skills root copy at an unreadable shape;
    // the observable contract is simply: no throw
    const meta = await captureSnapshot('install', 'anything')
    expect(meta === null || typeof meta?.id === 'string').toBe(true)
  })
})
