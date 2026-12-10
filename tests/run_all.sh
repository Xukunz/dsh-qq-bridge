#!/usr/bin/env bash
# dsh-qq-bridge 离线回归入口（质量门 G1–G7 的唯一证据命令）。
#
#   bash tests/run_all.sh              # 跑全部 tests/**/*.test.mjs
#   bash tests/run_all.sh --self-test  # 额外验证「失败会被报出来」（退出码语义自检）
#   bash tests/run_all.sh p1/config    # 只跑名字匹配的用例
#
# 约定：全部离线——不联网、不发 QQ 消息、不重启容器；任一用例失败 → 退出码非 0。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

FILTER=""
SELF_TEST=0
for arg in "$@"; do
  case "$arg" in
    --self-test) SELF_TEST=1 ;;
    *) FILTER="$arg" ;;
  esac
done

mapfile -t TESTS < <(find tests -name '*.test.mjs' -not -path 'tests/tmp/*' | sort)
mapfile -t PY_TESTS < <(find tests -name 'test_*.py' -not -path 'tests/tmp/*' | sort)
if [ -n "$FILTER" ]; then
  mapfile -t TESTS < <(printf '%s\n' "${TESTS[@]}" | grep -- "$FILTER")
fi

if [ "${#TESTS[@]}" -eq 0 ] && [ "${#PY_TESTS[@]}" -eq 0 ]; then
  echo "没有匹配的用例（filter='$FILTER'）" >&2
  exit 2
fi

TOTAL=$(( ${#TESTS[@]} + ${#PY_TESTS[@]} ))
echo "== dsh-qq-bridge 离线回归：$TOTAL 个用例文件（node ${#TESTS[@]} / python ${#PY_TESTS[@]}）=="
failed=0
passed_files=0
for t in "${TESTS[@]}"; do
  echo
  echo "--- $t"
  if timeout 120 node "$t"; then
    passed_files=$((passed_files + 1))
  else
    rc=$?
    echo "!!! $t 失败（退出码 $rc）"
    failed=$((failed + 1))
  fi
done
for t in "${PY_TESTS[@]}"; do
  echo
  echo "--- $t"
  if timeout 120 python3 "$t"; then
    passed_files=$((passed_files + 1))
  else
    rc=$?
    echo "!!! $t 失败（退出码 $rc）"
    failed=$((failed + 1))
  fi
done

echo
echo "== 汇总：$passed_files/$TOTAL 个用例文件通过，$failed 个失败 =="

if [ "$SELF_TEST" -eq 1 ]; then
  echo
  echo "--- 自检：故意失败的用例必须让本脚本以非 0 退出"
  tmp="tests/tmp/self-test-$$.test.mjs"
  mkdir -p tests/tmp
  cat > "$tmp" <<'EOF'
import { test, eq, runAll } from '../../tests/harness.mjs';
test('SELFTEST 故意失败', () => { eq(1, 2, '这是自检用的失败'); });
await runAll();
EOF
  if node "$tmp" >/dev/null 2>&1; then
    echo "!!! 自检失败：故意失败的用例竟然返回 0"
    rm -f "$tmp"
    exit 1
  fi
  rm -f "$tmp"
  rmdir tests/tmp 2>/dev/null || true
  echo "自检通过：失败用例会返回非 0"
fi

[ "$failed" -eq 0 ] || exit 1
exit 0
