# 可信升级免裁决放行 — 开发计划

> 状态：待评审。本文为开发计划，不是设计依据；合入后以
> `docs/AI-DIAGNOSIS.md` §10 修订记录 + `docs/DATA-FLOWS.md` 为准。
>

> **2026-12-06 实施修订（当前语义以此为准）**：计划中的 v3.6 已落地，
> 并按“升级全自动门禁”进一步扩展：approved/legacy 条目的 npm
> pendingUpdate 不再进入人工 `[review]` 队列；无红旗升级在扫描+实测
> 通过后直接放行；有红旗升级等待 AI 对红旗证据作出 `flagsReviewed`
> pass（或人工 pass）后放行，AI/human concern 则扣押。GitHub 条目的
> `sec:repo-moved-since-release` 也不再单开人工审核单，而由 flag-delta
> 自动审 delta；AI 判 concern 时写入机器 concern verdict，下一班
> catalog fold 把已展示条目刹回 pending（扣押），且该自动刹车不再生成
> 新的入库审核单。`approval:'pending'` 的初始入库审核不受影响。
>
> 关联背景：用户反馈"人工审核导致升级 delay"。线上数据（2026-12-04
> catalog 分支实测）：434 个在押 pendingUpdate 中 **372 个（86%）无任何
> 裁决**——不是在等人审，是在等本机 diagnose 守护进程（ai-verdicts.jsonl
> 已静默 12 天）。即使 daemon 健康，干净升级也要付"裁决 + ~24-48h 异议
> 窗"的固定成本。

## 1. 目标与约束

**目标**：已上架插件的版本升级不再依赖 AI/人工裁决即可放行——升级延迟
收敛到 verify 测量周期（小时级），daemon 宕机不再冻结升级。

**硬约束（用户指定）**：入库人工审核不动——`approval:pending` 新条目、
`legacy` 条目、红旗/未扫描槽位、human brake 一律维持现有裁决+人工通道。

## 2. 方案选型：C2「无异议即放行」优于 C1「异步告警」

初版评估的 C1 语义是"AI concern 放行时忽略、事后刹车"。复核代码后发
现更优的 **C2**：

- **C2**：fast-path 放行条件 = 机械闸全过 **且当前无任何 standing
  concern 裁决**（ai/human 同等视为异议）。AI concern 照旧扣押该版本
  → 进人工队列——这恰好落在"高危留人工"的约束内。
- **C1** 需要改 verify/plan.ts（concern-condemned 槽位停止测量的谓词
  要做源感知）、接受"放行→次日被 concern 刹回 pending"的 flap、且让
  AI concern 语义变成"只告警不拦截"——为省掉 29/434 个在押的人工等待，
  付出门禁语义降级，不划算。

C2 的关键性质：**daemon 死活只影响"有异议"的少数升级**；86% 的无裁决
存量与未来干净升级完全不等它。AI concern 仍是升级路径上唯一的语义
拦截层，保留即保留了对抗 maintainer 账号劫持的最后一道非机械防线。

## 3. 核心语义

### 3.1 新增谓词（`pipeline/verdicts.ts` 导出）

```ts
/** Trusted-upgrade fast path：approved 条目的在押版本在机械闸全过且
 *  无 standing objection 时免裁决放行。
 *  - approval==='approved'：pending/legacy 不适用（入库人工不动）
 *  - source.kind==='npm' 断言：pu 理论上不该出现在 github 条目，防御性
 *    收窄（github 无 hold，HEAD 前移直接 re-anchor）
 *  - pu.capabilities.redFlags.length===0：有旗标 → 走原裁决路
 *    （flagsReviewed AI pass / human pass / 人工）
 *  - scannedAt!=null：没扫到 ≠ 安全，未扫描槽位留人工 pass 逃生门
 *  - pu.verification?.status==='verified'：严格 verified（可选链防御
 *    手工 fixture 缺字段）——'skipped' 意味着红旗短路或无安装载荷，
 *    实测未跑不放行
 *  不含"无异议"判定——那是门禁侧 verdictFor 的职责（brakeFor 包级
 *  刹车 + R-4 stickiness + epochGoverning 已合流在内）。 */
export const trustedUpgradeEligible = (
  e: Pick<PluginEntry, 'approval' | 'pendingUpdate'> & { source?: { kind?: string } },
): boolean => { /* … */ }
```

`scannedAt` 用 `!= null`（schema 是 `string|null`，looseObject 旧数据
可能缺字段——fail-closed）。

### 3.2 放行判定（`applyMatureVerdicts` pu 分支，verdicts.ts ~L434）

现有结构：

```
v = verdictFor(name, pu.version)          // brake+R-4+epoch 合流
if v.concern        → held(reason)
elif v && mature(v) && !aiBlocked && shaOk && RELEASABLE → promote
elif pu.reason      → reset awaiting-review
```

改为：

```
v = verdictFor(name, pu.version)
if v?.verdict !== 'concern' && trustedUpgradeEligible(e) → promote（fast path）
elif v?.verdict === 'concern'             → held(reason)   // 不变
elif v && mature(v) && …                  → promote        // 原裁决路，不变
elif pu.reason                            → reset          // 不变
```

- `v===undefined`（无裁决）与 `v=pass`（任意成熟度/source）都满足
  `!== 'concern'` → fast-path 接管；`concern`（ai 或 human、槽位级或
  包级刹车）照旧扣押。
- promote 块（~40 行字段提升）抽成 `promotePu(e, pu)` 复用，避免三份
  拷贝漂移。
- **`releases[]` 语义**：fast-path 晋升**同时**推 `releases[]`（它就
  是一次真实晋升，run.ts/release.ts 日志与任何下游消费者必须看到）
  和新增的 `fastReleases: string[]`（归因子集，仅用于区分"免裁决放行"
  与"裁决放行"）。`VerdictApplyResult` 增 `fastReleases`（additive）。

### 3.3 explainEntry（verdicts.ts ~L540）

**顺序陷阱**：`slotOf` 在 `if (!v) return outcome:'none'`（~L598）处
提前返回——eligible 无裁决槽位若不在此之前插入 fast-path 判定，会永远
报"无裁决—等评审"。实现时 fast-path 分支必须位于该 return 之前。

pu 槽位分支加 fast-path 判定，复用 `outcome:'release'|'wait'`：

- eligible + 无异议 → `release`，why="可信升级：已上架+干净扫描+实测
  通过+无异议 → 免裁决放行"
- approved+干净但 verification 未到 verified → `wait`，why="等 verify
  实测（免裁决通道，不需裁决）"
- concern → 沿用现有 concern 文案（异议仍扣押，语义不变）

`release.ts --explain` 运维面不失真。

## 4. 改动清单

| 文件 | 改动 | 量级 |
|---|---|---|
| `pipeline/verdicts.ts` | `trustedUpgradeEligible` 导出 + pu 分支 fast-path + `promotePu` 抽取 + `explainEntry` 分支 + `fastReleases` 字段 | ~120 行 |
| `pipeline/run.ts` | `applied.fastReleases` 日志输出（一行） | ~5 行 |
| `pipeline/release.ts` | 同上日志 | ~3 行 |
| `test/`（verdicts/release-gates/approval/explain 相关用例） | 见 §6 | ~300 行 |
| `docs/AI-DIAGNOSIS.md` | 追加 §10 修订记录（v3.6：可信升级免裁决） | ~30 行 |
| `docs/DATA-FLOWS.md` | verdict 消费段补 fast-path 说明 | ~15 行 |

### 明确不改的文件及理由

- **`pipeline/verify/plan.ts`**：concern-condemned 停止测量的谓词**保持
  原样**——C2 下有异议的槽位本来就不能放行，不测是正确的省 shard；
  human pass 解禁后 slotVerdict 翻 pass → 自动回队列 → 实测 → fast-path
  放行，链路自洽。
- **`pipeline/run.ts` R-1 pin（L729-757）**：`terminal`=concern 判定
  语义不变——C2 下 concern 仍是"此版本已死"信号，retarget 到更新上游
  版本的行为正确。
- **`pipeline/ai/diagnose.ts`**：队列不动。在押版本继续被审——产出的是
  异步告警（concern 照扣）+ 审计痕迹；daemon 宕机时 fast-path 照常放行
  干净升级，这正是解耦目标。
- **`pipeline/docket.ts` / `pipeline/ai/digest.ts`**：v1 不动。干净在押
  版本的"无裁决"docket 目标有 `NO_VERDICT_AGE_MS` 年龄门槛，verify 通
  常小时级完成，自然消解；ai-pass-awaiting 类目标同理。若上线后噪音成
  为问题，P2 再用 `trustedCleanHold` 谓词（= eligible 去掉 verified 条
  件）过滤——谓词先在 verdicts.ts 备好。
- **`pipeline/human-verdict.ts` / `submit.yml` / `concern.yml` /
  `submission-status.ts`**：人工通道原样——人写的 pass/concern 仍走
  `verdictFor` 合流，concern 扣押、pass 在无异议时由 fast-path 直接生效
  （连成熟窗都省）。
- **`plugins/market`（客户端）/ `pipeline/site`**：pendingUpdate 展示
  字段不变；hold 只是变短。`heldReason` 文案是诊断细节，v1 不动。
- **`pipeline/merge.ts`（publish-merge）/ `verdicts-compact.ts` /
  `backfill.ts` / `remerge.ts`**：不直接消费放行判定，行为经共享函数
  自动继承。

## 5. 放行判定矩阵（改后）

| 场景 | 旧行为 | 新行为 |
|---|---|---|
| approved + 干净 pu + verified + 无裁决 | 等裁决+异议窗（天级） | **下轮 catalog run 直接放行** |
| approved + 干净 pu + verified + ai pass（未成熟） | 等成熟窗 | 直接放行（pass 非异议） |
| approved + 干净 pu + verified + **human pass** | 等成熟窗（~24-48h） | **直接放行**——人审是最高权威，免成熟窗是有意的加速 |
| approved + 干净 pu + verified + **ai concern** | 人工扣押 | **仍扣押**（异议=高危留人工） |
| approved + 干净 pu + verified + human brake/concern | 人工扣押 | 仍扣押（不变） |
| concern 落在**已放行**展示版上 | n/a（放行前已被拦） | **照旧刹车**：verdictFor 命中展示版 → 条目回 pending——这是 C2 残存的唯一语义审查层（快速 yank），代价是 pending↔approved flap + 全条目下架等人工 |
| approved + 红旗 pu | flagsReviewed/human pass + 成熟窗 | 原路不变（eligible=false） |
| approved + 未扫描 pu | 仅 human pass 可放 | 原路不变 |
| approved + pu verification=skipped/failed/unverified | 不可放 | skipped/failed 不变；unverified 等 verify 实测后转 verified 再放 |
| legacy / pending 条目一切形态 | 裁决+人工 | **完全不变** |
| github-kind | 无 hold，HEAD 前移即 re-anchor | 不变（本就比 npm 宽，本方案对齐之） |

## 6. 测试计划

`applyMatureVerdicts` 用例（按 §5 矩阵逐格）：

1. approved + clean + verified + 无 verdict → release，进 `fastReleases`
2. 同上 + ai pass 未成熟（不在 announced）→ 仍 fast-path release
3. 同上 + ai concern → held，reason=concern 理由
4. 同上 + human concern（槽位级 / 包级 name@null brake）→ held
5. approved + redFlags>0 + 无 verdict → 不放（走原路）
6. approved + scannedAt=null + verified → 不放
7. approved + verification=skipped / failed / unverified → 不放
8. legacy + clean + verified + 无 verdict → 不放（裁决路）
9. pending + pu（B3 影子）→ R-9 清理不变，fast-path 不可达
10. 展示版 concern 先行 → entry 回 pending、pu 丢弃（顺序不变量保持）
11. human pass 在位 + 后续 ai pass 同键 → fast-path 不受 R-4 影响
    （无异议即放，human pass 不是异议）
12. pre-tombstone 裁决 → verdictFor 已滤，fast-path 按无裁决处理
13. explainEntry：eligible 各 verification 态的 outcome/why 文案
14. `fastReleases` 字段存在且与 `releases` 互斥分类

回归：现有 verdicts/release-gates/approval/docket/digest/verify-plan
测试全绿（行为收窄只在 pu+approved+clean+verified+无异议象限内）。

## 7. 上线与回滚

- **前置运维（并行，不阻塞本 PR）**：重启 diagnose launchd——入库
  1604 pending、78 红旗在押、AI concern 存量仍依赖它。
- **上线**：单 PR 合入即生效（catalog run 每小时应用
  applyMatureVerdicts）。存量 294 个 clean+verified 在押将在首个
  catalog run 批量放行——**预期内的一次性升级潮**，notify-published
  会照常公告，digest 可解释。
- **观测**：`fastReleases` 计数 + `release.ts --explain` 抽查 +
  docket 无裁决目标不再增长。
- **回滚**：revert 即可——谓词纯函数无状态，hold 数据不丢，回滚后
  存量重新回到裁决门禁下积压（无副作用）。

## 8. 风险与残余

- **maintainer 账号劫持**：可信插件推恶意版本，过机械扫描+装测后数
  小时上架，无公示异议窗。残存防线：红旗即出 fast-path、integrity
  锚定 fail-closed（re-tag → sha 不符拒装）、human 随时可 brake、
  AI concern 仍扣押、发布有 notify 公告。**这是本方案有意接受的风
  险**——github-kind 早已是这个信任模型（HEAD 前移直接上架），本方
  案只是把 npm 升级对齐到项目既有先例。
- **AI concern 误报**：该版本升级继续等人工——与今天持平，不退化。
- **post-release 刹车 flap**：ai concern 在 fast-path 放行**之后**才落
  到展示版时，照旧把整个条目刹回 pending（L421-424 现有语义，C2 不改）。
  功能上是"快速 yank"安全网，但会造成 pending↔approved 抖动、插件从
  目录消失等人工——诊断队列继续审在押/展示版本正是为这个兜底。
- **docket 噪音窗口**：`NO_VERDICT_AGE_MS=48h`——eligible 在押等
  verify 超 48h 会产生"无裁决"review 目标。verify 常态小时级、积压
  期才可能触发；P2（`trustedCleanHold` 过滤）作为跟进项，不阻塞 v1。
- **存量残余**：78 红旗在押 + 33 verify 失败 + 36 legacy 在押不受益，
  继续走裁决/人工/verify 重试——即"高危人工"的应有范围。
- **diagnose 仍是入库+异议升级的命脉**：daemon 再次宕机时，干净升级
  不受影响（本方案目的），但 pending 入库与 concern 扣押会重新积压
  ——digest.yml 的 stale 告警是现有兜底。

## 9. 工作量

| 项 | 估算 |
|---|---|
| verdicts.ts（谓词+门禁+explain+promotePu 抽取） | 0.5-1 天 |
| run.ts/release.ts 日志 | 0.1 天 |
| 测试（§6 全例 + 回归） | 0.5-1 天 |
| 文档修订 | 0.2 天 |
| **合计** | **约 1.5-2.5 天** |

对比 C1（异步告警语义）估 3-4 天且需动 plan.ts/docket/digest——C2
把改动面收敛到 verdicts.ts 单文件核心 + 测试，风险更低。

## 10. 执行交接

- **开发顺序**：本计划（Phase 1）→ `docs/SEO-SQUAT-FILTER-PLAN.md`
  代码部分（Phase 2，合入前必须先跑 audit dry-run 定 gate 阈值）→
  SEO 存量清理（Phase 3，异步人工环，不阻塞）。两计划都改
  verdicts.ts 但不同函数（pu 分支 ~L434 vs displayed 分支 ~L412），
  无逻辑冲突。
- **验证命令**：`npm run typecheck`（tsc --noEmit）、`npm test`
  （vitest run）、`npm run check`（typecheck+coverage）。
- **数据来源**：存量规模数字来自 catalog 分支 `index.json`
  （5949 条）；`/tmp/cat-index.json` 是临时副本，已失效则重新从
  catalog 分支拉取，不影响实现。
- **前置运维（并行，不阻塞）**：重启 diagnose launchd 守护进程——
  入库 pending 与 AI concern 存量仍依赖它。
- **回滚**：revert 单 PR 即可，无状态迁移、无 schema 变更。
