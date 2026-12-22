# 装测失败日报 — 2026-12-22

> 机械装测测量结果，**不是安全判定**：verify 管线实测"装不上/加载失败"的条目。
> 这些条目不再逐条开 issue——翻案靠重测转 verified 或人工 verdict；条目离开本表即翻案成功。

## 汇总
- 当前装测失败条目：**1**
- 按阶段：**load** 1
- AI 判过但装不上：**124**（判词有效、字节装不上——同样等重测/上游修复翻案，见第二表）

## 明细
| 包 | 版本 | 阶段 | 原因摘要 |
|---|---|---|---|
| carlos-flow | 3.19.0 | load | 插件模块无法被宿主加载（初始化抛错或导出不符契约——常见于未适配当前 opencode 版本） — failed to load plugin — Cause([Fail(PluginModule.LoadError: Plugin must export a default definition with an id |

## AI 判过但装不上
| 包 | 版本 |
|---|---|
| @cgartlab/men | 0.5.0 |
| @darknesskiller/opencode-cliproxyapi | 0.4.0 |
| 050121lxk/billion-opencode-adapter | — |
| 10wnekomikoreimu/opencode-idle-poke | — |
| 441777523/magpie-deveco-auth | — |
| 441777523/magpie-dot-bridge | — |
| 441777523/magpie-joywork-auth | — |
| 4nkitd/opencode-workspace-sidebar | — |
| 4nuva/opencode-terminal-notify | — |
| 521ox/OpenCode-V2-zh-CN | — |
| 6yte96/freebuffet | — |
| 81ueman/relay | — |
| 897243839/dream-RSI-memory | — |
| a-saeedia/bource-mcp | — |
| aahljhljhlj-ux/opencode-session-analyzer | — |
| Adamkadaban/opencode-package-managers-hook | — |
| Adamkadaban/opencode-poke | — |
| adamtrepka/token-fence | — |
| adyoi/mcp-rag-memory | — |
| afifsohaili/opencode-artifact-publish | — |
| afwlehmann/opencode-worktree-plugin | — |
| agent-data/jobber | — |
| agentjoey/opencode-remote-control | — |
| ai4nucleome/BioMaster | — |
| aiev/opencode-cut | — |
| aistastudio/myc | — |
| aleks-spv/opencode_retrypush | — |
| alexandru/opencode-session-todo | — |
| alv67/ocsync | — |
| ameshkov/opencode-sdd | — |
| AmethystLuna/embedded-workbench | — |
| anaskhan96/opencode-plugin-codex-usage | — |
| AndresArzamendia/Pastoral | — |
| andresnator/opencode-agent-model-configurator | — |
| andresnator/opencode-skill-registry | — |
| AndyYJF/magpie-google-ai-ultra-pi | — |
| angeloper86/opencode-context-usage | — |
| anggaralabshq/tempa | — |
| anton1615/magpie-argonaut | — |
| anton1615/magpie-ashna | — |
| anton1615/magpie-river-pilot | — |
| Apeironics/prompt-refine-skill | — |
| APLaS-Plus/opencode-autoguard | — |
| ar27111994/agent-harness | — |
| Arsxxi/iterative-dev-workflow | — |
| artemy/semaphore | — |
| asukaneko/opencode-user-message-jumper | — |
| AtaAiti/ConceptLoom-Desktop | — |
| Atulin/Chryssibooru | — |
| AZEROSTART/ds-pet-in-anywhere | — |
| baixianger/snowball-cli | — |
| BaoziCDR/Agent2agent | — |
| belambert/opencode-trip-meter | — |
| benbrastmckie/nvim | — |
| best-radar/bradar-ECC | — |
| best-radar/bradar-ponytail | — |
| bitIO/opencode-provider-balance | — |
| BlackPearl-AI/BlackPearl-CodingAgent | — |
| br4zz4/opencode-smart-session-picker | — |
| Builderstar/opencode-v1.18.21-custom-snapshot | — |
| CanArslanDev/opencode-invalid-request-fix | — |
| ccsert/opencode-review-gitea | — |
| chncaesar/opencode-plugin-memory | — |
| crisesarmiento/opencode-context-usage | — |
| CultureDigitali/opencode-cron | — |
| damonleelcx/heros-home | — |
| dangooddd/.dotfiles | — |
| Datum-Collective/RIFT-coding-agent | — |
| denggui-ai/shy-cameo-skill | — |
| dengkaile22/clustercode | — |
| dluc/opencode-conversation-wallpaper | — |
| Dr-SoloDev/Lab-solocorp-os2.4 | — |
| Echo-Smith/magpie-plugin-ai-passport | — |
| EDMUND-RUSSELL/sidebranch | — |
| forcedotcom/salesforcedx-vscode | — |
| GamingNowEdward/opencode-usage-limits | — |
| hackerpug-ai/pixel-perfect | — |
| haconglinh1990/opencode-clinepass-provider | — |
| hueyexe/opencode-auto-permissions | — |
| iamironz/opencode-sessions-explorer | — |
| ilahomesick/opencode-true-mem-v2 | — |
| itsmeadarsh2008/opencode-senses | — |
| jn-s3s/opencode-tui-quota-usage | — |
| joungwoo-lee/opencode-mirror | — |
| K-O-T-W/opencode-deepseek-balance | — |
| Khip01/opencode-rich-presence | — |
| kriss-spy/opencode-latex | — |
| loremipson/dotfiles | — |
| lunchbox-labs/opencode-tool-inspector | — |
| m3j4i/opencode-mejai-hub | — |
| MeanLesss/opencode-file-browser | — |
| mike-zentarisystems/zentari-mac-dev-workstation | — |
| mpsuesser/effect-oxlint | — |
| NulledNah/DeepSeekPanel | — |
| NulledNah/FreelancerSync | — |
| orev7s/openPI | — |
| Ownistic/opencode-subagent-control | — |
| Parsifa1/magpie-zen | — |
| pasei-dev/opencode-profile-switcher | — |
| Pavior0/opencode-deepseek-search | — |
| pixincreate/opencode-global-sessions | — |
| Pond-Cypress/opencode-desk-todo | — |
| reliq/opencode-reveal-active-file | — |
| rjstone/opencode-plugin-template | — |
| rogerchappel/skill-manifest-audit-skill | — |
| rogerchappel/skill-portability-audit | — |
| SaberOnGo/public-domain-books-translation | — |
| sbugallo/opencode-vpet | — |
| sib-swiss/glittr | — |
| SimonKrenn/dotfiles | — |
| skwid138/opencode-council | — |
| slkiser/opencode-quota | — |
| smc2315/harness-memory | — |
| solomemory-ai/opencode-solomemory | — |
| sthsmall/opencode-usage-desktop | — |
| superfly/sprites-opencode-plugin | — |
| szsnzz/opencode-recall | — |
| UiPath/coder_eval | — |
| uncscode/particula | — |
| YonCZ/OpenCode-Presence | — |
| yuhp/opencode-models-discovery | — |
| zademy/opencode-context-mode | — |
| Zproger/ConceptLoom | — |
| zylc369/OpenSecurity | — |

> 数据源：catalog 分支 index.json + ai-verdicts.jsonl（governing concern 判词 reason 以 装测失败 开头的目标；另含 ai:pass + verify:failed 目标）。
> 对应历史 issue：closed issues label:concern:verify / label:ai:pass → https://github.com/awesome-market/awesome-opencode-market/issues?q=is%3Aissue+label%3Aconcern%3Averify
