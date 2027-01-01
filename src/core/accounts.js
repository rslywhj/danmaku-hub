'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { fetchNav, refreshIfNeeded } = require('./bilibili-auth');
const { fetchKuaishouMe } = require('./browser-login');
const xhsAuth = require('./xiaohongshu-auth');

/**
 * 平台登录态仓库：持久化保存扫码登录得到的 Cookie / refresh_token，
 * 并定时检查 B 站登录态、在需要时自动续期。
 *
 * 凭据仅写入本机 data/accounts.json，不通过任何接口回传给前端（前端只能看到脱敏后的账号信息）。
 */

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 每 6 小时检查一次
const INITIAL_DELAY_MS = 15 * 1000;
const MIN_CHECK_GAP_MS = 60 * 1000;
const SUPPORTED = ['bilibili', 'douyin', 'kuaishou', 'xiaohongshu', 'weixin', 'huya', 'douyu'];

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

class AccountStore extends EventEmitter {
  constructor({
    dataDir,
    log,
    fetchImpl,
    checkIntervalMs = CHECK_INTERVAL_MS,
    initialDelayMs = INITIAL_DELAY_MS,
    autoStart = true,
    xhsAuthImpl,
    fetchKuaishouMeImpl,
  } = {}) {
    super();
    this.dataDir = dataDir || path.join(__dirname, '..', '..', 'data');
    this.file = path.join(this.dataDir, 'accounts.json');
    this.log = log || (() => {});
    this.fetchImpl = fetchImpl || fetch;
    this.xhsAuth = xhsAuthImpl || xhsAuth;
    this.fetchKuaishouMe = fetchKuaishouMeImpl || fetchKuaishouMe;
    this.checkIntervalMs = checkIntervalMs;
    this.initialDelayMs = initialDelayMs;
    this.autoStart = autoStart;
    this.accounts = {};
    this.timer = null;
    this.startTimer = null;
    this._load();
    if (autoStart) this.start();
  }

  /* ---------------- 持久化 ---------------- */

  _load() {
    try {
      if (!fs.existsSync(this.file)) return;
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const map = raw && typeof raw.accounts === 'object' && raw.accounts ? raw.accounts : {};
      for (const [platform, rec] of Object.entries(map)) {
        if (!SUPPORTED.includes(platform) || !rec || typeof rec.cookie !== 'string' || !rec.cookie) continue;
        this.accounts[platform] = {
          platform,
          cookie: rec.cookie,
          refreshToken: typeof rec.refreshToken === 'string' ? rec.refreshToken : '',
          source: ['qr', 'browser', 'app', 'manual'].includes(rec.source) ? rec.source : 'manual',
          status: typeof rec.status === 'string' ? rec.status : 'unknown',
          uid: String(rec.uid || ''),
          uname: String(rec.uname || ''),
          avatar: String(rec.avatar || ''),
          updatedAt: Number(rec.updatedAt) || 0,
          checkedAt: Number(rec.checkedAt) || 0,
        };
      }
    } catch (err) {
      this.log('warn', `读取登录态文件失败：${err.message}`);
      this.accounts = {};
    }
  }

  _save() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const payload = { version: 1, accounts: this.accounts };
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (err) {
      this.log('warn', `保存登录态失败：${err.message}`);
    }
  }

  /* ---------------- 查询 ---------------- */

  _safe(rec) {
    if (!rec) return { platform: '', loggedIn: false, uid: '', uname: '', avatar: '', source: '', status: 'none', refreshable: false, updatedAt: 0, checkedAt: 0 };
    return {
      platform: rec.platform,
      loggedIn: Boolean(rec.cookie),
      uid: rec.uid || '',
      uname: rec.uname || '',
      avatar: rec.avatar || '',
      source: rec.source,
      status: rec.status || 'unknown',
      refreshable: Boolean(rec.refreshToken),
      updatedAt: rec.updatedAt || 0,
      checkedAt: rec.checkedAt || 0,
    };
  }

  listSafe() {
    const out = {};
    for (const platform of Object.keys(this.accounts)) out[platform] = this._safe(this.accounts[platform]);
    return out;
  }

  getSafe(platform) {
    return this._safe(this.accounts[platform]);
  }

  get(platform) {
    const rec = this.accounts[platform];
    return rec ? { ...rec } : null;
  }

  /** 供连接器在建立连接时取用；没有登录态返回空字符串 */
  getCookie(platform) {
    const rec = this.accounts[platform];
    return rec && rec.cookie ? rec.cookie : '';
  }

  /* ---------------- 写入 ---------------- */

  _emit(platform, change) {
    this.emit('updated', { platform, change, account: this.getSafe(platform) });
  }

  /**
   * 保存手动粘贴的 Cookie。B 站会立即请求 nav 校验并补全昵称/头像，校验失败报错；
   * 其他平台（如抖音可选 Cookie）直接保存。
   */
  async setManual(platform, cookie) {
    if (!SUPPORTED.includes(platform)) throw httpError(400, '该平台不支持保存登录态');
    const value = String(cookie || '').trim().slice(0, 4000);
    if (!value) throw httpError(400, 'Cookie 不能为空');
    let profile = null;
    if (platform === 'bilibili') {
      profile = await fetchNav(value, this.fetchImpl);
      if (!profile) throw httpError(400, 'B 站 Cookie 无效或已过期，请重新扫码登录');
    } else if (platform === 'xiaohongshu') {
      profile = await this.xhsAuth.fetchMe(value);
      if (!profile) throw httpError(400, '小红书 Cookie 无效或已过期（至少需要 a1 与已登录的 web_session）');
    } else if (platform === 'kuaishou') {
      profile = await this.fetchKuaishouMe(value);
      if (!profile) throw httpError(400, '快手 Cookie 无效或已过期（需包含网页登录态 Cookie）');
    }
    const prev = this.accounts[platform];
    const now = Date.now();
    this.accounts[platform] = {
      platform,
      cookie: value,
      refreshToken: platform === 'bilibili' && prev && prev.cookie === value ? prev.refreshToken : '',
      source: 'manual',
      status: platform === 'bilibili' || profile ? 'valid' : 'saved',
      uid: profile ? profile.uid : '',
      uname: profile ? profile.uname : '',
      avatar: profile ? profile.avatar : '',
      updatedAt: now,
      checkedAt: now,
    };
    this._save();
    this._emit(platform, 'added');
    return this.getSafe(platform);
  }

  /** 扫码登录成功后保存（含 refresh_token，用于后续自动续期） */
  setFromQr(platform, result) {
    if (platform !== 'bilibili') throw httpError(400, '仅 B 站支持扫码登录');
    if (!result || !result.cookie) throw httpError(400, '登录结果缺少 Cookie');
    const prev = this.accounts[platform];
    const profile = result.profile || {};
    const now = Date.now();
    this.accounts[platform] = {
      platform,
      cookie: String(result.cookie),
      refreshToken: String(result.refreshToken || ''),
      source: 'qr',
      status: 'valid',
      uid: String(profile.uid || ''),
      uname: String(profile.uname || ''),
      avatar: String(profile.avatar || ''),
      updatedAt: now,
      checkedAt: now,
    };
    this._save();
    this._emit(platform, prev ? 'refreshed' : 'added');
    return this.getSafe(platform);
  }

  /** 浏览器登录（原平台登录页扫码后自动提取 Cookie）或本机 APP 导入登录态成功后保存 */
  setFromBrowser(platform, result, source = 'browser') {
    if (!SUPPORTED.includes(platform)) throw httpError(400, '该平台不支持保存登录态');
    if (!result || !result.cookie) throw httpError(400, '登录结果缺少 Cookie');
    const prev = this.accounts[platform];
    const profile = result.profile || {};
    const now = Date.now();
    this.accounts[platform] = {
      platform,
      cookie: String(result.cookie).slice(0, 4000),
      refreshToken: platform === 'bilibili' && prev ? prev.refreshToken : '',
      source: source === 'app' ? 'app' : 'browser',
      status: 'valid',
      uid: String(profile.uid || (prev ? prev.uid : '') || ''),
      uname: String(profile.uname || (prev ? prev.uname : '') || ''),
      avatar: String(profile.avatar || (prev ? prev.avatar : '') || ''),
      updatedAt: now,
      checkedAt: now,
    };
    this._save();
    this._emit(platform, prev ? 'refreshed' : 'added');
    return this.getSafe(platform);
  }

  /** 从本机直播 APP（如哔哩哔哩直播姬）导入登录态 */
  setFromApp(platform, result) {
    return this.setFromBrowser(platform, result, 'app');
  }

  remove(platform) {
    if (!this.accounts[platform]) return { ok: true };
    delete this.accounts[platform];
    this._save();
    this._emit(platform, 'removed');
    return { ok: true };
  }

  /* ---------------- 校验与续期 ---------------- */

  /**
   * 检查一个平台的登录态：需要时自动刷新 Cookie；失效则标记 expired。
   * 网络异常时保留旧凭据并记录原因，不轻易判定失效。
   */
  async checkPlatform(platform, { force = false } = {}) {
    const rec = this.accounts[platform];
    if (!rec) return { skipped: true, reason: 'no-account' };
    const now = Date.now();
    if (platform !== 'bilibili') {
      if (platform !== 'kuaishou' && platform !== 'xiaohongshu') return { skipped: true, reason: 'not-required' };
      if (!force && rec.checkedAt && now - rec.checkedAt < MIN_CHECK_GAP_MS) {
        return { skipped: true, reason: 'recently-checked' };
      }
      try {
        const profile = platform === 'kuaishou'
          ? await this.fetchKuaishouMe(rec.cookie)
          : await this.xhsAuth.fetchMe(rec.cookie);
        if (profile) {
          Object.assign(rec, {
            uid: profile.uid || rec.uid,
            uname: profile.uname || rec.uname,
            avatar: profile.avatar || rec.avatar,
            status: 'valid',
            checkedAt: now,
            updatedAt: now,
          });
          this._save();
          this._emit(platform, 'checked');
          return { valid: true };
        }
        rec.status = 'expired';
        rec.checkedAt = now;
        this._save();
        this._emit(platform, 'expired');
        return { needsLogin: true };
      } catch (err) {
        rec.checkedAt = now;
        this._save();
        this.log('warn', `${platform} 登录态检查失败（稍后重试）：${err.message}`);
        return { error: err.message };
      }
    }
    if (!force && rec.checkedAt && now - rec.checkedAt < MIN_CHECK_GAP_MS) {
      return { skipped: true, reason: 'recently-checked' };
    }

    try {
      if (rec.refreshToken) {
        const r = await refreshIfNeeded({ cookie: rec.cookie, refreshToken: rec.refreshToken }, this.fetchImpl);
        if (r.needsLogin) {
          rec.status = 'expired';
          rec.checkedAt = now;
          this._save();
          this._emit(platform, 'expired');
          return { needsLogin: true };
        }
        if (r.refreshed) {
          Object.assign(rec, { cookie: r.cookie, refreshToken: r.refreshToken, status: 'valid', updatedAt: now, checkedAt: now });
          const profile = await fetchNav(r.cookie, this.fetchImpl);
          if (profile) Object.assign(rec, { uid: profile.uid, uname: profile.uname, avatar: profile.avatar });
          else Object.assign(rec, { status: 'expired' });
          this._save();
          this._emit(platform, rec.status === 'valid' ? 'refreshed' : 'expired');
          this.log('info', rec.status === 'valid' ? 'B 站登录态已自动续期' : 'B 站登录态续期后校验失败，请重新扫码');
          return { refreshed: true, valid: rec.status === 'valid', needsLogin: rec.status !== 'valid' };
        }
      }

      const profile = await fetchNav(rec.cookie, this.fetchImpl);
      if (profile) {
        Object.assign(rec, {
          uid: profile.uid,
          uname: profile.uname,
          avatar: profile.avatar,
          status: 'valid',
          checkedAt: now,
          updatedAt: now,
        });
        this._save();
        this._emit(platform, 'checked');
        return { valid: true };
      }
      rec.status = 'expired';
      rec.checkedAt = now;
      this._save();
      this._emit(platform, 'expired');
      return { needsLogin: true };
    } catch (err) {
      rec.checkedAt = now;
      this._save();
      this.log('warn', `B 站登录态检查失败（稍后重试）：${err.message}`);
      return { error: err.message };
    }
  }

  /* ---------------- 定时检查 ---------------- */

  start() {
    if (this.timer) return;
    this.startTimer = setTimeout(() => { this.runAll(); }, this.initialDelayMs);
    this.timer = setInterval(() => { this.runAll(); }, this.checkIntervalMs);
    if (this.startTimer.unref) this.startTimer.unref();
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    clearTimeout(this.startTimer);
    clearInterval(this.timer);
    this.startTimer = null;
    this.timer = null;
  }

  async runAll() {
    for (const platform of Object.keys(this.accounts)) {
      try {
        await this.checkPlatform(platform);
      } catch (err) {
        this.log('warn', `登录态定时检查异常：${err.message}`);
      }
    }
  }
}

module.exports = { AccountStore };
