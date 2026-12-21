#!/bin/bash
# ai-diagnose 单轮诊断入口 —— 由守护循环 bin/ai-diagnose-agent.sh 反复调用，
# 也可手动单独跑一轮。历史形态是 launchd 每小时 tick，现模型是常驻前台进程：
# 守护按退出码选间隔（0 → TICK，非零 → RETRY 自动重试）。
# 流程:同步 catalog 分支 worktree → diagnose 写临时 verdict 文件 → 重放式推送。
# 推送循环每轮 fetch+reset 后重新 append 同一批 verdict——任何远端并发变更
# (catalog/verify/digest/人工 verdict)都不会丢本地裁决,也不会撞 append-only
# 文件尾冲突。失败=退出非零,launchd 日志可查;断网=静默下轮补跑。
#
# 运行环境约束:
# - 管线代码跑在 $CODE —— 一个钉在 origin/main 的独立 checkout,绝不是当前
#   开发工作区(脏树/切了分支/未提交 WIP 都不会被定时任务执行)。lockfile
#   变化才跑 npm ci。
# - $CAT 是独立的 catalog 分支 checkout,与 REPO/CODE/其他 writer 互不共享。
# - 远端 URL 优先取 MARKET_GIT_URL —— launchd 的 TCC 可能读不到外置卷上的
#   REPO,而克隆目标都在系统卷,整个任务可完全不依赖开发 checkout。
# - 每轮写 $HEALTHF(机器可读健康戳 {at,wrote,l05,omlx,pushed}),状态翻转或
#   每 24h 经 publish_health 落到 catalog 分支 diagnose-health.json——CI 的
#   watchdog 第五腿与 digest §⑤ 消费它,区分"活着且健康"与"活着但 L0.5/LLM
#   降级"(ai-verdicts.jsonl 有多个写入者,文件新鲜度证明不了 diagnose 在跑,
#   verdict commit 年龄也看不见"活着但通道受损")。
set -uo pipefail

# `stat -f` is BSD-only — GNU stat needs `-c`. Probe once so the script runs
# under either userland (launchd on macOS today; CI/Linux runners in tests).
if stat -f%m / >/dev/null 2>&1; then
  _mtime() { stat -f%m "$1" 2>/dev/null || echo 0; }
  _fsize() { stat -f%z "$1" 2>/dev/null || echo 0; }
else
  _mtime() { stat -c %Y "$1" 2>/dev/null || echo 0; }
  _fsize() { stat -c %s "$1" 2>/dev/null || echo 0; }
fi

# REPO 三层解析：MARKET_REPO env > 脚本所属 checkout（在 upstream clone 里跑
# bin/ai-diagnose.sh 就审 upstream，在 fork clone 里就审 fork）> 旧默认。
# 守护 shim 从 $STATED/bin 跑副本时 rev-parse 落空 → 走默认，行为与旧版一致。
SELF_REPO=$(git -C "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd -P)" rev-parse --show-toplevel 2>/dev/null || true)
REPO=${MARKET_REPO:-${SELF_REPO:-/Volumes/2t/code/opencode-market}}
CAT=$HOME/.local/share/opencode-market-catalog   # dedicated catalog-branch checkout
CODE=$HOME/.local/share/opencode-market-code     # pinned origin/main code checkout
LOGD=$HOME/Library/Logs/opencode-market
STATED=$HOME/.local/share/opencode-market
STATEF=$STATED/diagnose-attempts.json
SWEEPF=$STATED/diagnose-sweep.stamp
HEALTHF=$STATED/diagnose-health.json
# verdicts whose push never landed — replayed into the next run's payload and
# fed back as evidence so the same keys aren't re-reviewed at LLM cost
SPOOL=$STATED/pending-verdicts.jsonl
# flag-delta assessments share the verdict durability model: emit→append
# here, push→catalog flag-assessments.jsonl, clear on success. ai:null
# lines (judge unavailable) do NOT count as assessed — flag-delta retries
# them next run and latest-by-at wins downstream.
ASSESS_SPOOL=$STATED/flag-assessments.jsonl
# flag-context per-flag AI pre-reads share the same durability model —
# emit→spool→push flag-contexts.jsonl, clear on success
CTX_SPOOL=$STATED/flag-contexts.jsonl
# concern-look agentic second-looks share it too — emit→spool→push
# concern-looks.jsonl. Advisory only: records never carry a verdict.
LOOK_SPOOL=$STATED/concern-looks.jsonl
# material-bundle deletions ride out on the same push as verdicts — the list
# is durable state like the spool: a failed push keeps it for next run's replay
RMF=$STATED/material-rm.list
mkdir -p "$LOGD" "$STATED"

log() { printf '%s [diagnose] %s\n' "$(date '+[%Y-%m-%d %H:%M:%S]')" "$*"; }

# merge a field into the health stamp — advisory, runs from $CODE so npx
# resolves tsx against the pinned checkout's node_modules
stamp_health() {
  (cd "$CODE" 2>/dev/null && HF="$HEALTHF" K="$1" V="$2" npx tsx -e '
import { readFileSync, writeFileSync } from "node:fs"
let h: Record<string, unknown> = {}
try { h = JSON.parse(readFileSync(process.env.HF!, "utf8")) } catch {}
h[process.env.K!] = process.env.V!
writeFileSync(process.env.HF!, JSON.stringify(h) + "\n")
' 2>/dev/null) || true
}

# publish the health stamp to the catalog branch — the local $HEALTHF is
# invisible to CI, so without this the watchdog/digest can never tell
# "worker alive + L0.5/LLM degraded" apart from "worker alive + healthy"
# (verdict commits prove a run happened; only this stamp carries l05/omlx).
# Publishes on signal change (l05/omlx/pushed/wrote-nonzero) or as a 24h
# heartbeat so the stamp's freshness check keeps working. Advisory: any
# failure retries on the next transition — a dead push path is already
# covered by the verdict-spool leg. Uses `git -C` everywhere so the caller's
# cwd ($CODE for the schema gate) is never disturbed.
HEALTH_PUB=$STATED/diagnose-health.published.json
publish_health() {
  [ -f "$HEALTHF" ] || return 0
  # freshness guard: only stamps from a run in the last 2h may publish —
  # a dead worker's stale file must not keep masquerading as live state
  python3 - "$HEALTHF" >/dev/null 2>&1 <<'PY' || return 0
import json,sys,datetime
h=json.load(open(sys.argv[1]))
at=datetime.datetime.fromisoformat(str(h.get('at','')).replace('Z','+00:00'))
sys.exit(0 if (datetime.datetime.now(datetime.timezone.utc)-at).total_seconds()<7200 else 1)
PY
  DECIDE=$(python3 - "$HEALTHF" "$HEALTH_PUB" 2>/dev/null <<'PY' || echo 0
import json,sys,datetime
try:
    h=json.load(open(sys.argv[1]))
    # sig normalizes wrote to "did this run write verdicts" — the PUBLISHED
    # stamp stores the raw count though, so normalize that side too: without
    # it `7 == True` is always False and every writing run republishes
    # instead of respecting the transition/24h gate.
    sig={'l05':h.get('l05'),'omlx':h.get('omlx'),'pushed':h.get('pushed'),'wrote':int(h.get('wrote',0))>0}
    try:
        p=json.load(open(sys.argv[2]))
        same=all(( (p.get(k,0) or 0) > 0 ) == v if k=='wrote' else p.get(k)==v for k,v in sig.items())
        age=(datetime.datetime.now(datetime.timezone.utc)-datetime.datetime.fromisoformat(str(p.get('publishedAt','')).replace('Z','+00:00'))).total_seconds()
        print(0 if (same and age<86400) else 1)
    except Exception:
        print(1)
except Exception:
    print(0)
PY
)
  [ "$DECIDE" = 1 ] || return 0
  local ok=0
  for i in 1 2 3; do
    git -C "$CAT" fetch -q --depth=1 origin +refs/heads/catalog:refs/remotes/origin/catalog \
      && git -C "$CAT" reset --hard origin/catalog -q || { sleep 3; continue; }
    # write the stamp AFTER reset — the file is tracked once published, so
    # reset --hard restores the OLD version and would wipe a pre-loop write
    # (first publish escaped this only because the file was still untracked)
    python3 - "$HEALTHF" "$CAT/diagnose-health.json" >/dev/null 2>&1 <<'PY' || { sleep 3; continue; }
import json,sys,datetime
h=json.load(open(sys.argv[1]))
h['publishedAt']=datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00','Z')
json.dump(h,open(sys.argv[2],'w'))
PY
    git -C "$CAT" add diagnose-health.json
    # identical stamp already on the branch → nothing to do but record it
    git -C "$CAT" diff --cached --quiet && { ok=1; break; }
    git -C "$CAT" commit -qm "diagnose: health $(date -u +%FT%TZ)" \
      && git -C "$CAT" push -q origin catalog && { ok=1; break; }
    sleep 3
  done
  [ "$ok" = 1 ] && cp "$CAT/diagnose-health.json" "$HEALTH_PUB" 2>/dev/null || true
}

# pause|resume —— 先处理开关再进正常流程:翻转"声明暂停"只需要 git,不该
# 等正在跑的诊断锁(最长 45min),也不需要 ai.env/LLM(恰恰是 LLM 挂了才
# 要声明暂停)。标志是 catalog 分支的 diagnose.paused——数据面开关,一次
# push 全局生效。消费端:watchdog 停摆腿跳过、docket 'none' 目标聚合成
# 积压总单、digest §⑤ 标注、本脚本每轮自跳过(见下)。
# 提交前缀故意用 'diagnose:' 而非 'ai-diagnose:'——watchdog 拿
# '--grep=^ai-diagnose:' 量"上次真实诊断落地",开关翻转不算 worker 活动。
case "${1:-}" in
  pause|resume)
    URL=${MARKET_GIT_URL:-$(git -C "$REPO" remote get-url origin 2>/dev/null || true)}
    [ -n "$URL" ] || { log "no remote URL — set MARKET_GIT_URL"; exit 1; }
    git -C "$CAT" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
      || git clone --depth=1 --single-branch --branch catalog "$URL" "$CAT" \
      || { log "catalog clone failed ($URL) — check auth/network"; exit 1; }
    git -C "$CAT" config user.name "market-bot"
    git -C "$CAT" config user.email "market-bot@users.noreply.github.com"
    FLAG=diagnose.paused
    for i in 1 2 3 4; do
      (cd "$CAT" && git fetch -q --depth=1 origin +refs/heads/catalog:refs/remotes/origin/catalog \
        && git reset --hard origin/catalog -q) \
        || { log "sync attempt $i failed"; sleep 3; continue; }
      # ask the REMOTE tip, not the worktree file: reset --hard never touches
      # untracked files, so a stray flag left by a crashed pause (written but
      # never committed) would report "already paused" while origin never
      # paused — and every diagnose run would self-skip on it forever.
      if [ "$1" = pause ]; then
        git -C "$CAT" cat-file -e "origin/catalog:$FLAG" 2>/dev/null && { log "already paused"; exit 0; }
        printf 'diagnose paused at %s%s\n' "$(date -u +%FT%TZ)" "${2:+ — $2}" > "$CAT/$FLAG"
      else
        git -C "$CAT" cat-file -e "origin/catalog:$FLAG" 2>/dev/null || { log "not paused"; exit 0; }
        rm -f "$CAT/$FLAG"
      fi
      (cd "$CAT" && git add -A "$FLAG" && ! git diff --cached --quiet) \
        || { log "flag already in desired state"; exit 0; }
      (cd "$CAT" && git commit -qm "diagnose: $1 ($(date -u +%FT%TZ))" && git push -q origin catalog) \
        && { log "$1 recorded on catalog branch"; exit 0; }
      log "push attempt $i failed"; sleep 3
    done
    log "$1 push failed after retries"; exit 1
    ;;
esac

# single-instance guard — launchd stacks runs when a slow tick overruns the
# hour; two runners double-burn the LLM and rebase-race on push. mkdir is
# atomic on macOS (no flock shipped). A SIGKILL'd/wedged run leaves the dir —
# without an age check every future tick skips forever (D-11). Runs are
# bounded (~45min LLM budget + prep), so a lock older than 2h is reclaimed —
# but ONLY when the recorded owner pid is actually gone: age alone can't tell
# a wedged-but-alive run (stuck in an uninterruptible wait) from a dead one,
# and stealing a live run's lock lets its EXIT trap rmdir the NEW owner's
# lock below → a third run starts → double LLM burn + push races.
LOCK=$STATED/diagnose.lock
if ! mkdir "$LOCK" 2>/dev/null; then
  AGE=$(( $(date +%s) - $(_mtime "$LOCK") ))
  OLD_PID=$(cat "$LOCK/pid" 2>/dev/null || true)
  OWNER_DEAD=0
  PROVEN_DEAD=0     # owner provably gone → reclaim now, no age gate
  case $OLD_PID in
    '') OWNER_DEAD=1 ;;                          # pre-pid-era lock, or crash before the write — unverifiable, age is the only evidence
    *[!0-9]*) OWNER_DEAD=1 ;;                    # corrupt pid file — unverifiable, age gates
    *)
      if kill -0 "$OLD_PID" 2>/dev/null; then
        # pid alive — but is it still OUR owner? kill -0 can't tell a live
        # ai-diagnose.sh from an unrelated process the OS recycled the pid
        # onto; the latter would pin this stale lock forever (every run sees
        # "owner alive" and skips → only the 48h watchdog is the backstop).
        # Args still naming the script count as a live owner — but only when
        # the process is actually a SHELL executing it: `vim ai-diagnose.sh`,
        # `tail -f ai-diagnose.log`-adjacent commands, or `git diff
        # ai-diagnose.sh` all carry the string in args without being the
        # owner, and would pin the stale lock until the editor closes.
        # comm is the executable basename ('bash' for shebang/explicit runs);
        # every POSIX-ish shell ends in 'sh'. Empty args/comm (ps failure)
        # stay conservative — treat as alive rather than risk stealing a
        # genuinely running diagnose's lock.
        OWNER_ARGS=$(ps -p "$OLD_PID" -o args= 2>/dev/null || true)
        # tr strips ps column padding — a trailing space would defeat the
        # *sh suffix match and read a live shell owner as dead (lock theft)
        OWNER_COMM=$(ps -p "$OLD_PID" -o comm= 2>/dev/null | tr -d '[:space:]' || true)
        if [ -z "$OWNER_ARGS" ] || [ -z "$OWNER_COMM" ]; then
          : # ps failed → conservative: treat as alive
        else
          case $OWNER_ARGS in
            *ai-diagnose.sh*)
              case $OWNER_COMM in
                *sh) : ;;
                *) OWNER_DEAD=1; PROVEN_DEAD=1 ;;   # pid recycled by a non-shell — original owner gone
              esac ;;
            *) OWNER_DEAD=1; PROVEN_DEAD=1 ;;       # pid recycled by something else — original owner gone
          esac
        fi
      else
        OWNER_DEAD=1; PROVEN_DEAD=1                # kill -0 ESRCH — a dead pid cannot hold a lock
      fi
      ;;
  esac
  # stale reclaim must be atomic: rmdir+mkdir lets a second reclaimer delete
  # the fresh lock the first just made (double-run + its trap later rmdir's
  # the winner's lock). mv IS atomic — the first rename takes the stale dir;
  # a loser's mv hits ENOENT after the winner's rename and falls through to
  # the skip branch like any live lock. The fresh mkdir is re-verified too:
  # a new contender can slip in between mv and mkdir and legitimately win.
  # Two staleness classes: PROVEN_DEAD reclaims immediately — a dead/recycled
  # pid provably holds nothing, so the old blanket 2h wait bought nothing but
  # 2h of skipped ticks after every killed run. Unverifiable owners (absent/
  # corrupt pid file) still need the age gate: a fresh lock's pid file may
  # simply not be written yet, and age is the only evidence there.
  RECLAIMED=0
  if { [ "$PROVEN_DEAD" = 1 ] || { [ "$AGE" -gt 900 ] && [ "$OWNER_DEAD" = 1 ]; } } \
     && mv "$LOCK" "$LOCK.stale.$$" 2>/dev/null && mkdir "$LOCK" 2>/dev/null; then
    RECLAIMED=1
    log "reclaimed stale lock (${AGE}s old${OLD_PID:+, owner pid $OLD_PID gone})"
  fi
  rm -rf "$LOCK.stale.$$" 2>/dev/null   # the dir now holds a pid file — rmdir can't
  [ "$RECLAIMED" = 1 ] || { log "another run in progress — skipping"; exit 0; }
fi
echo $$ > "$LOCK/pid" 2>/dev/null || true
# release on EVERY exit — the plain EXIT trap misses signals; explicit TERM/
# INT handlers exit with the conventional status so cleanup still runs and a
# normal kill never waits 2h for the stale-lock reclaimer. The rmdir is
# ownership-checked: after a stale reclaim the dir at $LOCK belongs to the
# NEW owner — an old run's late exit must not delete it.
trap 'rm -f "${TMPV:-}" "${PAY:-}" "${VVIEW:-}" "${VASSESS:-}" "${AMISS:-}" "${VCTX:-}" "${CMISS:-}" "${VLOOK:-}" "${LMISS:-}"; [ "$(cat "$LOCK/pid" 2>/dev/null)" = "$$" ] && { rm -f "$LOCK/pid"; rmdir "$LOCK"; }' EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

# launchd appends to fixed files forever — trim past 5MB, keep the tail
for f in "$LOGD/ai-diagnose.log" "$LOGD/ai-diagnose.err.log"; do
  [ -f "$f" ] && [ "$(_fsize "$f")" -gt 5242880 ] \
    && { tail -c 1048576 "$f" > "$f.t"; mv "$f.t" "$f"; }
done

ENVF=$HOME/.config/opencode-market/ai.env
[ -f "$ENVF" ] || { log "$ENVF missing — no LLM config, nothing to run"; exit 1; }
# a malformed env file can kill sourcing mid-run — syntax-check first so the
# failure names the file instead of dying on a bare '.'
bash -n "$ENVF" 2>/dev/null || { log "$ENVF has shell syntax errors — refusing to source it"; exit 1; }
set -a; . "$ENVF"; set +a
# HF_HOME only when the dir actually exists — pointing at a missing/external
# path makes the L0.5 model load fail silently inside the python subprocess.
# Say so loudly: an unmounted cache volume silently downgrades every run to
# LLM-only review and the health stamp is the only place that shows it.
# TRANSFORMERS_CACHE is a stale per-user var (in .zshrc for other tools) —
# transformers v5 warns on it and the L0.5 scorer spams a FutureWarning every
# cycle. Galvanize loads via GALVANIZE_DIR absolute path, not the cache root,
# so unsetting is safe and keeps runs identical regardless of the caller's
# interactive env.
unset TRANSFORMERS_CACHE
if [ -d /Volumes/2t/huggingface_tmp ]; then
  export HF_HOME=/Volumes/2t/huggingface_tmp
else
  log "HF cache /Volumes/2t/huggingface_tmp missing (volume unmounted?) — L0.5 injection screen will fail this run"
fi
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

# clone/push 只用远端 URL —— 本地路径 clone 的 origin 指向本地 repo,
# push 退出码 0 但远端永远收不到(假成功)。MARKET_GIT_URL 优先:launchd 的
# TCC 可能读不到外置卷上的开发 checkout,但远端 URL 不该因此拿不到。
URL=${MARKET_GIT_URL:-$(git -C "$REPO" remote get-url origin 2>/dev/null || true)}
if [ -z "$URL" ]; then
  log "no remote URL — set MARKET_GIT_URL in $ENVF (dev checkout $REPO unreadable from this context)"
  exit 1
fi
log "target: $URL (repo: $REPO)"

# pinned code checkout — the pipeline runs whatever origin/main has, never a
# dirty dev worktree. Separate dir from $REPO and $CAT. Deps re-install only
# when package-lock.json moved (.deps-stamp lives outside git's reach).
if ! git -C "$CODE" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git clone --depth=1 --single-branch --branch main "$URL" "$CODE" \
    || { log "code checkout clone failed ($URL) — check auth/network"; exit 1; }
fi
git -C "$CODE" remote get-url origin >/dev/null 2>&1 || git -C "$CODE" remote add origin "$URL"
[ "$(git -C "$CODE" remote get-url origin)" = "$URL" ] || git -C "$CODE" remote set-url origin "$URL"
# 浅抓取即可——两个 checkout 只读 tip,持久克隆全历史会无限膨胀(catalog
# 每次提交 ~14MB)。forced refspec 也让压缩/重写过的远端历史不会把同步卡死。
git -C "$CODE" fetch -q --depth=1 origin +refs/heads/main:refs/remotes/origin/main \
  || { log "code fetch failed (offline?) — exit 1, supervisor retries in RETRY"; exit 1; }
git -C "$CODE" reset -q --hard origin/main || { log "code checkout reset failed"; exit 1; }
LOCKHASH=$(shasum -a 256 "$CODE/package-lock.json" | cut -d' ' -f1)
if [ "$(cat "$CODE/.deps-stamp" 2>/dev/null)" != "$LOCKHASH" ]; then
  (cd "$CODE" && npm ci --no-audit --no-fund) >/dev/null \
    || { log "npm ci failed in $CODE — cannot run pinned pipeline"; exit 1; }
  echo "$LOCKHASH" > "$CODE/.deps-stamp"
fi

# dedicated catalog-branch checkout — separate from $REPO and $CODE so the
# branch's other writers (verify/digest/human) never share a worktree
if ! git -C "$CAT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  # classify BEFORE cloning: "remote unreachable" (auth/network → silent
  # retry) vs "branch genuinely absent" (pre-first-catalog → nothing to
  # review). The old code reported every failure as branch-not-found.
  if ! git ls-remote --exit-code --heads "$URL" refs/heads/catalog >/dev/null 2>&1; then
    git ls-remote "$URL" >/dev/null 2>&1 \
      || { log "cannot reach remote $URL (auth/network) — exit 1, supervisor retries in RETRY"; exit 1; }
    log "catalog branch not found on remote — nothing to review"; exit 0
  fi
  git clone --depth=1 --single-branch --branch catalog "$URL" "$CAT" \
    || { log "catalog clone failed ($URL) — check auth/network/disk"; exit 1; }
fi
git -C "$CAT" remote get-url origin >/dev/null 2>&1 || git -C "$CAT" remote add origin "$URL"
[ "$(git -C "$CAT" remote get-url origin)" = "$URL" ] || git -C "$CAT" remote set-url origin "$URL"
# repo-local identity — no global ~/.gitconfig is guaranteed in this context;
# without it every commit dies on "please tell me who you are" and verdicts
# spool forever. A fixed bot name also makes diagnose commits greppable for
# the watchdog probe (digest.yml looks for the '^ai-diagnose:' prefix).
git -C "$CAT" config user.name "market-bot"
git -C "$CAT" config user.email "market-bot@users.noreply.github.com"
cd "$CAT"
# 拿不到远端状态就不审:离线跑完 push 必败,verdict 只会被下一轮 reset 丢弃
git fetch -q --depth=1 origin +refs/heads/catalog:refs/remotes/origin/catalog \
  || { log "fetch failed (offline?) — exit 1, supervisor retries in RETRY"; exit 1; }
# reset 失败必须退出——没有 -e,失败会拿陈旧 index 审一遍,产出错配 verdict
git reset --hard origin/catalog -q || { log "reset failed — refusing to review stale state"; exit 1; }
# 声明暂停在数据面生效——本机也认它(防止"pause 了但忘了 launchd 还在跑"
# 继续空烧 LLM)。判 origin/catalog 上的真 flag 而非 worktree 文件:reset --hard
# 不清未跟踪文件,crash 残留的 stray diagnose.paused 会让本机永远自跳过
# (远端从未暂停)。翻转开关:`$0 pause|resume`(在脚本开头处理,不等诊断锁、
# 不需要 ai.env)。手动想强制跑:直接跑 pipeline/ai/diagnose.ts。
git cat-file -e origin/catalog:diagnose.paused 2>/dev/null \
  && { log "declared pause (catalog:diagnose.paused) — skipping; resume: $0 resume"; exit 0; }
touch ai-verdicts.jsonl

cd "$CODE"
# bounded per run — the queue drains over many hours, one launchd tick must not
# monopolise the LLM (3300 pending × ~1-2min each would run for days)
DIAGNOSE_LIMIT=${DIAGNOSE_LIMIT:-150}  # clean candidates run non-thinking (~5-15s/call) — 150/run ≈ 25-40min LLM, still under budget
DIAGNOSE_BUDGET=${DIAGNOSE_BUDGET:-45}   # minutes of LLM time per run
# BSD `mktemp -t name` appends X's itself; GNU requires ≥3 X's IN the
# template — a full path ending in X's is the only spelling both accept
TMPV=$(mktemp "${TMPDIR:-/tmp}/ai-verdicts.XXXXXXXX")
PAY=$(mktemp "${TMPDIR:-/tmp}/ai-payload.XXXXXXXX")
VVIEW=$(mktemp "${TMPDIR:-/tmp}/verdicts-view.XXXXXXXX")
VASSESS=$(mktemp "${TMPDIR:-/tmp}/assess-view.XXXXXXXX")
AMISS=$(mktemp "${TMPDIR:-/tmp}/assess-missing.XXXXXXXX")
VCTX=$(mktemp "${TMPDIR:-/tmp}/ctx-view.XXXXXXXX")
CMISS=$(mktemp "${TMPDIR:-/tmp}/ctx-missing.XXXXXXXX")
VLOOK=$(mktemp "${TMPDIR:-/tmp}/look-view.XXXXXXXX")
LMISS=$(mktemp "${TMPDIR:-/tmp}/look-missing.XXXXXXXX")

# diagnose must see spooled (un-pushed) verdicts as already-decided — else a
# push that failed last run triggers a second LLM review of the same keys
sort -u "$CAT/ai-verdicts.jsonl" "$SPOOL" > "$VVIEW" 2>/dev/null \
  || cp "$CAT/ai-verdicts.jsonl" "$VVIEW"   # no spool yet → view = branch file

# DIAGNOSE_FORCE: only truthy values pass --force ("0"/"false" must not count)
# build the args in an array — ${DIAGNOSE_NAME:+--name "$v"} word-splits a
# value containing whitespace into a stray positional ('a, b' → only 'a'
# reviewed, 'b' silently dropped)
# ${ARGS[@]+"${ARGS[@]}"} not "${ARGS[@]}": launchd runs this via #!/bin/bash
# = macOS bash 3.2, where nounset + an EMPTY array's "${a[@]}" is a fatal
# 'unbound variable' — every plain hourly run (no DIAGNOSE_NAME/FORCE) died
# here after all the prep work. The +-guard expands to zero args on empty
# and preserves each element (spaces included) on bash 3.2 AND 5.
ARGS=()
if [ -n "${DIAGNOSE_NAME:-}" ]; then ARGS+=(--name "$DIAGNOSE_NAME"); fi
case ${DIAGNOSE_FORCE:-} in ''|0|false|no) ;; *) ARGS+=(--force) ;; esac
# DIAGNOSE_LEGACY：已无作用（v3.5 起 legacy 默认入队，--include-legacy
# 成 no-op；要缩窄队列用 diagnose 的 --no-legacy）
case ${DIAGNOSE_LEGACY:-} in ''|0|false|no) ;; *) ARGS+=(--include-legacy) ;; esac

npx tsx pipeline/ai/diagnose.ts \
  --index "$CAT/index.json" --verdicts "$VVIEW" --out "$TMPV" \
  --pause-file "$CAT/diagnose.paused" \
  --limit "$DIAGNOSE_LIMIT" --budget "$DIAGNOSE_BUDGET" --state "$STATEF" \
  --sweep-state "$SWEEPF" --health "$HEALTHF" --material-rm "$RMF" \
  --spool "$SPOOL" \
  ${ARGS[@]+"${ARGS[@]}"} \
  || exit $?

# flag-delta: drift assessments for live entries carrying
# sec:repo-moved-since-release flags — compare evidence + rules + LLM judge,
# appended straight into ASSESS_SPOOL (durable per-emit like verdicts). Its
# view = catalog file ∪ unpushed spool so a failed push never re-burns the
# judge. Non-fatal by design: a delta failure must not block verdict pushes.
# Read the catalog-side assessments from the $CAT worktree file, NOT
# `git show origin/catalog:` — this runs with cwd=$CODE (pinned main-only
# checkout, no catalog ref), so git-show fails silently and the view comes
# out empty: every sweep then re-judges and re-pushes every assessment.
# $CAT was reset --hard to the fetched tip at run start, so its file == remote.
{ cat "$CAT/flag-assessments.jsonl" 2>/dev/null; cat "$ASSESS_SPOOL" 2>/dev/null; } \
  | sort -u > "$VASSESS" 2>/dev/null || : > "$VASSESS"
npx tsx pipeline/ai/flag-delta.ts \
  --index "$CAT/index.json" --verdicts "$VVIEW" \
  --assessments "$VASSESS" --spool "$ASSESS_SPOOL" --vspool "$SPOOL" \
  --limit "${FLAG_DELTA_LIMIT:-30}" \
  || log "flag-delta failed (non-fatal) — verdicts still push"

# flag-context: per-scan-flag AI pre-reads — fetch ±35 lines around each
# flagged line and ask the judge "去向本地还是外发" so the human spot-check
# starts from an answer instead of a raw code wall. Same durability model:
# spool→push flag-contexts.jsonl, ai:null retries, catalog∪spool view.
{ cat "$CAT/flag-contexts.jsonl" 2>/dev/null; cat "$CTX_SPOOL" 2>/dev/null; } \
  | sort -u > "$VCTX" 2>/dev/null || : > "$VCTX"
npx tsx pipeline/ai/flag-context.ts \
  --index "$CAT/index.json" --verdicts "$VVIEW" \
  --contexts "$VCTX" --spool "$CTX_SPOOL" \
  --limit "${FLAG_CONTEXT_LIMIT:-20}" \
  || log "flag-context failed (non-fatal) — verdicts still push"

# concern-look: second-look on AI-concern slots — a bounded reviewer
# (oneshot/opencode/devin backend) verifies the concern CLAIM the 32KB
# excerpt couldn't settle. Look records stay advisory unless they clear a
# release gate: supported claims write ai-look:concern (terminal HOLD);
# mechanical fetched dismissals and high-confidence evidence-complete
# behavioral dismissals write gated ai-look:pass. --vspool rides the same
# push as verdicts.
{ cat "$CAT/concern-looks.jsonl" 2>/dev/null; cat "$LOOK_SPOOL" 2>/dev/null; } \
  | sort -u > "$VLOOK" 2>/dev/null || : > "$VLOOK"
npx tsx pipeline/ai/concern-look.ts \
  --index "$CAT/index.json" --verdicts "$VVIEW" \
  --looks "$VLOOK" --spool "$LOOK_SPOOL" --vspool "$SPOOL" \
  --limit "${CONCERN_LOOK_LIMIT:-5}" \
  || log "concern-look failed (non-fatal) — verdicts still push"

# health stamp → catalog branch (transition/24h gated, advisory). CI's
# watchdog leg 5 and digest §⑤ read it there — the local file alone is
# invisible to them, and verdict commits can't express "alive but degraded"
publish_health

# push payload = this run's verdicts ∪ unreplayed spool — an empty TMPV no
# longer short-circuits when the spool still has lines waiting to land
sort -u "$TMPV" "$SPOOL" > "$PAY" 2>/dev/null || cp "$TMPV" "$PAY"

# schema-gate the payload before it reaches the append-only audit file — a
# hand-edited or disk-corrupted spool line would otherwise land verbatim on
# the branch (downstream parsers skip it, but the file stays dirty forever).
# Malformed LINES are dropped inside the gate; a nonzero exit means the gate
# itself crashed (tsx/schema import) — either way we proceed unfiltered
# rather than drop the whole payload: validation failure ≠ push failure.
PAY="$PAY" npx tsx -e '
import { AiVerdict } from "./src/schema.ts"
import { readFileSync, writeFileSync } from "node:fs"
const p = process.env.PAY!
const lines = readFileSync(p, "utf8").split("\n").filter(Boolean)
let bad = 0
const ok = lines.filter(l => { try { AiVerdict.parse(JSON.parse(l)); return true } catch { bad++; return false } })
if (bad) { console.error(`dropped ${bad} malformed payload line(s)`); writeFileSync(p, ok.join("\n") + (ok.length ? "\n" : "")) }
' || log "payload schema gate failed to run — pushing unfiltered"
# spool := the FILTERED pending payload — a malformed spool line would
# otherwise re-enter PAY every run, be dropped every run, and never land
# nor clear. Syncing also persists this run's verdicts BEFORE the push
# loop, so a SIGKILL mid-push replays them instead of re-burning the LLM.
cp "$PAY" "$SPOOL" 2>/dev/null \
  || log "WARN: spool sync failed ($SPOOL) — a failed push would lose this run's verdicts and re-burn the LLM next run"

# an assessment-only run (flag-delta emitted, diagnose idle) must still push —
# verdict emptiness alone is not "nothing to do"
[ -s "$PAY" ] || [ -s "$RMF" ] || [ -s "$ASSESS_SPOOL" ] || [ -s "$CTX_SPOOL" ] || [ -s "$LOOK_SPOOL" ] || { log "no new verdicts — idle (常驻等待请跑 bin/ai-diagnose-agent.sh)"; exit 0; }

# Replay push: verdicts live in $PAY, not the worktree — a failed push just
# means re-append onto the newest origin/catalog next attempt.
cd "$CAT"
for i in 1 2 3 4; do
  git fetch -q --depth=1 origin +refs/heads/catalog:refs/remotes/origin/catalog \
    || { log "fetch attempt $i failed"; sleep 3; continue; }
  git reset --hard origin/catalog -q || { log "reset attempt $i failed"; sleep 3; continue; }
  # "already landed" must be decided from the REMOTE file, not the local
  # staged diff: pause/resume shares this worktree WITHOUT the diagnose lock,
  # and its `reset --hard` can wipe a staged append — an empty diff then
  # masquerades as 'already pushed' and the whole payload (new verdicts +
  # spool) is silently dropped while the spool is cleared. Compute the
  # missing set once against origin/catalog, append exactly it, and let
  # push success/failure — never local git state — clear the spool.
  comm -13 <(git show origin/catalog:ai-verdicts.jsonl 2>/dev/null | sort -u) \
           <(sort -u "$PAY") > "$VVIEW"
  # parallel missing-set for flag-delta assessments — the remote file may not
  # exist yet (first push creates it); a spool line the remote already carries
  # is skipped so a succeeded-but-reported-failed push can't duplicate lines
  comm -13 <(git show origin/catalog:flag-assessments.jsonl 2>/dev/null | sort -u) \
           <(cat "$ASSESS_SPOOL" 2>/dev/null | sort -u) > "$AMISS"
  # same missing-set for flag-context pre-reads
  comm -13 <(git show origin/catalog:flag-contexts.jsonl 2>/dev/null | sort -u) \
           <(cat "$CTX_SPOOL" 2>/dev/null | sort -u) > "$CMISS"
  # and for concern-look second-look records
  comm -13 <(git show origin/catalog:concern-looks.jsonl 2>/dev/null | sort -u) \
           <(cat "$LOOK_SPOOL" 2>/dev/null | sort -u) > "$LMISS"
  [ -s "$VVIEW" ] || [ -s "$AMISS" ] || [ -s "$CMISS" ] || [ -s "$LMISS" ] || [ -s "$RMF" ] || { log "verdicts+assessments already on origin/catalog"; : > "$SPOOL"; : > "$ASSESS_SPOOL"; : > "$CTX_SPOOL"; : > "$LOOK_SPOOL"; stamp_health pushed already-landed; exit 0; }
  if [ -s "$AMISS" ]; then
    touch flag-assessments.jsonl
    [ -s flag-assessments.jsonl ] && [ -n "$(tail -c1 flag-assessments.jsonl)" ] && printf '\n' >> flag-assessments.jsonl
    cat "$AMISS" >> flag-assessments.jsonl
    git add flag-assessments.jsonl
  fi
  if [ -s "$CMISS" ]; then
    touch flag-contexts.jsonl
    [ -s flag-contexts.jsonl ] && [ -n "$(tail -c1 flag-contexts.jsonl)" ] && printf '\n' >> flag-contexts.jsonl
    cat "$CMISS" >> flag-contexts.jsonl
    git add flag-contexts.jsonl
  fi
  if [ -s "$LMISS" ]; then
    touch concern-looks.jsonl
    [ -s concern-looks.jsonl ] && [ -n "$(tail -c1 concern-looks.jsonl)" ] && printf '\n' >> concern-looks.jsonl
    cat "$LMISS" >> concern-looks.jsonl
    git add concern-looks.jsonl
  fi
  if [ -s "$VVIEW" ]; then
    touch ai-verdicts.jsonl
    # a remote file whose last byte isn't '\n' would fuse its last line with
    # the first appended line — two verdicts lost inside one malformed blob
    # that the append-only gate never re-checks. Normalize before appending.
    [ -s ai-verdicts.jsonl ] && [ -n "$(tail -c1 ai-verdicts.jsonl)" ] && printf '\n' >> ai-verdicts.jsonl
    # append only lines the remote still lacks — a push that succeeded but
    # reported failure must not produce duplicate verdict lines next attempt
    cat "$VVIEW" >> ai-verdicts.jsonl
    git add ai-verdicts.jsonl
  fi
  # replay material-bundle deletions inside the retry loop — the reset --hard
  # above resurrects them each attempt, so the durable list is the only place
  # they survive. Stale after a run? Next run's GC re-detects and re-lists.
  if [ -s "$RMF" ]; then
    while IFS= read -r f; do case "$f" in */*) continue ;; esac; rm -f "material/$f"; done < "$RMF"
    git add -A -- material 2>/dev/null || true
  fi
  # nothing staged = remote already carries the verdicts AND the cleanup —
  # without this check a cleanup-only run would hit 4 "nothing to commit"
  # failures and misreport the push as lost
  if git diff --cached --quiet; then
    log "nothing new to push — remote already carries verdicts+assessments+cleanup"
    : > "$SPOOL"; : > "$ASSESS_SPOOL"; : > "$CTX_SPOOL"; : > "$LOOK_SPOOL"; : > "$RMF"; stamp_health pushed already-landed; exit 0
  fi
  git commit -qm "ai-diagnose: $(date '+%F %H:%M')" \
    || { log "commit attempt $i failed"; sleep 3; continue; }
  git push -q origin catalog && { : > "$SPOOL"; : > "$ASSESS_SPOOL"; : > "$CTX_SPOOL"; : > "$LOOK_SPOOL"; : > "$RMF"; stamp_health pushed ok; exit 0; }
  log "push attempt $i failed"; sleep 3
done
# push never landed — keep the payload for the next run instead of burning
# the LLM again; diagnose reads it via VVIEW so the keys stay decided
cp "$PAY" "$SPOOL"
stamp_health pushed spooled
log "verdicts NOT pushed — spooled $(wc -l < "$SPOOL" | tr -d ' ') lines for next run's replay (fail-closed, no LLM waste)"
exit 1
