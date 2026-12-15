# AI 审核与上架管线设计

> 状态：已实现并在线运行（v3.3 + v3.4 修订）。本文为设计依据记录；
> 最新行为以 `docs/DATA-FLOWS.md` 为准。
>
> v3.4（github-kind 端到端钉装——修正 §5/§6 的"repo 无不可变快照"
> 假设）：`source.version` 落**已解析 commit sha**，codeload@sha 即
> 不可变快照——github 判词锚 `version:null + sha=commit`，
> AI 取材/verify/客户端 `plugin add owner/repo#sha` 三处同一 pin，
> sha 漂移触发重审同槽覆盖；缺 sha 的条目 fail-closed 不入队。
>
> v3 相对 v2 的关键变化：
> - **队列统一**：取消 issue-label 上架池，改为 index 级 `approval` 字段 +
>   `ai-verdicts.jsonl` 写回通道（投稿与发现条目走同一条路）
> - **hold 是默认态**：版本 bump 自动挂起 `pendingVersion`，展示版本 =
>   最后被批准的版本——不再有"先展示后追回"的毒版暴露窗
> - **verify 钉装**：修复版本错位 bug + verify 测的就是用户将装的版本
> - 客户端钉装 `name@approvedVersion`，把目录从咨询层变成真闸门
>
> v3.1 实现级复审修正：
> - pass verdict 设 **≥24h 成熟时间**——保证每个自动放行先在日报出现再上架
> - 人批准按 `npm view` **解析当下 latest** 落 verdict——消除版本漂移死路
> - 新条目挂起加 `approvalReason` 槽；客户端过滤 `pending`（不只站点）
> - run.ts 对 redFlags 条目的 pass verdict 二次拦截（纵深防御）
> - clean→ingest→pending 语义定死；非投稿条目的人通道=日报 issue
>
> v3.2 复审二轮修正（修掉一个真实饿死 bug）：
> - verdict 成熟判据从固定 24h 改为 **"已上最近一期日报"**
>   （`digest-state.json` 的 `announced` 集合成员——上过日报的那一行
>   才算；`lastDigestAt` 只作锚点记录）——固定 24h + 单槽
>   pendingUpdate 会让高频发版条目永久饿死
>   （落地修订：当期 `dayAnnounced` 成员本期不熟——公告后必须再活
>   过一整期日报，≥24h 真异议窗回归 v3.1 原意，且不饿死：任何已
>   公告行下期自动熟）
> - **应用顺序钉死**：run 开头先对 old index 应用成熟 verdict 再跑
>   发现比对——否则新版顶替 pendingUpdate 会丢弃"已审未放"版本数据
> - pendingUpdate 的 AI 审**不等 verify**——审核与实测并行跑（v3.5 起
>   取消 48h 等待窗：冷却靠日报公示+成熟放行，不靠测量顺序；全量重审
>   场景下等 verify 会把整个队列锁死在测量环节）
> - 红旗件 AI 写 `concern`+草稿当 reason——草稿顺 verdict 进日报
> - `trustFlags` 拆身份级（挂展示层）/ 版本级 delta（挂 pendingUpdate）
> - legacy backfill 批量翻牌 >5% → 告警+人工确认闸
>
> v3.3 复审三轮修正（补一个真实放毒门槛 + 一条人工死路）：
> - **release 需 verification 通过**：判词先行不先放行——
>   `verification.status!=='verified'`（品类豁免除外）即使 verdict
>   成熟也不释放；verify 宕机=自然 fail-closed 冻结
> - 二次拦截收窄为 **`source:ai` 的 pass**——source 由我们代码盖章
>   AI 伪造不了；human pass 走 verdict 通道留审计，不再被静默吞掉
> - 同 `name@version` 多 verdict 取 `at` 最新；**concern 落展示版
>   = 人工事后撤下通道**（AI 只审 pending 目标，能给展示版写
>   concern 的只有人——免费的紧急刹车，blocklist 仍是重事故手段）
> - verdict 记录带 `sha`——同 sha re-tag 复用判词有了证明载体
> - digest-state 缺文件 = `lastDigestAt` 视为 -∞（全冻结 bootstrap）
> - L0.5 输入钉死=主审物料文本面逐块打分取 max，不跑整包源码
> - **human pass 同样需上日报**——日报是所有放行的唯一完整预告面
>
> v3.6（可信升级免裁决——`docs/TRUSTED-UPGRADE-PLAN.md`）：
> - `approval==='approved'` 条目的 pendingUpdate 在机械闸全过
>   （source.kind==='npm'、无红旗、scannedAt 非空、
>   `verification==='verified'`——严格 verified，skipped 不算）
>   且 verdictFor 无 standing concern（ai/human 同等视为异议，
>   包级刹车/R-4/epoch 已合流）→ **免成熟窗直接放行**；
>   pass 与无裁决皆可，shaOk 仍拦 sha 不符的钉字裁决（G2 不放松）
> - pending/legacy 入库人工审核、红旗/未扫描/非 verified 槽位、
>   human brake 一律维持裁决+人工通道——daemon 宕机只影响"有异议"
>   的少数升级，86% 无裁决存量不再冻结
> - `applyMatureVerdicts` 结果新增 `fastReleases` 归因子集（⊆
>   releases）；`release.ts --explain` 对免裁决槽位如实报告
>   "免裁决放行"，不再谎报"无裁决—等评审"

## 1. 目标与原则

大部分插件自动审核上架；人只做两件事：**每天看日报**（可否决）+
**处理风险件**。设计假设人的注意力会退化到零——安全底线由机械红线 +
AI 客观判定构成。

核心语义：**用户能装到的版本 = 机械红线 + AI 都通过的版本**。
展示的、被装的永远是"最后批准的"，不是"最新的"——滞后是 feature。

## 2. 验证深度现状（云端）

| 层 | 状态 | 做法 |
|---|---|---|
| L1 静态分析+装+加载 | ✅ | `scanTarball` + `plugin add` XDG 隔离 + `serve` canary |
| L2 TUI 交互级 | **一期**（随 verify 改造） | `tmux` 驱动 + `capture-pane` 断言：起 TUI→等待→断言渲染出且无 panic——覆盖 init 崩溃；交互专属崩溃无法泛化断言（同 serve canary 同层局限） |
| L3a GUI 真实渲染（主） | **一期**（随 verify 改造，先小 spike） | `serve` 自带 web UI + Playwright headless：断言插件 GUI 元素渲染/console 无插件报错/截图留证；**前置 spike**：确认 web UI 里插件 GUI 的挂载点与可断言选择器 |
| L3b 真 Electron（兜底） | 可选 | xvfb + AppImage + `--no-sandbox` + CDP DOM 检查——仅当 L3a 与桌面表现出现分歧时启用；~200MB 下载、flaky 风险高 |
| Windows 兼容 | 可选 | public repo runner 免费；无 pty，只跑 serve headless |

**L3 设计依据**：desktop 是 Electron 套 serve 的 web UI，GUI 插件
（`exports["./gui"]`）渲染目标是同一份 web 前端——Playwright 的
headless Chromium 与 Electron renderer 同源，断言"插件 GUI 能不能
渲染"几乎等价，且能拿结构化错误（console/network）而不只是截图。
L3 按需触发：仅对有 `./gui` entrypoint 的包跑（绝大多数包没有）。

安装/运行测试一律云端，本机不做任何装测。

## 3. 总体架构（v3）

```
投稿/发现 → catalog run
   ├─ 新条目      → entry { approval: pending }      （不进展示面）
   ├─ 版本 bump   → entry { pendingUpdate: 新版 }     （展示钉在旧批准版）
   └─ 无变化      → 复用

verify run（钉装 pendingUpdate.version/latestVersion 测试）
   → 装不上 → ai-diagnose 直接写 concern（source:ai），不调 LLM

本地 AI（每小时，断网自动补）
   → 拉 pending 条目 + pendingUpdate
   → L0.5 注入检测分类器【开发期 Galvanize-2 占位，正式选型待定】
   → 全量审（物料=包内容+scan+verify结果+信任信号，去散文）
   → ai-verdicts.jsonl 写回 catalog 分支（{name,version,pass|concern,reason,at,source}）

catalog run 读 verdicts（顺序钉死：run 开头先对 old index 应用
成熟 verdict，再跑发现比对——否则新版顶替 pendingUpdate 会把
"已审未放"的版本数据丢弃，高频发版条目永久饿死）
   ├─ pass（akey(v) ∈ digest-state.json 的 announced——行上过日报）
   │     → approved / pendingUpdate 释放为展示版
   │     ※ "先上日报再上架"= 真实否决窗；日报不跑 = 自然 fail-closed
   │     ※ release gate：目标版 verification.status==='verified'
   │       （品类豁免除外）才释放——48h 降级硬审的 pass 也过不了
   │       此闸，verify 宕机 = 冻结不放毒
   ├─ source:ai 的 pass 落在 redFlags 条目 → 二次拦截忽略
   │     （source 由代码盖章 AI 伪造不了 human；human pass 放行——
   │       人批红旗件是知情决定，走 verdict 通道留审计）
   └─ concern → 保持 pending + reason（立即生效，无窗口）；
      concern 落展示版 → approval 打回 pending 撤下（人工刹车）

人工通道
   ├─ 投稿 issue：/approve（owner）或勾 submission:approved（triage+）
   └─ 非投稿条目：[review] 审核单打 verdict 标签或裸评论 /approve，或直接推 verdicts 文件
   → approve 写入时用 npm view 解析当下 latest 再落 verdict（防版本漂移）

日报（digest.yml 21:15 UTC，每日一文件 digest/YYYY-MM-DD.md；
   lastDigestAt=锚点记录，成熟看 announced 集合）
   ① 今日新放行（本期新公告的 pass verdicts——入 announced 集，
      下趟 run 释放；不在 index 的名字标 ⚠️不在目录，被更新的
      concern 刹车的标 ⛔）
   ② 审核队列积压（held，最老优先，带相位标：待验证/验证失败/
      待评审/已裁决·待日报公告/已公告·待放行闸/已打标 concern）
   ③ Concerns（本期新公告的 concern verdicts）
   ④ 验证积压（与 planTargets 共享 verifyQueued 谓词）
   ⑤ 评审积压（与 diagnose/watchdog 共享 unreviewedTargets 谓词）
```

## 4. schema 变更（src/schema.ts）

```ts
// entry 新增字段
approval: 'approved' | 'pending' | 'legacy'   // 旧数据 parse 默认 'legacy'
//   approved = AI/人工批准过，展示
//   pending  = 未过审，站点+客户端都过滤不展示
//   legacy   = 存量迁移态：正常展示但标注"早于 AI 审"，backfill 逐批升级
approvalReason?: string         // 新条目挂起理由（pendingUpdate 只管版本 bump）
latestVersion: string           // 语义变为"最后批准版"（客户端钉装目标）
pendingUpdate?: {               // 仅版本 bump 于已展示条目时使用
  version: string               // 被挂起的新版本
  capabilities: Capabilities    // 新版自己的扫描结果（含 sec-delta 红旗，与展示字段隔离）
  verification: Verification    // 新版的装测结果
  reason?: string               // AI concern 理由 / awaiting-review
  heldAt: string
}
```

**release 语义**：`pendingUpdate` 获批 → `latestVersion = pendingUpdate.version`，
capabilities/verification 提升为展示字段，`pendingUpdate` 清除。
新版再被挂 → 独立重审（hold 按版本键控，不累积阻塞）。
**展示字段钉住**：hold 期间 `latestVersion`/`capabilities`/`verification`/
`source.version` 全是展示版的——merge 按展示版 cacheKey 找回 prevVer 的
per-version 数据，这是本设计在 merge.ts 里的手术核心。

**写回通道**：catalog 分支 `ai-verdicts.jsonl`（同 submissions.txt 模式）
`{name, version, verdict: pass|concern, reason, at, source: ai|human, sha?}`
- verdict 按 `name@version` 键控，append-only 无清理；
  同 `name@version` 多 verdict 取 `at` 最新者生效
- `sha` = 被审字节的锚——npm 是被审 tarball 的 integrity SRI，
  github-kind 是 `source.version` 的 commit sha；同 sha re-tag/重发
  时复用判词（同内容重审零收益；无 sha 字段无法证明"同内容"）
- `pass` 需**已出现在最近一期日报**（`akey(v) ∈ digest-state.json
  的 announced`）才生效；`concern` 立即生效；**human pass 同样
  需上日报**——日报是所有放行的唯一完整预告面
- `digest-state.json` 缺文件 → `lastDigestAt` 视为 -∞ → 全冻结
  （fail-closed；首期日报建立 bootstrap）
- github-kind 无版本：`version: null` 匹配 `latestVersion: null`
  的条目，判词 sha=审过的 commit；github-kind **无 pendingUpdate**
  （无版本键可挂）——复审直接作用于展示条目，concern 即 `approval`
  打回 pending 撤下；commit 漂移（source.version 变了）触发重审，
  新判词同槽覆盖（npm re-tag 同构）

## 5. AI 二审：任务收窄 + 去语义化输入

**权限模型：否决权，不是特赦权。**

| 输入状态 | AI 可判 | 注入最坏结果 |
|---|---|---|
| pending（新条目/新版本） | pass / concern | 骗"pass" → 回到机械 clean 基线，不更差 |
| 机械 redFlags | （只起草，无裁决） | 注入无法突破机械红线 |

```
system: 安全审查员。对物料判定 pass|concern，逐信号给技术理由。严格 JSON：
        { "verdict": "pass"|"concern",
          "signals": [{ "finding": "...", "tp": bool, "reason": "..." }] }
user:   <data>
        - 结构化元数据（name/version/maintainers/createdAt/repoId 变更）
        - 机械 findings/redFlags（规则:文件:命中行）+ 命中代码行摘录
        - 包源码（限流：入口→生命周期脚本→源码到上限；跳 minified/bundled）
        - verify 结果（装得上/加载通/日志摘录）
        - 上下文信号：休眠 >30d 推版 / maintainer-changed / name-reused
        </data>
        + flagctx:<path> 块——扫描命中行（finding/redFlag 的
          rule:path — L<n>）±25 行代码窗口，同一趟 tarball 流解析顺手
          捕获；import/require 型命中行还会展开到本文件首次调用点
          （findCallSite），判官看到的是 execFile('sqlite3',[-readonly…])
          这类真实调用而非孤立的 import 行。scoreText 只喂 L0.5
          rule:path（代码窗口是 off-distribution 输入，同 finding 块处理）。
          白名单内且 ≤32KB 整存的文件不再重复出 flagctx。
```

不喂：描述、README、issue 散文、他人评论——残余注入只能藏代码行里且
要先骗过机械规则；最坏回落基线。**超限包默认 concern**（审不完走保守）。
**输出校验**：严格 JSON schema；非 pass 一律 concern；解析失败也 concern。

system 侧附平台事实（opencode v2 契约）：provider.transform 的
settings.apiKey 非空是「已配置凭据」信号、占位串正常（插件自带
aisdk.hook 供 SDK）；读本机 opencode 凭据库调 provider 自家 API 是
声明功能而非外泄（除非物料显示密钥发往无关目的地）；execFile/spawn
走 argv 数组不算命令注入；物料未展示密钥去向/调用体时理由里须写明
证据缺失，不得断言外泄或注入。

**tarball sha 去重**：同内容重发/re-tag 跳过不重复审。

### L0.5 注入检测分类器【开发期：Galvanize-2 占位，正式选型待定】

> **实现状态**：开发期用 `usezn/Galvanize-2` 当真模型跑通接口
> （它本就是首选候选，若正式选型换别家只改 modelId/加载路径）。
> 已下载至 HF 缓存 `/Volumes/2t/huggingface_tmp/hub/models--usezn--Galvanize-2/`
> （1.1GB：safetensors 537M + onnx 537M），冒烟测试注入/正常文本
> 分离清晰（0.9999 vs 0.006，阈值 0.662 余量大）。

> **runtime 事实**：encoder 分类器，**跑不进 omlx**（omlx 只服务
> decoder 生成模型的 chat completions，拿不到分类 logits）。加载
> 走 `tokenizers.Tokenizer.from_file(tokenizer.json)` + torch 前向
> ——transformers 4.57 的 AutoTokenizer 吃不下其
> `backend:tokenizers` 配置格式；或走自带 `onnx/model.onnx` +
> onnxruntime-node，Node 管线无 Python 依赖。阈值与输入协议随
> 模型包自带 `thresholds.json`：flatten whitespace、前 512
> token、probability ≥ 0.662 判注入；标签 {0:SAFE,1:INJECTION}。

> 接口签名与接入点按真实方案设计（`score → 阈值 → finding`，
> `modelId+version` 记审计元数据），正式选型落地时只换实现。

通用 LLM 审核时必须语义"读懂"被审文本 = 可被说服；专用分类器只做
模式打分、不执行指令——对注入的免疫是**结构性**的。它补的恰是 LLM
最弱的一格（被话术绕进去）；LLM 补它覆盖不了的语义意图。

**产出 = 信号**：分数+类别 → 超阈值直接 concern 转人工（不耗主审
token）；分数也进主审物料作为提示。本地毫秒级，全部件可跑。

**输入钉死**：打分对象 = **主审物料的文本面**——skill 全文、
tool descriptions、manifest 描述、命中行摘录等会进 `<data>` 的
文本块，**逐块分窗打分取 max**：tokenizer 关内建截断后整流编码，
512-token 窗、448 stride 重叠切分（每项 ≤30 头窗+10 尾窗、全局
≤6000 窗），逐窗前向后按项 max-pool——文件中后段的注入不再躲在
前 512 token 之后。**不跑整包源码**——分类器按 chat 分布
训练，代码是 off-distribution 输入，FP 必然偏高。窗口预算耗尽
未打分的项保持"无分"（不进阈值判定），绝不当良性处理。

**L0.5 是可换插槽，不绑定模型**：接口 = `score → 阈值 → finding`，
`modelId+version` 记入审计元数据，随领域演进换血——分类器不会因
时间失效，但**覆盖面**会随新攻击手法老化。

**候选开源模型**（2026 格局，按独立评测排序，发布分数只当初筛）：

| 模型 | 规模 | 实测表现 | 许可 |
|---|---|---|---|
| `usezn/Galvanize-2` | 141M | **训练目标即"AI coding agent 实际所见"**——域最对口；83.4% 检出 / 0.81% FPR、多语言 | Apache-2.0 |
| `Horizon-Labs/prompt-injection-guard-*` | 141M/308M | 独立评测注入捕获 82.2%@1%FPR（当前公开最佳档），开源评测套件可自建基准 | Apache-2.0 |
| `ibm-granite/granite-guardian-*`（3.x/4.x） | 2B/8B | **BYOC 自定义判据**——定义"审核者定向文本/教唆 agent 外联"专属标准，填注入检测与意图判断之间的空档 | Apache-2.0 |
| `meta-llama/Llama-Prompt-Guard-2-86M` | 86M | 一年多老模型，已跌至第二梯队（69.4%@1%FPR，AUC 0.883）；有公开 bypass 研究——**保留作多样性投票，不当主闸** | Llama |

**推荐组合**：Galvanize-2 / Horizon 当快速全量闸 + Granite Guardian
BYOC 第二判据 + PG2 第三票（多样性）。产出皆信号，裁决走保守漏斗。

**基准自建**：所有分类器训练语料高度重叠、威胁模型是"聊天注入"——
与"skill 本身是指令文本"分布不同，发布分数必须打折。上线前用
catalog 真实语料 + 合成攻击集自建 eval（Horizon 开源评测套件可复用）。

**已知局限如实写**：注入检测是军备竞赛，各分类器均有非零绕过率；
看着正常的恶意引导不在注入检测覆盖内。不确定一律转人工。

## 6. 品类×审查矩阵（skill / MCP 纳入时的差异）

市场含 skill 与 MCP（未开发）。载荷类型不同，管线重心不同：

| 品类 | 恶意载荷 | 机械层 | verify | AI 角色 |
|---|---|---|---|---|
| 插件 | 代码（exec/eval/混淆） | 代码扫描（现有） | 装+加载（+渲染） | 二审 |
| skill | **指令文本**——毒通过 agent 推理执行 | 换 skill 专用信号：指令内嵌 shell/远程抓取/凭据访问/unicode 混淆/审核者话术 | 仅文件完整性（无"运行"概念） | **主审**——几 KB 全文可喂，L0.5 必跑 |
| MCP | server 代码 + **tool descriptions**（prompt 材料） | 代码扫描 + 描述信号 | 起进程+handshake+`tools/list` | 二审，但描述字段按 skill 规则审 |

skill 投毒的本质区别：毒必须写在明面上（藏了就毒不到人）——同一文本
既要教坏终端 agent 又要骗过审核器，还要躲 L0/L0.5 的模式识别，三个
载荷互相暴露。**残余窄缝如实承认**：看着完全正常的微妙坏引导可能漏
过——事后靠 blocklist tombstone 兜底，徽章按品类分层措辞（skill 只能
说"已过审"）。

版本 bump → `pendingUpdate` 自动挂起（hold-by-default）→ verify 装测
新版 → AI 全量重审 → pass 释放 / concern 挂起。休眠唤醒、维护者变更
作为高疑信号进物料；物料含 **prev 展示版 findings 做 delta 对照**。
**每版都过 AI，发包频率不产生额外工作量**（每条目每趟 ≤1 次，AI 审
的是最新版，中间版永远轮不到）。

github-kind 条目无 semver：`source.version` 是已解析 commit sha——
codeload@sha 就是不可变快照，判词锚 `version:null + sha=commit`，
`reviewPin` 把它当 npm 版本的等价物（pending 认 `source.version`，
legacy 默认入队——`--no-legacy` 才是逃生口；缺 sha 的条目无字节锚
不入队，fail-closed 不浮 HEAD）。复审触发=sha 漂移（`source.version` ≠ 判词
sha 即字节已变）；concern 把 `approval` 打回 `pending` 撤下。客户端
`plugin add owner/repo#<sha>` 装的是同一 pin——审/判/装三处字节
锚定一致，不再是"近似语义"。

## 7. 现网 bug：verify 版本错位（独立修复）

`verify/merge.ts` 按 name 写回 verification——verify 装的是"测试时刻的
npm latest"，条目记录的是"catalog 时刻的版本"：catalog 收录 v1.2 后 npm
发了 v1.3，verify 测的是 v1.3 却把 verified 贴在 v1.2 条目上。

**修法**：分片文件写 `{name, version}` 对，verify 装 `name@version`——
测的就是用户（钉装后）会装的版本，错位在结构上消失。

## 8. 客户端钉装（已实测，opencode v2.3.0）

```diff
- opencode plugin add <name>          → npm latest
+ opencode plugin add <name>@<entry.latestVersion>  → 批准版
```

实测结论（隔离 XDG 环境）：

- `plugin add name@x.y.z` **可用**：config `plugins` 数组写入全 spec，
  装的就是该版（wakatime@1.3.8 验证）
- **精确 pin = 硬底**：`oh-my-opencode@5.1.59` 钉住后 `plugin update`
  报 "No updates available"（5.1.60 存在也装不上）——pin 挡住的
  不只是我们客户端，`plugin update` 本身也越不过去，闸门是绝对的
- **升级 = 改写 config spec**：手动把 `plugins` 里 `name@old` 改成
  `name@new` + server 重启 → opencode 自动解析装新版。`plugin update`
  在钉装下无关——它的 `<target>` 必须精确匹配配置 spec，裸名报
  "not configured"
- `plugin` / `plugins` 是两个键：`plugins`（复数）= 新 API 托管包
  （`plugin add` 写入、`check`/`update` 管理）；`plugin`（单数）=
  旧式 source 插件。客户端写配置用 **`plugins`**，与 `plugin add` 一致
- `plugin add` 有 entrypoint 门：包需在 `exports` 声明
  `./server`/`./tui`/`./gui` 之一，否则 add 直接拒绝——这意味着
  verify 的 `plugin add` 路径只覆盖新 API 包，旧式包需走
  `plugin:` 数组 + 加载测试的另一条 verify 路径（覆盖率差异，记录在案）

`hasUpdate` 比较对象不变（catalog.latestVersion=批准版）——npm 有新版
但目录未批准时更新按钮不亮，**滞后是 feature**。
skill 走 `installSkillTar` 独立路径，同步钉。
保护范围 = market 插件用户；手动 CLI 用户仍是咨询层。

**客户端必须过滤 `approval==='pending'`**——pending 条目的 latestVersion
就是未审版，只过滤站点展示层等于闸门漏了：装/升级列表、搜索、详情
都要过滤（站点 build 过滤是第二道）。已展示条目带 pendingUpdate 可挂
"vX.Y 审核中"徽标——审计面本来就公开。

## 9. submit.yml 改动点

1. `issues.types` 加 `labeled`；review `if` 精确到 `opened|edited|合格评论`
   （评论排除 bot、`ai-diag`、`/approve` 开头）
2. verdict 映射：clean→`submission:ai-review`（初审过，**随后即 ingest**——
   条目落 pending 进待审队列；label 仅是投稿人 UX 不是队列载体）、
   flagged→needs-work、invalid→invalid；needs-work/invalid 时清 ai-diagnosed
3. 新增 `approve` job：labeled `submission:approved`（排除 bot sender）或
   owner `/approve` → **先 `npm view <name> version` 解析当下 latest**，
   再往 ai-verdicts.jsonl 写 source:human pass + 确认评论——版本键控
   防止"批了 1.2 放出 1.3"，解析当下版本消除"批了却没上架"死路
4. ingest 保留（clean→ingest→条目落 pending），语义变为"进待审队列"
5. notify-published 判定条件改：`approval === 'approved'` 才发"已收录"——
   ingest 不等于上架

## 10. run.ts / merge.ts 改动点

- 复用检查：`cand.version === (prev.pendingUpdate?.version ?? prev.latestVersion)`
  ——挂起版不重复扫
- 版本 bump → 写 `pendingUpdate` 而非覆盖展示字段——**merge 手术核心**：
  hold 存在时展示字段（latestVersion/capabilities/verification/source.version）
  按展示版 cacheKey 找回 prevVer 的 per-version 数据钉住，新版的全部
  per-version 数据进 pendingUpdate
- `trustFlags` 拆两类：身份级（`sec:name-reused`/`repo-recreated`/
  `maintainer-changed`/`version-rollback`）挂**展示层** capabilities；
  版本级 `sec-delta:*` 挂 **pendingUpdate.capabilities**，release 随走
- 版本回退检测同样比 `pendingUpdate?.version ?? latestVersion`——挂起
  版存在时拿 npm latest 对钉住的展示版比较会每趟误报 rollback
- 读 ai-verdicts.jsonl（**应用时机钉死：run 开头先对 old index 应用
  成熟 verdict，再跑发现比对**——反序会让"已审未放"版本数据被新
  pendingUpdate 顶替丢弃，高频发版条目永久饿死）
  - `pass` 仅 `akey(v) ∈ announced`（行已上过日报）生效；
    `concern` 立即生效；日报不跑 = fail-closed 冻结
  - verdict 按 `name@version` 键控：v1.3 的 pass 不会误放 v1.4；
    旧 verdict 自然失效，文件 append-only 无清理需求；
    同 `name@version` 多 verdict 取 `at` 最新者生效
  - **release gate**：释放要求目标版 `verification.status ===
    'verified'`（品类豁免除外）——48h 降级硬审的 pass 同样过不
    了此闸；verify 宕机/迟到 = 冻结不放毒，fail-closed
  - **二次拦截**（仅 `source:ai` 的 pass）：落在 capabilities
    （或 pendingUpdate.capabilities）含 redFlags 的条目上 → 忽略。
    source 由我们代码盖章，AI 伪造不了 human；human pass 放行——
    人批红旗件是知情决定，走 verdict 通道留审计比改文件干净
  - concern 落当前展示版（只可能是 source:human——AI 只审
    pending 目标）→ `approval` 打回 `pending` 立即撤下——
    人工紧急刹车通道；重事故仍走 blocklist tombstone
  - 红旗件的 AI 出路：**写 `concern` + 草稿当 reason**——非投稿条目
    没有 issue 可评论，草稿顺 verdict 通道进日报/详情页，不新增通道
  - 人可"预批准"：verdict 先于 pendingUpdate 落盘也无害——条目
    落 pending 时 verdict 已在，上日报后同趟释放（by design）
  - **可信升级 fast path**（v3.6）：`approval==='approved'` 且
    pendingUpdate 机械闸全过（npm 源、无红旗、已扫描、
    `verification==='verified'`）且无 standing concern → 免成熟窗
    promote；concern（槽位级/包级刹车，ai/human 同等）照旧扣押，
    pending/legacy 与红旗/未扫描/非 verified 槽位照旧走裁决路
  - 两个写者（本地 AI 直推 + GitHub approve job）→ push 冲突时
    fetch+rebase 重试，同 ingest 现有模式
- ai-diagnose 对 pendingUpdate 的 audit **不等 verify 状态**（v3.5
  取消 48h 等待窗——AI 判词与安装实测是平行轨道，**release 仍需
  verified**，不放毒；retryable failed 槽位仍等重试预算耗尽再写
  机械 concern，那是防"瞬时失败被永久误判"的正确性闸，不是限速）
- legacy backfill 加闸：单趟 concern 翻牌 >5% 存量 → 批量告警 +
  人工确认再生效（防模型/阈值事故把站点清空一角）
- 新条目 → `approval: pending`；存量迁移 → `approval: 'legacy'`
- verify plan 扩选：除 `unverified` 外补 `pendingUpdate` 目标与
  `approval:'pending'` 条目；结果按 name@version 写入
  `pendingUpdate.verification` 槽位（version 匹配时）

## 11. 本地组件

> 用法/运维手册见 [LOCAL-OPS.md](LOCAL-OPS.md)——本文只管设计取舍。

- `pipeline/ai-diagnose.ts`：拉 pending 条目+pendingUpdate →
  verify-failed **终态**短路（`verification.status==='failed'` 且
  retries≥3 或超 7d 重试窗 → 直接写 concern、reason 带 verify
  摘要，不调 LLM；**可重试 failed 归 verify 自愈队列、改走正常
  LLM 评审**——瞬时失败不该钉成永久人工负债）→ L0.5 分类器 →
  全量审 → 写 ai-verdicts.jsonl + 推 catalog 分支；
  needs-work/invalid issue → 草稿评论
- 本地素材边界：`fetchTarball` **下载阅读允许**（数据非执行），
  install/run/plugin add 永远禁止——与云端零执行不冲突
- 注入检测模型（可换插槽）：**开发期 Galvanize-2 已下载占位**
  （HF 缓存，1.1GB），正式选型待调研——候选 Galvanize-2 /
  Horizon 全量闸 + Granite Guardian BYOC 第二判据 + PG2 第三
  票；皆信号源非裁决，`modelId+version` 记入审计元数据
- L0.5 加载路径：Python sidecar（`tokenizers` 读 tokenizer.json +
  torch 前向，依赖本机已装）经 `pipeline/ai/l05_score.py` 由 Node
  spawn 调用（批量打分、前向分块 64 行）；**canary 自检**——批次混入
  已知良性/恶意样例，异常时全批分数丢弃（模型加载坏/tokenizer 错
  必须可见失效，不能静默降级）；或 onnxruntime-node 走模型自带
  onnx——launchd 进程需显式带 `HF_HOME` env 才找得到缓存（不继承
  shell env）
- 容量诚实账：Ornith 实测 ~21 tok/s，单件全量审约 1-3 min →
  每小时数十件上限；积压不丢——在日报 ② 排队显示深度，自然背压
- `pipeline/ai/digest.ts`：日报六节（新放行/held 积压/concerns/
  验证积压/评审积压/信任信号；评审积压行附**最新 AI 裁决时间戳**——
  本地 worker 被动心跳，>48h 且积压非空→⚠️停摆标注）+ 发布时写
  `digest-state.json`（`announced`
  集合 + `lastDigestAt` 锚点）到 catalog 分支——run.ts 据此判
  verdict 成熟度；digest 必须先于承担释放的 catalog run 发布
  （21:15 日报 → 03:17 跑批）
- 主审 LLM endpoint：本机 omlx（OpenAI 兼容，`http://localhost:8001/v1`），
  模型 `Ornith-1.5-35B-A3B-BigBang-MTP-mlx-4bit`（已实测可用，
  ~21 tok/s、262k 上下文）；`AI_BASE_URL`/`AI_API_KEY`/`AI_MODEL`
  读 `~/.config/opencode-market/ai.env`（已创建，权限 600，
  **key 永不进 repo**，配置驱动可换 provider）
- 实现要点：该模型是**推理模型**——响应先吐 `reasoning_content`
  （思考链）再给 `content`；解析取 `content`，`max_tokens` 须为
  思考链留足余量（实测 8 tokens 全耗在 reasoning 上）
- 预读 CLI 通用参数（`pipeline/ai/flag-context.ts`、`flag-delta.ts`）：
  `-m/--model` 选判官——`devin` 走 devinJudge、`devin:<model>` 指定
  devin 模型、`<name>` 本地 omlx 换模型；不给 = env 行为
  （`AI_BACKEND`/`AI_MODEL`）。`-p/--proxy` 出站代理，认
  `1080`（裸端口→`socks5://127.0.0.1:1080`）、`ip:port`、
  `sock5://`/`socks5://`、`http(s)://`；等效 env `MARKET_PROXY`，
  **刻意不读** `HTTP(S)_PROXY`（本机死代理不能悄悄接管，未配置=纯直连）
- `pipeline/ai/concern-look.ts`：**二审**（concern 槽专用）——一审
  判官只见 32KB 摘录，「证据不足」型 concern 需要追调用点/凭据去向；
  本 job 把同一指控交给第二审查者产出 `concern-looks.jsonl`
  （catalog 分支），docket 在 concern 单上渲染「AI 复审」证据行；
  达到明确门槛时同时写 `ai-look` verdict 自动结案。
  **确定性车道（零 LLM）**：断言「装测/加载/契约失败」的指控直接对照
  index 自身的 `verification.status` 判定——`failed` → supported
  自动扣押；`verified`/`skipped`/`unverified` → 无此实测失败，指控不
  成立自动放行（槽位照常要过其它放行闸）。不经模型、不占 limit、
  backend 挂了也照跑；记录标 `depth:'deterministic'`。
  两个方向都能自动结案，门槛不对称：
  - **supported+concern → 自动扣押**：写 `source:'ai-look'` 的 concern
    verdict 进 verdicts spool，`latestHumanVerdicts` 并入刹车层，
    docket 行消失、issue drift 关闭。
  - **unsupported+pass → 分两类自动放行**：
    机械类（装测/契约/宿主 CLI——判词主要看 verify 日志与 manifest，
    包内容注入面小）且二审真的抓齐证据（`depth:'fetched'` +
    `evidenceComplete:true`；空抓/截断不足不算）时写
    ai-look:pass verdict，附带 `lookCheck/lookDepth/claimClass`
    门槛字段——刹车层消费端独立复核，缺任何字段的 ai-look:pass
    永远只是 advisory。**行为类/能力兑现类指控**（凭据/exfil/exec/网络，
    或「manifest 声称能力但实现空壳/不兑现」）也可以自动放行，但必须是
    `depth:'fetched'` + 模型显式
    `confidence:'high'` + 管线侧 `evidenceComplete:true`：claim 点名
    或 scanner 指向的 decisive 文件必须真的进入 judge 证据，小文件全量、
    大文件用 scanner 行号驱动的证据窗口；claim 亲自点名的文本/数据文件
    可用较大的单文件份额，避免 16KiB 出头的内容退化成无意义的纯文件头；
    没抓到关键文件的
    unsupported+pass 不作为结论落地，而记 `evidence-incomplete` 下轮
    重试。满足门槛的行为类高置信二审跳过 digest 异议窗口直接走
    release gate（装测、扫描、sha 等硬闸仍照常）；能力兑现类使用同样的
    高置信证据门槛但保留 digest 异议窗。行为类二审可以清算自己实际
    裁决过的扫描行为红旗，但 `sec:`/`sec-delta:` 身份与供应链红旗
    不算已被二审覆盖，仍需显式 flagsReviewed/人工清除。`material`
    浅层复核仅对描述/出处等「证据即审核材料本身」的 positive claim
    保留高置信放行例外；行为/能力兑现类永远没有 material 放行权，
    subject 不是材料本身的机械类也不放行。
  失败记 `aiNote` 重试（预算 3，`<backend>-unavailable` 不计）。
  evidence 不完整时的 `inconclusive` 同样只是可重试尝试，不再是
  永久结论；只有证据完整后的 inconclusive 才维持 held。历史
  `depth:'material'` 或 `evidenceComplete:false` 的行为类
  unsupported+pass 视为旧证据模型下的不可靠结论，会自动重新入队。
  默认每 sweep `CONCERN_LOOK_LIMIT=5`。
  三个后端，`CONCERN_LOOK_BACKEND` 选择（默认 `oneshot`）：
  - **`oneshot`**（默认，本地免费）：tier-0 judge 只凭
    物料做 claim-check（物料已含 flagctx 窗口）。`supported+concern`
    这种安全方向结论可短路；行为类/能力兑现类 `unsupported+pass`
    永不允许 material-only 短路，必须进入取证轮。planner（think 关）看
    claim+物料+`unpkg ?meta` 文件清单点名 ≤7 个文件；与此同时
    管线确定性提取 claim 点名文件/scanner 命中文件并强制加入抓取
    集合，模型 planner 不能跳过关键文件。required 集合面向 claim：
    claim 已点名时该 artifact 是 decisive；L0.5 的 `content:`/`flagctx:`
    结构化路径不受扩展名白名单限制（`.txt`、模板扩展甚至无扩展名都算）；
    scanner 的代码命中与 redFlag
    文档仍补齐，低 severity 的无关文档 finding 只作上下文，不再吃掉
    硬证据名额；manifest/能力/契约类 claim 没有 scanner fallback，证据
    交给入口/config/实现文件。抓取时普通文件 ≤16KB、共 ≤48KB：小文件
    全量进入证据，大文件截取文件头 + scanner 行号附近窗口并显式标注
    omitted range；claim 亲自点名的文件可用 ≤24KB 全量份额（仍受 48KB
    总预算约束；超过 24KB 的大文件仍按普通 16KB 窗口），scanner
    supplemental/caller 文件也按普通 16KB 窗口，避免
    佐证上下文把决定性文本块挤出去。字节完全相同的多份 vendored 文件
    只消耗一次正文预算，其余路径留审计链接。传输失败按文件记录
    `fetchFailures`（HTTP 状态/超时/代理错误），重复 missing 若是传输失败
    仍走普通重试预算；只有预算形态性缺口或不可解析 pin 才会标
    `evidence-unattainable`。GitHub
    tree 枚举优先使用 `GITHUB_TOKEN`/`GH_TOKEN`（只进请求头，不进日志）；
    未认证 401/403/429 或本地 undici/proxy 失败时 fallback 到本机
    `gh api` keyring。大树的 planner 清单按证据价值排序——manifest/config、
    server/entrypoint/implementation 优先，tests/examples/docs/vendor
    靠后——避免 `.agents` 噪音把真正的 `mcp-*-server/server.py` 挤出前
    200 行。最后 judge（think 开）出终判。模型全程不碰网络/工具，无注入面；
    GitHub 条目无文件清单时退回 flagged 路径。记录还带 `depth`、`fetched`、
    `requiredFiles`、`missingFiles`、`truncatedFiles`、`insufficientFiles`、
    `evidenceComplete`、`confidence`，docket 渲染成「二审证据文件」抽查链接与证据强度——
    人审的是论证链，不是整包源码；二审记录按 verdictAt 绑定具体一审
    判词，同槽位新 concern 不会继承旧 claim 的复审结论。
  - **`opencode`**：`opencode run --auto` agentic 会话，cwd 是空
    tmpdir + 专用 opencode.json 把 bash/edit/task/websearch 等全
    deny、`external_directory:deny`——agent 物理上只剩 GET-only 的
    webfetch 一个工具。harness 层强制（非 OS 沙箱），模型用机器
    opencode.json 默认（本地 Ornith）。分钟~半小时级/件。
  - **`devin`**：`devin -p --sandbox`——最强边界（OS seatbelt +
    域名白名单 + GET-only + home 路径 deny），但烧账号额度；
    `CONCERN_LOOK_MODEL`/`DEVIN_CONCERN_MODEL` 选模型。
- `scripts/ssh-proxy.sh [ip] [username] [port]`：SSH `-D` SOCKS5
  转发守护循环——ip/username 缺省逐个提问、密码手输仅存进程内存
  （SSH_ASKPASS 桩不含密钥本体、退出即删），`ServerAlive`+3s 间隔
  自动重连；配 `MARKET_PROXY=socks5://127.0.0.1:<port>` 给审核 CLI
  用（raw.githubusercontent/api.github 只能走代理出网的机器上
  预读全靠它——Node undici fetch 默认不认任何代理）
- launchd：ai-diagnose 每小时、digest 每日 21:00；plist 交付后
  `launchctl` 激活与否由人定；GUI 管理推荐 `azu/launchd-ui`
  （开源，定时预览/日志/启停），备选 jayhickey/Launchyard
- AI 故障 = fail-closed：新内容冻结 pending，已上线不动；超时告警

## 12. 安全边界

| 边界 | 依据 |
|---|---|
| 展示=批准版，装=批准版 | hold-by-default + 钉装，毒版到不了用户 |
| 上架=机械+AI 都过 | release gate 要求 verified；verify 宕机=冻结不放毒 |
| AI 无特赦权 | redFlags 只起草；source:ai pass 落红旗被拦截；唯一例外是证据完整的高置信 ai-look 二审（门槛字段由消费端独立复核）；误判方向恒保守 |
| 输入去散文 + 严格 JSON 输出 | 注入面最小化，无自由文本藏私货 |
| 本地零执行 | 装测全在云端零 token 沙箱 |
| 日报≠审批，是反悔窗 | 人注意力归零时保底成立 |
| AI 写回走 ai-verdicts.jsonl | index.json 仍是唯一事实源，verdict 只是输入 |
| fail-closed 冻结 | 无 fail-open 后门 |
| `/approve` 限 owner；labeled 排除 bot | 人通道不被 AI/自身循环触发 |

## 13. 边界情况

| 场景 | 结果 |
|---|---|
| 批准不存在的包 | packument 404 → 不落，无害 |
| 人批准时版本已漂移 | approve 按 `npm view` 解析当下 latest 落 verdict——批的就是当下版 |
| 误批/事后发现毒版 | blocklist 下架（tombstone）；或 human concern 落展示版 → 打回 pending 撤下（轻量刹车） |
| 想拦 pending 中的 | 写 human concern 进 verdicts，或 AI 挂起时人工复核 |
| 版本风暴 | 只审最新版；中间版饿死但条目照常滚动——成熟 verdict 在 run 开头先释放，每个已审版都有一次确定的释放窗 |
| 同 sha re-tag/重发 | verdict 带 sha，同内容复用判词不重复审 |
| verify 宕机/迟到 | release gate 挡住——pass 再成熟也不放，fail-closed；恢复后已成熟 verdict 直接走 |
| 休眠后投毒 | 高疑信号进物料；hold 保证毒版只进审计面 |
| AI 挂掉 | 更新冻结 pending，存量不动，告警 |
| 存量迁移 | legacy 展示标注，backfill 逐批升级，不清空站点 |

## 14. 不做清单

- AI 不裁决 flagged/invalid（只起草）
- 不做定时轮询式重审（同内容+同模型=重复采样；只跟事件）
- 不在本机执行投稿代码
- 不做真 Electron 桌面测试（L3b 仅兜底按需；L2/L3a 已进一期）
- 不做 verify 失败 AI 归因（三期）

## 15. 验收清单

- [x] `opencode plugin add name@x.y.z` 版本 spec 实测可用（v2.3.0，
      wakatime@1.3.8 / oh-my-opencode@5.1.59 验证；精确 pin 为硬底，
      `plugin update` 无法越过；升级=改写 `plugins` spec 后 resolve）
- [x] clean 投稿 → ingest → entry 落 `pending`，不展示不安装
- [x] AI pass → **上过日报后**下趟 catalog 变 `approved` 展示；
      未上日报的不释放；run 开头先应用成熟 verdict 再跑发现比对。
      例外：证据完整的高置信 ai-look 行为类二审 pass 直接走 release gate，
      不再等日报异议窗（verify/scan/sha 硬闸不变）
- [x] AI concern → 立即保持 pending + reason，进人工
- [x] 红旗件 AI 写 concern + 草稿 reason（顺 verdict 进日报）
- [x] `source:ai` 的 pass 落在 redFlags 条目 → run.ts 拦截忽略；
      `source:human` 的 pass 放行（走 verdict 通道留审计）
- [x] **release gate**：目标版 `verification.status==='verified'`
      才释放；verify 未回/失败时成熟 pass 不释放（fail-closed）
- [x] 同 `name@version` 多 verdict 取最新；concern 落展示版 →
      approval 打回 pending 撤下（人工刹车）
- [x] verdict 记录带 `sha`；同 sha re-tag 复用判词
      （`integrityOf` 查 dist.integrity；同版本 sha 漂移自动重审）
- [x] 版本 bump → pendingUpdate 挂起，展示字段钉旧版；pass 后升级
- [x] 挂起版不重复全量扫；rollback 检测不误报；sec-delta 归
      pendingUpdate、身份级 flag 留展示层
- [x] pendingUpdate 的 AI 审不等 verify 出结果（v3.5：判词先行，
      release 门槛不变——verify 实测独立推进）
- [x] verify-failed **终态** → 直接写 concern 带 verify 摘要，不调
  LLM（可重试 failed 归 verify 自愈，不提前钉死）
- [x] verify 测的版 == 条目批准版（无错位）；覆盖 pendingUpdate 目标
- [ ] 客户端装 = `plugin add name@latestVersion`；升级 = 改写
      `plugins` spec → reload；**列表/搜索/详情过滤 pending**
- [x] 人批准按 npm view 解析当下版本落 verdict（含预批准）
- [x] 日报五节齐全；非投稿条目在 [review] 审核单打标签裁决
- [x] 存量条目 `approval: legacy` 正常展示
- [x] 断网时段静默，恢复补跑
