// supctl.js —— supervisor 控制客户端
// 复用宿主已验证的 XML-RPC unix socket 通道（svctl.py），Node 侧只做薄封装
'use strict';

const { execFile } = require('child_process');
const path = require('path');
const { run } = require('./util');

const SVCTL = path.resolve(__dirname, '../../tools/svctl.py');

/** 列出所有 program 状态，返回 {name:{state,pid,desc}} */
async function statusAll() {
  const r = await run('python3', [SVCTL, 'status'], { timeout: 15000 });
  const out = {};
  for (const line of r.stdout.split('\n')) {
    const m = line.match(/^(\S+)\s+(Running|FATAL|Exited|Stopped|STARTING|STOPPING|BACKOFF|Unknown)\s+(\d+)\s*(.*)$/);
    if (m) out[m[1]] = { state: m[2], pid: m[3], desc: (m[4] || '').trim() };
  }
  return out;
}

/** start / restart / stop 某个 program */
function control(action, name) {
  return new Promise((resolve) => {
    execFile('python3', [SVCTL, action, name], { timeout: 25000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout || '') + String(stderr || '') });
    });
  });
}

module.exports = { statusAll, control, SVCTL };
