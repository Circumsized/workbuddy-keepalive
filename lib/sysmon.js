// sysmon.js —— 本机系统状态：CPU / 内存 / 磁盘 / 运行时长（参考 teleagent-dashboard/lib/sysmon.js）
'use strict';

const os = require('os');
const fs = require('fs');
const { execFileSync } = require('child_process');

class SysMon {
  constructor() { this._last = cpuSnapshot(); }

  snapshot() {
    const now = cpuSnapshot();
    const idleDelta = now.idle - this._last.idle;
    const totalDelta = now.total - this._last.total;
    this._last = now;
    const cpuPct = totalDelta > 0 ? Math.round((1 - idleDelta / totalDelta) * 100) : 0;

    const mem = memInfo();
    const disk = diskInfo();
    return {
      cpu_pct: clamp(cpuPct),
      load1: (fs.existsSync('/proc/loadavg') ? fs.readFileSync('/proc/loadavg', 'utf8').split(' ')[0] : '-'),
      mem_total_gb: mem.total, mem_used_gb: mem.used, mem_pct: mem.pct,
      disk_total_gb: disk.total, disk_free_gb: disk.free, disk_pct: disk.pct, disk_mount: disk.mount,
      uptime_text: humanDur(os.uptime() * 1000),
      hostname: os.hostname(),
      platform: `${os.type()} ${os.release()}`,
      node: process.version,
      now: new Date().toISOString(),
    };
  }
}

function cpuSnapshot() {
  const c = os.cpus();
  let idle = 0, total = 0;
  for (const x of c) {
    idle += x.times.idle;
    total += x.times.idle + x.times.user + x.times.nice + x.times.sys + x.times.irq;
  }
  return { idle, total };
}

function memInfo() {
  const total = os.totalmem() / 1024 ** 3;
  const free = os.freemem() / 1024 ** 3;
  const used = total - free;
  return { total: +total.toFixed(1), used: +used.toFixed(1), pct: clamp(Math.round(used / total * 100)) };
}

function diskInfo() {
  try {
    const out = execFileSync('df', ['-PB1', '/workspace'], { encoding: 'utf8', timeout: 5000 }).trim().split('\n');
    const parts = out[out.length - 1].split(/\s+/);
    const total = +parts[1] / 1024 ** 3, used = +parts[2] / 1024 ** 3, free = +parts[3] / 1024 ** 3;
    const pct = total > 0 ? Math.round(used / total * 100) : 0;
    return { total: +total.toFixed(1), free: +free.toFixed(1), pct: clamp(pct), mount: '/workspace' };
  } catch { return { total: null, free: null, pct: null, mount: '/workspace' }; }
}

function clamp(n) { return Math.min(100, Math.max(0, n || 0)); }

function humanDur(ms) {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d > 0 ? `${d}天${h}小时` : h > 0 ? `${h}小时${m}分` : `${m}分${s % 60}秒`;
}

module.exports = SysMon;
