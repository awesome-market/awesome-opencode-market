/** Language-mode signal — plain implementation for the Psychoscript GUI
 * bundle, where solid-js cannot run. Non-reactive: the GUI re-renders
 * explicitly via view signals, so reactivity here is unnecessary. */
export type LangMode = 'auto' | 'zh' | 'en'
let cur: LangMode = 'auto'
export const langMode = (): LangMode => cur
export const setLangMode = (m: LangMode) => { cur = m }
