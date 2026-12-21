/** Install/activation verification (DEV §4). Runs in a permissions:{} CI job — never sees secrets.
 *  When `sandboxUser` is set (CI: VERIFY_SANDBOX_USER=nobody), every command that
 *  executes untrusted plugin code runs under that uid via `sudo -n -u` — the
 *  results file stays owned by the runner uid, so plugin code cannot forge its
 *  own 'verified' verdict (V-1). */
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer as createTcpServer } from 'node:net'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, chmodSync,
  openSync, readSync, fstatSync, closeSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { isMain } from '../main-guard.ts'
import { EGRESS_BLOCKED } from './failExplain.ts'

const exec = promisify(execFile)
export type ExecFn = typeof exec

/** Minimal child-process surface the activation phase needs — kept tiny so
 *  tests can fake it without a real opencode binary. */
export interface SpawnedLike {
  stdout: { on(ev: 'data', cb: (d: unknown) => void): unknown }
  stderr: { on(ev: 'data', cb: (d: unknown) => void): unknown }
  on(ev: 'error' | 'exit', cb: (a?: unknown) => void): unknown
  kill(sig?: string): unknown
}
export type SpawnFn = (cmd: string, args: string[], o: { env?: NodeJS.ProcessEnv; cwd?: string }) => SpawnedLike
const defaultSpawn: SpawnFn = (cmd, args, o) =>
  spawn(cmd, args, { env: o.env, cwd: o.cwd }) as unknown as SpawnedLike

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/** Reserve a loopback port for serve. The tiny close-before-exec race is
 *  acceptable here: a loser fails as harness and retries next shard, while
 *  scraping the port from serve output would trust bytes plugin code can
 *  forge on newer hosts. */
async function freeLoopbackPort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = createTcpServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const a = srv.address()
      const port = typeof a === 'object' && a ? a.port : 0
      srv.close(() => port ? resolve(port) : reject(new Error('no loopback port')))
    })
  })
}

export interface VerifyResult {
  name: string
  /** exact version that was installed — write-back routes on this (DEV §4). */
  version?: string
  /** npm SRI or git commit sha of the bytes actually measured — merge compares
   *  it against the slot's pinned anchor (re-tag drift check) and reuses
   *  same-bytes results across version slots. Absent on legacy/unpinned runs. */
  integrity?: string
  status: 'verified' | 'failed'
  /** for `failed` = the stage that failed; for `verified` = the deepest stage
   *  that passed (feature-routed targets go past 'load'). `structure` is the
   *  payload check for entries with no plugin artifact — bytes install and
   *  the skill manifest parses, but no code ran. */
  level: 'install' | 'load' | 'interactive' | 'render' | 'structure'
  opencodeVersion: string
  verifiedAt: string
  logExcerpt?: string
  /** per-row link to the producing `verify (N)` job — set by merge, never
   *  written by shards; lands in index.json's verification.runUrl */
  jobUrl?: string
  /** basename of the per-target full log this row's failures dumped into
   *  VERIFY_DIAG_DIR — merge publishes it under catalog:verify-logs/ and
   *  lands verification.logUrl so the issue's 完整日志 link opens THIS
   *  package's log, not the whole shard job page */
  diagFile?: string
  /** true when the shard THREW around the package check (sandbox setup, fs,
   *  spawn) rather than measuring the package — an infrastructure signal,
   *  not a verdict. merge drops these: writing them as 'failed' would burn
   *  retry budget and feed diagnose's verify-failed concern short-circuit
   *  on packages that were never actually tested (the 2025-11-04 incident:
   *  a sandbox perms bug recorded 48 innocent packages as install-failed). */
  harness?: boolean
  /** harness generation that produced this measurement — merge stamps it on
   *  the published verification record so plan can grant a one-shot amnesty
   *  re-measure to 'failed' results minted under an older generation. Bump
   *  whenever the harness's own semantics change (sandbox perms, gui stubs,
   *  render contract): every pre-change failure becomes suspect until
   *  re-measured under the new generation. */
  harnessGen?: number
}

/** Current harness measurement generation. Gen 1 = pre-generation records
 *  (implicit). Gen 2 = 0755 verify-home traversal + jsdom browser stubs
 *  (ResizeObserver/matchMedia/PointerEvent/idle callbacks) + empty-element
 *  renders legal under stub data + argv-eating CLI explanations.
 *  Gen 3 = the skill structure check now simulates the market client's real
 *  installSkillTar instead of only scanning members — older 'verified'/
 *  'structure' records assert an installability the new harness may not
 *  repeat, so plan re-measures them once (harnessStaleVerified).
 *  Gen 4 = the gui render check deep-stubs node builtins instead of failing
 *  them at module load — the official gui shape (Plugin.define({setup,main}))
 *  makes the main half host-legal node code, so gen ≤3 minted false 'render
 *  级' failures for working guis (the surfbird hold). Passes stay valid (the
 *  old harness was strictly harder), failures get the amnesty re-measure.
 *  Gen 5 = install-phase commands run with the sandbox home as cwd instead of
 *  inheriting the CI checkout. Git-backed dependency resolution otherwise
 *  died before the network with 'failed to stat <checkout>: Permission denied'
 *  and minted false install failures (oc-web-rotate class). This is not a
 *  level-wide redefinition: only install failures carrying that cwd signature
 *  get the signature-scoped amnesty in plan.ts. */
export const HARNESS_GEN = 6

/** Measurement levels each harness generation redefined. Amnesty for a
 *  record minted at gen g applies only when some generation in (g, current]
 *  redefined ITS level — a gui-only fix cannot flip an install-level failure.
 *  Generation 5 is deliberately absent: its cwd fix is signature-scoped via
 *  inaccessibleCwdInstallFail rather than a level-wide install amnesty. Gen 6
 *  redefines render because ctx.storage.memory now models the host tuple store
 *  instead of destructuring to undefined through the generic stub. */
export const HARNESS_REDEFINED: Record<number, readonly string[]> = {
  3: ['structure'],
  4: ['render'],
  6: ['render'],
}
export function harnessRedefines(fromGen: number, toGen: number, level: string | undefined): boolean {
  if (!level) return false
  return Object.entries(HARNESS_REDEFINED).some(([g, levels]) => {
    const n = Number(g)
    return n > fromGen && n <= toGen && levels.includes(level)
  })
}

/** True when a failed measurement predates a harness generation that could
 *  actually flip it. Kept in verify.ts (not plan.ts) so both the verify
 *  planner and diagnose's defer gate share one predicate without a cycle. */
export function harnessFailAmnesty(
  ver: { status?: string | undefined; level?: string | undefined; harnessGen?: number | undefined; logExcerpt?: string | undefined } | undefined,
  toGen = HARNESS_GEN,
): boolean {
  const failGen = ver?.harnessGen ?? 0
  return ver?.status === 'failed' && failGen < toGen
    && (harnessRedefines(failGen, toGen, ver.level)
      || (failGen < 5 && toGen >= 5 && inaccessibleCwdInstallFail(ver)))
}

/** Shard input unit (verify.yml plan emits these). Legacy string shards coerce. */
export interface VerifyTarget {
  name: string
  version?: string
  /** github-kind install path: `plugin add <repo>[#<sha>]` — sha is the commit
   *  the catalog pipeline scanned (source.version). Absent on npm targets. */
  git?: { repo: string; sha?: string }
  /** features of the version under test — routes optional L2/L3a checks */
  features?: string[]
  /** installable parts the plan normalized from the entry's `contains`
   *  (absent = legacy plugin-shaped). No 'plugin' part → the install/serve
   *  chain is skipped for a payload-structure check instead. */
  parts?: string[]
}

export function coerceTarget(t: VerifyTarget | string): VerifyTarget {
  return typeof t === 'string' ? { name: t } : t
}

const LOG_REL = 'opencode/log/opencode.log'

/** Env allowlist for the verify sandbox — NOT a process.env spread. The
 *  spawned opencode process loads UNTRUSTED plugin code; ambient CI/agent
 *  tokens (ACTIONS_*, *_TOKEN, GH_TOKEN, npm_*) must not reach it — anything
 *  it writes into its own log can be captured by logExcerpt and published. */
export function xdgEnv(home: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const k of ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TMPDIR', 'TMP', 'TEMP',
    'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
    'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy',
    'SystemRoot', 'COMSPEC', 'PATHEXT'])
    if (process.env[k]) out[k] = process.env[k]
  return {
    ...out,
    // HOME override is load-bearing on macOS: XDG_* alone leaves opencode
    // resolving plugin config/state via the real ~ (E2E rehearsal: XDG-only
    // never loaded the pinned plugin). Full sandbox needs all four.
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, 'data'),
    XDG_CACHE_HOME: join(home, 'cache'),
  }
}

/**
 * Dummy provider config — `opencode run` exits before server start when no provider
 * exists (end-to-end finding, see BLOCKERS.md). A dead localhost endpoint gets past
 * the provider check; plugin loading happens before the model call so no AI is used.
 */
export function dummyProviderConfig(cfg: Record<string, unknown>): Record<string, unknown> {
  return {
    ...cfg,
    $schema: 'https://opencode.ai/config.json',
    provider: {
      ...(cfg.provider as Record<string, unknown> ?? {}),
      fake: {
        npm: '@ai-sdk/openai-compatible',
        name: 'fake',
        options: { baseURL: 'http://127.0.0.1:9/v1' },
        models: { 'fake-model': { name: 'fake' } },
      },
    },
    model: 'fake/fake-model',
  }
}

export function writeDummyProvider(home: string): void {
  const dir = join(home, '.config', 'opencode')
  mkdirSync(dir, { recursive: true })
  // MERGE, don't overwrite — this runs after `plugin add` wrote the pinned
  // spec into `plugins`; a blind writeFileSync erases it and the load check
  // can never see the plugin (E2E rehearsal found this)
  const cfgPath = join(dir, 'opencode.json')
  // tolerate a malformed existing config — the sandboxed path already treats
  // unparseable JSON as empty (a throw here would classify a broken config
  // file as a harness failure, inconsistently between the two paths)
  let cfg: Record<string, unknown> = {}
  if (existsSync(cfgPath)) {
    try { cfg = JSON.parse(readFileSync(cfgPath, 'utf8') || '{}') } catch { /* rebuild from empty */ }
  }
  writeFileSync(cfgPath, JSON.stringify(dummyProviderConfig(cfg)))
}

function readLog(home: string): string {
  const p = join(home, 'data', LOG_REL)
  try {
    const fd = openSync(p, 'r')
    try {
      // tail-only read — plugin code owns this log and can fill it to OOM the
      // runner; the excerpt only ever surfaces the last KB anyway
      const size = fstatSync(fd).size
      const start = Math.max(0, size - 256 * 1024)
      const buf = Buffer.alloc(size - start)
      readSync(fd, buf, 0, buf.length, start)
      return buf.toString('utf8')
    } finally { closeSync(fd) }
  } catch { return '' }
}

/** The A3-verified canary: `msg="loading plugin" id=<name>` in the log file.
 *  Superseded by apiLoaded as the pass/fail signal — kept for diagnostics only:
 *  plugin code shares the fs with the log file, so this line is forgeable (V-1). */
export function loadedSignal(logText: string, name: string): boolean {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`loading plugin"\\s+id=${esc}`).test(logText) ||
    logText.includes(`loading plugin id=${name}`)
}

/** Forge-resistant load canary: the serve /api/plugin response lists an entry
 *  whose server-side `source` is `type:'package'` with a target matching the
 *  spec we installed. Unlike the log file, the response is built by opencode's
 *  own handler — plugin code cannot fabricate it by writing files. (Residual:
 *  in-process runtime patching of the handler is out of scope; the uid sandbox
 *  covers the fs-level attack.)
 *  `names` accepts several candidates: git-installed plugins may report a
 *  target in an unknown shape (spec string, resolved URL, package name), so
 *  plan passes [fullName, basename] for github targets — basename collisions
 *  are harmless because a shard installs one plugin at a time.
 *  Returns the entry's server-reported state.status, or null when the package
 *  is absent from the listing. */
export function apiPluginState(pluginsJson: string, names: string | string[]): string | null {
  const cands = Array.isArray(names) ? names : [names]
  let doc: unknown
  try { doc = JSON.parse(pluginsJson) } catch { return null }
  let found = false
  let status: unknown
  const matches = (t: string): boolean =>
    cands.some(n => t === n || t.startsWith(`${n}@`) || t.startsWith(`${n}#`)
      || t.endsWith(`/${n}`) || t.includes(`/${n}/`))
  const walk = (v: unknown): void => {
    if (found || !v || typeof v !== 'object') return
    if (Array.isArray(v)) { for (const x of v) walk(x); return }
    const o = v as Record<string, unknown>
    const src = o.source as Record<string, unknown> | undefined
    const st = o.state as Record<string, unknown> | undefined
    if (src && typeof src === 'object' && src.type === 'package' && typeof src.target === 'string'
        && matches(src.target)) {
      found = true
      status = st?.status
    }
    for (const x of Object.values(o)) walk(x)
  }
  walk(doc)
  if (!found) return null
  return typeof status === 'string' ? status : 'unknown'
}

export function apiLoaded(pluginsJson: string, names: string | string[]): boolean {
  return apiPluginState(pluginsJson, names) === 'active'
}

/** Deterministic load failure: the server saw the plugin and moved it to a
 *  terminal 'failed' state — no point polling the rest of the window (V-4). */
export function apiFailed(pluginsJson: string, names: string | string[]): boolean {
  return apiPluginState(pluginsJson, names) === 'failed'
}

interface Sandbox { user: string; wrapper: string; uh: string }

/** Quote a value for single-quoted shell use inside the wrapper script. */
const shq = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`

/** Carve out a nobody-owned home inside the runner-owned verify home, then emit
 *  a wrapper that re-runs any command under `sudo -n -u <user>` with the scrubbed
 *  XDG env. Untrusted plugin code (install hooks, serve handlers, the TUI, gui
 *  bundles) then runs as a uid that CANNOT write the shard's results file nor
 *  read the shard process env. */
async function setupSandbox(home: string, user: string, run: ExecFn): Promise<Sandbox> {
  chmodSync(home, 0o755)
  const uh = join(home, 'u')
  // home stays 0755 runner-owned — nobody can traverse AND list but NOT create
  // entries (the runner-owned plugins.json evidence lives beside uh; nothing
  // read-sensitive sits at this level — env is scrubbed, secrets never land).
  // 0711 denied readdir: opencode's ancestor walk (AGENTS.md/config scan) and
  // its dir watcher EACCES'd on home itself — real hosts run as the user, who
  // can always read their own project root. Making uh as
  // nobody (`sudo -u mkdir`) therefore EACCESes on a real runner: create it
  // as the runner, then hand ownership to the sandbox uid. uh itself needs
  // other-execute independent of the runner umask: the wrapper child still
  // starts as the runner and chdirs there before sudo drops privileges.
  mkdirSync(uh, { recursive: true })
  chmodSync(uh, 0o711)
  await run('sudo', ['-n', 'chown', user, uh], { timeout: 10_000 })
  const env = xdgEnv(uh)
  const kvs = Object.entries(env).map(([k, v]) => shq(`${k}=${v ?? ''}`)).join(' ')
  const wrapper = join(home, 'sb.sh')
  writeFileSync(wrapper, `#!/bin/sh\nexec sudo -n -u ${shq(user)} env ${kvs} "$@"\n`, { mode: 0o755 })
  return { user, wrapper, uh }
}

/** Kill leftover processes owned by the sandbox uid that carry THIS target's
 *  XDG_DATA_HOME in their environment — i.e. descendants of our own wrapper.
 *  Scoped matching is what makes intra-shard parallelism safe: two lanes run
 *  under the same nobody uid, so `pkill -u nobody` or `-f 'opencode serve'`
 *  would kill a sibling lane's in-flight serve. /proc is Linux-only; on other
 *  platforms fall back to the uid-wide sweep (macOS/local dev doesn't run the
 *  parallel CI lanes anyway). */
async function sweepSandboxProcs(run: ExecFn, user: string, uh: string): Promise<void> {
  if (!existsSync('/proc')) {
    await run('sudo', ['-n', '-u', user, 'pkill', '-f', 'opencode serve'], { timeout: 10_000 }).catch(() => {})
    return
  }
  const marker = `XDG_DATA_HOME=${join(uh, 'data')}`
  // environ files are 0400 owner-readable — running the scan AS the sandbox
  // uid reads exactly the processes it can kill; other users' are skipped.
  await run('sudo', ['-n', '-u', user, 'sh', '-c',
    'for e in /proc/[0-9]*/environ; do ' +
    `if grep -aqF ${shq(marker)} "$e" 2>/dev/null; then ` +
    'p=${e#/proc/}; kill -TERM "${p%/environ}" 2>/dev/null; fi; done'],
    { timeout: 15_000 }).catch(() => {})
}

/** Scan a package tarball's member list for a LOADABLE skill manifest.
 *  opencode admits any SKILL.md whose frontmatter parses — so the check does
 *  the same: a package may carry docs/SKILL.md beside the real
 *  skills/x/SKILL.md, and checking only the first tar member would let
 *  member ORDERING decide the verdict (a manifest-less file listed first
 *  failed a perfectly valid package). `stripPrefix` removes the archive's
 *  leading directory (npm: `package/`, codeload: `<repo>-<sha>/`). */
export async function checkSkillTgz(
  tgz: string, run: ExecFn, stripPrefix: RegExp, label: string,
): Promise<{ ok: boolean; log?: string }> {
  // maxBuffer: the listing is one stdout buffer — execFile's 1MB default
  // overflows on git data repos with ~10k+ members (a codeload tarball is the
  // WHOLE repo, not npm's publish subset), and Node's overflow error carries
  // the string code ERR_CHILD_PROCESS_STDIO_MAXBUFFER — which the caller's
  // string-code discrimination reads as infrastructure and rethrows, looping
  // the target through the queue forever without ever measuring it. 32MB
  // matches the site build's tarball-listing cap: ~500k members of headroom,
  // transient memory in a short-lived probe process.
  const list = await run('tar', ['tzf', tgz], { timeout: 30_000, maxBuffer: 32 * 1024 * 1024 })
  const skillEntries = list.stdout.split('\n').map(p => p.trim())
    .filter(p => /(^|\/)SKILL\.md$/.test(p.replace(stripPrefix, '')))
  if (!skillEntries.length) return { ok: false, log: `no SKILL.md in ${label} tarball` }
  // bound member probes: each candidate costs a full `tar xzf` pass, so a
  // hostile tarball stuffed with thousands of SKILL.md members could burn
  // the shard's whole time budget here. Any parseable manifest passes, so
  // a bounded prefix keeps the verdict semantics — it just stops the bleed.
  const MAX_SKILL_MEMBERS = 64
  const probe = skillEntries.slice(0, MAX_SKILL_MEMBERS)
  const rejected: string[] = []
  for (const entry of probe) {
    // `--` before the member name: tar option-parses every argv slot, so a
    // member literally named '--something' would be consumed as an option.
    // The SKILL.md suffix filter happens to block an exploitable payload
    // today — the delimiter makes member-only semantics not depend on it.
    // maxBuffer: execFile buffers the WHOLE member in memory — a hostile
    // tarball can name a huge file 'x/SKILL.md'. Cap reads at 8MB (a real
    // manifest is KBs) and report the cap honestly instead of surfacing
    // execFile's raw 'maxBuffer exceeded' as an unexplained package failure.
    let body: string
    try {
      body = (await run('tar', ['xzf', tgz, '-O', '--', entry], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 })).stdout
    } catch (e) {
      const msg = String((e as { stderr?: string }).stderr ?? (e as Error).message)
      if (/maxbuffer|enobufs|ERR_CHILD_PROCESS_STDOUT/i.test(msg))
        return { ok: false, log: `SKILL.md member '${entry}' in ${label} exceeds the 8MB read cap` }
      throw e
    }
    // tolerate a UTF-8 BOM and trailing spaces on the --- fences — real-world
    // SKILL.md files picked up both from Windows editors; neither changes
    // whether opencode can parse the manifest
    const fm = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n/.exec(body)
    if (fm?.[1] && /^name:\s*\S/m.test(fm[1])) return { ok: true }
    rejected.push(entry)
  }
  return { ok: false, log: `no parseable SKILL.md frontmatter in ${label} ` +
    `(checked ${probe.length}${probe.length < skillEntries.length ? ` of ${skillEntries.length} — member list truncated at ${MAX_SKILL_MEMBERS}` : ''}: ${rejected.join(', ')})` }
}

/** Client-install simulation, bundled once per shard process. The sandbox uid
 *  cannot read the repo checkout (same staging problem as the gui runtime),
 *  so esbuild compiles skill-sim-entry.ts — and with it the market client's
 *  REAL installSkillTar — into one self-contained .mjs under the world-
 *  traversable tmpdir. A build failure is harness infrastructure: it THROWS,
 *  never degrades into a skipped check (a skipped sim would silently restore
 *  the member-scan semantics this exists to replace). */
let simBundlePromise: Promise<string> | null = null
export function skillSimBundle(): Promise<string> {
  const p = simBundlePromise ?? (async () => {
    const { build } = await import('esbuild')
    const outfile = join(tmpdir(), `om-skill-sim-${process.pid}.mjs`)
    await build({
      entryPoints: [fileURLToPath(new URL('./skill-sim-entry.ts', import.meta.url))],
      bundle: true, platform: 'node', format: 'esm', target: 'node18',
      outfile, logLevel: 'silent',
    })
    // nobody-readable: the sandboxed sim process is not the runner uid
    chmodSync(outfile, 0o644)
    return outfile
  })()
  simBundlePromise = p
  // a failed build (transient io, esbuild hiccup) must not disable the sim
  // for every later target in the shard — clear so the next one retries
  return p.then(r => r, e => { simBundlePromise = null; throw e })
}

/** Run the client install simulation against a downloaded tarball. Exit 0 =
 *  the market client's install succeeds on this layout; nonzero = it throws
 *  ('no loadable skill', corrupt tar, …). A spawn-level failure (node missing,
 *  staged bundle unreadable) carries a STRING err.code — infrastructure, not
 *  a package verdict — and is rethrown so the shard records harness; a plain
 *  nonzero exit has a numeric code and stays a package verdict. */
export async function checkClientInstall(
  tgz: string, run: ExecFn, home: string, name: string,
): Promise<{ ok: boolean; log?: string }> {
  const bundle = await skillSimBundle()
  try {
    const out = await run('node', [bundle, tgz, name, join(home, 'skillsim')], { timeout: 60_000 })
    return { ok: true, log: out.stdout.trim().slice(0, 200) }
  } catch (e) {
    const err = e as { code?: unknown; stderr?: string; message?: string }
    if (typeof err.code === 'string') throw e
    return { ok: false, log: String(err.stderr ?? err.message ?? e).trim().slice(0, 2000) }
  }
}

/** Frontmatter probe AND install simulation must both pass. The probe proves
 *  a parseable manifest exists somewhere; the sim proves the layout is one
 *  the market client can actually install — the two drifted apart when
 *  `.opencode/skill` (singular) passed the probe while every real install
 *  reported 'no loadable skill'. Harness throws escape the download-only
 *  try/catch on purpose: infrastructure is not a package verdict. */
async function checkSkillPayload(
  tgz: string, run: ExecFn, stripPrefix: RegExp, label: string, home: string, name: string,
): Promise<{ ok: boolean; log?: string }> {
  let probe: { ok: boolean; log?: string }
  try {
    probe = await checkSkillTgz(tgz, run, stripPrefix, label)
  } catch (e) {
    // same string-code infrastructure discrimination as the sim: a missing
    // tar binary is harness; a corrupt/hostile tarball failing the probe is
    // the package's own verdict (the pre-refactor outer catch treated every
    // probe failure this way)
    if (typeof (e as { code?: unknown }).code === 'string') throw e
    return { ok: false, log: String((e as { stderr?: string }).stderr ?? (e as Error).message).slice(0, 2000) }
  }
  if (!probe.ok) return probe
  const sim = await checkClientInstall(tgz, run, home, name)
  if (!sim.ok) return { ok: false, log: `client install simulation failed: ${sim.log ?? 'unknown'}` }
  return { ok: true }
}

/** npm-sourced skill check: `npm pack` of the pinned spec doubles as the
 *  download+integrity check (pacote validates dist.integrity on the way in).
 *  The same notion of "skill file" as the admission gate (hasSkillPath). */
export async function checkSkillStructure(
  home: string, run: ExecFn, spec: string,
): Promise<{ ok: boolean; log?: string }> {
  let tgz: string
  try {
    const pack = await run('npm', ['pack', spec, '--pack-destination', home], { timeout: 60_000 })
    const tgzName = pack.stdout.trim().split('\n').at(-1)!
    tgz = join(home, tgzName)
  } catch (e) {
    return { ok: false, log: String((e as { stderr?: string }).stderr ?? (e as Error).message).slice(0, 2000) }
  }
  // spec is `name@version`; the sim needs the bare entry name (assertSkillId
  // rejects the '@version' charset). Same strip as the client's cleanSpec.
  const name = spec.replace(/^((?:@[^/]+\/)?[^@]+)@.*$/, '$1')
  return await checkSkillPayload(tgz, run, /^package\//, spec, home, name)
}

/** github-kind equivalent: the codeload tarball of the reviewed commit.
 *  Listing/streaming members executes no repo code, so a hostile tarball can
 *  waste CPU but cannot run — the same exposure `npm pack`'s output gets. */
export async function checkSkillStructureGit(
  home: string, run: ExecFn, repo: string, sha: string | undefined,
): Promise<{ ok: boolean; log?: string }> {
  // same refusal as the plugin path: sha-less git verification measures
  // whatever HEAD serves — bytes the scan never reviewed, with no anchor for
  // merge's drift check. Throw, never silently fall back to HEAD.
  if (!sha)
    throw new Error(`git skill check for ${repo} has no pinned commit sha — refusing to certify unreviewed HEAD`)
  const tgz = join(home, 'repo.tar.gz')
  try {
    // same hardening as site/build's skill fetch: HTTPS-only redirect,
    // a byte cap (a repo tarball should never approach the 48MB client
    // install cap), bounded retries — -sfL alone would follow an http://
    // redirect and stream an unbounded body.
    await run('curl', ['-sfL', '--proto-redir', '=https', '--max-filesize', String(48 * 1024 * 1024),
      '--max-time', '60', '--retry', '2', '--retry-delay', '1',
      `https://codeload.github.com/${repo}/tar.gz/${sha}`, '-o', tgz],
      { timeout: 90_000 })
  } catch (e) {
    return { ok: false, log: String((e as { stderr?: string }).stderr ?? (e as Error).message).slice(0, 2000) }
  }
  // the repo id doubles as the entry name — installSkillTar lifts under its
  // basename, same as the client installing the catalog entry
  return await checkSkillPayload(tgz, run, /^[^/]+\//, `${repo}#${sha}`, home, repo)
}

/** pacote's git-dep prepare step is broken upstream: a git plugin whose
 *  package.json declares build/prepare/install-type scripts or workspaces
 *  makes `opencode plugin add owner/repo` fail with 'git dep preparation
 *  failed' until upstream ships the fix — the compiled binary re-invokes itself
 *  as npm for the in-clone install (anomalyco/opencode#62817, fix PR open).
 *  The package isn't broken; it cannot be installed until opencode ships the
 *  fix. Detect the trigger shape so the published excerpt says "upstream
 *  bug" instead of reading as a package failure. Read-only contents-API
 *  fetch of the SAME pinned sha's root package.json — same exposure class as
 *  measuredIntegrity's npm view. (A whole-repo tarball would hit the 48MB
 *  egress cap on asset-heavy repos and silently return ''.) */
const GIT_DEP_PREP_TRIGGERS = new Set([
  'build', 'prepare', 'preinstall', 'install', 'postinstall',
  'prepack', 'prepublish', 'prepublishOnly',
])
export async function gitDepPrepNote(
  why: string, git: VerifyTarget['git'] | undefined, run: ExecFn,
): Promise<string> {
  if (!git || !git.sha || !/git dep preparation failed/i.test(why)) return ''
  try {
    // raw.githubusercontent is the same static-bytes exposure class as the
    // codeload fetch it replaces; api.github.com was considered but the
    // shard runs tokenless and its 60-req/hr unauth limit is unreliable
    const { stdout } = await run('curl', ['-sfL', '--proto-redir', '=https',
      '--max-filesize', String(256 * 1024), '--max-time', '20',
      `https://raw.githubusercontent.com/${git.repo}/${git.sha}/package.json`],
      { timeout: 30_000 })
    const pkg = JSON.parse(stdout) as { scripts?: Record<string, string>; workspaces?: unknown }
    const hits = Object.keys(pkg.scripts ?? {}).filter(k => GIT_DEP_PREP_TRIGGERS.has(k))
    const ws = pkg.workspaces !== undefined
    if (!hits.length && !ws) return ''
    const what = [...hits, ...(ws ? ['workspaces'] : [])].join('/')
    return `\n[upstream opencode bug: a git dep declaring ${what} makes \`plugin add\` fail on hosts without the pacote npm fix (anomalyco/opencode#62817, fix PR open) — not a package defect; auto-retested once a fixed host version ships]`
  } catch { return '' }
}

/** Content identity of the bytes this run will install. npm targets ask the
 *  registry for the spec's current dist.integrity — a re-tag between catalog
 *  scan and verify shows up as a different SRI, which merge then flags as
 *  drift rather than rubber-stamping. git targets are pinned by commit sha
 *  already; the sha IS the measured identity. Failures degrade to undefined
 *  (merge skips the anchor compare) rather than blocking the install. */
async function measuredIntegrity(
  run: ExecFn, name: string, opts: { version?: string; git?: VerifyTarget['git'] },
): Promise<string | undefined> {
  if (opts.git) return opts.git.sha
  try {
    const { stdout } = await run('npm', ['view', `${name}@${opts.version ?? 'latest'}`, 'dist.integrity'], { timeout: 15_000 })
    return stdout.trim() || undefined
  } catch { return undefined }
}

/** An install measurement that never reached the package: the child process
 *  could not even read its working directory. Git-backed dependency resolution
 *  surfaces this as 'unknown git error' + a failed-stat line; Arborist/node can
 *  surface uv_cwd directly. Both are sandbox cwd/permission infrastructure,
 *  never package evidence. */
export const INACCESSIBLE_CWD_RE =
  /fatal:\s*failed to stat '[^']+': Permission denied|EACCES: permission denied, uv_cwd/i
export function inaccessibleCwdInstallFail(
  v: { level?: string | undefined; logExcerpt?: string | undefined } | undefined,
): boolean {
  return v?.level === 'install' && INACCESSIBLE_CWD_RE.test(v.logExcerpt ?? '')
}

/** Error-shaped-line test shared by excerpt mining and the death-evidence
 *  gate. Beyond the classical shapes it covers the host-kill signatures:
 *  argv-hijacking CLI parsers ('unknown command', 'too many arguments' —
 *  printed WITHOUT the word 'error' by some CLI libraries), self-bootstrapping
 *  apps exiting on missing config, and explicit process exits. */
const ERR_SHAPE_RE =
  /level=ERROR|\berror\b|\bfatal\b|failed|panic|cannot find|syntaxerror|typeerror|referenceerror|schemaerror|enoent|denied|unknown command|too many arguments|missing required|process\.exit/i

/** Error-line mining shared by every load-failure verdict. Returns the
 *  bounded excerpt block (`errLines`) and the package-mentioning subset
 *  (`pkgErr`) the egress-policy note keys on. The plugin's own load error
 *  sits mid-stream while serve/opencode output ends in watcher/INFO noise,
 *  so a raw tail shows noise and the cause scrolls off — pull error-shaped
 *  lines out explicitly, plugin-mentioning first. */
export function mineErrors(
  safeServeOut: string, log: string, apiNames: string[],
): { errLines: string; pkgErr: string[] } {
  const NOISE = /models\.dev|failed to watch directory|watcher (started|stopped|subscribe)/i
  const errAll = `${safeServeOut}\n${log}`.split('\n')
    .filter(l => ERR_SHAPE_RE.test(l)
      && !NOISE.test(l))
  // plugin-mentioning errors first — the package's own load error is the
  // verdict evidence; ambient serve errors (model fetch, unrelated
  // plugins) are context at best
  const hints = apiNames.map(n => n.toLowerCase())
  const pkgErr = errAll.filter(l => hints.some(h => l.toLowerCase().includes(h)))
  const errLines = [...pkgErr.slice(-8), ...errAll.filter(l => !pkgErr.includes(l)).slice(-7)]
    .join('\n').slice(-1400)
  return { errLines, pkgErr }
}

/** Boot a plugin-free serve in a fresh, identically-shaped home and probe it
 *  through boot + the same session nudges + a sustained hold window. This is
 *  the counterfactual half of serve-death attribution: when the plugin-
 *  instrumented serve dies but THIS control stays healthy, the environment
 *  (runner resources, sandbox setup, host binary) is exonerated and the kill
 *  is the package's doing — measurable package evidence, not a harness
 *  incident. Any control failure means the environment cannot be exonerated,
 *  so the caller keeps the harness-error classification. */
export async function controlServeHealthy(
  run: ExecFn, spawnFn: SpawnFn, sandboxUser: string | null,
  bootWaitMs: number, holdMs: number,
): Promise<{ healthy: boolean; note: string }> {
  const home = mkdtempSync(join(tmpdir(), 'verify-ctl-'))
  try {
    const sb = sandboxUser ? await setupSandbox(home, sandboxUser, run) : null
    const uh = sb?.uh ?? home
    const env = xdgEnv(uh)
    // the same dummy-provider boot path the measured run walks, minus the
    // plugin — in sandbox mode the nobody-owned home can't be written by the
    // runner directly, so the config lands through the wrapper exactly like
    // the main flow's does
    if (sb) {
      const cfgPath = join(uh, '.config', 'opencode', 'opencode.json')
      const b64 = Buffer.from(JSON.stringify(dummyProviderConfig({}))).toString('base64')
      await run(sb.wrapper, ['env', 'sh', '-c',
        `mkdir -p ${shq(join(cfgPath, '..'))} && printf %s ${shq(b64)} | base64 -d > ${shq(cfgPath)}`],
        { env: { PATH: env.PATH }, cwd: uh, timeout: 10_000 })
    } else {
      writeDummyProvider(uh)
    }
    const port = await freeLoopbackPort()
    const pw = randomBytes(32).toString('base64url')
    let dead = false
    let proc: SpawnedLike | null = null
    try {
      proc = spawnFn(
        sb ? sb.wrapper : 'opencode',
        sb ? ['env', `OPENCODE_PASSWORD=${pw}`, 'opencode', 'serve', '--port', String(port)] : ['serve', '--port', String(port)],
        { env: sb ? { PATH: env.PATH } : { ...env, OPENCODE_PASSWORD: pw }, cwd: uh })
      proc.stdout.on('data', () => {})
      proc.stderr.on('data', () => {})
      proc.on('error', () => { dead = true })
      proc.on('exit', () => { dead = true })
    } catch {
      dead = true
    }
    try {
      const auth = ['-u', `opencode:${pw}`]
      const api = `http://127.0.0.1:${port}/api`
      let booted = false
      for (const t0 = Date.now(); Date.now() - t0 < bootWaitMs && !dead;) {
        const probe = await run('curl', ['-sf', ...auth, '-o', '/dev/null', `${api}/plugin`], { timeout: 2_000 }).catch(() => null)
        if (probe) { booted = true; break }
        await sleep(250)
      }
      if (!booted) return { healthy: false, note: `control serve never answered its boot probe${dead ? ' (process exited)' : ''}` }
      // the same lazy-load nudges the measured run issues — the control must
      // survive the full interaction sequence, not just a bare boot
      await run('curl', ['-s', ...auth, '-o', '/dev/null', `${api}/session`], { timeout: 15_000 }).catch(() => null)
      await run('curl', ['-s', ...auth, '-o', '/dev/null', '-X', 'POST',
        `${api}/session`, '-H', 'content-type: application/json', '-d', '{}'], { timeout: 15_000 }).catch(() => null)
      // hold window. Probes are LENIENT — any HTTP response counts as
      // answering, matching the main poll's semantics: a live serve under
      // load flaps between fast and slow/erroring answers on real machines
      // (observed: intermittent -sf failures against a process that never
      // exited), while a dead one refuses connections permanently. Death is
      // therefore declared only on the process-exit flag or a SUSTAINED
      // outage (8 × 400ms — transient flaps recover well inside that), never
      // on a single failed probe: a false 'unhealthy' here costs the verdict
      // but a false 'healthy' could convict an innocent package.
      let outage = 0
      for (const t0 = Date.now(); Date.now() - t0 < holdMs;) {
        if (dead) return { healthy: false, note: 'control serve exited during the hold window' }
        const probe = await run('curl', ['-s', ...auth, '-o', '/dev/null', '-w', '%{http_code}', `${api}/plugin`], { timeout: 2_000 }).catch(() => null)
        outage = probe && /^[1-5]\d\d/.test(probe.stdout.trim()) ? 0 : outage + 1
        if (outage >= 8) return { healthy: false, note: 'control serve stopped answering during the hold window' }
        await sleep(400)
      }
      return { healthy: true, note: 'control serve booted and stayed healthy through the hold window' }
    } finally {
      try { proc?.kill('SIGTERM') } catch { /* already gone */ }
      if (sb) await sweepSandboxProcs(run, sb.user, uh)
    }
  } catch (e) {
    // the control itself hitting infrastructure trouble exonerates nothing —
    // reported as unhealthy so the caller keeps the harness classification
    return { healthy: false, note: `control probe error: ${String(e).slice(0, 200)}` }
  }
}

export async function verifyPackage(
  name: string,
  opts: { version?: string; git?: VerifyTarget['git']; features?: string[]; parts?: string[]; home?: string; timeoutMs?: number; execFn?: ExecFn;
    sandboxUser?: string; spawnFn?: SpawnFn; opencodeVersion?: string;
    bootWaitMs?: number; apiWaitMs?: number; controlHoldMs?: number;
    tuiOpts?: { settleMs?: number; cols?: number; rows?: number } } = {},
): Promise<VerifyResult> {
  const run = opts.execFn ?? exec
  const home = opts.home ?? mkdtempSync(join(tmpdir(), 'verify-'))
  const sb = opts.sandboxUser ? await setupSandbox(home, opts.sandboxUser, run) : null
  // uh = the untrusted home. Sandboxed: nobody-owned <home>/u; otherwise home itself.
  const uh = sb?.uh ?? home
  const env = xdgEnv(uh)
  // urun runs commands that may execute untrusted plugin code. Sandboxed, they
  // go through the nobody-uid wrapper; extra opts.env keys are re-injected as
  // `env K=V` args because sudo strips the child env. Keys that collide with
  // the base env are OVERRIDES, not dropped — `env K=V cmd` semantics.
  const urun = ((cmd: string, args: string[], o: Record<string, unknown> = {}) => {
    if (!sb) return run(cmd, args, { env, cwd: uh, ...o })
    const { env: oe, ...rest } = o
    const extra = Object.entries((oe ?? {}) as Record<string, unknown>)
      .map(([k, v]) => `${k}=${v ?? ''}`)
    return run(sb.wrapper, ['env', ...extra, cmd, ...args], { env: { PATH: env.PATH }, cwd: uh, ...rest })
  }) as ExecFn
  const timeout = opts.timeoutMs ?? 45_000
  const tail = (s: string) => s.slice(-2048)
  // reviewer-facing full logs: VERIFY_DIAG_DIR set → every FAILED target
  // drops a per-target file the verify workflow uploads as an artifact.
  // logExcerpt stays the 2KB published tail; this is the deep evidence a
  // human needs to actually judge the failure. Never let diagnostics break
  // a verdict — every failure here is swallowed.
  const diagDir = process.env.VERIFY_DIAG_DIR
  const diagFile = `${name.replace(/[^a-zA-Z0-9._@-]+/g, '_')}-${opts.version ?? opts.git?.sha?.slice(0, 12) ?? 'latest'}.log`
  const dumpDiag = (body: string) => {
    if (!diagDir) return
    try {
      mkdirSync(diagDir, { recursive: true })
      writeFileSync(join(diagDir, diagFile), body.slice(-524_288))
      // rides every {...base} return below — merge resolves it to logUrl
      ;(base as { diagFile?: string }).diagFile = diagFile
      console.error(`diag: wrote ${diagFile} (${Math.min(body.length, 524_288)} bytes)`)
    } catch (e) { console.error(`diag: write failed for ${diagFile}: ${String(e).slice(0, 120)}`) }
  }
  // installable spec: npm name@version, or github owner/repo#sha — the sha is
  // the commit the catalog pipeline scanned, so verify exercises the REVIEWED
  // bytes rather than whatever HEAD has drifted to (a bare owner/repo install
  // could pass code the scan never saw)
  const spec = opts.git
    ? (opts.git.sha ? `${opts.git.repo}#${opts.git.sha}` : opts.git.repo)
    : (opts.version ? `${name}@${opts.version}` : name)
  // plan never emits a sha-less git target (no reviewed bytes to measure) —
  // this trips only on a hand-crafted shard file. Throw, don't return a
  // package verdict: the harness cannot answer an unasked question.
  if (opts.git && !opts.git.sha)
    throw new Error(`git target ${opts.git.repo} has no pinned commit sha — ` +
      `installing bare HEAD would measure bytes the scan never reviewed`)
  // the bytes this run measures — the anchor merge drift-checks and
  // content-addressed reuse key on. npm: the registry's CURRENT SRI for the
  // pinned spec (moves when the tag does). git: the pinned commit itself.
  // Routed through urun so the sandbox invariant "every non-runner command
  // goes through sb.sh" stays true — npm view is metadata-only either way.
  const integrity = await measuredIntegrity(urun, name, opts)
  // /api/plugin reports targets in an install-spec-dependent shape; git
  // installs get the repo spec, its basename, and lowercase variants as
  // extra candidates so 'O/R#sha', 'o/r#sha', resolved URLs, and tarball-
  // derived names all match (one plugin is installed at a time, so loose
  // candidates can't misattribute). GitHub names are case-insensitive —
  // opencode may normalize either direction.
  const repoBase = opts.git?.repo.split('/').pop()!   // split() always yields ≥1 element
  // basename candidates for npm too: a scoped '@s/p' install may be reported
  // by the server as bare 'p' (same "unknown shape" defense the git path
  // takes). One plugin per shard — loose candidates can't misattribute.
  const npmBase = name.split('/').pop()!
  const apiNames: string[] = opts.git
    ? [name, opts.git.repo, repoBase, opts.git.repo.toLowerCase(), repoBase.toLowerCase()]
      .filter((v, i, a) => a.indexOf(v) === i)
    : [name, npmBase].filter((v, i, a) => a.indexOf(v) === i)
  const base = {
    name,
    ...(opts.version ? { version: opts.version } : {}),
    ...(integrity ? { integrity } : {}),
    opencodeVersion: opts.opencodeVersion ?? await ocVersion(env, urun).catch(() => 'unknown'),
    harnessGen: HARNESS_GEN,
    verifiedAt: new Date().toISOString(),
  }

  // parts routing: an entry with no 'plugin' part has no loadable artifact —
  // `plugin add` + serve would only produce a false 'failed'. Prove the
  // payload the client actually consumes (tarball → SKILL.md). (DEV §4.5)
  const parts = opts.parts ?? ['plugin']
  if (!parts.includes('plugin')) {
    // only 'skill' has a non-plugin check — a parts list with neither (a
    // hand-crafted shard for an mcp/command/agent-only entry) has NO honest
    // verification to run. Throw: the harness can't answer an unasked
    // question, and a structure check on an unshipped payload class would
    // stamp 'verified' on bytes never exercised as what they claim to be.
    if (!parts.includes('skill'))
      throw new Error(`no verifiable payload in parts [${parts.join(',')}] — plan only emits plugin/skill targets`)
    const s = opts.git
      ? await checkSkillStructureGit(uh, urun, opts.git.repo, opts.git.sha)
      : await checkSkillStructure(uh, urun, spec)
    if (!s.ok) dumpDiag(`spec: ${spec}\nskill structure check:\n${s.log ?? ''}`)
    return {
      ...base, status: s.ok ? 'verified' : 'failed', level: 'structure',
      ...(s.ok ? {} : { logExcerpt: tail(s.log ?? 'skill structure check failed') }),
    }
  }

  // install the PINNED spec (name@version) — the version users would get (DEV §4)
  try {
    // maxBuffer: 2.4.x forwards plugin stdout into the command output — a
    // chatty install overflows execFile's 1MB default and the throw reads as
    // a harness error instead of the install verdict it was measuring.
    // 8MB matches the tar-member cap: hostile floods stay memory-bounded.
    await urun('opencode', ['plugin', 'add', spec], { env, timeout, maxBuffer: 8 * 1024 * 1024 })
  } catch (e) {
    const why = String((e as { stderr?: string }).stderr ?? (e as Error).message)
    dumpDiag(`spec: ${spec}\ninstall failed:\n${why}`)
    if (INACCESSIBLE_CWD_RE.test(why)) {
      const line = why.split('\n').find(l => INACCESSIBLE_CWD_RE.test(l)) ?? ''
      throw new Error(`sandboxed install could not read its working directory — harness cwd/permissions, not package evidence: ${line}`)
    }
    const note = await gitDepPrepNote(why, opts.git, run)
    return {
      ...base, status: 'failed', level: 'install',
      // the sandbox's egress allowlist means a fetch failure here can be
      // network policy, not a broken package — say so in the published excerpt
      logExcerpt: tail(sb
        ? `${why}${note}\n[sandboxed egress is allow-listed — an install fetch failure can be network policy, not a broken package]`
        : `${why}${note}`),
    }
  }

  // activation: boot `serve` in background on a runner-chosen loopback port
  // with a runner-generated password, POST a session as a legacy lazy-load
  // nudge, then poll /api/plugin for the package entry. No provider needed;
  // `run`'s service machinery hangs in CI so it isn't used. The dummy provider
  // config is still written — the TUI check below needs it past first-run.
  if (sb) {
    const cfgPath = join(uh, '.config', 'opencode', 'opencode.json')
    const existing = await urun('cat', [cfgPath], { timeout: 10_000 }).then(r => r.stdout).catch(() => '')
    let cfg: Record<string, unknown> = {}
    try { cfg = JSON.parse(existing || '{}') } catch { /* treat as empty */ }
    const b64 = Buffer.from(JSON.stringify(dummyProviderConfig(cfg))).toString('base64')
    await urun('sh', ['-c',
      `mkdir -p ${shq(join(cfgPath, '..'))} && printf %s ${shq(b64)} | base64 -d > ${shq(cfgPath)}`], { timeout: 10_000 })
  } else {
    writeDummyProvider(uh)
  }
  // activation: `serve` loads plugin code → it stays under the sandbox uid.
  // Every byte the VERDICT depends on lives under runner-owned `home` — a
  // nobody-writable plugins.json was forgeable (pre-plant or interval-rewrite
  // between the last curl and our read), and a forged serve.out could redirect
  // PORT/PW to a plugin-controlled listener. That was V-1's remaining hole:
  // the apiLoaded canary is only trustworthy if the file it parses is outside
  // the plugin's uid. serve output is diagnostic-only: opencode 2.4.x can
  // forward plugin stdout into it, so the listener/password markers are no
  // longer trusted. The runner chooses both connection secrets instead.
  const spawnFn = opts.spawnFn ?? defaultSpawn
  const port = await freeLoopbackPort()
  const pw = randomBytes(32).toString('base64url')
  let serveOut = ''
  let dead = false
  // how the serve process ended — forensic evidence for the death-attribution
  // verdict (a clean exit code 1 reads very differently from a signal kill)
  let exitNote = ''
  let proc: SpawnedLike | null = null
  try {
    proc = spawnFn(
      sb ? sb.wrapper : 'opencode',
      sb ? ['env', `OPENCODE_PASSWORD=${pw}`, 'opencode', 'serve', '--port', String(port)] : ['serve', '--port', String(port)],
      { env: sb ? { PATH: env.PATH } : { ...env, OPENCODE_PASSWORD: pw }, cwd: uh })
    const onData = (d: unknown) => { serveOut = (serveOut + String(d)).slice(-65_536) }
    proc.stdout.on('data', onData)
    proc.stderr.on('data', onData)
    proc.on('error', () => { dead = true })
    proc.on('exit', (a?: unknown, b?: unknown) => {
      dead = true
      exitNote = a != null ? `exit code ${String(a)}` : b != null ? `signal ${String(b)}` : 'exited'
    })
  } catch {
    dead = true   // spawn refused outright (bad cwd/argv) — no serve, no evidence
  }
  const apiPath = join(home, 'plugins.json')   // runner-owned — nobody can't write here
  // last parsed /api/plugin entry state for OUR candidates — feeds the
  // failure message below (a non-terminal end-state isn't 'absent')
  let apiState: string | null = null
  // a package whose exports lack a server entry (tui/gui-only) is routed by
  // `plugin add` into cli.json, not the server plugin table — it can NEVER
  // appear in /api/plugin, so polling + apiLoaded can only mint a false
  // 'failed' and burn the 20s window. Its own feature check
  // (checkTui/checkGuiBundle) IS the load evidence.
  const serverRequired = (opts.features ?? []).length === 0 || (opts.features ?? []).includes('server')
  // serve-death attribution state. A serve that never boots or dies mid-poll
  // is AMBIGUOUS evidence: plugin code runs inside the host process, so a
  // mis-shaped package (a standalone CLI parsing the host's argv, a bot that
  // process.exit()s on missing config) kills the whole serve — but so do
  // runner-resource and upstream-drift incidents. The throw-unless-proven
  // classification used to drop ALL of these as harness errors, which left
  // the killing-package population unmeasurable forever (terminal verdicts
  // need measurements; dropped measurements re-queue eternally). Instead,
  // capture the death mode here and let the post-cleanup control experiment
  // attribute it: a plugin-free serve booting healthy in the identical
  // environment exonerates the infrastructure and convicts the package.
  let deathMode: 'boot' | 'postboot' | null = null
  let deathDetail = ''
  try {
    const auth = ['-u', `opencode:${pw}`]
    const api = `http://127.0.0.1:${port}/api`
    // Boot readiness is a runner-side probe of the runner-chosen port. Do not
    // scrape `server listening` / `server password`: 2.4.x plugin stdout can
    // reach serve output, so those lines are forgeable evidence. The password
    // is generated here and injected as OPENCODE_PASSWORD (supported since the
    // 2.3.x pin); the port is likewise chosen here rather than parsed.
    let booted = false
    for (const t0 = Date.now(); Date.now() - t0 < (opts.bootWaitMs ?? 15_000) && !dead;) {
      const probe = await run('curl', ['-sf', ...auth, '-o', '/dev/null', `${api}/plugin`], { timeout: 2_000 }).catch(() => null)
      if (probe) { booted = true; break }
      await sleep(250)
    }
    if (!booted) {
      deathMode = 'boot'
      deathDetail = `serve never answered the runner-chosen loopback port within ${opts.bootWaitMs ?? 15_000}ms` +
        `${dead ? ' (process exited)' : ''}`
    }
    if (booted) {
      // older pinned hosts load plugins lazily on session CREATE — a GET alone
      // never triggers the load there, so POST one as a compatibility nudge
      // (2.4.x loads asynchronously in the background; the poll below covers it)
      await run('curl', ['-s', ...auth, '-o', '/dev/null', `${api}/session`], { timeout: 15_000 }).catch(() => {})
      await run('curl', ['-s', ...auth, '-o', '/dev/null', '-X', 'POST',
        `${api}/session`, '-H', 'content-type: application/json', '-d', '{}'], { timeout: 15_000 }).catch(() => {})
      // poll the SERVER's plugin inventory — judged on the PARSED entry
      // (apiPluginState), not a name substring, so '"core-x"' can't early-exit
      // a 'core' target. ~20s window like before (V-4); the loop breaks only
      // on a TERMINAL entry state — an intermediate listing state (loading/
      // idle, if a host version reports one) is not a verdict, keep polling.
      // A deterministic load failure still exits in ~1s.
      let lastHttp = ''
      let answered = false   // did the server answer ANY poll?
      for (const t1 = Date.now(); serverRequired && Date.now() - t1 < (opts.apiWaitMs ?? 20_000);) {
        const res = await run('curl', ['-s', ...auth, '-o', apiPath, '-w', '%{http_code}',
          `${api}/plugin`], { timeout: 15_000 }).catch(() => null)
        if (res) answered = true
        if (res?.stdout) lastHttp = res.stdout.trim()
        const body = existsSync(apiPath) ? readFileSync(apiPath, 'utf8') : ''
        const st = apiPluginState(body, apiNames)
        if (st !== null) apiState = st
        if (st === 'active' || st === 'failed') break
        await sleep(500)
      }
      if (serverRequired && apiState === null && !answered) {
        // The boot probe answered, then every inventory poll died. Ambiguous:
        // plugin load can kill the in-process host, but runner resources or
        // upstream drift produce the same signature — attribution below.
        deathMode = 'postboot'
        deathDetail = 'serve stopped answering /api/plugin after the boot probe'
      } else if (serverRequired && apiState === null && (lastHttp === '401' || lastHttp === '403')) {
        // The runner generated this password itself; rejection means upstream
        // auth/env handling drifted, not that the package is broken. A thrown
        // error lands in the shard's harness:true lane — merge drops it.
        throw new Error(`serve API answered ${lastHttp} on every poll — ` +
          `the runner-injected OPENCODE_PASSWORD was rejected` +
          ` (upstream auth drift, not a package failure):
  ${tail(serveOut)}`)
      }
    }
  } finally {
    try { proc?.kill('SIGTERM') } catch { /* already gone */ }
    // the sudo chain can orphan the nobody-uid serve — sweep it. Scoped to
    // THIS target's untrusted home (marker in /proc/<pid>/environ): parallel
    // lanes run under the same nobody uid, so a blanket `pkill -u` or `-f`
    // would murder a sibling lane's mid-flight serve.
    if (sb) await sweepSandboxProcs(run, sb.user, uh)
  }
  // the nobody uid's files may be 700 — open them up for runner-side reads
  if (sb) await run('sudo', ['-n', 'chmod', '-R', 'a+rX', home], { timeout: 30_000 }).catch(() => {})
  const log = readLog(uh)
  const api = existsSync(apiPath) ? readFileSync(apiPath, 'utf8') : ''

  if (deathMode) {
    // serve died (or never woke) while carrying the plugin. Attribution:
    // boot-mode deaths also need positive proof the plugin executed and
    // errored — otherwise the death is indistinguishable from startup-infra
    // loss (the port race documented in freeLoopbackPort, bind failure) and
    // stays a harness error. Post-boot deaths need no such gate: the boot
    // probe already proved a healthy bound listener, so the async plugin
    // load is the only new variable between healthy-and-dead.
    const safeServeOut = serveOut.replace(/server password \S+/g, 'server password [redacted]')
    const hints = apiNames.map(n => n.toLowerCase())
    const pkgEvidence = `${safeServeOut}\n${log}`.split('\n').some(l => {
      const low = l.toLowerCase()
      return hints.some(h => low.includes(h)) && ERR_SHAPE_RE.test(l)
    })
    // serverRequired=false means the package was routed into cli.json — its
    // code never enters the serve process at all, so a dead serve cannot be
    // its doing regardless of fingerprints: attribution would convict an
    // innocent bystander. Those deaths stay harness-classified.
    const attributable = serverRequired && (deathMode === 'postboot' || pkgEvidence)
    const ctrl = attributable
      ? await controlServeHealthy(run, spawnFn, opts.sandboxUser ?? null, opts.bootWaitMs ?? 15_000, opts.controlHoldMs ?? 8_000)
      : null
    if (ctrl?.healthy) {
      // environment exonerated — the kill is measurable package evidence.
      // Level 'load': install succeeded; the package cannot be loaded without
      // taking the host down, which IS the load-stage failure.
      const { errLines, pkgErr } = mineErrors(safeServeOut, log, apiNames)
      const egressBlocked = sb && pkgErr.some(l => EGRESS_BLOCKED.test(l) && !/models\.dev/.test(l))
      const why = `plugin load terminates the opencode host process` +
        `${exitNote ? ` (${exitNote})` : ''} — a control serve without the plugin stayed healthy ` +
        `in the same environment: the kill is the package's doing, not the verification environment's`
      dumpDiag(`spec: ${spec}\napiNames: ${apiNames.join(', ')}\nverdict: ${why}\n\n` +
        `--- serve output (tail 64k, password redacted) ---\n${safeServeOut}\n\n` +
        `--- opencode log (tail 256k) ---\n${log}`)
      return { ...base, status: 'failed', level: 'load',
        logExcerpt: tail(`${errLines ? `--- errors ---\n${errLines}\n` : ''}--- stream tail ---\n${log.slice(-300)}\n${why}${egressBlocked ? '\n[sandboxed egress is allow-listed — a load failure caused by blocked network is policy, not necessarily a broken package]' : ''}`) }
    }
    // not attributable to the package: environment could not exonerate itself
    // (control died too) or the death carries no plugin fingerprint. Thrown —
    // lands in the shard's harness:true lane, merge drops it, the target
    // re-queues for a healthier window.
    throw new Error(`${deathDetail}${ctrl?.note ? ` [control: ${ctrl.note}]` : ''} (harness):
${tail(serveOut)}`)
  }

  if (serverRequired && !apiLoaded(api, apiNames)) {
    // why: deterministic (server moved the plugin to 'failed') vs a stuck
    // non-terminal state vs the entry never listing at all — the distinction
    // surfaces in the published logExcerpt so a flake is visibly different
    // from a broken plugin (V-4)
    const why = apiFailed(api, apiNames)
      ? 'serve reports the plugin failed to load'
      : apiState !== null
        ? `plugin entry stuck in non-terminal state '${apiState}' after the load window`
        : 'plugin absent from /api/plugin after the load window'
    // serveOut still carries the `server password <pw>` line — the token is
    // dead with the process but must not be published into index.json either.
    const safeServeOut = serveOut.replace(/server password \S+/g, 'server password [redacted]')
    // tail() keeps the LAST 2KB — order matters: the /api/plugin registry
    // dump is huge (all builtin opencode.* entries) and used to eat the
    // whole window, hiding `why` and the plugin's own error entirely.
    // Bound it and put the verdict line last so it always survives.
    const apiBrief = api.length > 600 ? `${api.slice(0, 600)}…` : api
    // the published excerpt must carry the CAUSE, not the ambient tail —
    // mined error lines, plugin-mentioning first (see mineErrors). apiBrief
    // stays dumpDiag-only: the 600B registry JSON was eating most of the
    // published 2KB and issues rendered it as meaningless garbage.
    const { errLines, pkgErr } = mineErrors(safeServeOut, log, apiNames)
    // sandbox egress is allow-listed — a plugin whose own load error is a
    // blocked-network signature (ECONNREFUSED to a non-allowlisted host,
    // fetch timeout) failed because of policy, not necessarily because the
    // package is broken. Same honesty note the install stage already gives;
    // without it a network-dependent provider reads as a dead plugin.
    const egressBlocked = sb && pkgErr.some(l => EGRESS_BLOCKED.test(l) && !/models\.dev/.test(l))
    dumpDiag(`spec: ${spec}\napiNames: ${apiNames.join(', ')}\nverdict: ${why}\n\n` +
      `--- /api/plugin (head) ---\n${apiBrief}\n\n` +
      `--- serve output (tail 64k, password redacted) ---\n${safeServeOut}\n\n` +
      `--- opencode log (tail 256k) ---\n${log}`)
    return { ...base, status: 'failed', level: 'load',
      logExcerpt: tail(`${errLines ? `--- errors ---\n${errLines}\n` : ''}--- stream tail ---\n${log.slice(-300)}\n${why}${egressBlocked ? '\n[sandboxed egress is allow-listed — a load failure caused by blocked network is policy, not necessarily a broken package]' : ''}`) }
  }

  try {
    // feature-routed depth checks (L2/L3a) — level records deepest stage passed
    const feats = opts.features ?? []
    let level: VerifyResult['level'] = 'load'

    if (feats.includes('tui')) {
      const { checkTui } = await import('./tui.ts')
      const tui = await checkTui(env, run, { ...opts.tuiOpts, cwd: uh, ...(sb ? { command: `${sb.wrapper} opencode` } : {}) })
      if (!tui.ok) {
        // spawn-level tmux failures carry no package evidence (the plugin
        // never ran) — throw so the shard's harness:true lane drops it
        // instead of writing a false 'failed' (burns retries + feeds the
        // diagnose concern short-circuit on packages never actually tested)
        if (tui.harness) throw new Error(`tui check infrastructure: ${tui.log ?? 'spawn failed'}`)
        dumpDiag(`spec: ${spec}\ninteractive check failed:\n${tui.diag ?? tui.log ?? 'tui check failed'}`)
        return { ...base, status: 'failed', level: 'interactive', logExcerpt: tail(tui.log ?? 'tui check failed') }
      }
      level = 'interactive'
    }

    if (feats.includes('gui')) {
      const { checkGuiBundle, findGuiBundle, guiRuntime } = await import('./gui.ts')
      // git installs cache under git-<slug>-<hash>, not name@version — pass
      // the spec so the finder can compute that dir
      const found = findGuiBundle(uh, name, opts.git ? spec : undefined)
      if ('error' in found) {
        dumpDiag(`spec: ${spec}\ngui bundle lookup failed:\n${found.error}`)
        return { ...base, status: 'failed', level: 'render', logExcerpt: found.error }
      }
      let gui: { ok: boolean; stage?: string; error?: string }
      if (sb) {
        // evaluate the bundle OUTSIDE the shard process: a vm-realm escape then
        // lands on the nobody uid, which still cannot touch the results file.
        // staged runtime first: the sandbox uid can't necessarily read the
        // repo checkout (node --import tsx → ERR_MODULE_NOT_FOUND killed every
        // render check). guiRuntime copies gui.ts+main-guard.ts and installs
        // tsx/jsdom under tmpdir — world-traversable — once per shard process.
        // null → repo paths (local dev, readable checkout).
        const rt = await guiRuntime(run)
        const guiEntry = rt?.guiEntry ?? fileURLToPath(new URL('./gui.ts', import.meta.url))
        try {
          // node --import tsx, NOT `npx tsx`: npm exec reifies into a cache
          // dir the sandbox uid can't always write (EACCES spawn sh) and may
          // hit the network for a package already in devDependencies.
          // --conditions=browser: solid-js/web resolves its SERVER build under
          // plain node (isServer=true → every client API throws 'Client-only
          // API called on the server side'). The gui eval simulates the
          // browser host, so resolve the browser builds — jsdom/effect/tsx
          // have no conflicting browser export.
          const { stdout } = await urun('node', ['--conditions=browser', '--import', 'tsx', guiEntry, found.path],
            { cwd: rt?.cwd ?? process.cwd(), timeout: 90_000 })
          gui = JSON.parse(stdout.trim().split('\n').at(-1)!) as typeof gui
        } catch (e) {
          gui = { ok: false, stage: 'evaluate', error: `gui subprocess: ${String(e).slice(0, 500)}` }
        }
      } else {
        gui = await checkGuiBundle(found.src)
      }
      if (!gui.ok) {
        dumpDiag(`spec: ${spec}\ngui ${gui.stage}: ${gui.error}\nserve tail:\n${tail(serveOut)}`)
        return { ...base, status: 'failed', level: 'render', logExcerpt: `gui ${gui.stage}: ${gui.error}` }
      }
      level = 'render'
    }

    // dual-nature (plugin + skill): the plugin half just proved itself — check
    // the skill payload too so 'verified' honestly covers both advertised parts
    if (parts.includes('skill')) {
      const s = opts.git
        ? await checkSkillStructureGit(uh, urun, opts.git.repo, opts.git.sha)
        : await checkSkillStructure(uh, urun, spec)
      if (!s.ok) {
        dumpDiag(`spec: ${spec}\nplugin half passed (${level}); skill payload failed:\n${s.log ?? ''}`)
        return {
          ...base, status: 'failed', level,
          logExcerpt: tail(`plugin half passed (${level}); skill payload failed:\n${s.log}`),
        }
      }
    }

    return { ...base, status: 'verified', level }
  } finally {
    // L2's tmux session can outlive a wedged TUI check (kill-session is
    // best-effort in tui.ts) — one more scoped sweep catches any nobody-uid
    // leftover before the next target reuses this lane.
    if (sb) await sweepSandboxProcs(run, sb.user, uh)
  }
}

export async function ocVersion(env: NodeJS.ProcessEnv, run: ExecFn): Promise<string> {
  const { stdout } = await run('opencode', ['--version'], { env, timeout: 15_000 })
  return stdout.trim().replace(/^opencode\s*v?/i, '') || 'unknown'
}

/** Shard driver: verify a slice of {name,version,features} targets, write results JSON. */
export async function verifyShard(targets: (VerifyTarget | string)[], outPath: string,
  opts: { execFn?: ExecFn; home?: string; timeoutMs?: number; sandboxUser?: string;
    spawnFn?: SpawnFn; opencodeVersion?: string; bootWaitMs?: number; apiWaitMs?: number;
    tuiOpts?: { settleMs?: number; cols?: number; rows?: number } } = {}): Promise<VerifyResult[]> {
  // one sudo probe per shard. A REQUESTED sandbox that can't be established
  // must fail the shard, never degrade: running untrusted plugin code as the
  // runner uid puts results-*.json within the plugin's own reach (V-1 — it
  // could forge every 'verified' in the file). verify.yml hard-gates on the
  // same probe as a step, so this only trips on a transient sudo flake —
  // a red job + alert beats a green shard full of forgeable verdicts. Local
  // callers wanting in-process verification simply don't pass sandboxUser —
  // but then EVERY untrusted-code path runs as the invoking uid: `plugin add`
  // (install hooks), `serve` (plugin handlers), tmux (TUI) and the in-process
  // gui eval (node:vm is NOT a security boundary — a realm escape lands on the
  // shard's own uid and env). Loud warning, not a refusal: local dev on
  // already-trusted packages is a legitimate use, tests inject fns anyway.
  let sandboxUser = opts.sandboxUser
  if (!sandboxUser && !opts.execFn && !opts.spawnFn)
    console.warn('[verify] WARNING: no sandbox user — package code (install hooks, ' +
      'serve handlers, gui bundles) will execute as THIS uid with ambient env/home ' +
      'access. Only verify packages you already trust; set VERIFY_SANDBOX_USER=nobody ' +
      '(or opts.sandboxUser) for untrusted targets.')
  if (sandboxUser) {
    const probe = opts.execFn ?? exec
    const ok = await probe('sudo', ['-n', '-u', sandboxUser, 'true'], { timeout: 10_000 })
      .then(() => true).catch(() => false)
    if (!ok) {
      throw new Error(`sandbox user '${sandboxUser}' probe failed (sudo -n -u ${sandboxUser} true) — ` +
        `refusing to verify untrusted packages unconfined`)
    } else {
      // deep probe: `sudo -u nobody true` succeeding does NOT prove the
      // chown/mkdir/write chain works — the 2025-11-04 incident was exactly
      // that gap (runner-owned 0711 home → nobody EACCES → 48 packages
      // recorded install-failed in ~30s). Rehearse setupSandbox on a
      // throwaway home and prove the sandbox uid can actually write inside
      // uh. Failure here is INFRASTRUCTURE — fail the shard loudly rather
      // than degrade to unconfined execution of untrusted plugin code.
      const ph = mkdtempSync(join(tmpdir(), 'sbprobe-'))
      try {
        await setupSandbox(ph, sandboxUser, probe)
        await probe('sudo', ['-n', '-u', sandboxUser, 'touch', join(ph, 'u', '.probe')],
          { timeout: 10_000 })
      } finally {
        // cleanup is best-effort: `u` was chowned to the sandbox uid, so a
        // runner without group-write on it (umask 022, self-hosted) gets
        // EACCES unlinking nobody's .probe — and a successful probe would
        // fail the shard on cleanup alone. The probe dir lives under /tmp;
        // a leftover is harmless.
        try { rmSync(ph, { recursive: true, force: true }) } catch { /* leave it */ }
      }
    }
  }
  // Untrusted code runs inside this process (L3a gui bundles). A fire-and-forget
  // rejection (e.g. a bare `import()` the vm sandbox refuses) must not crash the
  // shard and take every result with it — Node's fatal-on-unhandled policy is
  // the wrong default for a sacrificial sandbox, so swallow with a log line.
  const onRej = (reason: unknown) => console.error('stray unhandled rejection (ignored):', reason)
  process.on('unhandledRejection', onRej)
  try {
    const results: VerifyResult[] = []
    mkdirSync(join(outPath, '..'), { recursive: true })
    // incremental flush — a hard crash (OOM/job timeout) mid-shard loses only
    // the in-flight target; merge collects whatever completed
    const flush = () => {
      const tmp = `${outPath}.tmp`
      writeFileSync(tmp, JSON.stringify(results, null, 2))
      renameSync(tmp, outPath)
    }
    const { sandboxUser: _raw, ...passOpts } = opts   // probe result wins, not the raw opt
    // one version probe per shard — the binary can't change between targets.
    // Runner-side on purpose: `opencode --version` executes no plugin code.
    const ocVer = passOpts.opencodeVersion ??
      await ocVersion({ PATH: process.env.PATH }, opts.execFn ?? exec).catch(() => 'unknown')
    // consecutive-throw circuit breaker: verifyPackage RETURNS 'failed' for
    // package problems — a throw means the harness itself broke (fs, sudo,
    // spawn). Three in a row is an outage, not three bad packages: stop
    // burning the remaining targets; they stay unverified for the next run.
    let harnessStreak = 0
    // lanes are wait-bound (install/serve/API polls burn wall clock, not CPU),
    // so widening them multiplies throughput per runner without more matrix
    // jobs. Isolation is per-TARGET not per-lane: uh is mkdtemp'd, the process
    // sweep is marker-scoped (sweepSandboxProcs), tmux sessions/sockets are
    // per-check private, and results/flush are shared in-process state on one
    // event loop — no locks needed. serve ports are ephemeral (--port 0).
    // VERIFY_LANES tunes it (CI bump-drain): default 4, ceiling 8 — past that
    // serve memory (~0.5GB/lane) and concurrent npm fetches start contending
    // instead of overlapping.
    const lanesEnv = Number(process.env.VERIFY_LANES)
    const LANES = Math.max(1, Math.min(8, Number.isFinite(lanesEnv) && lanesEnv > 0 ? Math.floor(lanesEnv) : 4))
    let cursor = 0
    let aborted = false
    const lane = async (): Promise<void> => {
      for (;;) {
        if (aborted || harnessStreak >= 3) return
        const i = cursor++
        if (i >= targets.length) return
        const target = coerceTarget(targets[i]!)
        try {
          results.push(await verifyPackage(target.name, {
            ...passOpts,
            opencodeVersion: ocVer,
            ...(sandboxUser ? { sandboxUser } : {}),
            ...(target.version ? { version: target.version } : {}),
            ...(target.git ? { git: target.git } : {}),
            ...(target.features ? { features: target.features } : {}),
            ...(target.parts ? { parts: target.parts } : {}),
          }))
          harnessStreak = 0
        } catch (e) {
          harnessStreak++
          // one bad target must not take the shard down — record it, but flag
          // it as a harness error so merge drops it instead of writing a false
          // package 'failed' (burns retries + feeds the diagnose concern
          // short-circuit on packages never actually tested)
          results.push({
            name: target.name,
            ...(target.version ? { version: target.version } : {}),
            status: 'failed', level: 'install',
            opencodeVersion: 'unknown',
            verifiedAt: new Date().toISOString(),
            logExcerpt: `harness error: ${String(e).slice(0, 2000)}`,
            harness: true,
          })
        }
        const r = results.at(-1)!
        console.log(`verify ${target.name}@${target.version ?? target.git?.sha?.slice(0, 12) ?? 'latest'}: ${r.status}`)
        flush()
        if (harnessStreak >= 3 && !aborted) {
          aborted = true
          console.error(`harness failure streak (${harnessStreak} consecutive throws) — aborting shard; ` +
            `${targets.length - results.length} targets left unverified for the next run`)
          return
        }
      }
    }
    await Promise.all(Array.from({ length: LANES }, lane))
    return results
  } finally {
    process.off('unhandledRejection', onRej)
  }
}

/* v8 ignore next 11 */
if (isMain(import.meta.url)) {
  const namesFile = process.argv[2]!
  const out = process.argv[3]!
  const names: (VerifyTarget | string)[] = JSON.parse(readFileSync(namesFile, 'utf8'))
  verifyShard(names, out, {
    ...(process.env.VERIFY_SANDBOX_USER ? { sandboxUser: process.env.VERIFY_SANDBOX_USER } : {}),
  }).catch(e => { console.error(e); process.exit(1) })
}
