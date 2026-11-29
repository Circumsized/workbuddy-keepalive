'use strict';
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('show'), 2200);
}
async function api(path, opts = {}) {
  const r = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  if (r.status === 401) { location.href = '/login.html'; throw new Error('未认证'); }
  return r.json();
}

let evBuf = [];
let hbBuf = '';
let lastKa = null;

function pctBar(pct) {
  const c = pct >= 85 ? 'danger' : pct >= 65 ? 'warn' : '';
  return `<div class="bar ${c}"><i style="width:${Math.min(100, pct || 0)}%"></i></div>`;
}

function renderSys(s) {
  if (!s) return;
  $('#m-cpu').textContent = (s.cpu_pct ?? '-') + '%';
  $('#b-cpu').innerHTML = pctBar(s.cpu_pct);
  $('#m-mem').textContent = `${s.mem_used_gb ?? '-'}/${s.mem_total_gb ?? '-'}G`;
  $('#s-mem').textContent = `占用 ${s.mem_pct ?? '-'}%`;
  $('#b-mem').innerHTML = pctBar(s.mem_pct);
  $('#m-disk').textContent = (s.disk_pct == null ? '-' : s.disk_pct + '%');
  $('#s-disk').textContent = `可用 ${s.disk_free_gb ?? '-'}G · ${s.disk_mount || ''}`;
  $('#b-disk').innerHTML = pctBar(s.disk_pct);
  $('#m-up').textContent = s.uptime_text || '-';
  $('#s-up').textContent = `${s.hostname || ''} · ${s.platform || ''}`;
  $('#s-load').textContent = `Load1 ${s.load1 ?? '-'} · Node ${s.node || ''}`;
}

function renderKa(k) {
  if (!k) return;
  lastKa = k;
  const live = $('#liveBadge');
  live.textContent = k.enabled ? `保活运行中 · 第 ${k.cycles} 轮` : '保活已关闭';
  live.className = 'badge ' + (k.enabled ? 'live' : '');
  $('#ka-cycles').textContent = k.cycles ?? '-';
  $('#ka-heals').textContent = k.heals ?? '-';
  $('#ka-last').textContent = k.lastBeat || '-';
  $('#ka-next').textContent = k.nextBeatIn == null ? '-' : `${k.nextBeatIn}s`;
  $('#ka-lastdeep').textContent = k.lastDeep || '-';
  $('#ka-interval').value = k.refreshSec || 60;
  $('#ka-enabled').checked = !!k.enabled;
}

function renderServerKa(sk) {
  if (!sk) return;
  const st = $('#sk-state');
  if (sk.healthy) { st.textContent = '● 运行中'; st.style.color = 'var(--ok)'; }
  else { st.textContent = '● 异常/停止'; st.style.color = 'var(--danger)'; }
  // [v4] 续命数 + 水位跳过数 + 剩余寿命
  const rem = sk.remainingSec != null ? ` · 剩余 ${Math.floor(sk.remainingSec/60)}m` : '';
  $('#sk-reg').textContent = `${sk.regOk ?? 0} / ${sk.regFail ?? 0} · 跳过${sk.renewSkipped ?? 0}${rem}`;
  const ackPart = (sk.ackOk != null) ? ` · ACK ${sk.ackOk}✓/${sk.ackFail ?? 0}✗ · seq#${sk.seq ?? 0}` : '';
  $('#sk-chat').textContent = `${sk.chatOk ?? 0} / ${sk.chatFail ?? 0}${ackPart}`;
  $('#sk-last').textContent = `${sk.lastReg || sk.lastBeat || '-'}${sk.ageSec != null ? ` （${sk.ageSec}s前）` : ''}`;
  $('#sk-interval').textContent = sk.checkIntervalSec ?? sk.regIntervalSec ?? sk.intervalSec ?? '-';
  $('#sk-expire').textContent = `${sk.expireSec ?? '-'}${sk.waterMarkPct != null ? ` (水位${sk.waterMarkPct}%)` : ''}`;
  $('#sk-rid').textContent = sk.requestId || '-';
  // [v3.2] 连续运行时长 + 重建次数（保活成败的黄金指标：uptime 不重置即未回收）
  const up = Number(sk.uptimeSec || 0);
  if (up > 0) {
    const h = Math.floor(up / 3600), m = Math.floor((up % 3600) / 60);
    $('#sk-uptime').textContent = `${h}h ${m}m`;
    $('#sk-uptime').style.color = 'var(--ok)';
  } else { $('#sk-uptime').textContent = '-'; }
  const rb = Number(sk.rebuildCount || 0);
  $('#sk-rebuild').textContent = String(rb);
  $('#sk-rebuild').style.color = rb > 0 ? 'var(--danger)' : 'var(--ok)';
}

function renderServices(list) {
  if (!list) return;
  const tb = $('#svcBody');
  if (!list.length) { tb.innerHTML = '<tr><td colspan="6" class="small">尚无探测数据，正在采集…</td></tr>'; return; }
  tb.innerHTML = list.map((r) => {
    const dot = r.up ? 'up' : 'down';
    const health = r.healthCode != null ? ` · HTTP ${r.healthCode}` : '';
    return `<tr>
      <td><span class="dot ${dot}"></span><b>${esc(r.name)}</b></td>
      <td><span class="state">${esc(r.id)}</span></td>
      <td>${esc(r.kind)}</td>
      <td>${r.port ?? '-'}</td>
      <td class="state">${esc(r.state)}${health}<div class="small">${esc(r.detail || '')}</div></td>
      <td><button class="btn" onclick="restart('${esc(r.id)}')">重启</button></td>
    </tr>`;
  }).join('');
}

function renderEvents(events) {
  if (!events) return;
  evBuf = events;
  renderLog();
}
function renderLog() {
  const box = $('#logbox');
  if ($('#tabLog').classList.contains('active')) {
    box.innerHTML = evBuf.map((e) =>
      `<div class="logline"><span class="lv-${esc(e.level)}">[${esc(e.t)}] [${esc(e.tag)}]</span> ${esc(e.msg)}</div>`
    ).join('');
    box.scrollTop = box.scrollHeight;
  } else {
    box.innerHTML = hbBuf.split('\n').filter(Boolean).map((l) =>
      `<div class="logline">${esc(l)}</div>`).join('');
    box.scrollTop = box.scrollHeight;
  }
}

function renderHeartbeat(text) { hbBuf = text || ''; if (!$('#tabLog').classList.contains('active')) renderLog(); }

async function refreshAll() {
  try {
    const st = await api('/api/status');
    renderSys(st.sys); renderServices(st.services); renderKa(st.ka); renderServerKa(st.serverKa);
  } catch {}
}

async function restart(id) {
  toast(`正在拉起 ${id}…`);
  try {
    const r = await api('/api/restart', { method: 'POST', body: JSON.stringify({ id }) });
    toast(`${id}：${r.action || '已完成'}`);
    renderServices(r.services || (await api('/api/status')).services);
  } catch (e) { toast('操作失败：' + e.message); }
}

async function healAll() {
  if (!confirm('确认对全部异常服务执行自愈拉起？')) return;
  toast('全量自愈执行中…');
  try {
    const r = await api('/api/healall', { method: 'POST' });
    toast(`自愈完成，处理 ${r.actions.length} 项`);
    renderServices(r.after);
  } catch (e) { toast('操作失败：' + e.message); }
}
async function probe() { toast('探测中…'); const r = await api('/api/probe', { method: 'POST' }); renderServices(r.services); renderSys(r.sys); toast('探测完成'); }
async function deep() { toast('深度巡检已在后台开始'); api('/api/deep', { method: 'POST' }); }
async function setKa() {
  const r = await api('/api/keepalive', { method: 'POST', body: JSON.stringify({
    enabled: $('#ka-enabled').checked, refreshSec: +$('#ka-interval').value,
  }) });
  renderKa(r.ka); toast('配置已保存');
}

function switchTab(which) {
  const l = $('#tabLog'), h = $('#tabHeart');
  if (which === 'log') { l.classList.add('active'); h.classList.remove('active'); }
  else { h.classList.add('active'); l.classList.remove('active'); }
  renderLog();
}

async function init() {
  await refreshAll();
  const ev = await api('/api/events?n=200'); renderEvents(ev.events);
  const hb = await api('/api/heartbeat?n=200'); renderHeartbeat(hb.text);

  // SSE 实时
  try {
    const es = new EventSource('/api/stream');
    es.addEventListener('snapshot', (e) => {
      const s = JSON.parse(e.data);
      renderSys(s.sys); renderServices(s.services); renderKa(s.ka); renderServerKa(s.serverKa);
    });
    es.addEventListener('event', (e) => { evBuf.push(JSON.parse(e.data)); if (evBuf.length > 400) evBuf.shift(); renderLog(); });
    es.addEventListener('hello', () => { $('#connBadge').textContent = '实时已连接'; $('#connBadge').className = 'badge live'; });
    es.onerror = () => { $('#connBadge').textContent = '连接断开·重连中'; $('#connBadge').className = 'badge'; };
  } catch {}

  $('#btnProbe').onclick = probe;
  $('#btnHeal').onclick = healAll;
  $('#btnDeep').onclick = deep;
  $('#kaSave').onclick = setKa;
  $('#tabLog').onclick = () => switchTab('log');
  $('#tabHeart').onclick = () => switchTab('heart');
  $('#btnLogout').onclick = async () => { await api('/api/logout', { method: 'POST' }); location.href = '/login.html'; };
}

window.addEventListener('DOMContentLoaded', init);
