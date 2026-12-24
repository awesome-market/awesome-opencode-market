# opencode-market vs dsh-market 缺口分析（第二轮·2026-12）

> 2026-12-23 · dsh-market @ v1.88.8 代码实证 · 本项目 @ 0.2.0 发布后
> 与 [GAPS-vs-DSH.md](GAPS-vs-DSH.md)（2026-11-02 第一轮）的关系：第一轮的项目
> 部分缺口已被填平（见 §0），本轮覆盖的是第一轮**没有触及的整张产品面**——
> AI 原生安装链路、生命周期安全网、企业能力、网络韧性、社区层、诊断自愈。
> 方法不变：只列**代码实证存在**的能力，不抄对方的待办清单。

## §-1 第二轮后的填平（0.4.0+，2026-12-24）

| 缺口 | 现状 |
|---|---|
| §2 更新指示角标 | ✅ 0.4.0 titlebar pill（有更新才显形、点击直装已装页） |
| §2 后台定期更新检查 | ✅ server 插件 30min 重验证+index 事件推送——不再需要用户开市场 |
| §3 快照+回滚 | ✅ 装/卸/更新/技能五操作前自动快照（config 逐字节+技能树），环形 20 份，高级页可回滚；回滚自身也先快照（撤销的撤销存在） |
| §5 npm 镜像回退 | ✅ npm 半面已通：直连网络级死亡自动学镜 npmmirror（内容哈希锚定安全性零损失）。**目录本体签名+镜像已立项落地**：ed25519 分离签名（流水线 catalog.yml 逐发布签名、客户端 embedded pubkey 强制验证）、三维传输链（github.io → release assets → jsdelivr gz）——镜像从此不需要可信，签名伪造不可能；github 路技能 tarball 仍无镜像（诚实答案：用户自备代理） |
| §1 AI 原生安装链 | ✅ 0.3.0 已填（market_search/market_install//market_search） |

## §0 第一轮缺口的填平状态（7 周后的复核）

| 第一轮 # | 缺口 | 现状 |
|---|---|---|
| 1 | 收藏/分组本地状态 | ✅ 收藏已做（TUI favorites 页 + store.favorites）；分组/备注仍无 |
| 2 | 安装进度+取消 | ✅ RPC 层有 progress 事件流 + cancelInstall；GUIv2 消费，TUI 侧进度展示仍薄 |
| 3 | 错误日志导出 | 🟡 devlog 机制存在（开关+读写清），脱敏导出未到用户面 |
| 5 | 更新路由 | ✅ update/updateAll 链路在，含 dedupe 后处理 |
| 6 | 目录 TTL 缓存+快照回退 | ✅ catalog.ts 1h TTL + snapshot 兜底 |
| 7 | i18n | ✅ TUI 中英双语（ja 仍无） |
| 4/12 | 主题体系/热挂载 | ❌ 仍无——见 §6/§9 |
| 产品哲学 | AGENTS.md | ✅ 已借框架落地（仓库根 AGENTS.md 在役） |

**结论：第一轮 P0 地板基本铺完。本轮列的是天花板方向的差距。**

---

## §1 AI 原生发现与安装——最大的理念差距（全无）

dsh-market 把「让 agent 帮人找插件、装插件」做成了产品主线。对一个 AI 工具
生态来说这是方向性正确——用户面对的是 agent，不是商店货架。本项目在这一层
**完全是零**：用户的 agent 根本不知道市场的存在，发现、决策、安装全部压在
用户自己身上。

| dsh-market 实证 | 位置 | 说明 |
|---|---|---|
| **AI 搜索** | `src/client/AiSearch.tsx` | 用用户自己的默认模型读一句自然语言，从目录挑插件（recall-then-pick 两段式）。默认关闭、按 Enter 才跑——烧的是用户 token，所以设计克制 |
| **`/find-plugin` 聊天命令** | `src/find-plugin.ts` | 在 agent 对话里直接说人话（「通知类型的插件」「找找 seo 优化写作的」），关键词检索读不懂的意图由模型兜底 |
| **Action Cards 集成** | `src/action-cards.ts` | agent 在对话流中直接发 `dsh_market_install_plugin` 一键安装卡片——安装动作嵌入对话上下文，不用跳转货架 |
| **AI 推荐面板** | `src/client/AiRecommend.tsx` | 目录级个性化推荐 |
| **搜索意图表** | `src/search-synonyms.ts` | 「人按意图搜，不按作者用词搜」——`通知` 这种意图词映射到插件申报的功能词 |

**本项目现状**：关键词搜索 + 分类过滤 + 四种排序。没有任何一层读得懂
「用户想要什么」而非「作者写了什么词」。

**为什么排第一**：opencode 本身是 agent——它的插件市场让用户**离开** agent
去手动逛货架，是产品形态的自我背叛。修补成本低的一侧是先做 `/find-plugin`
等价物（一个 slash command + recall-then-pick），Action Cards 类深度集成依赖
opencode 宿主能力边界调研。

---

## §2 更新体验——几乎全空

本项目 RPC 层有 `update`/`updateAll` 方法——但**用户永远不会知道有更新可装**，
整条链路是断头路。

| dsh-market 实证 | 位置 | 说明 |
|---|---|---|
| **后台定期更新检查+主动通知** | `src/update-notifications.ts` | 启动 30s 后首查，间隔可配（settings 面板），失败指数退避 1min→30min；通知数据读快照永不触网 |
| **changelog 展示** | `src/changelog.ts` | 装前能看到「这版改了啥」——数据来自**目录侧每日探测**（不是客户端现拉，零等待零泄漏） |
| **更新通知设置** | `src/client/UpdateNotificationsPanel.tsx` | 用户可控的打扰节奏 |
| **Update API v1** | `src/update-api-v1.ts` + `UPDATE-API-V1.md` | 给插件作者的标准化更新面契约——生态级思考 |
| **PluginsUpdateIndicator** | `src/client/PluginsUpdateIndicator.tsx` | 宿主侧常驻更新角标 |

**本项目现状**：TUI installed 页有被动的 hasUpdate 标记（用户自己点开才看见），
无 changelog、无通知、无角标。**`verified on 2.6` 章体系积累的信任在更新链上
完全断裂**——用户装完即遗忘，安全修复版本到不了用户机器。

---

## §3 生命周期安全网——完全没有

dsh-market 围绕「改坏能回滚」建了一整套（issue #98 三期工程），本项目的
装/卸/改全是一锤子买卖：

| 能力 | 位置 | 说明 |
|---|---|---|
| **快照** | `src/snapshot.ts` | 任何 composition 变更写入前自动快照关键文件，失败可回滚 |
| **试运行校验** | `src/trial.ts` | 变更写入前离线重放验证——「先试再写」而非「写了再说」 |
| **预设** | `src/presets.ts` | 命名插件组合保存/一键切换（工作模式/演示模式） |
| **插件组** | `src/groups.ts` | 用户自定义命名集合，整组启停（借鉴 Claude Code 的 capability 分组） |
| **备份** | `src/backup.ts` | 配置可移植备份（**不含**安装包，含凭据警告） |
| **三通道备份传输** | `src/gist.ts` `src/webdav-secret.ts` | 本地下载 / WebDAV / Gist——换机迁移场景 |
| **恢复面** | `src/recovery.ts` | 重启失败后留给用户的恢复界面——「重启按钮的价值取决于失败时发生什么」 |
| **bundle 排序** | `src/order.ts` | 用户调整 community bundle 顺序，作者声明的 before/after 规则在写入前强约束 |

**本项目现状**：install/uninstall/update 直写直改，无快照、无撤销、无组合
管理。opencode 的插件面比 dsh 的 bundle 层简单，差距没表格看着大，但
**快照+回滚是普通用户敢折腾的前提**，与 AGENTS.md「可撤销不确认」原则直接
相关——目前我们连撤销的物理基础都没有。

---

## §4 企业能力——零

dsh-market 有完整 ENTERPRISE.md 体系（且全部可选，不配置时行为不变）：

| 能力 | 说明 |
|---|---|
| **私有目录** | 任意 HTTP/文件路径的 `plugins.json`，多源并存+来源标签+**私有优先**去重+多源 filter；单个源挂掉只影响自己（降级隔离） |
| **私有 npm / 内部 Git 源** | 企业内网分发通道 |
| **离线 bundle** | `plugins.json`+全部 tarball 打一个归档，**气隙网络**可用；解包校验规则「严格且无聊」（原文） |
| **policy.json** | 组织策略文件：能装什么、市场能连哪里，管理员锁定用户不可改 |
| **make-catalog 脚本** | 企业自建目录的生成器 |

**本项目现状**：单一公共目录，URL 写死级别。企业场景完全无入口。
注意方向性事实：我们的目录格式比 dsh 的扁平 registry 重得多（扫描/装测/
判决元数据），企业私有目录**轻量化**反而是我们的优势空间（可以跳过信任
管线直接信任组织内源）——但现在是零。

---

## §5 网络韧性——对中国用户的硬差距

| 能力 | 位置 | 说明 |
|---|---|---|
| **下载区域/代理路由** | `src/accelerate.ts` `src/regions.ts` | GitHub 安装走区域代理加速，**但 tarball 本身不进 pnpm 记录**（代理不计入安装溯源——细节很讲究） |
| **npmmirror 双路** | `src/client/download-stats.ts` | 下载量统计分 npm/npmmirror 两路采集——发行通道即镜像 |
| **离线模式处理** | `src/offline.ts` | 离线 bundle 导入是唯一解包外部归档的路径，规则严格 |

**本项目现状（0.5.0+ 两轮落地后）**：

- **npm 路**：直连网络级死亡自动回退 npmmirror，用户 registry 配置优先——
  安全性零降级（完整性锚是内容哈希不是来源）
- **目录本体**：ed25519 签名链落地——流水线逐发布签名（私钥仅存 org secrets），
  客户端 embedded pubkey 对 prod 目录强制验签；三维传输链 github.io →
  release assets → jsdelivr gz 级联回退。**镜像不需要可信，只需要可用**——
  这是签名换来的根本性质变。反回放：镜像不得回退于本地缓存、无缓存 30 天地板
- **github 路技能 tarball（codeload）**：仍无可信镜像——诚实答案是用户自备
  代理（环境 proxy 变量本来就转发）；除非流水线把扫描过的字节转存自有分发面，
  这是未来项
- **离线面**：仍无——离线 bundle 导入不在当前视野

---

## §6 主题体系——头等公民 vs 无概念

dsh-market：主题是目录一等类型，一键安装、**热切换不重启**、一组一主题；
THEMING.md 是写给主题作者的正式契约（host alias token 架构——host 定义
token 原值、主题覆盖 token、插件只消费，方向性设计）。

**本项目现状**：目录类型只有 plugin/skill，无主题概念。opencode 宿主的主题
机制（TUI theme tokens）存在但未纳入市场分发。

---

## §7 社区层——零

| 能力 | 位置 | 说明 |
|---|---|---|
| **统一评论线程** | `src/client/comments.ts` + `site/comments.mjs` | giscus 后端，站内/目录/应用内**三处同一对话**——用 `plugin:<slug>` term 对齐；头部注释记录了三面 id 漂移会「把对话劈成两半且无人察觉」的工程教训，并有测试断言三面一致 |
| **多源下载统计** | `src/client/download-stats.ts` | npm+npmmirror+GitHub release 下载量 |
| **赞助商体系** | `sponsors.json` + `src/client/sponsored-plugins.ts` + `site/ads.txt` | 商业化通道（README 赞助商位+目录卡片位） |

**本项目现状**：无任何用户发声通道。评价一个插件的证据只有我们的扫描/
装测章——**机器信任拉满，人的声音为零**。对早期生态这未必是短板（冷启动
评论鬼城更伤），但要知道差距在哪。

---

## §8 诊断与自愈——零

| 能力 | 位置 | 说明 |
|---|---|---|
| **诊断面板** | `src/diagnostics.ts` + `src/client/Diagnostics.tsx` | versioned schema（`dsh-market/diagnostics/v1`）的只读诊断，主机路由与客户端共享 |
| **兼容性预检** | `src/compatibility.ts` | 主机契约变动的装前预检 |
| **主机预览版支持** | `src/host-preview-versions.ts` | beta 宿主兼容通道 |
| **启动修复报告** | `src/startup-repair-report.ts` | 启动时自动修复+报告 |
| **遥测** | `src/telemetry.ts` | 匿名日活计数，每日一次 POST 五字段，默认开可关——产品决策的数据基础 |

**本项目现状**：devlog 是开发向的，没有用户向诊断面。也没有遥测——
**我们不知道自己有多少用户**。隐私角度这是优点，产品角度这是失明。

---

## §9 其余散落差距

| 项 | dsh | 本项目 |
|---|---|---|
| i18n 深度 | en/zh/ja 三语言 | zh/en 双语 |
| 免重启安装 | `src/hot.ts` 热挂载进运行中的 composition | 依赖宿主重启机制（2.6 时代 plugin 异步加载有改善，未验证等价性） |
| 站点内容 | guides/about/contact 全套 | 仅条目详情页 |
| 分发通道 | npm + GitHub release 预构建 tarball（免构建安装） | 仅 npm |
| 版本成熟度 | v1.88.8（88 个小版本的打磨） | v0.2.0 |

---

## §10 反向校准——我们有的对方完全没有

诚实起见，差距是双向的，且我们的护城河在更底层：

| 本项目独有 | 说明 |
|---|---|
| **真实装测 harness** | 隔离 HOME + runner 选口 + 密码保护的 serve 合约实测，「已实测可装可用」是测量不是声明。dsh 目录侧零验证 |
| **AI 安全审查管线** | 一审+concern-look 二审+人工终裁三层，L0.5 注入分类器（DeBERTa 本地推理），判决台账+公示异议窗+sha pin 字节锚定 |
| **静态扫描规则集** | redFlag/findings 体系，凭据外泄/混淆/生命周期脚本检出 |
| **判决治理状态机** | R-4 人裁粘性、epoch 化回收名防护、brake 层——一整套裁决语义学 |

dsh 的目录侧基本是「声明即收录」的扁平 registry 策展快照。**它赢了用户
体验，我们赢了信任纵深**——两边的护城河在不同端。

---

## §11 优先级建议（按用户价值/成本比排序）

| 序 | 项 | 理由 |
|---|---|---|
| **P0** | §1 `/find-plugin` 等价物（slash command + recall-then-pick） | 方向性补正：agent 生态的 agent 安装链。成本最低的一侧先落地 |
| **P0** | §2 更新通知（后台检查+角标+changelog 数据进目录侧） | 信任链断头修复：安全修复版本必须能到用户。changelog 可复用 digest 管线的「目录侧预探测」思路 |
| **P1** | §3 快照+回滚（install/uninstall 前 capture） | 用户敢折腾的物理基础，AGENTS.md「可撤销不确认」的前提 |
| **P1** | §5 npmmirror 镜像+GitHub 代理路由 | 中国用户能不能用的分水岭 |
| **P2** | §4 企业私有目录（轻量版——跳过信任管线的组织内源） | 我们的重目录格式反而给轻量私有源留了设计空间 |
| **P2** | §6 主题分发 | 依赖宿主主题机制调研，别先动 |
| **P3** | §7 评论/社区 | 冷启动期机器信任>人的声音，生态起来后再说 |
| **P3** | §8 遥测 | 先想清楚隐私立场再决定做不做 |
