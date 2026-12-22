#!/bin/bash
# 安装 ai-diagnose 常驻监督：shim → 系统卷，plist → LaunchAgents，launchctl 加载。
# 为什么 shim 必须落在系统卷：launchd 上下文执行外置卷（/Volumes/2t）上的
# 文件被 TCC 拦截（"Operation not permitted"，2026-11-12 实炸）。shim 是
# 稳定外壳 —— 装一次，业务脚本由它每轮从 pinned checkout 自刷新，本脚本
# 不需要为业务代码更新而重跑；shim 自身变了才需要。
# 幂等：重复执行=升级。已加载的旧 job 先 unload 再 load。
set -euo pipefail

REPO=$(git -C "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd -P)" rev-parse --show-toplevel 2>/dev/null) \
  || { echo "install-agent: 须在 git checkout 里运行" >&2; exit 1; }

DST_DIR=$HOME/.local/share/opencode-market/bin
LA=$HOME/Library/LaunchAgents
LOGS=$HOME/Library/Logs/opencode-market
mkdir -p "$DST_DIR" "$LA" "$LOGS"

cp "$REPO/bin/ai-diagnose-agent.sh" "$DST_DIR/ai-diagnose-agent.sh"
chmod +x "$DST_DIR/ai-diagnose-agent.sh"
cp "$REPO/launchd/com.opencode-market.ai-diagnose.plist" "$LA/"

# 热键只在 tty 可用——launchd 下 shim 自动跳过，无交互损失。
# 已运行实例若在终端前台跑，launchd 会与其抢单实例锁：先提示。
if pgrep -f "ai-diagnose-agent.sh" >/dev/null 2>&1 && ! launchctl list com.opencode-market.ai-diagnose >/dev/null 2>&1; then
  echo "install-agent: 检测到终端里已有 agent 在跑——launchd 加载后请退出终端实例（按 q）" >&2
fi

launchctl unload "$LA/com.opencode-market.ai-diagnose.plist" 2>/dev/null || true
launchctl load "$LA/com.opencode-market.ai-diagnose.plist"
echo "install-agent: com.opencode-market.ai-diagnose 已加载（KeepAlive）— 日志 $LOGS/agent.out.log"
