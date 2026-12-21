/** Language-mode signal — solid implementation. The TUI host provides
 * solid-js (external) so `t()` reads inside components stay reactive; the
 * server bundle inlines solid-js and runs in plain Node where it works fine.
 * The Psychoscript GUI sandbox cannot even evaluate the solid-js module
 * (it calls `Symbol()`, which the engine restricts to the four well-known
 * symbols), so the gui build substitutes langsig-plain.ts for this file. */
import { createSignal } from 'solid-js'

export type LangMode = 'auto' | 'zh' | 'en'
export const [langMode, setLangMode] = createSignal<LangMode>('auto')
