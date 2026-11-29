#!/bin/bash
# keepalive-watchdog.sh —— 守护进程看门狗
# 平台内置 supervisord 的 XML-RPC 状态机有问题（stop/start 返回 OK 但状态不变，9001 端口未开），
# 无法可靠托管进程。此看门狗每 30s 巡检，死了就用 setsid 重新拉起：
#   ① server-keepalive.sh —— 服务器级保活（registry 续命）
#   ② nezha-agent        —— 哪吒监控探针（面板显示"樱桃"在线）
set -u
BASE=/workspace/CPA/server-guard
WKLOG=$BASE/data/keepalive-watchdog.log
NZ_BIN=/opt/nezha/agent/nezha-agent
NZ_CFG=/opt/nezha/agent/config.yml
NZ_WRAP=/opt/nezha/nezha-agent-wrapper.sh
ts(){ date '+%F %T'; }
mkdir -p "$BASE/data"

while true; do
  # ① 主保活脚本的进程（排除 grep/zsh 命令行自身）
  if ! ps -eo args | grep -q '^bash server-keepalive.sh$'; then
    echo "[$(ts)] ⚠️ 保活主进程不在，重新拉起" >>"$WKLOG"
    cd "$BASE" && setsid nohup bash server-keepalive.sh >>/workspace/CPA/logs/supervisor-server-keepalive.log 2>&1 < /dev/null &
  fi

  # ② 哪吒 agent（经 wrapper 以 cgroup 视角启动；exec 后命令行仍是真二进制，检测方式不变）
  #    同时检测 wrapper 进程本身，避免 exec 前的短暂窗口被重复拉起
  if [ -x "$NZ_BIN" ] \
     && ! pgrep -f "^${NZ_BIN} " >/dev/null 2>&1 \
     && ! pgrep -f "[n]ezha-agent-wrapper.sh" >/dev/null 2>&1; then
    echo "[$(ts)] ⚠️ 哪吒 agent 不在，经 wrapper 重新拉起（面板樱桃，cgroup 视角）" >>"$WKLOG"
    setsid nohup bash "$NZ_WRAP" >>/var/log/nezha-supervisor.log 2>&1 < /dev/null &
  fi
  sleep 30
done
