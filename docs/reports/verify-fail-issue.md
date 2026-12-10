机械装测测量结果日报（2026-12-10 更新）——逐条 issue 已停用，全表见 https://github.com/awesome-market/awesome-opencode-market/blob/main/docs/reports/verify-fail.md

Mechanical install-test measurement report (updated 2026-12-10) — per-entry issues are retired; the full table lives at https://github.com/awesome-market/awesome-opencode-market/blob/main/docs/reports/verify-fail.md

**当前 2 个装测失败条目 / entries failing install-test** · **install** 1 · **load** 1
**150 个 AI 判过但装不上 / AI-passed but uninstallable**（判词有效、字节装不上——不再逐条开单，翻案靠重测/上游修复 / verdict valid but the bytes don't install — no more per-entry issues; overturning comes from re-verification or upstream fixes）

这些条目是 verify 实测"装不上/加载失败"的测量回声，不是安全判定：重测翻 verified 或人工 verdict 后自动离开日报。历史 issue 见 label:concern:verify（已关闭）。

These entries are measurement echoes of verify's install/load failures, not safety verdicts: they leave the report automatically once re-measured verified or human-verdicted. Historical issues live under label:concern:verify (closed).

### 全表 / full table
- `bastian-seifert/armin` — install: 依赖安装失败（npm/git 拉取或包准备阶段报错） — NpmInstallFailedError: Failed to install bastian-se
- `@french-castle/skill-scanner`@0.1.0 — load: 插件模块无法被宿主加载（初始化抛错或导出不符契约——常见于未适配当前 opencode 版本） — failed to load plugin — Cause(
