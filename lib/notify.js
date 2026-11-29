// notify.js —— 事件通知（可选企微 webhook，带冷却去重）
// 参考 teleagent-dashboard/lib/notify.js 的冷却去重思路
'use strict';

const { run, cooled } = require('./util');

class Notifier {
  constructor(config, log) {
    this.config = config;
    this.log = log;
    this.last = {};       // event -> last ts
  }

  /** 触发通知；windowSec 内同类事件只发一次 */
  async event(type, title, body, windowSec = 300) {
    this.log.info('Notify', `${title}：${String(body).replace(/\n/g, ' / ').slice(0, 120)}`);
    const n = this.config.notify || {};
    if (!n.enabled || !n.wecomWebhook) return;
    if (!cooled(this.last[type], windowSec * 1000)) return;
    this.last[type] = Date.now();
    const text = `【server-guard】${title}\n${body}\n时间：${new Date().toLocaleString('zh-CN')}`;
    const payload = JSON.stringify({ msgtype: 'text', text: { content: text } });
    try {
      await run('curl', ['-s', '-m', '10', '-H', 'Content-Type: application/json',
        '-d', payload, n.wecomWebhook], { timeout: 15000 });
    } catch {}
  }
}

module.exports = Notifier;
