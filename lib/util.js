// util.js —— 通用工具（零依赖，仅 Node 内置模块）
'use strict';

const { execFile, exec } = require('child_process');
const fs = require('fs');

/** Promise 化执行命令，返回 {stdout, stderr, code}，永不 reject（除非参数错误） */
function run(cmd, args = [], opts = {}) {
  return new Promise((resolve) => {
    const fn = opts.shell ? exec : execFile;
    const cb = (err, stdout, stderr) => resolve({
      stdout: String(stdout || ''),
      stderr: String(stderr || ''),
      code: err ? (err.code == null ? 1 : err.code) : 0,
      ok: !err,
    });
    if (opts.shell) fn(cmd, { timeout: opts.timeout || 10000, maxBuffer: 4 * 1024 * 1024 }, cb);
    else fn(cmd, args, { timeout: opts.timeout || 10000, maxBuffer: 4 * 1024 * 1024 }, cb);
  });
}

/** 轻量 sleep */
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** 本地时间字符串 YYYY-MM-DD HH:mm:ss */
function ts(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 时长人类化 */
function humanDur(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d > 0 ? `${d}天${h}小时` : h > 0 ? `${h}小时${m}分` : `${m}分${s % 60}秒`;
}

/** 读文件尾部 N 行（同步，日志量小） */
function tail(fp, n = 200) {
  try {
    const data = fs.readFileSync(fp, 'utf8');
    const lines = data.split('\n');
    return lines.slice(Math.max(0, lines.length - n - 1)).join('\n');
  } catch { return ''; }
}

/** 时间差冷却判断：距 lastMs 是否超过 ms */
function cooled(lastMs, ms) { return !lastMs || (Date.now() - lastMs) >= ms; }

module.exports = { run, sleep, ts, humanDur, tail, cooled };
