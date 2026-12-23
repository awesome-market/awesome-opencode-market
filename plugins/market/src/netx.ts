/**
 * Reachability-aware npm registry routing — the China-network answer.
 *
 * The problem: registry.npmjs.org is unreachable-or-awful for a large
 * share of Chinese users, and a GUI-launched opencode often has no shell
 * proxy env to inherit. Without routing, install simply fails for them.
 *
 * The design that does NOT trade security for reachability: registry
 * mirrors serve BYTE-IDENTICAL tarballs, so every integrity anchor in
 * the system (catalog-announced SRI, packument dist.integrity) is a
 * content hash — valid no matter which host served the bytes. Mirror
 * fallback therefore costs zero verification strength for catalog-
 * approved artifacts. What it cannot do: authenticate bytes for dev-
 * picked versions beyond the packument's own say-so — same as direct.
 *
 * Mechanics:
 *  - the user's own npm_config_registry ALWAYS wins — never overridden
 *  - default-route failure is learned per-process: once a direct fetch
 *    dies at the network level, subsequent lookups go straight to the
 *    mirror instead of paying the timeout every time
 *  - engagement is observable: callers surface `mirrorFallback` lines in
 *    progress output/logs — silent rerouting is how supply-chain incidents
 *    become invisible
 */

export const NPMJS = 'https://registry.npmjs.org'
export const NPM_MIRROR = 'https://registry.npmmirror.com'

/** null = unprobed; 'direct' = npmjs works; 'mirror' = direct died at the
 *  network level at least once this process */
let route: 'direct' | 'mirror' | null = null

/** test hook — the learned route is process-global, cases must reset it */
export function resetNpmRoute(): void { route = null }

/** the user's own registry override, if any (same env npm itself reads;
 *  restrictedEnv forwards it to spawned installs) */
export function userRegistry(): string | null {
  try {
    const r = process.env.npm_config_registry ?? process.env.NPM_CONFIG_REGISTRY
    // same validation catalog lookups always applied: https, or http on
    // loopback for dev — anything else never reached the fetch layer before
    // and must not start now that this module is the single answer
    if (typeof r === 'string' && (/^https:\/\/\S+$/.test(r) || /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/\S*)?$/.test(r)))
      return r.replace(/\/+$/, '')
  } catch { /* webview has no process */ }
  return null
}

/** which registry a lookup should use RIGHT NOW. User config is
 *  authoritative; the learned mirror verdict applies only to the default
 *  npmjs route. */
export function registryNow(): string {
  const u = userRegistry()
  if (u) return u
  return route === 'mirror' ? NPM_MIRROR : NPMJS
}

/** network-level failure? HTTP errors (even 5xx) mean the network works —
 *  only a fetch throw indicates unreachability worth routing around */
export function isNetworkFailure(x: unknown): boolean {
  // TypeError: fetch failed / terminated; also tolerate nodesystem errors
  // with the usual connection codes — anything but an HTTP answer
  if (x instanceof TypeError) return true
  const code = (x as { code?: unknown })?.code
  return typeof code === 'string' && /^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNABORTED|UND_ERR|CERT_)/.test(code)
}

/** learn from a direct-route network death — returns true if the caller
 *  should retry through the mirror */
export function learnDirectFailure(): boolean {
  if (userRegistry()) return false   // their registry, their problem — never reroute user config
  if (route !== 'mirror') route = 'mirror'
  return true
}

export function learnDirectSuccess(): void {
  if (route === null) route = 'direct'
}

/** probe once if unprobed — the install-spawn path uses this before
 *  deciding the child's registry env. Cheap: one small GET, 5s cap. */
export async function ensureNpmRoute(fetchFn: typeof fetch = fetch): Promise<'direct' | 'mirror'> {
  if (userRegistry()) return 'direct'   // user override: no mirror semantics apply
  if (route) return route
  try {
    await fetchFn(`${NPMJS}/`, { signal: AbortSignal.timeout(5_000) })
    route = 'direct'
  } catch {
    route = 'mirror'
  }
  return route
}

/** env overlay for spawned `opencode plugin add` — when the mirror route
 *  is active AND the user has no registry config of their own, the child
 *  must resolve through the mirror too or it reproduces the same failure
 *  we just routed around. Returns {} when nothing should change. */
export function registryEnvOverlay(): Record<string, string> {
  if (userRegistry()) return {}
  if (route !== 'mirror') return {}
  return { npm_config_registry: NPM_MIRROR, NPM_CONFIG_REGISTRY: NPM_MIRROR }
}
