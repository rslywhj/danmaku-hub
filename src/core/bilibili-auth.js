'use strict';

const crypto = require('crypto');

/**
 * B 站登录态：扫码登录、Cookie 校验、Cookie 自动续期（纯 HTTP + 内置 crypto，无第三方依赖）。
 *
 * 流程参考官方 Web 端行为：
 *   扫码：qrcode/generate → qrcode/poll（成功后 Set-Cookie 下发 SESSDATA / bili_jct 等 + refresh_token）
 *   校验：x/web-interface/nav
 *   续期：cookie/info → RSA-OAEP 生成 correspondPath → correspond 页面取 refresh_csrf
 *         → cookie/refresh → confirm/refresh
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const HEADERS = { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', Origin: 'https://www.bilibili.com' };

// B 站 Web 端固定公钥（1024-bit，JWK），用于生成 correspondPath
const CORRESPOND_PUBLIC_KEY = {
  kty: 'RSA',
  n: 'y4HdjgJHBlbaBN04VERG4qNBIFHP6a3GozCl75AihQloSWCXC5HDNgyinEnhaQ_4-gaMud_GF50elYXLlCToR9se9Z8z433U3KjM-3Yx7ptKkmQNAMggQwAVKgq3zYAoidNEWuxpkY_mAitTSRLnsJW-NCTa0bqBFF6Wm1MxgfE',
  e: 'AQAB',
};

const QR_WAITING = 86101;
const QR_SCANNED = 86090;
const QR_EXPIRED = 86038;
const QR_SUCCESS = 0;

const AUTH_COOKIE_NAMES = ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid', 'buvid3'];
const COOKIE_ORDER = ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid'];

/** 解析 Set-Cookie 头为 { name: value }；值中可能含逗号，按第一个分号截断 */
function parseSetCookies(headers) {
  const out = {};
  if (!headers || typeof headers.getSetCookie !== 'function') return out;
  for (const line of headers.getSetCookie()) {
    const first = String(line).split(';')[0];
    const idx = first.indexOf('=');
    if (idx <= 0) continue;
    const name = first.slice(0, idx).trim();
    const value = first.slice(idx + 1).trim();
    if (name) out[name] = value;
  }
  return out;
}

/** 扫码成功时 data.url 的查询参数里也带有同套 Cookie，作 Set-Cookie 的备用来源 */
function cookiesFromUrl(url) {
  const out = {};
  if (!url) return out;
  try {
    const u = new URL(url);
    for (const name of AUTH_COOKIE_NAMES) {
      const v = u.searchParams.get(name);
      if (v) out[name] = v;
    }
  } catch (_) { /* 非法 URL 忽略 */ }
  return out;
}

function cookieToMap(cookie) {
  const map = {};
  for (const part of String(cookie || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name && value) map[name] = value;
  }
  return map;
}

function cookieMapToString(map) {
  const keys = Object.keys(map).filter((k) => map[k] != null && map[k] !== '');
  keys.sort((a, b) => {
    const ia = COOKIE_ORDER.indexOf(a);
    const ib = COOKIE_ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
  return keys.map((k) => `${k}=${map[k]}`).join('; ');
}

/** 生成 correspondPath：RSA-OAEP(SHA-256/MGF1-SHA-256) 加密 "refresh_<毫秒时间戳>" 后转小写 hex */
function correspondPath(timestamp) {
  const key = crypto.createPublicKey({ key: CORRESPOND_PUBLIC_KEY, format: 'jwk' });
  const encrypted = crypto.publicEncrypt(
    { key, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    Buffer.from(`refresh_${timestamp}`, 'utf8')
  );
  return encrypted.toString('hex');
}

function httpError(message) {
  const e = new Error(message);
  e.status = 400;
  return e;
}

async function fetchJson(url, { cookie = '', headers = {}, method = 'GET', body, fetchImpl = fetch, timeout = 10000 } = {}) {
  const res = await fetchImpl(url, {
    method,
    headers: {
      ...HEADERS,
      Accept: 'application/json, text/plain, */*',
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers,
    },
    body,
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return { res, json: await res.json() };
}

/** 校验登录态并取账号资料；无效返回 null */
async function fetchNav(cookie, fetchImpl = fetch) {
  try {
    const { json } = await fetchJson('https://api.bilibili.com/x/web-interface/nav', { cookie, fetchImpl });
    if (json && json.code === 0 && json.data && json.data.isLogin) {
      return {
        uid: String(json.data.mid || ''),
        uname: String(json.data.uname || ''),
        avatar: String(json.data.face || ''),
      };
    }
  } catch (_) { /* 网络异常与未登录同样按无效处理 */ }
  return null;
}

/** 创建登录二维码：返回 { key, url }，前端将 url 渲染成二维码 */
async function generateQr(fetchImpl = fetch) {
  const { json } = await fetchJson('https://passport.bilibili.com/x/passport-login/web/qrcode/generate', { fetchImpl });
  if (!json || json.code !== 0 || !json.data || !json.data.qrcode_key) {
    throw new Error(`获取登录二维码失败${json && json.message ? `：${json.message}` : ''}`);
  }
  return { key: String(json.data.qrcode_key), url: String(json.data.url || '') };
}

/**
 * 轮询扫码状态。
 * 返回 { state: 'waiting' | 'scanned' | 'expired' | 'error', message? }
 * 或成功时 { state: 'success', cookie, cookies, refreshToken, profile }
 */
async function pollQr(key, fetchImpl = fetch) {
  const url = `https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(key || '')}`;
  let res;
  let json;
  try {
    const r = await fetchImpl(url, { headers: { ...HEADERS, Accept: 'application/json, text/plain, */*' }, signal: AbortSignal.timeout(10000) });
    res = r;
    if (!r.ok) return { state: 'error', message: `HTTP ${r.status}` };
    json = await r.json();
  } catch (err) {
    return { state: 'error', message: `轮询失败：${err.message}` };
  }
  if (!json || json.code !== 0) {
    return { state: 'error', message: (json && json.message) || `code=${json && json.code}` };
  }
  const data = json.data || {};
  const code = Number(data.code);
  if (code === QR_WAITING) return { state: 'waiting' };
  if (code === QR_SCANNED) return { state: 'scanned' };
  if (code === QR_EXPIRED) return { state: 'expired' };
  if (code !== QR_SUCCESS) return { state: 'error', message: data.message || `扫码状态码 ${code}` };

  const cookies = { ...cookiesFromUrl(data.url), ...parseSetCookies(res.headers) };
  if (!cookies.SESSDATA) return { state: 'error', message: '登录成功但未获取到 SESSDATA' };
  const cookie = cookieMapToString(cookies);
  const profile = (await fetchNav(cookie, fetchImpl)) || {};
  return {
    state: 'success',
    cookies,
    cookie,
    refreshToken: String(data.refresh_token || ''),
    profile,
  };
}

/**
 * 检查并在需要时刷新 Cookie。
 * 返回：
 *   { refreshed: true, cookies, cookie, refreshToken }
 *   { refreshed: false }          // 当前无需刷新
 *   { needsLogin: true }          // 登录态已失效，需要重新扫码
 * 出错时 throw，由调用方静默降级（继续用旧 Cookie）
 */
async function refreshIfNeeded({ cookie, refreshToken }, fetchImpl = fetch) {
  const map = cookieToMap(cookie);
  if (!refreshToken || !map.bili_jct) return { refreshed: false };

  const { json: info } = await fetchJson(
    `https://passport.bilibili.com/x/passport-login/web/cookie/info?csrf=${encodeURIComponent(map.bili_jct)}`,
    { cookie, fetchImpl }
  );
  if (info && info.code === -101) return { needsLogin: true };
  if (!info || info.code !== 0 || !info.data) throw new Error(`cookie/info 返回 code=${info && info.code}`);
  if (!info.data.refresh) return { refreshed: false };

  // 换取实时刷新口令 refresh_csrf
  const path = correspondPath(info.data.timestamp || Date.now());
  const cRes = await fetchImpl(`https://www.bilibili.com/correspond/1/${path}`, {
    headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', Cookie: cookie },
    signal: AbortSignal.timeout(10000),
  });
  if (!cRes.ok) throw new Error(`获取 refresh_csrf 失败（HTTP ${cRes.status}）`);
  const html = await cRes.text();
  const match = String(html).match(/<div[^>]*id=["']1-name["'][^>]*>([^<]*)<\/div>/);
  const refreshCsrf = match ? match[1].trim() : '';
  if (!refreshCsrf) throw new Error('未从对应页面解析到 refresh_csrf');

  // 执行刷新：新 Cookie 在 Set-Cookie 中，新 refresh_token 在 data 中
  const refreshBody = new URLSearchParams({
    csrf: map.bili_jct,
    refresh_csrf: refreshCsrf,
    source: 'main_web',
    refresh_token: refreshToken,
  }).toString();
  const { res: rRes, json: rJson } = await fetchJson('https://passport.bilibili.com/x/passport-login/web/cookie/refresh', {
    method: 'POST',
    cookie,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: refreshBody,
    fetchImpl,
  });
  if (rJson && rJson.code === -101) return { needsLogin: true };
  if (!rJson || rJson.code !== 0) {
    throw new Error(`刷新 Cookie 失败（code=${rJson && rJson.code}${rJson && rJson.message ? ` ${rJson.message}` : ''}）`);
  }
  const newCookies = { ...map, ...parseSetCookies(rRes.headers) };
  if (!newCookies.SESSDATA || !newCookies.bili_jct) throw new Error('刷新成功但未返回新的 SESSDATA / bili_jct');
  const newRefresh = String((rJson.data && rJson.data.refresh_token) || refreshToken);
  const newCookie = cookieMapToString(newCookies);

  // 确认更新：作废旧 refresh_token（失败不影响新凭据生效）
  try {
    const confirmBody = new URLSearchParams({ csrf: newCookies.bili_jct, refresh_token: refreshToken }).toString();
    await fetchJson('https://passport.bilibili.com/x/passport-login/web/confirm/refresh', {
      method: 'POST',
      cookie: newCookie,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: confirmBody,
      fetchImpl,
    });
  } catch (_) { /* 忽略确认失败 */ }

  return { refreshed: true, cookies: newCookies, cookie: newCookie, refreshToken: newRefresh };
}

module.exports = {
  parseSetCookies,
  cookiesFromUrl,
  cookieToMap,
  cookieMapToString,
  correspondPath,
  fetchNav,
  generateQr,
  pollQr,
  refreshIfNeeded,
  QR_WAITING,
  QR_SCANNED,
  QR_EXPIRED,
  QR_SUCCESS,
};
