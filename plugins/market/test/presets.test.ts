import { describe, it, expect, beforeAll } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), 'ocm-xdg-presets-'))

const xdg = process.env.XDG_CONFIG_HOME
const cfgDir = join(xdg, 'opencode')
const cfgPath = join(cfgDir, 'opencode.json')
const skillsDir = join(xdg, 'opencode', 'skills')
const parkedDir = join(xdg, 'opencode', 'market-parked')

import { listPresets, savePreset, deletePreset, applyPreset, managedSkillIds } from '../src/presets.js'
import { listSnapshots } from '../src/snapshots.js'

const writeCfg = (plugins: unknown[]) => {
  mkdirSync(cfgDir, { recursive: true })
  writeFileSync(cfgPath, JSON.stringify({ plugins }, null, 2))
}
const readCfg = () => JSON.parse(readFileSync(cfgPath, 'utf8')) as { plugins: unknown[] }
const mkSkill = (id: string, managed = true) => {
  const d = join(skillsDir, id)
  mkdirSync(d, { recursive: true })
  writeFileSync(join(d, 'SKILL.md'), `# ${id}`)
  if (managed) writeFileSync(join(d, '.market-skills.json'), JSON.stringify({ name: `owner/${id}`, paths: [] }))
}
const cleanSkills = () => { rmSync(skillsDir, { recursive: true, force: true }); rmSync(parkedDir, { recursive: true, force: true }) }

beforeAll(() => mkdirSync(cfgDir, { recursive: true }))

describe('presets — save/list/delete', () => {
  it('captures composition verbatim: strings, object entries, market skills', async () => {
    cleanSkills()
    writeCfg(['pkg-a@1.0.0', { package: 'pkg-b@2.0.0', options: { x: 1 } }])
    mkSkill('skill-one')
    mkSkill('user-own-skill', false)   // foreign — no manifest
    const r = await savePreset('work')
    expect(r.status).toBe('saved')
    expect(r.preset?.plugins).toEqual(['pkg-a@1.0.0', { package: 'pkg-b@2.0.0', options: { x: 1 } }])
    expect(r.preset?.skills).toEqual(['skill-one'])   // foreign excluded
    const list = await listPresets()
    expect(list.map(p => p.name)).toContain('work')
  })

  it('re-save overwrites same-name preset', async () => {
    writeCfg(['pkg-c@1.0.0'])
    await savePreset('work')
    const list = await listPresets()
    expect(list.filter(p => p.name === 'work').length).toBe(1)
    expect(list.find(p => p.name === 'work')?.plugins).toEqual(['pkg-c@1.0.0'])
  })

  it('invalid names rejected; delete roundtrips', async () => {
    expect((await savePreset('..')).status).toBe('invalid-name')
    expect((await savePreset('')).status).toBe('invalid-name')
    expect((await deletePreset('work')).status).toBe('deleted')
    expect((await deletePreset('work')).status).toBe('not-found')
  })
})

describe('presets — apply plugin half', () => {
  it('market entries rewritten to preset; foreign entries preserved verbatim', async () => {
    cleanSkills()
    await deletePreset('work').catch(() => {})
    writeCfg(['pkg-a@1.0.0'])
    await savePreset('base')
    // user added things since: another market entry, a foreign object entry
    writeCfg(['pkg-a@1.0.0', 'pkg-b@9.9.9', { package: 'my-local-thing', options: {} }])
    const oracle = new Set(['pkg-a', 'pkg-b'])   // catalog knows both as market entries
    const r = await applyPreset('base', oracle)
    expect(r.status).toBe('applied')
    const cfg = readCfg()
    // pkg-b removed (market-known, not in preset); foreign object untouched
    expect(cfg.plugins).toContain('pkg-a@1.0.0')
    expect(cfg.plugins).not.toContain('pkg-b@9.9.9')
    expect(cfg.plugins.some(e => typeof e === 'object' && (e as { package?: string }).package === 'my-local-thing')).toBe(true)
    await deletePreset('base')
  })

  it('offline fallback: union-of-presets joins the oracle — unknown stays untouched (conservative)', async () => {
    // p1 wants pkg-x only; pkg-y is market evidence ONLY via p2's membership
    writeCfg(['pkg-x@1.0.0'])
    await savePreset('p1')
    writeCfg(['pkg-y@1.0.0'])
    await savePreset('p2')
    // current config: both market entries + a foreign one, catalog unreachable
    writeCfg(['pkg-x@1.0.0', 'pkg-y@1.0.0', 'foreign-z@1.0.0'])
    const r = await applyPreset('p1', new Set())   // empty catalog oracle
    expect(r.status).toBe('applied')
    const cfg = readCfg()
    expect(cfg.plugins).toContain('pkg-x@1.0.0')
    expect(cfg.plugins).not.toContain('pkg-y@1.0.0')   // preset-evidence → market territory → reconciled
    expect(cfg.plugins).toContain('foreign-z@1.0.0')   // unknown origin → never touched on a guess
    await deletePreset('p1')
    await deletePreset('p2')
  })

  it('apply captures a snapshot first — undo-the-apply exists', async () => {
    writeCfg(['pkg-z@1.0.0'])
    await savePreset('snapcheck')
    const before = (await listSnapshots()).length
    writeCfg([])
    await applyPreset('snapcheck', new Set())
    const after = await listSnapshots()
    expect(after.length).toBe(before + 1)
    expect(after[0].op).toBe('preset')
    await deletePreset('snapcheck')
  })

  it('unknown preset reports not-found and touches nothing', async () => {
    writeCfg(['keep-me@1.0.0'])
    const r = await applyPreset('no-such-preset', new Set())
    expect(r.status).toBe('not-found')
    expect(readCfg().plugins).toEqual(['keep-me@1.0.0'])
  })
})

describe('presets — apply skill half (park, never delete)', () => {
  it('not-in-preset managed skills park; in-preset parked ones return; foreign untouched', async () => {
    cleanSkills()
    writeCfg([])
    mkSkill('skill-a')
    mkSkill('skill-b')
    mkSkill('user-own', false)
    // preset contains only skill-a
    writeFileSync(join(xdg, 'opencode', 'market-presets.json'), JSON.stringify({ presets: [
      { name: 'skills-test', at: new Date().toISOString(), plugins: [], skills: ['skill-a'] },
    ] }))
    const r = await applyPreset('skills-test', new Set())
    expect(r.status).toBe('applied')
    expect(existsSync(join(skillsDir, 'skill-a'))).toBe(true)
    expect(existsSync(join(skillsDir, 'skill-b'))).toBe(false)   // parked away
    expect(existsSync(join(parkedDir, 'skill-b', 'SKILL.md'))).toBe(true)   // bytes intact
    expect(existsSync(join(skillsDir, 'user-own'))).toBe(true)   // foreign never moves
    expect(r.parked).toEqual(['skill-b'])
    // switch to a preset that wants skill-b back
    writeFileSync(join(xdg, 'opencode', 'market-presets.json'), JSON.stringify({ presets: [
      { name: 'skills-test', at: new Date().toISOString(), plugins: [], skills: ['skill-a'] },
      { name: 'with-b', at: new Date().toISOString(), plugins: [], skills: ['skill-a', 'skill-b'] },
    ] }))
    const r2 = await applyPreset('with-b', new Set())
    expect(r2.unparked).toEqual(['skill-b'])
    expect(existsSync(join(skillsDir, 'skill-b', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(parkedDir, 'skill-b'))).toBe(false)
    await deletePreset('skills-test')
    await deletePreset('with-b')
  })

  it('never-installed preset members report missing honestly', async () => {
    cleanSkills()
    writeCfg([])
    mkSkill('only-this')
    writeFileSync(join(xdg, 'opencode', 'market-presets.json'), JSON.stringify({ presets: [
      { name: 'wants-more', at: new Date().toISOString(), plugins: [], skills: ['only-this', 'ghost-skill'] },
    ] }))
    const r = await applyPreset('wants-more', new Set())
    expect(r.missingSkills).toEqual(['ghost-skill'])
    await deletePreset('wants-more')
  })

  it('managedSkillIds sees only manifest-carrying dirs', async () => {
    cleanSkills()
    mkSkill('managed-yes')
    mkSkill('managed-no', false)
    expect(await managedSkillIds()).toEqual(['managed-yes'])
  })
})
