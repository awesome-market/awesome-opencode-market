# SEO 蹭词插件清理与准入收紧 — 开发计划

> 状态：**Phase 2 代码已合**（npm 侧）+ **Phase 3 首批已执行**。
> pending 全量审计（1829 npm）：355 evidence-reject 中 tarball 取证
> 显示绝大多数是"弱证据真插件"而非蹭词（256 OC-mention + 11 OC-dep），
> 真蹭词仅 1 个（oh-skillhub，零 opencode 字节）——已连同 5 个展示面
> reject 一并写入 catalog:blocklist.json（commit 3d3b2357，下一整点
> catalog run 立碑）。审计还暴露谓词误伤类：裸 'opencode'+'plugin(s)'
> 关键词对的真插件（@ory/opencode 等 46 个）→ 已补 keyword-pair 臂
> （b92de247）。github 侧 hasRepoEvidenceTight 仍未合（§4.2 前置未满足，
> GH_TOKEN 未配置）。P2 已合。
> 本文以下为开发计划原文；合入后行为以 `docs/DATA-FLOWS.md` /
> `docs/AI-DIAGNOSIS.md` 为准。
>
> 背景：插件列表混入大量"非 opencode 插件"——泛 MCP server、跨宿主
> skill 包等项目把 `opencode` 写进 npm keywords / GitHub topic 蹭搜索
> 排名。用户反馈要求过滤。与 TRUSTED-UPGRADE-PLAN 独立，可并行。

## 1. 现状诊断（2026-12-04 catalog 分支实测）

### 1.1 准入证据闸太松（`pipeline/discover/filter.ts`）

npm 侧 `hasPluginEvidence` 放行 = `opencodeSpecific && artifact`:

- keyword 臂：`kw.some(k => k.includes('opencode'))`——**裸 `opencode`
  关键词即算数**，且子串匹配会误中 `notopencode-x` 类名字
- readme-install 臂：`/opencode/i` + `/opencode\.json|"plugin"|plugin
  add/i`——readme 出现孤立 "plugin" 一词就满足，几乎所有 README 都有
- artifact 臂：`main || exports`——任何 npm 包都有

实测蹭词样本：`@c0dingbear/termius-mcp`（泛 SSH MCP，关键词
`mcp,ssh,agent,opencode`）、`@aputime/mcp`（泛进程管理 MCP）——均无
opencode.json/install 文档，仅靠关键词+main 放行。

GitHub 侧 `hasRepoEvidence`：`opencode-plugin|opencode-skill` topic
（自贴）+ 任意 `package.json` 即放行。

### 1.2 verify 没防住的原因（它其实测出来了）

verify 流程（`opencode plugin add` → serve → `/api/plugin` 加载确认）
**如实测出了失败**，但三个结构性缺口使结果不产生清理效果：

1. **failed 只是诚实标签，不是下架闸**——approved 条目 verify 失败不
   回 pending、不下架，永远挂 failed 徽标
2. **`skipped` 算 RELEASABLE**——`contains=[]`（检测不到 plugin/skill
   载荷）的条目 verify 不跑直接 skipped，pending 条目凭
   `skipped+裁决` 即可 approved（漏斗洞）
3. **证据闸先放行、verify 后到**——入库时已被蹭词标签骗过，verify 是
   异步并行轨道，不能反向否决已入架条目

### 1.3 存量规模（index.json 实测）

| 信号 | 数量 | 说明 |
|---|---|---|
| approved + failed（重试耗尽） | **795** | 装不上/加载失败，终态 |
| └ 其中 + evidence-regressed | **121** | 最硬候选：装不上且证据已失 |
| approved + `contains=[]` | **236** | 无任何可安装载荷（全部 failed/skipped） |
| 全目录 evidence-regressed finding | 800 | 复审已不过旧证据闸，仍在架（395 approved） |
| approved + verified/* | 2566 | 真能加载——蹭词但能用的边缘集 |
| pending + contains=[] | 52 | skipped+裁决可放行的漏斗洞 |

verify 全量分布：failed/* 2231、skipped 475、verified/* ~2850、
unverified ~388。

## 2. 方案总览

三条工作流，A 清存量、B 堵增量、C（可选）把 observation finding 升级
为政策：

- **A. verify 信号驱动审计 + blocklist**——verify 结果就是现成分类
  器，不重抓数据先出嫌疑分层；嫌疑名单人工/AI 复核后进
  `blocklist.json`（机制已存在，`{names[],slugs[]}` → 'manual' 立碑）
- **B. 准入证据收紧**——`filter.ts` 两个谓词收紧，前向生效；
  `sec:evidence-regressed` 复审机制自动覆盖存量漂移
- **C. evidence-regressed 升级政策（可选）**——连续 N 天 regressed →
  进清理候选队列，解决"approved 但证据已失"永久灰区

## 3. A：审计脚本 `pipeline/audit-relevance.ts`

复用 `fetchPackument`/`fetchRepoTree`/`fetchRepoMeta` + filter.ts 谓词，
tsx 直跑（同 pipeline 工具链）。

### 3.1 Stage 1：index-only 分层（零抓取）

| 层 | 判据 | 处置 |
|---|---|---|
| T1 硬嫌疑 | approved && failed && retries≥3 && evidence-regressed | 直进复核名单 |
| T2 嫌疑 | approved && failed && retries≥3（无 evReg） | 需查 logExcerpt/opencodeVersion 区分"非插件"vs"host 兼容" |
| T3 无载荷 | approved && contains=[] | 直进复核名单 |
| ~~T4~~ | ~~skipped && contains≠[]~~ | **删除**——skipped+非空载荷 = 红旗否决 verify，是安全审核对象不是相关性嫌疑 |
| T5 verified 蹭词 | approved && verified/* | 只在 stage2 用**新谓词**重判证据 |

pending/legacy 分层同规则单列——pending 本就不可放（failed 不可
RELEASABLE），主要是清 review 队列噪音；legacy 是已展示未审，清理
收益相同但列为次优先。

### 3.2 Stage 2：`--fetch` 重判证据

对 T2/T3/T5 抓 packument（readme+keywords）/repo tree，应用 §4 收紧
后的新谓词干跑分类：admit / reject / uncertain。输出 JSON + Markdown
报告（按层分组、附 evidence via 与 verify 摘要），供人工或 AI 批量
复核（先例：816/425/252 条人工 verdict 批量 commit、
`scripts/triage-issues.mjs`）。

注意：stage-1 的 evReg finding 有粘性噪音（keepFindings 并集可能携
带已自愈的旧标记）——T1 分桶是近似，stage-2 重判才是定罪依据。

### 3.3 产出与应用

复核确认的名字由脚本 `--emit-blocklist` 输出 `{names[]}` 片段；人工
commit 到 catalog 分支 `blocklist.json`——**注意：该文件当前在
catalog 分支不存在**（已核实 `git ls-tree`)，首次使用是新建；
catalog.yml 对 absent 按"未配置"fail-open 处理，新建后即生效。下轮
catalog run `isBlockedAnyCase` 命中 → gone-check 'manual' 立碑，展示
位与墓碑同步消失。**应用零代码改动**。

## 4. B：准入证据收紧（`pipeline/discover/filter.ts`）

### 4.1 `hasPluginEvidence`（npm）

```ts
// keyword 臂：裸 'opencode' 不再成立——只认 opencode- 前缀的具体工件
// 标签（对齐发现端 KEYWORDS 分类法与 market contains 类型）
const OPENCODE_KW = /^opencode-(plugin|plugins|skill|skills|mcp|agent|agents|command|commands|hook|hooks|config|tui|theme)s?$/
// via.push('keyword') 条件改为 kw.some(k => OPENCODE_KW.test(k))
// 显式决策：'opencode-ai'（发现端 KEYWORDS 成员）不在此列——能被
// 发现但证据不认的不对称是刻意的：'opencode-ai' 语义模糊（泛 AI
// 工具蹭词高发标签），这类包需 readme 锚点才能过闸

// readme-install 臂：要求主机限定锚点，不认孤立 "plugin" 词
// qualified = /opencode plugin add/i || /opencode\.jsonc?\b/i || /\.opencode\//i
// via.push('readme-install') 条件改为 /opencode/i && qualified
```

- foreign-host 降级规则不变（已是最严档：只认 `opencode plugin add`）
- `FOREIGN_HOST_TAGS`/`FOREIGN_HOST_PROSE` 补常见无连字符变体
  （`claudecode` 等——以审计数据为准增补，防过度匹配）
- artifact 臂不变（`entry || readme-install`）

预期效果（抽样推演）：termius-mcp / aputime-mcp（裸 opencode 词+无
锚点 readme）→ reject；vrchat-mcp / code-scanner（opencode.json 在
readme）→ 仍 admit（文档了 opencode 集成，边缘但可辩护）；flowdeck
（opencode.json readme）→ 仍 admit。

### 4.2 `hasRepoEvidence`（github）

- topic 单票不再足以放行：`specific` 仅由 `opencode-plugin|opencode-
  skill` topic 支撑时，artifact 必须含 `opencode-artifact|skillFile`，
  **裸 `package.json` 不计**
- opencode-dir/opencode-config 在树内的条目不受影响
- **落地前必须抽样验证**：github-kind 的 `plugin add owner/repo` 对
  "仅 package.json 声明 opencode plugin"的 repo 是否真可用——取
  approved github-kind 样本在 verify 沙箱实测，确认无误伤再合

### 4.3 连带影响面（必须同步评估）

收紧的实际传播范围（已核实代码路径，勿高估）：

- **新入库**：worker 证据门（run.ts L678）对 newbies 生效——蹭词包
  在 ingest 即 `filtered` 立碑，不再进入 pending 队列 ✓
- **存量 approved/legacy**：refreshMeta 证据重检（L544-552）按**新
  谓词**重判 → 批量新增 `sec:evidence-regressed` finding。但落章是
  **渐进的**：rescanStaleNpm 预算 ~20/轮，数天-数周内滚动出现，
  不是"下轮全量"
- **存量 pending：不会被自动清理**——gone-check re-gate（L1633）只
  对 `foreignHostDeclared` 预检命中的条目抓全量 packument，泛 MCP
  蹭词包无外宿主标签 → 永不重判；refreshMeta 重检显式跳过 pending
  （L549 `approval !== 'pending'`）。1604 存量 pending 里的蹭词包
  **只能靠 A 方案审计→blocklist**，这是计划覆盖它们的唯一通道
- `pipeline/review.ts`：submission 审核用同一谓词——收紧后 via 列表
  如实反映，人工审核面同步变准（正向）

## 5. 改动清单

| 文件 | 改动 | 量级 |
|---|---|---|
| `pipeline/discover/filter.ts` | 两个谓词收紧 + FOREIGN_HOST 变体 | ~60 行 |
| `pipeline/audit-relevance.ts`（新） | 分层审计 + stage2 重判 + 报告/blocklist 输出 | ~300 行 |
| `pipeline/verdicts.ts`（可选 P2） | pending npm 条目 `contains=[]` 不可凭 skipped 放行 | ~15 行 |
| `test/` | filter 谓词用例 + audit 分层用例 + verdicts 门禁用例 | ~250 行 |
| `docs/DATA-FLOWS.md` | 准入证据语义修订 | ~20 行 |
| catalog 分支 `blocklist.json` | 复核确认名单（手工 commit，不在本 PR） | — |

### 明确不改

- **verify/plan.ts、verify/verify.ts**：verify 维持"度量+诚实标签"
  职责，不加相关性判断——相关性是证据层的事，职责不混
- **merge.ts / publish 链**：blocklist 立碑机制现成
- **客户端/站点**：清理靠墓碑自然消失，无 UI 改动

## 6. 可选 P2：pending `contains=[]` 放行洞

`applyMatureVerdicts` 展示版放行要求 `RELEASABLE`（含 skipped）——
npm 条目 `contains=[]` = 无可安装载荷，skipped 是"没跑"不是"跑过
了"。收紧：npm-kind pending 条目放行要求 `verification==='verified'`
或（skipped 且 contains 非空）；github-kind 不受影响（无安装概念
本来就 skipped 合法）。52 个存量 pending contains=[] 随之自愈
（要么 verified 要么永不放）。

## 7. 测试计划

- `hasPluginEvidence`：裸 opencode 词 reject / opencode-plugin 词
  admit / qualified readme admit / foreign-host 各档回归
- `hasRepoEvidence`：topic-only+裸 package.json reject /
  topic-only+SKILL.md admit / opencode-dir admit 回归
- audit 分层：构造 index fixture 断言 T1-T5 分桶正确、去重、
  legacy/pending 分列
- verdicts P2：contains=[] pending + skipped + mature pass → 不放；
  contains 非空 skipped → 仍放（github-kind skipped → 仍放）
- 回归：filter/discover/evidence-regressed 相关存量测试全绿

## 8. 上线与回滚

- **顺序**：先合 filter.ts 收紧 + audit 脚本（无存量影响）→ 跑审计
  出报告 → 复核确认 → blocklist commit → 观察一轮 catalog run 立碑
  → P2 verdicts 收紧最后合（独立小改动）
- **存量清理是渐进的**：blocklist 每批复核一批，不追求一次清完；
  evidence-regressed finding 会持续给审计喂新嫌疑
- **回滚**：filter.ts revert 恢复旧闸；blocklist 移除名单即恢复
  （'manual' 墓碑条目重进会以 pending 身份重走流程，不丢数据）

## 9. 风险

- **误伤真插件**：只打 `opencode` 裸标签+README 单薄的真插件会被拒——
  缓解：补打具体标签或写 install 文档即可重进（evidence-regressed
  自愈机制兜底）；stage2 报告人工把关，不自动 blocklist
- **github topic 收紧误伤**：§4.2 落地前的沙箱抽样验证是硬性前置，
  证不了就先只收 npm 侧
- **verified 蹭词包永远清不掉**：能加载的泛宿主工具（flowdeck 类）
  verify 无法定罪，只能靠证据谓词+人工判断"该不该收"——属品类
  政策问题，不是技术闸能解的，报告里单列供决策
- **pending failed 存量**：1015 条 pending+failed 本就卡在 verify
  不可放行，清理收益主要是 review 队列降噪，可顺手在报告里标注

## 10. 工作量

| 项 | 估算 |
|---|---|
| filter.ts 收紧 + 测试 | 0.5-1 天 |
| audit-relevance.ts（分层+stage2+报告） | 1-1.5 天 |
| P2 verdicts 收紧 + 测试 | 0.3 天 |
| 审计跑批 + 复核（人工/AI 辅助，墙钟时间另计） | 1-2 天 |
| 文档 | 0.2 天 |
| **合计** | **约 3-5 天**（不含复核决策时间） |

## 11. 执行交接

- **开发顺序**：先 `docs/TRUSTED-UPGRADE-PLAN.md`（Phase 1）→ 本计
  划代码部分（Phase 2）→ 存量清理（Phase 3，异步）。与 TRUSTED
  共享 verdicts.ts 但改不同函数，无冲突。
- **Phase 2 硬性前置**：合入 filter.ts 收紧前必须先跑
  `audit-relevance.ts` stage-1/stage-2 dry-run 出误伤报告——gate
  阈值松紧由误伤数据决定，不是拍脑袋。
- **验证命令**：`npm run typecheck`、`npm test`、`npm run check`。
- **github 侧收紧前置**：§4.2 沙箱抽样验证（approved github-kind
  样本 verify 实测）是硬门槛，证不了就只收 npm 侧。
- **数据来源**：tier 数字来自 catalog 分支 `index.json`；stage-2
  `--fetch` 需网络抓 packument/repo tree。
- **回滚**：filter.ts revert + blocklist.json 移除名单即恢复。
