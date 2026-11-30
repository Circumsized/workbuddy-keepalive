// services.js —— 服务栈定义 + 探测 + 分级自愈
// 这是 server-guard 的心脏，对应 teleagent-dashboard/lib/keepalive.js 的「发现异常→自动拉起」
'use strict';

const net = require('net');
const http = require('http');
const { run, ts } = require('./util');
const supctl = require('./supctl');

// ---- 服务栈定义（保活对象 = 当前这台服务器）----
// kind: docker | supervisor | port   （探测方式）
// heal: 自愈动作类型
const SERVICES = [
  { id: 'cli-proxy-api',   name: 'CPA 核心 API',   kind: 'docker',     container: 'cli-proxy-api',   port: 8317,  health: '/v1/models', heal: 'docker' },
  { id: 'cpa-manager-plus',name: 'CPA 管理面板',   kind: 'docker',     container: 'cpa-manager-plus',port: 18318, health: '/',          heal: 'docker' },
  { id: 'workbuddy-devtop', name: '服务器桌面',     kind: 'docker',     container: 'workbuddy-devtop',port: 3000,  health: '/',          heal: 'docker' },
  { id: 'cpa-path-router',  name: '公网入口反代',   kind: 'supervisor', program: 'cpa-path-router',   port: 18317, heal: 'supervisor' },
  { id: 'cpa-keeper',       name: '旧保活心跳',     kind: 'supervisor', program: 'cpa-keeper',                    heal: 'supervisor' },
  { id: 'tailscaled',       name: 'Tailscale',      kind: 'supervisor', program: 'tailscaled',                    heal: 'supervisor' },
  { id: 'nezha-agent',      name: '哪吒探针',       kind: 'supervisor', program: 'nezha-agent',                    heal: 'supervisor' },
];

// 管理口令从环境变量读取；未设置时面板不可用（开源版本不含任何真实凭据）
const API_KEY = process.env.SG_ADMIN_KEY || '';
const API_TOKEN = `Bearer ${API_KEY}`;

class Services {
  constructor(log) { this.log = log; }

  list() { return SERVICES.map((s) => ({ ...s })); }

  /** 探测单个服务，返回统一状态对象 */
  async probe(s) {
    const r = {
      id: s.id, name: s.name, kind: s.kind, port: s.port || null,
      up: false, state: 'unknown', detail: '', checkedAt: ts(),
    };
    if (s.kind === 'docker') {
      const ins = await run('docker', ['inspect', '-f', '{{.State.Running}}|{{.State.Status}}', s.container], { timeout: 8000 });
      const [running, status] = String(ins.stdout || '').trim().split('|');
      r.state = ins.ok ? (status || '?') : 'missing';
      r.up = running === 'true';
      r.detail = ins.ok ? `容器 ${status}` : '容器不存在';
      if (r.up) {
        const hc = await this._httpHealth(s.port, s.health);
        r.healthCode = hc.code;
        r.detail += ` · HTTP ${hc.code}`;
      }
    } else if (s.kind === 'supervisor') {
      const all = await supctl.statusAll();
      const p = all[s.program];
      if (!p) { r.state = 'missing'; r.detail = 'program 未注册'; }
      else {
        r.state = p.state; r.pid = p.pid;
        r.up = p.state === 'Running';
        r.detail = `${p.state}${p.pid && p.pid !== '0' ? ' pid=' + p.pid : ''}`;
      }
    } else if (s.kind === 'port') {
      const ok = await this._tcp(s.port);
      r.up = ok; r.state = ok ? 'listening' : 'closed';
      r.detail = ok ? '端口监听中' : '端口未监听';
    }
    return r;
  }

  /** 探测全部，返回数组 */
  async probeAll() {
    const results = await Promise.all(SERVICES.map((s) => this.probe(s).catch((e) => ({
      id: s.id, name: s.name, kind: s.kind, port: s.port || null,
      up: false, state: 'error', detail: e.message, checkedAt: ts(),
    }))));
    return results;
  }

  /** 自愈单个服务；返回 {changed, msg} */
  async healOne(s, cur) {
    if (cur && cur.up) return { changed: false, msg: '健康，无需处理' };
    let out = '';
    if (s.heal === 'docker') {
      const st = await run('docker', ['inspect', '-f', '{{.State.Running}}', s.container], { timeout: 8000 });
      if (st.stdout.trim() === 'true') {
        // 容器在跑但健康探测失败 → 重启容器（比 start 更彻底）
        const rr = await run('docker', ['restart', s.container], { timeout: 30000 });
        out = `容器存活但探测异常，已 docker restart（code=${rr.code}）`;
      } else {
        const rr = await run('docker', ['start', s.container], { timeout: 30000 });
        out = `容器已停止，已 docker start（code=${rr.code}）`;
      }
      this.log.warn('Heal', `${s.name}：${out}`);
    } else if (s.heal === 'supervisor') {
      const rr = await supctl.control('restart', s.program);
      out = `已 supervisor restart（${rr.ok ? 'OK' : 'FAIL'}）`;
      this.log.warn('Heal', `${s.name}：${out}`);
    } else {
      out = '无自愈动作定义';
    }
    return { changed: true, msg: out };
  }

  /** 端口 TCP 探测 */
  _tcp(port, host = '127.0.0.1', timeout = 1500) {
    return new Promise((resolve) => {
      const sock = net.createConnection({ host, port });
      let done = false;
      const fin = (v) => { if (!done) { done = true; sock.destroy(); resolve(v); } };
      sock.setTimeout(timeout);
      sock.on('connect', () => fin(true));
      sock.on('timeout', () => fin(false));
      sock.on('error', () => fin(false));
    });
  }

  /** HTTP 健康检查（本地直连，带 API Key） */
  _httpHealth(port, path = '/') {
    return new Promise((resolve) => {
      const req = http.get({
        host: '127.0.0.1', port, path, timeout: 4000,
        headers: { 'Authorization': API_TOKEN, 'User-Agent': 'server-guard' },
      }, (res) => { res.resume(); resolve({ code: res.statusCode }); });
      req.on('timeout', () => { req.destroy(); resolve({ code: 0 }); });
      req.on('error', () => resolve({ code: 0 }));
    });
  }
}

module.exports = { Services, SERVICES, API_KEY };
