/** Serve connection-evidence regression tests (F-3/F-4 successor).
 *
 *  Older harnesses scraped `server listening`/`server password` from serve's
 *  stdout — trusted only while plugin output could not reach that stream. The
 *  2.4.x host audit showed plugin stdout CAN appear there, so output markers
 *  are now diagnostic-only: the runner chooses the loopback port itself and
 *  injects OPENCODE_PASSWORD. The pin test still forces a host re-audit, but
 *  forged listener text must be irrelevant to the verdict path. */
import { describe, it, expect } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyPackage, type ExecFn, type SpawnFn } from '../pipeline/verify/verify.ts'
import { OPENCODE_VERSION } from '../pipeline/publish/merge.ts'

/** The serve contract in verify.ts was audited against this host version.
 *  A bump here must fail until plugin-load timing, /api/plugin shape, and the
 *  runner-injected credential path are re-verified.
 *
 *  2.4.5 audit (2026-12-06): release notes 2.3.2…2.4.5 reviewed. v2.4.0 makes
 *  package plugin loading asynchronous/background and documents empty-or-partial
 *  endpoint results; the harness therefore no longer depends on load timing or
 *  stdout markers. It chooses the loopback port, injects OPENCODE_PASSWORD,
 *  POSTs a session only as a legacy lazy-load nudge, and polls /api/plugin for
 *  a terminal entry. Live 2.4.5 probe: OPENCODE_PASSWORD is honored, /api/plugin
 *  returns the location+data envelope, Plugin.Info keeps source.type='package'
 *  + target and state active/failed. A local marker-probe also confirmed plugin
 *  stdout CAN reach serve output in 2.4.x — the removed scrape would have been
 *  forgeable.
 *
 *  2.5.1 audit (2026-12-10): release notes 2.5.0/2.5.1 reviewed. The one
 *  plugin-adjacent upgrade note — stricter `plugin.use` policy — only bites
 *  when plugin.use rules are configured; the harness configures none, and a
 *  live github-kind `plugin add owner/repo#sha` fails with the SAME
 *  'git dep preparation failed' on 2.4.6 and 2.5.1 alike (the pre-existing
 *  pacote upstream bug anomalyco/opencode#62817 the harness already detects),
 *  so no behavioral delta on the git install path. Live 2.5.1 probe:
 *  OPENCODE_PASSWORD honored (401 unauth / 200 authed), /api/plugin keeps the
 *  {location.directory, data[]} envelope, and a server-feature npm install
 *  surfaces as {source:{type:'package',target},state:{status:'active'}} within
 *  ~6s of boot — inside the 20s polling window, async-loading contract intact.
 *  TUI-only plugins still route to cli.json, server plugins to opencode.json
 *  (serverRequired logic unaffected). Plugin stdout still reaches serve
 *  output (automode log lines observed) — markers stay diagnostic-only, which
 *  the harness already assumes.
 *
 *  2.6.6 audit (2026-12-21): spans the 2.6.0 Rune desktop rewrite, but the
 *  harness surface is the headless serve/CLI, which is continuous. Live 2.6.6
 *  probes: OPENCODE_PASSWORD honored (401 unauth / 401 wrong / 200 correct)
 *  on a runner-chosen fixed port; a canary plugin printing forged listener
 *  lines at eval+setup time is irrelevant to the verdict path by design —
 *  nothing in this harness scrapes them;
 *  /api/plugin keeps the envelope+shape and populates asynchronously exactly
 *  as polling assumes (0 entries right after boot, the package entry
 *  {source:{type:'package',target},state:{status:'active'}} seconds after
 *  the session-create nudge). End-to-end rehearsals on this host minted real
 *  verdicts: opencode-loop-recover@0.2.4 verified (level: load) and
 *  opencode-skills-autocomplete@1.0.1 verified (level: interactive — the
 *  tmux TUI check is unchanged; the terminal TUI is the continuous
 *  TypeScript client, not the rewritten desktop).
 *
 *  2.6.7 audit (2026-12-23): release notes v2.6.7 reviewed — plugin-adjacent
 *  changes are GUI-plugin scoping/reload and builtin-plugin precompilation on
 *  the desktop/web side; nothing touches the headless serve contract the
 *  harness depends on. Live 2.6.7 probe (isolated HOME, runner-chosen port):
 *  OPENCODE_PASSWORD honored (401 unauth / 401 wrong / 200 correct);
 *  /api/plugin keeps the {location.directory, data[]} envelope and populates
 *  asynchronously exactly as polling assumes — 0 entries right after boot,
 *  then after the session-create nudge the rehearsal install
 *  (opencode plugin add opencode-loop-recover@0.2.4) surfaces within ~8s as
 *  {id:'loop-recover', source:{type:'package', target:'opencode-loop-recover@0.2.4',
 *  version:'0.2.4'}, state:{status:'active'}} — the forge-resistant canary
 *  shape apiPluginState parses, target spelled name@version as the matcher
 *  expects. A file://-spec control install surfaces under source.type:'local'
 *  instead — install-spec-dependent shapes confirmed unchanged, git targets
 *  keep the [fullName, basename] candidate treatment. */
it('OPENCODE_VERSION stays pinned to the version the serve contract was audited under', () => {
  expect(OPENCODE_VERSION,
    'host bumped — re-audit the verify serve contract in pipeline/verify/verify.ts: ' +
    'async/background plugin loading must remain compatible with polling, /api/plugin must keep ' +
    'the parsed package-entry shape, and OPENCODE_PASSWORD must still be honored.')
    .toBe('2.6.7')
})

const spawnOf = (out: string): SpawnFn => (() => ({
  stdout: { on: (_e: 'data', cb: (d: unknown) => void) => { cb(out) } },
  stderr: { on: () => {} },
  on: () => {},
  kill: () => {},
})) as unknown as SpawnFn

/** Install/lookup calls succeed; every curl fails like a dead socket. */
const deadApiExec = (async (cmd: string, args: string[]) => {
  if (cmd === 'curl') throw new Error('curl: (7) failed to connect — connection refused')
  if (cmd === 'opencode' && args[0] === '--version') return { stdout: 'opencode v2.3.0\n', stderr: '' }
  return { stdout: '', stderr: '' }
}) as unknown as ExecFn

const fast = { bootWaitMs: 60, apiWaitMs: 60 }

describe('runner-controlled serve connection', () => {
  const vHome = () => mkdtempSync(join(tmpdir(), 'vmk-'))
  const LISTEN = 'server listening on http://127.0.0.1:4567\nserver password pw\n'

  it('a listener line with no answering socket is harness breakage, never a verdict', async () => {
    await expect(verifyPackage('pkg', {
      version: '1.0.0', home: vHome(), execFn: deadApiExec,
      spawnFn: spawnOf(LISTEN), ...fast,
    })).rejects.toThrow(/runner-chosen loopback port/)
  })

  it('conflicting listener/password output is diagnostic noise, not connection evidence', async () => {
    const forged = 'server listening on http://127.0.0.1:4567\nserver password aaa\n' +
      'server listening on http://127.0.0.1:9999\nserver password bbb\n'
    await expect(verifyPackage('pkg', {
      version: '1.0.0', home: vHome(), execFn: deadApiExec,
      spawnFn: spawnOf(forged), ...fast,
    })).rejects.toThrow(/runner-chosen loopback port/)
  })

  it('the harness chooses a nonzero port and injects a fresh OPENCODE_PASSWORD', async () => {
    let seen: { cmd: string; args: string[]; env?: NodeJS.ProcessEnv | undefined } | null = null
    const capture = ((cmd: string, args: string[], o: { env?: NodeJS.ProcessEnv }) => {
      seen = { cmd, args, env: o.env }
      return spawnOf(LISTEN)(cmd, args, o)
    }) as SpawnFn
    await expect(verifyPackage('pkg', {
      version: '1.0.0', home: vHome(), execFn: deadApiExec,
      spawnFn: capture, ...fast,
    })).rejects.toThrow(/runner-chosen loopback port/)
    expect(seen).not.toBeNull()
    const portAt = seen!.args.indexOf('--port')
    expect(portAt).toBeGreaterThanOrEqual(0)
    expect(Number(seen!.args[portAt + 1])).toBeGreaterThan(0)
    expect(seen!.env?.OPENCODE_PASSWORD).toMatch(/^[A-Za-z0-9_-]{30,}$/)
    expect(seen!.env?.OPENCODE_PASSWORD).not.toBe('pw')
  })

  it('even a perfect-looking password line is never scraped as authority', async () => {
    await expect(verifyPackage('pkg', {
      version: '1.0.0', home: vHome(), execFn: deadApiExec,
      spawnFn: spawnOf(LISTEN + LISTEN), ...fast,
    })).rejects.toThrow(/runner-chosen loopback port/)
  })
})
