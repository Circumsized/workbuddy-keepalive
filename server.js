// server-guard —— 本机服务器服务栈保活控制台
// 参考 github.com/ihpdc/xingchenbaohuo-pdc (teleagent-dashboard) 的逻辑思路：
//   定时心跳 + 状态检测 + 掉线自动拉起 + 系统监控 + 事件日志 + 通知 + 登录保护 + 数据落盘
//   迁移：保活对象从「TeleAgent 云电脑实例」改为「当前这台 WorkBuddy/CPA 服务器」
// 零依赖：仅用 Node 内置模块（SSE 代替 ws 做实时推送）
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { run, ts } = require('./lib/util');
const Log = require('./lib/log');
const SysMon = require('./lib/sysmon');
const { Services } = require('./lib/services');
const Notifier = require('./lib/notify');
const Keepalive = require('./lib/keepalive');
const PanelAuth = require('./lib/panelauth');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const CONFIG_FILE = path.join(ROOT, 'data/config.json');

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); }
  catch { return {}; }
}
function saveConfig(c) {
  try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(c, null, 2)); } catch {}
}

const config = loadConfig();
const log = new Log(path.join(ROOT, 'data/events.jsonl'), 600);
const sysmon = new SysMon();
const services = new Services(log);
const notifier = new Notifier(config, log);
const ka = new Keepalive({ config, log, services, sysmon, notifier });
let auth = new PanelAuth(config);

// SSE 客户端集合
const sseClients = new Set();
log.on('event', (e) => broadcast('event', e));
log.on('snapshot', (s) => broadcast('snapshot', s));

function broadcast(type, data) {
  const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { sseClients.delete(res); }
  }
}

// 读取服务器级保活守护状态（server-keepalive.sh 落盘）
function readServerKeepalive() {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/server-keepalive.state.json'), 'utf8'));
    // v4：水位补足模式下 reg 可能长时间跳过（正常），健康判断改用每轮都写的 lastCheck。
    const last = s.lastCheck || s.lastReg || s.lastBeat;
    const ageSec = last ? Math.round((Date.now() - new Date(last.replace(' ', 'T')).getTime()) / 1000) : null;
    const iv = s.checkIntervalSec || s.regIntervalSec || s.intervalSec || 120;
    return {
      ...s,
      lastBeat: last, ageSec,
      regOk: s.regOk ?? s.hb_ok ?? 0, regFail: s.regFail ?? s.hb_fail ?? 0,
      healthy: ageSec != null && ageSec < iv * 2 + 60,
    };
  } catch { return { enabled: false, lastBeat: null, regOk: 0, regFail: 0, healthy: false }; }
}

function json(res, code, obj, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); }
    });
  });
}

function checkAuth(req, res) {
  if (auth.isAuthed(req)) return true;
  json(res, 401, { error: '未认证', hint: '请登录' }, { 'WWW-Authenticate': 'Basic realm="server-guard"' });
  return false;
}

function serveStatic(res, file, contentType) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  let u;
  try { u = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400); res.end(); return; }
  const p = u.pathname;

  // ---- 无需认证的入口 ----
  if (p === '/login.html') return serveStatic(res, path.join(PUBLIC, 'login.html'), 'text/html; charset=utf-8');

  if (p === '/api/login' && req.method === 'POST') {
    const body = await readBody(req);
    const token = auth.login(String(body.user || ''), String(body.password || ''));
    if (!token) {
      const key = req.socket.remoteAddress || '?';
      auth.fails[key] = (auth.fails[key] || 0) + 1;
      log.warn('Auth', `登录失败 ${key}（第 ${auth.fails[key]} 次）`);
      return json(res, 401, { error: '账号或密码错误' });
    }
    auth.fails = {};
    log.info('Auth', '登录成功');
    return json(res, 200, { ok: true }, { 'Set-Cookie': auth.tokenCookie(token) });
  }
  if (p === '/api/logout') {
    return json(res, 200, { ok: true }, { 'Set-Cookie': auth.clearCookie() });
  }

  // ---- 静态资源（页面本身也要认证，避免裸露面板）----
  if (p === '/' || p === '/index.html') {
    if (!checkAuth(req, res)) return;
    return serveStatic(res, path.join(PUBLIC, 'index.html'), 'text/html; charset=utf-8');
  }
  if (p === '/app.js') {
    if (!checkAuth(req, res)) return;
    return serveStatic(res, path.join(PUBLIC, 'app.js'), 'application/javascript; charset=utf-8');
  }
  if (p === '/style.css') {
    return serveStatic(res, path.join(PUBLIC, 'style.css'), 'text/css; charset=utf-8'); // CSS 无需认证
  }

  // ---- SSE 实时推送 ----
  if (p === '/api/stream') {
    if (!checkAuth(req, res)) return;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: hello\ndata: ${JSON.stringify({ ok: true, t: ts() })}\n\n`);
    sseClients.add(res);
    // 初次推送当前快照
    res.write(`event: snapshot\ndata: ${JSON.stringify({ services: ka.lastSnapshot, sys: ka.sys, ka: ka.status(), serverKa: readServerKeepalive() })}\n\n`);
    const hb = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 20000);
    req.on('close', () => { clearInterval(hb); sseClients.delete(res); });
    return;
  }

  // ===== 以下 API 全部需要认证 =====
  if (!checkAuth(req, res)) return;

  if (p === '/api/status' && req.method === 'GET') {
    return json(res, 200, {
      ka: ka.status(),
      serverKa: readServerKeepalive(),
      sys: ka.sys || sysmon.snapshot(),
      services: ka.lastSnapshot,
      uptime: process.uptime(),
    });
  }

  if (p === '/api/events' && req.method === 'GET') {
    const n = Math.min(600, parseInt(u.searchParams.get('n') || '120', 10));
    return json(res, 200, { events: log.recent(n) });
  }

  if (p === '/api/heartbeat' && req.method === 'GET') {
    const lineN = Math.min(300, parseInt(u.searchParams.get('n') || '120', 10));
    const fp = path.join(ROOT, 'data/heartbeat.log');
    let tail = '';
    try { const lines = fs.readFileSync(fp, 'utf8').split('\n').filter(Boolean); tail = lines.slice(-lineN).join('\n'); } catch {}
    return json(res, 200, { text: tail });
  }

  // 手动探测（立即刷新快照）
  if (p === '/api/probe' && req.method === 'POST') {
    const results = await services.probeAll();
    ka.lastSnapshot = results;
    ka.sys = sysmon.snapshot();
    log.info('Probe', '手动探测完成');
    broadcast('snapshot', { services: results, sys: ka.sys, ka: ka.status() });
    return json(res, 200, { services: results, sys: ka.sys });
  }

  // 手动重启单个服务
  if (p === '/api/restart' && req.method === 'POST') {
    const body = await readBody(req);
    const s = services.list().find((x) => x.id === body.id);
    if (!s) return json(res, 404, { error: '未知服务' });
    log.warn('Manual', `手动拉起：${s.name}`);
    const cur = await services.probe(s);
    const h = await services.healOne(s, cur);
    const after = await services.probe(s);
    ka.lastSnapshot = await services.probeAll();
    broadcast('snapshot', { services: ka.lastSnapshot, sys: ka.sys, ka: ka.status() });
    return json(res, 200, { ok: true, action: h.msg, before: cur, after });
  }

  // 全量自愈
  if (p === '/api/healall' && req.method === 'POST') {
    log.warn('Manual', '手动触发全量自愈');
    const before = await services.probeAll();
    const actions = [];
    for (const s of services.list()) {
      const cur = before.find((r) => r.id === s.id);
      if (!cur || !cur.up) {
        const h = await services.healOne(s, cur);
        actions.push({ id: s.id, name: s.name, ...h });
      }
    }
    const after = await services.probeAll();
    ka.lastSnapshot = after;
    broadcast('snapshot', { services: after, sys: ka.sys, ka: ka.status() });
    return json(res, 200, { ok: true, actions, after });
  }

  // 立即深度巡检
  if (p === '/api/deep' && req.method === 'POST') {
    log.info('Manual', '手动触发深度巡检');
    ka._deep().catch(() => {});
    return json(res, 200, { ok: true, msg: '深度巡检已在后台开始' });
  }

  // 启停/改配置
  if (p === '/api/keepalive' && req.method === 'POST') {
    const body = await readBody(req);
    if (typeof body.enabled === 'boolean') config.keepalive.enabled = body.enabled;
    if (body.refreshSec) config.keepalive.refreshSec = Math.max(20, parseInt(body.refreshSec, 10) || 60);
    if (body.deepEvery) config.keepalive.deepEvery = Math.max(2, parseInt(body.deepEvery, 10) || 10);
    saveConfig(config);
    if (config.keepalive.enabled) ka.start(); else ka.stop();
    log.info('Config', `保活 ${config.keepalive.enabled ? '开启' : '关闭'}，间隔 ${config.keepalive.refreshSec}s`);
    return json(res, 200, { ok: true, ka: ka.status() });
  }

  if (p === '/api/config' && req.method === 'GET') {
    return json(res, 200, { config });
  }

  res.writeHead(404); res.end('Not found');
});

const PORT = parseInt(config.port || '8590', 10);
const BIND = config.bind || '0.0.0.0';
server.listen(PORT, BIND, () => {
  log.ok('Boot', `server-guard 已启动 http://${BIND}:${PORT}（管理口令认证）`);
  ka.start();
});

// 优雅退出
function shutdown() {
  log.info('Boot', '收到退出信号，停止保活引擎');
  ka.stop();
  for (const c of sseClients) { try { c.end(); } catch {} }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
