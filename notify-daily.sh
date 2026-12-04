#!/usr/bin/env bash
# ===============================================================
# notify-daily.sh — 每天只发一次失败通知
#
# 用法与 notify.sh 完全相同：
#   bash notify-daily.sh "标题" "正文"
#
# 为什么要这个：
#   bluemap-keepalive 每 9 分钟跑一次，checkin 每 30 分钟跑一次。
#   一旦持续失败（比如 API key 失效），飞书会被同样的告警刷屏。
#   限制成一天一次，收到一条就知道"今天这东西坏了"，够了。
#
# 原理：
#   发通知前查 GitHub API，看这个 workflow 今天（北京时间）
#   是否已有 completed 且 failure 的 run。有就跳过，没有就发。
#
#   failure() 步骤执行时，当前 run 还在 in_progress，
#   不会被 status=completed 查出来 —— 所以查到的都是"之前的"失败。
#
# 两个坑（实测踩出来的）：
#   1. GitHub API 忽略 conclusion 过滤参数
#      传 conclusion=failure 返回的却全是 success。
#      所以只用 status=completed，然后本地数 failure 的数量。
#   2. 不依赖 python3 —— notify.sh 是零依赖的，这里也保持一致。
#      用 grep -o 数 "conclusion":"failure" 出现次数即可。
#
# 依赖：
#   · GITHUB_TOKEN        Actions 自动提供，需 workflow 有 actions: read 权限
#   · 非 Actions 环境    跳过节流直接发（方便本地测试）
#
# 取舍：
#   第一条通知若发送失败（webhook 临时挂了），当天不再重试。
#   但 webhook 挂了本来就发不出去，可接受。
# ===============================================================

set -uo pipefail

TITLE="${1:-通知}"
BODY="${2:-}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# 非 Actions 环境直接发
if [ -z "${GITHUB_TOKEN:-}" ] || [ -z "${GITHUB_RUN_ID:-}" ] || [ -z "${GITHUB_REPOSITORY:-}" ]; then
  echo "[notify-daily] 非 Actions 环境，跳过节流，直接发送"
  bash "$HERE/notify.sh" "$TITLE" "$BODY"
  exit 0
fi

# 北京时间"今天 0 点"的 UTC 时间
TODAY_START=$(TZ=Asia/Shanghai date -d 'today 00:00:00' -u +'%Y-%m-%dT%H:%M:%SZ' 2>/dev/null)
if [ -z "$TODAY_START" ]; then
  echo "[notify-daily] 无法确定今天起点，跳过节流"
  bash "$HERE/notify.sh" "$TITLE" "$BODY"
  exit 0
fi

# 查今天已完成的 run
#   status=completed  生效
#   conclusion=failure 会被 API 忽略，不传，本地数
#   created=>=xxx     URL 编码 %3E%3D
API="https://api.github.com/repos/${GITHUB_REPOSITORY}/actions/runs"
RESP=$(curl -sS -m 25 \
  -H "Authorization: Bearer ${GITHUB_TOKEN}" \
  -H "Accept: application/vnd.github+json" \
  -H "X-GitHub-Api-Version: 2022-11-28" \
  "${API}?status=completed&created=%3E%3D${TODAY_START}&per_page=100" 2>&1) || RESP=''

if [ -z "$RESP" ] || ! printf '%s' "$RESP" | grep -q '"total_count"'; then
  echo "[notify-daily] API 异常，保守起见直接发送"
  bash "$HERE/notify.sh" "$TITLE" "$BODY"
  exit 0
fi

# 数今天已有多少个 failure 的 run（当前 run 还在 in_progress，不会被查到）
PRIOR=$(printf '%s' "$RESP" | grep -o '"conclusion"[[:space:]]*:[[:space:]]*"failure"' | wc -l | tr -d ' ')

if [ "$PRIOR" -gt 0 ]; then
  echo "[notify-daily] 今天已有 $PRIOR 次失败，跳过（每天只通知一次）"
  exit 0
fi

echo "[notify-daily] 今天首次失败，发送通知"
bash "$HERE/notify.sh" "$TITLE" "$BODY"
