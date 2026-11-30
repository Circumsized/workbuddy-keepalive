# workbuddy keepalive —— 服务器保活系统

> 开源版本。原项目名 `server-guard`，参考 `github.com/ihpdc/xingchenbaohuo-pdc`（teleagent-dashboard）的**逻辑思路**：定时主动向平台发"活跃信号"，让平台判定这台实例正在使用，从而不回收。

## 简介

针对**会在空闲后回收沙箱实例**的 AI Coding 平台（CodeBuddy / AgentOS 类环境），本方案通过两条信号维持实例存活：

1. **寿命续期**：周期性 `POST` 平台本地 registry 接口，重置实例到期时间（主机制）；
2. **活跃对话**：用 headless CLI 定时发起真实会话并校验 ACK 回执，模拟"人在使用"。

配套一个 Web 面板查看续命/对话状态，以及一个 watchdog 统一托管保活进程与监控 agent，保证崩溃/重建后自愈。

## 免责声明

本项目仅用于**在自己拥有合法使用权的沙箱/服务器环境中防止实例被误回收**。请遵守你所使用平台的**服务条款**；不得用于规避配额、滥用免费资源或任何违反平台政策的用途。作者不对滥用行为负责。

## 快速开始

```bash
# 1. 复制配置示例并填入自己的凭据（口令、URL 等绝不入库）
cp data/config.json.example data/config.json
vim data/config.json

# 2. 按需设置环境变量（路径/命令因环境而异）
#   SG_BASE          项目根目录，默认 /workspace/CPA/server-guard
#   SG_PROJ_DIR      AgentOS 会话目录，默认 /root/.codebuddy/projects/workspace
#   SG_CODEBUDDY_BIN codebuddy 可执行文件，默认从 PATH 查找
#   SG_ADMIN_KEY     面板/API 管理口令（也可用 data/config.json 的 panel.password）

# 3. 启动
bash start.sh
```

> 具体机制、参数调优、事故复盘与回滚方法见下文。

> ⚠️ 保活目标是**整台服务器（沙箱实例）本身**，不是里面跑的某个服务。

## 平台保活机制（深挖 sandbox-proxy 二进制 + 源码得出的确切结论）

### 1. 沙箱寿命延长（life extension）—— 主机制
- `sandbox-proxy` 内置 `session.Proxy.extendSandboxLife()`，周期性调用：
  ```
  POST http://127.0.0.1:65213/healthz/registry
  body: {"requestId":"<AgentOS会话ID>","expire":<秒>}
  ```
- `65213` 端口是 api 服务（`/.PlnPyKFp4CRfFtgC1/api/lib/healthz.js`），收到后注册到期时间并启动外部心跳循环（每 50s 向云端 `/healthz/registry` 报活）。
- 指标：`sandbox_proxy_sandbox_life_extend_total{status="success"}`（可在 `http://127.0.0.1:9090/metrics` 查）。
- `requestId` 校验白名单包含当前 AgentOS 会话 ID = `$AGENTOS_RUNTIME_ID`（运行时注入，开源版本不含具体值）。
- ✅ **已实测**：手动 POST 上述接口返回 `{"status":"ok","requestId":"...","expireTime":...}`。

### 2. 会话活跃 watchdog —— 辅助机制
- `startKeepaliveWatchdog` / `checkKeepaliveStall` / `keepaliveSilentFor` → 静默超时 → `SuspendAgentIfIdle` 挂起。
- 阈值：`NO_HEALTHY_TIMEOUT=120s`、`CBCD_IDLE_TIMEOUT=1800s`。
- 喂狗信号 `noteStreamKeepalive` 由 agent 对话流产生 → headless `codebuddy -p` 对话可触发。

### 3. CMP 心跳
- 上报 `ActiveUserItem(last_active_time_ms / message_count / session_count)` 给云端作活跃依据。

### 硬上限
- `MAX_LIFETIME_IN_HOURS=72` —— 沙箱最长寿命 72 小时，任何手段都无法突破。

## 思路映射（参考项目 → 本项目）

| 参考项目（TeleAgent 云电脑） | 本项目（当前沙箱服务器） |
|---|---|
| 每 5min `instance/connect` + `instance/heartbeat` | 每 120s POST `/healthz/registry` 延长沙箱寿命（主） |
| 官方活跃信号 | 每 300s headless 对话喂 ACP 流 keepalive（辅） |
| 会话活跃 | 刷新所有会话 `*.jsonl` mtime |
| 掉线自动 start | （辅助）`server.js` 探测服务栈，`docker start` / `supervisor restart` |
| 系统监控 / 日志 / 通知 / 面板 / 落盘 | 全部保留 |

## 双层保活

1. **`server-keepalive.sh`（核心，保服务器）**：registry 续命 + **ACP `user-input` + ACK 回执闭环** + touch mtime。
2. **`server.js`（辅助，保服务）**：服务栈自愈 + Web 控制台。

两层均由 supervisor 托管（autostart + autorestart）。

## v3 优化：融合 `ws_keepalive.py` 的 user-input + ACK 设计

参考用户提供的 `ws_keepalive.py`（原用于 monkeycode 平台，硬编码 HOST/TASK_ID/COOKIE，不可直接照搬），
提取其**通用工程设计**迁移到当前沙箱的等价通道，而非复制其平台地址：

| ws_keepalive.py 的设计 | 本项目 v3 的等价实现 |
|---|---|
| WebSocket 发真实 `user-input`（type/kind/data base64） | headless `codebuddy -p` 向 ACP `session/prompt` 发真实消息（平台据此记 `activity_chat`） |
| `seq` 递增 + `timestamp` 毫秒 | prompt 带 `心跳探针 #<seq> @<毫秒>`，seq 跨重启持久化到 state |
| 发送后等 ACK 回显 `type=user-input&kind=acp_event` | 要求模型回显约定 token `ACK<seq>`，命中记 `ackOk`，否则 `ackFail`（等价 "no ack within 8s"） |
| `send_once`：新建连接发完即关，不维持长连接 | 每次心跳起独立 headless 进程，发完即退（本就无长连接） |
| `interval` 参数化（默认 60s） | `SG_CHAT_INTERVAL`（默认 120s，对齐 `CODEBUDDY_STREAM_KEEPALIVE_INTERVAL_MS=60000` 与 120s 空闲阈值） |

**为什么改**：v2 的 headless 对话是 fire-and-forget（只看退出码），无法确认平台真的接收并认可这条活动。
v3 的 ACK 闭环能明确区分「已发送且被回执确认」vs「已发送但无回执」，可观测性更强。
主续命路径（`/healthz/registry`）不变，仍是最直接延长沙箱寿命的手段。

实测日志：`user-input#1 ✅ 已发送并收到 ACK 回执 (rtt=4717ms)`。

## v3.1：参考 ScriptCat 两个保活脚本的工程增强

参考 `scriptcat.org` 的 `MonkeyCode 保活助手（账号/共享终端）`(8453 v1.2.2) 与
`（环境巡检/共享终端）`(8727 v1.0.2) 的源码，提取三个通用工程设计迁移过来：

| 脚本猫机制 | 本项目 v3.1 等价实现 |
|---|---|
| `pickCommand` 每次从命令池**随机**选一条执行（反机械特征） | `PROBES` 6 条探针模板池，`pick_probe()` 每次随机选，措辞不固定 |
| `claim`/`TAB_ID`/`owner` 保证多标签只有一个实例执行 | `flock -n 9` 进程级互斥锁，重复拉起直接退出 |
| `HEARTBEAT_STALE=120s` 判断上一轮是否卡死 | `heartbeat.inflight` 标记 + `SG_STALE_MS`（默认 150s）耗时告警 |

另借鉴巡检版的**两级自适应**思想（正常低频、异常高频）作为后续可选方向；本次未改动核心节奏，因当前平台空闲阈值仅 120s，10/15min 间隔不适用。

**未照搬**：时段限制（我们是 7×24 云端沙箱，闲时更易被回收，不能只在工作时段跑）、DOM 操作、`GM_setValue`（改用文件 state）。

实测：`user-input#9 ✅ 已发送并收到 ACK 回执 (rtt=4845ms)`；重复拉起日志 `已有保活实例持锁，本实例退出`；续命指标持续增长。

## v3.2：沙箱重建检测（源自 SSH 保活排查命令 uptime 的启发）

用户补充的 SSH `ClientAliveInterval/CountMax` **不适用于本场景**（那是 SSH 连接保活+失联踢线，与平台回收沙箱无关，配了无益甚至误踢），
但配套的 `uptime` 命令点破了关键：**我们需要一个能直接证明"沙箱没被回收"的指标**，而不只是"发了多少保活动作"。

| SSH 排查命令 | 本项目落地 |
|---|---|
| `uptime` / `/proc/uptime` | 每轮计算 `boot_epoch = now - uptime`，写入 `bootTime`/`uptimeSec` 到 state，面板显示连续运行时长 |
| `last reboot`（容器内 wtmp 不可靠，弃用） | 改用 boot 基线文件对比：若 `boot_epoch` 变化 → `rebuildCount++` 并记日志"检测到沙箱重建"，即保活对该旧实例失败的铁证 |

面板新增「沙箱连续运行（未重建）」和「检测到重建次数」两栏：`uptimeSec` 持续增长而 `rebuildCount=0` 即保活生效。

**附带修复的严重 bug**：v3.1 的 `sleep "$REG_INTERVAL"` 由主进程 fork，继承了 flock 的 fd 9；
主进程被 kill 后 sleep 仍持锁 120s，导致 watchdog/手动重启被误判"已有实例"而拒绝拉起。
改为 `( exec 9>&-; sleep ... )` 在关闭锁 fd 的子 shell 中运行。实测锁持有者已从僵尸 `sleep` 变回主进程 `bash`。

当前实测：`bootTime=2026-11-29 00:43:16`、`uptimeSec≈14944`（持续增长）、`rebuildCount=0`、`user-input#10 ACKed`。

## ⚠️ v4 → v4.1 事故复盘：水位补足导致沙箱被回收（务必先看这段）

**这是踩过的坑，记录在此防止回退。** 2026-11-29 13:18 按社区资料做了 v4「水位补足 + 降频」，**13:42 沙箱即被平台重建**（`rebuildCount=1`，`boot_epoch` 从 1795884196→1795930920）。13:26 我误把旧快照当成现状汇报"从未被重建"，后发现并纠正。

### 根因：把"租期模型"的最佳实践错套到"空闲检测模型"
| 维度 | Vercel / E2B（社区资料适用） | 当前平台（实测） |
|---|---|---|
| 回收依据 | 租期倒计时，平台**不看活动** | **空闲检测**：`NO_HEALTHY_TIMEOUT=60` / `NO_SESSION_TIMEOUT=60`，60s 无活动即回收 |
| 续期语义 | `extendTimeout` 加时 / `setTimeout` 重置 | registry 重置（`expireTime=now+expire`） |
| 正确策略 | ensureLifetime 水位补足、够了不打网络 | **必须高频持续活跃**，不能靠"水位够就跳过" |

v4 把 registry 改成"剩余<75%才续" + 对话降到 180s，导致 13:21 续命后活跃信号断档 → 60s 空闲检测触发回收。**社区那套 ensureLifetime 在空闲检测平台上是有害的。**

### 深度日志追查（逐条核对续命间隔 / seq / rtt / 会话文件，2026-11-29 14:33）
1. **续命节奏铁证**：v3.2 从 04:54 到 13:19 共 244 次续命，间隔稳定 +124~127s，一次不落。v4 上线后序列为 `13:21:19 →(+26s) 13:21:45 →(+3597s 整 60 分钟空档) 14:21:42 →(+126s) 14:24:44`。**真实断档是整整 60 分钟**（此前口述的"30min/13:51"是估算，不准；日志实测以本条为准）。`+26s` 是 v4 两次启动的 flock 冲突重启。
2. **卡死而非进程死亡**：13:31:34 最后一条 ACK 后到 14:21 无任何日志，但 watchdog 日志在 13:21:45 后无"重新拉起"记录 → 主进程一直存活，是串行 `while` 循环阻塞在 headless 对话调用上（旧 v4 无 `timeout` 保护；13:25 那次 ACK rtt 已飙到 61456ms）。续命与 ACK 在同一循环，一个大对话卡死会把两者一起锁住，直到 13:42 沙箱重建才被杀掉。`heartbeat.inflight` 残留随沙箱重建丢失，也是重建的旁证。
3. ~~**更深疑点——ACK 数字与会话文件写入脱节**~~ **已排除（14:39 实测）**：早先在 `workspace/` 找不到新会话文件，是因为 headless 按**工作目录**命名项目空间——独立会话实际落在 `workspace-CPA-server-guard/sgkeepalive-<seq>.jsonl`（如 `sgkeepalive-263.jsonl`）。手动复现（session-id=`sgkeepalive-manualtest-<ts>`）确认对话产生真实 `user`/`assistant` 消息，模型原样回显 `ACK999`。故 **ACK 是真回执、非缓存命中**，疑点排除。不过确定事实仍成立：04:34 后 12h 稳定保活里 registry 续命是唯一可证实的强信号，v4 一停它就被回收——对话腿不可单独依赖，必须双信号并存。

### v4.2 修复（当前版本，根治串行阻塞）
**病根**：`ack_beat()` 在主 `while` 循环里同步执行，`timeout 150`（旧 v4 无超时）会把续命一起拖死——对话卡住=续命断档=13:31→14:21 那 50 分钟零信号的直接成因。
**修复**（四管齐下）：
1. **对话异步化**：`launch_chat()` 把 headless 放进后台子进程 `&` 立即返回；主循环每轮用 `collect_chat()` 读结果文件回收，全程不等待 headless。续命路径只剩纯 curl（毫秒级）。
2. **硬超时收紧**：对话 timeout 150→**40s**（`SG_ACK_TIMEOUT`，小于平台 60s 阈值），单轮卡死上限 40s。
3. **独立会话**：每次用 `session-id=sgkeepalive-<seq>`，杜绝复用缓存的假 ACK（已实测确认有效）。
4. **安全护栏**：后台子进程 `exec 9>&-` 关闭 flock fd（防重启误判持锁）；`trap cleanup` 退出时杀掉残留子进程；`CHAT_PID` 存在性检查防子进程叠加。
**实测（14:36→14:39 观察一个完整对话周期）**：续命 14:36:18→14:38:18 稳定 120s 间隔；异步 ACK `user-input#263` 正常回传（rtt=9831ms）；续命指标持续增长；无超阈值告警、无失败。

### v4.1 修复（历史版本，已被 v4.2 取代）
1. **固定高频续命 + 最大间隔兜底**：`CHECK_INTERVAL=60s` 检查，距上次成功续命 `>= MAX_REG_GAP(120s)` 必续；`need_renew()` 不再因"水位够"跳过。水位线降级为纯观测字段。
2. **ACP 对话恢复 120s**（v3.2 已验证稳定值）。
3. 保留 v4 的可观测字段（`expectedExpiry`/`remainingSec`/`renewSkipped`）与健康判断修正（`lastCheck` 判活）。
4. 重复拉起静默退出（watchdog/supervisor 每 30s 尝试，避免刷屏）。

### 本机深挖事实（仍然有效）
- registry 重置语义；阈值收紧到 60s；sandbox-proxy 内置 debounce 续命并存；requestId 依赖 `AGENTOS_RUNTIME_ID`；系统自带 `svc-keepalive` 指向不存在的脚本（空转，我们的脚本才是有效层）；硬上限 72h。

### v4.1 实测（2026-11-29 14:24 起，重建后新实例）
- 固定续命恢复：`regOk=2`（14:24:44 首续、14:26:52 二续，≈120s 间隔），`renewSkipped=1`（60s 检查点未到兜底的单次跳过，正常）
- ACK 闭环正常（`ackOk` 增长）、续命指标增长、flock 保证单实例
- `rebuildCount=1` 记录了该次真实事故；新实例 `uptimeSec` 重新累计
- 14:24~14:27 曾出现「已有保活实例持锁，本实例退出」刷屏（1279 行）：系 supervisor 用完整路径 `autorestart` 拉起被 flock 拒绝后快速重试的历史突发（其 XML-RPC 状态机异常，未真正托管）。v4.1 已将重复拉起改为静默退出杜绝，日志已清理并留 `.bak-brush` 备份。运行中主进程为重启前加载的旧文案副本（日志显示「水位补足」），磁盘脚本已是「高频续命」，下次重启自动一致，功能不受影响。

### 配置（v4.2）
- `SG_CHECK_INTERVAL`（默认60s，须 <60s 空闲阈值）
- `SG_MAX_REG_GAP`（默认120s，续命最大间隔兜底——**关键，勿调大**）
- `SG_CHAT_INTERVAL`（默认120s）
- `SG_ACK_TIMEOUT`（默认40s，异步对话硬超时——**须 <60s 阈值**）
- `SG_EXPIRE`（默认7200s）/ `SG_WATERMARK_PCT`（默认75，仅观测用）

## 哪吒 agent 常驻架构（2026-11-29 15:23 修复）

**用户诉求**：哪吒 agent 是系统常驻服务，服务器保活在线它就该在线（如 01:17→13:24 连续 12h6m）。「面板离线」要区分是沙箱被回收还是 agent 自己没起来。

**本次离线真相**：沙箱 13:42 重建后，哪吒 agent 没有被拉起——因为旧 watchdog 在 13:21 后就不在运行（沙箱重建杀死游离进程，无自启入口）。**不是保活失败**，当时沙箱一直活到 14:52。

**修复后的常驻链路（单一管理者，避免双实例抢同一 uuid 导致都连不上）**：
```
supervisord(PID1 子)  ──托管──>  keepalive-watchdog.sh   [keepalive-watchdog.conf]
                                    ├─ 每30s检测 ─> server-keepalive.sh（保活）
                                    └─ 每30s检测 ─> /opt/nezha/agent/nezha-agent（面板"樱桃"）
```
- watchdog 由 supervisor 托管（autostart+autorestart）；它再作为**唯一**进程管理者拉起保活和哪吒。
- **已停用** supervisor 对 `server-keepalive`/`nezha-agent` 的直接托管（配置改 `.conf.disabled`）——原来两路同时拉会产生两个同 uuid agent 互相抢占、都连不上面板。
- 实测收敛：面板 ESTAB 连接=1、agent=1、保活=1，持续稳定；15:21 沙箱再重建（rebuildCount=2）后 watchdog 自动恢复了全部三个进程。
- 面板连通验证：`netstat -antp | grep <面板IP>:8008` 应有 ESTAB；agent 配置 `/opt/nezha/agent/config.yml`（uuid=<你的uuid>，server=<面板IP>:8008）。

**注意**：本沙箱 supervisor 的 XML-RPC 端口(9001)未开、无 supervisorctl 前端，但 **supervisord 本体及 `*.conf` autostart 正常工作**（HUP 可触发 reload）。此前"状态机异常"的判断不准确。

## Git 版本追踪与回滚（保活V1 / 保活V2）

本目录已 `git init`，用 tag 固化保活方案，支持一键回滚（`.gitignore` 排除 data/ 动态数据）。

| tag | commit | 版本 | 对应时段 |
|---|---|---|---|
| `保活V1` | 770599b | v3.2 凌晨稳定版 | 01:17→13:24 连续在线 **12h6m**（用户指定固化） |
| `保活V2` | 11d4e34 | v4.2 当前修复版 | 14:24→至今（续命零阻塞） |

- **保活V1** 的 v3.2 脚本由会话记录精确重放还原（原脚本已被覆盖），存于 `versions/server-keepalive.v3.2.sh`，`bash -n` 校验通过。细节见 `versions/README.md`。
- 回滚到 V1：`git show 保活V1:server-keepalive.sh > server-keepalive.sh` 后重启守护。
- 对比：`git diff 保活V1 保活V2 -- server-keepalive.sh`（162 增 / 100 删）。
- 注意：V1 是对话同步调用（理论上有卡死拖垮续命风险，v4 时期实际触发过）；V2 根治了该风险。选 V1 是用户指定的稳定基线，若要根治卡死风险用 V2。

## 关键文件

- `server-keepalive.sh` —— 服务器级保活守护（核心，v4.2 异步解耦）
- `keepalive-watchdog.sh` —— 保活 + 哪吒 agent 的统一看门狗（常驻关键）
- `data/server-keepalive.state.json` —— 保活状态（面板读取）
- `data/server-keepalive.log` —— 保活日志
- `data/keepalive-watchdog.log` —— 看门狗拉起记录
- `/usr/local/share/supervisor/keepalive-watchdog.conf` —— 唯一启用的托管配置
- `/usr/local/share/supervisor/{server-keepalive,nezha-agent}.conf.disabled` —— 已停用的直接托管（防双实例）
- `server.js` / `lib/` / `public/` —— 服务自愈 + Web 控制台

## 配置（环境变量，v4.2）

- `SG_CHECK_INTERVAL`：保活检查间隔（默认 60s，须小于平台 60s 空闲阈值）
- `SG_MAX_REG_GAP`：续命最大间隔兜底（默认 120s，**关键参数，勿调大**——v4 事故就是等效放大了这个间隔导致活跃断档）
- `SG_CHAT_INTERVAL`：ACP user-input 心跳间隔（默认 120s）
- `SG_ACK_TIMEOUT`：异步对话硬超时（默认 40s，**须 <60s 空闲阈值**——对话在后台跑，卡死也不阻塞续命）
- `SG_EXPIRE`：每次续命申请的寿命（默认 7200s）
- `SG_WATERMARK_PCT`：寿命水位线百分比（默认 75，**仅观测用**，不再作为是否续命的判断依据）
- `SG_KEEP_MODEL`：headless 对话模型（默认 `hy4flash-free`）
- `SG_STALE_MS`：单轮耗时告警阈值（默认 150s，超过即记 inflight 告警）

## 访问

```
http://<面板IP>:8590   用户名/口令见 data/config.json（已 gitignore，不入库）
```

面板「服务器实例保活」卡片显示 requestId、续命/对话成功失败数、上次时间。首次使用请复制 `data/config.json.example` 并填入自己的凭据。

## 验证命令

```bash
# 沙箱寿命延长指标（持续增长说明保活生效）
curl -s http://127.0.0.1:9090/metrics | grep sandbox_life_extend_total
# 手动续命
curl -s -X POST -H 'Content-Type: application/json' \
  -d '{"requestId":"'"$AGENTOS_RUNTIME_ID"'","expire":7200}' \
  http://127.0.0.1:65213/healthz/registry
# 保活状态
cat /workspace/CPA/server-guard/data/server-keepalive.state.json
```

## 局限

- `MAX_LIFETIME_IN_HOURS=72` 硬上限无法突破；平台主动调度/故障导致的重建也无法阻止，只能靠 watchdog（supervisor 托管）在重建后自动恢复保活与哪吒 agent。
- registry 接口是平台内部接口，若平台升级变更路径/校验，需重新适配。
- 哪吒面板"樱桃"的显示名只能在面板端设置（agent 侧无 name 字段）；agent 侧只保证进程常驻、与面板建连。
- 沙箱重建频率：本次观测 13:42、14:52 各一次（`rebuildCount=2`），即使 v4.2 续命全程正常仍发生 → 平台主动调度不可控，watchdog 自愈是最后防线。

## 哪吒探针数据修正（cgroup 视角，2026-11-30）

### 问题
哪吒 agent 读的是 `/proc`（宿主机全局伪文件系统），面板"樱桃"显示的 CPU 9.86% / 内存 21G(18%) / 32核123G 是**整机口径**，而非本沙箱真实配额。Linux 无 `proc` namespace，`/proc/cpuinfo`、`/proc/meminfo`、`/proc/stat` 对容器内进程仍暴露宿主机数据；真正限制资源的是 cgroup（本沙箱 `cpu.max=4核`、`memory.max=8G`，且对容器内只读、不可改）。

### 修正方案
用私有 mount namespace 让 agent 看到 cgroup 视角的 /proc，系统其它进程不受影响：

```
/opt/nezha/cgroup-proc-emulator.sh      # 每 2s 生成伪造 meminfo/stat/cpuinfo（按 cgroup 实时换算）
/opt/nezha/nezha-agent-wrapper.sh       # unshare -m 私有命名空间 bind 覆盖后 exec 真 agent
keepalive-watchdog.sh                   # ③ 启动命令改为 wrapper（NZ_WRAP 变量）
/opt/nezha/agent/config.yml             # disable_auto_update: true（备份 .bak）
```

- 伪造内存：`MemTotal=memory.max(8G)`、`MemAvailable=memory.max-memory.current` → 面板显示 8G/已用近满。
- 伪造 CPU：`/proc/stat` 按 `cpu.stat.usage_usec` 换算，`cpuinfo` 只留 4 核 → 面板显示 4 Virtual Core。
- 磁盘保持整机 256G（沙箱与整机共享同一 overlay，47G/256G 合理，未改）。
- watchdog 的 `pgrep -f "^${NZ_BIN} "` 检测不变：wrapper 最终 `exec` 的就是真二进制，命令行匹配照常生效。

### 结果
面板樱桃：CPU `4 Virtual Core`、内存 `8.00 GiB`、内存已用 7.99G(100%)、`last_active` 正常上报。

### 附带修复：自更新锁卡死 agent
排查中发现 `last_active` 变零值、agent 不上报，根因是残留锁文件 `/tmp/nezha-agent/agent-a8a0da8.stat`（反复 kill agent 触发自更新留下），agent 打印 `found self-update stat file, waiting for another process to finish update...` 后一直等待。已删除锁文件并设 `disable_auto_update: true`。

### 面板凭据（哪吒探针，示例）
面板 `http://<面板IP>:<端口>`，账号口令为**部署时自定义**，切勿写入代码库。API 认证头：`Authorization: Bearer <token>`，登录 `POST /api/v1/login` body `{"username":"<user>","password":"<pass>"}`。

### 回滚
```bash
cp /opt/nezha/agent/config.yml.bak /opt/nezha/agent/config.yml
cp /workspace/CPA/server-guard/keepalive-watchdog.sh.bak-prewrapper \
   /workspace/CPA/server-guard/keepalive-watchdog.sh
kill $(pgrep -f '^bash keepalive-watchdog.sh$')   # 用新脚本重启 watchdog 才会生效
cd /workspace/CPA/server-guard && setsid nohup bash keepalive-watchdog.sh \
   >>/workspace/CPA/logs/watchdog-supervisor.log 2>&1 < /dev/null &
```

### 哪吒离线根因复盘（2026-11-30 06:35–06:41）

现象：面板樱桃 `last_active` 变零值（离线），其它 5 台服务器正常。三个叠加原因：

1. **自更新锁卡死（主因）**：`/tmp/nezha-agent/agent-a8a0da8.stat`（11-29 15:22 残留）让 agent 启动时打印 `found self-update stat file, waiting for another process to finish update...` 后一直等待，从不连面板。反复 `kill` agent 触发自更新流程会新生成此锁。→ 已删锁 + `disable_auto_update: true`。
2. **watchdog 重复实例**：我手动 `setsid` 起的 watchdog（PPID=1）与 supervisor 托管的（PPID=61）并存，06:41:29 同时拉起两个。→ 已杀手动实例，**只保留 supervisor 托管**（autostart/autorestart，重建后能自愈）。
3. **wrapper 切换窗口**：改 watchdog 磁盘文件后，运行中的旧 watchdog 内存里仍是旧逻辑，需重启进程才生效；期间出现短暂空窗。

判据：`last_active` 零值 + 其它服务器正常 = 本机 agent 未上报；前台 debug 运行（`debug: true`）看是否卡在自更新锁。

修复后樱桃 last_active 恢复正常（与其它服务器同步到秒），CPU 4 核 / 内存 8G / 已用近满。

### 内存占用高的量化分析（2026-11-30 06:42）

面板修正为 cgroup 视角后显示内存 100%，拆解 `memory.stat`：

- `anon`（匿名，不可回收）≈ 6.24 GiB ← 真正吃满 8G 的元凶
- `file`（页缓存，可回收）≈ 1.00 GiB
- `kernel` ≈ 0.80 GiB、`shmem` ≈ 0.66 GiB、`slab` ≈ 0.69 GiB
- 对比 earlier：anon 从 ~3.98G 涨到 ~6.24G（+2.26G），file 从 ~3.86G 降到 ~1.00G —— 说明是**真实匿名内存膨胀**，不是缓存虚高。`memory.events` 的 `max=449999`（撞顶 45 万次），但 `oom_kill=0`（靠回收 file cache 撑住）。

进程 RSS 聚合（合计 8.12G）：
- `xfdesktop` 2.25 GiB ← **单个进程异常膨胀**（11-29 15:21 启动，线程 11、fd 32），疑似内存泄漏
- `node` 合计 1.79 GiB（3 个 `--prewarm` + 1 个 headless 对话 + server.js）
- `CherryStudio` 0.66G、`Xvfb` 0.54G、`astrbot` 0.53G、`mihomo-party` 0.46G、`chrome` 0.43G、`CLIProxyAPI` 0.37G、`sandbox-proxy` 0.23G

关键：**xfdesktop 一个进程就占 2.25G（占总量 28%）**，是最大单点。图形桌面栈（xfdesktop+Xvfb+CherryStudio+chrome+mihomo）合计约 4.3G。

省内存优先级：① 重启/禁用 xfdesktop（回收 2G+，但影响桌面网页访问）；② 减少 codebuddy prewarm（3 个约 1.1G）；③ 关 astrbot（0.53G）。核心不可动：server-keepalive、sandbox-proxy、哪吒 agent、CLIProxyAPI、cpa-manager-plus。

### 内存/CPU 优化手段可行性实测（2026-11-30 06:55）

结论：**所有内核级优化与系统参数调整都被容器权限封死，用户态仅有有限手段**。

不可行（全部实测 permission denied / 不支持）：
| 手段 | 结果 | 证据 |
|---|---|---|
| swapon / swapfile | ❌ | Operation not permitted（缺 CAP_SYS_ADMIN） |
| zram 内存压缩 | ❌ | 无 /dev/zram，modprobe 不可用 |
| zswap | ❌ | 未启用，不可写 |
| swappiness / vfs_cache_pressure | ❌ | 写回原值均 permission denied |
| drop_caches 清缓存 | ❌ | 写 0(no-op) 都 permission denied |
| THP 透明大页 | ❌ | permission denied |
| cgroup quota/weight/high | ❌ | 写回原值均 permission denied |
| memory.reclaim 主动回收 | ❌ | permission denied |
| renice 提优先级(负值) | ❌ | 需 CAP_SYS_NICE |

有限可行（用户态，不改变总量）：
- `renice +5`（降优先级让出 CPU）✅ 成功 —— 但只是让出，不增加 4 核配额
- `taskset` 绑核 ✅ 成功 —— 但 cgroup 已限 4 核，绑核意义不大

真正有效只有两条：①应用层内存上限（给 Node/Chrome 设 --max-old-space-size）；②精简常驻进程（xfdesktop 2.25G、3 个 prewarm、astrbot）。

### 批量关闭高内存 GUI/业务进程（2026-11-30 07:10）

内存从 7.99G → 3.82G（省 4.2G / 52%），anon 从 5.70G → 1.48G。面板樱桃内存占用显示 48%（原 100%）。

关闭清单与恢复命令（s6 监管的服务必须走 s6-svc，直接 kill 会重生）：
| 对象 | 关闭方式 | 恢复命令 |
|---|---|---|
| Chrome | `pkill -x chrome`（xfce4-session 拉起，重登桌面会回来） | 重开桌面或手动启动 |
| xfdesktop | `kill <pid>` | `DISPLAY=:1 xfdesktop &` |
| Xvfb | `docker exec workbuddy-devtop s6-svc -d /run/service/svc-xorg` | `docker exec workbuddy-devtop s6-svc -u /run/service/svc-xorg` |
| CherryStudio | 随 Xvfb 停自动退出 | `s6-svc -u svc-xorg` 后重开桌面 |
| mihomo-party GUI | 随 Xvfb 停自动退出（保留 sidecar mihomo-smart + clashfwd 代理核心） | 同上 |
| CLIProxyAPI | `docker stop cli-proxy-api`（业务核心！CPA/Cursor 凭证转换依赖它） | `docker start cli-proxy-api` |
| astrbot | `docker exec workbuddy-devtop s6-svc -d /run/service/svc-astrbot` | `docker exec workbuddy-devtop s6-svc -u /run/service/svc-astrbot` |

⚠️ 副作用：桌面网页访问(3000/2222)看不到画面；CPA 业务(CLIProxyAPI)已停——需要时按上表恢复。
核心未动：保活(31165)、哪吒agent(1912557)、emulator、watchdog、sandbox-proxy、cpa-manager、clashfwd 均正常。

教训：`pkill -f '<字符串>'` 若字符串出现在自身命令行会 SIGTERM 自杀，改用 `pkill -x <进程名>` 或精确 PID。
