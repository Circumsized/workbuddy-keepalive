// log.js —— 事件日志：内存环形缓冲 + 文件落盘 + SSE 订阅
// 参考 teleagent-dashboard/lib/log.js 的思路：所有动作留痕，UI 实时可读
'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { ts } = require('./util');

class Log extends EventEmitter {
  constructor(file, cap = 500) {
    super();
    this.file = file;
    this.cap = cap;
    this.events = [];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // 启动时从文件恢复最近 cap 条（兼容旧日志格式）
    try {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      this.events = lines.slice(-cap).map((line) => {
        try { return JSON.parse(line); } catch { return { t: '', level: 'info', tag: 'raw', msg: line }; }
      });
    } catch {}
  }

  _push(level, tag, msg, extra) {
    const e = { id: Date.now() + Math.random(), t: ts(), level, tag, msg };
    if (extra && typeof extra === 'object') Object.assign(e, extra);
    this.events.push(e);
    if (this.events.length > this.cap) this.events.shift();
    try { fs.appendFileSync(this.file, JSON.stringify(e) + '\n'); } catch {}
    this.emit('event', e); // SSE 消费
    return e;
  }

  info(tag, msg, extra) { return this._push('info', tag, msg, extra); }
  warn(tag, msg, extra) { return this._push('warn', tag, msg, extra); }
  error(tag, msg, extra) { return this._push('error', tag, msg, extra); }
  ok(tag, msg, extra) { return this._push('ok', tag, msg, extra); }

  recent(n = 120) { return this.events.slice(-n); }
}

module.exports = Log;
