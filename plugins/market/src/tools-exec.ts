/**
 * Install execution for the agent-tool path. Deviation from design §7
 * (single executeInstall sink), decided at implementation time: the RPC
 * handlers' spawn machinery is inseparable from their progress-event /
 * cancelJob plumbing, so extraction would not be a pure move. Instead both
 * sides orchestrate over the SAME security primitives — pin recheck
 * (assertApprovedPin), restricted spawn env, config-lock dedupe, bounded
 * tarball reads, integrity gates — which is where the invariants actually
 * live. rpc.ts stays untouched; this module is the tool-side orchestration.
 */
import { spawn } from 'node:child_process'
import { assertApprovedPin, installPlan, gitPinRef, fetchPkgVersionMeta, skillTarget, readBodyBounded, assertFetchFinalUrl, type MarketEntry, type MarketIndex } from './catalog.js'
import { installSkillTar, MAX_SKILL_TGZ } from './skill-install.js'
import { restrictedEnv, configPath, readJson, writeJsonAtomic, pluginEntries, withConfigLock, skillsRoot, skillId } from './hostx.js'
import { ensureNpmRoute, registryEnvOverlay } from './netx.js'
import { dedupeToSpec } from './spec.js'
import { captureSnapshot } from './snapshots.js'

export interface ExecOutcome {
  ok: boolean
  detail: string
}

/** `opencode plugin add <spec>` — pinned bytes only, restricted env
 *  (ambient secrets stripped; proxy variables DO pass through — users
 *  behind a proxy need them, and byte integrity is content-anchored),
 *  mirror-routed when direct npm is unreachable, 90s watchdog. Returns
 *  failure detail instead of throwing so the tool can compose partial-
 *  outcome reporting for dual-payload entries. */
export async function runPluginAdd(spec: string, signal?: AbortSignal): Promise<ExecOutcome> {
  await ensureNpmRoute()
  return new Promise(res => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn('opencode', ['plugin', 'add', spec], { env: restrictedEnv(registryEnvOverlay()) })
    } catch (x) { res({ ok: false, detail: `spawn failed: ${String(x).slice(0, 200)}` }); return }
    const lines: string[] = []
    const cap = (d: Buffer) => { if (lines.length < 40) lines.push(String(d).trim().slice(0, 300)) }
    child.stdout?.on('data', cap)
    child.stderr?.on('data', cap)
    const kill = setTimeout(() => { child.kill('SIGTERM') }, 90_000)
    const onAbort = () => child.kill('SIGTERM')
    signal?.addEventListener('abort', onAbort, { once: true })
    child.on('close', code => {
      clearTimeout(kill)
      signal?.removeEventListener('abort', onAbort)
      if (signal?.aborted) { res({ ok: false, detail: 'cancelled by user' }); return }
      if (code === 0) res({ ok: true, detail: 'installed' })
      else res({ ok: false, detail: `opencode plugin add exited ${code ?? '?'}: ${lines.filter(Boolean).slice(-4).join(' | ') || 'no output'}`.slice(0, 400) })
    })
    child.on('error', x => {
      clearTimeout(kill)
      signal?.removeEventListener('abort', onAbort)
      res({ ok: false, detail: `spawn error: ${String(x).slice(0, 200)}` })
    })
  })
}

/** config dedupe after a successful add — the cli APPENDS; duplicate
 *  same-name specs in other forms must collapse onto the pinned spec.
 *  Identical discipline to the rpc handler's locked RMW. */
export async function dedupeConfigTo(spec: string): Promise<void> {
  await withConfigLock(async () => {
    const cfg = await configPath()
    const d = await readJson(cfg)
    d.plugins = dedupeToSpec(pluginEntries(d), spec)
    await writeJsonAtomic(cfg, d)
  })
}

/** skill-half install — same resolution/integrity discipline as the rpc
 *  writeSkill handler: github route pins the scanned tree sha via codeload,
 *  npm route anchors the catalog/packument integrity; bounded download;
 *  fail-closed mismatch. */
export async function runSkillInstall(entry: MarketEntry, signal?: AbortSignal): Promise<ExecOutcome> {
  const plan = installPlan(entry)
  let url: string
  let integrity: string | null = null
  if (plan.skill === 'github') {
    url = `https://codeload.github.com/${entry.source!.repo}/tar.gz/${gitPinRef(entry.source?.version)}`
  } else if (plan.skill === 'npm') {
    const ver = entry.latestVersion
    if (!ver) return { ok: false, detail: 'no approved version to install' }
    const meta = await fetchPkgVersionMeta(entry.name, ver)
    if (!meta.tarball) return { ok: false, detail: `no tarball for v${ver}` }
    url = meta.tarball
    integrity = skillTarget(entry.latestVersion, entry.integrity, meta.integrity, undefined).integrity
  } else return { ok: false, detail: 'no skill part to install' }
  const res = await fetch(url, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000) })
  if (!res.ok) return { ok: false, detail: `skill fetch failed: ${res.status}` }
  assertFetchFinalUrl(res, 'skill tarball')
  const bytes = await readBodyBounded(res, MAX_SKILL_TGZ, 'skill tarball')
  const { integrityMatches } = await import('./catalog.js')
  const ok = await integrityMatches(bytes, integrity)
  if (ok === false) return { ok: false, detail: 'integrity mismatch — downloaded bytes do not match the reviewed artifact' }
  await captureSnapshot('writeSkill', entry.name, skillId(entry.name))
  const msg = await installSkillTar({ name: entry.name, gzipped: bytes, root: await skillsRoot() })
  return { ok: true, detail: msg }
}

/** full plugin-half flow: fresh-pin recheck against the live catalog (a
 *  version concern'd inside the client TTL window must not install), then
 *  add + dedupe. */
export async function runPluginInstall(
  entry: MarketEntry,
  spec: string,
  getIndex: () => Promise<MarketIndex | null>,
  signal?: AbortSignal,
): Promise<ExecOutcome> {
  try {
    await assertApprovedPin(getIndex, entry.name, spec)
  } catch (x) {
    return { ok: false, detail: /catalog moved|not in catalog/.test(String(x)) ? 'catalog updated — refresh and retry' : String(x).slice(0, 300) }
  }
  await captureSnapshot('install', entry.name)
  const run = await runPluginAdd(spec, signal)
  if (!run.ok) return run
  try {
    await dedupeConfigTo(spec)
  } catch (x) {
    return { ok: true, detail: `installed, but config dedupe failed: ${String(x).slice(0, 200)} — check opencode.json plugins list` }
  }
  return { ok: true, detail: 'installed' }
}
