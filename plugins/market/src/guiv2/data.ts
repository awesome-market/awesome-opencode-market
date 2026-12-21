/**
 * GUI data layer — state, server-RPC client, event wiring.
 *
 * The Psychoscript sandbox cannot spawn processes, write config, or open
 * sockets of its own: every privileged or network operation rides the
 * server plugin's RPC surface (src/rpc.ts), always targeting the app's own
 * server (`server: 'local'`) — the market manages the local opencode
 * installation no matter which remote session the panel sits in.
 *
 * Rendering is pull-based: everything here is plain mutable module state,
 * render callbacks read it synchronously, and `changed.Fire()` asks the
 * host for a redraw. Memo versions decide what actually rebuilds.
 */
import type { MarketIndex, MarketEntry } from '../catalog.js'

// Psychoscript global — the host's frame-clock scheduler (no setTimeout in
// the sandbox). esbuild leaves free identifiers alone; the sandbox resolves
// them at runtime.
declare const task: {
  spawn: <A extends unknown[], R = unknown>(fn: (...args: A) => R, ...args: A) => unknown
  delay: <A extends unknown[], R = unknown>(seconds: number, fn: (...args: A) => R, ...args: A) => unknown
  wait: (seconds?: number) => Promise<number>
}

/** Minimal structural types for the host services this layer touches —
 *  the bundle compiles away from the host's own declarations, so keep
 *  these honest but permissive. */
export interface RpcResponse { ok: boolean; status: number; json?: unknown; text?: string; error?: string }
export interface ServerServiceLike {
  RpcAsync: (rpcId: string, method: string, input?: unknown, options?: { server?: string; timeout?: number }) => Promise<RpcResponse>
  OnEvent: (prefix: string, options?: { server?: string }) => { Connect: (fn: (ev: { type: string; data?: unknown }) => void) => void }
}
export interface SignalLike { Fire: () => void; Version: () => number }

/** One in-flight or finished install/update operation, fed by
 *  `rpc.opencode-market.progress` events. */
export interface ProgressInfo {
  lines: string[]
  done?: boolean
  ok?: boolean
  cancelled?: boolean
  /** settled operations linger briefly so the user sees the outcome —
   *  the timestamp of the last event; the card hides settled entries
   *  after SETTLE_MS */
  at: number
}
export const SETTLE_MS = 15_000

export interface Inventory {
  versions: Record<string, string>
  extras: { name: string; version: string }[]
  features: Record<string, Record<string, true> | undefined>
  /** skill ids in the market's own root but never installed by it — the
   *  normal uninstall refuses them; removal needs the explicit user-
   *  confirmed foreign flow. Older servers omit the field → treat as []. */
  foreignSkills?: string[]
  /** skill ids seen only in external roots (.claude/.agents) — active,
   *  but outside anything the market may touch. */
  externalSkills?: string[]
  /** firstAt = 初次安装（升级不刷新）；lastAt = 最近安装/更新。键：插件名或 `__skill_<id>`（技能半边）。 */
  installTimes?: Record<string, { firstAt?: string; lastAt?: string }>
  degraded?: boolean
}

export type IndexPhase =
  | { kind: 'booting' }          // RPC not proven reachable yet
  | { kind: 'loading' }          // RPC up, first catalog pull in flight
  | { kind: 'ready' }
  | { kind: 'error'; message: string }

/** The whole client-side state. Read in renders; mutated only through the
 *  functions below, each of which fires `changed` when what it wrote is
 *  user-visible. */
export interface MarketState {
  phase: IndexPhase
  index: MarketIndex | null
  outcome: string
  inventory: Inventory | null
  progress: Record<string, ProgressInfo>
  /** install half outcome badges that survive the settle window — a
   *  restart-needed install stays visible until the inventory catches up */
  tab: string
  cat: string
  sort: string
  sortAsc: boolean
  range: string
  /** entries whose detail dialog is open — keyed so the dialog render
   *  finds them without a lookup race */
  detailOf: string | null
  skillSourceOn: boolean | null
  devlogOn: boolean
  hostVersion: string | null
}

/** Render-cache invalidation counters — inventory content changes bump
 *  `inv`; list rows key their memo versions on it. */
export const counters = { inv: 0 }

export const S: MarketState = {
  phase: { kind: 'booting' },
  index: null,
  outcome: 'first',
  inventory: null,
  progress: {},
  tab: 'discover',
  cat: '',
  sort: 'downloads',
  sortAsc: false,
  range: 'all',
  detailOf: null,
  skillSourceOn: null,
  devlogOn: false,
  hostVersion: null,
}

export class RpcDown extends Error {
  constructor(message: string) { super(message); this.name = 'RpcDown' }
}

/** Normalize the RPC endpoint's answer: success unwraps `{output}`, failure
 *  bodies carry `{type, message}` — rpc.unavailable means the server plugin
 *  is still loading (or missing), which callers treat as retryable boot
 *  state rather than an error to show. */
export function unwrap(res: RpcResponse): unknown {
  const body = res.json as { output?: unknown; type?: string; message?: string; error?: string } | undefined
  if (body && typeof body === 'object' && 'output' in body) return body.output
  const msg = body?.message ?? body?.error ?? res.error ?? `status ${res.status}`
  if (body?.type === 'rpc.unavailable' || /rpc unavailable|unavailable/i.test(String(msg))) throw new RpcDown(String(msg))
  throw new Error(String(msg))
}

export function makeRpc(Server: ServerServiceLike) {
  return async function rpc<T = unknown>(method: string, input?: unknown, timeout = 60): Promise<T> {
    const res = await Server.RpcAsync('opencode-market', method, input ?? {}, { server: 'local', timeout })
    return unwrap(res) as T
  }
}
export type RpcFn = ReturnType<typeof makeRpc>

/** Boot + refresh driver. Owns all async sequencing so renders stay
 *  synchronous; every awaited step is forgiving — a failure writes a
 *  visible state, never an unhandled rejection. */
export function startDataLayer(opts: {
  Server: ServerServiceLike
  changed: SignalLike
  onIndexChanged?: (idx: MarketIndex) => void
  indexUrl?: () => string | undefined
}) {
  const { Server, changed } = opts
  const rpc = makeRpc(Server)
  let booted = false
  let retrying = false

  const fire = () => changed.Fire()

  async function pullIndex(force = false): Promise<void> {
    try {
      const url = opts.indexUrl?.()
      const idx = await rpc<MarketIndex>(force ? 'refreshIndex' : 'index', url ? { url } : {}, 90)
      if (idx && Array.isArray(idx.plugins)) {
        S.index = idx
        S.phase = { kind: 'ready' }
        S.outcome = String(await rpc<string>('indexOutcome').catch(() => 'first'))
        opts.onIndexChanged?.(idx)
      }
    } catch (x) {
      if (x instanceof RpcDown) throw x   // caller's retry loop owns this
      // catalog fetch failure with a snapshot already painted → stay on
      // the snapshot and say so; without one this IS the error state
      if (!S.index) S.phase = { kind: 'error', message: x instanceof Error ? x.message : String(x) }
      else S.outcome = 'stale'
    }
    fire()
  }

  async function pullInventory(): Promise<void> {
    try {
      const names = (S.index?.plugins ?? []).map(e => e.name)
      const inv = await rpc<Inventory>('installed', { names })
      if (inv && typeof inv === 'object' && inv.versions) { S.inventory = inv; counters.inv++ }
    } catch { /* inventory degrade is reported via degraded/absent — never fatal */ }
    fire()
  }

  async function pullSkillSource(): Promise<void> {
    try {
      const r = await rpc<{ enabled?: boolean }>('skillSource', {})
      S.skillSourceOn = r?.enabled === true
    } catch { /* unknown — row renders neutral */ }
    fire()
  }

  async function boot(): Promise<void> {
    if (booted) return
    booted = true
    // the server plugin activates asynchronously — the first calls commonly
    // land before registration. Retry quietly until it answers, listening
    // to plugin.updated for an early wake (nudged from main.ts).
    for (;;) {
      try {
        S.phase = S.index ? S.phase : { kind: 'loading' }
        fire()
        await pullIndex()
        await Promise.all([pullInventory(), pullSkillSource()])
        // align the host file-log toggle with the saved setting
        void rpc('setDevlog', { on: S.devlogOn }).catch(() => {})
        return
      } catch (x) {
        if (!(x instanceof RpcDown)) return   // non-boot errors already wrote their state
        await task.wait(1.5)
        if (!booted) return
      }
    }
  }

  /** plugin.updated nudge — if boot is still waiting on the RPC, try now
   *  instead of at the next backoff tick */
  function nudge(): void {
    if (!booted || S.phase.kind === 'ready' || retrying) return
    if (S.phase.kind === 'booting') return   // boot loop owns retries
  }

  // progress + catalog-push events from the server plugin
  Server.OnEvent('rpc.opencode-market', { server: 'local' }).Connect(ev => {
    if (ev.type === 'rpc.opencode-market.progress') {
      const d = ev.data as { name?: unknown; line?: unknown; done?: unknown; ok?: unknown; cancelled?: unknown } | undefined
      const name = typeof d?.name === 'string' ? d.name : ''
      if (!name) return
      const cur = S.progress[name] ?? { lines: [], at: 0 }
      const line = typeof d?.line === 'string' ? d.line : ''
      const lines = line ? [...cur.lines.slice(-30), line] : cur.lines
      const next: ProgressInfo = { lines, at: Date.now() }
      if (d?.done === true) { next.done = true; next.ok = d.ok === true; next.cancelled = d.cancelled === true }
      S.progress[name] = next
      if (next.done) {
        // an operation settled — installed state changed underneath;
        // refresh inventory (and drop the entry after the settle window)
        void pullInventory()
        task.delay(SETTLE_MS / 1000, () => {
          const p = S.progress[name]
          if (p?.done && Date.now() - p.at >= SETTLE_MS - 500) { delete S.progress[name]; fire() }
        })
      }
      fire()
      return
    }
    if (ev.type === 'rpc.opencode-market.index') {
      // background revalidation published a fresher catalog
      const idx = ev.data as MarketIndex | undefined
      if (idx && Array.isArray(idx.plugins)) {
        S.index = idx
        S.outcome = 'updated'
        opts.onIndexChanged?.(idx)
        fire()
      }
    }
  })

  return { rpc, boot, pullIndex, pullInventory, pullSkillSource, nudge }
}
export type DataLayer = ReturnType<typeof startDataLayer>
