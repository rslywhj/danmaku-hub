'use strict';

/**
 * 跨平台弹幕发送：一条内容同时发送到多个平台的直播间（使用已保存的登录态）。
 *
 * 已接入真实发送的平台：
 *   - bilibili：POST https://api.live.bilibili.com/msg/send（Cookie 需含 SESSDATA + bili_jct）
 *   - douyu：wss://wsproxy.douyu.com 网页网关（登录 Cookie 含 acf_jwt_token / acf_ltkid / acf_stk / acf_did）
 *   - kuaishou：POST https://live.kuaishou.com/live_graphql（SendLiveComment，需登录 Cookie）
 *
 * 其他平台（抖音 / 虎牙 / 小红书 / 视频号）网页端发送受设备指纹、签名或登录态限制，
 * 这里明确标记为不支持，由前端展示原因，不做「假成功」。
 * 模拟弹幕 / 外部推流房间由 Hub 做「本地回显」，不经过本模块。
 */

const crypto = require('crypto');
const {
  serialize: douyuSerialize,
  parseStt: parseDouyuStt,
  unpackPackets: douyuUnpackPackets,
} = require('../connectors/douyu');
const {
  parseKuaishouRoomId,
  extractInitialState,
  parseRoomInfo,
} = require('../connectors/kuaishou');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/** 单条弹幕内容上限（所有平台共用的输入上限） */
const MAX_SEND_TEXT = 200;

/** 各平台真实发送能力与限制；前端用它在发送弹窗里展示「可发送 / 需登录 / 暂不支持」 */
const SEND_CAPABILITIES = {
  bilibili: {
    supported: true,
    requireLogin: true,
    maxLength: 20,
    note: '需要已登录的 B 站账号；单条最多 20 个字符，发送频率受 B 站限制',
  },
  douyu: {
    supported: true,
    requireLogin: true,
    maxLength: 40,
    note: '需要已登录的斗鱼网页账号（Cookie 含 acf_jwt_token 等）；直播间需开播',
  },
  kuaishou: {
    supported: true,
    requireLogin: true,
    maxLength: 40,
    note: '需要已登录的快手网页账号；直播间需开播',
  },
  douyin: {
    supported: false,
    reason: '抖音网页端发送受设备指纹与签名风控限制，暂不支持直接发送，请在抖音直播间内手动发送',
  },
  huya: {
    supported: false,
    reason: '虎牙发送弹幕走登录态 RPC，协议未公开且易变，暂不支持直接发送，请在虎牙直播间内手动发送',
  },
  xiaohongshu: {
    supported: false,
    reason: '小红书发送弹幕需要额外签名接口，暂不支持直接发送，请在小红书直播间内手动发送',
  },
  weixin: {
    supported: false,
    reason: '视频号没有可用的网页端发送接口，暂不支持直接发送',
  },
  bridge: {
    supported: false,
    reason: '自定义接入房间只接受外部推流',
  },
};

const BILI_SEND_MAX = 20;

/* ---------------- 公共工具 ---------------- */

function ok(message = '已发送', extra = {}) {
  return { ok: true, message, ...extra };
}

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

/** 解析 Cookie 字符串为键值表（同名取第一个） */
function parseCookie(cookie) {
  const map = {};
  for (const part of String(cookie || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key && map[key] === undefined) map[key] = val;
  }
  return map;
}

/** 清洗待发送文本：换行/制表符转空格、压缩连续空白、截断到上限 */
function normalizeSendText(raw) {
  const s = String(raw == null ? '' : raw)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\u0000/g, '')
    .replace(/ {2,}/g, ' ')
    .trim();
  const chars = Array.from(s);
  return chars.length > MAX_SEND_TEXT ? chars.slice(0, MAX_SEND_TEXT).join('') : s;
}

/** 房间的发送能力：本地房间（模拟/推流）走本地回显；APP 旁听房间不支持发送；真实房间看平台能力 */
function getSendCapability(room) {
  if (!room) return { supported: false, reason: '房间不存在' };
  if (room.mode === 'demo' || room.mode === 'bridge') {
    return { supported: true, local: true, note: '本地回显：仅显示在聚合台看板与浮层，不会发送到外部平台' };
  }
  if (room.mode === 'app') {
    return { supported: false, reason: 'APP 旁听房间不支持发送（房间号可能是任意标识），请添加该平台的「真实连接」房间后发送' };
  }
  const cap = SEND_CAPABILITIES[room.platform];
  return cap || { supported: false, reason: '该平台暂不支持直接发送' };
}

/* ---------------- B 站 ---------------- */

const BILI_SEND_ERRORS = {
  '-101': 'B 站登录态无效或已过期，请重新扫码登录',
  '-111': '弹幕内容包含违规内容，被 B 站拦截',
  '-400': 'B 站拒绝了请求（参数或内容不符合要求）',
  '-403': 'B 站账号权限不足（可能被禁言或需要完成验证）',
  '-352': '被 B 站风控拦截，请稍后再试',
  '-412': '请求被 B 站风控拦截，请稍后再试',
  '10030': '内容重复、被屏蔽或发送过于频繁，请稍后再试',
  '10031': '发送过于频繁，请稍后再试',
  '10024': '发送过于频繁，请稍后再试',
  '100321': '发送过于频繁，请稍后再试',
};

/** B 站发送失败码 → 可读文案（导出供测试） */
function bilibiliSendError(code, message = '') {
  const key = String(code);
  const mapped = BILI_SEND_ERRORS[key];
  const suffix = message ? `（${message}）` : '';
  return mapped ? `${mapped}${suffix}` : `B 站发送失败（code=${key}${message ? `：${message}` : ''}）`;
}

/** 构造 B 站发送表单（导出供测试） */
function buildBilibiliSendForm({ content, roomId, csrf, now = Date.now() }) {
  return {
    bubble: '0',
    msg: content,
    color: '16777215',
    mode: '1',
    fontsize: '25',
    rnd: String(Math.floor(now / 1000)),
    roomid: String(roomId),
    csrf: String(csrf),
    csrf_token: String(csrf),
    dm_type: '0',
  };
}

async function sendBilibili({ room, content, cookie, fetchImpl = fetch, now = Date.now() }) {
  const jar = parseCookie(cookie);
  const csrf = jar.bili_jct || '';
  if (!jar.SESSDATA || !csrf) {
    return fail('NO_LOGIN', 'B 站未登录或登录态不完整（缺少 SESSDATA / bili_jct），请先在账号页扫码登录或从直播姬导入');
  }
  const len = Array.from(String(content)).length;
  if (len > BILI_SEND_MAX) {
    return fail('TOO_LONG', `B 站单条弹幕最多 ${BILI_SEND_MAX} 个字符（当前 ${len} 个），请缩短后再发送`);
  }
  const rawId = String(room.roomId || '').trim();
  if (!/^\d+$/.test(rawId)) return fail('BAD_ROOM', 'B 站房间号必须为纯数字');

  // 短号转为真实房间号（失败时沿用原标题房号）
  let roomId = rawId;
  try {
    const res = await fetchImpl(`https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${encodeURIComponent(rawId)}`, {
      headers: { 'User-Agent': UA, Referer: 'https://live.bilibili.com/' },
      signal: AbortSignal.timeout(9000),
    });
    const info = await res.json().catch(() => null);
    if (info && Number(info.code) === 0 && info.data && info.data.room_id) roomId = String(info.data.room_id);
  } catch (_) { /* 沿用原始房号 */ }

  const form = buildBilibiliSendForm({ content, roomId, csrf, now });
  let res;
  try {
    res = await fetchImpl('https://api.live.bilibili.com/msg/send', {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        Referer: `https://live.bilibili.com/${roomId}`,
        Origin: 'https://live.bilibili.com',
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: cookie,
      },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(12000),
    });
  } catch (err) {
    return fail('NETWORK', `请求 B 站发送接口失败：${err.message || err}`);
  }
  const text = await res.text().catch(() => '');
  let data = null;
  try { data = JSON.parse(text); } catch (_) { /* 非 JSON 响应 */ }
  if (!data) return fail('HTTP', `B 站返回异常（HTTP ${res.status}）`);
  if (Number(data.code) === 0) return ok('已发送');
  return fail('PLATFORM', bilibiliSendError(data.code, data.msg || data.message || ''), { platformCode: data.code });
}

/* ---------------- 斗鱼 ---------------- */

const DOUYU_VK_SALT = "r5*^5;}2#{$XF[h+;'./.Q'1;,-]f'p[";
const DOUYU_WS_FALLBACK = [
  'wss://wsproxy.douyu.com:6673/',
  'wss://wsproxy.douyu.com:6672/',
  'wss://wsproxy.douyu.com:6671/',
];

/** STT 值转义：先转义 @，再转义 /（顺序不能反，否则 @S 会被二次转义） */
function escapeDouyuStt(value) {
  return String(value == null ? '' : value).replace(/@/g, '@A').replace(/\//g, '@S');
}

/** 按插入顺序拼接 STT 字段表 */
function buildDouyuStt(fields) {
  return Object.keys(fields).map((key) => `${escapeDouyuStt(key)}@=${escapeDouyuStt(fields[key])}/`).join('');
}

/** 斗鱼登录签名 vk = md5(rt + salt + devid) */
function douyuVk(rt, devid) {
  return crypto.createHash('md5').update(`${rt}${DOUYU_VK_SALT}${devid}`).digest('hex');
}

function buildDouyuLogin({ roomId, jar, now = Date.now() }) {
  const rt = Math.floor(now / 1000);
  const devid = jar.acf_did || jar.acf_devid || jar.dy_did || '';
  return buildDouyuStt({
    type: 'loginreq',
    roomid: String(roomId),
    dfl: '',
    username: jar.acf_username || '',
    password: jar.auth_wl || '',
    ltkid: jar.acf_ltkid || '',
    biz: '1',
    stk: jar.acf_stk || '',
    devid,
    ct: '0',
    pt: '2',
    cvr: '0',
    tvr: '7',
    apd: '',
    jwt: jar.acf_jwt_token || jar.dmjwt_token || '',
    rt: String(rt),
    vk: douyuVk(rt, devid),
    ver: '20220825',
    aver: '218101901',
    dmbt: 'edge',
    dmbv: '153',
  });
}

function buildDouyuJoin(roomId, gid = '1') {
  return buildDouyuStt({ type: 'joingroup', rid: String(roomId), gid: String(gid) });
}

function buildDouyuChat({ content, devid, uid, now = Date.now() }) {
  const text = String(content).replace(/\\/g, '＼');
  return buildDouyuStt({
    pe: '0',
    content: text,
    col: '0',
    type: 'chatmessage',
    dy: String(devid || ''),
    sender: String(uid || ''),
    ifs: '0',
    nc: '0',
    dat: '0',
    rev: '0',
    tts: '0',
    admzq: '0',
    cst: String(now),
  });
}

async function resolveDouyuGateway(rid, cookie, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(`https://www.douyu.com/lapi/live/gateway/web/${encodeURIComponent(rid)}?isH5=1`, {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        Referer: `https://www.douyu.com/${rid}`,
        Origin: 'https://www.douyu.com',
        Cookie: cookie || '',
      },
      signal: AbortSignal.timeout(8000),
    });
    const j = await res.json().catch(() => null);
    const data = j && j.data;
    const list = [];
    if (data && Array.isArray(data.wss)) {
      for (const item of data.wss) {
        if (item && item.domain) list.push(`wss://${item.domain}:${item.port || 6673}/`);
      }
    }
    return list.length ? Array.from(new Set(list.concat(DOUYU_WS_FALLBACK))) : DOUYU_WS_FALLBACK;
  } catch (_) {
    return DOUYU_WS_FALLBACK;
  }
}

function douyuSendOnce(url, { rid, jar, content, timeoutMs = 12000 }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let ws = null;
    let timer = null;
    let stage = 'login';
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (ws) ws.close(); } catch (_) { /* noop */ }
      if (err) reject(err); else resolve(val);
    };
    const failure = (code, message) => Object.assign(new Error(message), { code });

    timer = setTimeout(() => finish(failure('TIMEOUT', '斗鱼发送超时，未收到服务器回执（直播间可能未开播或被风控）')), timeoutMs);
    try {
      ws = new WebSocket(url, { headers: { 'User-Agent': UA, Origin: 'https://www.douyu.com' } });
    } catch (err) {
      finish(failure('NETWORK', `连接斗鱼发送网关失败：${err.message}`));
      return;
    }
    ws.binaryType = 'arraybuffer';
    ws.onerror = () => finish(failure('NETWORK', '斗鱼发送网关连接失败'));
    ws.onclose = () => finish(failure('NETWORK', '斗鱼发送网关连接已断开'));
    ws.onopen = () => {
      try {
        ws.send(douyuSerialize(buildDouyuLogin({ roomId: rid, jar })));
      } catch (err) {
        finish(failure('NETWORK', `斗鱼登录请求发送失败：${err.message}`));
      }
    };
    ws.onmessage = (ev) => {
      let buf;
      try { buf = Buffer.isBuffer(ev.data) ? ev.data : Buffer.from(ev.data); } catch (_) { return; }
      for (const body of douyuUnpackPackets(buf)) {
        const f = parseDouyuStt(body);
        const type = String(f.type || '');
        if (type === 'loginres' && stage === 'login') {
          const uid = String(f.userid || f.uid || '0');
          if (!uid || uid === '0') {
            finish(failure('NO_LOGIN', '斗鱼登录失败：登录态无效或已过期，请重新登录斗鱼账号'));
            return;
          }
          try {
            ws.send(douyuSerialize(buildDouyuJoin(rid)));
            ws.send(douyuSerialize(buildDouyuChat({
              content,
              devid: jar.acf_did || jar.acf_devid || jar.dy_did || '',
              uid,
            })));
            stage = 'chat';
          } catch (err) {
            finish(failure('NETWORK', `斗鱼弹幕发送失败：${err.message}`));
          }
        } else if (type === 'chatres' && stage === 'chat') {
          const res = String(f.res || '');
          if (res === '391') {
            finish(null, { ok: true, message: '已发送' });
          } else {
            const cd = Number(f.cd);
            finish(failure('PLATFORM', `斗鱼拒绝发送（res=${res || '空'}${cd > 0 ? `，需等待 ${cd} 秒` : ''}）`));
          }
        } else if (type === 'error') {
          const code = String(f.code || '');
          if (code === '4206' || code === '51') {
            finish(failure('NO_LOGIN', '斗鱼登录态已过期，请重新登录斗鱼账号'));
          } else {
            finish(failure('PLATFORM', `斗鱼返回错误（code=${code || '未知'}）`));
          }
        }
      }
    };
  });
}

async function sendDouyu({ room, content, cookie, fetchImpl = fetch, timeoutMs = 12000 }) {
  const jar = parseCookie(cookie);
  const jwt = jar.acf_jwt_token || jar.dmjwt_token || '';
  if (!jwt || !jar.acf_ltkid || !jar.acf_stk) {
    return fail('NO_LOGIN', '斗鱼未登录或登录态不完整（缺少 acf_jwt_token / acf_ltkid / acf_stk），请先在账号页登录斗鱼');
  }
  const rid = String(room.roomId || '').trim();
  if (!/^\d+$/.test(rid)) return fail('BAD_ROOM', '斗鱼房间号必须为纯数字');

  const urls = await resolveDouyuGateway(rid, cookie, fetchImpl);
  let lastErr = null;
  for (const url of urls) {
    try {
      const out = await douyuSendOnce(url, { rid, jar, content, timeoutMs });
      return ok(out.message || '已发送');
    } catch (err) {
      lastErr = err;
      if (err && (err.code === 'NO_LOGIN' || err.code === 'PLATFORM' || err.code === 'TIMEOUT')) break;
    }
  }
  return fail((lastErr && lastErr.code) || 'FAILED', (lastErr && lastErr.message) || '斗鱼发送失败');
}

/* ---------------- 快手 ---------------- */

const KS_SEND_QUERY = 'mutation SendLiveComment($liveStreamId: String, $content: String, $color: String) {\n sendLiveComment(liveStreamId: $liveStreamId, content: $content, color: $color) {\n result\n __typename\n }\n}\n';

/** 快手发送返回 → 可读结果（导出供测试） */
function mapKuaishouSendResponse(status, payload, rawText = '') {
  const j = payload;
  if (status === 401 || status === 403) return fail('NO_LOGIN', '快手登录态无效或已过期，请重新登录快手账号');
  if (!j || typeof j !== 'object') return fail('HTTP', `快手返回异常（HTTP ${status}）`);
  const topResult = j.result != null ? String(j.result) : '';
  const topMsg = String(j.error_msg || j.errorMsg || j.message || '');
  if (topResult === '109' || /no login|not login|未登录/i.test(topMsg)) {
    return fail('NO_LOGIN', '快手登录态无效或已过期，请重新登录快手账号');
  }
  if (topResult === '400002' || /captcha/i.test(topMsg)) {
    return fail('RISK', '快手触发风控验证，请稍后再试或在浏览器完成验证');
  }
  if (Array.isArray(j.errors) && j.errors.length) {
    const msg = String(j.errors[0] && j.errors[0].message || '');
    if (/captcha|risk|风控/i.test(msg)) return fail('RISK', '快手触发风控验证，请稍后再试或在浏览器完成验证');
    if (/login|登录/i.test(msg)) return fail('NO_LOGIN', '快手登录态无效或已过期，请重新登录快手账号');
    return fail('PLATFORM', `快手返回错误：${msg.slice(0, 120) || rawText.slice(0, 120)}`);
  }
  const node = j.data && j.data.sendLiveComment;
  if (!node) {
    return fail('PLATFORM', `快手未返回发送结果${topResult ? `（result=${topResult}${topMsg ? `，${topMsg}` : ''}）` : ''}`);
  }
  const result = String(node.result == null ? '' : node.result);
  if (!result || result === '0' || /fail|error|false|denied|ban/i.test(result)) {
    return fail('PLATFORM', `快手发送失败（result=${result || '空'}）`);
  }
  return ok('已发送');
}

async function sendKuaishou({ room, content, cookie, fetchImpl = fetch }) {
  const jar = parseCookie(cookie);
  if (!cookie || !(jar['kuaishou.server.web_st'] || jar['kuaishou.server.web_ph'] || jar.userId || jar.kwfv1)) {
    return fail('NO_LOGIN', '快手未登录（缺少登录 Cookie），请先在账号页完成快手网页端登录');
  }
  const principalId = parseKuaishouRoomId(room.roomId);
  if (!principalId) return fail('BAD_ROOM', '快手房间号格式不正确，请填写快手号（live.kuaishou.com/u/ 后面的部分）');

  const pageUrl = `https://live.kuaishou.com/u/${encodeURIComponent(principalId)}`;
  let pageRes;
  try {
    pageRes = await fetchImpl(pageUrl, {
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', Cookie: cookie, Referer: 'https://live.kuaishou.com/' },
      signal: AbortSignal.timeout(12000),
    });
  } catch (err) {
    return fail('NETWORK', `请求快手直播间页面失败：${err.message || err}`);
  }
  if (pageRes.status >= 400) return fail('HTTP', `快手直播间页面返回 HTTP ${pageRes.status}`);
  const html = await pageRes.text();
  const state = extractInitialState(html);
  const info = state ? parseRoomInfo(state) : null;
  if (!info) return fail('PLATFORM', '快手直播间页面结构变化，未能解析房间信息');
  if (!info.living || !info.liveStreamId) return fail('NOT_LIVE', '快手直播间未开播或不存在，无法发送');

  const body = {
    operationName: 'SendLiveComment',
    variables: { liveStreamId: info.liveStreamId, content, color: '#ffffff' },
    query: KS_SEND_QUERY,
  };
  const headers = {
    'User-Agent': UA,
    Accept: 'application/json, text/plain, */*',
    'Content-Type': 'application/json',
    Origin: 'https://live.kuaishou.com',
    Referer: pageUrl,
    Cookie: cookie,
  };
  if (jar.kwfv1) headers.kww = jar.kwfv1;

  let res;
  try {
    res = await fetchImpl('https://live.kuaishou.com/live_graphql', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12000),
    });
  } catch (err) {
    return fail('NETWORK', `请求快手发送接口失败：${err.message || err}`);
  }
  const text = await res.text().catch(() => '');
  let data = null;
  try { data = JSON.parse(text); } catch (_) { /* 非 JSON */ }
  return mapKuaishouSendResponse(res.status, data, text);
}

/* ---------------- 分发 ---------------- */

/** 向单个房间发送（不处理本地回显，由 Hub 负责）；返回统一结果对象 */
async function sendToRoom(room, content, { cookie = '', fetchImpl = fetch, now } = {}) {
  const cap = getSendCapability(room);
  if (!cap.supported) return fail('UNSUPPORTED', cap.reason || '该平台暂不支持直接发送');
  if (cap.local) return ok('本地回显', { local: true });
  switch (room.platform) {
    case 'bilibili': return sendBilibili({ room, content, cookie, fetchImpl, now });
    case 'douyu': return sendDouyu({ room, content, cookie, fetchImpl });
    case 'kuaishou': return sendKuaishou({ room, content, cookie, fetchImpl });
    default: return fail('UNSUPPORTED', '该平台暂不支持直接发送');
  }
}

module.exports = {
  UA,
  MAX_SEND_TEXT,
  BILI_SEND_MAX,
  SEND_CAPABILITIES,
  DOUYU_VK_SALT,
  KS_SEND_QUERY,
  parseCookie,
  normalizeSendText,
  getSendCapability,
  sendToRoom,
  sendBilibili,
  sendDouyu,
  sendKuaishou,
  bilibiliSendError,
  buildBilibiliSendForm,
  mapKuaishouSendResponse,
  escapeDouyuStt,
  buildDouyuStt,
  douyuVk,
  buildDouyuLogin,
  buildDouyuJoin,
  buildDouyuChat,
};
