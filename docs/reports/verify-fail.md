# 装测失败日报 — 2026-12-10

> 机械装测测量结果，**不是安全判定**：verify 管线实测"装不上/加载失败"的条目。
> 这些条目不再逐条开 issue——翻案靠重测转 verified 或人工 verdict；条目离开本表即翻案成功。

## 汇总
- 当前装测失败条目：**2**
- 按阶段：**install** 1 · **load** 1
- AI 判过但装不上：**150**（判词有效、字节装不上——同样等重测/上游修复翻案，见第二表）

## 明细
| 包 | 版本 | 阶段 | 原因摘要 |
|---|---|---|---|
| bastian-seifert/armin | — | install | 依赖安装失败（npm/git 拉取或包准备阶段报错） — NpmInstallFailedError: Failed to install bastian-seifert/armin#ecb3b61fb3124ea238fd0e6d8558a18a528eecbf: Could not read package.jso |
| @french-castle/skill-scanner | 0.1.0 | load | 插件模块无法被宿主加载（初始化抛错或导出不符契约——常见于未适配当前 opencode 版本） — failed to load plugin — Cause([Fail(PluginModule.LoadError: Plugin must export a default definition with an id |

## AI 判过但装不上
| 包 | 版本 |
|---|---|
| @darknesskiller/opencode-cliproxyapi | 0.4.0 |
| @niebaopeng/ocusage | 1.0.6 |
| @nxxxsooo/open-annotate | 0.29.1 |
| @ohos-cpf/3rdloop | 0.2.9 |
| 199084/opencode-relay-pool | — |
| 1cyberlangke1/my-opencode-toolkit | — |
| 4nkitd/opencode-workspace-sidebar | — |
| 4nuva/opencode-terminal-notify | — |
| 6yte96/freebuffet | — |
| 81ueman/relay | — |
| 897243839/dream-RSI-memory | — |
| a-saeedia/bource-mcp | — |
| aahljhljhlj-ux/opencode-session-analyzer | — |
| Adamkadaban/opencode-package-managers-hook | — |
| adamtrepka/token-fence | — |
| adyoi/mcp-rag-memory | — |
| afifsohaili/opencode-artifact-publish | — |
| afwlehmann/opencode-worktree-plugin | — |
| agentjoey/opencode-remote-control | — |
| ai4nucleome/BioMaster | — |
| aistastudio/myc | — |
| aleks-spv/opencode_retrypush | — |
| alexandru/opencode-session-todo | — |
| alv67/ocsync | — |
| alvmarrod/omarchy-opencode-usage | — |
| ameshkov/opencode-sdd | — |
| anaskhan96/opencode-plugin-codex-usage | — |
| AndresArzamendia/Pastoral | — |
| AndyYJF/magpie-google-ai-ultra-pi | — |
| anggaralabshq/tempa | — |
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
| BB-84C/bgs-modding-superpowers | — |
| belambert/opencode-trip-meter | — |
| best-radar/bradar-ECC | — |
| best-radar/bradar-ponytail | — |
| bitIO/opencode-provider-balance | — |
| BlackPearl-AI/BlackPearl-CodingAgent | — |
| br4zz4/opencode-smart-session-picker | — |
| buffsystems/buff-code | — |
| Builderstar/opencode-v1.18.21-custom-snapshot | — |
| CanArslanDev/opencode-invalid-request-fix | — |
| ccsert/opencode-review-gitea | — |
| crisesarmiento/opencode-context-usage | — |
| CultureDigitali/opencode-cron | — |
| damonleelcx/heros-home | — |
| Datum-Collective/RIFT-coding-agent | — |
| denggui-ai/shy-cameo-skill | — |
| dengkaile22/clustercode | — |
| dibstern/conduit | — |
| dluc/opencode-conversation-wallpaper | — |
| Dr-SoloDev/Lab-solocorp-os2.4 | — |
| easydev991/opencode-memory-991 | — |
| Echo-Smith/magpie-plugin-ai-passport | — |
| EDMUND-RUSSELL/sidebranch | — |
| ERETLY/opencode-flash-1047 | — |
| Fish-under-sea/opencode-meoo-auth | — |
| forcedotcom/salesforcedx-vscode | — |
| garikipatisai-code/sdlc-lean | — |
| hackerpug-ai/pixel-perfect | — |
| haconglinh1990/opencode-clinepass-provider | — |
| hueyexe/opencode-auto-permissions | — |
| hugobatista/opencode-peak-badge | — |
| hugobatista/opencode-usage-insights | — |
| iamironz/opencode-sessions-explorer | — |
| ilahomesick/opencode-true-mem-v2 | — |
| itsmeadarsh2008/opencode-senses | — |
| Jerit3787/opencode-go-usage | — |
| jn-s3s/opencode-tui-quota-usage | — |
| joe-broadhead/opencode-affinity | — |
| joe-broadhead/opencode-ashby | — |
| joe-broadhead/opencode-browse | — |
| joe-broadhead/opencode-elevenlabs | — |
| joe-broadhead/opencode-github | — |
| joe-broadhead/opencode-granola | — |
| joe-broadhead/opencode-gws | — |
| joe-broadhead/opencode-inference | — |
| joe-broadhead/opencode-jira | — |
| joe-broadhead/opencode-linear | — |
| joe-broadhead/opencode-notion | — |
| joe-broadhead/opencode-openrouter | — |
| joe-broadhead/opencode-plaud | — |
| joe-broadhead/opencode-tavily | — |
| joe-broadhead/opencode-utilities | — |
| joe-broadhead/opencode-voice | — |
| joe-broadhead/opencode-x | — |
| joungwoo-lee/opencode-mirror | — |
| K-O-T-W/opencode-deepseek-balance | — |
| kriss-spy/opencode-latex | — |
| loremipson/dotfiles | — |
| m3j4i/opencode-mejai-hub | — |
| major/opencode-mythos-plugin | — |
| marcusrbrown/systematic | — |
| maxgfr/unmark | — |
| MeanLesss/opencode-file-browser | — |
| mike-zentarisystems/zentari-mac-dev-workstation | — |
| mpsuesser/effect-oxlint | — |
| netanelavr/clalit-mcp | — |
| NulledNah/CapriPanel | — |
| NulledNah/DeepSeekPanel | — |
| NulledNah/FreelancerSync | — |
| open-autopm | 3.6.11 |
| opencode-9router-sync | 0.1.0 |
| opencode-cn | 1.2.27 |
| opencode-gemini-proxy | 1.1.0 |
| opencode-telegram-bot | 1.1.2 |
| orev7s/openPI | — |
| Ownistic/opencode-subagent-control | — |
| oxdingzg/miao | — |
| P-Core-System/pcore-orchestra | — |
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
| sib-swiss/glittr | — |
| SimonKrenn/dotfiles | — |
| skwid138/opencode-council | — |
| Snakeblack/ospec-workflow | — |
| solomemory-ai/opencode-solomemory | — |
| sortie-ai/sortie | — |
| superfly/sprites-opencode-plugin | — |
| szsnzz/opencode-recall | — |
| tickernelz/opencode-mem | — |
| uncscode/particula | — |
| Vatsim-Scandinavia/controlcenter | — |
| Verbiflow/mako | — |
| vityasyyy/dotfiles | — |
| vTuanpham/dotfiles-with-agency | — |
| YonCZ/OpenCode-Presence | — |
| yriveiro/spectre | — |
| yuhp/opencode-models-discovery | — |
| zademy/opencode-context-mode | — |
| zhitongblog/unterm | — |
| Zproger/ConceptLoom | — |
| zylc369/OpenSecurity | — |

> 数据源：catalog 分支 index.json + ai-verdicts.jsonl（governing concern 判词 reason 以 装测失败 开头的目标；另含 ai:pass + verify:failed 目标）。
> 对应历史 issue：closed issues label:concern:verify / label:ai:pass → https://github.com/awesome-market/awesome-opencode-market/issues?q=is%3Aissue+label%3Aconcern%3Averify
