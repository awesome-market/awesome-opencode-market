/** hollow-verdict rejection — regression anchor: awesome-opencode-market#9215.
 *  @ocboom/opencode@0.5.0's re-review produced `concern: "skipped: 具体发现
 *  未提供"` — the judge never adjudicated (thin/capped material), yet the
 *  hollow verdict was ACCEPTED into the ledger and fossilized into terminal
 *  human debt wearing a security judgment's clothes, escaping every piece
 *  of blind-concern amnesty machinery (the vocabulary regex never matched
 *  the `skipped` shape). A hollow verdict is a review FAILURE and must flow
 *  through the retry/streak path instead: rejection at acceptance → the
 *  retry-with-thinking fallback gets one deeper shot → persistent failure
 *  streaks toward the honest tooling-error terminal. The legacy population
 *  re-queues bounded through the extended blind-concern amnesty. */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { ornithReview, HOLLOW_REASON_RE, blindConcernRetry, staleBlindConcern, BLIND_RETRY_CAP } from '../pipeline/ai/diagnose.ts'

const chat = (content: string) => new Response(JSON.stringify({ choices: [{ message: { content } }] }))
const withFetch = async (res: () => Response, fn: () => Promise<unknown>) => {
  const orig = globalThis.fetch
  globalThis.fetch = (async () => res()) as typeof fetch
  try { return await fn() } finally { globalThis.fetch = orig }
}
// minimal entry shape — ornithReview only reads name/version for the prompt
const held = { name: 'x/demo', version: '1.0.0', approval: 'approved' } as never

describe('verdict acceptance rejects non-adjudications', () => {
  beforeAll(() => { process.env.AI_MODEL = 'test/judge' })
  afterAll(() => { delete process.env.AI_MODEL })

  it('explicit insufficient verdict → rejected as non-adjudication', async () => {
    await expect(withFetch(
      () => chat('{"verdict":"insufficient","reason_zh":"材料缺失","reason_en":"material missing"}'),
      () => ornithReview(held, [{ id: 'm', text: 'x' }]))).rejects.toThrow('non-adjudication')
  })
  it('the #9215 shape — concern opening with skipped: → rejected', async () => {
    await expect(withFetch(
      () => chat('{"verdict":"concern","reason_zh":"skipped: 具体发现未提供","reason_en":"skipped: specific findings not provided"}'),
      () => ornithReview(held, [{ id: 'm', text: 'x' }]))).rejects.toThrow('non-adjudication')
  })
  it('hollow PASS rejected too — the worse direction (auto-release of nothing-reviewed)', async () => {
    await expect(withFetch(
      () => chat('{"verdict":"pass","reason_zh":"无法审查，未见包内容","reason_en":"cannot review, no package content seen"}'),
      () => ornithReview(held, [{ id: 'm', text: 'x' }]))).rejects.toThrow('non-adjudication')
  })
  it('未能提取 opening (the second legacy shape) → rejected', async () => {
    await expect(withFetch(
      () => chat('{"verdict":"concern","reason_zh":"未能提取包内内容，仅凭元数据无法评估","reason_en":"extraction failed, metadata alone cannot assess"}'),
      () => ornithReview(held, [{ id: 'm', text: 'x' }]))).rejects.toThrow('non-adjudication')
  })
  it('either reason language triggers — English-only hollow opening rejected', async () => {
    await expect(withFetch(
      () => chat('{"verdict":"concern","reason_zh":"存疑","reason_en":"unable to review the actual package content"}'),
      () => ornithReview(held, [{ id: 'm', text: 'x' }]))).rejects.toThrow('non-adjudication')
  })
})

describe('healing path — hollow shallow output earns one deeper shot', () => {
  beforeAll(() => { process.env.AI_MODEL = 'test/judge' })
  afterAll(() => { delete process.env.AI_MODEL })

  const withFetchQ = async (responses: Response[], fn: () => Promise<unknown>) => {
    const orig = globalThis.fetch
    const calls: { body: Record<string, unknown> }[] = []
    globalThis.fetch = (async (_u: unknown, init?: { body?: string }) => {
      calls.push({ body: JSON.parse(init?.body ?? '{}') as Record<string, unknown> })
      return responses.shift() ?? new Response('', { status: 500 })
    }) as typeof fetch
    try { return { out: await fn(), calls } } finally { globalThis.fetch = orig }
  }

  it('non-thinking hollow → rejection triggers the thinking retry → real verdict accepted', async () => {
    // THE victim's healing path: triage runs shallow (enable_thinking off)
    // and shallow mode is where hollow outputs breed. The rejection is
    // indistinguishable from any degenerate output, so the existing retry
    // re-asks WITH the reasoning trace — exactly the deeper review the
    // #9215 second-pass demonstrated can adjudicate on the same material.
    const { out, calls } = await withFetchQ(
      [chat('{"verdict":"concern","reason_zh":"skipped: 具体发现未提供","reason_en":"skipped: findings not provided"}'),
       chat('{"verdict":"pass","reason_zh":"逐行预读证实为编译产物字符串字面量，无恶意行为","reason_en":"line-level evidence benign compiled output"}')],
      () => ornithReview(held, [{ id: 'm', text: 'x' }], { think: false }))
    expect((out as { verdict: string }).verdict).toBe('pass')
    expect(calls).toHaveLength(2)
    // first call shallow, retry carries no non-thinking kwarg
    expect((calls[0]!.body.chat_template_kwargs as Record<string, unknown>)?.enable_thinking).toBe(false)
    expect(calls[1]!.body.chat_template_kwargs).toBeUndefined()
  })

  it('persistent hollow through the thinking retry → propagates as judge failure', async () => {
    await expect(withFetchQ(
      [chat('{"verdict":"concern","reason_zh":"skipped: x","reason_en":"skipped: x"}'),
       chat('{"verdict":"insufficient","reason_zh":"材料缺失","reason_en":"material missing"}')],
      () => ornithReview(held, [{ id: 'm', text: 'x' }], { think: false }))).rejects.toThrow('non-adjudication')
  })
})

describe('precision guard — substantive verdicts survive', () => {
  beforeAll(() => { process.env.AI_MODEL = 'test/judge' })
  afterAll(() => { delete process.env.AI_MODEL })

  it('mid-reason skipped inside a mechanical-flag draft concern → ACCEPTED', async () => {
    // corpus-proven shape: 12 legitimate mechanical-flag concerns carry the
    // word skipped mid-reason as scanner telemetry — rejection must anchor
    const r = await withFetch(
      () => chat('{"verdict":"concern","reason_zh":"扫描标记凭据读取且覆盖统计 skipped 3 个文件，材料不足以排除滥用","reason_en":"credential reads flagged, coverage skipped 3 files"}'),
      () => ornithReview(held, [{ id: 'm', text: 'x' }])) as { verdict: string }
    expect(r.verdict).toBe('concern')
  })
  it('pass citing truncation as a caveat → ACCEPTED (universal review condition)', async () => {
    const r = await withFetch(
      () => chat('{"verdict":"pass","reason_zh":"未见注入或窃密，材料有35个块被截断但已审部分无疑点","reason_en":"no injection seen, 35 blocks truncated but reviewed parts clean"}'),
      () => ornithReview(held, [{ id: 'm', text: 'x' }])) as { verdict: string }
    expect(r.verdict).toBe('pass')
  })
  it('HOLLOW_REASON_RE itself — anchoring contract', () => {
    expect(HOLLOW_REASON_RE.test('skipped: 具体发现未提供')).toBe(true)
    expect(HOLLOW_REASON_RE.test('未能提取包内内容且安装验证失败')).toBe(true)
    expect(HOLLOW_REASON_RE.test('扫描命中，覆盖 skipped 3 文件')).toBe(false)
    expect(HOLLOW_REASON_RE.test('未见恶意行为，部分材料未能提取但已审清')).toBe(false)
  })
})

describe('legacy amnesty — the fossilized population re-queues bounded', () => {
  const legacy = (reason: string) => ({
    name: 'x/demo', version: '1.0.0', verdict: 'concern' as const,
    reason, at: '2026-12-20T08:56:26.396Z', source: 'ai' as const,
  })
  it('the #9215 verdict itself re-queues under the retry cap', () => {
    expect(blindConcernRetry(legacy('skipped: 具体发现未提供'), 0)).toBe(true)
    expect(blindConcernRetry(legacy('skipped: 具体发现未提供'), 1)).toBe(true)
    expect(blindConcernRetry(legacy('skipped: 具体发现未提供'), BLIND_RETRY_CAP)).toBe(false)
  })
  it('the 未能提取 legacy shape re-queues equally', () => {
    expect(blindConcernRetry(legacy('未能提取包内内容且安装验证失败，仅凭元数据无法评估其安全性'), 0)).toBe(true)
  })
  it('substantive mid-reason skipped does NOT re-queue — no amnesty abuse', () => {
    expect(blindConcernRetry(legacy('机械红旗待人工：凭据读取在案，覆盖 skipped 2 文件'), 0)).toBe(false)
  })
  it('staleBlindConcern freshens on rescan evidence for hollow shapes too', () => {
    const v = legacy('skipped: 具体发现未提供')
    expect(staleBlindConcern(v, { scannedAt: '2026-12-21T00:00:00Z' })).toBe(true)
    expect(staleBlindConcern(v, { scannedAt: '2026-12-19T00:00:00Z' })).toBe(false)
  })
})
