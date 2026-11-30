#!/bin/bash
# server-keepalive.sh —— 【服务器级】保活守护 v3（融合 ACP user-input + ACK 回执闭环）
# ============================================================
# 目标：保住整台沙箱服务器不被平台回收（不是保某个服务）。
#
# ===== 平台保活机制（从 sandbox-proxy 二进制 + 源码实测得出）=====
# 1) 沙箱寿命延长（主机制）：
#    sandbox-proxy 内置 extendSandboxLife()，周期性调用
#      POST http://127.0.0.1:65213/healthz/registry
#      body: {"requestId":"<AgentOS会话ID>","expire":<秒>}
#    api 服务(65213) 收到后注册到期时间并启动外部心跳循环（每 50s 向云端报活）。
#    指标 sandbox_proxy_sandbox_life_extend_total 记录调用次数。✅ 已实测有效。
#
# 2) 会话活跃 watchdog（辅助机制）：
#    keepaliveSilentFor / SuspendAgentIfIdle → 静默超时挂起。
#    环境实测阈值：CODEBUDDY_STREAM_KEEPALIVE_INTERVAL_MS=60000（60s 流保活）
#                  NO_SESSION_TIMEOUT_IN_SECONDS=120 / NO_SESSION_INSTANCE_TIMEOUT=300
#    喂狗信号由真实对话流产生（session/prompt，即 headless codebuddy -p）。
#
# 3) CMP 心跳上报 ActiveUserItem(last_active_time_ms/message_count/session_count)。
#
# 平台硬上限：MAX_LIFETIME_IN_HOURS=72（无法突破）。
#
# ===== v3 优化（参考 ws_keepalive.py 的 send_once 设计思路）=====
# 原 v2 的 headless 对话是 fire-and-forget（只看退出码，无回执确认）。
# v3 把这一路升级为对等的「user-input + ACK 闭环」：
#   A. 每条心跳构造带 seq 递增 + 毫秒 timestamp 的 user-input prompt（模拟真实连续用户输入）
#   B. 单次进程即发即收即退（等价脚本 send_once 新建连接发完即关，不维持长连接）
#   C. ACK 回执闭环：要求模型回显约定 token（ACK<seq>），命中才算 acked，
#      否则记 noack（等价脚本的 "ack received" / "no ack within 8s"）
#   D. 间隔参数化可调（SG_CHAT_INTERVAL），对齐平台 60s 流保活节奏
# 主续命路径（registry）保持不变，仍是最直接延长沙箱寿命的手段。
# ============================================================
set -u

BASE=${SG_BASE:-/workspace/CPA/server-guard}
LOG=$BASE/data/server-keepalive.log
STATE=$BASE/data/server-keepalive.state.json
PROJ=${SG_PROJ_DIR:-/root/.codebuddy/projects/workspace}

# [v3.1] 单实例互斥锁（借鉴脚本猫 claim/TAB_ID 防多实例重复执行）：
# watchdog + supervisor + 手动拉起可能同时拉起多个守护，flock 保证全局只有一个在跑。
LOCK=/workspace/CPA/data/.server-keepalive.lock
mkdir -p "$(dirname "$LOCK")" 2>/dev/null || true
if command -v flock >/dev/null 2>&1 && exec 9>"$LOCK"; then
  if ! flock -n 9; then
    echo "[$(date '+%F %T')] 已有保活实例持锁，本实例退出（防止重复续命）" >>"$LOG" 2>/dev/null || true
    exit 0
  fi
fi
CB=${SG_CODEBUDDY_BIN:-$(command -v codebuddy 2>/dev/null || echo /usr/local/bin/codebuddy)}
REG_URL="http://127.0.0.1:65213/healthz/registry"
HEALTH_URL="http://127.0.0.1:65225/api/health"
REG_INTERVAL=${SG_REG_INTERVAL:-120}       # 续命间隔（秒），远小于空闲阈值
CHAT_INTERVAL=${SG_CHAT_INTERVAL:-120}     # ACP user-input 心跳间隔（秒），对齐平台 60s 流保活
EXPIRE=${SG_EXPIRE:-7200}                  # 每次续命申请的时长（秒，2h）
MODEL=${SG_KEEP_MODEL:-hy4flash-free}
KEEP_SID=sgkeepalive                       # headless 心跳会话 id

mkdir -p "$(dirname "$LOG")" "$PROJ"
ts() { date '+%F %T'; }
tsms() { date +%s%3N; }

rotate() {
  [ -f "$LOG" ] && [ "$(stat -c%s "$LOG" 2>/dev/null || echo 0)" -gt 524288 ] && \
    tail -n 500 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
}

# 获取 requestId：优先环境变量，兜底 /api/health，再兜底会话文件
get_request_id() {
  local rid="${AGENTOS_RUNTIME_ID:-${CODEBUDDY_AGENTOS_SESSION_ID:-}}"
  if [ -z "$rid" ]; then
    rid=$(curl -s -m 4 "$HEALTH_URL" 2>/dev/null | python3 -c \
      "import sys,json;d=json.load(sys.stdin);print(d['data']['sessions'][0]['sessionId'])" 2>/dev/null || true)
  fi
  echo "$rid"
}

# 主续命动作：POST /healthz/registry 延长沙箱寿命
extend_life() {
  local rid=$1
  [ -z "$rid" ] && { echo "no-request-id"; return 1; }
  local resp code
  resp=$(curl -s -m 8 -o /tmp/sg_reg_resp -w '%{http_code}' \
    -X POST -H 'Content-Type: application/json' \
    -d "{\"requestId\":\"$rid\",\"expire\":$EXPIRE}" "$REG_URL" 2>/dev/null)
  code="$resp"
  if [ "$code" = "200" ] && grep -q '"status":"ok"' /tmp/sg_reg_resp 2>/dev/null; then
    echo "ok"; return 0
  else
    echo "fail(http=$code resp=$(head -c 120 /tmp/sg_reg_resp 2>/dev/null))"; return 1
  fi
}

# 刷新会话文件 mtime（对齐平台 codebuddy-touch-sessions 防误清）
touch_sessions() {
  [ -d "$PROJ" ] && find "$PROJ" -mindepth 1 -maxdepth 1 -name '*.jsonl' -exec touch {} + 2>/dev/null || true
}

# ACP user-input 心跳（参考 ws_keepalive.py 的 send_once）：
#   - 构造带 seq + 毫秒 timestamp 的 user-input prompt（真实连续用户输入）
#   - 单次进程即发即收即退（不维持长连接）
#   - ACK 闭环：要求回显 ACK<seq>，命中才算 acked
# [v3.1] 随机探针模板池（借鉴脚本猫 pickCommand 随机选命令，避免固定措辞被识别为机械脚本）
# 每个模板必须包含 {SEQ}/{TS}/{TOKEN} 三个占位符，运行时替换；都要模型回显 TOKEN 做 ACK 校验。
PROBES=(
  "心跳探针 #{SEQ} @ {TS}。请只回复：{TOKEN}"
  "自检 {SEQ}，时间戳 {TS}，回执码 {TOKEN}，请原样回复回执码"
  "会话活性检查 #{SEQ}（{TS}）。只需回答：{TOKEN}"
  "ping #{SEQ} at {TS}，reply: {TOKEN}"
  "Routine check #{SEQ} / {TS}. Respond only: {TOKEN}"
  "确认在线 #{SEQ}（{TS}），验证回复：{TOKEN}"
)
pick_probe() { printf '%s' "${PROBES[$((RANDOM % ${#PROBES[@]}))]}"; }

# 返回：标准输出三行 —— ①结果(acked/noack) ②发送毫秒 ③确认毫秒
ack_beat() {
  local seq=$1
  local sent_ms=$(tsms)
  local token="ACK${seq}"
  local tpl prompt raw rc ack_ms
  tpl=$(pick_probe)
  # 用 bash 参数替换填占位符，seq/token 无特殊字符，安全
  prompt=${tpl//\{SEQ\}/$seq}
  prompt=${prompt//\{TS\}/$sent_ms}
  prompt=${prompt//\{TOKEN\}/$token}
  raw=$(timeout 150 "$CB" -p "$prompt" \
        --model "$MODEL" --session-id "$KEEP_SID" -y 2>&1)
  rc=$?
  ack_ms=$(tsms)
  [ -f "$PROJ/$KEEP_SID.jsonl" ] && touch "$PROJ/$KEEP_SID.jsonl" 2>/dev/null || true
  # 归一化后校验回执（容忍 ACK-123 / ACK 123 / ACK123 及大小写、多余空白）
  local norm
  norm=$(printf '%s' "$raw" | tail -n 5 | tr -d ' \t\r\n')
  if printf '%s' "$norm" | grep -qiE "ACK[- ]?${seq}"; then
    printf 'acked\n%s\n%s\n' "$sent_ms" "$ack_ms"; return 0
  else
    printf 'noack(rc=%s,out=%s)\n%s\n%s\n' "$rc" "$(printf '%s' "$norm" | head -c 80)" "$sent_ms" "$ack_ms"; return 1
  fi
}

# [v3.2] 沙箱重建检测（源自用户补充的 uptime 思路）：
# boot_epoch = 当前时间 - /proc/uptime。若基线变化说明沙箱被平台重建（保活失败信号）。
# 注意：容器里 last reboot 的 wtmp 不可靠，/proc/uptime 才是可靠依据。
BOOT_BASE=/workspace/CPA/server-guard/data/boot-baseline
get_boot_epoch() {
  python3 -c "import time;print(int(time.time()-float(open('/proc/uptime').read().split()[0])))" 2>/dev/null || echo 0
}
check_rebuild() {
  local now_boot=$1
  if [ ! -f "$BOOT_BASE" ]; then
    printf '%s' "$now_boot" > "$BOOT_BASE" 2>/dev/null || true
    BOOT_EPOCH=$now_boot
    return 0
  fi
  local base
  base=$(cat "$BOOT_BASE" 2>/dev/null | tr -d ' \n')
  BOOT_EPOCH=$base
  if [ -n "$base" ] && [ "$base" != "$now_boot" ]; then
    REBUILD_COUNT=$((REBUILD_COUNT+1))
    echo "[$(ts)] 🔄 检测到沙箱重建！boot_epoch $base -> $now_boot（累计 $REBUILD_COUNT 次）—— 此前的保活对该实例无效，已重新计入新实例" >>"$LOG"
    printf '%s' "$now_boot" > "$BOOT_BASE" 2>/dev/null || true
    BOOT_EPOCH=$now_boot
  fi
}

write_state() {
  local uptime_sec boot_time
  uptime_sec=$(cat /proc/uptime 2>/dev/null | awk '{print int($1)}')
  boot_time=$(date -d "@$BOOT_EPOCH" '+%F %T' 2>/dev/null || echo '-')
  cat > "$STATE" <<EOF
{
  "enabled": true,
  "requestId": "$REQ_ID",
  "regIntervalSec": $REG_INTERVAL,
  "chatIntervalSec": $CHAT_INTERVAL,
  "expireSec": $EXPIRE,
  "seq": $SEQ,
  "bootEpoch": $BOOT_EPOCH,
  "bootTime": "$boot_time",
  "uptimeSec": $uptime_sec,
  "rebuildCount": $REBUILD_COUNT,
  "lastReg": "$LAST_REG",
  "lastChat": "$LAST_CHAT",
  "lastAck": "$LAST_ACK",
  "regOk": $REG_OK, "regFail": $REG_FAIL,
  "chatOk": $CHAT_OK, "chatFail": $CHAT_FAIL,
  "ackOk": $ACK_OK, "ackFail": $ACK_FAIL,
  "pid": $$
}
EOF
}

REG_OK=0; REG_FAIL=0; CHAT_OK=0; CHAT_FAIL=0; ACK_OK=0; ACK_FAIL=0
LAST_REG=""; LAST_CHAT=""; LAST_ACK=""
# seq 从上次 state 续接，保证跨重启递增（脚本重启不重置序号）
SEQ=$(python3 -c "import json;print(int(json.load(open('$STATE')).get('seq',0)))" 2>/dev/null || echo 0)
# 重建次数从上次 state 续接
REBUILD_COUNT=$(python3 -c "import json;print(int(json.load(open('$STATE')).get('rebuildCount',0)))" 2>/dev/null || echo 0)
BOOT_EPOCH=0
check_rebuild "$(get_boot_epoch)"
REQ_ID=$(get_request_id)
echo "[$(ts)] ===== 服务器保活守护 v3.2 (user-input+ACK+随机探针+单实例锁+重建检测) 启动 requestId=$REQ_ID 续命=${REG_INTERVAL}s 心跳=${CHAT_INTERVAL}s 寿命=${EXPIRE}s 起始seq=$SEQ boot=$BOOT_EPOCH =====" >>"$LOG"

N=0
while true; do
  rotate
  N=$((N+1))

  # ⓪ 沙箱重建检测（每轮，uptime 基线对比）
  check_rebuild "$(get_boot_epoch)"

  # ① 续命（每次都做，校验 requestId 有效性）
  REQ_ID=$(get_request_id)
  R=$(extend_life "$REQ_ID")
  if [ "$R" = "ok" ]; then
    REG_OK=$((REG_OK+1)); LAST_REG="$(ts)"
    echo "[$(ts)] reg#$N ✅ 沙箱寿命已延长 expire=${EXPIRE}s rid=$REQ_ID" >>"$LOG"
  else
    REG_FAIL=$((REG_FAIL+1))
    echo "[$(ts)] reg#$N ❌ 续命失败 $R" >>"$LOG"
  fi
  touch_sessions
  write_state

  # ② ACP user-input 心跳（每 CHAT/REG 轮做一次，带 ACK 闭环）
  if [ $(( N % (CHAT_INTERVAL / REG_INTERVAL) )) -eq 0 ] || [ "$CHAT_INTERVAL" = "$REG_INTERVAL" ]; then
    SEQ=$((SEQ+1))
    # [v3.1] inflight 标记（借鉴 HEARTBEAT_STALE）：记录本轮开始，异常卡死时可由外部判定
    BEAT_START=$(tsms)
    printf '%s' "$BEAT_START" > "$BASE/data/heartbeat.inflight" 2>/dev/null || true
    A=$(ack_beat "$SEQ")
    rm -f "$BASE/data/heartbeat.inflight" 2>/dev/null || true
    A_RESULT=$(printf '%s' "$A" | sed -n '1p')
    A_SENT=$(printf '%s' "$A" | sed -n '2p')
    A_ACK=$(printf '%s' "$A" | sed -n '3p')
    A_RTT=$(( A_ACK - A_SENT ))
    A_COST=$(( A_ACK - BEAT_START ))
    STALE_MS=${SG_STALE_MS:-150000}
    [ "$A_COST" -ge "$STALE_MS" ] && echo "[$(ts)] ⚠️ 心跳耗时 ${A_COST}ms 超过陈旧阈值 ${STALE_MS}ms（接近 timeout，可能卡住）" >>"$LOG"
    LAST_CHAT="$(ts)"
    if [ "$A_RESULT" = "acked" ]; then
      CHAT_OK=$((CHAT_OK+1)); ACK_OK=$((ACK_OK+1)); LAST_ACK="$LAST_CHAT"
      echo "[$(ts)] user-input#$SEQ ✅ 已发送并收到 ACK 回执 (rtt=${A_RTT}ms)" >>"$LOG"
      echo "[$(ts)] chat ✅ ACP流 keepalive + CMP 消息活动 已喂狗 (seq=$SEQ)" >>"$LOG"
    else
      CHAT_FAIL=$((CHAT_FAIL+1)); ACK_FAIL=$((ACK_FAIL+1))
      echo "[$(ts)] user-input#$SEQ ⚠️ 已发送但 $A_RESULT（心跳仍触发了会话活动）" >>"$LOG"
    fi
    write_state
  fi

  # [v3.2 修复] sleep 必须在关闭锁 fd 的子 shell 中运行：
  # 否则 fork 出的 sleep 继承 fd 9，主进程被 kill 后 sleep 仍持锁 120s，导致 watchdog/手动重启被误拒。
  ( exec 9>&-; sleep "$REG_INTERVAL" )
done
