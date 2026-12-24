/**
 * Server-plugin RPC layer — the privileged half of the market.
 *
 * Pre-2.6 this logic lived in the Electron GUI bundle's main-process half
 * behind Ipc.define. OpenCode 2.6 replaced the Electron desktop with Rune:
 * GUI plugins are sandboxed Psychoscript and can no longer spawn processes
 * or write the user's config, so every privileged operation moved here,
 * behind server plugin RPC (`POST /api/rpc/opencode-market/<method>`).
 * The GUI calls these through `Server.RpcAsync`; the progress/index events
 * arrive on the server event stream as `rpc.opencode-market.*`.
 *
 * The handlers are a direct port of the old main half — the security
 * invariants documented inline (approved-pin recheck, config-lock scoping,
 * restricted spawn env, bounded reads) all still apply.
 */
import { cleanSpec, dedupeToSpec, removeSpec, featuresMap, buildExtras, pluginSpec } from './spec.js'
import { fetchIndexCached, indexSnapshot, warmIndexCache, fetchOutcome, assertApprovedPin, installPlan, gitPinRef, fetchPkgVersionMeta, fetchPkgVersions, integrityMatches, skillTarget, readBodyBounded, assertFetchFinalUrl, resolveIndexUrl, isIndexUrl, isSkillsUrl, skillsUrl, scanSkillKeys, t, type MarketIndex } from './catalog.js'
import { installSkillTar, uninstallSkillDir, MAX_SKILL_TGZ } from './skill-install.js'
import { assertUninstallRef, assertSpecForName, assertSkillId, skillId, readJson, strArrayField, pluginEntries, writeJsonAtomic, marketLogPath, appendBounded, restrictedEnv, configPath, skillsRoot, writeSkillPermission, withConfigLock, probeActivation, reconcileConfigInventory, stampInstallTime, dropInstallTime, readInstallTimes } from './hostx.js'
import { setDevlogOn } from './devlog.js'
import { captureSnapshot, listSnapshots, rollbackSnapshot } from './snapshots.js'
import { listPresets, savePreset, applyPreset, deletePreset } from './presets.js'
import { ensureNpmRoute, registryEnvOverlay } from './netx.js'

/** Permissive object schema — inputs are validated for real inside the
 *  handlers by the same assert* gates the Electron main half used. The RPC
 *  layer's own validation must stay permissive or a forward-compatible
 *  caller field would bounce before reaching them. */
const OBJ: unknown = { type: 'object' }
const STR: unknown = { type: 'string' }

/** The wire definition. Written as a literal instead of Rpc.define so the
 *  server entry keeps loading on hosts whose @opencode/plugin predates the
 *  Rpc export — registration itself is guarded on ctx.rpc existing. */
export const MarketRpcDef = {
  id: 'opencode-market',
  methods: {
    index: { input: OBJ, output: OBJ },
    refreshIndex: { input: OBJ, output: OBJ },
    indexOutcome: { input: OBJ, output: STR },
    installed: { input: OBJ, output: OBJ },
    install: { input: OBJ, output: STR },
    update: { input: OBJ, output: STR },
    cancelInstall: { input: OBJ, output: STR },
    verifyActivation: { input: OBJ, output: STR },
    pkgVersions: { input: OBJ, output: OBJ },
    uninstall: { input: OBJ, output: OBJ },
    writeSkill: { input: OBJ, output: STR },
    uninstallSkill: { input: OBJ, output: OBJ },
    removeForeignSkill: { input: OBJ, output: OBJ },
    skillSource: { input: OBJ, output: OBJ },
    skillPermission: { input: OBJ, output: OBJ },
    devlog: { input: OBJ, output: STR },
    setDevlog: { input: OBJ, output: STR },
    readDevlog: { input: OBJ, output: STR },
    clearDevlog: { input: OBJ, output: STR },
    snapshots: { input: OBJ, output: OBJ },
    rollback: { input: OBJ, output: OBJ },
    presets: { input: OBJ, output: OBJ },
    savePreset: { input: OBJ, output: OBJ },
    applyPreset: { input: OBJ, output: OBJ },
    deletePreset: { input: OBJ, output: OBJ },
  },
  events: {
    progress: { schema: { type: 'object' } },   // { name, line, done?, ok?, cancelled? }
    index: { schema: { type: 'object' } },      // MarketIndex — a background revalidation changed the catalog
  },
} as const

type Emit = (name: 'progress' | 'index', data: Record<string, unknown>) => Promise<void>

/** Plugin context shape this file reads — structurally typed so older hosts
 *  (no rpc domain) still typecheck; registration is guarded at runtime. */
export interface RpcHostCtx {
  options?: { indexUrl?: unknown }
  plugin?: {
    list: (input?: { location?: { directory?: string } }) => Promise<{
      data?: { id?: string; source?: { type?: string; target?: string; version?: string; path?: string }; features?: Record<string, true> }[]
    }>
  }
  rpc?: {
    register: (def: unknown, handlers: Record<string, (input: never, call: unknown) => Promise<unknown>>) => Promise<{ events: { emit: Emit } }>
  }
}

/** Register the market RPC surface on hosts that support server plugin RPC
 *  (opencode ≥ 2.5-ish; the GUI requires ≥ 2.6.4 anyway). Returns true when
 *  registered. Older hosts keep every other entry (tui/server) working —
 *  they just have no RPC for a Psychoscript GUI to call. */
export async function registerMarketRpc(ctx: RpcHostCtx): Promise<boolean> {
  if (!ctx.rpc?.register) return false

  const jobs = new Map<string, import('node:child_process').ChildProcess>()
  // skill downloads own AbortControllers — cancelInstall reaches them too
  const skillJobs = new Map<string, AbortController>()
  // names that passed the jobs.has guard but haven't spawned yet — the
  // pin-recheck await sits in that gap, and without a claimed slot a
  // second call inside it would double-start the install. AbortControllers
  // (not just a Set) so cancelInstall can reach a claimed-but-childless
  // op — the pending half checks its signal before spawning
  const pendingInstall = new Map<string, AbortController>()
  // same window for skill installs — the index re-pull + packument fetch
  // sit between entry and skillJobs.set
  const pendingSkill = new Map<string, AbortController>()
  // names whose child was killed BY cancelInstall — the close event can't
  // tell a user-cancel from a crash (both arrive as code=null), so the
  // cancel path marks the name and the close handler reads it back.
  // Entries are consumed on close and cleared at each op's start.
  const cancelled = new Set<string>()
  const specByName: Record<string, string> = {}
  const idByName: Record<string, string> = {}
  const featByName: Record<string, Record<string, true> | undefined> = {}
  // host-side file logging — per-user path, size-bounded, honors the
  // client's devlog toggle via setDevlog (no silent writes when off)
  let devlogOn = false
  const lg = (s: string) => {
    if (!devlogOn) return
    void marketLogPath().then(p => appendBounded(p, `${new Date().toLocaleString('sv-SE')} ${s}\n`)).catch(() => {})
  }
  // env-aware resolution (OPENCODE_CONFIG > XDG_CONFIG_HOME > ~/.config) —
  // spawned `opencode` commands inherit the same vars via restrictedEnv, so
  // CLI writes and our direct read-modify-writes land in the same file
  const cfgPath = () => configPath()
  // client-supplied catalog URL (plugin options) validated + env fallback;
  // lastIndexUrl keeps installed()'s extras lookup on the SAME catalog the
  // client asked for — a second fetch at the default would double-pull
  let lastIndexUrl = resolveIndexUrl(ctx.options ?? null)
  const urlOrDefault = (u: unknown) => isIndexUrl(u) ? u : lastIndexUrl
  // start the disk→memIdx warm at registration — the read overlaps plugin
  // load so the first index() call finds the snapshot already in memory
  void warmIndexCache()

  // ── background update discovery ─────────────────────────────────────
  // The market's update indicator is only as fresh as the catalog copy it
  // reads — and before this loop, revalidation happened solely when a
  // client called index()/refreshIndex(), i.e. the user had to OPEN the
  // market to ever learn an update exists (the trust chain dead-ended at
  // "user remembers to look"). The server plugin is the always-on home:
  // it lives as long as opencode serve does, independent of any window.
  // Cost is deliberate: the health-sha gate means a no-change tick is a
  // single ~1KB probe; the multi-MB index only moves when the publication
  // really changed. A real change pushes the same `index` event the GUI
  // data layer already repaints on — zero client work needed.
  const revalidate = async () => {
    const u = lastIndexUrl
    const before = indexSnapshot(u)?.index
    try {
      await fetchIndexCached(u, true)
    } catch { return }   // snapshot fallback already happened inside; a total outage just means no news
    if (u !== lastIndexUrl) return   // source switched mid-flight — don't clobber the new view
    const now = indexSnapshot(u)?.index
    if (now && now !== before) void emit('index', now as unknown as Record<string, unknown>).catch(() => {})
  }
  // first tick shortly after boot (startup traffic settles first), then a
  // half-hour cadence — update availability is a hours-scale fact, not a
  // seconds-scale one. unref() is load-bearing: verifyActivation spawns
  // throwaway `opencode serve` probes that must exit when their work is
  // done; a referenced interval would pin every probe process alive.
  const bootTick = setTimeout(() => { void revalidate() }, 45_000)
  bootTick.unref?.()
  const beat = setInterval(() => { void revalidate() }, 30 * 60_000)
  beat.unref?.()

  // emit wrappers are filled in once registration lands — handlers only run
  // after that, so the closure is never read unset
  let emit: Emit = () => Promise.resolve()

  const push = (name: string, line: string) => void emit('progress', { name, line }).catch(() => {})
  const doneEvt = (name: string, ok: boolean, wasCancelled = false) =>
    void emit('progress', { name, line: '', done: true, ok, ...(wasCancelled ? { cancelled: true } : {}) }).catch(() => {})
  const isCancelled = (x: unknown) => x instanceof Error && x.message === 'cancelled'

  const handlers = {
    index: async (p: { url?: unknown }) => {
      const u = urlOrDefault(p?.url)
      lastIndexUrl = u
      await warmIndexCache()   // disk → memIdx once per process, so a
      // restarted opencode still has a snapshot to paint instantly
      const run = fetchIndexCached(u) as Promise<MarketIndex>
      const snap = indexSnapshot(u)
      if (!snap) return run   // nothing cached — cold load, keep blocking
      // stale-while-revalidate: serve the snapshot now; push the fresh
      // index only when the revalidation really wrote new content — a
      // TTL/sha-hit leaves the cached object untouched (same reference)
      void run.then(() => {
        if (u !== lastIndexUrl) return   // source switched mid-flight — don't clobber the new view
        const now = indexSnapshot(u)
        if (now && now.index !== snap.index) void emit('index', now.index as unknown as Record<string, unknown>).catch(() => {})
      }, () => { /* snapshot already painted — failed revalidate just leaves it */ })
      return snap.index
    },
    refreshIndex: (p: { url?: unknown }) => {
      lastIndexUrl = urlOrDefault(p?.url)
      return fetchIndexCached(lastIndexUrl, true) as Promise<MarketIndex>
    },
    indexOutcome: (p?: { url?: unknown }) => Promise.resolve(fetchOutcome(urlOrDefault(p?.url))),
    installed: async (p?: { names?: unknown }) => {
      const { execFile } = await import('node:child_process')
      const { readdirSync, existsSync, readFileSync, statSync } = await import('node:fs')
      const { homedir } = await import('node:os')
      const { join } = await import('node:path')
      // rebuild per call — these grew monotonically so an uninstalled
      // entry's spec/id lingered for the rest of the process lifetime
      for (const k of Object.keys(specByName)) delete specByName[k]
      for (const k of Object.keys(idByName)) delete idByName[k]
      for (const k of Object.keys(featByName)) delete featByName[k]
      // clean → host-reported source.type, for reconciliation's removal pass
      const liveTypes: Record<string, string> = {}
      // host-id → source.path for local plugins — the config reconcile adds
      // the config's literal PATH as a key while the snapshot keys the same
      // plugin by id; the path key never matches a catalog entry and only
      // duplicates the card, so post-reconcile it merges into the id key
      const localPathById: Record<string, string> = {}
      const map: Record<string, string> = {}
      // host inventory first — source.target is the npm package name, which
      // is what catalog entries match on (CLI list reports internal ids).
      // apiOk/cliOk mean the inventory could actually be READ (empty is
      // fine) — both failing means the installed badges we're about to
      // report are silently incomplete
      let apiOk = false, cliOk = false
      try {
        if (ctx.plugin?.list) {
          const res = await ctx.plugin.list()
          apiOk = true   // set only after the call lands — a throwing
          // list() must still count as inventory-unreachable (degraded)
          lg(`installed(): host api ${(res.data ?? []).length} items ${JSON.stringify((res.data ?? []).map(x => [x.source?.type, x.source?.target, x.source?.version]))}`)
          Object.assign(featByName, featuresMap(res.data ?? []))
          for (const x of res.data ?? []) {
            if (x.source?.type === 'package' && x.source.target) {
              const clean = cleanSpec(x.source.target)
              liveTypes[clean] = 'package'
              map[clean] = x.source.version ?? '?'
              specByName[clean] = x.source.target
              if (x.id) idByName[clean] = String(x.id)
            } else if (x.source?.type === 'local' && x.id) {
              const clean = String(x.id)
              map[clean] = 'local'; specByName[clean] = clean; idByName[clean] = clean
              if (typeof x.source.path === 'string') localPathById[clean] = x.source.path
            } else if ((x.source?.type === 'git' || x.source?.type === 'github') && x.source?.target) {
              // git-spec installs (owner/repo, github:, git urls) — shown
              // as 'local' unless the host reports a pinned version; never
              // claimed catalog-verified (unpinned refs move)
              const clean = cleanSpec(x.source.target) || String(x.source.target)
              liveTypes[clean] = String(x.source?.type ?? 'git')
              map[clean] = x.source.version ?? 'local'
              specByName[clean] = x.source.target
              if (x.id) idByName[clean] = String(x.id)
            }
          }
        }
      } catch { /* host api unavailable */ }
      if (!Object.keys(map).length) try {
        const out = await new Promise<string>((res, rej) =>
          // restrictedEnv for parity with install/update — the fallback
          // must not leak ambient secrets into a spawned process either
          execFile('opencode', ['plugin', 'list'], { timeout: 15_000, env: restrictedEnv() }, (e, o, er) => e ? rej(new Error(er || e.message)) : res(o)))
        cliOk = true
        for (const ln of out.split('\n').slice(1)) {
          const [id, ver, src] = ln.trim().split(/\s{2,}/)
          if (id) {
            map[id] = ver ?? '?'
            if (src) {
              const clean = cleanSpec(src)
              map[clean] = ver ?? '?'
              specByName[clean] = src
              idByName[clean] = id
            }
          }
        }
      } catch { /* plugin list unavailable — skills are still reported */ }
      // scan per root — ownership is answerable only knowing WHICH root a
      // skill sits in: the market manages the opencode root alone, and only
      // dirs carrying its manifest. .claude/.agents are other tools' turf.
      const skillsRootDir = await skillsRoot()
      const lsInj = (d: string) => readdirSync(d), fileInj = (x: string) => existsSync(x)
      const ownScan = scanSkillKeys([skillsRootDir], lsInj, fileInj)
      const extScan = scanSkillKeys(
        [join(homedir(), '.claude', 'skills'), join(homedir(), '.agents', 'skills')], lsInj, fileInj)
      Object.assign(map, ownScan, extScan)
      const foreignSkills: string[] = []
      for (const key of Object.keys(ownScan)) {
        const id = key.slice('__skill_'.length)
        // file-skills (<id>.md) can carry no manifest — foreign by construction
        if (existsSync(join(skillsRootDir, `${id}.md`))) { foreignSkills.push(id); continue }
        if (!existsSync(join(skillsRootDir, id, '.market-skills.json'))) foreignSkills.push(id)
      }
      const externalSkills = Object.keys(extScan)
        .map(k => k.slice('__skill_'.length)).filter(id => !(('__skill_' + id) in ownScan))
      // plugin.list is the server's LOADED snapshot — it only re-reads
      // opencode.json at restart, so installs/uninstalls are invisible in
      // it for the rest of the session. The config is fresh the moment any
      // add/remove lands; reconcile adds, version-overrides and removes.
      const stale = await reconcileConfigInventory(map, liveTypes)
      for (const name of stale) { delete specByName[name]; delete idByName[name] }
      // one install, one key: drop the config-literal path key when the
      // snapshot's id key for the same local plugin is present (the path
      // spelling must match exactly — symlink/case variants keep both,
      // which is the honest failure mode: better a duplicate than a loss)
      for (const [id, p] of Object.entries(localPathById)) {
        if (map[id] !== undefined && map[p] !== undefined) delete map[p]
      }
      // installed plugins with no catalog entry still get a card — but a
      // catalog outage must NOT blank the whole inventory: degrade extras
      // (can't tell installed-but-uncataloged from installed-and-listed)
      // and keep the versions/skills already gathered
      let idxNames = new Set<string>()
      let extras: { name: string; version: string }[] = []
      try {
        // the client already fetched+sanitized the index for display — reuse
        // its name list instead of pulling the multi-MB catalog a second
        // time just to split cataloged vs uncataloged specs
        const given = Array.isArray(p?.names) ? p.names.filter((x): x is string => typeof x === 'string') : null
        idxNames = given ? new Set(given) : new Set(((await fetchIndexCached(lastIndexUrl))?.plugins ?? []).map(x => x.name))
        extras = buildExtras(specByName, idByName, map, idxNames)
        for (const x of extras) map[x.name] = x.version
      } catch { lg('installed(): catalog unreachable — extras degraded (no uncataloged split)') }
      // degraded = every plugin-inventory path failed — skills may still
      // be reported from disk, but plugin-side "installed" badges are
      // unverifiable and the client must say so (invDown)
      // install-time evidence, merged into one map: plugin halves from the
      // market ledger (opencode itself records none — verified across the
      // host schema), skill halves from their own install manifest. Manifests
      // written before timestamps existed fall back to the manifest file's
      // birth/mtime — honest approximation of when the bytes landed.
      const installTimes = await readInstallTimes()
      for (const key of Object.keys(ownScan)) {
        const id = key.slice('__skill_'.length)
        if (`__skill_${id}` in installTimes) continue
        try {
          const mf = join(skillsRootDir, id, '.market-skills.json')
          const m = JSON.parse(readFileSync(mf, 'utf8')) as { firstAt?: string; lastAt?: string }
          let firstAt = typeof m.firstAt === 'string' ? m.firstAt : undefined
          const lastAt = typeof m.lastAt === 'string' ? m.lastAt : undefined
          if (!firstAt) {
            const st = statSync(mf)
            const cands = [st.birthtimeMs, st.mtimeMs].filter(x => x > 0)
            if (cands.length) firstAt = new Date(Math.min(...cands)).toISOString()
          }
          if (firstAt || lastAt) installTimes[`__skill_${id}`] = { firstAt, lastAt }
        } catch { /* no manifest (foreign) or unreadable — no stamp */ }
      }
      return { versions: map, extras, features: featByName, foreignSkills, externalSkills, installTimes, degraded: !(apiOk || cliOk) }
    },
    install: async (p: { name: string; spec?: string; dev?: boolean }) => {
      const { spawn } = await import('node:child_process')
      assertSpecForName(p.name, p.spec)
      // double-click / retry-during-flight guard — jobs.set would orphan
      // the first child while its stdout handlers still emit progress.
      // pendingInstall closes the pin-recheck await window between the
      // guard and jobs.set (two rapid calls could both see empty).
      if (jobs.has(p.name) || pendingInstall.has(p.name)) throw new Error(t('installRunning'))
      const pac = new AbortController()
      pendingInstall.set(p.name, pac)
      const spec = p.spec ?? p.name          // catalog-approved pinned spec (name@ver)
      // the client's entry can lag the publication by up to TTL — a
      // version concern'd inside that window must NOT install. Health-
      // cheap recheck: a moved manifest sha forces a real re-pull.
      // p.dev skips it: the dev-mode version picker deliberately installs
      // versions the catalog never approved — assertSpecForName still
      // pins the name; the chosen version is the dev's own responsibility.
      if (!p.dev) try { await assertApprovedPin(() => fetchIndexCached(lastIndexUrl, true), p.name, spec) }
      catch (x) { pendingInstall.delete(p.name); throw new Error(/catalog moved|not in catalog/.test(String(x)) ? t('catalogMoved') : String(x)) }
      else lg(`install ${p.name}: dev override — skipping approved-pin check for ${spec}`)
      const clean = cleanSpec(spec)
      // NO withConfigLock around the spawn — the lock guards config
      // read-modify-write sections, and `plugin add` writes config in the
      // CLI process outside our lock either way. Holding it across a
      // 90s spawn queued every other config op behind the sweep. The
      // claim stays through spawn AND the dedupe below: the close→dedupe
      // gap used to release both jobs and pendingInstall, letting a
      // second op (or uninstall) slip between `plugin add` and the
      // config rewrite.
      try {
        if (pac.signal.aborted) throw new Error('cancelled')
        push(p.name, `install ${spec}`)
        await captureSnapshot('install', p.name)   // pre-state captured before the first byte moves; never throws and costs a ms-scale file copy
        cancelled.delete(p.name)   // clear a stale mark from a prior op
        // reachability: if direct npm already died this process, the child
        // must not reproduce the same failure — route it through the mirror
        // (only when the user has no registry config of their own; netx
        // decides). Transparency: the progress stream says when it happens
        if (await ensureNpmRoute() === 'mirror') push(p.name, 'npm registry unreachable — using mirror npmmirror.com')
        const overlay = registryEnvOverlay()
        await new Promise<void>((res, rej) => {
          const child = spawn('opencode', ['plugin', 'add', spec], { env: restrictedEnv(overlay) })
          jobs.set(p.name, child)
          child.stdout?.on('data', (d: Buffer) => push(p.name, String(d).trim()))
          child.stderr?.on('data', (d: Buffer) => push(p.name, String(d).trim()))
          let timedOut = false
          let spawnFailed = false
          const kill = setTimeout(() => { timedOut = true; child.kill('SIGTERM') }, 90_000)
          child.on('close', (code, signal) => {
            clearTimeout(kill); jobs.delete(p.name)
            // spawn-failed children also emit 'close' — without this the
            // error path's rejection and this handler's resolution both run
            if (spawnFailed) return
            // user-cancel and watchdog-timeout are not failures — report
            // them as such instead of 'exit null' (a killed child arrives
            // with code=null, indistinguishable from a crash without this)
            if (cancelled.has(p.name)) { cancelled.delete(p.name); rej(new Error('cancelled')); return }
            if (timedOut) { rej(new Error('timeout 90s')); return }
            code === 0 ? res() : rej(new Error(`exit ${code ?? signal ?? '?'}`))
          })
          child.on('error', (e: Error) => { clearTimeout(kill); jobs.delete(p.name); spawnFailed = true; rej(e) })
        })
        // `plugin add` APPENDS rather than dedupes — a same-name spec in
        // another form (installed() lag, manual edits, prior failed
        // dedupe) would linger forever. Same rewrite update() runs,
        // under the lock that exists for exactly this RMW.
        await withConfigLock(async () => {
          const cfg = await cfgPath()
          const d = await readJson(cfg)
          const list = pluginEntries(d)
          const before = list.map(pluginSpec).filter((s): s is string => s !== null && cleanSpec(s) === clean)
          d.plugins = dedupeToSpec(list, spec)
          await writeJsonAtomic(cfg, d)
          if (before.length !== 1 || before[0] !== spec) { push(p.name, `config deduped ${before.join(',')} → ${spec}`); lg(`install ${p.name}: config rewritten (${before.length} specs → ${spec})`) }
        })
        void stampInstallTime(p.name)
        lg(`install ${p.name}: ok`); doneEvt(p.name, true); return 'installed'
      } catch (x) {
        push(p.name, `install ${isCancelled(x) ? 'cancelled' : `failed: ${String(x)}`}`)
        lg(`install ${p.name}: ${isCancelled(x) ? 'cancelled' : `FAILED ${String(x)}`}`)
        doneEvt(p.name, false, isCancelled(x)); throw x
      } finally { pendingInstall.delete(p.name) }
    },
    update: async (p: { name: string; spec?: string; dev?: boolean }) => {
      const { spawn } = await import('node:child_process')
      assertSpecForName(p.name, p.spec)
      // pendingInstall closes the same pre-spawn window as install —
      // a sweep lane and a manual click must not double-start a spec
      if (jobs.has(p.name) || pendingInstall.has(p.name)) throw new Error(t('installRunning'))
      const pac = new AbortController()
      pendingInstall.set(p.name, pac)
      lg(`update ${p.name}: called`)
      const pin = p.spec ?? p.name             // catalog-approved pinned spec
      const clean = cleanSpec(pin)
      // same stale-window guard as install — pin must still equal the
      // catalog-approved spec before spawn/config writes happen.
      // p.dev skips it (version picker): name check already ran above.
      if (!p.dev) try { await assertApprovedPin(() => fetchIndexCached(lastIndexUrl, true), p.name, pin) }
      catch (x) { pendingInstall.delete(p.name); throw new Error(/catalog moved|not in catalog/.test(String(x)) ? t('catalogMoved') : String(x)) }
      else lg(`update ${p.name}: dev override — skipping approved-pin check for ${pin}`)
      lg(`update ${p.name}: pin=${pin} clean=${clean}`)
      // claim released + abort checked BEFORE the spawn — the same
      // atomic hand-off install() uses, except the claim is NOT released
      // here: it stays through spawn AND the dedupe RMW (finally below),
      // closing the close→dedupe window where a second op could start
      // while this one's config rewrite was still pending. The spawn
      // itself must NOT sit inside withConfigLock: the mutex exists for
      // config RMW sections, and holding it across a 90s `plugin add`
      // queued every other config op (uninstall, skillSource,
      // skillPermission, other updates' dedupe) behind the sweep. Only
      // the dedupe below locks.
      try {
        if (pac.signal.aborted) throw new Error('cancelled')
        push(p.name, `install ${pin}`)
        await captureSnapshot('update', p.name)
        cancelled.delete(p.name)   // clear a stale mark from a prior op
        if (await ensureNpmRoute() === 'mirror') push(p.name, 'npm registry unreachable — using mirror npmmirror.com')
        const overlay = registryEnvOverlay()
        await new Promise<void>((res, rej) => {
          const child = spawn('opencode', ['plugin', 'add', pin], { env: restrictedEnv(overlay) })
          jobs.set(p.name, child)
          child.stdout?.on('data', (d: Buffer) => push(p.name, String(d).trim()))
          child.stderr?.on('data', (d: Buffer) => push(p.name, String(d).trim()))
          let timedOut = false
          const kill = setTimeout(() => { timedOut = true; child.kill('SIGTERM') }, 90_000)
          child.on('close', (code, signal) => {
            clearTimeout(kill); jobs.delete(p.name)
            // cancelled/timeout surface through the catch below, which
            // emits the done event exactly once (cancelled flag included)
            if (cancelled.has(p.name)) { cancelled.delete(p.name); rej(new Error('cancelled')); return }
            if (timedOut) { rej(new Error('timeout 90s')); return }
            code === 0 ? res() : rej(new Error(`exit ${code ?? signal ?? '?'}`))
          })
          child.on('error', (e: Error) => { clearTimeout(kill); jobs.delete(p.name); rej(e) })
        })
        // config dedupe is the ONLY section that needs the lock — it is a
        // fast read-modify-write, and serializing it against other config
        // writers is what the mutex is for
        await withConfigLock(async () => {
          const cfg = await cfgPath()
          const d = await readJson(cfg)
          const list = pluginEntries(d)
          const before = list.map(pluginSpec).filter((s): s is string => s !== null && cleanSpec(s) === clean)
          d.plugins = dedupeToSpec(list, pin)
          await writeJsonAtomic(cfg, d)
          if (before.length !== 1 || before[0] !== pin) { push(p.name, `config deduped ${before.join(',')} → ${pin}`); lg(`update ${p.name}: config rewritten (${before.length} specs → ${pin})`) }
        })
        void stampInstallTime(p.name)
        lg(`update ${p.name}: pinned update ok`); doneEvt(p.name, true); return 'updated'
      } catch (x) {
        push(p.name, `update ${isCancelled(x) ? 'cancelled' : `failed: ${String(x)}`}`)
        lg(`update ${p.name}: ${isCancelled(x) ? 'cancelled' : `FAILED ${String(x)}`}`)
        doneEvt(p.name, false, isCancelled(x)); throw x
      } finally { pendingInstall.delete(p.name) }
    },
    cancelInstall: async (p: { name: string }) => {
      const name = typeof p?.name === 'string' ? p.name : ''
      // mark BEFORE killing — the child's close handler reads this to
      // tell a user-cancel (code=null too) apart from a real failure
      if (jobs.has(name)) cancelled.add(name)
      jobs.get(name)?.kill('SIGTERM'); jobs.delete(name)
      // a skill-half download owns an AbortController instead of a child —
      // 'cancel' must reach it too (was spawn-only: skill fetches ran on)
      skillJobs.get(name)?.abort(); skillJobs.delete(name)
      // a claimed-but-childless op (pin recheck / index re-pull in
      // flight) has nothing to kill yet — its abort signal makes it
      // stop at the next step instead of spawning past the cancel
      pendingInstall.get(name)?.abort(); pendingInstall.delete(name)
      pendingSkill.get(name)?.abort(); pendingSkill.delete(name)
      return 'cancelled'
    },
    uninstall: async (p: { name: string }) => {
      const name = p?.name
      // broader than assertPkgName on purpose: git-spec installs record
      // owner/repo, git urls, scp syntax etc. in plugins[] — removeSpec
      // only string-compares, so any well-formed spec ref is safe here
      // (assertPkgName rejected every git install → GUI couldn't remove it)
      assertUninstallRef(name)
      // in-flight guard — an install/update spawn rewriting opencode.json
      // must not interleave with this RMW (spec resurrect / lost update).
      // jobs/pending* key on the catalog name; cleanSpec normalizes a
      // spec-shaped ref to the same key
      const ref = cleanSpec(name)
      if (jobs.has(ref) || pendingInstall.has(ref) || pendingSkill.has(ref)) throw new Error(t('installRunning'))
      lg(`uninstall ${name}: called`)
      // remove the config spec(s) — daemon rescan unloads; CLI `plugin remove`
      // takes a spec, not the catalog name, and silently misses pinned specs
      return withConfigLock(async () => {
        const cfg = await cfgPath()
        const d = await readJson(cfg)
        const list = pluginEntries(d)
        let keep: unknown[]
        try { keep = removeSpec(list, name, idByName) }
        catch {
          // already gone IS the end state the user asked for — idempotent
          // success, not an error dead-end (the daemon's stale snapshot can
          // keep the card visible one refresh either way)
          lg(`uninstall ${name}: no spec matched — already absent`)
          void dropInstallTime(name)
          return { status: 'not-found' }
        }
        d.plugins = keep
        await captureSnapshot('uninstall', name)   // inside the lock: the snapshot is exactly pre-write
        await writeJsonAtomic(cfg, d)
        lg(`uninstall ${name}: removed ${list.length - keep.length} spec(s)`)
        void dropInstallTime(name)
        return { status: 'removed' }
      })
    },
    // skills are file-system installs: extract tarball → config/skills/<name>.
    // The client only NAMES the entry — the host resolves the download
    // URL (github: the scanned commit sha, never HEAD) and the SRI (index-
    // announced, packument fallback) from the cached catalog itself, so a
    // compromised client can't fetch arbitrary tarballs or pass
    // integrity:null to skip the digest.
    writeSkill: async (p: { name: string; ver?: string }) => {
      assertSkillId(p.name)
      // duplicate-call guard — a manual install and an updateAll lane
      // reaching the same entry would race installSkillTar on the same
      // dest dir (manifest written by one, files by the other). Owns a
      // separate claim domain from pendingInstall so a dual entry's two
      // halves never lock each other out.
      if (pendingSkill.has(p.name)) throw new Error(t('installRunning'))
      const pac = new AbortController()
      pendingSkill.set(p.name, pac)
      try {
        const entry = (await fetchIndexCached(lastIndexUrl, true))?.plugins?.find(e => e.name === p.name)
        if (!entry) throw new Error(`not in catalog: ${p.name}`)
        if (pac.signal.aborted) throw new Error('cancelled')
        const plan = installPlan(entry)
        let url: string
        let integrity: string | null = null
        if (plan.skill === 'github') {
          // source.version is the scanned tree sha — gitPinRef fails closed on
          // a missing/malformed pin (never resolves a floating ref — the
          // bytes installed must equal what the pipeline reviewed)
          url = `https://codeload.github.com/${entry.source!.repo}/tar.gz/${gitPinRef(entry.source?.version)}`
        } else if (plan.skill === 'npm') {
          // a dev pick retargets the tarball to that version: skillTarget
          // drops the catalog integrity anchor for picked bytes (it would
          // false-fail) and keeps the packument's own dist.integrity —
          // mirrors the TUI's installSkill pick path (#8523 parity)
          const ver = p.ver && p.ver !== entry.latestVersion ? p.ver : entry.latestVersion
          if (!ver) throw new Error('no approved version to install')
          const meta = await fetchPkgVersionMeta(entry.name, ver)
          if (!meta.tarball) throw new Error(`no tarball for v${ver}`)
          url = meta.tarball
          integrity = skillTarget(entry.latestVersion, entry.integrity, meta.integrity, p.ver).integrity
        } else throw new Error('no skill part to install')
        await captureSnapshot('writeSkill', p.name, skillId(p.name))
        const ac = new AbortController()
        skillJobs.set(p.name, ac)
        let bytes: Uint8Array
        try {
          try {
            const res = await fetch(url, { signal: AbortSignal.any([ac.signal, AbortSignal.timeout(30_000)]) })
            if (!res.ok) throw new Error(`skill fetch failed: ${res.status}`)
            // redirects must not downgrade past the https-pinned tarball URL
            assertFetchFinalUrl(res, 'skill tarball')
            // stream-bounded read — a lying/absent content-length can't push
            // the whole tarball through memory before the size check runs
            bytes = await readBodyBounded(res, MAX_SKILL_TGZ, 'skill tarball')
          } catch (x) {
            // a user-cancel abort must surface as 'cancelled', not a raw
            // AbortError the client would dress up as a failure — the
            // 30s timeout abort leaves pac un-aborted and keeps its own
            // honest error
            if (pac.signal.aborted) throw new Error('cancelled')
            throw x
          }
        } finally { skillJobs.delete(p.name) }
        // fail closed on a KNOWN mismatch; null = unverifiable (no SRI /
        // no subtle crypto) and proceeds — github repo tarballs carry none
        const ok = await integrityMatches(bytes, integrity)
        if (ok === false) throw new Error('integrity mismatch — downloaded bytes do not match the reviewed artifact')
        // last cancel checkpoint before touching the disk
        if (pac.signal.aborted) throw new Error('cancelled')
        return installSkillTar({ name: p.name, gzipped: bytes, root: await skillsRoot() })
      } finally { pendingSkill.delete(p.name) }
    },
    uninstallSkill: async (p: { name: string }) => {
      assertSkillId(p.name)
      // same in-flight guard as uninstall — a skill install mid-flight
      // owns this dest dir; deleting under it would orphan its manifest
      if (pendingSkill.has(p.name) || skillJobs.has(p.name)) throw new Error(t('installRunning'))
      try {
        const sroot = await skillsRoot()
        const { existsSync } = await import('node:fs')
        const { join } = await import('node:path')
        // back up the dir that actually exists — legacy installs may sit at
        // the bare-name id instead of the namespaced one
        const tid = existsSync(join(sroot, skillId(p.name))) ? skillId(p.name) : p.name.split('/').pop()!
        await captureSnapshot('uninstallSkill', p.name, tid)
        await uninstallSkillDir(p.name, sroot)
        return { status: 'removed' }
      } catch (x) {
        // coded failures route the client instead of dying in the host's
        // defect channel (which swallows the message — users saw a bare
        // "RPC call failed" for a deliberate ownership refusal)
        const code = (x as { code?: string })?.code
        if (code === 'foreign') return { status: 'foreign' }
        if (code === 'strays') return { status: 'removed' }   // the skill itself is gone; strays are noise
        throw x
      }
    },
    // foreign skill dirs — present in the market's skills root but never
    // installed by it (no manifest). The normal path refuses them because
    // silent deletion of user files was once a real bug; THIS method is the
    // explicit escape: the client has shown the user the exact path and they
    // confirmed deletion of that one directory. Scope is deliberately
    // narrow: one exact dir inside the root, no sibling sweeps, and a dir
    // WITH a manifest is refused (that is the managed path's job).
    removeForeignSkill: async (p: { id: string }) => {
      assertSkillId(p.id)
      const { resolve, sep, join: jjoin } = await import('node:path')
      const { rmSync, existsSync } = await import('node:fs')
      const root = resolve(await skillsRoot())
      const dest = resolve(root, p.id)
      if (!dest.startsWith(root + sep)) throw new Error('id escapes skills root')
      if (!existsSync(dest)) return { status: 'not-found' }
      if (existsSync(jjoin(dest, '.market-skills.json'))) return { status: 'refused' }
      rmSync(dest, { recursive: true, force: true })
      lg(`removeForeignSkill ${p.id}: user-confirmed deletion of unmanaged dir`)
      return { status: 'removed' }
    },
    // read when no input; enable:true appends the url, enable:false strips
    // it — other skills[] entries are preserved either way
    skillSource: async (p: { url?: unknown; enable?: unknown } = {}) => {
      // loopback-http counts (isSkillsUrl) — a dev index derives a
      // loopback skills url; rejecting it silently toggled the DEFAULT
      // published catalog instead of the one the user asked for
      const url = isSkillsUrl(p?.url) ? p.url : skillsUrl(urlOrDefault(null))
      return withConfigLock(async () => {
        const cfg = await cfgPath()
        const d = await readJson(cfg)
        const list = strArrayField(d, 'skills')
        const wasEnabled = list.includes(url)
        if (p?.enable === true && !wasEnabled) { d.skills = [...list, url]; await writeJsonAtomic(cfg, d) }
        if (p?.enable === false && wasEnabled) { d.skills = list.filter(u => u !== url); await writeJsonAtomic(cfg, d) }
        return { url, enabled: p?.enable === true ? true : p?.enable === false ? false : wasEnabled }
      })
    },
    skillPermission: async (p: { id: string; mode?: 'allow' | 'deny' | 'ask' | null }) => {
      const cfg = await cfgPath()
      // empty id = read-only listing (the client enumerates installed skills
      // then asks which permissions are set)
      if (!p?.id) {
        const d = await readJson(cfg)
        const perms = (Array.isArray(d.permissions) ? d.permissions : [])
          .filter((r): r is { action: string; resource: string; effect: string } =>
            !!r && typeof r === 'object' &&
            typeof (r as { action?: unknown }).action === 'string' &&
            typeof (r as { resource?: unknown }).resource === 'string' &&
            typeof (r as { effect?: unknown }).effect === 'string')
        return Object.fromEntries(perms.filter(r => r.action === 'skill').map(r => [r.resource, r.effect]))
      }
      return withConfigLock(() => writeSkillPermission(cfg, p.id, p.mode ?? null))
    },
    // lifecycle undo — read-only listing; the rollback itself is a config+
    // disk mutation and refuses to run while any install lane is in flight
    // (restoring pre-state underneath a half-written install is how both
    // copies end up wrong)
    // object-wrapped: host validates output against `{type:'object'}` — a bare
    // array fails validation with rpc.invalid_output (2.6.7 verified live)
    snapshots: async () => ({ snapshots: await listSnapshots() }),
    presets: async () => ({ presets: await listPresets() }),  // object-wrapped — see snapshots
    savePreset: async (p: { name?: unknown }) => {
      const name = typeof p?.name === 'string' ? p.name.trim() : ''
      lg(`savePreset ${name}: called`)
      return savePreset(name)
    },
    applyPreset: async (p: { name?: unknown }) => {
      const name = typeof p?.name === 'string' ? p.name.trim() : ''
      lg(`applyPreset ${name}: called`)
      // oracle = catalog names from the resident copy — empty when the
      // catalog is unreachable, and presets.ts's union-of-presets fallback
      // keeps the conservative direction (unknown origin = never touched)
      const idx = indexSnapshot(lastIndexUrl)?.index
      const oracle = new Set<string>((idx?.plugins ?? []).map(e => e.name))
      const r = await applyPreset(name, oracle)
      lg(`applyPreset ${name}: ${r.status}`)
      return r
    },
    deletePreset: async (p: { name?: unknown }) => {
      const name = typeof p?.name === 'string' ? p.name.trim() : ''
      return deletePreset(name)
    },
    rollback: async (p: { id?: unknown }) => {
      const id = typeof p?.id === 'string' ? p.id : ''
      if (!id) throw new Error('missing snapshot id')
      if (jobs.size || pendingInstall.size || pendingSkill.size || skillJobs.size) throw new Error(t('installRunning'))
      lg(`rollback ${id}: called`)
      // a rollback is itself a mutation — capture the pre-rollback state so
      // "undo the undo" exists and nothing is ever unrecoverable. AWAITED,
      // unlike the install-lane captures: the mutation below starts in
      // microseconds, a fire-and-forget snapshot would race it
      await captureSnapshot('rollback', id)
      const r = await rollbackSnapshot(id)
      lg(`rollback ${id}: ${r.status}`)
      return r
    },
    readDevlog: async () => {
      try {
        const { readFileSync } = await import('node:fs')
        return readFileSync(await marketLogPath(), 'utf8').split('\n').filter(Boolean).slice(-100).join('\n')
      } catch { return '' }
    },
    clearDevlog: async () => {
      try {
        const { writeFileSync } = await import('node:fs')
        writeFileSync(await marketLogPath(), '')
      } catch { /* nothing to clear */ }
      return 'ok'
    },
    devlog: async (p: { line?: unknown }) => {
      if (!devlogOn) return 'off'
      await appendBounded(await marketLogPath(), `${new Date().toLocaleString('sv-SE')} ${String(p?.line ?? '').slice(0, 2000)}\n`)
      return 'ok'
    },
    setDevlog: async (p: { on?: unknown }) => { devlogOn = p?.on === true; setDevlogOn(devlogOn); return 'ok' },
    // self-confirm: isolated serve + API hit → real "did it load" verdict.
    // input is the pinned spec (name@approvedVersion) — a bare name would
    // resolve dist-tags.latest and test a version the user never got.
    verifyActivation: async (p: { spec: string }) => {
      const spec = typeof p?.spec === 'string' ? p.spec : ''
      const name = cleanSpec(spec)
      assertSpecForName(name, spec)
      return probeActivation(name, spec)
    },
    // dev-mode version-picker source — the sandboxed GUI has no network of
    // its own, so even this read-only packument lookup rides the RPC. The
    // name is validated as a catalog-shaped id before any fetch happens.
    pkgVersions: async (p: { name: string }) => {
      assertSpecForName(p.name, undefined)
      // wrapped in an object — the host's strict output codec rejects a
      // bare array against the object schema (rpc.invalid_output)
      return { versions: await fetchPkgVersions(p.name) }
    },
  }

  // the host validates handler output as a STRICT JSON value (effect codec
  // over the plain-json schema) — undefined fields anywhere in the payload
  // fail the whole call with rpc.invalid_output. Round-tripping through JSON
  // drops them exactly the way the wire format would anyway.
  const json = <T>(x: T): T => x === undefined ? null as T : JSON.parse(JSON.stringify(x)) as T
  const wrapped = Object.fromEntries(Object.entries(handlers).map(([k, h]) => [k,
    (input: never, call: unknown) => (h as (i: never, c: unknown) => Promise<unknown>)(input, call).then(json)]))

  const registration = await ctx.rpc.register(MarketRpcDef, wrapped as never)
  // emitted events get the same strict-JSON encode — an index payload with
  // undefined entry fields would silently fail to publish otherwise
  emit = (name, data) => registration.events.emit(name, json(data) as Record<string, unknown>).then(() => {})
  return true
}
