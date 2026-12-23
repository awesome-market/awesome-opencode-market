/**
 * TUI entry — marketplace dialog mirroring the desktop GUI.
 * Opens via ctx.ui.dialog (same as other plugins), not a full route page.
 * Keys: 1-7 tabs · / search · f filter · c category · arrows/hjkl 2D grid
 * nav · enter detail · i install · u uninstall (native confirm) ·
 * * favorite · esc back/close. Mouse: hover selects,
 * click opens detail.
 */
import { Plugin } from '@opencode/plugin/tui'
import { useTerminalDimensions, useKeyboard } from '@opentui/solid'
import { createSignal, createMemo, createEffect, For, Show, onMount, type JSX } from 'solid-js'
import { fetchIndexCached, indexSnapshot, warmIndexCache, fetchOutcome, search, sortEntries, categoriesOf, allCategories, inDays, hasUpdate, isDowngrade, verMarker, versionCmp, canInstall, installPlan, installSpec, verifyKeyOf, skillOnlyOf, halfState, halvesToSync, fetchPkgVersionMeta, fetchPkgVersions, integrityMatches, skillTarget, resolveIndexUrl, skillsUrl, indexAge, siteDetailUrl, removedReasonLabel, sanitize, scanSkillKeys, skillInstalledVer, t, tf, descOf, catLabel, setLangMode, EMPTY_STATE, sanitizeState, pinSpec, fmtN, gitPinRef, readBodyBounded, assertApprovedPin, assertFetchFinalUrl, enginesSatisfied, opVerb, type MarketEntry, type MarketIndex, type RemovedEntry, type LocalState, type InstallPlan } from './catalog.js'
import { dedupeToSpec, removeSpec, cleanSpec, featuresMap } from './spec.js'
import { installSkillTar, uninstallSkillDir, globalSkillsRoot, MAX_SKILL_TGZ } from './skill-install.js'
import { assertSpecForName, skillId, readJson, strArrayField, pluginEntries, writeJsonAtomic, marketLogPath, appendBounded, restrictedEnv, configPath, writeSkillPermission, withConfigLock, probeActivation, reconcileConfigInventory } from './hostx.js'
import { PKG_VERSION } from './version.js'
import { captureSnapshot, listSnapshots, rollbackSnapshot } from './snapshots.js'
import { listPresets, savePreset, applyPreset, deletePreset } from './presets.js'

type Tab = 'discover' | 'plugins' | 'skills' | 'favorites' | 'installed' | 'mySkills' | 'settings'
// labels go through t() — must be functions, not module consts, or they'd
// freeze at import-time language
const TABS = (): readonly (readonly [Tab, string])[] => [
  ['discover', t('tabDiscover')], ['plugins', t('tabPlugins')], ['skills', t('tabSkills')],
  ['favorites', t('tabFavorites')], ['installed', t('tabInstalled')], ['mySkills', t('tabMySkills')], ['settings', t('tabAdvanced')],
]
const SORTS = () => [['downloads', t('sortDownloads')], ['stars', t('sortStars')], ['name', t('sortName')], ['verified', t('sortVerified')]] as const
const RANGES = () => [[0, t('rangeAll')], [1, t('range1d')], [7, t('range7d')], [30, t('range30d')], [90, t('range90d')], [365, t('range1y')]] as const
// catalog endpoints resolve inside setup() — plugin options > env > default
// per-user debug log (not a predictable world-writable /tmp path) — resolved
// lazily; the label falls back to the display form until the real path is in
let LOG_FILE = '~/.config/opencode/market.log'

interface MarketState extends LocalState { devlog?: boolean }

export default Plugin.define({
  id: 'opencode-market',
  setup(ctx) {
    let pendingQuery = ''
    ctx.keymap.layer(() => ({
      mode: 'global',
      commands: [{
        id: 'opencode-market.open',
        title: 'Open Awesome Market',
        palette: true,
        slash: { name: 'market', arguments: true },
        run: (input) => {
          pendingQuery = typeof input === 'string' ? input : ''
          ctx.ui.dialog.clear()
          ctx.ui.dialog.show(() => <MarketDialog />)
          ctx.ui.dialog.set({ size: 'xlarge', centered: true })
        },
      }],
    }))

    function MarketDialog(): JSX.Element {
      const theme = ctx.theme
      const dims = useTerminalDimensions()
      const [store, mutate] = ctx.storage.store<MarketState>('opencode-market', { initial: EMPTY_STATE as MarketState })
      // catalog endpoint — plugin options (opencode.json) > env > dev-source
      // settings toggle > published default. Function, not const: reads
      // store.devSource reactively so the fetch effect re-resolves when the
      // setting flips (per-URL index cache keeps the two catalogs isolated —
      // dev entries can't leak into prod views or vice versa).
      const indexUrl = () => resolveIndexUrl((ctx as { options?: { indexUrl?: unknown } }).options, store.devSource)
      // the skills[] subscription is config state, not a dev flag — while it
      // is really enabled its settings item stays visible (can't-turn-off
      // rule) even outside dev mode
      const [skillSrcOn, setSkillSrcOn] = createSignal(false)
      void (async () => {
        try {
          const d = await readJson(await configPath())
          setSkillSrcOn(strArrayField(d, 'skills').includes(skillsUrl(indexUrl())))
        } catch { /* config unreadable — treat as off */ }
      })()
      const [idx, setIdx] = createSignal<MarketIndex | null>(null)
      const [idxErr, setIdxErr] = createSignal('')
      const [installed, setInstalled] = createSignal<Record<string, string>>({})
      // internal plugin ids keyed by catalog name — removeSpec needs them to
      // match pinned specs whose id != package name (GUI parity)
      const [installedIds, setInstalledIds] = createSignal<Record<string, string>>({})
      // live host features per name (GUI parity — installed entries filter
      // on what the host ACTUALLY reports, not the catalog's scanned guess)
      const [featMap, setFeatMap] = createSignal<Record<string, Record<string, true> | undefined>>({})
      // inventory health — refreshInstalled has several independent failure
      // paths; when ALL of them fail the installed badges silently vanish,
      // so say it out loud instead of looking like an empty inventory
      const [invDown, setInvDown] = createSignal(false)
      const [tab, setTab] = createSignal<Tab>('discover')
      const [query, setQuery] = createSignal(pendingQuery)
      const [cat, setCat] = createSignal('')
      const toggleCat = (c: string) => setCat(cat() === c ? '' : c)  // re-select deselects → 全部
      const [sortKey, setSortKey] = createSignal<string>('verified')
      const [asc, setAsc] = createSignal(false)
      const [days, setDays] = createSignal(0)
      const [sel, setSel] = createSignal(0)
      const [detail, setDetail] = createSignal<MarketEntry | null>(null)
      const [status, setStatus] = createSignal('')
      const [searchOn, setSearchOn] = createSignal(!!pendingQuery)
      const [settingsSel, setSettingsSel] = createSignal(0)
      const [devTaps, setDevTaps] = createSignal(0)   // version-footer tap counter (dev easter egg)
      // dev-mode version picker: name → chosen version; verLists caches the
      // packument version list per package (lazy — 'v' fetches on first use)
      const [pickVer, setPickVer] = createSignal<Record<string, string>>({})
      const verLists = new Map<string, { ver: string; at: string }[]>()
      const [findingsOpen, setFindingsOpen] = createSignal(false)
      // per-entry cancellables — a dual install runs a plugin spawn AND a
      // skill download concurrently, so each entry owns a SET of cancel fns
      // ('C' fires them all). The old map held only the ChildProcess: skill
      // installs were unguarded (double 'i' raced two tarballs) and 'C' could
      // never reach a fetch.
      const jobs = new Map<string, Set<() => void>>()
      // the search <input> consumes esc/enter to leave search mode, but the
      // modal keymap layer is a SEPARATE dispatch — stopPropagation can't reach
      // it, and depending on dispatch order act() may see the SAME keypress
      // after searchOn already flipped false (→ dialog.clear()). Timestamp the
      // input-side exit; act() swallows esc/enter for a short window after.
      let searchExitAt = 0
      const jobTrack = (name: string, cancel: () => void): (() => void) => {
        let s = jobs.get(name)
        if (!s) jobs.set(name, s = new Set())
        s.add(cancel)
        return () => { s.delete(cancel); if (!s.size) jobs.delete(name) }
      }
      let searchInput: { focus(): void; blur(): void } | undefined

      const log = (line: string) => {
        if (!store.devlog) return
        void marketLogPath().then(p => { LOG_FILE = p; return appendBounded(p, `${new Date().toLocaleString('sv-SE')} ${line}\n`) }).catch(() => {})
      }
      const location = () => ctx.location ?? ctx.data.location.default()
      const refreshInstalled = async () => {
        const map: Record<string, string> = {}
        const ids: Record<string, string> = {}
        // clean → host-reported source.type, for the reconciliation's
        // removal pass (local entries exempt — project dirs unprovable)
        const liveTypes: Record<string, string> = {}
        let apiOk = false
        try {
          const res = await ctx.client.plugin.list({ location: location() })
          apiOk = true
          setFeatMap(featuresMap(res.data ?? []) as Record<string, Record<string, true> | undefined>)
          for (const p of res.data ?? []) {
            if (p.source?.type === 'package' && p.source.target) {
              const clean = cleanSpec(String(p.source.target))
              liveTypes[clean] = 'package'
              map[clean] = p.source.version ?? '?'
              if (p.id) ids[clean] = String(p.id)
            } else if (p.source?.type === 'local' && p.id) {
              // dir-installed plugins — GUI maps them under their internal id
              const clean = String(p.id)
              map[clean] = 'local'; ids[clean] = clean
            } else if (p.source && ((p.source.type as string) === 'git' || (p.source.type as string) === 'github')) {
              // git-spec installs — visible but never claimed catalog-verified
              // (SDK union lacks 'git'/'github' — widen to the runtime shape;
              // the host does emit them)
              const src = p.source as { target?: string; version?: string }
              if (src.target) {
                const clean = cleanSpec(String(src.target)) || String(src.target)
                liveTypes[clean] = String(p.source?.type ?? 'git')
                map[clean] = src.version ?? 'local'
                if (p.id) ids[clean] = String(p.id)
              }
            }
          }
        } catch { /* server list unavailable */ }
        try {
          await ctx.data.location.skill.sync(location())
          for (const s of ctx.data.location.skill.list(location()) ?? []) map[`__skill_${s.id}`] = 'local'
        } catch { /* server skill list unavailable */ }
        const { readdirSync, existsSync } = await import('node:fs')
        const { homedir } = await import('node:os')
        const { join } = await import('node:path')
        Object.assign(map, scanSkillKeys(
          [await globalSkillsRoot(), join(homedir(), '.claude', 'skills'), join(homedir(), '.agents', 'skills')],
          d => readdirSync(d), p => existsSync(p)))
        // plugin.list is the daemon's LOADED snapshot — installs/uninstalls
        // only enter it at restart. The config is fresh the moment they land;
        // reconcile adds, version-overrides and removes against it.
        const stale = await reconcileConfigInventory(map, liveTypes)
        for (const name of stale) delete ids[name]
        setInstalled(map); setInstalledIds(ids)
        // plugin.list is THE plugin inventory — its failure means every
        // plugin-side installed badge is silently wrong, even when the disk
        // scan still found skills. Warn on any api failure, not just a
        // totally empty inventory (a partial read is still a lie).
        setInvDown(!apiOk)
      }
      onMount(() => {
        setLangMode(store.lang ?? 'auto')
        void refreshInstalled()
        if (searchOn()) setTimeout(() => searchInput?.focus(), 50)
      })
      // index fetch lives in an effect, not onMount — it must re-run when
      // the resolved source changes (dev-source toggle, or storage hydration
      // landing after setup). Errors land in idxErr; stale idx stays visible
      // meanwhile, same as refreshStale semantics elsewhere.
      createEffect(() => {
        const u = indexUrl()
        void (async () => {
          // disk → memIdx once per process — after an opencode restart the
          // snapshot below is what lets the list paint without the network
          await warmIndexCache()
          // stale-while-revalidate — paint the last snapshot instantly, then
          // swap only when the revalidation produced a different object (a
          // TTL/sha-hit resolves with the very same reference)
          const snap = indexSnapshot(u)
          if (snap) setIdx(snap.index)
          try {
            const i = await fetchIndexCached(u)
            if (i !== snap?.index) setIdx(i)
          } catch (e) { setIdxErr(String(e)) }
        })()
      })
      ctx.data.on('plugin.updated', () => void refreshInstalled())

      // tombstone lookup — installed names found in removed[] left the catalog
      // (npm-404 / filtered / manual …); surfaced on badges + detail, not
      // silently treated as a normal uncataloged plugin
      const removedIdx = createMemo(() =>
        new Map((idx()?.removed ?? []).filter(r => r.name).map(r => [r.name!, r])))
      const removedOf = (name: string): RemovedEntry | undefined => removedIdx().get(name)
      // feature-part filter — GUI parity (server/tui/gui/rpc chips)
      const [featSel, setFeatSel] = createSignal<Set<string>>(new Set())
      const toggleFeatSel = (k: string) => {
        const s = new Set(featSel())
        s.has(k) ? s.delete(k) : s.add(k)
        setFeatSel(s)
      }
      // installed-but-uncataloged plugins get synthetic cards (GUI parity)
      const extras = createMemo<MarketEntry[]>(() => {
        const names = new Set((idx()?.plugins ?? []).map(p => p.name))
        return Object.keys(installed())
          .filter(k => !k.startsWith('__skill_') && !names.has(k))
          .map(k => ({ name: k, slug: k, latestVersion: installed()[k], type: 'plugin', category: [], uncataloged: true, contains: ['plugin'] }) as MarketEntry)
      })
      const pool = createMemo(() => {
        let list = idx()?.plugins ?? []
        switch (tab()) {
          case 'plugins': list = list.filter(p => !p.contains?.includes('skill')); break
          case 'skills': list = list.filter(p => p.contains?.includes('skill')); break
          case 'favorites': list = list.filter(p => store.favorites[p.name]); break
          case 'installed': list = [...list.filter(p => installed()[p.name]), ...extras()]; break
          case 'mySkills': list = list.filter(p => p.contains?.includes('skill') && skillInstalledVer(installed(), p.name)); break
          case 'discover': case 'settings': default: break
        }
        if (days()) list = list.filter(p => inDays(p, days()))
        if (cat()) list = list.filter(p => categoriesOf(p).includes(cat()))
        if (featSel().size) list = list.filter(p => featuresOf(p).some(f => featSel().has(f)))
        if (query()) list = search(list, query())
        const s = sortEntries(list, sortKey())
        return asc() ? s.reverse() : s
      })
      // render cap — thousands of cards mount lazily; selection growth pages in more
      const [cap, setCap] = createSignal(120)
      createEffect(() => { pool(); setCap(120) })
      const shown = () => pool().slice(0, cap())
      const cats = createMemo(() => {
        let list = idx()?.plugins ?? []
        if (tab() === 'plugins' || tab() === 'installed') list = list.filter(p => !p.contains?.includes('skill'))
        if (tab() === 'skills' || tab() === 'mySkills') list = list.filter(p => p.contains?.includes('skill'))
        return allCategories(list)
      })
      // card grid adapts to terminal width — 2 cols only when a card still
      // gets ~48 chars; narrow screens collapse to a single column
      const cols = () => (dims().width ?? 120) >= 104 ? 2 : 1
      const descW = () => cols() === 2 ? 42 : Math.max(20, (dims().width ?? 120) - 14)
      const grid = createMemo(() => {
        const out: MarketEntry[][] = []
        const l = shown()
        const c = cols()
        for (let i = 0; i < l.length; i += c) out.push(l.slice(i, i + c))
        return out
      })
      // host-reported features beat catalog-declared ones for installed
      // entries — a plugin that only registers tui must not filter as server
      const featuresOf = (e: MarketEntry): string[] => {
        const real = featMap()[e.name]
        if (real) return Object.keys(real)
        return e.features ?? []
      }
      const verOf = (e: MarketEntry) => {
        const disk = skillInstalledVer(installed(), e.name)
        return disk ? (store.skillVers?.[e.name] ?? disk) : undefined
      }
      // pre-install compat warning — engines declared in the index vs the
      // running host version (ctx.app.version); warn BEFORE the click, not
      // after a load failure
      const hostVer = String((ctx.app as { version?: string } | undefined)?.version ?? '')
      const compatWarnOf = (e: MarketEntry): string | null => {
        const eng = e.compat?.engines
        if (!eng || !hostVer) return null
        return enginesSatisfied(hostVer, eng) === false ? tf('compatWarn', { req: eng, cur: hostVer }) : null
      }
      // the 'verified' claim was measured on a DIFFERENT host than the one
      // running — true during the post-bump re-verify window (staleHost tier
      // drains there first) and whenever the user's runtime leads/lags the
      // pipeline pin. 'unknown' host stays quiet (can't prove mismatch).
      const verifyStale = (e: MarketEntry): boolean => {
        const v = e.verification
        return v?.status === 'verified' && !!v.opencodeVersion && v.opencodeVersion !== 'unknown'
          && !!hostVer && v.opencodeVersion !== hostVer
      }
      const pick = () => pool()[sel()]
      let listScroll: { scrollTop: number; scrollTo(y: number): void } | undefined
      // selection near the render edge pulls the next page in
      const growCap = (i: number) => { if (i >= cap() - cols() * 2) setCap(c => Math.min(pool().length, c + 120)) }
      createEffect(() => {
        sel()
        setTimeout(() => {
          const r = listScroll
          if (!r) return
          const top = Math.floor(sel() / cols()) * 8
          const vp = Math.max(6, dims().height - 12)
          if (top < r.scrollTop) r.scrollTo(top)
          else if (top + 8 > r.scrollTop + vp) r.scrollTo(top + 8 - vp)
        }, 0)
      })

      // plugin half: `plugin add <pin>` + unconditional config dedupe.
      // `plugin add` APPENDS rather than dedupes, and it can leave a stale
      // same-name spec even on a "fresh" install (installed() lag, manual
      // edits) — so dedupe runs after EVERY successful add, not just updates.
      // Resolves when the spawn + config rewrite fully settled — updateAll's
      // serial lane awaits it so config writes can't race.
      // plugin-half in-flight domain — installPluginHalf/installSkill each
      // own one so updateAll's lanes can tell "sibling half of MY sweep" apart
      // from "an external install already running" (the shared jobs map can't)
      const pluginBusy = new Set<string>()
      const skillBusy = new Set<string>()
      // per-half result — 'cancelled' is NOT a failure: a sweep the user
      // stopped must not read as "N failed" in the summary
      type HalfResult = 'ok' | 'fail' | 'cancelled'
      // devPick comes from the 'i' path only — updateAll passes nothing so a
      // leftover pick can never steer a sweep away from the approved pin
      const installPluginHalf = async (e: MarketEntry, updating: boolean, devPick?: string): Promise<HalfResult> => {
        // dev-mode version pick overrides the catalog-approved pin —
        // assertSpecForName still pins the name; the approved-pin gate below
        // is skipped for picks (same `dev` flag semantics as the GUI host)
        // no downgrade op — defense-in-depth at the install site: a pick
        // at/below the installed version is inert even if a stale caller
        // forwarded it (render/label sites gate the same way)
        const iver = installed()[e.name]
        const usePick = !!devPick && !!e.latestVersion && devPick !== e.latestVersion
          && (!iver || versionCmp(devPick, iver) > 0)
        const pick = usePick ? devPick : undefined
        let pin: string
        // pinSpec itself throws on a crafted latestVersion — outside the try
        // it escaped as an unhandled rejection instead of a status line
        try { pin = usePick ? `${e.name}@${pick}` : installSpec(e); assertSpecForName(e.name, pin) } catch (x) { setStatus(`install fail ${e.name}: ${String(x)}`); return 'fail' }
        // claim BEFORE the awaits — the pin recheck (network) and the dynamic
        // import left jobs empty, so 'C' hit a noop (cancel lied: status said
        // cancelled while the spawn still ran) and a second 'i'/sweep lane
        // could double-start. busy marks this half for updateAll's lanes.
        pluginBusy.add(e.name)
        let child: import('node:child_process').ChildProcess | null = null
        let userCancel = false
        const un = jobTrack(e.name, () => { userCancel = true; child?.kill('SIGTERM') })
        try {
        // the render-time entry can lag the publication by up to TTL — a
        // version concern'd inside that window must NOT install (GUI host
        // does the same recheck before its spawn). Cheap when health.json
        // hasn't moved; a real re-pull when it has.
        try { if (!usePick) await assertApprovedPin(() => fetchIndexCached(indexUrl(), true), e.name, pin) }
        catch { setStatus(t('catalogMoved')); return 'fail' }
        if (userCancel) { setStatus(t('cancelled')); return 'cancelled' }
        const cw = compatWarnOf(e)
        if (cw) setStatus(cw)
        if (usePick) setStatus(`${t('installing')} ${pin}…`)
        else if (updating) setStatus(`${t('update')} ${e.name} → ${e.latestVersion ?? '?'}…`)
        else setStatus(tf('installingN', { name: e.name }))
        const { spawn } = await import('node:child_process')
        if (userCancel) { setStatus(t('cancelled')); return 'cancelled' }
        // same backup discipline as the RPC lane — EVERY mutation path
        // captures pre-state or the rollback guarantee is a lie
        await captureSnapshot(updating ? 'update' : 'install', e.name)
        return await new Promise<HalfResult>(resolve => {
          child = spawn('opencode', ['plugin', 'add', pin], { env: restrictedEnv() })
          // 90s ceiling — a wedged `plugin add` must not hold the dialog status
          // forever (GUI main already kills at 90s; the TUI had none)
          let timedOut = false
          let spawnFailed = false
          const kill = setTimeout(() => { timedOut = true; child?.kill('SIGTERM') }, 90_000)
          // child output is untrusted terminal text — strip control sequences
          // before it can reach the status line (custom-index ANSI injection)
          const push = (d: Buffer) => setStatus(sanitize(String(d).trim()).split('\n').filter(Boolean).pop() ?? '')
          child.stdout?.on('data', push); child.stderr?.on('data', push)
          child.on('close', code => {
            clearTimeout(kill)
            // spawn-failed children also emit 'close' — without this the
            // real error gets overwritten by a bogus 'exit null' status
            if (spawnFailed) return
            // a user-cancelled child arrives code=null — indistinguishable
            // from a crash without this check ('exit null' was a cancel lie)
            if (userCancel) { setStatus(t('cancelled')); resolve('cancelled'); return }
            if (timedOut) { setStatus(tf('installFailN', { name: e.name, exit: ' (timeout 90s)', key: 'i' })); log(`install fail ${e.name}: timeout`); resolve('fail'); return }
            if (code === 0) {
              void (async () => {
                try {
                  // config dedupe shares the process-wide lock — an uninstall
                  // or skillSource toggle must not interleave its RMW here
                  await withConfigLock(async () => {
                    const cfg = await configPath()
                    const d = await readJson(cfg)
                    const list = pluginEntries(d)
                    d.plugins = dedupeToSpec(list, pin)
                    await writeJsonAtomic(cfg, d)
                  })
                } catch (x) { setStatus(tf('updateFail', { err: String(x) })); resolve('fail'); return }
                void refreshInstalled()
                // activation probe — GUI parity: an isolated serve sandbox
                // proves the spec actually loads; 'unknown' is uncertainty,
                // not a negative verdict
                if (!updating) {
                  const verdict = await probeActivation(e.name, pin).catch(() => 'unknown' as const)
                  setStatus(verdict === 'activated' ? `${e.name} ${t('installed')} · ${t('activated')}`
                    : `${e.name} ${t('installed')} — ${t('restartNeeded')}`)
                } else setStatus(tf('updatedN', { name: e.name }))
                resolve('ok')
              })()
            }
            else { setStatus(tf('installFailN', { name: e.name, exit: ` (exit ${code})`, key: 'i' })); log(`install fail ${e.name}: exit ${code}`); resolve('fail') }
          })
          child.on('error', x => { clearTimeout(kill); spawnFailed = true; setStatus(tf('installFailN', { name: e.name, exit: `: ${x.message}`, key: 'i' })); log(`install throw ${e.name}: ${x}`); resolve('fail') })
        })
        } finally { un(); pluginBusy.delete(e.name) }
      }
      // skill half: tarball fetch + installSkillTar. Tracked in jobs with an
      // AbortController so 'C' can cancel the download (previously the fetch
      // was untracked — double 'i' raced two installs, 'C' couldn't reach it).
      const installSkill = async (e: MarketEntry, plan: InstallPlan, pick?: string): Promise<HalfResult> => {
        if (!plan.skill) return 'fail'
        // per-half busy mark — updateAll's skill lane checks THIS (not the
        // shared jobs map) so its plugin lane's registration can't read as
        // "external install in flight" and skip the sibling half
        skillBusy.add(e.name)
        const ac = new AbortController()
        let userCancel = false
        // the 30s abort used to surface as a generic AbortError — a timeout
        // is not a user cancel and deserves its own honest label
        let timedOut = false
        const un = jobTrack(e.name, () => { userCancel = true; ac.abort() })
        const timer = setTimeout(() => { timedOut = true; ac.abort() }, 30_000)
        try {
          setStatus(tf('installingN', { name: e.name }))
          // the render-time entry can lag the publication — resolve the
          // CURRENT catalog entry (moved health sha forces a re-pull) and
          // build the download from IT, never the possibly-stale click.
          // No `?? e` fallback: an entry that dropped from the fresh index was
          // removed/concern'd inside the TTL window — installing the stale pin
          // anyway is exactly the bypass assertApprovedPin exists to close
          // (GUI writeSkill refuses the same case). A fetch failure surfaces
          // as its real error instead of silently installing anyway.
          const freshIdx = await fetchIndexCached(indexUrl(), true)
          const fresh = freshIdx?.plugins?.find(x => x.name === e.name)
          if (!fresh) throw new Error(t('catalogMoved'))
          const planNow = installPlan(fresh)
          if (!planNow.skill) throw new Error(t('catalogMoved'))
          let url: string
          let integrity: string | null = null
          if (planNow.skill === 'github') {
            // repo skills pin to the scanned COMMIT sha (source.version) —
            // installed bytes equal what the pipeline reviewed; gitPinRef
            // fails closed on a missing/malformed pin (crafted/custom index)
            // — a floating ref installs unreviewed bytes (no SRI exists
            // for git archives)
            const repo = fresh.source?.repo
            if (!repo) throw new Error(t('catalogMoved'))
            url = `https://codeload.github.com/${repo}/tar.gz/${gitPinRef(fresh.source?.version)}`
          } else {
            // pin to the catalog-approved version — dist-tags.latest is the
            // pendingUpdate users are NOT allowed to get yet (hold semantics).
            // A dev pick retargets the tarball to that version: skillTarget
            // drops the catalog integrity anchor for picked bytes (it would
            // false-fail) and keeps the packument's own dist.integrity.
            const ver = pick && pick !== fresh.latestVersion ? pick : fresh.latestVersion
            if (!ver) throw new Error('no approved version to install')
            const meta = await fetchPkgVersionMeta(fresh.name, ver)
            if (!meta.tarball) throw new Error(`no tarball for v${ver}`)
            url = meta.tarball
            integrity = skillTarget(fresh.latestVersion, fresh.integrity, meta.integrity, pick).integrity
          }
          // zip-bomb guard: stream-counted read caps actual bytes — a lying/
          // absent content-length can't buffer the whole body unchecked;
          // the decompressed ceiling inside installSkillTar is the second wall
          const tgz = await fetch(url, { signal: ac.signal })
          if (!tgz.ok) throw new Error(`tarball fetch failed: ${tgz.status}`)
          // redirects must not downgrade past the https-pinned tarball URL
          assertFetchFinalUrl(tgz, 'skill tarball')
          const buf = await readBodyBounded(tgz, MAX_SKILL_TGZ, 'skill tarball')
          // fail closed on a KNOWN mismatch — bytes must equal the artifact
          // the pipeline scanned (null = unverifiable, proceed honestly)
          const okI = await integrityMatches(buf, integrity)
          if (okI === false) throw new Error(t('integrityFail'))
          await captureSnapshot('writeSkill', fresh.name, skillId(fresh.name))
          const msg = await installSkillTar({ name: fresh.name, gzipped: buf, root: await globalSkillsRoot() })
          // journal the bytes ACTUALLY installed — a dev pick must record the
          // pick, not the approved version, or the update check would compare
          // phantom bytes (and either suppress a real update or lie 'current')
          const v = (pick && pick !== fresh.latestVersion ? pick : verMarker(fresh)) ?? 'local'
          await mutate(d => { d.skillVers ??= {}; d.skillVers[fresh.name] = v })
          setInstalled({ ...installed(), [`__skill_${skillId(fresh.name)}`]: v })
          setStatus(`${fresh.name} ${t('installed')} (${msg})`)
          return 'ok'
        } catch (x) {
          if (userCancel) { setStatus(t('cancelled')); return 'cancelled' }
          if (timedOut) { setStatus(tf('installFailN', { name: e.name, exit: ' (timeout 30s)', key: 'i' })); log(`install fail ${e.name}: timeout`); return 'fail' }
          setStatus(tf('installFailN', { name: e.name, exit: `: ${String(x)}`, key: 'i' })); log(`install fail ${e.name}: ${String(x)}`); return 'fail'
        } finally { clearTimeout(timer); un(); skillBusy.delete(e.name) }
      }
      // per-half sync decision shared by the card action and updateAll:
      // fresh install → every deliverable half; otherwise only halves that
      // are installed AND outdated (missing halves aren't resurrected, and a
      // current half never masks a stale sibling)
      const halvesFor = (e: MarketEntry) => halvesToSync(e, halfState(e, installed(), store.skillVers))
      const install = async (e: MarketEntry): Promise<boolean> => {
        if (jobs.has(e.name)) { setStatus(t('installRunning')); return false }
        // claim the name NOW — the real cancellables (spawn kill / fetch
        // abort) only register inside the halves after awaits, so a fast
        // second 'i' or an updateAll lane reaching the same entry would
        // otherwise double-start the install
        const claim = jobTrack(e.name, noop)
        try {
          const plan = installPlan(e)
          const sync = halvesFor(e)
          // dev-mode version pick — 'i' carries it, updateAll never does.
          // Both halves install the PICKED version: the skill half retargets
          // its tarball to the pick too, so dual-nature installs stay matched
          const pv = store.devVerPick ? pickVer()[e.name] : undefined
          // no downgrade op — a pick is live only when strictly newer than
          // installed; at/below it the install judges by latestVersion
          const hsNow = halfState(e, installed(), store.skillVers)
          const iv = hsNow.ver
          const usePick = !!pv && !!e.latestVersion && pv !== e.latestVersion
            && (!iv || versionCmp(pv, iv) > 0)
          // an explicit pick IS the install target — catalog-outdatedness is
          // irrelevant when the user named a version, so installed halves join
          // the sync set even when they match the approved version (missing
          // halves still aren't resurrected — a deliberate uninstall stands)
          const syncEff = usePick ? {
            plugin: sync.plugin || (plan.plugin && hsNow.pluginOn),
            skill: (sync.skill || (plan.skill !== null && hsNow.skillOn)) && plan.skill !== null,
          } : sync
          log(`install start ${e.name} plugin=${syncEff.plugin} skill=${syncEff.skill}${usePick ? ` pick=v${pv}` : ''}`)
          if (!syncEff.plugin && !syncEff.skill) { setStatus(t('allLatest')); return true }
          setStatus(tf('installingN', { name: e.name }))
          // halves run concurrently — plugin add mutates opencode.json, skill
          // install writes the skills root; independent surfaces (GUI parity)
          const pJob = syncEff.plugin ? installPluginHalf(e, !!installed()[e.name] && hasUpdate(e, installed()[e.name]!), usePick ? pv : undefined) : Promise.resolve('ok' as HalfResult)
          const sJob = syncEff.skill ? installSkill(e, plan, usePick ? pv : undefined) : Promise.resolve('ok' as HalfResult)
          return (await pJob) === 'ok' && (await sJob) === 'ok'
        } catch (x) {
          // halves encode expected failures as HalfResult — a rejection here is
          // an unexpected throw (spawn setup, catalog plumbing, a future await).
          // `void install(e)` callers can't catch it: surface it as a status
          // line instead of an unhandled rejection.
          setStatus(tf('installFailN', { name: e.name, exit: `: ${String(x)}`, key: 'i' }))
          log(`install throw ${e.name}: ${String(x)}`)
          return false
        } finally { claim() }
      }
      const uninstall = (e: MarketEntry) =>
        openMenu(`${e.name} — ${t('confirmUninstall')}`, [
          { label: `✗ ${t('uninstall')}`, run: () => void doUninstall(e) },
          { label: t('cancel'), run: noop },
        ])
      const doUninstall = async (e: MarketEntry) => {
        // in-flight guard — an install/update spawn's config dedupe must not
        // interleave with this spec removal (the dedupe rewrite would
        // resurrect the spec we just deleted). jobs holds every live op for
        // the entry: spawn kills, fetch aborts, pre-spawn claims
        if (jobs.has(e.name)) { setStatus(t('installRunning')); return }
        log(`uninstall ${e.name}`)
        // uninstall what is actually installed — a dual-nature entry can own
        // both a plugin spec and skill dirs. Check __skill_ keys directly:
        // skillInstalledVer also matches the PLUGIN key and would fire the
        // skill-dir sweep on every pure plugin uninstall.
        // The legs settle INDEPENDENTLY: a foreign (non-market) skill dir
        // refusing deletion must not block the plugin-spec removal — the old
        // early-return did exactly that.
        const sBase = `__skill_${skillId(e.name)}`
        const sBare = `__skill_${e.name.split('/').pop() ?? e.name}`
        const hasSkillDir = Object.keys(installed()).some(k => k === sBase || k === sBare || k.startsWith(`${sBase}-`) || k.startsWith(`${sBare}-`))
        const hasPlugin = !!installed()[e.name]
        const doSkill = hasSkillDir || (!hasPlugin && !!e.contains?.includes('skill'))
        const doPlugin = hasPlugin || (!hasSkillDir && !e.contains?.includes('skill'))
        let skillErr: string | null = null
        let pluginErr: string | null = null
        // one capture covers both legs — the pre-state is a point-in-time
        // fact, not per-leg. skillTargetId rides along when the skill half exists
        await captureSnapshot('uninstall', e.name, doSkill ? skillId(e.name) : undefined)
        if (doSkill) {
          try {
            await uninstallSkillDir(e.name, await globalSkillsRoot())
            const base = `__skill_${skillId(e.name)}`
            const bare = `__skill_${e.name.split('/').pop() ?? e.name}`
            const next = { ...installed() }
            // base AND bare prefixes — a non-colliding install lives at the
            // bare basename dir, and its __skill_ key must go too (the old
            // code only swept the namespaced prefix → phantom installed state)
            for (const k of Object.keys(next)) if (k === base || k === bare || k.startsWith(`${base}-`) || k.startsWith(`${bare}-`)) delete next[k]
            await mutate(d => { if (d.skillVers) delete d.skillVers[e.name] })
            setInstalled(next)
          } catch (x) { skillErr = String(x) }
        }
        if (doPlugin) {
          // rewrite config plugins[] directly — CLI `plugin remove` takes a
          // spec, not the catalog name, and silently misses pinned specs
          // (same fix as the GUI host uninstall). installedIds lets removeSpec
          // match specs whose internal id differs from the package name.
          try {
            // serialized with every other config RMW — a concurrent update's
            // dedupe write must not resurrect this spec (or lose itself)
            await withConfigLock(async () => {
              const cfg = await configPath()
              const d = await readJson(cfg)
              const list = pluginEntries(d)
              d.plugins = removeSpec(list, e.name, installedIds())
              await writeJsonAtomic(cfg, d)
            })
            const next = { ...installed() }; delete next[e.name]
            setInstalled(next)
          } catch (x) { pluginErr = String(x) }
        }
        if (pluginErr) {
          setStatus(tf('uninstallFail', { err: pluginErr + (skillErr ? ` · skill: ${skillErr}` : ''), key: 'u' }))
        } else if (skillErr) {
          // plugin leg gone but the skill dir was refused (foreign files) —
          // say exactly what happened instead of a bare "removed"
          setStatus(doPlugin ? tf('uninstallPartial', { name: e.name, err: skillErr }) : tf('uninstallFail', { err: skillErr, key: 'u' }))
        } else if (doSkill || doPlugin) {
          setStatus(tf('removedN', { name: e.name }))
        }
        void refreshInstalled()
      }
      const toggleFav = (e: MarketEntry) =>
        void mutate(d => { if (d.favorites[e.name]) delete d.favorites[e.name]; else d.favorites[e.name] = true })

      // host dialogs are a single slot — dialog.select/confirm/prompt would
      // replace (and on close, destroy) the market dialog. Inline overlays
      // keep the market mounted under a floating panel instead.
      interface MenuOpt { label: string; run: () => void }
      const [menu, setMenu] = createSignal<{ title: string; options: MenuOpt[]; sel: number } | null>(null)
      const openMenu = (title: string, options: MenuOpt[]) => setMenu({ title, options, sel: 0 })
      const noop = () => {}
      const [prompt, setPrompt] = createSignal<{ title: string; done: (v: string) => void } | null>(null)
      const [promptVal, setPromptVal] = createSignal('')
      const openPrompt = (title: string, initial: string, done: (v: string) => void) => {
        setPromptVal(initial); setPrompt({ title, done })
      }
      const closePrompt = (v: string | null) => {
        const p = prompt(); setPrompt(null)
        if (v !== null && p) p.done(v)
      }
      // memoized so tab labels re-render on language switch — a bare TABS()
      // in the JSX evaluated once and froze the labels at mount-time locale
      const tabsList = createMemo(() => TABS())
      const pickCategory = () =>
        openMenu(t('cat'), [{ label: t('all'), run: () => setCat('') },
          ...cats().map(c => ({ label: catLabel(c), run: () => toggleCat(c) }))])
      const pickFilter = () =>
        openMenu(t('filter'), [
          ...SORTS().map(([k, label]) => ({ label: `${sortKey() === k ? '✓ ' : ''}${label}`, run: () => setSortKey(k) })),
          { label: `${asc() ? '✓ ' : ''}${t('sortAsc')}`, run: () => setAsc(!asc()) },
          ...RANGES().map(([d, label]) => ({ label: `${days() === d ? '✓ ' : ''}${label}`, run: () => setDays(d) })),
          // feature parts — same toggles as the GUI chips row
          ...(['server', 'tui', 'gui', 'rpc'] as const).map(k =>
            ({ label: `${featSel().has(k) ? '✓ ' : ''}${t('featFilter')} ${k}`, run: () => toggleFeatSel(k) })),
        ])

      const langLabel = () => store.lang === 'zh' ? t('langZh') : store.lang === 'en' ? t('langEn') : t('langAuto')
      const setLang = (m: 'auto' | 'zh' | 'en') => { void mutate(d => { d.lang = m }); setLangMode(m) }
      // per-skill permission control — allow/ask/deny written to
      // opencode.json permissions[] via the shared host helper; 'clear'
      // removes the entry (back to the default ask behavior)
      const readSkillPerms = async (): Promise<Record<string, string>> => {
        const d = await readJson(await configPath())
        const raw = d.permissions
        const perms = (Array.isArray(raw) ? raw : [])
          .filter((r): r is { action: string; resource: string; effect: string } =>
            !!r && typeof r === 'object' &&
            typeof (r as { action?: unknown }).action === 'string' &&
            typeof (r as { resource?: unknown }).resource === 'string' &&
            typeof (r as { effect?: unknown }).effect === 'string')
        return Object.fromEntries(perms.filter(r => r.action === 'skill').map(r => [r.resource, r.effect]))
      }
      const setPerm = async (id: string, mode: 'allow' | 'ask' | 'deny' | null) => {
        try { await withConfigLock(async () => writeSkillPermission(await configPath(), id, mode)); setStatus(`${id}: ${mode ?? t('permOff')}`) }
        catch (x) { setStatus(String(x)) }
      }
      const openSkillPerms = async () => {
        const ids = Object.keys(installed()).filter(k => k.startsWith('__skill_')).map(k => k.slice('__skill_'.length))
        if (!ids.length) { setStatus(t('noMatch')); return }
        const eff = await readSkillPerms().catch(() => ({} as Record<string, string>))
        openMenu(t('permTitle'), ids.map(id => ({
          label: `${id}${eff[id] ? ` [${eff[id]}]` : ''}`,
          run: () => openMenu(`${id} — ${t('permTitle')}`, [
            { label: t('permAllow'), run: () => void setPerm(id, 'allow') },
            { label: t('permAsk'), run: () => void setPerm(id, 'ask') },
            { label: t('permDeny'), run: () => void setPerm(id, 'deny') },
            { label: t('permOff'), run: () => void setPerm(id, null) },
          ]),
        })))
      }
      // lifecycle undo — same snapshot surface as the GUI dialog. Selecting
      // an entry executes immediately (no confirm): a rollback is itself
      // snapshotted first, so undo-the-undo always exists (AGENTS: 可撤销不确认)
      const openRollback = async () => {
        const list = await listSnapshots()
        if (!list.length) { setStatus(t('noSnapshots')); return }
        openMenu(t('rollbackOps'), list.slice(0, 20).map(m => ({
          label: `${opVerb(m.op)} ${m.name} · ${m.at.slice(0, 16).replace('T', ' ')}`,
          run: () => void (async () => {
            const r = await rollbackSnapshot(m.id)
            if (r.status === 'restored') {
              await refreshInstalled()
              setStatus(r.skillNote ? t('skillBackupMissing') : t('rolledBack'))
            } else setStatus(tf('rollbackFailed', { err: r.status }))
          })(),
        })))
      }

      // composition presets — save/apply/delete. Apply reconciles ONLY market
      // territory (foreign entries never move) and snapshots itself first
      const oracleNames = () => new Set((idx()?.plugins ?? []).map(e => e.name))
      const openPresetActions = (name: string) => {
        openMenu(name, [
          { label: t('presetApply'), run: () => void (async () => {
            const r = await applyPreset(name, oracleNames())
            if (r.status === 'applied') {
              await refreshInstalled()
              setStatus(t('presetApplied') + (r.missingSkills?.length ? ` · ${tf('presetMissing', { names: r.missingSkills.join(', ') })}` : ''))
            } else setStatus(`${r.status} — ${t('retry')}`)
          })() },
          { label: t('presetDel'), run: () => void (async () => {
            await deletePreset(name)
            setStatus(t('presetDeleted'))
          })() },
        ])
      }
      const openPresets = async () => {
        const list = await listPresets()
        openMenu(t('presets'), [
          { label: `+ ${t('presetSave')}`, run: () => openPrompt(t('presetNamePh'), '', v => void (async () => {
            const r = await savePreset(v.trim())
            setStatus(r.status === 'saved' ? t('presetSaved') : t('presetInvalidName'))
          })()) },
          ...list.map(p => ({
            label: `${p.name} · ${p.at.slice(0, 16).replace('T', ' ')}`,
            run: () => openPresetActions(p.name),
          })),
        ])
      }

      const settingsItems = createMemo<{ label: string; run: () => void }[]>(() => [
        { label: `${t('lang')}: [${langLabel()}]`, run: () => openMenu(t('lang'), [
          { label: t('langAuto'), run: () => setLang('auto') },
          { label: t('langZh'), run: () => setLang('zh') },
          { label: t('langEn'), run: () => setLang('en') },
        ]) },
        { label: t('rollbackOps'), run: () => void openRollback() },
        { label: t('presets'), run: () => void openPresets() },
        { label: t('exportBackupTui'), run: () => void (async () => {
          const { homedir } = await import('node:os')
          const { join } = await import('node:path')
          const fs = await import('node:fs')
          const p = join(homedir(), 'opencode-market-backup.json')
          try { fs.writeFileSync(p, JSON.stringify(store, null, 2)); setStatus(`exported → ${p}`) } catch (x) { setStatus(tf('exportFail', { err: String(x) })) }
        })() },
        { label: t('restoreTui'), run: () => openPrompt(t('restorePrompt'), '~/opencode-market-backup.json', async v => {
          if (!v) return
          try {
            const { readFileSync } = await import('node:fs')
            const { homedir } = await import('node:os')
            // field-shape validation — a crafted backup file must not corrupt state
            const d = sanitizeState(JSON.parse(readFileSync(v.replace(/^~/, homedir()), 'utf8')) as unknown) as MarketState
            // same restore scope as the GUI — favorites + version bookkeeping
            // + devlog + language, not just the two storage blobs. devlog/lang
            // are only written when the backup actually carries them —
            // Object.assign used to stamp `undefined` over a live setting
            void mutate(x => {
              x.favorites = d.favorites; x.skillVers = d.skillVers
              if (d.devlog !== undefined) x.devlog = d.devlog
              if (d.lang !== undefined) x.lang = d.lang
            })
            setStatus(t('restored'))
          } catch (x) { setStatus(tf('restoreFail', { err: String(x) })) }
        }) },
        { label: t('clearDataTui'), run: () => openMenu(t('confirmClearTui'), [
          // same scope as GUI clearData — favorites + version bookkeeping +
          // devlog + language, not just the favorites blob
          { label: t('clearConfirm'), run: () => void mutate(d => { d.favorites = {}; d.skillVers = {}; delete d.devlog; delete d.lang; delete d.devSource; delete d.devUnlocked; delete d.devVerPick; setPickVer({}) }) },
          { label: t('cancel'), run: noop },
        ]) },
        { label: `${t('devlogTui')}: [${store.devlog ? t('devlogOn') : t('devlogOff')}]（${LOG_FILE}）`, run: () => {
          void mutate(d => { d.devlog = !d.devlog })
          setStatus(`devlog ${store.devlog ? 'off' : 'on'} → ${LOG_FILE}`)
        } },
        { label: t('viewLogs'), run: () => void (async () => {
          const { existsSync, readFileSync } = await import('node:fs')
          const p = await marketLogPath()
          const tail = existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').slice(-15) : [t('noLogs')]
          openMenu(t('devlogMenu'), tail.map(line => ({ label: line, run: noop })))
        })() },
        // dev catalog source + skill permissions — hidden behind the
        // version-tap easter egg, but always visible while devSource is ON
        // (a dev source you can't see is a dev source you can't turn off).
        // Refetch happens via the index effect.
        ...(store.devUnlocked || store.devSource || store.devVerPick ? [
          { label: `${t('devSource')}: [${store.devSource ? t('devlogOn') : t('devlogOff')}]`, run: () => {
            void mutate(d => { d.devSource = !d.devSource }).then(() => setStatus(`${t('devSource')} → ${indexUrl()}`))
          } },
          { label: `${t('devVerPick')}: [${store.devVerPick ? t('devlogOn') : t('devlogOff')}]`, run: () => {
            void mutate(d => { d.devVerPick = !d.devVerPick }).then(() => setStatus(`${t('devVerPick')} ${store.devVerPick ? 'off' : 'on'}`))
          } },
          { label: t('permTitle'), run: () => void openSkillPerms() },
        ] : []),
        // skill-source subscription — dev surface, but stays visible while
        // actually enabled (an on switch you can't see can't be turned off)
        ...(store.devUnlocked || store.devSource || store.devVerPick || skillSrcOn() ? [
        { label: t('useHttpCatalog'), run: () => void (async () => {
          const cfg = await configPath()
          try {
            const cu = skillsUrl(indexUrl())
            const on = await withConfigLock(async () => {
              const d = await readJson(cfg)
              const list = strArrayField(d, 'skills')
              const was = list.includes(cu)
              // reversible — enable appends the url, re-running disables it
              // (other skills[] entries are preserved either way)
              if (was) await writeJsonAtomic(cfg, { ...d, skills: list.filter(u => u !== cu) })
              else await writeJsonAtomic(cfg, { ...d, skills: [...list, cu] })
              return was
            })
            setSkillSrcOn(!on)
            setStatus(`catalog source ${on ? t('catalogDisabled') : t('catalogEnabled')} — ${t('restartNeeded')}`)
          } catch (x) { setStatus(tf('catalogFail', { err: String(x), cfg })) }
        })() },
        ] : []),
        // version footer — also the dev-settings easter egg: 10 silent enters
        // TOGGLE devUnlocked. Zero feedback while locked; once unlocked the
        // label's " (dev)" is both the confirmation and the still-on reminder.
        { label: `opencode-market v${PKG_VERSION}${store.devUnlocked ? ' (dev)' : ''} · © 2026 awesome-market contributors · MIT`, run: () => {
          const n = devTaps() + 1
          setDevTaps(n)
          // leaving dev mode turns the dev features OFF — a hidden devSource
          // would keep pulling the fork catalog, a hidden devVerPick would
          // keep the pickable version markers alive. The index effect
          // refetches automatically once devSource flips.
          if (n >= 10) {
            setDevTaps(0)
            const leaving = store.devUnlocked
            void mutate(d => { d.devUnlocked = !leaving; if (leaving) { d.devSource = false; d.devVerPick = false } })
            if (leaving) setPickVer({})
          }
        } },
      ])

      // github-kind entries carry no npm version — their marker is pushedAt;
      // 'local'/'?' are install-kind markers, not versions — never "vlocal".
      // devVerPick: a picked version renders with a trailing * — the star is
      // the honest "this is NOT the catalog-approved version" marker.
      const dispVer = (e: MarketEntry) => {
        const pv = store.devVerPick ? pickVer()[e.name] : undefined
        // live picks only — an inert pick (≤ installed) shows the approved
        // version like any other card, not a dead target
        const iv = halfState(e, installed(), store.skillVers).ver
        if (pv && e.latestVersion && pv !== e.latestVersion && (!iv || versionCmp(pv, iv) > 0)) return `v${pv}*`
        return e.latestVersion
          ? (e.latestVersion === 'local' || e.latestVersion === '?' ? e.latestVersion : `v${e.latestVersion}`)
          : (e.modifiedAt ?? '?').slice(0, 10)
      }
      // 'v' cycles the selected card's pick through every published version —
      // dev-mode only, npm entries only (github-kind has no version stream)
      const cyclePick = async (e: MarketEntry) => {
        if (!e.latestVersion || e.latestVersion === 'local' || e.latestVersion === '?' || e.source?.kind === 'github') return
        let vs = verLists.get(e.name)
        if (!vs) {
          setStatus(`${e.name}: ${t('loading')}`)
          try { vs = await fetchPkgVersions(e.name); verLists.set(e.name, vs) }
          catch (x) { setStatus(`${e.name}: ${t('fetchFailed')} — ${String(x)}`); return }
        }
        if (!vs.length) { setStatus(`${e.name}: ${t('noMatch')}`); return }
        // no downgrade op — when installed, cycling only offers versions
        // strictly newer (a stale cur outside the pool wraps to pool[0])
        const iv = halfState(e, installed(), store.skillVers).ver
        const pool = iv ? vs.filter(v => versionCmp(v.ver, iv) > 0) : vs
        if (!pool.length) { setStatus(`${e.name}: ${t('allLatest')}`); return }
        const cur = pickVer()[e.name] ?? e.latestVersion
        const next = pool[(pool.findIndex(v => v.ver === cur) + 1) % pool.length].ver
        setPickVer({ ...pickVer(), [e.name]: next })
        setStatus(`${e.name} → v${next}${next === e.latestVersion ? '' : ' (dev pick)'}`)
      }
      const actionLabel = (e: MarketEntry) => {
        // per-half state — a current plugin half must not mask a stale skill
        // half (and vice versa); the old merged-version check did exactly that
        const hs = halfState(e, installed(), store.skillVers)
        const ver = hs.ver
        // no downgrade op — a pick is a live target only when strictly
        // newer than installed; at/below it the label judges by latestVersion
        const pv = store.devVerPick ? pickVer()[e.name] : undefined
        const usePick = !!pv && !!e.latestVersion && pv !== e.latestVersion
          && (!ver || versionCmp(pv, ver) > 0)
        if (hs.anyOn && !hs.anyOut && !usePick) return `✓ ${t('installed')}`
        // a pick names the chosen target — the verb follows installed state
        // (update-to-pick vs fresh install), never 'update' for an old ver
        if (usePick) return `${ver ? t('update') : t('add')} → v${pv}*`
        // installed > approved = revert to the reviewed artifact — honest
        // label, not "update" (hold semantics)
        if (hs.anyOn) return `${isDowngrade(e, ver) ? t('revertTo') : t('update')} → ${dispVer(e)}`
        // entries with no deliverable part show an inert label — a clickable
        // control that only errors is a trap (AGENTS: 好理解)
        if (!canInstall(e)) return t('noInstallTarget')
        return skillOnlyOf(e) ? t('installSkill') : t('add')
      }
      const badge = (e: MarketEntry) => {
        const rm = removedOf(e.name)
        if (rm) return `[${t('removedFrom')}:${removedReasonLabel(rm.reason)}]`
        const iv = installed()[e.name] || skillInstalledVer(installed(), e.name)
        if (iv) return `[${t('installed')}]${e.approval === 'legacy' ? `[${t('legacy')}]` : ''}`
        // nothing this client can deliver gets the honest "no target" label —
        // not a fake verification status (honest-label rule, AGENTS.md)
        if (!canInstall(e)) return `[${t('noInstallTarget')}]`
        const base = e.verification?.status ? `[${t(verifyKeyOf(e.verification))}]` : ''
        return base + (e.deprecated ? `[${t('deprecated')}]` : '') + (e.approval === 'legacy' ? `[${t('legacy')}]` : '')
      }
      const openDetail = (e: MarketEntry) => { setFindingsOpen(false); setDetail(e) }
      // 2D nav: left/right moves 1, up/down moves 2 (columns)
      const move = (d: number) => setSel(i => { const n = Math.max(0, Math.min(pool().length - 1, i + d)); growCap(n); return n })
      let updateAllRunning = false
      const updateAll = () => {
        // re-entrancy guard — 'U' while a sweep is in flight would start a
        // second pair of lanes racing the same config/skills surfaces
        if (updateAllRunning) { setStatus(t('installRunning')); return }
        // per-half targeting — only halves installed AND outdated; the old
        // merged-version filter missed whichever half lagged behind
        const items = (idx()?.plugins ?? [])
          .map(e => {
            const hs = halfState(e, installed(), store.skillVers)
            if (!hs.anyOut) return null
            const sync = halvesToSync(e, hs)
            return sync.plugin || sync.skill ? { e, sync } : null
          })
          .filter((j): j is { e: MarketEntry; sync: { plugin: boolean; skill: boolean } } => !!j)
        // flag goes on only once a real sweep commits — an early return here
        // left it stuck true and every later 'U' reported "already running"
        if (!items.length) { setStatus(t('allLatest')); return }
        updateAllRunning = true
        setStatus(tf('updateN', { n: items.length }))
        // two serial LANES that overlap each other: plugin adds rewrite
        // opencode.json (must serialize against each other — concurrent
        // read-modify-write raced and lost specs), skill installs write the
        // skills root (serialize for lift-collision checks). Tarball downloads
        // no longer block config writes → roughly half the wall time on
        // mixed sweeps. An entry fails if ANY of its attempted halves failed.
        void (async () => {
          try {
            let done = 0
            const total = items.reduce((n, j) => n + (j.sync.plugin ? 1 : 0) + (j.sync.skill ? 1 : 0), 0)
            const bump = () => setStatus(tf('updatingN', { n: ++done, total }))
            const results = items.map(j => ({ ...j, pOk: undefined as HalfResult | undefined, sOk: undefined as HalfResult | undefined }))
            const pluginLane = (async () => {
              for (const j of results) if (j.sync.plugin) {
                bump()
                // per-HALF busy check — the old jobs.has() read the SIBLING
                // lane's registration as "external install" and skipped this
                // half, so a dual entry needing both halves always failed one
                // side (deterministic updatedMix bug). pluginBusy only flags
                // a plugin half genuinely in flight (manual 'i' or prior lane)
                if (pluginBusy.has(j.e.name)) { j.pOk = 'fail'; continue }
                j.pOk = await installPluginHalf(j.e, true)
              }
            })()
            const skillLane = (async () => {
              for (const j of results) if (j.sync.skill) {
                bump()
                if (skillBusy.has(j.e.name)) { j.sOk = 'fail'; continue }
                j.sOk = await installSkill(j.e, installPlan(j.e))
              }
            })()
            await Promise.all([pluginLane, skillLane])
            // per-ENTRY verdict: any failed half → fail; else any cancelled
            // half → cancelled (the user stopped it — not a failure); else ok.
            // An unattempted half counts as ok — it was never in sync scope.
            let ok = 0, fail = 0, cancelled = 0
            for (const j of results) {
              const rs = [j.sync.plugin ? (j.pOk ?? 'fail') : 'ok', j.sync.skill ? (j.sOk ?? 'fail') : 'ok'] as const
              if (rs.includes('fail')) fail++
              else if (rs.includes('cancelled')) cancelled++
              else ok++
            }
            // config is pinned but the RUNNING daemon still executes the old
            // bytes — 'updated' without the restart hint reads as "new code
            // is live", which is exactly the false-success we must not claim
            const restart = results.some(j => j.pOk === 'ok') ? ` — ${t('restartNeeded')}` : ''
            setStatus((cancelled
              ? (fail ? tf('sweepCancelFail', { ok, fail, c: cancelled }) : tf('sweepCancel', { ok, c: cancelled }))
              : fail ? tf('updatedMix', { ok, fail }) : tf('updatedOk', { ok })) + restart)
            void refreshInstalled()
          // a lane throwing must not wedge 'U' for the rest of the dialog —
          // reset in finally, not just on the happy path
          } finally { updateAllRunning = false }
        })()
      }
      // passive "N updatable" count on the [U] button — the sweep used to be
      // the only way to learn anything was outdated at all
      const outdatedN = createMemo(() =>
        (idx()?.plugins ?? []).filter(e => halfState(e, installed(), store.skillVers).anyOut).length)

      // dialogs run in the "modal" input mode — a plugin keymap layer must
      // target it explicitly or binds never dispatch (upstream btw.tsx pattern);
      // useKeyboard stays as fallback for hosts that route raw keys instead
      // focus zones: 'grid' (cards) | 'chrome' (menu bar: tabs/search/filter/chips)
      const [zone, setZone] = createSignal<'grid' | 'chrome'>('grid')
      const [chromeRow, setChromeRow] = createSignal(2)
      const [chromeSel, setChromeSel] = createSignal(0)
      // rows: 0 全部更新 | 1 tabs | 2 search+filter | 3 'c'+chips — enter from grid lands on chips
      const chromeItems = (row = chromeRow()) =>
        row === 0 ? ['updateAll'] as const :
        row === 1 ? TABS().map(t => `tab:${t[0]}` as const) :
        row === 2 ? ['search', 'filter'] as const :
        ['cat', ...cats().slice(0, 6).map(c => `chip:${c}`)]
      const chromeGo = (d: number) =>
        setChromeSel(i => { const n = chromeItems().length; return n ? ((i + d) % n + n) % n : 0 })
      const chromeFocused = (row: number, s: number) =>
        zone() === 'chrome' && chromeRow() === row && chromeSel() === s
      const chromeRun = () => {
        const item = chromeItems()[chromeSel()]
        if (!item) return
        if (item.startsWith('tab:')) { toTab(TABS().findIndex(([id]) => id === item.slice(4))); return }
        if (item === 'updateAll') { updateAll(); return }
        if (item === 'search') { setSearchOn(true); searchInput?.focus(); return }
        if (item === 'filter') { pickFilter(); return }
        if (item === 'cat') { pickCategory(); return }
        if (item.startsWith('chip:')) toggleCat(item.slice(5))
      }
      const toTab = (i: number) => { setTab(TABS()[i][0]); setSel(0); setDetail(null); setCat(''); setMenu(null); setZone('grid') }
      const act = (k: string): void | false => {
        if ((k === 'escape' || k === 'return') && Date.now() - searchExitAt < 250) return
        // search mode: the layer stays enabled (disabling it let the host's
        // own escape→close binding fire and kill the whole dialog). Printable
        // keys return false so they continue down to the focused <input>;
        // esc/enter are consumed HERE to leave search — never reaching
        // act('escape')'s dialog.clear() or act('return')'s detail pop.
        if (searchOn()) {
          if (k === 'escape' || k === 'return') {
            setSearchOn(false); (searchInput as { blur?(): void })?.blur?.()
            return
          }
          return false
        }
        if (prompt()) {
          if (k === 'escape' || k === 'q') { closePrompt(null); return }
          if (k === 'return') { closePrompt(promptVal()); return }
          if (k === 'backspace' || k === 'delete') { setPromptVal(v => v.slice(0, -1)); return }
          if (k === 'space') { setPromptVal(v => v + ' '); return }
          if (k.length === 1) setPromptVal(v => v + k)
          return  // every key is consumed while the prompt is open
        }
        const m = menu()
        if (m) {
          if (k === 'escape' || k === 'q') { setMenu(null); return }
          if (k === 'up' || k === 'k') { setMenu({ ...m, sel: Math.max(0, m.sel - 1) }); return }
          if (k === 'down' || k === 'j') { setMenu({ ...m, sel: Math.min(m.options.length - 1, m.sel + 1) }); return }
          if (k === 'return') { setMenu(null); m.options[m.sel]?.run(); return }
          return  // swallow other keys while a menu is open
        }
        if (k === 'escape') {
          if (zone() === 'chrome') { setZone('grid'); return }
          if (findingsOpen()) { setFindingsOpen(false); return }
          if (detail()) { setDetail(null); return }
          ctx.ui.dialog.clear(); return
        }
        if (zone() === 'chrome') {
          if (k === 'left' || k === 'h') { chromeGo(-1); return }
          if (k === 'right' || k === 'l') {
            // right past the last chip drops back into the card grid
            if (chromeRow() === 3 && chromeSel() === chromeItems(3).length - 1) {
              setZone('grid'); setSel(0); return
            }
            chromeGo(1); return
          }
          if (k === 'up' || k === 'k') {
            if (chromeRow() > 0) { setChromeRow(r => r - 1); setChromeSel(0) }
            return
          }
          if (k === 'down' || k === 'j') {
            // settings tab only exposes the tabs row — down always re-enters the list
            if (tab() === 'settings') { setZone('grid'); return }
            if (chromeRow() < 3) { setChromeRow(r => r + 1); setChromeSel(0) }
            else setZone('grid')
            return
          }
          if (k === 'return') { chromeRun(); return }
          if (k === 'tab') { toTab((TABS().findIndex(([id]) => id === tab()) + 1) % TABS().length); return }
          return
        }
        if (k === 'up' || k === 'k') {
          if (tab() === 'settings') {
            // top of the settings list -> hand focus to the tabs row, on 设置 itself
            if (settingsSel() === 0) { setZone('chrome'); setChromeRow(1); setChromeSel(6); return }
            setSettingsSel(i => Math.max(0, i - 1)); return
          }
          if (sel() < cols()) { setZone('chrome'); setChromeRow(3); setChromeSel(0); return }
          move(-cols()); return
        }
        if (k === 'down' || k === 'j') { tab() === 'settings' ? setSettingsSel(i => Math.min(settingsItems().length - 1, i + 1)) : move(cols()); return }
        if ((k === 'left' || k === 'h') && tab() !== 'settings') {
          if (sel() === 0) {
            const items = chromeItems(3)
            setZone('chrome'); setChromeRow(3); setChromeSel(items.length - 1); return
          }
          move(-1); return
        }
        if ((k === 'right' || k === 'l') && tab() !== 'settings') {
          move(1); return  // move() clamps at the last card
        }
        if (k === 'return') {
          if (tab() === 'settings') { settingsItems()[settingsSel()]?.run(); return }
          const e = pick(); if (e) openDetail(e); return
        }
        if (k === 'pageup') { tab() === 'settings' ? setSettingsSel(i => Math.max(0, i - 6)) : move(-10); return }
        if (k === 'pagedown') { tab() === 'settings' ? setSettingsSel(i => Math.min(settingsItems().length - 1, i + 6)) : move(10); return }
        if (k === '/') { setSearchOn(true); searchInput?.focus(); return }
        if (k === 'f') { pickFilter(); return }
        if (k === 'c') { pickCategory(); return }
        // v = cycle the dev version pick — silent no-op outside devVerPick
        if (k === 'v') { const e = detail() ?? pick(); if (e && store.devVerPick) void cyclePick(e); return }
        if (k === 'i') { const e = detail() ?? pick(); if (e && actionLabel(e) !== `✓ ${t('installed')}`) { if (canInstall(e)) void install(e); else setStatus(t('noInstallTarget')) } return }
        if (k === 'u') { const e = detail() ?? pick(); if (e && verOf(e)) void uninstall(e); return }
        if (k === '*') { const e = detail() ?? pick(); if (e) toggleFav(e); return }

        if (k === 'x') { if (detail()?.capabilities) setFindingsOpen(!findingsOpen()); return }
        // C = cancel the running install for the picked entry (GUI cards have
        // a cancel button; the TUI jobs map existed but had no trigger)
        if (k === 'C') {
          const e = detail() ?? pick()
          const s = e && jobs.get(e.name)
          if (s?.size) {
            // fire every tracked cancellable — plugin spawn kill AND skill
            // fetch abort (a dual install owns both)
            for (const fn of [...s]) fn()
            jobs.delete(e.name); setStatus(t('cancelled'))
          }
          return
        }
        // r = force refresh — TTL must not swallow a user-initiated reload;
        // the outcome label distinguishes "still fresh" from "actually pulled"
        // AND from served-stale/mismatch (old snapshot, not a refresh)
        if (k === 'r') { setIdxErr(''); fetchIndexCached(indexUrl(), true).then(i => { setIdx(i); const oc = fetchOutcome(indexUrl()); setStatus(oc === 'fresh' ? t('dataFresh') : oc === 'mismatch' ? t('refreshMismatch') : oc === 'stale' ? t('refreshStale') : tf('refreshedN', { n: i.plugins.length })) }, e => setIdxErr(String(e))); void refreshInstalled(); return }
        if (k === 'U') { updateAll(); return }
        if (k === 'q') { ctx.ui.dialog.clear(); return }
        if (k === 'tab') { toTab((TABS().findIndex(([id]) => id === tab()) + 1) % TABS().length); return }
        const d = Number(k)
        if (d >= 1 && d <= TABS().length) toTab(d - 1)
      }
      const BINDS = 'escape up down left right return tab backspace delete space pageup pagedown ' +
        'a b c d e f g h i j k l m n o p q r s t u v w x y z ' +
        '0 1 2 3 4 5 6 7 8 9 / * - _ . : ~ @ U C'
      ctx.keymap.layer(() => ({
        mode: 'modal',
        // always enabled — act() itself routes keys while searchOn (esc/enter
        // exit search, everything else falls through to the input). Gating the
        // layer on !searchOn left escape unbound, so the host's dialog-close
        // binding fired and killed the whole market dialog on search-exit.
        commands: BINDS.split(' ').map(b => ({ bind: b, run: () => act(b) })),
      }))
      // nav keys go through the modal keymap layer only — re-dispatching them
      // here double-fired moves. useKeyboard stays for host-side fallback input.
      useKeyboard((ev) => {
        if (prompt()) {
          if (ev.name === 'escape') closePrompt(null)
          else if (ev.name === 'return') closePrompt(promptVal())
        } else if (searchOn() && (ev.name === 'escape' || ev.name === 'return')) {
          searchExitAt = Date.now()
          setSearchOn(false); (searchInput as { blur?(): void })?.blur?.()
        }
      })

      // CJK/fullwidth codepoints occupy TWO terminal cells — naive .length
      // wrapping overflows the card edge on zh text
      const cellW = (s: string): number => {
        let w = 0
        for (const ch of s) w += (ch.codePointAt(0) ?? 0) >= 0x2e80 ? 2 : 1
        return w
      }
      const cellClip = (s: string, n: number): string => {
        if (cellW(s) <= n) return s
        let out = '', w = 0
        for (const ch of s) { const cw = (ch.codePointAt(0) ?? 0) >= 0x2e80 ? 2 : 1; if (w + cw > n - 1) break; out += ch; w += cw }
        return `${out}…`
      }
      const wrap2 = (s: string, w: number): string[] => {
        const words = s.split(/\s+/)
        const lines: string[] = ['']
        for (const word of words) {
          const cur = lines[lines.length - 1]
          const next = cur ? `${cur} ${word}` : word
          if (cellW(next) > w && cur) lines.push(word)
          else lines[lines.length - 1] = next
          if (lines.length > 2) break
        }
        if (lines.length > 2 || cellW(words.join(' ')) > cellW(lines.join(' ')))
          lines[1] = cellClip(lines[1], w)
        return lines.slice(0, 2).map(l => cellClip(l, w))
      }

      const clip = (s: string, n: number) => cellW(s) > n ? cellClip(s, n) : s
      const Card = (props: { e: MarketEntry; i: number }) => {
        const e = props.e
        const active = () => props.i === sel() && !detail() && zone() === 'grid'
        return (
          <box flexDirection="column" flexGrow={1} flexBasis={0}
               border={['top', 'right', 'bottom', 'left']}
               borderColor={active() ? theme.text.base : theme.border.base}
               paddingLeft={1} paddingRight={1} marginRight={1}
               onMouseOver={() => { setZone('grid'); setSel(props.i) }}
               onMouseDown={(ev) => { if (!ev.defaultPrevented) { setMenu(null); setSel(props.i); openDetail(e) } }}>
            <box flexDirection="row">
              <text fg={active() ? theme.text.base : theme.text.muted}>{active() ? '› ' : '  '}{store.favorites[e.name] ? '★' : '☆'} {e.name} {badge(e)}</text>
              <box flexGrow={1} />
              <box backgroundColor={active() ? theme.background.action.primary.focused : undefined}>
                <text fg={active() ? theme.text.action.primary.focused : verOf(e) ? theme.text.base : theme.text.muted}
                      onMouseDown={(ev) => {
                        ev.stopPropagation(); ev.preventDefault()
                        const ver = verOf(e)
                        if (ver) uninstall(e)
                        // no deliverable target → explain, don't dead-click
                        else if (canInstall(e)) void install(e)
                        else setStatus(t('noInstallTarget'))
                      }}>{actionLabel(e)}</text>
              </box>
            </box>
            <text fg={theme.text.muted}>{[dispVer(e), e.metrics?.npmDownloads30d ? `⤓${fmtN(e.metrics.npmDownloads30d)}` : '', e.metrics?.stars ? `★${fmtN(e.metrics.stars)}` : ''].filter(Boolean).join(' · ')}</text>
            <For each={wrap2(descOf(e), descW())}>{(line) => <text fg={theme.text.muted}>{line}</text>}</For>
            {/* catalog-declared feature parts — same signal the GUI chips show;
                without them a dual entry's plugin half was invisible on cards */}
            <text fg={theme.text.faint}>{[categoriesOf(e).map(catLabel).join('  '), featuresOf(e).join('·'), e.uncataloged ? t('uncataloged') : ''].filter(Boolean).join('  ')}</text>
          </box>
        )
      }

      return (
        <box flexGrow={1} flexDirection="column" backgroundColor={theme.background.base}
             onMouseDown={() => { if (menu()) setMenu(null); if (prompt()) closePrompt(null) }}>
          <box flexDirection="column" flexShrink={0}>
            <box flexDirection="row" paddingLeft={1} paddingRight={1}>
              <text fg={theme.text.base}><b>awesome market</b></text>
              <text fg={theme.text.muted}>  opencode-market v{PKG_VERSION} · {indexAge(idx())}</text>
              <box flexGrow={1} />
              <box backgroundColor={chromeFocused(0, 0) ? theme.background.action.primary.focused : undefined}>
                <text fg={chromeFocused(0, 0) ? theme.text.action.primary.focused : theme.text.muted}
                      onMouseOver={() => { setZone('chrome'); setChromeRow(0); setChromeSel(0) }}
                      onMouseDown={(ev) => { ev.stopPropagation(); updateAll() }}>[U] {t('updateAll')}{outdatedN() ? ` (${outdatedN()})` : ''}</text>
              </box>
            </box>
            <box flexDirection="row" paddingLeft={1}>
              <For each={tabsList()}>{([id, label], i) => (
                <box backgroundColor={chromeFocused(1, i()) ? theme.background.action.primary.focused : undefined}>
                  <text fg={chromeFocused(1, i()) ? theme.text.action.primary.focused : id === tab() ? theme.text.base : theme.text.faint}
                        onMouseOver={() => { setZone('chrome'); setChromeRow(1); setChromeSel(i()) }}
                        onMouseDown={(ev) => { ev.stopPropagation(); toTab(i()) }}>
                    {id === tab() || chromeFocused(1, i()) ? `[${i() + 1} ${label}]` : ` ${i() + 1} ${label} `}{' '}
                  </text>
                </box>
              )}</For>
            </box>
            <Show when={!detail() && tab() !== 'settings'}>
              <box flexDirection="row" paddingLeft={1} paddingRight={1}>
                <box backgroundColor={chromeFocused(2, 0) ? theme.background.action.primary.focused : undefined}>
                  <text fg={chromeFocused(2, 0) ? theme.text.action.primary.focused : theme.text.muted}
                        onMouseOver={() => { setZone('chrome'); setChromeRow(2); setChromeSel(0) }}
                        onMouseDown={(ev) => { ev.stopPropagation(); setSearchOn(true); searchInput?.focus() }}>/ </text>
                </box>
                <input
                  flexGrow={1}
                  placeholder={t('search')}
                  value={query()}
                  onInput={(v: string) => setQuery(v)}
                  ref={(r) => { searchInput = r as unknown as typeof searchInput }}
                  onKeyDown={(ev: { name: string; stopPropagation?: () => void; preventDefault?: () => void }) => {
                    // esc/enter exit search mode ONLY — without stopPropagation
                    // the same keypress falls through to the modal keymap and
                    // act('escape') clears the whole dialog (enter would pop a
                    // detail view the user never asked for)
                    if (ev.name === 'escape' || ev.name === 'return') {
                      ev.stopPropagation?.(); ev.preventDefault?.()
                      searchExitAt = Date.now()
                      setSearchOn(false); (searchInput as { blur?(): void })?.blur?.()
                    }
                  }}
                />
                <box backgroundColor={chromeFocused(2, 1) ? theme.background.action.primary.focused : undefined}>
                  <text fg={chromeFocused(2, 1) ? theme.text.action.primary.focused : theme.text.muted}
                        onMouseOver={() => { setZone('chrome'); setChromeRow(2); setChromeSel(1) }}
                        onMouseDown={(ev) => { ev.stopPropagation(); pickFilter() }}> [f]{t('filter')} {[sortKey(), asc() ? '▲' : '▼', days() ? `${days()}d` : ''].filter(Boolean).join('·')} </text>
                </box>
              </box>
              <box flexDirection="row" paddingLeft={1}>
                <box backgroundColor={chromeFocused(3, 0) ? theme.background.action.primary.focused : undefined}>
                  <text fg={chromeFocused(3, 0) ? theme.text.action.primary.focused : theme.text.muted}
                        onMouseOver={() => { setZone('chrome'); setChromeRow(3); setChromeSel(0) }}
                        onMouseDown={(ev) => { ev.stopPropagation(); pickCategory() }}>[c] </text>
                </box>
                <text fg={!cat() ? theme.text.base : theme.text.muted} onMouseDown={() => setCat('')}>{tf('allN', { n: pool().length })} </text>
                <For each={cats().slice(0, 6)}>{(c, i) => (
                  <box backgroundColor={chromeFocused(3, 1 + i()) ? theme.background.action.primary.focused : undefined}>
                    <text fg={chromeFocused(3, 1 + i()) ? theme.text.action.primary.focused : cat() === c ? theme.text.base : theme.text.muted}
                          onMouseOver={() => { setZone('chrome'); setChromeRow(3); setChromeSel(1 + i()) }}
                          onMouseDown={() => toggleCat(c)}>{c} </text>
                  </box>
                )}</For>
              </box>
            </Show>
          </box>
          <Show
            when={detail()}
            fallback={
              tab() === 'settings'
                ? <box flexDirection="column" paddingLeft={1} flexGrow={1} minHeight={Math.max(6, dims().height - 10)}>
                    <text fg={theme.text.base}><b>{t('tabAdvanced')}</b></text>
                    <box height={1} />
                    <For each={settingsItems()}>{(item, i) => (
                      <box backgroundColor={i() === settingsSel() && zone() === 'grid' ? theme.background.action.primary.focused : undefined}>
                        <text fg={i() === settingsSel() && zone() === 'grid' ? theme.text.action.primary.focused : theme.text.muted}
                              onMouseOver={() => { setZone('grid'); setSettingsSel(i()) }}
                              onMouseDown={(ev) => { ev.stopPropagation(); settingsItems()[i()]?.run() }}>
                          {i() === settingsSel() && zone() === 'grid' ? '› ' : '  '}{item.label}
                        </text>
                      </box>
                    )}</For>
                  </box>
                : <box flexDirection="column" flexGrow={1} minHeight={0}>
                    <Show when={invDown()}><text fg={theme.text.muted} paddingLeft={1}>{t('invDown')}</text></Show>
                    <Show when={idxErr()}><text fg={theme.text.muted} paddingLeft={1}>{t('fetchFailed')}: {idxErr()} — {tf('retryKey', { key: 'r' })}</text></Show>
                    <Show when={!idx() && !idxErr()}><text fg={theme.text.muted} paddingLeft={1}>{t('loading')}</text></Show>
                    <scrollbox flexGrow={1} minHeight={0} height={Math.max(6, dims().height - 12)}
                               onMouseDown={(ev) => ev.stopPropagation()}
                               ref={(r) => { listScroll = r as unknown as typeof listScroll }}>
                      <box flexDirection="column" paddingLeft={1}>
                        <For each={grid()}>{(pair, ri) => (
                          <box flexDirection="row" marginTop={ri() === 0 ? 0 : 1}>
                            <For each={pair}>{(e, ci) => <Card e={e} i={ri() * cols() + ci()} />}</For>
                          </box>
                        )}</For>
                        <Show when={idx() && !pool().length}><text fg={theme.text.muted}>  {t('noMatch')}</text></Show>
                      </box>
                    </scrollbox>
                  </box>
            }>
            {(() => {
              const e = detail()!
              const caps = e.capabilities
              return (
                <scrollbox flexGrow={1} minHeight={0} height={Math.max(6, dims().height - 10)}>
                  <box flexDirection="column" paddingLeft={1} paddingRight={1}>
                    <box flexDirection="row">
                      <text fg={theme.text.base}><b>{store.favorites[e.name] ? '★ ' : '☆ '}{e.name}</b> {badge(e)}</text>
                      <box flexGrow={1} />
                      <text fg={verOf(e) ? theme.text.base : theme.text.muted}>{actionLabel(e)}</text>
                    </box>
                    <text fg={theme.text.muted}>{[dispVer(e), e.metrics?.npmDownloads30d ? `⤓${fmtN(e.metrics.npmDownloads30d)}` : '', e.metrics?.stars ? `★${fmtN(e.metrics.stars)}` : '', categoriesOf(e).map(catLabel).join(' ')].filter(Boolean).join(' · ')}</text>
                    <Show when={e.pendingUpdate?.version}><text fg={theme.text.muted}>{tf('heldReview', { v: e.pendingUpdate!.version! })}</text></Show>
                    <Show when={e.pendingUpdate?.heldAt}><text fg={theme.text.muted}>  {t('heldAtLabel')}: {e.pendingUpdate!.heldAt!.slice(0, 10)}</text></Show>
                    <Show when={e.pendingUpdate?.reason}><text fg={theme.text.muted}>  {t('heldReason')}: {e.pendingUpdate!.reason}</text></Show>
                    <Show when={e.pendingUpdate?.verification?.status}><text fg={theme.text.muted}>  {t('verifyLevel')}: {e.pendingUpdate!.verification!.status}</text></Show>
                    {/* tombstone — installed name left the catalog; reason + date, never auto-uninstall */}
                    <Show when={removedOf(e.name)}>{(rm) => (
                      <text fg={theme.text.base}>{t('removedFrom')}: {removedReasonLabel(rm().reason)}{rm().disappearedAt ? ` · ${rm().disappearedAt!.slice(0, 10)}` : ''}</text>
                    )}</Show>
                    <Show when={e.deprecated}><text fg={theme.text.base}>{t('deprecated')}{e.deprecatedMessage ? `: ${e.deprecatedMessage}` : ''}</text></Show>
                    <Show when={e.replacement}><text fg={theme.text.muted}>{tf('replacedBy', { name: e.replacement! })}</text></Show>
                    <Show when={e.license || e.createdAt || e.maintainers?.length}>
                      <text fg={theme.text.muted}>{[e.license ? `license: ${e.license}` : '', e.createdAt ? `created: ${e.createdAt.slice(0, 10)}` : '', e.maintainers?.length ? `maintainers: ${e.maintainers.join(', ')}` : ''].filter(Boolean).join(' · ')}</text>
                    </Show>
                    <Show when={e.compat?.engines || e.compat?.peer}>
                      <text fg={theme.text.muted}>{t('compat')}: {[e.compat?.engines ? `opencode ${e.compat.engines}` : '', e.compat?.peer ? `peer ${e.compat.peer}` : ''].filter(Boolean).join(' · ')}</text>
                    </Show>
                    <Show when={compatWarnOf(e)}>{(w) => <text fg={theme.text.base}>{w()}</text>}</Show>
                    {/* source.version is the pinned COMMIT sha the scan reviewed
                        (§15) — not a tree sha, not an npm version */}
                    <Show when={e.source?.kind === 'github' && e.source?.version}><text fg={theme.text.muted}>commit: {(e.source!.version ?? '').slice(0, 12)}</text></Show>
                    <Show when={e.firstSeenAt || e.aliases?.length || (e.distTags && Object.keys(e.distTags).length)}>
                      <text fg={theme.text.muted}>{[e.firstSeenAt ? `first seen: ${e.firstSeenAt.slice(0, 10)}` : '', e.aliases?.length ? `aka: ${e.aliases.join(', ')}` : '', e.distTags && Object.keys(e.distTags).length ? `dist-tags: ${Object.entries(e.distTags).map(([k, v]) => `${k}=${v}`).join(' · ')}` : ''].filter(Boolean).join(' · ')}</text>
                    </Show>
                    <Show when={e.integrity}><text fg={theme.text.muted}>integrity: {(e.integrity ?? '').slice(0, 32)}…</text></Show>
                    {/* verify story — status/level/date + run link + log excerpt
                        (AGENTS: 报错三件套 — 发生了什么/为什么/下一步) */}
                    <Show when={skillOnlyOf(e)}><text fg={theme.text.base}>{t('skillOnly')}</text></Show>
                    <Show when={e.nameCollision}><text fg={theme.text.base}>⚠ {t('nameCollision')}</text></Show>
                    <text fg={theme.text.muted}>verify: {t(verifyKeyOf(e.verification))}{e.verification?.level ? ` · ${t('verifyLevel')}: ${e.verification.level}` : ''}{e.verification?.verifiedAt ? ` · ${e.verification.verifiedAt.slice(0, 10)}` : ''}{e.verification?.opencodeVersion ? ` (opencode ${e.verification.opencodeVersion})` : ''}{verifyStale(e) ? ` — ${t('verifyOldHost')}` : ''}</text>
                    <Show when={e.verification?.runUrl && /^https:\/\//.test(e.verification!.runUrl!)}>
                      <text fg={theme.text.muted}>{t('verifyRun')}: {e.verification!.runUrl}</text>
                    </Show>
                    <Show when={findingsOpen() && e.verification?.logExcerpt}>
                      <For each={(e.verification!.logExcerpt ?? '').split('\n').slice(0, 12)}>{(l) => <text fg={theme.text.muted}>  {l}</text>}</For>
                    </Show>
                    <Show when={siteDetailUrl(e, indexUrl())}>{(u) => (
                      <text fg={theme.text.muted}>{t('viewOnSite')}: {u()}</text>
                    )}</Show>
                    <box height={1} />
                    <text fg={theme.text.base}>{descOf(e)}</text>
                    <box height={1} />
                    <text fg={theme.text.base}>[i] {t('add')}/{t('update')}   [u] {t('uninstall')}   [*] {t('favorites')}   [C] {t('cancel')}</text>
                    <Show when={caps?.redFlags?.length}>
                      <box height={1} />
                      <text fg={theme.text.base}>{t('redFlags')} ({caps!.redFlags.length}){!findingsOpen() ? `  [x] ${t('expand')}` : ''}</text>
                      <Show when={findingsOpen()}><For each={caps!.redFlags}>{(f) => <text fg={theme.text.muted}>  ! {f}</text>}</For></Show>
                    </Show>
                    <Show when={findingsOpen() && caps?.findings.length}>
                      <text fg={theme.text.base}>{t('findings')}</text>
                      <For each={caps!.findings.slice(0, 20)}>{(f) => <text fg={theme.text.muted}>  · {f}</text>}</For>
                    </Show>
                    {/* "not found ≠ safe" — two honest variants: never-scanned
                        (scannedAt null) vs scanned-and-clean; AGENTS forbids
                        dressing the second as the first */}
                    <Show when={!caps?.findings?.length && !caps?.redFlags?.length}>
                      <text fg={theme.text.muted}>{caps?.scannedAt ? t('scannedClean') : t('notSafe')}</text>
                    </Show>
                  </box>
                </scrollbox>
              )
            })()}
          </Show>
          <box flexDirection="row" paddingLeft={1} flexShrink={0}>
            <text fg={theme.text.muted}>
              {status() || t('keysHint')}
            </text>
          </box>
          <Show when={menu()}>{(m) => (
            <box position="absolute" top={5} right={3} zIndex={100} flexDirection="column" minWidth={38}
                 onMouseDown={(ev) => ev.stopPropagation()}
                 border={['top', 'right', 'bottom', 'left']} borderColor={theme.border.base}
                 backgroundColor={theme.background.base} paddingLeft={1} paddingRight={1}>
              <text fg={theme.text.base}><b>{m().title}</b></text>
              <For each={m().options}>{(o, i) => (
                <box backgroundColor={i() === m().sel ? theme.background.action.primary.focused : undefined}>
                  <text fg={i() === m().sel ? theme.text.action.primary.focused : theme.text.muted}
                        onMouseOver={() => setMenu({ ...m(), sel: i() })}
                        onMouseDown={(ev) => { ev.stopPropagation(); const opt = m().options[i()]; setMenu(null); opt?.run() }}>
                    {i() === m().sel ? '› ' : '  '}{o.label}
                  </text>
                </box>
              )}</For>
            </box>
          )}</Show>
          <Show when={prompt()}>{(p) => (
            <box position="absolute" top={5} left={4} zIndex={101} flexDirection="column" minWidth={46}
                 onMouseDown={(ev) => ev.stopPropagation()}
                 border={['top', 'right', 'bottom', 'left']} borderColor={theme.border.base}
                 backgroundColor={theme.background.base} paddingLeft={1} paddingRight={1}>
              <text fg={theme.text.base}><b>{p().title}</b>  ({t('confirmEnter')})</text>
              <text fg={theme.text.base}>{promptVal()}▌</text>
            </box>
          )}</Show>
        </box>
      )
    }
  },
})
