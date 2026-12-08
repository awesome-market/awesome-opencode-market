# 新会话启动 prompt

> 开新会话开发本仓库功能时，把下面整段（含末尾任务占位）贴给 agent。
> 维护纪律：本文档只记「不读就会踩坑」的硬知识——惯例演化时同步更新，
> 特别是标 ⚠️ 的实踩记录。

---

# opencode-market 新功能开发

## 项目定位
工作目录 `/Volumes/2t/code/opencode-market-upstream`——awesome-opencode-market
（github.com/awesome-market/awesome-opencode-market）的上游开发副本。这是一个
opencode 插件市场管道：发现→扫描→AI 审查→沙箱实测→上架，数据面在 catalog 分支，
客户端插件在 `plugins/market/`。

**先读三个文件再动手**：`AGENTS.md`（产品规约——报错三件套、verified/failed/
skipped/unverified 的文案语义）、`docs/DEV.md`（verify harness 与 opencode 升版
runbook）、`README.md`。

## 验证命令（提交前必须全绿）
```bash
npx tsc --noEmit                    # 类型检查
npx vitest run --coverage           # 必须带 --coverage！
```
⚠️ 本地裸跑 `npx vitest run` 不含覆盖率——**CI 跑的是 --coverage**，
`{pipeline,src}/**` 分支覆盖率门槛 90%。本地不带覆盖率跑绿、推上去 CI 挂，
这个项目已经踩过一次（2026-12-08，PR #8255 第一轮 CI 就差 0.18%）。
覆盖率缺口优先补定向测试（参考 `test/coverage8.test.ts` 的模式），不许松动门槛。

## 仓库结构速查
- `pipeline/`——verify（沙箱实测）/scan/ai/discover/publish/site 各阶段
- `plugins/market/`——客户端插件（catalog/gui/tui/skill-install）
- `test/`——根测试（coverageN.test.ts 是覆盖率定向系列，audit-*.test.ts 是回归系列）
- catalog 分支是数据面：**读它必须先新鲜 fetch**——
  `git fetch https://github.com/awesome-market/awesome-opencode-market.git catalog`
  然后读 `FETCH_HEAD`。本地的 `origin/catalog` 引用可能是 stale 的
  （⚠️ 踩过：fetch 输出看着正常但 tracking ref 没更新，误读成「catalog 零提交」）

## 关键约定
- `plugins/market/src/tui.tsx` **严禁 tsc emit**——必须 esbuild 产出
  （tsc 的 JSX 变换会埋信号不重绘的 bug，文件注释里有说明）
- 客户端 live 副本在 `/Volumes/2t/code/opencode-market/plugins/market`——改完
  客户端 src 后要同步+重建才算生效：
  ```bash
  cd /Volumes/2t/code/opencode-market && \
    cp ../opencode-market-upstream/plugins/market/src/{catalog,gui,hostx,skill-install,spec}.ts plugins/market/src/ && \
    cp ../opencode-market-upstream/plugins/market/src/tui.tsx plugins/market/src/ && \
    cd plugins/market && npm run build
  ```
- verify harness 语义版本 `HARNESS_GEN`、宿主 pin `OPENCODE_VERSION`——改动这些
  前必须先读 DEV.md 的 runbook：它们触发全量重测爆发；harness 赦免按级别收窄
  （`plan.ts HARNESS_REDEFINED`），改共享 install/load 路径的 gen 必须列全部级别
- 错误分层纪律：包的错误是包的判定，基础设施错误抛 harness——永远不互相转化
- opencode 升版有闸门测试 `test/verify-marker.test.ts`——先在本地对 serve 契约
  三项（/api/plugin 条目形态、异步加载与轮询兼容、OPENCODE_PASSWORD）做实证，
  过了才能改 pin 和测试里的版本号

## Git 工作流
特性分支开发 → push → 建 PR → **等 CI test 绿** → 合并。commit 用英文、
讲 why 不讲 what，带 Devin trailer。网络偶发 SSL 错误，重试即可。

## 当前背景（2026-12-08 写入，随时间失效）
- verify 排干链正在消化 2.4.6 升版波（约 3.6k host-stale）+ render 赦免波，
  catalog 每几分钟就有提交——**这是设计内行为，不是异常**；不要因为它
  打断 verify/namecheck 等 catalog 写入者，它们共用 `catalog-branch` mutex
- 写 catalog 的批处理任务注意：verify 合并每几分钟一次，push 竞态必须用
  「重算一次+秒级重试」结构（参考 pipeline/namecheck.ts 的 --cache/--apply），
  分钟级重试循环结构上赢不了
- ai-look 裁决分两类：确定性包装（`装测实测`/`concern-look deterministic`）是
  机械回声，oneshot/backfill 带实锤证据的是行为判决——`isVerifyFailConcern`
  的识别语义依赖这个区分，改动裁决产出文本前先看 `pipeline/ai/diagnose.ts`

## 任务
【在这里描述要开发的功能】

---

## 使用建议
1. 如果新功能涉及 verify/扫描/审查管道，在任务描述里指明相关条目或 issue，
   新会话可以自己从 catalog 拉实证数据。
2. 如果是 UI 类功能，可在任务里加一句「完成后做视觉审查」（本机有 ui-taste /
   web-design-guidelines 技能会自动匹配）。
