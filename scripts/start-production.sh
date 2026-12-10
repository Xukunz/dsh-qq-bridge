#!/usr/bin/env bash
# 生产启动：独立 DSH 实例（qq-chat preset + MCP 守卫）+ dsh-qq-bridge。
# 用法：bash scripts/start-production.sh          # 启动（幂等）
#       bash scripts/start-production.sh stop     # 停止
set -uo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
RT="$ROOT/.runtime"
DSH_BIN="${DSH_BIN:-$(command -v dsh || true)}"
if [ -z "$DSH_BIN" ]; then echo "找不到 dsh：请全局安装 @deepseek-ai/dsh，或用 DSH_BIN=/path/to/dsh 指定" >&2; exit 1; fi
# WebUI 监听：默认只绑回环；需要局域网访问时设 DSH_HOST=0.0.0.0 且 DSH_TRUSTED_HOST=<局域网IP:端口>
DSH_HOST="${DSH_HOST:-127.0.0.1}"
DSH_TRUSTED_HOST="${DSH_TRUSTED_HOST:-}"
DSH_HOME="$RT/dsh-home"
BRIDGE_PID="$RT/bridge.pid"
DSH_PID="$RT/dsh.pid"

# 进程存活且确实是目标进程（pid 可能被复用 → 必须比对 cmdline，否则会误判"已在运行"）
alive() {
  local pid="$1" pat="$2"
  [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null || return 1
  tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q "$pat"
}
stop_one() {
  local f="$1"
  [ -f "$f" ] || return 0
  local pid; pid="$(cat "$f" 2>/dev/null || true)"
  if alive "$pid" "src/main.js"; then kill "$pid" 2>/dev/null; sleep 1; fi
  rm -f "$f"
}

if [ "${1:-}" = "stop" ]; then
  stop_one "$BRIDGE_PID"
  echo "bridge stopped"
  stop_one "$DSH_PID"
  echo "dsh stopped"
  exit 0
fi

mkdir -p "$RT/state"
chmod 700 "$RT/state" 2>/dev/null || true

# 1) 独立 DSH 实例（3081）
if alive "$(cat "$DSH_PID" 2>/dev/null || true)" "--profile web"; then
  echo "DSH 已在运行 (pid $(cat "$DSH_PID"))"
else
  DSH_ARGS=(--profile web --port 3081 --no-open --host "$DSH_HOST")
  [ -n "$DSH_TRUSTED_HOST" ] && DSH_ARGS+=(--trusted-host "$DSH_TRUSTED_HOST")
  DSH_HOME="$DSH_HOME" setsid nohup "$DSH_BIN" "${DSH_ARGS[@]}" \
    > "$RT/dsh.log" 2>&1 < /dev/null &
  echo $! > "$DSH_PID"
  echo "DSH 启动中 (pid $(cat "$DSH_PID"))"
fi
for _ in $(seq 1 120); do
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 1 http://127.0.0.1:3081/ 2>/dev/null || true)
  [ "$code" = "401" ] && break
  sleep 0.5
done

# 2) 桥接
if alive "$(cat "$BRIDGE_PID" 2>/dev/null || true)" "src/main.js"; then
  echo "bridge 已在运行 (pid $(cat "$BRIDGE_PID"))"
else
  QQ_BRIDGE_CONFIG="$ROOT/config.json" setsid nohup node src/main.js > "$RT/bridge.log" 2>&1 < /dev/null &
  echo $! > "$BRIDGE_PID"
  echo "bridge 启动中 (pid $(cat "$BRIDGE_PID"))"
fi
for _ in $(seq 1 60); do
  grep -q "桥接已启动" "$RT/bridge.log" 2>/dev/null && break
  sleep 0.5
done
echo "就绪：DSH http://127.0.0.1:3081 · 桥接 OneBot WS 端口见 config.json 的 onebot.listenPort（默认 31400）"
