#!/usr/bin/env bash
# ===============================================================
# notify.sh — 发送飞书通知
#
# 用法：
#   bash notify.sh "标题" "正文"
#
# 环境变量：
#   FEISHU_WEBHOOK   飞书自定义机器人地址（必填，没配就静默跳过）
#
# 退出码永远是 0 —— 通知失败不应该让整个任务失败。
#
# ===============================================================
# 两个坑
# ===============================================================
#
# 1. 飞书失败时也返回 HTTP 200
#    真正要看的是响应体里的 code 字段：
#      {"code":0,"msg":"success"}      成功
#      {"code":9499,"msg":"Bad Request"} 失败
#    只判断 HTTP 状态码会把失败当成功。
#
# 2. 用 PowerShell 的 curl 发会返回 9499
#    同样的 JSON 用 bash curl 就正常。是 PowerShell 的编码问题。
#    这个脚本跑在 ubuntu-latest 上，没有这个问题。
#
# 3. JSON 转义不要依赖 python3
#    最初用 python3 -c 'json.dumps(...)' 做转义，本地 Git bash 没有
#    python3，转义直接失败，发出去的 JSON 是坏的，飞书回 9499。
#    改用纯 bash 的字符串替换，零依赖。
# ===============================================================

set -uo pipefail

TITLE="${1:-通知}"
BODY="${2:-}"

if [ -z "${FEISHU_WEBHOOK:-}" ]; then
  echo "[notify] FEISHU_WEBHOOK 未配置，跳过通知"
  exit 0
fi

# ---------------------------------------------------------------
# JSON 字符串转义（纯 bash，零依赖）
#
# 顺序很重要：反斜杠必须最先处理，否则会把后面转义产生的
# 反斜杠再转一遍，变成 \\\\n 这种坏东西。
# ---------------------------------------------------------------
json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"        # \  →  \\
  s="${s//\"/\\\"}"        # "  →  \"
  s="${s//$'\r'/}"         # 去掉 CR，避免 \r\n 变成 \r\\n
  s="${s//$'\n'/\\n}"      # 换行 → \n
  s="${s//$'\t'/\\t}"      # 制表符 → \t
  printf '%s' "$s"
}

esc_title=$(json_escape "$TITLE")
esc_body=$(json_escape "$BODY")

payload=$(cat <<EOF
{
  "msg_type": "post",
  "content": {
    "post": {
      "zh_cn": {
        "title": "$esc_title",
        "content": [
          [{"tag": "text", "text": "$esc_body"}]
        ]
      }
    }
  }
}
EOF
)

# ---------------------------------------------------------------
# 发送（最多 3 次）
# ---------------------------------------------------------------
for attempt in 1 2 3; do
  resp=$(curl -sS -m 20 -X POST "$FEISHU_WEBHOOK" \
    -H "Content-Type: application/json" \
    -d "$payload" 2>&1) || resp=""

  # 检查业务码而不是 HTTP 状态码
  if printf '%s' "$resp" | grep -qE '"code"[[:space:]]*:[[:space:]]*0|"StatusCode"[[:space:]]*:[[:space:]]*0'; then
    echo "[notify] 已发送: $TITLE"
    exit 0
  fi

  echo "[notify] 第 $attempt 次失败: $(printf '%s' "$resp" | head -c 200)"
  [ "$attempt" -lt 3 ] && sleep 2
done

echo "[notify] 三次都失败，放弃（不影响主任务）"
echo "[notify] 实际发送的 payload: $(printf '%s' "$payload" | head -c 400)"
exit 0
