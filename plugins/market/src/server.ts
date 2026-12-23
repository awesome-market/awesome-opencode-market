/**
 * Server entry — v2 module shape {id, setup}.
 * Provides identity + options, and registers the market's privileged RPC
 * surface (install/uninstall/skill writes/config edits) on hosts that
 * support server plugin RPC. The Psychoscript GUI calls it via
 * Server.RpcAsync; older hosts simply skip registration and keep the
 * server/tui entries working as before.
 */
import { registerMarketRpc, type RpcHostCtx } from './rpc.js'
import { registerAgentTools, type ToolHostCtx } from './tools-register.js'

export default {
  id: 'opencode-market',
  setup(ctx: RpcHostCtx & ToolHostCtx) {
    // ctx.options.indexUrl is the catalog endpoint override — resolved by the
    // RPC handlers via resolveIndexUrl() (options > env > devSource
    // toggle > published default)
    void registerMarketRpc(ctx).catch(() => {
      // registration failure must not take the server entry down — the
      // plugin still provides identity/options, and a GUI that finds no
      // RPC answers honestly instead of a missing plugin
    })
    // agent-tool surface (market_search/market_install//market_search command) —
    // same isolation discipline: a host without the tool/command domains
    // keeps every other surface working (design docs/AI-INSTALL-CHAIN.md)
    void registerAgentTools(ctx).catch(() => {})
  },
}
