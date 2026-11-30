// panelauth.js —— 面板访问控制：会话 Cookie + Basic Auth
// 管理口令来自 config.panel.password 或环境变量 SG_ADMIN_KEY；支持 Bearer/Basic/cookie 三种方式
'use strict';

const crypto = require('crypto');
const { API_KEY } = require('./services');

const COOKIE = 'sg_session';
const TTL = 7 * 24 * 3600 * 1000;

class PanelAuth {
  constructor(config) {
    this.pass = (config.panel && config.panel.password) || API_KEY;
    this.user = (config.panel && config.panel.user) || 'admin';
    this.secret = crypto.createHash('sha256').update(`${this.user}:${this.pass}:server-guard`).digest();
    this.fails = {};
  }

  _sign() {
    const exp = String(Date.now() + TTL);
    const sig = crypto.createHmac('sha256', this.secret).update(exp).digest('hex');
    return `${exp}.${sig}`;
  }

  _verify(token) {
    if (!token || !token.includes('.')) return false;
    const [exp, sig] = token.split('.');
    if (Date.now() > (+exp)) return false;
    const expect = crypto.createHmac('sha256', this.secret).update(exp).digest('hex');
    try { return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect)); } catch { return false; }
  }

  /** 校验凭据是否正确，返回 token 或 null */
  login(user, pass) {
    if (user === this.user && pass === this.pass) return this._sign();
    return null;
  }

  /** 判断一个请求是否已认证 */
  isAuthed(req) {
    const hdr = (req.headers.cookie || '').split(';').map((x) => x.trim());
    const ck = hdr.find((x) => x.startsWith(COOKIE + '='));
    if (ck && this._verify(ck.slice(COOKIE.length + 1))) return true;
    const auth = req.headers.authorization || '';
    if (auth.startsWith('Bearer ')) {
      const t = auth.slice(7);
      if (t === API_KEY || this._verify(t)) return true;
    }
    if (auth.startsWith('Basic ')) {
      try {
        const [u, p] = Buffer.from(auth.slice(6), 'base64').toString().split(':');
        if (u === this.user && p === this.pass) return true;
      } catch {}
    }
    return false;
  }

  tokenCookie(token) {
    return `${COOKIE}=${token}; Path=/; Max-Age=${Math.floor(TTL / 1000)}; HttpOnly; SameSite=Lax`;
  }
  clearCookie() { return `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`; }
  cookieName() { return COOKIE; }
}

module.exports = PanelAuth;
