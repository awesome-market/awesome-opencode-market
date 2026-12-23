/**
 * market_install — the agent-facing catalog-entry installer (design
 * docs/AI-INSTALL-CHAIN.md §6). Write action: user confirmation is enforced
 * twice over — the two-phase contract (plan preview until confirm:true)
 * AND the host-native permission prompt via ctx.permission.assert.
 *
 * Input is a CATALOG IDENTITY, never a spec: the install spec is derived
 * from catalog data through the pinning discipline. There is deliberately
 * no version parameter — installing anything but the approved version
 * would be unreviewed bytes.
 */
import { installPlan, type MarketEntry, type MarketIndex } from './catalog.js'
import { resolveEntry, pinnedSpecFor, pinPresent, candidateOf, trustOf } from './tools-shared.js'
import { runPluginInstall, runSkillInstall } from './tools-exec.js'
import { devlog } from './devlog.js'

export const INSTALL_DESCRIPTION = `Install a plugin or skill from the awesome-opencode-market catalog, by catalog entry name. The install spec is derived from catalog-reviewed pins — you cannot install arbitrary packages through this tool.

Input: the entry's full name (@scope/pkg for npm, owner/repo for github) or a bare name. Bare names with multiple matches return a candidate list — present the choices to the user, never guess.

Two-phase confirmation contract you MUST follow:
1. First call WITHOUT confirm — the tool returns an install plan (spec, trust state). Show the plan to the user and ask for explicit approval.
2. Only after the user clearly approves, call again WITH confirm: true to execute.
Never skip the plan step. Never install something the user has not seen.

After installing, relay the activationNote verbatim — it tells the user what happens next (restart, trust state).`

export interface InstallDeps {
  loadIndex: (force?: boolean) => Promise<MarketIndex | null>
  /** host-native permission prompt — production wires ctx.permission.assert;
   *  absent on older hosts, the two-phase contract still enforces consent */
  assertPermission?: (input: { sessionID: string; action: string; resources: string[] }) => Promise<void>
  /** execution seams — production leaves these unset (real spawn/fetch);
   *  tests inject outcomes so no child process ever spawns in a test run */
  execPlugin?: typeof runPluginInstall
  execSkill?: typeof runSkillInstall
}

const fmt = (obj: unknown) => JSON.stringify(obj, null, 1)

/** wire shape — one interface, everything optional but status. The union
 *  reality is documented in the design (installed/plan/ambiguous/rejected
 *  + partial); consumers discriminate on status, and a single shape keeps
 *  the type honest about what the host actually transports (untyped JSON). */
export interface InstallOutput {
  status: string
  reason?: string
  name?: string
  spec?: unknown
  query?: string
  candidates?: unknown[]
  hint?: string
  results?: Record<string, { ok: boolean; detail: string }>
  activationNote?: string
  instruction?: string
  parts?: unknown
  verifyStatus?: string
  redFlagCount?: number
  note?: string
}

function planView(e: MarketEntry): Record<string, unknown> {
  const trust = trustOf(e)
  const plan = installPlan(e)
  const spec = pinPresent(e) && plan.plugin ? safeSpec(e) : null
  return {
    name: e.name,
    spec,
    parts: { plugin: plan.plugin, skill: plan.skill },
    verifyStatus: trust.verifyStatus,
    redFlagCount: trust.redFlagCount,
    note: trust.notes.join('; '),
  }
}
function safeSpec(e: MarketEntry): string | null {
  try { return pinnedSpecFor(e) } catch { return null }
}

export function createInstallTool(deps: InstallDeps) {
  return {
    name: 'market_install',
    options: { codemode: false },
    description: INSTALL_DESCRIPTION,
    input: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Catalog entry name — full (@scope/pkg or owner/repo) or bare' },
        confirm: { type: 'boolean', description: 'true executes the install; absent/false returns the plan preview only' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    output: {
      type: 'object',
      properties: {
        status: { type: 'string' },
        reason: { type: 'string' },
        name: { type: 'string' },
        query: { type: 'string' },
        candidates: { type: 'array', items: { type: 'object' } },
        hint: { type: 'string' },
        results: { type: 'object' },
        activationNote: { type: 'string' },
        instruction: { type: 'string' },
      },
      required: ['status'],
    },
    execute: async (input: { name?: unknown; confirm?: unknown }, context?: { sessionID?: string; signal?: AbortSignal }): Promise<{ output: InstallOutput; content: string }> => {
      const name = typeof input.name === 'string' ? input.name.trim() : ''
      const reject = (reason: string, extra?: Record<string, unknown>) => {
        const out = { status: 'rejected', reason, ...extra }
        return { output: out, content: fmt(out) }
      }
      if (!name) return reject('empty name')

      let index: MarketIndex | null
      try {
        index = await deps.loadIndex()
      } catch (x) {
        return reject(`catalog unreachable: ${String(x).slice(0, 200)} — check the network and retry`)
      }
      const entries = index?.plugins ?? []
      if (!entries.length) return reject('catalog unavailable — retry shortly')

      const res = resolveEntry(entries, name)
      if (res.kind === 'miss') {
        return reject(`"${name}" is not in the catalog — use market_search to find entries by need or keywords`)
      }
      if (res.kind === 'ambiguous') {
        // never guess (design §6.2/§6.3) — every multi-hit surfaces as a
        // choice for the user; twins included (no authoritative linkage
        // data exists to auto-adjudicate on)
        const cands = res.matches.map(e => {
          const c = candidateOf(e)
          return { name: c.name, sourceKind: c.sourceKind, verifyStatus: c.verifyStatus, downloads30d: c.downloads30d, note: c.note }
        })
        const twinish = new Set(res.matches.map(e => e.name.split('/').pop())).size === 1
        const out = {
          status: 'ambiguous', query: name, candidates: cands,
          ...(twinish ? { hint: 'these entries share a name and may be the same project in npm and github distribution forms — or different works entirely; present both and let the user decide' } : {}),
        }
        return { output: out, content: fmt(out) }
      }

      const entry = res.entry
      if (entry.approval === 'pending') return reject(`"${entry.name}" is still under review — installing unreviewed bytes is not possible through this tool`)
      if (entry.deprecated) return reject(`"${entry.name}" is deprecated${entry.replacement ? ` — use ${entry.replacement} instead` : ''}`)
      const plan = installPlan(entry)
      if (!plan.plugin && !plan.skill) return reject(`"${entry.name}" has no installable payload`)
      if (!pinPresent(entry)) return reject(`"${entry.name}" carries no reviewed pin — floating bytes are never installed`)

      const view = planView(entry)
      if (input.confirm !== true) {
        const out = {
          status: 'plan', ...view,
          instruction: 'show this plan to the user and ask for explicit approval; call again with confirm: true only after they approve',
        }
        return { output: out, content: fmt(out) }
      }

      // phase two — host-native permission prompt on top of the contract
      if (deps.assertPermission && context?.sessionID) {
        // a rejection here ends the step by design — rethrow per the
        // permission domain's contract, don't dress it up as tool output
        await deps.assertPermission({
          sessionID: context.sessionID,
          action: 'market_install',
          resources: [String(view.spec ?? entry.name)],
        })
      }

      const signal = context?.signal
      devlog(`tools: install exec start ${entry.name} spec=${String(view.spec ?? '?')}`)
      const results: Record<string, { ok: boolean; detail: string }> = {}
      if (plan.plugin && view.spec) {
        results.plugin = await (deps.execPlugin ?? runPluginInstall)(entry, String(view.spec), () => deps.loadIndex(true), signal)
      }
      if (plan.skill) {
        // a plugin-half failure doesn't block the independent skill half —
        // but partial outcomes must be reported per half, never averaged
        // into a meaningless "failed" (design §6.7)
        try {
          results.skill = await (deps.execSkill ?? runSkillInstall)(entry, signal)
        } catch (x) {
          results.skill = { ok: false, detail: String(x).slice(0, 300) }
        }
      }
      const halves = Object.entries(results)
      devlog(`tools: install exec done ${entry.name} ` + halves.map(([h, r]) => `${h}:${r.ok ? 'ok' : r.detail.slice(0, 120)}`).join(' '))
      const okAll = halves.length > 0 && halves.every(([, r]) => r.ok)
      const okSome = halves.some(([, r]) => r.ok)
      const activation = okAll
        ? `${entry.name} installed. ${plan.plugin ? 'Restart opencode (or reload) for the plugin to activate. ' : ''}${plan.skill ? 'The skill is available in new sessions right away. ' : ''}Trust state: ${trustOf(entry).notes[0]}`
        : ''
      const out = {
        status: okAll ? 'installed' : okSome ? 'partial' : 'rejected',
        name: entry.name,
        spec: view.spec,
        results,
        ...(okAll ? { activationNote: activation } : {
          reason: halves.map(([half, r]) => `${half}: ${r.ok ? 'ok' : r.detail}`).join(' · '),
          instruction: 'report honestly which part succeeded and which failed, with the failure detail and the retry path — never a bare "install failed"',
        }),
      }
      return { output: out, content: fmt(out) }
    },
  }
}
