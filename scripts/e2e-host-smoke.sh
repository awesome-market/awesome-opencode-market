#!/bin/bash
# Host smoke: verify the market plugin loads in a real opencode server env,
# and — since the 2.6 migration — that the server-plugin RPC surface answers
# (the desktop GUI is a pure view layer over these methods; a plugin that
# loads but never registers RPC leaves the desktop panel empty).
# Usage: scripts/e2e-host-smoke.sh [plugin-dir]
set -e
PLUGIN=${1:-/Volumes/2t/code/opencode-market/plugins/market}
H=$(mktemp -d); trap 'kill %1 2>/dev/null; rm -rf "$H"' EXIT
mkdir -p "$H/.config/opencode"
cat > "$H/.config/opencode/opencode.json" <<J
{"plugins":["$PLUGIN"]}
J
export XDG_CONFIG_HOME="$H/.config" XDG_DATA_HOME="$H/data" XDG_CACHE_HOME="$H/cache"
opencode serve --port 0 > "$H/serve.out" 2>&1 &
for i in $(seq 1 20); do grep -q "server listening" "$H/serve.out" 2>/dev/null && break; sleep 0.5; done
PORT=$(sed -n 's/.*127.0.0.1:\([0-9]*\).*/\1/p' "$H/serve.out" | head -1)
PW=$(sed -n 's/server password //p' "$H/serve.out" | head -1)
[ -z "$PORT" ] && { echo "FAIL: serve never listened"; cat "$H/serve.out"; exit 1; }
curl -s -u "opencode:$PW" -o /dev/null "http://127.0.0.1:$PORT/api/plugin"
sleep 1
grep -q "loading plugin.*opencode-market\|loading plugin.*$PLUGIN" "$H/data/opencode/log/opencode.log" \
  && echo "PASS: market plugin loaded" || { echo "FAIL: no loading line"; tail -5 "$H/data/opencode/log/opencode.log"; exit 1; }

# RPC surface: plugins activate asynchronously — poll instead of assuming.
# input must wrap the payload in {"input": ...}; a missing registration
# answers rpc.unavailable until activation lands.
ok=""
for i in $(seq 1 20); do
  body=$(curl -s -u "opencode:$PW" -X POST -H 'content-type: application/json' \
    -d '{"input":{}}' "http://127.0.0.1:$PORT/api/rpc/opencode-market/indexOutcome" || true)
  case "$body" in
    *'"output"'*) ok=1; break ;;
    *rpc.unavailable*) sleep 0.5 ;;
    *) break ;;
  esac
done
[ -n "$ok" ] && echo "PASS: rpc indexOutcome answers ($body)" \
  || { echo "FAIL: rpc indexOutcome never answered — got: $body"; exit 1; }

# installed(): the inventory is the one method that touches no network —
# it must return versions/extras/degraded even in the throwaway HOME
inv=$(curl -s -u "opencode:$PW" -X POST -H 'content-type: application/json' \
  -d '{"input":{"names":[]}}' "http://127.0.0.1:$PORT/api/rpc/opencode-market/installed" || true)
case "$inv" in
  *'"versions"'*'"degraded"'*) echo "PASS: rpc installed returns an inventory" ;;
  *) echo "FAIL: rpc installed malformed — got: ${inv:0:200}"; exit 1 ;;
esac
