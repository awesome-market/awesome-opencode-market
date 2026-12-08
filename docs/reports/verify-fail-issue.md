机械装测测量结果日报（2026-12-08 更新）——逐条 issue 已停用，全表见 https://github.com/awesome-market/awesome-opencode-market/blob/main/docs/reports/verify-fail.md

**当前 2 个装测失败条目** · **install** 1 · **load** 1
**131 个 AI 判过但装不上**（判词有效、字节装不上——不再逐条开单，翻案靠重测/上游修复）

这些条目是 verify 实测"装不上/加载失败"的测量回声，不是安全判定：重测翻 verified 或人工 verdict 后自动离开日报。历史 issue 见 label:concern:verify（已关闭）。

### 全表
- `bastian-seifert/armin` — install: 依赖安装失败（npm/git 拉取或包准备阶段报错） — NpmInstallFailedError: Failed to install bastian-se
- `clew-code`@0.11.0 — load: 插件入口疑似是 CLI 程序——宿主加载入口模块时顶层 program.parse() 吞掉宿主 argv（包把命令行工具当插件入口打包，真包缺陷） — err
