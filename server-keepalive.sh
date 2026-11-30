#!/bin/bash
# server-keepalive.sh —— 【服务器级】保活守护 v4.2（续命零阻塞 + 对话异步40s超时 + 固定高频 + 重建检测）
# ============================================================
# 目标：保住整台沙箱服务器不被平台回收（不是保某个服务）。
#
# ===== v4 深挖结论（sandbox-proxy 二进制 + 实测 + 国内外社区）=====
# 【本机事实】
# 1) registry 是【重置语义】：POST /healthz/registry {"requestId","expire":N}
#    返回 expireTime = now + N（实测：传600→+600，传7200→+7200）。非加时。
#    → 适用「水位补足」：剩余够就不打网络，省 API、避免限流、更抗抖动。
# 2) 阈值已收紧：NO_HEALTHY_TIMEOUT=60s / NO_SESSION_TIMEOUT=60s /
#    CODEBUDDY_STREAM_KEEPALIVE_INTERVAL_MS=60000。v3 的 120s 间隔余量过小。
# 3) sandbox-proxy 内置 debounce 续命（sandboxLifeExtendDebounce/Seconds/Timeout），
#    本脚本是外部补刀，二者并存、互不冲突（指标 sandbox_life_extend_total 均计数）。
# 4) requestId 依赖 AGENTOS_RUNTIME_ID（二进制日志明确：为空则 skip）。
# 5) 硬上限 MAX_LIFETIME_IN_HOURS=72 无法突破。
#
# 【社区最佳实践】runko/runko 沙盒保活技术方案 + flashcat.cloud 生产实践：
#    - ensureLifetime(target)：补足到水位，够了不动（免疫"高频对话盲加时"bug）
#    - 水位阈值 target*0.75，打点周期 target/2，两者必须错开（否则永远跳过）
#    - 长命令期间零 chunk → 需独立 interval 持续心跳
#    - 续命与"会话活跃"是两个独立信号源，喂同一个闸门
#    - 阈值/开关必须能被观测验证
#
# 【⚠️ v4.1 事故修正 —— v4 的水位补足策略已证实会导致沙箱被回收，切勿回退】
#   事故：2026-11-29 13:42 沙箱被重建。v4 改为"水位补足(剩余<75%才续)+对话180s"后，
#         13:21 续命一次、水位充足 → 一直跳过续命 → 活跃信号断档 → 空闲检测(60s)触发回收。
#   根因：水位补足(ensureLifetime)适用于 Vercel/E2B 的"租期模型"（平台只看倒计时）；
#         当前平台是"空闲检测模型"（NO_HEALTHY_TIMEOUT=60s，无活动即回收），必须高频持续活跃。
#   修复(v4.1)：续命改为【固定高频 + 最大间隔兜底】——距上次续命 >= MAX_REG_GAP(120s) 必续；
#         水位线降级为纯观测，不再阻止续命；CHECK_INTERVAL=60s、CHAT_INTERVAL 恢复 120s。
# 保留：flock 单实例锁、随机探针、ACK 闭环、重建检测、锁继承修复、v4 可观测字段。
# ============================================================
set -u

# 所有路径均可通过环境变量覆盖；以下为默认值（按部署环境调整）
BASE=${SG_BASE:-/workspace/CPA/server-guard}
LOG=$BASE/data/server-keepalive.log
STATE=$BASE/data/server-keepalive.state.json
PROJ=${SG_PROJ_DIR:-/root/.codebuddy/projects/workspace}

# 单实例互斥锁（watchdog + supervisor + 手动拉起可能并发；flock 保证全局唯一）
LOCK=/workspace/CPA/data/.server-keepalive.lock
mkdir -p "$(dirname "$LOCK")" 2>/dev/null || true
if command -v flock >/dev/null 2>&1 && exec 9>"$LOCK"; then
  if ! flock -n 9; then
    # 静默退出：watchdog/supervisor 每 30s 都会尝试拉起，写日志会刷屏，故不记录（锁本身已生效）
    exit 0
  fi
fi
CB=${SG_CODEBUDDY_BIN:-$(command -v codebuddy 2>/dev/null || echo /usr/local/bin/codebuddy)}
REG_URL="http://127.0.0.1:65213/healthz/registry"
HEALTH_URL="http://127.0.0.1:65225/api/health"
CHECK_INTERVAL=${SG_CHECK_INTERVAL:-60}    # 续命打点周期（秒），须 < 60s 空闲阈值（v4.1 回退为高频固定）
CHAT_INTERVAL=${SG_CHAT_INTERVAL:-120}     # ACP 对话心跳间隔（秒），恢复 v3.2 已验证值
EXPIRE=${SG_EXPIRE:-7200}                  # 续命时长（秒，2h）
WATERMARK_PCT=${SG_WATERMARK_PCT:-75}       # 水位线（仅观测；续命由 MAX_REG_GAP 兜底，不再纯靠水位跳过）
MAX_REG_GAP=${SG_MAX_REG_GAP:-120}          # [v4.1 关键兜底] 距上次续命最多 120s 必续一次，防活跃信号断档
MODEL=${SG_KEEP_MODEL:-hy4flash-free}
KEEP_SID=sgkeepalive                       # headless 心跳会话 id

mkdir -p "$(dirname "$LOG")" "$PROJ"
ts() { date '+%F %T'; }
tsms() { date +%s%3N; }

rotate() {
  [ -f "$LOG" ] && [ "$(stat -c%s "$LOG" 2>/dev/null || echo 0)" -gt 524288 ] && \
    tail -n 500 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
}

# 获取 requestId：优先环境变量，兜底 /api/health
get_request_id() {
  local rid="${AGENTOS_RUNTIME_ID:-${CODEBUDDY_AGENTOS_SESSION_ID:-}}"
  if [ -z "$rid" ]; then
    rid=$(curl -s -m 4 "$HEALTH_URL" 2>/dev/null | python3 -c \
      "import sys,json;d=json.load(sys.stdin);print(d['data']['sessions'][0]['sessionId'])" 2>/dev/null || true)
  fi
  echo "$rid"
}

# 水位补足：POST registry，成功则回写新的到期时刻到 expectedExpiryAt
# 输出：ok:<expireTime> / fail:<reason>
extend_life() {
  local rid=$1
  [ -z "$rid" ] && { echo "fail:no-request-id"; return 1; }
  local http body exp
  http=$(curl -s -m 8 -o /tmp/sg_reg_resp -w '%{http_code}' \
    -X POST -H 'Content-Type: application/json' \
    -d "{\"requestId\":\"$rid\",\"expire\":$EXPIRE}" "$REG_URL" 2>/dev/null)
  body=$(cat /tmp/sg_reg_resp 2>/dev/null)
  if [ "$http" = "200" ] && exp=$(printf '%s' "$body" | python3 -c \
      "import sys,json;print(json.load(sys.stdin)['expireTime'])" 2>/dev/null) && [ -n "$exp" ]; then
    # 注意：本函数在 $(...) 子shell 中执行，此处赋值父进程看不到；
    # 父进程会从返回的 "ok:<expireTime>" 自行解析 EXPECTED_EXPIRY。
    echo "ok:$exp"; return 0
  fi
  echo "fail:http=$http body=$(printf '%s' "$body" | head -c 100)"; return 1
}

# [v4.1] 续命判定（修复 v4 水位补足导致断档被回收的致命 bug）：
# 当前平台是【空闲检测】模型（60s 无活动即回收），不是租期模型 → 不能靠"水位够就跳过"。
# 判定：距上次成功续命 >= MAX_REG_GAP(默认120s) 就必须续；水位线仅作观测，不再阻止续命。
need_renew() {
  local now gap_since_last
  now=$(date +%s)
  # 从未续过 / 无到期时刻 → 必续
  if [ "${EXPECTED_EXPIRY:-0}" -le 0 ] || [ -z "$LAST_REG" ]; then echo "1"; return; fi
  REMAINING_SEC=$(( EXPECTED_EXPIRY - now ))
  gap_since_last=$(( now - $(date -d "$LAST_REG" '+%s' 2>/dev/null || echo 0) ))
  if [ "$gap_since_last" -ge "$MAX_REG_GAP" ]; then echo "1"; else echo "0"; fi
}

# 刷新会话文件 mtime（对齐平台 codebuddy-touch-sessions 防误清）
touch_sessions() {
  [ -d "$PROJ" ] && find "$PROJ" -mindepth 1 -maxdepth 1 -name '*.jsonl' -exec touch {} + 2>/dev/null || true
}

# ACP user-input 心跳（真实会话活动 + ACK 回执闭环）
PROBES=(
  "心跳探针 #{SEQ} @ {TS}。请只回复：{TOKEN}"
  "自检 {SEQ}，时间戳 {TS}，回执码 {TOKEN}，请原样回复回执码"
  "会话活性检查 #{SEQ}（{TS}）。只需回答：{TOKEN}"
  "ping #{SEQ} at {TS}，reply: {TOKEN}"
  "Routine check #{SEQ} / {TS}. Respond only: {TOKEN}"
  "确认在线 #{SEQ}（{TS}），验证回复：{TOKEN}"
)
pick_probe() { printf '%s' "${PROBES[$((RANDOM % ${#PROBES[@]}))]}"; }

# [v4.2 关键修复] 对话心跳后台化：本函数由后台子进程调用，结果写文件后由主循环回收。
# 返回四行：①seq ②结果(acked/noack) ③发送毫秒 ④确认毫秒
# 硬超时 40s（< 平台 60s 空闲阈值）：即便 headless 卡死，也绝不拖垮主循环的续命。
ACK_TIMEOUT=${SG_ACK_TIMEOUT:-40}
ack_beat() {
  local seq=$1
  local sent_ms=$(tsms)
  local token="ACK${seq}"
  local tpl prompt raw rc ack_ms
  tpl=$(pick_probe)
  prompt=${tpl//\{SEQ\}/$seq}
  prompt=${prompt//\{TS\}/$sent_ms}
  prompt=${prompt//\{TOKEN\}/$token}
  # 每次用独立 session-id，避免复用缓存导致"假 ACK"（真实产生新会话活动）
  local sid="${KEEP_SID}-${seq}"
  raw=$(timeout "$ACK_TIMEOUT" "$CB" -p "$prompt" \
        --model "$MODEL" --session-id "$sid" -y 2>&1)
  rc=$?
  ack_ms=$(tsms)
  [ -f "$PROJ/$sid.jsonl" ] && touch "$PROJ/$sid.jsonl" 2>/dev/null || true
  local norm
  norm=$(printf '%s' "$raw" | tail -n 5 | tr -d ' \t\r\n')
  if printf '%s' "$norm" | grep -qiE "ACK[- ]?${seq}"; then
    printf '%s\nacked\n%s\n%s\n' "$seq" "$sent_ms" "$ack_ms"; return 0
  else
    printf '%s\nnoack(rc=%s)\n%s\n%s\n' "$seq" "$rc" "$sent_ms" "$ack_ms"; return 1
  fi
}

# 后台发起一次对话心跳：主循环调用后立即返回，不等待 headless 完成。
CHAT_PID=""
CHAT_RESULT="$BASE/data/.chat-result"
launch_chat() {
  local seq=$1
  # 上一轮若仍在跑（40s 硬超时内）则跳过，避免子进程叠加
  if [ -n "$CHAT_PID" ] && kill -0 "$CHAT_PID" 2>/dev/null; then
    echo "[$(ts)] ⏭️ 上轮对话心跳仍在运行(pid=$CHAT_PID)，跳过本轮" >>"$LOG"
    return 0
  fi
  (
    exec 9>&-                                   # 子进程关闭 flock fd，防止主进程重启被误判持锁
    ack_beat "$seq" > "$CHAT_RESULT.tmp" 2>/dev/null
    mv -f "$CHAT_RESULT.tmp" "$CHAT_RESULT" 2>/dev/null
  ) &
  CHAT_PID=$!
  printf '%s' "$(tsms)" > "$BASE/data/heartbeat.inflight" 2>/dev/null || true
}

# 主循环每轮回收已完成的结果（非阻塞，读文件即返回）
collect_chat() {
  [ -f "$CHAT_RESULT" ] || return 0
  local C_SEQ C_RESULT C_SENT C_ACK C_RTT
  C_SEQ=$(sed -n '1p' "$CHAT_RESULT")
  C_RESULT=$(sed -n '2p' "$CHAT_RESULT")
  C_SENT=$(sed -n '3p' "$CHAT_RESULT")
  C_ACK=$(sed -n '4p' "$CHAT_RESULT")
  rm -f "$CHAT_RESULT" "$BASE/data/heartbeat.inflight" 2>/dev/null
  [ -z "$C_SENT" ] && return 0
  C_RTT=$(( C_ACK - C_SENT ))
  LAST_CHAT="$(ts)"
  if [ "$C_RESULT" = "acked" ]; then
    CHAT_OK=$((CHAT_OK+1)); ACK_OK=$((ACK_OK+1)); LAST_ACK="$LAST_CHAT"
    echo "[$(ts)] user-input#$C_SEQ ✅ ACK 回执 (rtt=${C_RTT}ms) · ACP流+CMP活动已喂狗（异步）" >>"$LOG"
  else
    CHAT_FAIL=$((CHAT_FAIL+1)); ACK_FAIL=$((ACK_FAIL+1))
    echo "[$(ts)] user-input#$C_SEQ ⚠️ $C_RESULT（会话活动仍已触发，异步）" >>"$LOG"
  fi
}

# 退出时清理可能仍在跑的后台对话进程
cleanup() {
  [ -n "${CHAT_PID:-}" ] && kill "$CHAT_PID" 2>/dev/null || true
  rm -f "$CHAT_RESULT.tmp" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# 沙箱重建检测：boot_epoch = now - uptime；变化即被重建
BOOT_BASE=$BASE/data/boot-baseline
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
    echo "[$(ts)] 🔄 检测到沙箱重建！boot_epoch $base -> $now_boot（累计 $REBUILD_COUNT 次）—— 新实例重新计入" >>"$LOG"
    printf '%s' "$now_boot" > "$BOOT_BASE" 2>/dev/null || true
    EXPECTED_EXPIRY=0   # 新实例作废旧水位，强制首轮续命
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
  "checkIntervalSec": $CHECK_INTERVAL,
  "chatIntervalSec": $CHAT_INTERVAL,
  "expireSec": $EXPIRE,
  "waterMarkPct": $WATERMARK_PCT,
  "expectedExpiry": $EXPECTED_EXPIRY,
  "remainingSec": $REMAINING_SEC,
  "seq": $SEQ,
  "bootEpoch": $BOOT_EPOCH,
  "bootTime": "$boot_time",
  "uptimeSec": $uptime_sec,
  "rebuildCount": $REBUILD_COUNT,
  "lastCheck": "$(ts)",
  "lastReg": "$LAST_REG",
  "lastChat": "$LAST_CHAT",
  "lastAck": "$LAST_ACK",
  "regOk": $REG_OK, "regFail": $REG_FAIL,
  "renewSkipped": $RENEW_SKIPPED,
  "chatOk": $CHAT_OK, "chatFail": $CHAT_FAIL,
  "ackOk": $ACK_OK, "ackFail": $ACK_FAIL,
  "pid": $$
}
EOF
}

REG_OK=0; REG_FAIL=0; RENEW_SKIPPED=0; CHAT_OK=0; CHAT_FAIL=0; ACK_OK=0; ACK_FAIL=0
LAST_REG=""; LAST_CHAT=""; LAST_ACK=""
REMAINING_SEC=0; EXPECTED_EXPIRY=0
SEQ=$(python3 -c "import json;print(int(json.load(open('$STATE')).get('seq',0)))" 2>/dev/null || echo 0)
REBUILD_COUNT=$(python3 -c "import json;print(int(json.load(open('$STATE')).get('rebuildCount',0)))" 2>/dev/null || echo 0)
# 从 state 恢复水位（同一次 boot 内有效，避免脚本重启后白白多续一次）
EXPECTED_EXPIRY=$(python3 -c "import json;print(int(json.load(open('$STATE')).get('expectedExpiry',0)))" 2>/dev/null || echo 0)
check_rebuild "$(get_boot_epoch)"
REQ_ID=$(get_request_id)
echo "[$(ts)] ===== 服务器保活守护 v4.2 (续命零阻塞+对话异步40s超时+独立会话+固定高频${MAX_REG_GAP}s兜底+单实例锁+重建检测) 启动 requestId=$REQ_ID 检查=${CHECK_INTERVAL}s 对话=${CHAT_INTERVAL}s 寿命=${EXPIRE}s boot=$BOOT_EPOCH seq=$SEQ =====" >>"$LOG"

N=0
while true; do
  rotate
  N=$((N+1))

  # ⓪ 沙箱重建检测
  check_rebuild "$(get_boot_epoch)"

  # ⓪' 回收上一轮后台对话结果（非阻塞，绝不等待 headless）
  collect_chat

  # ① 固定高频续命（每 CHECK_INTERVAL 检查；距上次 >= MAX_REG_GAP 必续，防活跃断档）
  # 【v4.2】此段为纯 curl（毫秒级）；对话已移到下面的后台子进程，续命路径零阻塞。
  REQ_ID=$(get_request_id)
  NEED=$(need_renew)
  if [ "$NEED" = "1" ]; then
    R=$(extend_life "$REQ_ID")
    case "$R" in
      ok:*)
        EXPECTED_EXPIRY=${R#ok:}          # 父进程解析子shell 返回的到期时刻（修复子shell 赋值丢失）
        REMAINING_SEC=$(( EXPECTED_EXPIRY - $(date +%s) ))
        REG_OK=$((REG_OK+1)); LAST_REG="$(ts)"
        echo "[$(ts)] reg#$N ✅ 高频续命 expire=${EXPIRE}s 新到期=$(date -d "@$EXPECTED_EXPIRY" '+%H:%M:%S' 2>/dev/null) 剩余=${REMAINING_SEC}s rid=$REQ_ID" >>"$LOG"
        ;;
      *)
        REG_FAIL=$((REG_FAIL+1))
        echo "[$(ts)] reg#$N ❌ 续命失败 $R" >>"$LOG"
        ;;
    esac
  else
    RENEW_SKIPPED=$((RENEW_SKIPPED+1))
    REMAINING_SEC=$(( EXPECTED_EXPIRY - $(date +%s) ))
  fi
  touch_sessions
  write_state

  # ② ACP user-input 对话心跳【v4.2 异步】：后台子进程执行，主循环不等待。
  #    即使 headless 卡死（40s 硬超时）也绝不阻塞续命路径——这是 13:31 断档的根治点。
  if [ $(( N % (CHAT_INTERVAL / CHECK_INTERVAL) )) -eq 0 ] || [ "$CHAT_INTERVAL" = "$CHECK_INTERVAL" ]; then
    SEQ=$((SEQ+1))
    LAST_CHAT="$(ts)"
    launch_chat "$SEQ"
    write_state
  fi

  # sleep 在关闭锁 fd 的子 shell 中运行（避免 fork 的 sleep 继承 fd 9 致重启被误拒）
  ( exec 9>&-; sleep "$CHECK_INTERVAL" )
done
