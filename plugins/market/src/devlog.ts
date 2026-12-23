/** Shared devlog gate — rpc handlers and the agent-tool registration log
 *  through the same user-controlled toggle (no silent writes when off).
 *  rpc's setDevlog flips this; both halves read it. */
import { marketLogPath, appendBounded } from './hostx.js'

// env opt-in covers the pre-toggle window: registration diagnostics happen
// at setup time, before any client can flip setDevlog — without this a
// broken registration is invisible in the field exactly when it matters
let on = (() => {
  try { return (globalThis as { process?: { env?: { OPENCODE_MARKET_DEVLOG?: string } } }).process?.env?.OPENCODE_MARKET_DEVLOG === '1' } catch { return false }
})()
export const setDevlogOn = (v: boolean) => { on = v }
export const devlog = (s: string) => {
  if (!on) return
  void marketLogPath().then(p => appendBounded(p, `${new Date().toLocaleString('sv-SE')} ${s}\n`)).catch(() => {})
}
