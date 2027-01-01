'use strict';

/**
 * 原平台登录页「陪看式」登录：
 * 打开本机 Chrome / Edge 到平台官方登录页（扫码或账号登录），轮询浏览器 Cookie，
 * 检测到登录凭据后自动提取整串 Cookie 并交给 AccountStore 持久化，然后关闭浏览器。
 *
 * 各平台 Cookie 只保存在本机 data/accounts.json，不通过任何接口回传给前端。
 */

const path = require('path');
const { openBrowser, readCookies, findBrowser } = require('./browser');

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

async function fetchKuaishouMe(cookie) {
  try {
    const res = await fetch('https://live.kuaishou.com/live_api/baseuser/userinfo', {
      method: 'POST',
      headers: {
        'User-Agent': UA, Referer: 'https://live.kuaishou.com/', 'Content-Type': 'application/json',
        Accept: 'application/json', Cookie: cookie,
      },
      body: '{}',
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const j = await res.json().catch(() => null);
    const oi = (j && j.data && j.data.ownerInfo) || null;
    if (!oi) return null;
    const uid = String(oi.id || oi.userId || oi.principalId || oi.kwaiId || '');
    const uname = String(oi.name || oi.userName || oi.nickname || oi.user_name || '');
    if (!uid && !uname) return null;
    return { uid, uname, avatar: String(oi.avatar || oi.headurl || oi.headUrl || '') };
  } catch (_) {
    return null;
  }
}

/** 各平台登录配置：登录页 URL、Cookie 归属过滤、登录成功判定 */
function buildProviders(deps = {}) {
  const xhsAuth = deps.xhsAuth || require('./xiaohongshu-auth');
  const biliAuth = deps.biliAuth || require('./bilibili-auth');
  return {
    bilibili: {
      name: '哔哩哔哩',
      url: 'https://passport.bilibili.com/login',
      cookieMatch: (c) => /(^|\.)bilibili\.com$/.test(c.domain),
      ready: ({ map }) => Boolean(map.SESSDATA),
      profile: async (cookie) => biliAuth.fetchNav(cookie),
    },
    douyin: {
      name: '抖音',
      url: 'https://www.douyin.com/',
      cookieMatch: (c) => /(^|\.)douyin\.com$/.test(c.domain),
      ready: ({ map }) => Boolean(map.sessionid || map.sessionid_ss || (map.sid_tt && map.uid_tt)),
      profile: async () => null,
    },
    kuaishou: {
      name: '快手',
      url: 'https://passport.kuaishou.com/pc/account/login',
      cookieMatch: (c) => /(^|\.)kuaishou\.com$/.test(c.domain),
      ready: ({ map }) => Boolean(map['kuaishou.server.web_st'] && (map.userId || map.kuaishou.server.web_ph)),
      profile: async (cookie) => fetchKuaishouMe(cookie),
    },
    xiaohongshu: {
      name: '小红书',
      url: 'https://www.xiaohongshu.com/login',
      cookieMatch: (c) => /(^|\.)xiaohongshu\.com$/.test(c.domain),
      ready: async ({ map, header }) => {
        if (!map.web_session || !map.a1) return false;
        const me = await xhsAuth.fetchMe(header);
        return me || false;
      },
      profile: async (cookie) => xhsAuth.fetchMe(cookie),
    },
    weixin: {
      name: '微信视频号（视频号助手）',
      url: 'https://channels.weixin.qq.com/login.html',
      cookieMatch: (c) => /(^|\.)weixin\.qq\.com$/.test(c.domain),
      ready: ({ map, url }) => {
        if (!/channels\.weixin\.qq\.com\/platform/i.test(url)) return false;
        if (/login/i.test(url)) return false;
        const keys = Object.keys(map);
        return keys.some((k) => /session|sid$|token|ticket|uin/i.test(k)) || keys.length >= 3;
      },
      profile: async () => null,
    },
  };
}

class BrowserLoginManager {
  constructor({
    dataDir, log, onSuccess, providers, pollIntervalMs = 1000, timeoutMs = 180000,
    openBrowserImpl = openBrowser, findBrowserImpl = findBrowser,
  }) {
    this.dataDir = dataDir;
    this.log = log || (() => {});
    this.onSuccess = typeof onSuccess === 'function' ? onSuccess : () => {};
    this.providers = providers || buildProviders();
    this.pollIntervalMs = pollIntervalMs;
    this.timeoutMs = timeoutMs;
    this.openBrowserImpl = openBrowserImpl;
    this.findBrowserImpl = findBrowserImpl;
    this.sessions = new Map();
  }

  status(platform) {
    const s = this.sessions.get(platform);
    if (!s) return { status: 'idle', message: '' };
    return { status: s.status, message: s.message, startedAt: s.startedAt, updatedAt: s.updatedAt };
  }

  statuses() {
    const out = {};
    for (const platform of Object.keys(this.providers)) out[platform] = this.status(platform);
    for (const platform of this.sessions.keys()) out[platform] = this.status(platform);
    return out;
  }

  async start(platform) {
    const provider = this.providers[platform];
    if (!provider) throw httpError(400, '该平台暂不支持浏览器登录');
    const cur = this.sessions.get(platform);
    if (cur && cur.status === 'waiting') return this.status(platform);
    if (cur) await this._teardown(platform);
    if (!this.findBrowserImpl()) throw httpError(400, '未找到本机 Chrome / Edge 浏览器，请安装后重试');

    const profileDir = path.join(this.dataDir, 'browser-profiles', platform);
    let browser;
    try {
      browser = await this.openBrowserImpl({ url: provider.url, profileDir, headless: false });
    } catch (err) {
      throw httpError(500, `打开登录页失败：${err.message}`);
    }
    const now = Date.now();
    const entry = {
      platform, status: 'waiting', message: '已打开原平台登录页，请在浏览器窗口中扫码或登录',
      startedAt: now, updatedAt: now, browser, busy: false,
      pollTimer: null, timeoutTimer: null,
    };
    this.sessions.set(platform, entry);
    this.log('info', `已打开 ${provider.name} 登录页，等待扫码登录`);

    entry.pollTimer = setInterval(() => { this._tick(platform).catch(() => {}); }, this.pollIntervalMs);
    if (entry.pollTimer.unref) entry.pollTimer.unref();
    entry.timeoutTimer = setTimeout(() => {
      this._finish(platform, entry, 'error', '等待登录超时，请重试').catch(() => {});
    }, this.timeoutMs);
    if (entry.timeoutTimer.unref) entry.timeoutTimer.unref();
    return this.status(platform);
  }

  async _tick(platform) {
    const entry = this.sessions.get(platform);
    if (!entry || entry.status !== 'waiting' || entry.busy) return;
    entry.busy = true;
    try {
      const provider = this.providers[platform];
      const { client } = entry.browser;
      if (client.closed) { await this._finish(platform, entry, 'error', '登录窗口已关闭'); return; }
      let url = '';
      try { url = await client.evaluate('location.href'); } catch (_) { /* 页面切换中 */ }
      const cookies = await readCookies(client, (c) => provider.cookieMatch(c));
      if (!cookies.header) return;
      const verdict = await provider.ready({ map: cookies.map, header: cookies.header, url: String(url || '') });
      if (!verdict) return;
      let profile = null;
      if (verdict && typeof verdict === 'object') profile = verdict;
      else if (typeof provider.profile === 'function') {
        try { profile = await provider.profile(cookies.header); } catch (_) { profile = null; }
        if (platform === 'bilibili' && !profile) return; // B 站必须通过 nav 校验
      }
      if (entry.status !== 'waiting') return;
      await this._finish(platform, entry, 'success', '登录成功，登录态已保存', {
        cookie: cookies.header, profile: profile || {},
      });
    } finally {
      entry.busy = false;
    }
  }

  async _finish(platform, entry, status, message, result) {
    if (entry.status !== 'waiting') return;
    entry.status = status;
    entry.message = message;
    entry.updatedAt = Date.now();
    clearInterval(entry.pollTimer);
    clearTimeout(entry.timeoutTimer);
    entry.pollTimer = null;
    entry.timeoutTimer = null;
    try { if (entry.browser) await entry.browser.close(); } catch (_) { /* noop */ }
    entry.browser = null;
    if (status === 'success') {
      this.log('info', `${this.providers[platform].name} 登录成功，已保存登录态`);
      try {
        await this.onSuccess(platform, result);
      } catch (err) {
        entry.status = 'error';
        entry.message = `保存登录态失败：${err.message}`;
        entry.updatedAt = Date.now();
        this.log('warn', `保存 ${platform} 登录态失败：${err.message}`);
      }
    } else if (status === 'error') {
      this.log('warn', `${this.providers[platform].name} 登录未完成：${message}`);
    }
  }

  async cancel(platform) {
    const entry = this.sessions.get(platform);
    if (!entry) return this.status(platform);
    await this._finish(platform, entry, 'cancelled', '已取消登录');
    return this.status(platform);
  }

  async _teardown(platform) {
    const entry = this.sessions.get(platform);
    if (!entry) return;
    clearInterval(entry.pollTimer);
    clearTimeout(entry.timeoutTimer);
    try { if (entry.browser) await entry.browser.close(); } catch (_) { /* noop */ }
    entry.browser = null;
    this.sessions.delete(platform);
  }

  async stopAll() {
    for (const platform of [...this.sessions.keys()]) {
      await this.cancel(platform).catch(() => {});
    }
  }
}

module.exports = {
  BrowserLoginManager,
  buildProviders,
  fetchKuaishouMe,
};
