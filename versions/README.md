# 保活版本库（git 版本追踪 + 回滚）

本目录用 git 追踪 server-guard 保活方案的演进，支持一键回滚。

## 标签（tag）一览

| tag | 版本 | 对应时段 | 核心机制 |
|---|---|---|---|
| `保活V1` | v3.2（凌晨版） | 2026-11-29 01:17→13:24 连续在线 12h6m | 固定 120s 续命 + 120s ACP 对话 + ACK 闭环 + 随机探针 + flock 锁 + 重建检测 |
| `保活V2` | v4.2（当前修复版） | 2026-11-29 14:24→至今 | 续命零阻塞（对话异步 40s 超时）+ 独立会话 + 固定高频兜底 |

## 保活V1（凌晨版 v3.2）—— 用户指定固化的稳定版本

**为什么叫 V1**：用户指定的「凌晨四五点那个版本」，即 04:52 启动的 v3.2。
它从凌晨稳定跑到中午 13:19，对应哪吒面板截图 `01:17 → 13:24 12h 6m` 的连续在线时段，
是实测最稳的一版。13:21 换成 v4 水位补足后 21 分钟即被回收，故把这一版固化为基线。

**来源**：v3.2 原始脚本已被后续 v4/v4.1/v4.2 覆盖，本文件由会话记录
（transcript）中 04:35 的 v3 基线 Write + 其后 13 次 Edit 逐条精确重放还原，
经 `bash -n` 语法校验通过，含全部 v3.2 特征。

**关键参数**：
- `REG_INTERVAL=120s` 续命间隔（POST `/healthz/registry` 延长沙箱寿命，主机制）
- `CHAT_INTERVAL=120s` ACP user-input 对话心跳（喂平台流 keepalive，辅助）
- `EXPIRE=7200s` 每次续命时长
- ACK 回执闭环（`ACK<seq>`）、6 条随机探针池、flock 单实例锁
- `boot_epoch` 沙箱重建检测、`sleep` 关闭 fd 9 防重启误拒

**注意**：v3.2 的对话是**同步**调用（无异步解耦、无 40s 硬超时）。
它在本机稳定跑了一整天，但存在「headless 对话卡死会拖住续命」的理论风险
（v4 时期实际触发过）。若追求该风险的根治，用 `保活V2`。

## 回滚方法

```bash
cd /workspace/CPA/server-guard

# 查看所有版本
git tag -l
git log --oneline --decorate --all

# 回滚到 V1（凌晨稳定版）：把 v3.2 脚本恢复为主脚本
git show 保活V1:versions/server-keepalive.v3.2.sh > server-keepalive.sh
# 然后重启守护（watchdog 会自动再拉起）
pkill -f 'bash server-keepalive.sh'; sleep 2

# 回到 V2（当前修复版）
git show 保活V2:server-keepalive.sh > server-keepalive.sh
pkill -f 'bash server-keepalive.sh'; sleep 2

# 对比两版差异
git diff 保活V1 保活V2 -- server-keepalive.sh
```
