import { describe, it, expect } from 'vitest'
import { applyVerifyFailRules, terminalVerifyFail, VERIFY_FAIL_RULE_SINCE } from '../pipeline/verify/fail-rule.ts'
import { HARNESS_GEN } from '../pipeline/verify/verify.ts'
import { mergeEntries } from '../pipeline/publish/merge.ts'
import type { CatalogIndex, PluginEntry, RemovedEntry } from '../src/schema.ts'
import type { Packument } from '../pipeline/fetch/npm.ts'
import type { ScanResult } from '../pipeline/scan/scan.ts'

const NOW = '2026-12-10T00:00:00.000Z'
const SINCE = VERIFY_FAIL_RULE_SINCE
const AFTER = '2026-12-10T00:00:00.000Z'   // post-cutoff failure → rule applies
const BEFORE = '2026-12-01T00:00:00.000Z'  // pre-cutoff failure → grandfathered

const mkEntry = (name: string, over: Partial<PluginEntry> = {}): PluginEntry => ({
  name, slug: name.toLowerCase(), aliases: [], type: 'plugin', discoveredVia: ['npm-keyword'],
  source: { kind: 'npm', id: name, version: '2.0.0' }, description: { en: 'd' }, category: [],
  license: 'MIT', deprecated: false, replacement: null,
  deprecatedMessage: null, createdAt: '2020-01-01', modifiedAt: null, maintainers: ['a'], distTags: { latest: '2.0.0' },
  firstSeenAt: '2026-01-01', latestVersion: '2.0.0', publishedAt: '2026-01-01',
  metrics: { stars: null, npmDownloads30d: null, downloadsMonth: null, starsDelta30d: null, checkedAt: '2026-01-01' },
  capabilities: { scannedAt: 't', rulesetVersion: 'r', findings: ['sec:repo-mismatch:old'], redFlags: ['sec:repo-recreated'] },
  verification: { status: 'verified', level: 'load' }, compat: {},
  approval: 'approved',
  ...over,
})

const termFail = (over: Record<string, unknown> = {}) => ({
  status: 'failed' as const, level: 'install' as const, retries: 3,
  verifiedAt: AFTER, logExcerpt: 'npm ERR! code E404', ...over,
})

/** minimal Packument — fail-rule only reads the per-version maps */
const mkPk = (versions: Record<string, { main?: string | null; exports?: unknown; deprecated?: string | null }>): Packument => {
  const vs = Object.keys(versions)
  return {
    name: 'pkg', latest: vs[vs.length - 1] ?? null, latestPublishedAt: null,
    repositoryDir: null, distTags: { latest: vs[vs.length - 1] ?? '' },
    description: null, keywords: [],
    repository: null, homepage: null, bugs: null, license: null, readme: null,
    createdAt: null, modifiedAt: null, maintainers: [], versionCount: vs.length,
    tarballUrl: null, integrity: null, deprecated: false, deprecatedMessage: null,
    main: null, exports: null,
    integrityOf: Object.fromEntries(vs.map(v => [v, `sha512-${v}`])),
    tarballOf: Object.fromEntries(vs.map(v => [v, `https://registry/${v}.tgz`])),
    compatOf: Object.fromEntries(vs.map(v => [v, { engines: `node>=${v}` }])),
    publishedOf: Object.fromEntries(vs.map(v => [v, `2026-01-0${vs.indexOf(v) + 1}T00:00:00Z`])),
    manifestOf: Object.fromEntries(vs.map(v => [v, {
      main: versions[v]!.main ?? null, exports: versions[v]!.exports ?? null,
      deprecated: versions[v]!.deprecated ?? null,
    }])),
  } as Packument
}

const goodScan: ScanResult = {
  findings: [], redFlags: [], fileCount: 1,
  files: ['package/index.js'], pluginModule: true,
}
const mkDeps = (pk: Packument | null, scan = goodScan) => ({
  now: NOW, since: SINCE,
  fetchPackument: async () => ({ pk, status: pk ? 'ok' as const : 'not-found' as const }),
  fetchTarball: async () => Buffer.from('tgz'),
  scanTarball: async () => scan,
  log: () => {},
})

describe('terminalVerifyFail', () => {
  it('failed + retries exhausted → terminal', () => {
    expect(terminalVerifyFail(termFail())).toBe(true)
  })
  it('failed but retryable → not terminal', () => {
    expect(terminalVerifyFail(termFail({ retries: 2 }))).toBe(false)
    expect(terminalVerifyFail(termFail({ retries: undefined }))).toBe(false)
  })
  it('harness-error excerpt → not terminal (infra artifact)', () => {
    expect(terminalVerifyFail(termFail({ logExcerpt: 'harness error: runner died' }))).toBe(false)
  })
  it('egress-blocked excerpt → not terminal (sandbox policy, not package)', () => {
    expect(terminalVerifyFail(termFail({ logExcerpt: 'install failed: ECONNREFUSED registry' }))).toBe(false)
  })
  it('inaccessible-cwd install excerpt → not terminal (pre-gen5 harness artifact)', () => {
    expect(terminalVerifyFail(termFail({
      logExcerpt: "NpmInstallFailedError: unknown git error\nfatal: failed to stat '/home/runner/work/repo': Permission denied",
    }))).toBe(false)
  })
  it('any harness-amnesty failure defers enforcement to the fresh measurement', () => {
    expect(terminalVerifyFail(termFail({ level: 'render', harnessGen: HARNESS_GEN - 2 }))).toBe(false)
    expect(terminalVerifyFail(termFail({ level: 'render', harnessGen: HARNESS_GEN }))).toBe(true)
  })
  it('non-failed statuses → not terminal', () => {
    expect(terminalVerifyFail({ status: 'verified' })).toBe(false)
    expect(terminalVerifyFail({ status: 'unverified' })).toBe(false)
    expect(terminalVerifyFail(undefined)).toBe(false)
  })
})

describe('rule 1 — pending verify-fail → reject', () => {
  it('terminal-failed pending npm entry is tombstoned with version pin', async () => {
    const e = mkEntry('dead-pkg', { approval: 'pending', approvalReason: 'awaiting-review', verification: termFail() })
    const removed: RemovedEntry[] = []
    const res = await applyVerifyFailRules([e], removed, mkDeps(null))
    expect(res.plugins).toHaveLength(0)
    expect(res.rejected.get('dead-pkg')).toBe('verify-failed')
    expect(removed).toHaveLength(1)
    expect(removed[0]).toMatchObject({ name: 'dead-pkg', reason: 'filtered', verifyFailedVersion: '2.0.0' })
  })

  it('retryable failure stays pending (verify still owns the slot)', async () => {
    const e = mkEntry('retry-pkg', { approval: 'pending', verification: termFail({ retries: 1 }) })
    const res = await applyVerifyFailRules([e], [], mkDeps(null))
    expect(res.plugins).toHaveLength(1)
    expect(res.rejected.size).toBe(0)
  })

  it('pre-cutoff failure is grandfathered', async () => {
    const e = mkEntry('old-pkg', { approval: 'pending', verification: termFail({ verifiedAt: BEFORE }) })
    const res = await applyVerifyFailRules([e], [], mkDeps(null))
    expect(res.plugins).toHaveLength(1)
    expect(res.rejected.size).toBe(0)
  })

  it('inaccessible-cwd failure never tombstones a pending admission', async () => {
    const e = mkEntry('cwd-pkg', { approval: 'pending', verification: termFail({
      logExcerpt: "NpmInstallFailedError: unknown git error\nfatal: failed to stat '/home/runner/work/repo': Permission denied",
    }) })
    const removed: RemovedEntry[] = []
    const res = await applyVerifyFailRules([e], removed, mkDeps(null))
    expect(res.plugins).toHaveLength(1)
    expect(res.rejected.size).toBe(0)
    expect(removed).toHaveLength(0)
  })

  it('github-kind pending failure is left alone (no version pin available)', async () => {
    const e = mkEntry('gh-pkg', {
      approval: 'pending',
      source: { kind: 'github', id: 'o/r', version: 'abc123' },
      latestVersion: null, verification: termFail(),
    })
    const res = await applyVerifyFailRules([e], [], mkDeps(null))
    expect(res.plugins).toHaveLength(1)
    expect(res.rejected.size).toBe(0)
  })

  it('pending entry without latestVersion cannot pin the block — kept', async () => {
    const e = mkEntry('noversion', { approval: 'pending', latestVersion: null, verification: termFail() })
    const res = await applyVerifyFailRules([e], [], mkDeps(null))
    expect(res.plugins).toHaveLength(1)
  })
})

describe('rule 2 — displayed verify-fail → rollback to installable older version', () => {
  it('approved entry rolls back to closest predecessor and re-arms verify', async () => {
    const e = mkEntry('roll-pkg', { verification: termFail() })
    const pk = mkPk({
      '1.0.0': { main: 'index.js' },
      '1.5.0': { main: 'index.js' },
      '2.0.0': { main: 'index.js' },
    })
    const res = await applyVerifyFailRules([e], [], mkDeps(pk))
    expect(res.plugins).toHaveLength(1)
    const out = res.plugins[0]!
    expect(out.latestVersion).toBe('1.5.0')
    expect(out.source.version).toBe('1.5.0')
    expect(out.verification).toEqual({ status: 'unverified' })
    expect(out.failedVerifyVersions).toEqual(['2.0.0'])
    expect(out.integrity).toBe('sha512-1.5.0')
    expect(out.publishedAt).toBe('2026-01-02T00:00:00Z')
    expect(out.compat).toEqual({ engines: 'node>=1.5.0' })
    expect(out.contains).toEqual(['plugin'])
    expect(out.capabilities.pluginModule).toBe(true)
    expect(out.capabilities.scannedAt).toBe(NOW)
    // identity-level findings survive the slot rebuild; nothing else leaks
    expect(out.capabilities.findings).toEqual(['sec:repo-mismatch:old'])
    expect(out.capabilities.redFlags).toEqual(['sec:repo-recreated'])
    expect(res.rolledBack).toEqual(['roll-pkg@2.0.0→1.5.0'])
  })

  it('live pendingUpdate is preserved — condemned version leaves both slots', async () => {
    const pu = { version: '3.0.0-rc.1', capabilities: { scannedAt: 't', rulesetVersion: 'r', findings: [], redFlags: [] }, verification: { status: 'unverified' as const }, heldAt: 'h' }
    const e = mkEntry('hold-pkg', { verification: termFail(), pendingUpdate: pu })
    const pk = mkPk({ '1.0.0': { main: 'i.js' }, '2.0.0': { main: 'i.js' } })
    const res = await applyVerifyFailRules([e], [], mkDeps(pk))
    const out = res.plugins[0]!
    expect(out.latestVersion).toBe('1.0.0')
    expect(out.pendingUpdate?.version).toBe('3.0.0-rc.1')
    expect(out.failedVerifyVersions).toEqual(['2.0.0'])
  })

  it('no older version in packument → delist to pending (fail-closed)', async () => {
    const e = mkEntry('lonely-pkg', { verification: termFail(), pendingUpdate: { version: '9.9.9', capabilities: { scannedAt: 't', rulesetVersion: 'r', findings: [], redFlags: [] }, verification: { status: 'unverified' as const }, heldAt: 'h' } })
    const pk = mkPk({ '2.0.0': { main: 'i.js' } })
    const res = await applyVerifyFailRules([e], [], mkDeps(pk))
    const out = res.plugins[0]!
    expect(out.approval).toBe('pending')
    expect(out.approvalReason).toBe('verify-failed')
    expect(out.pendingUpdate).toBeUndefined() // pending never carries a hold
    expect(res.delisted).toEqual(['lonely-pkg@2.0.0'])
  })

  it('pre-cutoff displayed failure is grandfathered', async () => {
    const e = mkEntry('grand-pkg', { verification: termFail({ verifiedAt: BEFORE }) })
    const pk = mkPk({ '1.0.0': { main: 'i.js' }, '2.0.0': { main: 'i.js' } })
    const res = await applyVerifyFailRules([e], [], mkDeps(pk))
    expect(res.plugins[0]!.latestVersion).toBe('2.0.0')
    expect(res.rolledBack).toHaveLength(0)
  })

  it('legacy approval rolls back too', async () => {
    const e = mkEntry('legacy-pkg', { approval: 'legacy', verification: termFail() })
    const pk = mkPk({ '1.0.0': { main: 'i.js' }, '2.0.0': { main: 'i.js' } })
    const res = await applyVerifyFailRules([e], [], mkDeps(pk))
    expect(res.plugins[0]!.latestVersion).toBe('1.0.0')
    expect(res.plugins[0]!.approval).toBe('legacy')
  })

  it('unscannable predecessors are skipped — entry unchanged this run', async () => {
    const e = mkEntry('badtar-pkg', { verification: termFail() })
    const pk = mkPk({ '1.0.0': { main: 'i.js' }, '1.9.0': { main: 'i.js' }, '2.0.0': { main: 'i.js' } })
    // 1.9.0 is the closest predecessor; make its tarball unfetchable →
    // walk continues to 1.0.0 which scans fine
    const deps = {
      ...mkDeps(pk),
      fetchTarball: async (url: string) => {
        if (url.includes('1.9.0')) throw new Error('boom')
        return Buffer.from('tgz')
      },
    }
    const res = await applyVerifyFailRules([e], [], deps)
    expect(res.plugins[0]!.latestVersion).toBe('1.0.0')
    expect(res.rolledBack).toEqual(['badtar-pkg@2.0.0→1.0.0'])
  })

  it('shapeless predecessors yield nothing installable — entry unchanged', async () => {
    const e = mkEntry('shapeless-pkg', { verification: termFail() })
    // no main/exports, no SKILL.md → contains=[] → not a rollback candidate
    const pk = mkPk({ '1.0.0': {}, '2.0.0': { main: 'i.js' } })
    const res = await applyVerifyFailRules([e], [], mkDeps(pk, { ...goodScan, files: ['package/README.md'], pluginModule: false }))
    expect(res.plugins[0]!.latestVersion).toBe('2.0.0')
    expect(res.rolledBack).toHaveLength(0)
    expect(res.delisted).toHaveLength(0)
  })

  it('github-kind displayed failure delists (no version walk available)', async () => {
    const e = mkEntry('gh-listed', {
      source: { kind: 'github', id: 'o/r', version: 'abc' }, latestVersion: null, verification: termFail(),
    })
    const res = await applyVerifyFailRules([e], [], mkDeps(null))
    expect(res.plugins[0]!.approval).toBe('pending')
    expect(res.delisted).toEqual(['gh-listed@null'])
  })

  it('already-condemned version is not re-processed (idempotent)', async () => {
    const e = mkEntry('idem-pkg', { verification: termFail(), failedVerifyVersions: ['2.0.0'] })
    const res = await applyVerifyFailRules([e], [], mkDeps(mkPk({ '1.0.0': { main: 'i.js' }, '2.0.0': { main: 'i.js' } })))
    expect(res.plugins[0]!.latestVersion).toBe('2.0.0')
    expect(res.rolledBack).toHaveLength(0)
  })

  it('scan findings merge with carried identity signals on the rebuilt slot', async () => {
    const e = mkEntry('findings-pkg', { verification: termFail() })
    const pk = mkPk({ '1.0.0': { main: 'i.js' }, '2.0.0': { main: 'i.js' } })
    // real ScanResult keeps redFlags ⊆ findings (high-severity subset)
    const hi = { rule: 'network-exfil', severity: 'high' as const, file: 'package/net.js', detail: 'posts to evil.example' }
    const scan = {
      ...goodScan,
      findings: [
        { rule: 'suspicious-eval', severity: 'low' as const, file: 'package/index.js', detail: 'eval()' },
        hi,
      ],
      redFlags: [hi],
    }
    const res = await applyVerifyFailRules([e], [], mkDeps(pk, scan))
    const out = res.plugins[0]!
    expect(out.capabilities.findings).toEqual(['suspicious-eval:package/index.js', 'network-exfil:package/net.js', 'sec:repo-mismatch:old'])
    expect(out.capabilities.redFlags).toEqual(['network-exfil:package/net.js', 'sec:repo-recreated'])
  })

  it('deprecated predecessor carries its own deprecation state + replacement hint', async () => {
    const e = mkEntry('dep-pkg', { verification: termFail() })
    const pk = mkPk({
      '1.0.0': { main: 'i.js', deprecated: 'use @scope/new-pkg instead' },
      '2.0.0': { main: 'i.js' },
    })
    const res = await applyVerifyFailRules([e], [], mkDeps(pk))
    const out = res.plugins[0]!
    expect(out.latestVersion).toBe('1.0.0')
    expect(out.deprecated).toBe(true)
    expect(out.deprecatedMessage).toBe('use @scope/new-pkg instead')
    expect(out.replacement).toBe('@scope/new-pkg')
  })

  it('deprecated message without a parseable replacement → replacement null', async () => {
    const e = mkEntry('dep2-pkg', { verification: termFail() })
    const pk = mkPk({
      '1.0.0': { main: 'i.js', deprecated: 'this version is broken, do not use' },
      '2.0.0': { main: 'i.js' },
    })
    const res = await applyVerifyFailRules([e], [], mkDeps(pk))
    expect(res.plugins[0]!.replacement).toBeNull()
  })

  it('packument fetch failure defers the entry to next run', async () => {
    const e = mkEntry('flaky-pkg', { verification: termFail() })
    const res = await applyVerifyFailRules([e], [], mkDeps(null))
    expect(res.plugins[0]!.latestVersion).toBe('2.0.0')
    expect(res.rolledBack).toHaveLength(0)
    expect(res.delisted).toHaveLength(0)
  })
})

describe('rule 2 — uncovered edge paths', () => {
  it('github-kind approved terminal fail → delisted (no version walk exists)', async () => {
    const e = mkEntry('o/repo', {
      source: { kind: 'github', id: 'o/repo', repo: 'o/repo', version: 'a'.repeat(40) },
      verification: termFail(),
    })
    const res = await applyVerifyFailRules([e], [], mkDeps(null))
    const out = res.plugins[0]!
    expect(out.approval).toBe('pending')
    expect(out.approvalReason).toBe('verify-failed')
    expect(out.pendingUpdate).toBeUndefined()
    expect(res.delisted).toEqual(['o/repo@2.0.0'])
  })

  it('deprecated rollback candidate extracts the replacement name', async () => {
    const e = mkEntry('depr-pkg', { verification: termFail() })
    const pk = mkPk({
      '1.0.0': { main: 'i.js', deprecated: 'use @other/pkg instead' },
      '2.0.0': { main: 'i.js' },
    })
    const res = await applyVerifyFailRules([e], [], mkDeps(pk))
    const out = res.plugins[0]!
    expect(out.latestVersion).toBe('1.0.0')
    expect(out.deprecated).toBe(true)
    expect(out.replacement).toBe('@other/pkg')
  })

  it('scanTarball throwing on the closest candidate walks deeper', async () => {
    const e = mkEntry('scanboom-pkg', { verification: termFail() })
    const pk = mkPk({ '1.0.0': { main: 'i.js' }, '1.9.0': { main: 'i.js' }, '2.0.0': { main: 'i.js' } })
    const deps = {
      ...mkDeps(pk),
      scanTarball: async (buf: Buffer) => {
        void buf
        calls++
        if (calls === 1) throw new Error('scan exploded')
        return goodScan
      },
    }
    let calls = 0
    const res = await applyVerifyFailRules([e], [], deps)
    expect(res.plugins[0]!.latestVersion).toBe('1.0.0')
    expect(res.rolledBack).toEqual(['scanboom-pkg@2.0.0→1.0.0'])
  })

  it('rollback cap overflow defers the entry to the next run untouched', async () => {
    const entries = Array.from({ length: 30 }, (_, i) =>
      mkEntry(`cap-pkg-${i}`, { verification: termFail() }))
    const pk = mkPk({ '1.0.0': { main: 'i.js' }, '2.0.0': { main: 'i.js' } })
    const res = await applyVerifyFailRules(entries, [], { ...mkDeps(pk), rollbackCap: 3 })
    expect(res.rolledBack).toHaveLength(3)
    // overflow entries keep their failed slot — not rolled back, not delisted
    const untouched = res.plugins.filter(p => p.latestVersion === '2.0.0')
    expect(untouched.length).toBe(27)
  })
})

describe('failedVerifyVersions merge carry', () => {
  it('mergeEntries carries the blacklist from prev when the fresh entry lacks it', () => {
    const prev = mkEntry('carry-pkg', { failedVerifyVersions: ['2.0.0'] })
    const fresh = mkEntry('carry-pkg')
    const out = mergeEntries([fresh], mkIndexOf([prev]), '2.3.1', 'r', NOW)
    expect(out[0]!.failedVerifyVersions).toEqual(['2.0.0'])
  })
})

const mkIndexOf = (plugins: PluginEntry[]): CatalogIndex => ({
  version: '1', generatedAt: 't', categories: {}, plugins, removed: [],
})
