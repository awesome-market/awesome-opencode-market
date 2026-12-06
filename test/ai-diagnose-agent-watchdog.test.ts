/** bin/ai-diagnose-agent.sh stall-watchdog regression tests.
 *  The production flood came from macOS `date -j` reading GitHub's UTC `Z`
 *  stamp in local time: on a CST machine even a just-created run looked 8h
 *  old, so every 60s diagnose tick dispatched catalog/docket/verify again.
 *  These tests drive the real agent script with AGENT_WATCHDOG_ONCE=1 and a
 *  fake `gh` binary — no network, no real workflow dispatch. */
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const REPO = join(__dirname, '..')
const SCRIPT = join(REPO, 'bin', 'ai-diagnose-agent.sh')
const WFS = ['catalog.yml', 'docket.yml', 'verify.yml']

const iso = (msAgo: number): string =>
  new Date(Date.now() - msAgo).toISOString().replace(/\.\d{3}Z$/, 'Z')

function harness() {
  const root = mkdtempSync(join(tmpdir(), 'aid-agent-'))
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const scenario = join(root, 'scenario')
  mkdirSync(home, { recursive: true })
  mkdirSync(bin)
  mkdirSync(scenario)
  const dispatches = join(root, 'dispatches')
  const gh = join(bin, 'gh')
  writeFileSync(gh, `#!/bin/bash
set -u
if [ "\${1:-} \${2:-}" = "run list" ]; then
  wf=""
  prev=""
  for a in "$@"; do
    if [ "$prev" = "--workflow" ]; then wf="$a"; fi
    prev="$a"
  done
  [ -f "$GH_SCENARIO/$wf.meta" ] && cat "$GH_SCENARIO/$wf.meta"
  exit 0
fi
if [ "\${1:-} \${2:-}" = "workflow run" ]; then
  printf '%s\\n' "\${3:-}" >> "$GH_DISPATCHES"
  exit 0
fi
exit 1
`, { mode: 0o755 })
  const env = {
    ...process.env,
    HOME: home,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    AGENT_WATCHDOG_ONCE: '1',
    GH_SCENARIO: scenario,
    GH_DISPATCHES: dispatches,
    TZ: 'Asia/Shanghai',
  }
  const run = () => {
    const r = spawnSync('bash', [SCRIPT], { env, encoding: 'utf8', timeout: 20_000 })
    return { code: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` }
  }
  const setRuns = (createdAt: string, status = 'completed') => {
    for (const wf of WFS) writeFileSync(join(scenario, `${wf}.meta`), `${createdAt}\t${status}\n`)
  }
  const dispatched = () => existsSync(dispatches)
    ? readFileSync(dispatches, 'utf8').split('\n').filter(Boolean)
    : []
  return { run, setRuns, dispatched, root }
}

describe('ai-diagnose-agent.sh — stall-watchdog', () => {
  it('fresh UTC run under a CST local clock does NOT dispatch — Z is parsed as UTC', () => {
    const h = harness()
    h.setRuns(iso(5 * 60_000), 'completed')
    const r = h.run()
    expect(r.code).toBe(0)
    expect(h.dispatched()).toEqual([])
  })

  it('stale completed runs dispatch once per workflow; the local cooldown blocks a second tick', () => {
    const h = harness()
    h.setRuns(iso(3 * 3600_000), 'completed')
    expect(h.run().code).toBe(0)
    expect(h.dispatched().sort()).toEqual([...WFS].sort())
    expect(h.run().code).toBe(0)
    expect(h.dispatched()).toHaveLength(3)   // API lag must not mint a second wave
  })

  it('an active run suppresses dispatch even when its createdAt is older than the stall window', () => {
    const h = harness()
    h.setRuns(iso(4 * 3600_000), 'in_progress')
    expect(h.run().code).toBe(0)
    expect(h.dispatched()).toEqual([])
  })

  it('an unparseable remote timestamp fails closed — no guessed clock, no dispatch', () => {
    const h = harness()
    h.setRuns('not-a-date', 'completed')
    const r = h.run()
    expect(r.code).toBe(0)
    expect(r.out).toContain('unparseable createdAt')
    expect(h.dispatched()).toEqual([])
  })
})
