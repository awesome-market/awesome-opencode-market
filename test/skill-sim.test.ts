/** Client-install simulation regression: the structure check must fail layouts
 *  the market client cannot install, even when a parseable SKILL.md exists in
 *  the tarball (the 2026-12 drift — member-scan passed `.opencode/skill`
 *  singular while every real install reported 'no loadable skill').
 *  These tests run the sim for real: esbuild bundles the client's actual
 *  installSkillTar, node executes it against real tarballs on disk. */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkClientInstall, type ExecFn } from '../pipeline/verify/verify.ts'

const execReal = promisify(execFile) as unknown as ExecFn
const SKILL = '---\nname: x\ndescription: d\n---\nbody'

/** Build a real gzipped tarball from a {path: body} map, codeload-style
 *  (single wrapper dir) or npm-style (package/ prefix) — system tar, no deps. */
function mkTgz(files: Record<string, string>): string {
  const src = mkdtempSync(join(tmpdir(), 'simsrc-'))
  for (const [p, body] of Object.entries(files)) {
    const fp = join(src, p)
    mkdirSync(join(fp, '..'), { recursive: true })
    writeFileSync(fp, body)
  }
  const tgz = join(src, 'p.tgz')
  const top = Object.keys(files)[0]!.split('/')[0]!
  execFileSync2('tar', ['czf', tgz, '-C', src, top])
  return tgz
}
import { execFileSync } from 'node:child_process'
function execFileSync2(cmd: string, args: string[]): void { execFileSync(cmd, args) }

describe('checkClientInstall — real client install simulation', () => {
  const run = (tgz: string) => {
    const home = mkdtempSync(join(tmpdir(), 'simhome-'))
    return checkClientInstall(tgz, execReal, home, 'o/repo').finally(() => rmSync(home, { recursive: true, force: true }))
  }

  it('singular .opencode/skill layout installs — the browser-v2 regression', async () => {
    const tgz = mkTgz({
      'repo-abc/.opencode/skill/browser-automation/SKILL.md': SKILL,
      'repo-abc/README.md': 'readme',
    })
    expect((await run(tgz)).ok).toBe(true)
  })

  it('plural .opencode/skills layout installs', async () => {
    const tgz = mkTgz({
      'repo-abc/.opencode/skills/x/SKILL.md': SKILL,
      'repo-abc/README.md': 'readme',
    })
    expect((await run(tgz)).ok).toBe(true)
  })

  it('visible nested layouts install without a lift — opencode discovers them recursively', async () => {
    // src/x needs no lift: the source root scan descends grouping dirs.
    // (The pre-fix client gate falsely failed this — fixed in the same round
    // because the sim would otherwise mint failures for a client bug.)
    const tgz = mkTgz({
      'repo-abc/src/x/SKILL.md': SKILL,
      'repo-abc/README.md': 'readme',
    })
    expect((await run(tgz)).ok).toBe(true)
  })

  it('a SKILL.md in a hidden non-lifted nest FAILS even though the member scan passes it', async () => {
    // `.github` is not in the lift nests AND dotdirs are invisible to
    // opencode discovery — genuinely uninstallable. checkSkillTgz passes
    // this tarball: it is exactly the browser-v2 class of false-verified.
    const tgz = mkTgz({
      'repo-abc/.github/skills/x/SKILL.md': SKILL,
      'repo-abc/README.md': 'readme',
    })
    const r = await run(tgz)
    expect(r.ok).toBe(false)
    expect(r.log).toContain('no loadable skill')
  })

  it('root SKILL.md installs as a package-level skill', async () => {
    const tgz = mkTgz({
      'repo-abc/SKILL.md': SKILL,
      'repo-abc/README.md': 'readme',
    })
    expect((await run(tgz)).ok).toBe(true)
  })

  it('a corrupt tarball fails as a package verdict, not a harness throw', async () => {
    const home = mkdtempSync(join(tmpdir(), 'simhome-'))
    const tgz = join(home, 'bad.tgz')
    writeFileSync(tgz, 'not a gzip at all')
    const r = await checkClientInstall(tgz, execReal, home, 'o/repo')
    expect(r.ok).toBe(false)
    rmSync(home, { recursive: true, force: true })
  })
})
