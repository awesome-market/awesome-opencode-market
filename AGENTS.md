# opencode-market 产品规约

> 借自 dsh-market AGENTS.md 框架。约束，不是参考——任何 UI 文案/流程改动先过这。

## 三原则
1. **自然**：顺着用户意图走，不要求理解内部模型（验证/扫描/分片）。
2. **好理解**：日常词、报错三件套（发生了啥→为啥→咋办）、不确定就说不确定。
3. **面向普通用户**：默认值就是对的选择；常态安静罕见才打扰；可撤销不确认。

## 检验规则
- `verified` 说「已实测可装可用」；`failed` 说「装不上或加载失败」；`skipped` 说「有高危信号没跑」；`unverified` 说「还没验」。
- findings/redFlags 默认收起进详情页，不铺满列表。
- 报错必须给下一步（重试/导出日志/去详情），不允许「失败了」没下文。
- 「没扫到」≠「安全」——必须带「这不等于安全」。
- 空态/加载态/失败态/深浅色/窄屏都要设计，不是边界情况。

## Git 提交规则
- commit message 只写一行短标题，不写长正文；squash merge 时不要把 PR body 或提交列表塞进 commit message。

## 工作流规则
- 开发在 fork（terry2010）的分支上进行；测试与验证全部通过后，才向 upstream（awesome-market）发 PR。
- upstream（awesome-market/awesome-opencode-market）是真正的目标仓库——一切改动经 PR 落地，禁止直推 main（服务端 ruleset 强制）。
