/** Render smoke check: the generated detail page, parsed as a real DOM, shows
 *  the honest labels a user must see — structure-level verification is NOT
 *  dressed as 已实测可装可用, skill-only entries say what can't install, and a
 *  name collision warns about same-name npm bytes. jsdom parses the emitted
 *  HTML so the assertions run against rendered text, not template source. */
import { describe, it, expect } from 'vitest'
import { JSDOM } from 'jsdom'
import { detailPage } from '../pipeline/site/build.ts'
import type { PluginEntry } from '../src/schema.ts'

const entry = (over: Record<string, unknown> = {}): PluginEntry => ({
  name: 'browser-v2-repo', slug: 'hadi/opencode-browser-v2', aliases: [], type: 'plugin',
  discoveredVia: ['github-topic'],
  source: { kind: 'github', id: 'HadiAlizade77/opencode-browser-v2', repo: 'HadiAlizade77/opencode-browser-v2', version: 'a'.repeat(40) },
  description: { en: 'x', zh: 'x' }, category: [], license: null, deprecated: false,
  replacement: null, deprecatedMessage: null, createdAt: null, modifiedAt: null,
  maintainers: [], distTags: {}, firstSeenAt: 't', latestVersion: null, publishedAt: null,
  integrity: null,
  metrics: { stars: 1, npmDownloads30d: null, downloadsMonth: null, starsDelta30d: null, checkedAt: 't' },
  capabilities: { scannedAt: 't', findings: [], redFlags: [] },
  verification: { status: 'verified', level: 'structure', opencodeVersion: '2.2.5', verifiedAt: '2026-11-14T00:00:00Z' },
  compat: {}, approval: 'approved', contains: ['skill'],
  nameCollision: { npmName: 'opencode-browser-v2', npmRepo: 'barrenechea/opencode-browser', checkedAt: 't' },
  ...over,
} as PluginEntry)

const textOf = (html: string) => new JSDOM(html).window.document.body.textContent ?? ''

describe('detail page render — honest labels visible', () => {
  it('structure level does not render as fully verified; skill-only and collision notes show', () => {
    const html = detailPage(entry())
    const txt = textOf(html)
    // structure honesty — the AGENTS-mandated wording for full verification
    // must be absent in BOTH languages (zh copy lives in data-zh attributes —
    // the client-side language toggle swaps them into view)
    expect(txt).not.toContain('已实测可装可用')
    expect(html).not.toContain('已实测可装可用')
    expect(txt).toContain('structure')
    // skill-only — user learns the plugin half does not install here
    expect(txt).toContain('only the skill part installs here')
    expect(html).toContain('只能装技能部分')
    // name collision — user is warned off the same-name npm bytes
    expect(txt).toContain('a CLI install by name fetches those bytes, not this repo')
    expect(html).toContain('不是这个仓库')
  })

  it('a clean fully-verified plugin entry shows neither warning', () => {
    const clean = entry({
      type: 'plugin', contains: ['plugin'], latestVersion: '1.0.0',
      source: { kind: 'npm', id: 'p' },
      verification: { status: 'verified', level: 'load', opencodeVersion: '2.4.5', verifiedAt: 't' },
      nameCollision: undefined,
    })
    const html = detailPage(clean)
    const txt = textOf(html)
    expect(txt).toContain('verified')
    expect(html).toContain('已实测可装可用')
    expect(txt).not.toContain('only the skill part installs here')
    expect(html).not.toContain('同名包')
  })
})
