import { describe, it, expect } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyPackage, mineErrors, type SpawnFn, type ExecFn } from '../pipeline/verify/verify.ts'

/** Coordinated spawn+curl rig for serve-death attribution tests. The spawn
 *  fake registers each serve by its --port; the curl fake answers per-port
 *  according to the scenario. `verify-ctl-` in the cwd marks the control
 *  probe's serve — the plugin-free counterfactual the attribution keys on. */
function deathRig(cfg: {
  pluginOutput: string
  /** plugin serve answers exactly one boot probe, then every probe fails
   *  (the host process is dead — plugin killed it during async load) */
  pluginDiesAfterBoot: boolean
  /** curl to the plugin port never connects at all (never-boot death) */
  pluginNeverAnswers?: boolean
  controlHealthy: boolean
}): { spawnFn: SpawnFn; execFn: ExecFn } {
  const procs = new Map<number, { exits: ((a?: unknown, b?: unknown) => void)[]; ctl: boolean }>()
  const spawnFn = ((_cmd: string, args: string[], o: { cwd?: string }) => {
    const ctl = (o?.cwd ?? '').includes('verify-ctl-')
    const port = Number(args[args.indexOf('--port') + 1])
    const rec = { exits: [] as ((a?: unknown, b?: unknown) => void)[], ctl }
    procs.set(port, rec)
    if (ctl && !cfg.controlHealthy) {
      // environment death is process death: a broken sandbox/host kills the
      // control serve outright — the dead flag, not probe silence, is the
      // primary signal the hold loop keys on
      queueMicrotask(() => rec.exits.forEach(cb => cb(1, null)))
    }
    return {
      stdout: { on: (_e: 'data', cb: (d: unknown) => void) => { if (!ctl) cb(cfg.pluginOutput) } },
      stderr: { on: () => {} },
      on: (ev: string, cb: (a?: unknown, b?: unknown) => void) => { if (ev === 'exit') rec.exits.push(cb) },
      kill: () => {},
    }
  }) as unknown as SpawnFn

  const bootedPorts = new Set<number>()
  const execFn = (async (cmd: string, args: string[]) => {
    if (args[0] === '--version') return { stdout: 'opencode v2.6.6', stderr: '' }
    if (cmd !== 'curl') return { stdout: '', stderr: '' }
    const port = Number(String(args.at(-1)).match(/127\.0\.0\.1:(\d+)/)?.[1])
    const rec = procs.get(port)
    if (!rec) throw new Error('connection refused')
    if (rec.ctl) {
      if (cfg.controlHealthy) return { stdout: '200', stderr: '' }
      throw new Error('connection refused')
    }
    if (cfg.pluginNeverAnswers) throw new Error('connection refused')
    if (!bootedPorts.has(port)) {
      bootedPorts.add(port)
      if (cfg.pluginDiesAfterBoot) {
        // the async plugin load finishes — and takes the host down with it
        const exits = rec.exits
        queueMicrotask(() => exits.forEach(cb => cb(1, null)))
      }
      return { stdout: '200', stderr: '' }
    }
    throw new Error('connection refused')
  }) as unknown as ExecFn
  return { spawnFn, execFn }
}

const vHome = () => mkdtempSync(join(tmpdir(), 'vh-'))

describe('serve-death attribution', () => {
  it('mineErrors prioritises plugin-mentioning lines and bounds the block', () => {
    const { errLines, pkgErr } = mineErrors(
      'noise\nleap: unknown command "serve"\nmore noise',
      'info line\nerror: unrelated ambient',
      ['@redfoxxo/leap', 'leap'])
    expect(pkgErr.some(l => l.includes('unknown command'))).toBe(true)
    expect(errLines).toContain('unknown command')
    expect(errLines.length).toBeLessThanOrEqual(1400)
  })

  it('postboot death + healthy control → failed/load verdict, not a harness throw', async () => {
    const { spawnFn, execFn } = deathRig({
      pluginOutput: 'server listening\nFailed to start bot: Missing required environment variable: TELEGRAM_BOT_TOKEN\n',
      pluginDiesAfterBoot: true,
      controlHealthy: true,
    })
    const r = await verifyPackage('omo-telegram-bot', {
      home: vHome(), execFn, spawnFn, apiWaitMs: 120, controlHoldMs: 20 })
    expect(r.status).toBe('failed')
    expect(r.level).toBe('load')
    expect(r.logExcerpt).toContain('terminates the opencode host process')
    expect(r.logExcerpt).toContain('control serve without the plugin stayed healthy')
    expect(r.logExcerpt).toContain('Missing required environment variable')
    expect(r.logExcerpt).toContain('exit code 1')
  })

  it('postboot death + control also dies → harness throw (environment not exonerated)', async () => {
    const { spawnFn, execFn } = deathRig({
      pluginOutput: 'server listening\n',
      pluginDiesAfterBoot: true,
      controlHealthy: false,
    })
    await expect(verifyPackage('x', {
      home: vHome(), execFn, spawnFn, apiWaitMs: 120, bootWaitMs: 60, controlHoldMs: 20 }))
      .rejects.toThrow('serve stopped answering /api/plugin after the boot probe')
  })

  it('never-boot death + plugin fingerprint + healthy control → failed/load verdict', async () => {
    const { spawnFn, execFn } = deathRig({
      pluginOutput: 'server listening on http://127.0.0.1:1\nleap: unknown command "serve". Usage: leap (MCP server on stdio)\n',
      pluginDiesAfterBoot: false,
      pluginNeverAnswers: true,
      controlHealthy: true,
    })
    const r = await verifyPackage('@redfoxxo/leap', {
      home: vHome(), execFn, spawnFn, bootWaitMs: 60, controlHoldMs: 20 })
    expect(r.status).toBe('failed')
    expect(r.level).toBe('load')
    expect(r.logExcerpt).toContain('terminates the opencode host process')
    expect(r.logExcerpt).toContain('unknown command')
  })

  it('never-boot death + NO plugin fingerprint → harness throw even with healthy control', async () => {
    // a silent death before the first probe is indistinguishable from startup
    // infra loss (port race, bind failure) — the 2025-11-04 doctrine: never
    // convict a package on ambiguous evidence. Control health is irrelevant;
    // the evidence gate fails first.
    const { spawnFn, execFn } = deathRig({
      pluginOutput: 'server listening on http://127.0.0.1:1\n',
      pluginDiesAfterBoot: false,
      pluginNeverAnswers: true,
      controlHealthy: true,
    })
    await expect(verifyPackage('silentkiller', {
      home: vHome(), execFn, spawnFn, bootWaitMs: 60, controlHoldMs: 20 }))
      .rejects.toThrow('serve never answered the runner-chosen loopback port')
  })

  it('never-boot death + plugin fingerprint + control dies → harness throw', async () => {
    const { spawnFn, execFn } = deathRig({
      pluginOutput: 'gitbot: error: unknown command "serve"\n',
      pluginDiesAfterBoot: false,
      pluginNeverAnswers: true,
      controlHealthy: false,
    })
    await expect(verifyPackage('@gitbot-hq/gitbot', {
      home: vHome(), execFn, spawnFn, bootWaitMs: 60, controlHoldMs: 20 }))
      .rejects.toThrow('serve never answered the runner-chosen loopback port')
  })

  it('evidence in the host log file (not just serveOut) satisfies the boot fingerprint gate', async () => {
    // plugin fingerprint can land in the opencode log rather than serve
    // output — the gate reads both, matching the excerpt mining
    const { spawnFn, execFn } = deathRig({
      pluginOutput: 'server listening\n',
      pluginDiesAfterBoot: false,
      pluginNeverAnswers: true,
      controlHealthy: true,
    })
    const home = vHome()
    // pre-seed the log file the harness reads post-cleanup: data/log/…
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(join(home, 'data', 'opencode', 'log'), { recursive: true })
    writeFileSync(join(home, 'data', 'opencode', 'log', 'opencode.log'),
      'schema-memory: error: too many arguments for ui — fatal plugin load\n')
    const r = await verifyPackage('schema-memory', {
      home, execFn, spawnFn, bootWaitMs: 60, controlHoldMs: 20 })
    expect(r.status).toBe('failed')
    expect(r.level).toBe('load')
  })
})
