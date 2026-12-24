/**
 * Psychoscript GUI — the market's desktop surface for opencode ≥ 2.6.4.
 *
 * Everything user-visible renders declaratively through ui.* nodes; every
 * privileged operation rides the server plugin's RPC (see data.ts). This
 * file is bundled by esbuild into gui/init.js: it is deliberately written
 * CJS-style (`require` + `module.exports`) because the host evaluates the
 * bundle as a CommonJS plugin — esbuild handles the ESM internals.
 *
 * Sections: host shims → shared context → filtering → actions → card rows →
 * panel → detail dialog → settings → wiring.
 */
import type { MarketEntry, MarketIndex } from '../catalog.js'

import {
  search, sortEntries, inDays, halfState, halvesToSync, canInstall, installPlan, versionCmp,
  installSpec, descOf, t, tf, setLangMode, verifyKeyOf, skillOnlyOf,
  allCategories, catLabel, setCatDict, siteDetailUrl, fmtN,
  indexAge, resolveIndexUrl, opVerb,
} from '../catalog.js'
import { S, counters, startDataLayer, RpcDown, SETTLE_MS } from './data.js'
import type { DataLayer, ProgressInfo } from './data.js'

// ── host shims ─────────────────────────────────────────────────────────
declare const task: {
  spawn: <A extends unknown[], R = unknown>(fn: (...args: A) => R, ...args: A) => unknown
  delay: <A extends unknown[], R = unknown>(seconds: number, fn: (...args: A) => R, ...args: A) => unknown
  wait: (seconds?: number) => Promise<number>
}

/* the ui constructors and host services are loosely typed on purpose — the
 * bundle's contract with the host is documented in opencode-plugin-spec,
 * not in types we control */
/* eslint-disable @typescript-eslint/no-explicit-any */
type Nd = any
type H = (...args: any[]) => any
type Ui = Record<string, (...args: any[]) => Nd>
const ui = require('@opencode/ui') as Ui

interface Signal<T extends unknown[] = []> { Fire: (...args: T) => void; Version: () => number; Connect: (fn: (...args: T) => void) => void }
interface StoreVal<T> { Get: () => T; Set: (v: T) => void; Version: () => number; Changed: { Connect: (fn: (v: T) => void) => void } }
interface EditorT { Text: () => string; SetText: (s: string) => void; Version: () => number; Focus: () => void }
interface ViewT { dark: boolean; Memo: (key: string, version: unknown, build: () => Nd) => Nd; Handler: (cb: H) => H }

// ── shared context ─────────────────────────────────────────────────────

interface G {
  view: ViewT
  dl: DataLayer
  changed: Signal
  searchEd: EditorT
  presetEd: EditorT
  favStore: StoreVal<Record<string, true>>
  langStore: StoreVal<string>
  devlogStore: StoreVal<boolean>
  devSrcStore: StoreVal<boolean>
  devPickStore: StoreVal<boolean>
  sortStore: StoreVal<{ sort?: string; asc?: boolean }>
  Toast: { Success: H; Error: H; Info: H; Show: H }
  Dialog: { Open: H; Close: H; ConfirmAsync: H; AlertAsync: H; PromptAsync: H; SelectAsync: H }
  Layout: { OpenSettings: H; TogglePanel: H }
  Windows: { Open: (id: string) => void }
  System: { OpenExternal: H; CopyText: H }
  I18n: { Locale: () => { tag: string } }
  Server: { Version: () => string | null }
}

// 技能半边按归属过滤：foreign（在市场目录里但非市场安装）和 external
// （.claude/.agents 等外部目录）的技能字节不是目录的产物——它们撞上目录条目
// 的技能 id 时，不能让那个条目幽灵显形为「已安装」（用户的 project-suite 撞上
// 目录的 @alexprietoromani/project-suite 就是这么来的）。技能本身仍在——
// opencode 照常加载——但「目录条目已安装」这个说法市场只对受管安装负责。
const inv = () => {
  const v = S.inventory?.versions
  if (!v) return {}
  const foreign = new Set([...(S.inventory?.foreignSkills ?? []), ...(S.inventory?.externalSkills ?? [])])
  if (!foreign.size) return v
  const out: Record<string, string> = {}
  for (const [k, val] of Object.entries(v)) {
    if (k.startsWith('__skill_') && foreign.has(k.slice('__skill_'.length))) continue
    out[k] = val
  }
  return out
}

/** Installed entries with a newer approved version available — the exact
 *  predicate the row's update button uses, counted. Drives the titlebar
 *  pill: zero must mean "nothing actionable", never "data not here yet"
 *  (an unloaded index/inventory hides the pill rather than lie). */
function updatableCount(): number {
  const idx = S.index
  if (!idx || !S.inventory) return 0
  const installed = inv()
  let n = 0
  for (const e of idx.plugins) {
    const hs = halfState(e, installed)
    const sync = halvesToSync(e, hs)
    if (hs.anyOn && (sync.plugin || sync.skill)) n++
  }
  return n
}
let g0: G | null = null

// ── filtering pipeline ─────────────────────────────────────────────────

const RANGE_DAYS: Record<string, number> = { '1d': 1, '7d': 7, '30d': 30, '90d': 90, '1y': 365 }

/** Uncataloged-but-installed entries, synthesized from the inventory extras —
 *  they only exist inside the installed tab. */
function extrasAsEntries(): MarketEntry[] {
  return (S.inventory?.extras ?? []).map(x => ({
    uncataloged: true,
    name: x.name, slug: x.name, type: 'plugin', category: [],
    latestVersion: null,
  }))
}

function tabEntries(tab: string, idx: MarketIndex): MarketEntry[] {
  if (tab === 'plugins') return idx.plugins.filter(e => installPlan(e).plugin)
  if (tab === 'skills') return idx.plugins.filter(e => installPlan(e).skill !== null)
  if (tab === 'favorites') {
    const favs = g0?.favStore.Get() ?? {}
    return idx.plugins.filter(e => favs[e.name])
  }
  if (tab === 'installed') {
    const vers = inv()
    const listed = idx.plugins.filter(e => halfState(e, vers).anyOn)
    const have = new Set(listed.map(e => e.name))
    return [...listed, ...extrasAsEntries().filter(e => !have.has(e.name))]
  }
  return idx.plugins   // discover
}

let visCache: { key: string; list: MarketEntry[] } | null = null

function visibleEntries(): MarketEntry[] {
  const idx = S.index
  if (!idx) return []
  const q = g0?.searchEd.Text() ?? ''
  const favV = g0?.favStore.Version() ?? 0
  const key = [idx.generatedAt, idx.plugins.length, S.tab, S.cat, S.sort, S.sortAsc, S.range, q, favV, counters.inv].join('|')
  if (visCache?.key === key) return visCache.list
  let list = tabEntries(S.tab, idx)
  if (S.cat) list = list.filter(e => e.category.includes(S.cat))
  if (S.range !== 'all') {
    const days = RANGE_DAYS[S.range]
    if (days) list = list.filter(e => e.uncataloged || inDays(e, days))
  }
  if (q.trim()) list = search(list, q.trim())
  list = sortEntries(list, S.sort)
  if (S.sortAsc) list = [...list].reverse()
  visCache = { key, list }
  return list
}

function progressSig(): string {
  return Object.entries(S.progress).map(([n, p]) => `${n}:${p.lines.length}:${p.done ? 'd' : ''}:${p.ok ? 'o' : ''}:${p.at}`).join(',')
}

// ── actions ────────────────────────────────────────────────────────────

/** Fire-and-forget wrapper: the server drives the operation and pushes
 *  progress events; synchronous rejections (pin moved, already running,
 *  validation) are the only errors that land here — they get honest
 *  what/why/what-next toasts per AGENTS.md. */
function act(G: G, p: Promise<unknown>, what: string): void {
  p.catch(x => {
    const msg = x instanceof Error ? x.message : String(x)
    G.Toast.Error(what, `${msg} — ${t('retry')}`)
  })
}

function installEntry(G: G, e: MarketEntry, pick?: string): void {
  const vers = inv()
  const hs = halfState(e, vers)
  const plan = installPlan(e)
  const sync = halvesToSync(e, hs)
  // dev-mode version pick — both halves install the PICKED version: the
  // skill half retargets its tarball to the pick too, so dual-nature
  // installs stay matched (TUI parity — the old skip-the-skill-half flow
  // left mismatched halves). No downgrade op: a pick is live only when
  // strictly newer than installed; at/below it the install judges by
  // latestVersion.
  const iv = hs.ver
  const usePick = !!pick && !!e.latestVersion && pick !== e.latestVersion
    && (!iv || versionCmp(pick, iv) > 0)
  // an explicit pick IS the install target — catalog-outdatedness is
  // irrelevant when the user named a version, so installed halves join the
  // sync set even when they match the approved version (missing halves
  // still aren't resurrected — a deliberate uninstall stands)
  const syncEff = usePick ? {
    plugin: sync.plugin || (!!plan.plugin && hs.pluginOn),
    skill: (sync.skill || (plan.skill !== null && hs.skillOn)) && plan.skill !== null,
  } : sync
  const devSpec = usePick ? `${e.name}@${pick}` : undefined
  if (syncEff.plugin) {
    const spec = devSpec ?? installSpec(e)
    const method = hs.pluginOn && !devSpec ? 'update' : 'install'
    act(G, G.dl.rpc(method, { name: e.name, spec, dev: usePick }), tf('installingN', { name: e.name }))
  }
  if (syncEff.skill) {
    act(G, G.dl.rpc('writeSkill', { name: e.name, ver: usePick ? pick : undefined }), tf('installingN', { name: e.name }))
  }
}

/** Dir-id candidates the server's ownership scan uses — the namespaced
 *  form first, then the bare basename (same two uninstallSkillDir tries). */
function skillDirCandidates(name: string): string[] {
  return [...new Set([name.replace(/^@/, '').replace(/\//g, '--'), name.split('/').pop()!])]
}

async function uninstallEntry(G: G, e: MarketEntry): Promise<void> {
  const vers = inv()
  const hs = halfState(e, vers)
  const inventory = S.inventory
  // the skill half's management state is decided up front: foreign dirs get
  // the honest confirm copy and the user-confirmed exact-dir deletion;
  // external ones an explanation after everything the market owns is gone
  const foreign = inventory?.foreignSkills ?? []
  const external = inventory?.externalSkills ?? []
  const cands = skillDirCandidates(e.name)
  const foreignId = hs.skillOn ? cands.find(c => foreign.includes(c)) : undefined
  const isExternalOnly = hs.skillOn && !foreignId
    && cands.some(c => external.includes(c))
    && !cands.some(c => `__skill_${c}` in vers && !external.includes(c))

  const ok = await G.Dialog.ConfirmAsync({
    title: `${t('uninstall')} ${e.name}`,
    body: foreignId ? `${t('notManagedSkill')} — ${t('foreignSkillConfirm')}` : t('confirmUninstall'),
    confirmLabel: t('uninstall'),
    destructive: true,
  })
  if (!ok) return

  let failed = ''
  let thrown = false   // unexpected failures may be transient — they earn
                       // the retry hint; structured outcomes never do
  if (hs.pluginOn || e.uncataloged) {
    try {
      const res = await G.dl.rpc<{ status?: string }>('uninstall', { name: e.name })
      if (res?.status === 'not-found') G.Toast.Info(tf('alreadyGone', { name: e.name }))
    } catch (x) { failed = x instanceof Error ? x.message : String(x); thrown = true }
  }
  if (!failed && hs.skillOn) {
    if (foreignId) {
      try {
        const res = await G.dl.rpc<{ status?: string }>('removeForeignSkill', { id: foreignId })
        if (res?.status !== 'removed' && res?.status !== 'not-found') failed = `removeForeignSkill: ${res?.status ?? 'no answer'}`
      } catch (x) { failed = x instanceof Error ? x.message : String(x); thrown = true }
    } else {
      try {
        const res = await G.dl.rpc<{ status?: string }>('uninstallSkill', { name: e.name })
        // ownership changed underneath — say what happened, never bare-retry
        if (res?.status === 'foreign') failed = `${t('notManagedSkill')} — ${t('externalSkillNote')}`
      } catch (x) { failed = x instanceof Error ? x.message : String(x); thrown = true }
    }
  }

  if (failed) {
    G.Toast.Error(t('uninstall'), thrown ? `${failed} — ${t('retry')}` : failed)
  } else {
    G.Toast.Success(tf('removedN', { name: e.name }))
    if (isExternalOnly) G.Toast.Info(t('externalSkillNote'))
    void G.dl.pullInventory()
    G.Dialog.Close()   // the entry it described no longer exists locally
  }
  G.changed.Fire()
}

/** Post-install activation probe — the server spawns an isolated opencode
 *  and reports whether the plugin really loads. Runs after a successful
 *  plugin-half install; the verdict names the restart requirement plainly. */
function verifyAfterInstall(G: G, e: MarketEntry): void {
  if (!installPlan(e).plugin) return
  const spec = installSpec(e)
  task.spawn(async () => {
    try {
      const verdict = await G.dl.rpc<string>('verifyActivation', { spec }, 180)
      if (verdict === 'activated') G.Toast.Success(e.name, t('activated'))
      else if (verdict === 'not-loaded') G.Toast.Info(e.name, t('restartNeeded'))
      // 'unknown' stays quiet — an inconclusive probe must not alarm (AGENTS)
    } catch { /* probe failure is not user-actionable */ }
  })
}

function refreshData(G: G): void {
  task.spawn(async () => {
    try {
      await G.dl.pullIndex(true)
      const n = S.index?.plugins.length ?? 0
      if (S.outcome === 'fresh' || S.outcome === 'first') G.Toast.Info(t('dataFresh'))
      else if (S.outcome === 'mismatch') G.Toast.Error(t('refreshMismatch'), t('retry'))
      else G.Toast.Success(tf('refreshedN', { n }))
      await G.dl.pullInventory()
    } catch (x) {
      if (!(x instanceof RpcDown)) G.Toast.Error(tf('refreshFailed', { err: x instanceof Error ? x.message : String(x) }), t('retry'))
    }
    G.changed.Fire()
  })
}

// ── card rows ──────────────────────────────────────────────────────────

const VER_VARIANT: Record<string, string> = {
  verified: 'success', verifiedStructure: 'subtle', failed: 'danger', skipped: 'warning', unverified: 'neutral',
}

function verifyBadge(e: MarketEntry): Nd {
  const key = verifyKeyOf(e.verification)
  return ui.badge({ text: t(key), variant: VER_VARIANT[key] ?? 'neutral' })
}

/** The row's primary action — fresh install or update. Installed+current
 *  entries offer nothing here; reinstall/uninstall live in the detail. */
/** 安装按钮文案随实际安装计划走——纯插件「安装插件」、纯技能「安装技能」、
 *  双态「安装插件+技能」（按下去两半都装，只说插件不诚实）。 */
function installKindLabel(e: MarketEntry): string {
  const plan = installPlan(e)
  if (plan.plugin && plan.skill !== null) return t('installPluginSkill')
  if (plan.plugin) return t('installPlugin')
  return t('installSkill')
}

function actionButton(G: G, e: MarketEntry, busy: boolean): Nd {
  if (e.uncataloged) return null
  if (!canInstall(e)) return null
  const hs = halfState(e, inv())
  const sync = halvesToSync(e, hs)
  if (!sync.plugin && !sync.skill && hs.anyOn) return null   // installed & current
  const held = !!e.pendingUpdate?.version
  const label = skillOnlyOf(e) ? t('installSkill')
    : hs.anyOn ? t('update')
    : installKindLabel(e)
  return ui.button({
    key: `act-${e.name}`,
    text: label,
    size: 'small',
    variant: hs.anyOn ? 'neutral' : 'primary',
    disabled: busy || held,
    help: held ? tf('heldReview', { v: e.pendingUpdate?.version ?? '' }) : undefined,
    onPress: G.view.Handler(() => installEntry(G, e)),
  })
}

function progressRow(G: G, name: string, p: ProgressInfo): Nd {
  const settled = p.done && Date.now() - p.at > SETTLE_MS
  if (settled) return null
  const last = p.lines[p.lines.length - 1] ?? ''
  if (p.done) {
    if (p.cancelled) {
      return ui.row({ key: 'prog', gap: 6, align: 'center' }, [
        ui.text(t('cancelled'), { size: 11, color: 'text-weak' }),
      ])
    }
    return ui.row({ key: 'prog', gap: 6, align: 'center' }, [
      ui.text(p.ok ? '✓' : '✗', { size: 11, color: p.ok ? 'status-success' : 'status-danger' }),
      ui.text(last || (p.ok ? 'ok' : t('installFailed')), { size: 11, color: p.ok ? 'text-weak' : 'status-danger', truncate: true, grow: 1 }),
    ])
  }
  return ui.row({ key: 'prog', gap: 8, align: 'center' }, [
    ui.progressBar({ indeterminate: true, w: 64, height: 4, label: t('installing') }),
    ui.text(last || t('installing'), { size: 11, color: 'text-weak', truncate: true, grow: 1, mono: true }),
    ui.iconButton({
      key: `cancel-${name}`, icon: 'close-small', label: t('cancel'), size: 'small',
      onPress: G.view.Handler(() => { act(G, G.dl.rpc('cancelInstall', { name }), t('cancel')) }),
    }),
  ])
}

/** Grid card — one cell of the market grid. Vertical: identity on top,
 *  trust badges under it, the description in the middle, version + action
 *  pinned at the bottom. `grow: 1` shares the row's width equally. */
function cardRow(G: G, e: MarketEntry, compact: boolean): Nd {
  const vers = inv()
  const hs = halfState(e, vers)
  const p = S.progress[e.name]
  const busy = !!p && !p.done
  const fav = !!G.favStore.Get()[e.name]
  const desc = descOf(e)
  const held = e.pendingUpdate?.version

  const badges: Nd[] = []
  if (e.uncataloged) badges.push(ui.badge({ text: t('uncataloged'), variant: 'neutral' }))
  else badges.push(verifyBadge(e))
  if (e.deprecated) badges.push(ui.badge({ text: t('deprecated'), variant: 'warning' }))
  if (held) badges.push(ui.badge({ text: t('heldAtLabel'), variant: 'warning', help: tf('heldReview', { v: held }) }))
  if (hs.anyOn) {
    badges.push(ui.badge({
      text: `${t('installed')} ${hs.ver ?? ''}`.trim(),
      variant: hs.anyOut ? 'accent' : 'subtle',
    }))
  }

  const kind = installPlan(e)
  const kinds: string[] = []
  if (kind.plugin) kinds.push(t('plugin'))
  if (kind.skill) kinds.push(t('skill'))

  const bottom = p && progressRow(G, e.name, p)
    ? progressRow(G, e.name, p)
    : ui.row({ key: 'c-bot', gap: 6, align: 'center', w: 'full' }, [
      ui.text(e.latestVersion ?? hs.ver ?? '', { size: 11, color: 'text-weaker', mono: true, noWrap: true }),
      kinds.length ? ui.text(kinds.join('+'), { size: 11, color: 'text-weaker' }) : null,
      ui.spacer(),
      actionButton(G, e, busy),
    ].filter(Boolean))

  return ui.frame({
    key: `card-${e.name}`,
    direction: 'col',
    gap: 6,
    grow: 1,
    shrink: true,
    minW: 0,
    pad: 10,
    fill: 'surface-1',
    hover: 'surface-hover',
    border: 'border-weak',
    radius: 8,
    cursor: 'pointer',
    onPress: G.view.Handler(() => { S.detailOf = e.name; G.Dialog.Open('detail', { name: e.name }) }),
  }, [
    ui.row({ key: 'c-top', gap: 4, align: 'center', w: 'full' }, [
      ui.text(e.name, { weight: 'semibold', truncate: true, shrink: true, size: 13, grow: 1 }),
      ui.button({
        key: `fav-${e.name}`,
        text: fav ? '★' : '☆',
        size: 'small',
        variant: 'ghost',
        help: t('favorites'),
        onPress: G.view.Handler(() => {
          const cur = { ...G.favStore.Get() }
          if (fav) delete cur[e.name]; else cur[e.name] = true
          G.favStore.Set(cur)
          G.changed.Fire()
        }),
      }),
    ]),
    ui.row({ key: 'c-badges', gap: 4, wrap: true, w: 'full' }, badges),
    ui.text(desc || ' ', { key: 'c-desc', size: 12, color: 'text-weak', maxLines: 2, grow: 1, w: 'full' }),
    bottom,
  ].filter(Boolean))
}

// ── panel ──────────────────────────────────────────────────────────────

const TABS = ['discover', 'plugins', 'skills', 'favorites', 'installed', 'settings'] as const
const TAB_KEY: Record<string, 'tabDiscover' | 'tabPlugins' | 'tabSkills' | 'tabFavorites' | 'tabInstalled' | 'tabAdvanced'> = {
  discover: 'tabDiscover', plugins: 'tabPlugins', skills: 'tabSkills', favorites: 'tabFavorites', installed: 'tabInstalled', settings: 'tabAdvanced',
}
const SORTS: [string, 'sortDownloads' | 'sortStars' | 'sortName' | 'sortVerified'][] = [
  ['downloads', 'sortDownloads'], ['stars', 'sortStars'], ['name', 'sortName'], ['verified', 'sortVerified'],
]
const RANGES: [string, 'rangeAll' | 'range1d' | 'range7d' | 'range30d' | 'range90d' | 'range1y'][] = [
  ['all', 'rangeAll'], ['1d', 'range1d'], ['7d', 'range7d'], ['30d', 'range30d'], ['90d', 'range90d'], ['1y', 'range1y'],
]

/** State screens — booting/loading/error/empty. Every one names what is
 *  happening and what the user can do next (AGENTS.md). */
function stateView(G: G, listLen: number): Nd {
  if (S.phase.kind === 'booting' || S.phase.kind === 'loading') {
    return ui.col({ key: 'state', w: 'full', grow: 1, center: true, gap: 10, pad: 24 }, [
      ui.loader({ size: 20 }),
      ui.text(t('loading'), { color: 'text-weak', size: 12 }),
    ])
  }
  if (S.phase.kind === 'error') {
    return ui.col({ key: 'state', w: 'full', grow: 1, center: true, gap: 10, pad: 24 }, [
      ui.icon('circle-exclamation', { size: 22, color: 'status-danger' }),
      ui.text(t('fetchFailed'), { weight: 'semibold' }),
      ui.text(S.phase.message, { size: 12, color: 'text-weak', maxLines: 3, textAlign: 'center' }),
      ui.button({
        text: t('retry'), size: 'small', variant: 'primary',
        onPress: G.view.Handler(() => { S.phase = { kind: 'loading' }; G.changed.Fire(); refreshData(G) }),
      }),
    ])
  }
  if (listLen > 0) return null
  const filtered = !!(G.searchEd.Text().trim() || S.cat || S.range !== 'all')
  if (filtered) {
    return ui.col({ key: 'state', w: 'full', grow: 1, center: true, gap: 10, pad: 24 }, [
      ui.text(t('noMatch'), { weight: 'semibold' }),
      ui.button({
        text: t('clearFilters'), size: 'small',
        onPress: G.view.Handler(() => { G.searchEd.SetText(''); S.cat = ''; S.range = 'all'; G.changed.Fire() }),
      }),
    ])
  }
  if (S.tab === 'installed') {
    return ui.col({ key: 'state', w: 'full', grow: 1, center: true, gap: 8, pad: 24 }, [
      ui.text(t('tabInstalled'), { weight: 'semibold' }),
      ui.text(t('installFirst'), { size: 12, color: 'text-weak' }),
    ])
  }
  return ui.col({ key: 'state', w: 'full', grow: 1, center: true, gap: 8, pad: 24 }, [
    ui.text(t('noMatch'), { color: 'text-weak' }),
  ])
}

function noticesRow(): Nd {
  const notes: Nd[] = []
  if (S.inventory?.degraded) {
    notes.push(ui.row({ key: 'n-inv', gap: 6, align: 'center' }, [
      ui.icon('warning', { size: 13, color: 'status-warning' }),
      ui.text(t('invDown'), { size: 11, color: 'status-warning', grow: 1 }),
    ]))
  }
  if (S.outcome === 'stale' && S.phase.kind === 'ready') {
    notes.push(ui.row({ key: 'n-stale', gap: 6, align: 'center' }, [
      ui.icon('warning', { size: 13, color: 'status-warning' }),
      ui.text(t('refreshStale'), { size: 11, color: 'text-weak', grow: 1 }),
    ]))
  }
  if (S.outcome === 'mismatch') {
    notes.push(ui.row({ key: 'n-mm', gap: 6, align: 'center' }, [
      ui.icon('warning', { size: 13, color: 'status-warning' }),
      ui.text(t('refreshMismatch'), { size: 11, color: 'status-warning', grow: 1 }),
    ]))
  }
  return notes.length ? ui.col({ key: 'notices', gap: 4, w: 'full', pb: 2 }, notes) : null
}

function panelRender(G: G, view: ViewT, props: { width?: number; compact?: boolean; fixedH?: number }): Nd {
  const compact = !!props.compact || (props.width ?? 400) < 350
  // the width bucket pins the grid's column count into the memo version —
  // a resize across a column boundary must rebuild, not repaint stale rows
  const widthBucket = Math.floor((props.width ?? 880) / 100)
  const ver = `${G.changed.Version()}:${G.searchEd.Version()}:${G.favStore.Version()}:${G.langStore.Version()}:${compact}:${widthBucket}`
  return view.Memo('market-root', ver, () => {
    const list = visibleEntries()
    const idx = S.index
    const cats = idx ? allCategories(idx.plugins) : []

    const header = ui.row({ key: 'hdr', gap: 6, align: 'center', w: 'full' }, [
      ui.field({
        key: 'search', editor: G.searchEd, placeholder: t('search'), icon: 'magnifying-glass',
        clearable: true, grow: 1, size: 'small',
      }),
      ui.iconButton({
        key: 'refresh', icon: 'refresh', label: t('refreshData'), size: 'small', help: t('refreshData'),
        onPress: G.view.Handler(() => refreshData(G)),
      }),
      ui.iconButton({
        key: 'settings', icon: 'settings-gear', label: t('menuSettings'), size: 'small', help: t('menuSettings'),
        onPress: G.view.Handler(() => { S.tab = 'settings'; G.changed.Fire() }),
      }),
    ])

    const favCount = Object.keys(G.favStore.Get()).length
    const instCount = idx ? tabEntries('installed', idx).length : 0
    const tabs = ui.tabs({
      key: 'tabs',
      items: TABS.map(id => ({
        id, label: t(TAB_KEY[id]),
        ...(id === 'favorites' && favCount ? { badge: String(favCount) } : {}),
        ...(id === 'installed' && instCount ? { badge: String(instCount) } : {}),
      })),
      value: S.tab,
      size: 'small',
      onChange: view.Handler((ev: { value?: string }) => { S.tab = String(ev?.value ?? 'discover'); G.changed.Fire() }),
    })

    const controls = ui.row({ key: 'ctl', gap: 6, align: 'center', w: 'full', wrap: true }, [
      ui.select({
        key: 'sort', value: S.sort,
        options: SORTS.map(([v, k]) => ({ value: v, label: t(k) })),
        onChange: view.Handler((ev: { value?: string }) => { S.sort = String(ev?.value ?? 'downloads'); G.changed.Fire() }),
        w: compact ? 120 : 160,
      }),
      ui.button({
        key: 'sortdir', text: S.sortAsc ? '↑' : '↓', size: 'small', variant: 'ghost',
        help: t(S.sortAsc ? 'sortAsc' : 'sortDesc'),
        onPress: view.Handler(() => { S.sortAsc = !S.sortAsc; G.changed.Fire() }),
      }),
      cats.length ? ui.select({
        key: 'cat', value: S.cat || '', placeholder: t('allCategories'),
        options: [{ value: '', label: t('allCategories') }, ...cats.map(c => ({ value: c, label: catLabel(c) }))],
        onChange: view.Handler((ev: { value?: string }) => { S.cat = String(ev?.value ?? ''); G.changed.Fire() }),
        w: compact ? 110 : 150,
      }) : null,
      ui.select({
        key: 'range', value: S.range,
        options: RANGES.map(([v, k]) => ({ value: v, label: t(k) })),
        onChange: view.Handler((ev: { value?: string }) => { S.range = String(ev?.value ?? 'all'); G.changed.Fire() }),
        w: compact ? 96 : 130,
      }),
      ui.spacer(),
      ui.text(idx ? `${list.length}` : '', { size: 11, color: 'text-weaker', tabular: true }),
    ].filter(Boolean))

    // settings is a form view inside the market — no list controls apply
    const onSettings = S.tab === 'settings'

    // grid assembly: cards are ~300px min cells (the old GUI's
    // repeat(auto-fill, minmax(300px, 1fr))) — a virtual list row is one
    // grid row of `cols` cards; short rows pad with flexible fillers so
    // the cells keep the grid's column widths
    const width = props.width ?? 880
    const cols = Math.max(1, Math.min(4, Math.floor((width - 12) / 300)))
    const chunks: MarketEntry[][] = []
    if (!onSettings) {
      for (let i = 0; i < list.length; i += cols) chunks.push(list.slice(i, i + cols))
    }

    const body = onSettings
      ? ui.col({ key: 'settings-body', w: 'full', grow: 1, shrink: true, minH: 0, scrollY: true, clip: true }, [
        settingsRender(G, view),
      ])
      : stateView(G, list.length) ?? ui.virtualList({
        key: 'cards',
        count: chunks.length,
        estimatedRowHeight: 132,
        // minH: 0 — without it the list's content size is the flex minimum
        // and the region overflows its box instead of scrolling (the rows
        // then paint over the filter bar; workbench panels all carry it)
        minH: 0,
        clip: true,
        version: `${visCache?.key ?? ''}|${cols}|${counters.inv}|${progressSig()}|${G.favStore.Version()}|${t('add')}|${S.outcome}`,
        rowKey: (i: number) => `${chunks[i]?.[0]?.name ?? i}:${cols}`,
        renderRow: (i: number) => {
          const chunk = chunks[i]
          if (!chunk) return ui.spacer()
          return ui.row({ key: `grow-${i}`, gap: 8, w: 'full' }, [
            ...chunk.map(e => cardRow(G, e, compact)),
            // fillers keep the last row's cells at grid width
            ...Array.from({ length: cols - chunk.length }, (_, k) => ui.box({ key: `fill-${k}`, grow: 1 })),
          ])
        },
        gap: 8,
        w: 'full',
        grow: 1,
      })

    // fixedH: settings pages flow inside the host's page scroller, where
    // height is unbounded — 'full' collapses to nothing there. The market
    // carves out a fixed-height viewport instead; the grid virtualizes
    // inside it and the page scrolls around it.
    const rootH: number | 'full' = props.fixedH ?? 'full'
    return ui.col({ w: 'full', h: rootH, pad: 10, gap: 8, fill: 'bg-base', clip: true }, [
      header,
      tabs,
      onSettings ? null : controls,
      onSettings ? null : noticesRow(),
      body,
    ].filter(Boolean))
  })
}

// ── detail dialog ──────────────────────────────────────────────────────

function metaRow(label: string, value: Nd): Nd {
  return ui.row({ gap: 8, align: 'center', w: 'full' }, [
    ui.text(label, { size: 12, color: 'text-weaker', w: 88 }),
    value,
  ])
}

function lookupEntry(name: string): MarketEntry | undefined {
  const found = S.index?.plugins.find(x => x.name === name)
  if (found) return found
  if ((S.inventory?.extras ?? []).some(x => x.name === name)) {
    return { uncataloged: true, name, slug: name, type: 'plugin', category: [], latestVersion: null }
  }
  return undefined
}

function detailRender(G: G, view: ViewT, props: { data?: { name?: string } }): Nd {
  const name = props.data?.name ?? S.detailOf ?? ''
  const ver = `${G.changed.Version()}:${name}:${counters.inv}:${progressSig()}:${G.favStore.Version()}`
  return view.Memo(`detail-${name}`, ver, () => {
    // self-diagnosing surface: a throw inside the memo build becomes the
    // dialog's content instead of the host's opaque error card — the
    // message IS the bug report (host renders build closures later, so
    // the try must live inside the build, not around Memo)
    let e: MarketEntry | undefined
    try {
      e = lookupEntry(name)
    } catch { e = undefined }
    return detailBody(G, view, name, e)
  })
}

function detailBody(G: G, view: ViewT, name: string, e: MarketEntry | undefined): Nd {
  try {
    return detailBodyInner(G, view, name, e)
  } catch (x) {
    const msg = x instanceof Error ? `${x.message}\n${x.stack ?? ''}` : String(x)
    return ui.col({ w: 'full', gap: 0 }, [
      ui.dialogHeader({ title: 'render error' }),
      ui.text(msg, { size: 11, mono: true, selectable: true, maxLines: 30, pad: 16 }),
    ])
  }
}

function detailBodyInner(G: G, view: ViewT, name: string, e: MarketEntry | undefined): Nd {
  if (!e) {
      return ui.col({ pad: 4, gap: 10, w: 'full' }, [
        ui.dialogHeader({ title: name || t('market') }),
        ui.text(t('removedFrom'), { color: 'text-weak', pad: 16 }),
      ])
    }

    const vers = inv()
    const hs = halfState(e, vers)
    const p = S.progress[e.name]
    const busy = !!p && !p.done
    const fav = !!G.favStore.Get()[e.name]

    // actions row — primary install/update, reinstall when current, uninstall, fav
    const acts: Nd[] = []
    if (!e.uncataloged && canInstall(e)) {
      const sync = halvesToSync(e, hs)
      const held = !!e.pendingUpdate?.version
      if (sync.plugin || sync.skill || !hs.anyOn) {
        acts.push(ui.button({
          key: 'd-act',
          text: skillOnlyOf(e) ? t('installSkill') : hs.anyOn ? t('update') : installKindLabel(e),
          variant: 'primary', size: 'small',
          disabled: busy || held,
          loading: busy,
          help: held ? tf('heldReview', { v: e.pendingUpdate?.version ?? '' }) : undefined,
          onPress: view.Handler(() => installEntry(G, e)),
        }))
      } else {
        acts.push(ui.button({
          key: 'd-re', text: t('reinstall'), size: 'small', disabled: busy,
          onPress: view.Handler(() => installEntry(G, e)),
        }))
      }
    }
    if (hs.anyOn || e.uncataloged) {
      acts.push(ui.button({
        key: 'd-un', text: t('uninstall'), size: 'small', variant: 'danger', disabled: busy,
        onPress: view.Handler(() => { void uninstallEntry(G, e) }),
      }))
    }
    acts.push(ui.button({
      key: 'd-fav', text: fav ? '★' : '☆', size: 'small', variant: 'ghost', help: t('favorites'),
      onPress: view.Handler(() => {
        const cur = { ...G.favStore.Get() }
        if (fav) delete cur[e.name]; else cur[e.name] = true
        G.favStore.Set(cur)
        G.changed.Fire()
      }),
    }))

    // management state — foreign/external skill halves say so here, not at
    // uninstall time (the dead-end the user hit: a button that cannot succeed)
    const manageNote = (() => {
      if (!hs.skillOn) return null
      const inv2 = S.inventory
      const cands = skillDirCandidates(e.name)
      if (cands.some(c => (inv2?.foreignSkills ?? []).includes(c)))
        return ui.row({ key: 'd-foreign', gap: 6, align: 'center', w: 'full' }, [
          ui.icon('info', { size: 12, color: 'text-weaker' }),
          ui.text(t('notManagedSkill'), { size: 11, color: 'text-weak' }),
        ])
      if (cands.some(c => (inv2?.externalSkills ?? []).includes(c)))
        return ui.row({ key: 'd-external', gap: 6, align: 'center', w: 'full' }, [
          ui.icon('info', { size: 12, color: 'text-weaker' }),
          ui.text(t('externalSkillNote'), { size: 11, color: 'text-weak' }),
        ])
      return null
    })()

    const sections: Nd[] = []

    // warnings first — they shape the install decision
    if (e.deprecated) {
      sections.push(ui.row({ key: 'w-dep', gap: 6, align: 'center', fill: 'status-warning-bg', pad: 8, radius: 6, w: 'full' }, [
        ui.icon('warning', { size: 14, color: 'status-warning' }),
        ui.text(e.replacement ? tf('replacedBy', { name: e.replacement }) : (e.deprecatedMessage ?? t('deprecated')), { size: 12, grow: 1, maxLines: 3 }),
      ]))
    }
    if (e.pendingUpdate?.version) {
      sections.push(ui.row({ key: 'w-held', gap: 6, align: 'center', fill: 'status-warning-bg', pad: 8, radius: 6, w: 'full' }, [
        ui.icon('warning', { size: 14, color: 'status-warning' }),
        ui.col({ gap: 2, grow: 1 }, [
          ui.text(tf('heldReview', { v: e.pendingUpdate.version }), { size: 12 }),
          e.pendingUpdate.reason ? ui.text(`${t('heldReason')}: ${e.pendingUpdate.reason}`, { size: 11, color: 'text-weak', maxLines: 3 }) : null,
        ].filter(Boolean)),
      ]))
    }
    if (e.nameCollision) {
      sections.push(ui.row({ key: 'w-nc', gap: 6, align: 'center', fill: 'status-warning-bg', pad: 8, radius: 6, w: 'full' }, [
        ui.icon('warning', { size: 14, color: 'status-warning' }),
        ui.text(t('nameCollision'), { size: 12, grow: 1, maxLines: 4 }),
      ]))
    }
    if (skillOnlyOf(e)) {
      sections.push(ui.text(t('skillOnly'), { key: 'w-so', size: 12, color: 'text-weak', maxLines: 3 }))
    }

    const desc = descOf(e)
    if (desc) sections.push(ui.text(desc, { key: 'd-desc', size: 13, maxLines: 8, selectable: true }))

    // verification block — verdict in mandated words; findings collapse by default
    const vrows: Nd[] = [
      ui.row({ key: 'v-line', gap: 6, align: 'center', wrap: true }, [
        verifyBadge(e),
        e.verification?.verifiedAt ? ui.text(e.verification.verifiedAt.slice(0, 10), { size: 11, color: 'text-weaker' }) : null,
        e.verification?.level ? ui.text(`${t('verifyLevel')}: ${e.verification.level}`, { size: 11, color: 'text-weaker' }) : null,
      ].filter(Boolean)),
    ]
    if (e.capabilities && e.capabilities.scannedAt !== null && !e.capabilities.findings.length && !e.capabilities.redFlags.length) {
      vrows.push(ui.text(t('scannedClean'), { size: 11, color: 'text-weak' }))
    }
    if (!e.capabilities || e.capabilities.scannedAt === null) {
      vrows.push(ui.text(t('notSafe'), { size: 11, color: 'text-weak' }))
    }
    if (e.capabilities?.redFlags.length) {
      vrows.push(ui.collapsible({
        key: 'v-rf', title: `${t('redFlags')} (${e.capabilities.redFlags.length})`, open: false, size: 'small', ghost: true,
      }, [ui.col({ gap: 3, pt: 4 }, e.capabilities.redFlags.slice(0, 20).map(f =>
        ui.text(`• ${f}`, { size: 11, color: 'status-danger', maxLines: 2 })))]))
    }
    if (e.capabilities?.findings.length) {
      vrows.push(ui.collapsible({
        key: 'v-f', title: `${t('findings')} (${e.capabilities.findings.length})`, open: false, size: 'small', ghost: true,
      }, [ui.col({ gap: 3, pt: 4 }, e.capabilities.findings.slice(0, 20).map(f =>
        ui.text(`• ${f}`, { size: 11, color: 'text-weak', maxLines: 2 })))]))
    }
    sections.push(ui.col({ key: 'v-sec', gap: 5, fill: 'surface-1', pad: 10, radius: 8, w: 'full' }, vrows))

    // meta rows
    const zh = t('add') !== 'add'
    const meta: Nd[] = []
    if (e.latestVersion) meta.push(metaRow(zh ? '版本' : 'version', ui.text(e.latestVersion, { size: 12, mono: true, selectable: true })))
    if (e.category.length) meta.push(metaRow(t('cat'), ui.text(e.category.map(c => catLabel(c)).join(' · '), { size: 12, maxLines: 2 })))
    if (e.license) meta.push(metaRow('license', ui.text(e.license, { size: 12 })))
    if (e.compat?.engines) meta.push(metaRow(t('compat'), ui.text(e.compat.engines, { size: 12, mono: true })))
    const m = e.metrics
    if (m && (m.stars != null || m.npmDownloads30d != null)) {
      meta.push(metaRow('★ / ↓', ui.text(`${fmtN(m.stars)} · ${fmtN(m.npmDownloads30d)}/30d`, { size: 12, tabular: true })))
    }
    if (e.publishedAt) meta.push(metaRow(zh ? '发布' : 'published', ui.text(e.publishedAt.slice(0, 10), { size: 12 })))
    if (hs.anyOn) {
      meta.push(metaRow(t('installed'), ui.text(hs.ver ?? '?', { size: 12, mono: true })))
      // install-time evidence: the ledger keys plugin halves by name, skill
      // manifests by `__skill_<id>` — whichever half the market installed
      // first carries the honest firstAt. lastAt earns its own row only
      // when it diverges (an update happened on a later day).
      const times = S.inventory?.installTimes ?? {}
      const it = times[e.name]
        ?? skillDirCandidates(e.name).map(c => times[`__skill_${c}`]).find(Boolean)
      if (it?.firstAt) meta.push(metaRow(t('installedAt'), ui.text(it.firstAt.slice(0, 10), { size: 12 })))
      if (it?.lastAt && it.lastAt.slice(0, 10) !== it.firstAt?.slice(0, 10))
        meta.push(metaRow(t('lastUpdated'), ui.text(it.lastAt.slice(0, 10), { size: 12 })))
    }
    if (meta.length) sections.push(ui.col({ key: 'meta', gap: 5, w: 'full' }, meta))

    // links out
    const links: Nd[] = []
    const site = e.uncataloged ? null : siteDetailUrl(e, resolveIndexUrl(null, G.devSrcStore.Get()))
    if (site) links.push(ui.button({
      key: 'l-site', text: t('viewOnSite'), size: 'small', variant: 'ghost', icon: 'globe',
      onPress: view.Handler(() => G.System.OpenExternal(site)),
    }))
    if (e.source?.repo && /^[\w.-]+\/[\w.-]+$/.test(e.source.repo)) {
      links.push(ui.button({
        key: 'l-gh', text: e.source.repo, size: 'small', variant: 'ghost', icon: 'github',
        onPress: view.Handler(() => G.System.OpenExternal(`https://github.com/${e.source!.repo}`)),
      }))
    }
    if (e.verification?.runUrl && /^https:\/\//.test(e.verification.runUrl)) {
      links.push(ui.button({
        key: 'l-run', text: t('verifyRun'), size: 'small', variant: 'ghost', icon: 'link',
        onPress: view.Handler(() => G.System.OpenExternal(e.verification!.runUrl!)),
      }))
    }
    if (links.length) sections.push(ui.row({ key: 'links', gap: 4, wrap: true }, links))

    // dev version picker — explicit opt-in from settings
    if (G.devPickStore.Get() && !e.uncataloged && e.latestVersion) {
      sections.push(ui.button({
        key: 'd-vpick', text: t('devVerPick'), size: 'small', variant: 'ghost', icon: 'flask',
        onPress: view.Handler(async () => {
          try {
            const list = (await G.dl.rpc<{ versions?: { ver: string; at: string }[] }>('pkgVersions', { name: e.name }))?.versions
            if (!Array.isArray(list) || !list.length) return
            const picked = await G.Dialog.SelectAsync({
              title: `${e.name} — ${t('devVerPick')}`,
              options: list.slice(0, 40).map(x => ({ value: x.ver, label: `${x.ver} — ${x.at.slice(0, 10)}` })),
            })
            if (picked) installEntry(G, e, picked)
          } catch (x) {
            G.Toast.Error(t('devVerPick'), x instanceof Error ? x.message : String(x))
          }
        }),
      }))
    }

    if (p) {
      const pr = progressRow(G, e.name, p)
      if (pr) sections.push(pr)
    }

    return ui.col({ w: 'full', h: 'full', gap: 0 }, [
      ui.dialogHeader({ title: e.name }),
      ui.col({ w: 'full', pad: 16, gap: 12, scrollY: true, shrink: true, minH: 0, grow: 1 }, [
        ui.row({ key: 'd-top', gap: 6, align: 'center', wrap: true }, acts.filter(Boolean)),
        manageNote,
        ...sections,
      ]),
    ])
}

// ── settings page ──────────────────────────────────────────────────────

let devlogLines: string[] = []

interface SnapMeta { id: string; at: string; op: string; name: string; skill?: { id: string; existed: boolean; backedUp: boolean; bytes: number } }
let snapList: SnapMeta[] = []

interface PresetMeta { name: string; at: string; plugins: unknown[]; skills: string[] }
let presetList: PresetMeta[] = []

function loadPresets(G: G): void {
  task.spawn(async () => {
    try {
      const res = await G.dl.rpc<{ presets?: PresetMeta[] }>('presets')
      presetList = Array.isArray(res?.presets) ? res.presets : []
    } catch { presetList = [] }
    G.changed.Fire()
  })
}

function loadSnapshots(G: G): void {
  task.spawn(async () => {
    try {
      const res = await G.dl.rpc<{ snapshots?: SnapMeta[] }>('snapshots')
      snapList = Array.isArray(res?.snapshots) ? res.snapshots : []
    } catch { snapList = [] }
    G.changed.Fire()
  })
}

function loadDevlog(G: G): void {
  task.spawn(async () => {
    try {
      const text = await G.dl.rpc<string>('readDevlog')
      devlogLines = String(text ?? '').split('\n').filter(Boolean).slice(-100)
    } catch { devlogLines = [] }
    G.changed.Fire()
  })
}

function settingsRender(G: G, view: ViewT): Nd {
  const ver = `${G.changed.Version()}:${G.langStore.Version()}:${G.devlogStore.Version()}:${G.devSrcStore.Version()}:${G.devPickStore.Version()}`
  return view.Memo('settings', ver, () => {
    const rows: Nd[] = []

    rows.push(ui.settingsRow({
      id: 'market-lang', title: t('lang'),
    }, ui.select({
      key: 's-lang', value: G.langStore.Get(),
      options: [
        { value: 'auto', label: t('langAuto') },
        { value: 'zh', label: t('langZh') },
        { value: 'en', label: t('langEn') },
      ],
      onChange: view.Handler((ev: { value?: string }) => { G.langStore.Set(String(ev?.value ?? 'auto')) }),
    })))

    rows.push(ui.settingsRow({
      id: 'market-skillsrc', title: t('skill'),
      description: t('skillsSourceDesc'),
    }, ui.switch({
      key: 's-skill', checked: S.skillSourceOn === true, disabled: S.skillSourceOn === null,
      onChange: view.Handler((ev: { checked?: boolean }) => {
        const on = !!ev?.checked
        task.spawn(async () => {
          try {
            await G.dl.rpc('skillSource', { enable: on })
            S.skillSourceOn = on
          } catch (x) {
            G.Toast.Error(t('skill'), `${x instanceof Error ? x.message : String(x)} — ${t('retry')}`)
          }
          G.changed.Fire()
        })
      }),
    })))

    rows.push(ui.settingsRow({
      id: 'market-refresh', title: t('refreshData'),
      description: S.index ? `${S.index.plugins.length} · ${indexAge(S.index)}` : undefined,
    }, ui.button({
      key: 's-refresh', text: t('refreshData').split('（')[0].split(' (')[0], size: 'small',
      onPress: view.Handler(() => refreshData(G)),
    })))

    rows.push(ui.settingsRow({
      id: 'market-devlog', title: t('devlogLabel'), description: t('devlogDesc'),
    }, ui.row({ gap: 6, align: 'center' }, [
      ui.switch({
        key: 's-devlog', checked: G.devlogStore.Get(),
        onChange: view.Handler((ev: { checked?: boolean }) => {
          const on = !!ev?.checked
          G.devlogStore.Set(on)
          S.devlogOn = on
          void G.dl.rpc('setDevlog', { on }).catch(() => {})
          G.changed.Fire()
        }),
      }),
      ui.button({
        key: 's-viewlog', text: t('viewLogs'), size: 'small', variant: 'ghost',
        onPress: view.Handler(() => { loadDevlog(G); G.Dialog.Open('devlog') }),
      }),
    ])))

    rows.push(ui.settingsRow({
      id: 'market-rollback', title: t('rollbackOps'), description: t('rollbackOpsDesc'),
    }, ui.button({
      key: 's-rollback', text: t('viewOps'), size: 'small', variant: 'ghost',
      onPress: view.Handler(() => { loadSnapshots(G); G.Dialog.Open('snapshots') }),
    })))

    rows.push(ui.settingsRow({
      id: 'market-presets', title: t('presets'), description: t('presetsDesc'),
    }, ui.button({
      key: 's-presets', text: t('viewOps'), size: 'small', variant: 'ghost',
      onPress: view.Handler(() => { loadPresets(G); G.Dialog.Open('presets') }),
    })))

    rows.push(ui.settingsRow({
      id: 'market-backup', title: t('backupRestore'),
      description: t('backupDesc'),
    }, ui.row({ gap: 6, align: 'center' }, [
      ui.button({
        key: 's-exp', text: t('exportBackup'), size: 'small', variant: 'ghost',
        onPress: view.Handler(() => {
          G.System.CopyText(JSON.stringify({ favorites: G.favStore.Get() }, null, 1))
          G.Toast.Success(t('copied'))
        }),
      }),
      ui.button({
        key: 's-res', text: t('restore'), size: 'small', variant: 'ghost',
        onPress: view.Handler(async () => {
          const text = await G.Dialog.PromptAsync({ title: t('restore'), placeholder: t('pasteBackup') })
          if (!text) return
          try {
            const parsed = JSON.parse(text) as { favorites?: Record<string, true> }
            if (!parsed || typeof parsed !== 'object' || !parsed.favorites || typeof parsed.favorites !== 'object') throw new Error('bad shape')
            G.favStore.Set(Object.fromEntries(Object.entries(parsed.favorites).filter(([, v]) => v === true)) as Record<string, true>)
            G.Toast.Success(t('restored'))
          } catch {
            G.Toast.Error(t('restoreInvalid'), t('retry'))
          }
          G.changed.Fire()
        }),
      }),
    ])))

    rows.push(ui.settingsRow({
      id: 'market-devsrc', title: t('devSource'), description: t('devSourceDesc'),
    }, ui.switch({
      key: 's-devsrc', checked: G.devSrcStore.Get(),
      onChange: view.Handler((ev: { checked?: boolean }) => {
        G.devSrcStore.Set(!!ev?.checked)
        // the catalog url rides every index RPC — switching source must
        // force-refresh or the view keeps showing the old catalog's data
        task.spawn(async () => { await G.dl.pullIndex(true); G.changed.Fire() })
        G.changed.Fire()
      }),
    })))

    rows.push(ui.settingsRow({
      id: 'market-devpick', title: t('devVerPick'), description: t('devVerPickDesc'),
    }, ui.switch({
      key: 's-devpick', checked: G.devPickStore.Get(),
      onChange: view.Handler((ev: { checked?: boolean }) => { G.devPickStore.Set(!!ev?.checked); G.changed.Fire() }),
    })))

    return ui.col({ w: 'full', pad: 4, gap: 4 }, [
      ui.settingsList({}, rows),
    ])
  })
}

// ── snapshots (rollback) dialog ────────────────────────────────────────

function snapshotsRender(G: G, view: ViewT): Nd {
  return view.Memo('snapshots', `${G.changed.Version()}:${snapList.length}`, () => {
    const rows: Nd[] = []
    for (const m of snapList.slice(0, 30)) {
      const when = m.at.slice(0, 16).replace('T', ' ')
      rows.push(ui.row({ key: `snap-${m.id}`, gap: 8, align: 'center', w: 'full' }, [
        ui.col({ grow: 1, gap: 1 }, [
          ui.text(`${opVerb(m.op)} ${m.name}`, { size: 12, weight: 'medium' }),
          ui.text(when, { size: 10, color: 'text-weak' }),
        ]),
        ui.button({
          key: `rb-${m.id}`, text: t('rollbackThis'), size: 'small',
          onPress: view.Handler(() => {
            task.spawn(async () => {
              try {
                const r = await G.dl.rpc<{ status?: string; skillNote?: string }>('rollback', { id: m.id })
                if (r?.status === 'restored') {
                  G.Toast.Success(t('rollbackOps'), r.skillNote ? t('skillBackupMissing') : t('rolledBack'))
                  void G.dl.pullInventory()
                } else {
                  G.Toast.Error(t('rollbackOps'), tf('rollbackFailed', { err: r?.status ?? 'unknown' }))
                }
              } catch (x) {
                G.Toast.Error(t('rollbackOps'), tf('rollbackFailed', { err: x instanceof Error ? x.message : String(x) }))
              }
              loadSnapshots(G)
              G.changed.Fire()
            })
          }),
        }),
      ]))
    }
    return ui.col({ w: 'full', h: 'full', gap: 0 }, [
      ui.dialogHeader({ title: t('rollbackOps') }),
      ui.col({ pad: 12, gap: 6, grow: 1, shrink: true, minH: 0, scrollY: true }, [
        rows.length ? ui.col({ gap: 6, w: 'full' }, rows) : ui.text(t('noSnapshots'), { color: 'text-weak', size: 12 }),
      ]),
    ])
  })
}

// ── presets dialog ─────────────────────────────────────────────────────

function presetsRender(G: G, view: ViewT): Nd {
  return view.Memo('presets', `${G.changed.Version()}:${presetList.length}:${G.presetEd.Version()}`, () => {
    const rows: Nd[] = []
    for (const p of presetList.slice(0, 20)) {
      const when = p.at.slice(0, 16).replace('T', ' ')
      rows.push(ui.row({ key: `preset-${p.name}`, gap: 8, align: 'center', w: 'full' }, [
        ui.col({ grow: 1, gap: 1 }, [
          ui.text(p.name, { size: 12, weight: 'medium' }),
          ui.text(when, { size: 10, color: 'text-weak' }),
        ]),
        ui.button({
          key: `pa-${p.name}`, text: t('presetApply'), size: 'small',
          onPress: view.Handler(() => {
            task.spawn(async () => {
              try {
                const r = await G.dl.rpc<{ status?: string; missingSkills?: string[] }>('applyPreset', { name: p.name })
                if (r?.status === 'applied') {
                  G.Toast.Success(t('presets'), t('presetApplied'))
                  if (r.missingSkills?.length)
                    G.Toast.Error(t('presets'), tf('presetMissing', { names: r.missingSkills.join(', ') }))
                  void G.dl.pullInventory()
                } else {
                  G.Toast.Error(t('presets'), `${r?.status ?? 'unknown'} — ${t('retry')}`)
                }
              } catch (x) {
                G.Toast.Error(t('presets'), x instanceof Error ? x.message : String(x))
              }
              loadPresets(G)
              G.changed.Fire()
            })
          }),
        }),
        ui.button({
          key: `pd-${p.name}`, text: t('presetDel'), size: 'small', variant: 'ghost',
          onPress: view.Handler(() => {
            task.spawn(async () => {
              await G.dl.rpc('deletePreset', { name: p.name }).catch(() => {})
              G.Toast.Success(t('presets'), t('presetDeleted'))
              loadPresets(G)
              G.changed.Fire()
            })
          }),
        }),
      ]))
    }
    return ui.col({ w: 'full', h: 'full', gap: 0 }, [
      ui.dialogHeader({ title: t('presets') }),
      ui.row({ pad: 12, gap: 6, align: 'center' }, [
        ui.field({ key: 'preset-name', editor: G.presetEd, placeholder: t('presetNamePh'), grow: 1, size: 'small' }),
        ui.button({
          key: 'preset-save', text: t('presetSave'), size: 'small',
          onPress: view.Handler(() => {
            const name = G.presetEd.Text().trim()
            task.spawn(async () => {
              const r = await G.dl.rpc<{ status?: string }>('savePreset', { name }).catch(() => null)
              if (r?.status === 'saved') {
                G.Toast.Success(t('presets'), t('presetSaved'))
                G.presetEd.SetText('')
              } else {
                G.Toast.Error(t('presets'), t('presetInvalidName'))
              }
              loadPresets(G)
              G.changed.Fire()
            })
          }),
        }),
      ]),
      ui.col({ pad: 12, gap: 6, grow: 1, shrink: true, minH: 0, scrollY: true }, [
        rows.length ? ui.col({ gap: 6, w: 'full' }, rows) : ui.text(t('noPresets'), { color: 'text-weak', size: 12 }),
      ]),
    ])
  })
}

// ── devlog dialog ──────────────────────────────────────────────────────

function devlogRender(G: G, view: ViewT): Nd {
  return view.Memo('devlog', `${G.changed.Version()}:${devlogLines.length}`, () => {
    const lines = devlogLines
    return ui.col({ w: 'full', h: 'full', gap: 0 }, [
      ui.dialogHeader({ title: t('devlogLabel') }),
      ui.col({ pad: 12, gap: 8, grow: 1, shrink: true, minH: 0, scrollY: true, stickBottom: true }, [
        lines.length
          ? ui.text(lines.join('\n'), { size: 11, mono: true, selectable: true, maxLines: 400 })
          : ui.text(t('noLogs'), { color: 'text-weak', size: 12 }),
      ]),
      ui.row({ pad: 12, gap: 6, justify: 'end' }, [
        ui.button({
          key: 'dl-copy', text: t('exportLog'), size: 'small', variant: 'ghost',
          onPress: view.Handler(() => { G.System.CopyText(lines.join('\n')); G.Toast.Success(t('copied')) }),
        }),
        ui.button({
          key: 'dl-clear', text: t('clearLogs'), size: 'small', variant: 'ghost',
          onPress: view.Handler(() => {
            task.spawn(async () => {
              await G.dl.rpc('clearDevlog').catch(() => {})
              devlogLines = []
              G.changed.Fire()
            })
          }),
        }),
      ]),
    ])
  })
}

// ── wiring ─────────────────────────────────────────────────────────────

const plugin = require('@opencode/plugin') as { defineWindow: (setup: (ctx: never) => void) => unknown }

module.exports = plugin.defineWindow((ctx: {
  options?: Record<string, unknown>
  CreateSignal: () => Signal
  CreateEditor: (initial?: string) => EditorT
  GetService: (name: string) => never
  AddPanel: (spec: Record<string, unknown>) => unknown
  AddDialog: (spec: Record<string, unknown>) => unknown
  AddSettingsPage: (spec: Record<string, unknown>) => unknown
  AddCommand: (spec: Record<string, unknown>) => unknown
  AddWindow: (spec: Record<string, unknown>) => unknown
  AddSlot: (spec: Record<string, unknown>) => unknown
  AddTitlebarItem: (spec: Record<string, unknown>) => unknown
  Disposing: { Connect: (fn: () => void) => void }
}) => {
  const changed = ctx.CreateSignal()
  const Server = ctx.GetService('Server') as never as Parameters<typeof startDataLayer>[0]['Server'] & {
    Version: () => string | null
    OnEvent: (prefix: string, options?: { server?: string }) => { Connect: (fn: (ev: { type: string; data?: never }) => void) => void }
  }
  const Store = ctx.GetService('Store') as never as { Value: <T>(n: string, d: T) => StoreVal<T> }
  const Toast = ctx.GetService('Toast') as never as G['Toast']
  const Dialog = ctx.GetService('Dialog') as never as G['Dialog']
  const Layout = ctx.GetService('Layout') as never as G['Layout']
  const Windows = ctx.GetService('Windows') as never as { Open: (id: string) => void }
  const System = ctx.GetService('System') as never as G['System']
  const I18n = ctx.GetService('I18n') as never as G['I18n'] & { Changed: { Connect: (fn: () => void) => void } }

  const langStore = Store.Value('lang', 'auto')
  const favStore = Store.Value<Record<string, true>>('favorites', {})
  const devlogStore = Store.Value('devlog', false)
  const devSrcStore = Store.Value('dev-source', false)
  const devPickStore = Store.Value('dev-verpick', false)
  const sortStore = Store.Value<{ sort?: string; asc?: boolean }>('sort', {})

  const searchEd = ctx.CreateEditor('')
  const presetEd = ctx.CreateEditor('')

  // language: 'auto' follows the APP's interface language (the sandbox has
  // no navigator/process locale of its own — I18n.Locale is the real signal)
  const applyLang = () => {
    const mode = langStore.Get()
    const zh = mode === 'auto' ? /^zh/i.test(I18n.Locale()?.tag ?? '') : mode === 'zh'
    setLangMode(zh ? 'zh' : 'en')
    changed.Fire()
  }
  langStore.Changed.Connect(applyLang)
  I18n.Changed.Connect(applyLang)
  applyLang()

  // persisted sort prefs reseed the session state
  const savedSort = sortStore.Get()
  if (savedSort && typeof savedSort === 'object') {
    if (typeof savedSort.sort === 'string' && SORTS.some(([v]) => v === savedSort.sort)) S.sort = savedSort.sort
    if (typeof savedSort.asc === 'boolean') S.sortAsc = savedSort.asc
  }
  S.devlogOn = devlogStore.Get() === true

  const dl = startDataLayer({
    Server: Server as never,
    changed,
    indexUrl: () => resolveIndexUrl(null, devSrcStore.Get()),
    onIndexChanged: idx => {
      // the bilingual category dictionary rides the catalog — the client-side
      // catLabel table must track the data actually being displayed
      setCatDict(idx.categories)
    },
  })

  const G: G = {
    view: null as never, dl, changed, searchEd, presetEd, favStore, langStore, devlogStore, devSrcStore, devPickStore, sortStore,
    Toast, Dialog, Layout, Windows, System, I18n, Server,
  }
  g0 = G

  // progress completion toasts — failures must say what happened and what
  // next (AGENTS): the last progress line carries the server's own reason
  Server.OnEvent('rpc.opencode-market.progress', { server: 'local' }).Connect((ev: { type: string; data?: unknown }) => {
    const d = ev.data as { name?: string; done?: boolean; ok?: boolean; cancelled?: boolean } | undefined
    if (!d?.done || !d.name) return
    if (d.cancelled) return   // a cancel is the user's own act — no noise
    if (d.ok) {
      const e = S.index?.plugins.find(x => x.name === d.name)
      if (e) verifyAfterInstall(G, e)
    } else {
      const lines = S.progress[d.name]?.lines ?? []
      const why = lines[lines.length - 1] ?? ''
      Toast.Error(tf('installingN', { name: d.name }), why ? `${why} — ${t('retry')}` : t('retry'))
    }
    changed.Fire()
  })

  // persist sort choices as they change — Set no-ops on equality, so the
  // cheap compare is all the throttling this needs
  changed.Connect(() => {
    const cur = sortStore.Get()
    if (cur?.sort !== S.sort || cur?.asc !== S.sortAsc) sortStore.Set({ sort: S.sort, asc: S.sortAsc })
  })

  task.spawn(() => dl.boot())

  // the market is app-global, but panels are session-scoped — OpenPanel is a
  // silent no-op without a routed session (host: dispatch.rs early-returns).
  // The floating window is therefore the primary surface: it opens from
  // anywhere, including Home and the draft. The panel stays as the docked
  // in-session alternative; both render the same tree off the same state.
  const openMarket = () => Windows.Open('main')

  // update indicator in the host's own idiom: the titlebar pill is the one
  // dynamic chrome surface — show() re-runs on every signal the plugin
  // fires, and the data layer fires on each index/inventory landing. Hidden
  // while nothing is actionable (AGENTS: 常态安静); the host renders its
  // calm attention ring when it appears. Clicking is the user's explicit
  // ask, so it routes straight to the installed tab where updates live.
  ctx.AddTitlebarItem({
    id: 'updates',
    // app-global state belongs in the titlebar even in Side-Tabs layout —
    // a session-scoped footer pill would hide it exactly where the user
    // spends their time (contract 1.22 field; the plugin targets 1.22)
    alwaysInTitlebar: true,
    show: () => {
      const n = updatableCount()
      if (!n) return null
      // resting anatomy is icon-only (the label springs out on hover) —
      // the download-arrow default IS the update idiom, no icon override
      return { label: tf('updatesAvailable', { n }), title: `${t('market')} — ${tf('updatesAvailable', { n })}` }
    },
    run: () => {
      S.tab = 'installed'
      openMarket()
      changed.Fire()
    },
  })

  ctx.AddWindow({
    id: 'main',
    title: t('market'),
    width: 880,
    height: 640,
    minWidth: 480,
    minHeight: 360,
    render: (view: ViewT, props: { width?: number; height?: number }) => {
      G.view = view
      return panelRender(G, view, { width: props.width })
    },
  })

  // the one permanent, discoverable entry: a navigation row in the sidebar.
  // sidebar.section renders on every non-settings route (host: first_screen.rs)
  ctx.AddSlot({
    id: 'sidebar-entry',
    at: 'sidebar.section',
    render: (view: ViewT) => {
      G.view = view
      return view.Memo('market-nav', `${changed.Version()}:${langStore.Version()}`, () =>
        ui.col({ key: 'market-nav', w: 'full', px: 8, pb: 4 }, [
          ui.row({
            key: 'market-open', w: 'full', gap: 8, align: 'center', px: 8, py: 6, radius: 6,
            hover: 'surface-hover', help: t('openMarket'),
            onPress: view.Handler(openMarket),
          }, [
            ui.icon('extensions', { size: 15, color: 'text-weak' }),
            ui.text(t('market'), { size: 13, grow: 1, truncate: true }),
          ]),
        ])
      )
    },
  })

  ctx.AddPanel({
    id: 'main',
    title: t('market'),
    description: 'third-party market for opencode plugins and skills',
    icon: 'extensions',
    // the + menu / New tab launcher sorts ascending by this — host builtins
    // occupy 10..35 (review 10, browser 15, terminal 20, file 30, media 35).
    // 10 tied review at the TOP; the market is a destination you open once
    // in a while, not a daily tool — it belongs at the end of the list.
    order: 40,
    wide: true,
    render: (view: ViewT, props: { width?: number; compact?: boolean }) => {
      G.view = view
      return panelRender(G, view, props)
    },
  })

  ctx.AddDialog({
    id: 'detail',
    size: 'large',
    render: (view: ViewT, props: { data?: { name?: string } }) => {
      G.view = view
      return detailRender(G, view, props)
    },
    onDismiss: () => { S.detailOf = null },
  })

  ctx.AddDialog({
    id: 'devlog',
    size: 'large',
    render: (view: ViewT) => {
      G.view = view
      return devlogRender(G, view)
    },
  })

  ctx.AddDialog({
    id: 'snapshots',
    size: 'large',
    render: (view: ViewT) => {
      G.view = view
      return snapshotsRender(G, view)
    },
  })

  ctx.AddDialog({
    id: 'presets',
    size: 'large',
    render: (view: ViewT) => {
      G.view = view
      return presetsRender(G, view)
    },
  })

  // the settings-nav entry IS the market: users look for it there, and a
  // settings page is the one host surface they can reach from that nav.
  // It renders the same tree as the window — settings proper lives in the
  // market's own last tab, so nothing here is a dead-end form.
  ctx.AddSettingsPage({
    id: 'market',
    title: t('marketFull'),
    icon: 'extensions',
    render: (view: ViewT, props: { width?: number }) => {
      G.view = view
      return panelRender(G, view, { width: props.width ?? 680, fixedH: 560 })
    },
  })

  ctx.AddCommand({
    id: 'open',
    title: t('market'),
    description: t('openMarket'),
    keywords: 'market plugins skills install 市场 插件 技能',
    run: openMarket,
  })
})
