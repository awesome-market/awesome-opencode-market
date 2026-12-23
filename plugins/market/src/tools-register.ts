/**
 * Registration wiring for the agent-tool surface (market_search /
 * market_install / /market_search). Runs inside the server entry's setup —
 * every registration is guarded and failure-isolated: a host missing the
 * tool/command domains (older versions, or runtime drift) must never take
 * the RPC surface or the server entry down with it.
 */
import { fetchIndexCached, resolveIndexUrl, type MarketIndex } from './catalog.js'
import { devlog } from './devlog.js'
import { createSearchTool } from './tools-search.js'
import { createInstallTool } from './tools-install.js'

/** structural type — the v2 {id, setup} promise context. Older hosts may
 *  lack any of these domains; runtime guards decide, not types. */
export interface ToolHostCtx {
  options?: { indexUrl?: unknown }
  tool?: { transform: (fn: (editor: { add: (def: unknown) => void }) => void) => Promise<unknown> }
  command?: { transform: (fn: (editor: { add: (def: unknown) => void }) => void) => Promise<unknown> }
  permission?: { assert: (input: { sessionID: string; action: string; resources: string[] }) => Promise<void> }
  session?: { prompt: (input: unknown) => Promise<unknown> }
}

const lg = (s: string) => devlog(`tools: ${s}`)

/** the /market_search prompt template — deterministic entry into the same
 *  search flow the tools describe. The user's typed text follows it. */
const FIND_TEMPLATE = `The user is looking for a plugin or skill in the awesome-opencode-market catalog. Use the market_search tool to find candidates (never answer from memory), present them with their trust notes verbatim, and offer to install the pick with the market_install tool following its two-phase confirmation. The user's request:
`

export async function registerAgentTools(ctx: ToolHostCtx): Promise<boolean> {
  if (!ctx.tool?.transform) { lg('tool domain absent — agent tools not registered (host too old?)'); return false }
  const loadIndex = (force = false) =>
    fetchIndexCached(resolveIndexUrl(ctx.options ?? null), force) as Promise<MarketIndex>
  const searchTool = createSearchTool({ loadIndex: () => loadIndex() })
  const installTool = createInstallTool({
    loadIndex,
    ...(ctx.permission?.assert ? { assertPermission: ctx.permission.assert.bind(ctx.permission) } : {}),
  })
  if (!ctx.permission?.assert) lg('permission domain absent — install confirmation falls back to the two-phase contract only')
  try {
    await ctx.tool.transform(editor => {
      editor.add(searchTool)
      editor.add(installTool)
    })
    lg('market_search + market_install registered')
  } catch (x) {
    lg(`tool registration FAILED: ${String(x).slice(0, 300)}`)
    return false
  }
  if (ctx.command?.transform && ctx.session?.prompt) {
    const prompt = ctx.session.prompt.bind(ctx.session)
    try {
      await ctx.command.transform(editor => {
        editor.add({
          name: 'market_search',
          description: 'find a plugin or skill in the awesome-opencode-market by describing what you need',
          execute: async (input: { sessionID: string; prompt: { text?: string }; delivery?: unknown }) => {
            await prompt({
              ...input.prompt,
              sessionID: input.sessionID,
              text: FIND_TEMPLATE + (input.prompt.text ?? ''),
              ...(input.delivery !== undefined ? { delivery: input.delivery } : {}),
            })
          },
        })
      })
      lg('/market_search registered')
    } catch (x) {
      lg(`command registration FAILED (tools still live): ${String(x).slice(0, 300)}`)
    }
  } else lg('command/session domain absent — /market_search not registered')
  return true
}
