// keepalive.js —— 保活调度引擎（定时心跳 + 探测 + 分级自愈 + 公网探活）
// 参考 teleagent-dashboard/lib/keepalive.js 的「ticketRound 定时轮 + healing + heartbeat」思路：
//   参考项目每 5min 换票 + 官方心跳 + 发现关机自动 start
//   本项目迁移为：每 refreshSec 探测服务栈 + 掉线自动拉起 + 每 N 轮公网全链路探活
'use strict';

const fs = require('fs');
const path = require('path');
const { run, ts } = require('./util');

class Keepalive {
  constructor({ config, log, services, sysmon, notifier }) {
    this.config = config;
    this.log = log;
    this.services = services;
    this.sysmon = sysmon;
    this.notifier = notifier;
    this.stateFile = path.join(__dirname, '../data/state.json');
    this.heartbeatFile = path.join(__dirname, '../data/heartbeat.log');
    this.state = this._load();
    this.timer = null;
    this.runningCycle = false;
    this.lastSnapshot = [];
    this.sys = null;
  }

  status() {
    return {
      enabled: !!(this.config.keepalive && this.config.keepalive.enabled),
      refreshSec: this.config.keepalive?.refreshSec || 60,
      deepEvery: this.config.keepalive?.deepEvery || 10,
      cycles: this.state.cycles || 0,
      heals: this.state.heals || 0,
      lastBeat: this.state.lastBeat || null,
      lastDeep: this.state.lastDeep || null,
      running: this.runningCycle,
      nextBeatIn: this._nextIn(),
    };
  }

  _nextIn() {
    if (!this._nextAt) return null;
    return Math.max(0, Math.round((this._nextAt - Date.now()) / 1000));
  }

  start() {
    this.stop();
    if (!(this.config.keepalive && this.config.keepalive.enabled)) {
      this.log.warn('Keepalive', '保活引擎已在配置中禁用');
      return;
    }
    const sec = Math.max(20, parseInt(this.config.keepalive.refreshSec || '60', 10));
    this.log.info('Keepalive', `启动：每 ${sec}s 探测一轮，每 ${this.config.keepalive.deepEvery || 10} 轮深度巡检`);
    this.log.info('Keepalive', `保活对象：本机服务栈（${this.services.list().length} 项）+ 公网入口`);
    this._tick(); // 立即跑一轮
    this.timer = setInterval(() => this._tick(), sec * 1000);
  }

  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }

  async _tick() {
    if (this.runningCycle) return;
    this.runningCycle = true;
    this._nextAt = Date.now() + (parseInt(this.config.keepalive.refreshSec || '60', 10) * 1000);
    try {
      this.sys = this.sysmon.snapshot();
      const results = await this.services.probeAll();
      this.lastSnapshot = results;
      const n = (this.state.cycles || 0) + 1;
      this.state.cycles = n;

      let healed = 0, down = [];
      for (const s of this.services.list()) {
        const cur = results.find((r) => r.id === s.id);
        if (!cur || !cur.up) {
          down.push(s.name);
          const h = await this.services.healOne(s, cur);
          if (h.changed) {
            healed++;
            this.state.heals = (this.state.heals || 0) + 1;
            await this.notifier.event(`down-${s.id}`, '服务掉线已自愈', `${s.name}\n${h.msg}`, 300);
          }
        }
      }

      this.state.lastBeat = ts();
      this._save();
      const beat = `[${ts()}] beat cycles=${n} down=${down.length ? down.join(',') : 'none'} healed=${healed} cpu=${this.sys.cpu_pct}% mem=${this.sys.mem_pct}%`;
      this._appendHeartbeat(beat);
      this.log.info('Beat', `第 ${n} 轮：异常 ${down.length} 项，自愈 ${healed} 项`);
      this.log.emit('snapshot', { services: results, sys: this.sys, ka: this.status() });

      // 深度巡检轮：公网入口全链路 + 日志自检
      const deepEvery = Math.max(2, parseInt(this.config.keepalive.deepEvery || '10', 10));
      if (n % deepEvery === 0) await this._deep();
    } catch (e) {
      this.log.error('Keepalive', `调度异常：${e.message}`);
    } finally {
      this.runningCycle = false;
    }
  }

  /** 深度巡检：公网入口（CF named tunnel + Tailscale funnel）探活 */
  async _deep() {
    this.log.info('Deep', '开始深度巡检：公网入口 + 模型链路');
    const pub = await this._probePublic();
    const cpa = await this._probeCpa();
    this.state.lastDeep = ts();
    this._save();
    this._appendHeartbeat(`[${ts()}] deep public=${pub} cpa=${cpa}`);
    if (pub !== '200') {
      this.log.warn('Deep', `公网入口异常（HTTP ${pub}）— 若为 CF tunnel，多为沙箱重建导致 cloudflared 断线`);
      await this.notifier.event('public-down', '公网入口异常', `HTTP ${pub}\n检查 cloudflared / Tailscale funnel`, 900);
    }
    if (cpa !== '200') this.log.warn('Deep', `CPA 模型链路异常（HTTP ${cpa}）`);
  }

  async _probeCpa() {
    const r = await run('curl', ['-s', '-m', '10', '-o', '/dev/null', '-w', '%{http_code}',
      'http://127.0.0.1:8317/v1/models', '-H', `Authorization: Bearer ${process.env.SG_ADMIN_KEY || ''}`], { timeout: 15000 });
    return String(r.stdout || '').trim() || '000';
  }

  async _probePublic() {
    const url = this.config.keepalive?.publicUrl || '';
    const proxy = this.config.proxy || '';
    if (!url) return '000';
    const proxyArgs = proxy ? ['-x', proxy] : [];
    const r = await run('curl', ['-s', '-m', '18', '-o', '/dev/null', '-w', '%{http_code}',
      ...proxyArgs, url, '-H', `Authorization: Bearer ${process.env.SG_ADMIN_KEY || ''}`], { timeout: 22000 });
    return String(r.stdout || '').trim() || '000';
  }

  _appendHeartbeat(line) {
    try { fs.appendFileSync(this.heartbeatFile, line + '\n'); } catch {}
    // 心跳日志也写入旧路径，保持向后兼容（旧 watchdog 可能读它）
    try { fs.appendFileSync('/workspace/CPA/logs/keepalive-heartbeat.log', line + '\n'); } catch {}
  }

  _load() {
    try { return JSON.parse(fs.readFileSync(this.stateFile, 'utf8')); } catch { return {}; }
  }
  _save() {
    try { fs.mkdirSync(path.dirname(this.stateFile), { recursive: true }); fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2)); } catch {}
  }
}

module.exports = Keepalive;
