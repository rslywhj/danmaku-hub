'use strict';

/**
 * 小红书 edith 接口会话：游客激活（login/activate → web_session）与 RWP 令牌（celestial/lt → a_lt）。
 * 同时支持用浏览器登录得到的 Cookie（含 a1 + web_session）直接换取令牌。
 */

const crypto = require('crypto');
const sign = require('../connectors/xhs-sign');

const EDITH_HOST = 'https://edith.xiaohongshu.com';
const DEFAULT_UA = sign.UA;

function parseCookieString(str) {
  const out = {};
  for (const part of String(str || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function cookieHeader(map) {
  return Object.entries(map).map(([k, v]) => `${k}=${v}`).join('; ');
}

function quoteValue(v) {
  return encodeURIComponent(String(v)).replace(/%2C/g, ',');
}

function buildQuery(query) {
  if (!query || typeof query !== 'object') return '';
  const keys = Object.keys(query).filter((k) => query[k] !== undefined && query[k] !== null).sort();
  if (!keys.length) return '';
  return '?' + keys.map((k) => `${k}=${quoteValue(query[k])}`).join('&');
}

function randomDeviceId() {
  const b = crypto.randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function pickSetCookies(headers) {
  const out = {};
  let list = [];
  if (headers && typeof headers.getSetCookie === 'function') list = headers.getSetCookie();
  else if (headers && typeof headers.raw === 'function') list = headers.raw()['set-cookie'] || [];
  else if (headers && headers['set-cookie']) list = [].concat(headers['set-cookie']);
  for (const line of list) {
    const kv = String(line).split(';')[0];
    const i = kv.indexOf('=');
    if (i > 0) out[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
  }
  return out;
}

function signFor(method, uri, cookies, signPayload, tsMs) {
  return sign.signHeaders(method, uri, cookies, signPayload, tsMs);
}

/**
 * 调用 edith 接口。
 * @param {object} opts { method, uri, cookies, query, body, bodyString, extraHeaders, fetchImpl, tsMs }
 * @returns {Promise<{status:number, json:any, text:string, headers:any, setCookies:object}>}
 */
async function edithRequest(opts) {
  const method = String(opts.method || 'GET').toUpperCase();
  const fetchImpl = opts.fetchImpl || fetch;
  const queryStr = method === 'GET' ? buildQuery(opts.query) : '';
  const bodyString = method === 'POST'
    ? (typeof opts.bodyString === 'string' ? opts.bodyString : JSON.stringify(opts.body === undefined ? {} : opts.body))
    : null;
  const signPayload = method === 'POST' ? bodyString : (opts.query && Object.keys(opts.query).length ? opts.query : null);
  const headers = {
    'User-Agent': DEFAULT_UA,
    Referer: 'https://www.xiaohongshu.com/',
    Origin: 'https://www.xiaohongshu.com',
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Cookie: cookieHeader(opts.cookies || {}),
  };
  if (method === 'POST') headers['Content-Type'] = 'application/json;charset=UTF-8';
  Object.assign(headers, signFor(method, opts.uri, opts.cookies, signPayload, opts.tsMs));
  if (opts.extraHeaders) Object.assign(headers, opts.extraHeaders);

  const res = await fetchImpl(EDITH_HOST + opts.uri + queryStr, {
    method,
    headers,
    body: method === 'POST' ? bodyString : undefined,
    signal: AbortSignal.timeout(opts.timeoutMs || 15000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* 保持 null */ }
  return { status: res.status, json, text, headers: res.headers, setCookies: pickSetCookies(res.headers) };
}

/**
 * 创建游客会话（纯协议，无需账号）。
 * @returns {{a1, webId, webSession, userId, deviceId, aLt, rLt, expiredAt, cookies, registered:boolean}}
 */
async function createGuestSession({ fetchImpl, now } = {}) {
  const a1 = sign.generateA1(now);
  const webId = sign.generateWebId(a1);
  const deviceId = randomDeviceId();
  const cookies = {
    a1,
    webId,
    xsecappid: sign.XSEC_APP_ID,
    webBuild: '6.41.3',
    loadts: String(Date.now()),
  };

  // 1) 激活游客身份 → web_session / user_id
  const pubKey = crypto.randomBytes(32).toString('base64');
  const actBody = `{"client_public_key_base64":"${pubKey}"}`;
  const act = await edithRequest({ method: 'POST', uri: '/api/sns/web/v1/login/activate', cookies, bodyString: actBody, fetchImpl });
  const ad = act.json && act.json.data;
  if (!act.json || act.json.success === false || act.json.code !== 0 || !ad || !ad.session || !ad.user_id) {
    const msg = (act.json && (act.json.msg || act.json.message)) || `HTTP ${act.status}`;
    const err = new Error(`小红书游客会话激活失败：${msg}`);
    err.code = act.json && act.json.code;
    throw err;
  }
  cookies.web_session = ad.session;
  if (act.setCookies.web_session) cookies.web_session = act.setCookies.web_session;

  const session = {
    a1, webId, deviceId,
    webSession: cookies.web_session,
    userId: String(ad.user_id),
    aLt: '', rLt: '', expiredAt: 0,
    cookies,
    registered: false,
  };
  await refreshLt(session, { fetchImpl, now });
  return session;
}

/** 用已有 Cookie（浏览器登录或手动粘贴）构建会话并换取 a_lt 令牌 */
async function sessionFromCookie(cookieString, { fetchImpl, now } = {}) {
  const cookies = parseCookieString(cookieString);
  if (!cookies.a1) cookies.a1 = sign.generateA1(now);
  if (!cookies.webId) cookies.webId = sign.generateWebId(cookies.a1);
  if (!cookies.xsecappid) cookies.xsecappid = sign.XSEC_APP_ID;
  if (!cookies.web_session) {
    const err = new Error('小红书 Cookie 缺少 web_session，请重新登录');
    err.fatal = true;
    throw err;
  }
  const session = {
    a1: cookies.a1,
    webId: cookies.webId,
    deviceId: randomDeviceId(),
    webSession: cookies.web_session,
    userId: String(cookies.user_id || cookies.userId || cookies.guest_id || ''),
    aLt: '', rLt: '', expiredAt: 0,
    cookies,
    registered: true,
  };
  await refreshLt(session, { fetchImpl, now });
  return session;
}

/** 重新获取 RWP 令牌 a_lt（半寿期缓存） */
async function refreshLt(session, { fetchImpl, now } = {}) {
  const r = await edithRequest({
    method: 'GET',
    uri: '/api/sns/web/v1/celestial/lt',
    cookies: session.cookies,
    extraHeaders: { c_device_id: session.deviceId },
    fetchImpl,
  });
  const d = r.json && r.json.data;
  const aLt = d && (d.a_lt || d.aLt);
  if (!r.json || r.json.success === false || !aLt) {
    const code = r.json && r.json.code;
    const msg = (r.json && (r.json.msg || r.json.message)) || `HTTP ${r.status}`;
    const err = new Error(`小红书弹幕令牌获取失败：${msg}${code !== undefined ? `（code=${code}）` : ''}`);
    if (code === -101 || code === -100) err.needsLogin = true;
    throw err;
  }
  session.aLt = aLt;
  session.rLt = d.r_lt || d.rLt || '';
  const exp = Number(d.expired_time || d.expiredTime) > 0 ? Number(d.expired_time || d.expiredTime) : 10080;
  session.expiredAt = (now || Date.now()) + (exp * 1000) / 2;
  return session;
}

/** 获取当前登录账号信息（需要已登录 Cookie）；失败返回 null */
async function fetchMe(cookieString, { fetchImpl } = {}) {
  const cookies = parseCookieString(cookieString);
  if (!cookies.a1 || !cookies.web_session) return null;
  try {
    const r = await edithRequest({ method: 'GET', uri: '/api/sns/web/v2/user/me', cookies, fetchImpl });
    const info = r.json && r.json.data && (r.json.data.userInfo || r.json.data);
    if (!r.json || r.json.success === false || !info) return null;
    if (!info.userId && !info.user_id && !info.nickname) return null;
    return {
      uid: String(info.userId || info.user_id || info.userid || ''),
      uname: String(info.nickname || info.nickName || info.name || ''),
      avatar: String(info.images || info.image || info.avatar || ''),
    };
  } catch (_) {
    return null;
  }
}

module.exports = {
  EDITH_HOST,
  parseCookieString,
  cookieHeader,
  edithRequest,
  createGuestSession,
  sessionFromCookie,
  refreshLt,
  fetchMe,
};
