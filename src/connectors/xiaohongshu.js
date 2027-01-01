'use strict';

/**
 * 小红书直播弹幕连接器（RWP 协议，游客即可收听）。
 *
 * 流程：游客激活（login/activate → web_session/user_id）→ celestial/lt（→ a_lt）
 *       → wss://apppush-rws.xiaohongshu.com/rwp → auth / register room / join LIVE
 *       → 每 8 秒链路 ping + 每 30 秒业务心跳 → t=4 下行帧解析 base64+JSON 事件。
 *
 * 注意：小红书对部分机房 / 境外网络会返回风控（“当前网络存在风险”，code=300012 / -1），
 * 此时可改用浏览器登录后粘贴 Cookie，或在普通家庭网络运行。
 */

const crypto = require('crypto');
const { BaseConnector } = require('./base');
const auth = require('../core/xiaohongshu-auth');
const { UA } = require('./xhs-sign');

const RWP_URL = 'wss://apppush-rws.xiaohongshu.com/rwp';
const PING_EVERY_MS = 8 * 1000;
const HEART_EVERY_MS = 30 * 1000;
const ACK_TIMEOUT_MS = 15000;

const IGNORED_TYPES = new Set([
  'letter_refresh', 'viewer_heart', 'refresh', 'room_func_state_change',
  'live_banner_resource', 'goods_rank_entrance_im', 'linkmic_score_change',
  'linkmic_switch_audio',
]);

function fatal(message) {
  const e = new Error(message);
  e.fatal = true;
  return e;
}

function retryable(message) {
  const e = new Error(message);
  e.fatal = false;
  return e;
}

/** 解析房间输入：支持纯数字 ID 或直播链接 */
function parseXhsRoomId(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  if (/^\d{6,}$/.test(raw)) return raw;
  const m = raw.match(/livestream\/([0-9A-Za-z]+)/) || raw.match(/[?&]room_id=([0-9A-Za-z]+)/) || raw.match(/\/live\/([0-9A-Za-z]+)/);
  if (m) return m[1];
  const digits = raw.match(/(\d{8,})/);
  return digits ? digits[1] : '';
}

function mid() {
  return `${crypto.randomBytes(6).toString('hex')}-${Date.now().toString(16)}`;
}

/* ---------------- 帧构造 ---------------- */

function buildAuthFrame(midStr, { aLt, uid, deviceId, fingerprint, userAgent }) {
  return {
    v: 1, t: 2, m: midStr,
    b: {
      d: {
        a: 1, s: 0,
        b: {
          appId: 'xhs-pc',
          authInfo: { authType: 'generic', sid: aLt, uid: String(uid), domain: 'red' },
          deviceInfo: {
            deviceId,
            fingerprint: String(fingerprint || Date.now()),
            platform: 'browser',
            os: 'web',
            osVersion: '10.15',
            deviceName: 'Chrome',
            appVersion: '131.0.0.0',
            userAgent: userAgent || UA,
          },
          serviceTag: '',
          bizInfos: [{ bizName: 'push', serializeType: 'json' }],
          roomInfo: [],
          roomInfos: [],
          tagInfo: [],
          extInfo: {},
          state: 1,
        },
      },
    },
  };
}

function buildRegisterFrame(midStr) {
  return {
    v: 1, t: 2, m: midStr,
    b: { d: { a: 1, s: 1, b: { bizInfo: { bizName: 'room', serializeType: 'json' }, register: true } } },
  };
}

function buildJoinFrame(midStr, roomId) {
  return {
    v: 1, t: 2, m: midStr,
    b: { d: { a: 1, s: 8, b: { info: { bizName: 'room', roomId: String(roomId), roomType: 'LIVE' } } } },
  };
}

function buildHeartbeatFrame(midStr, roomId, uid) {
  const custom = JSON.stringify({
    type: 'viewer_heart',
    priority: 0,
    profile: { nickname: '', avatar: '', user_id: String(uid || ''), role: 0 },
    source: 'web_live',
    desc: '',
  });
  const body = JSON.stringify({ roomId: String(roomId), roomType: 'LIVE', command: 1, customData: custom });
  return {
    v: 1, t: 3, m: midStr,
    b: { d: { a: 0, c: 'liveHeartBeat', biz: 'room', b: Buffer.from(body, 'utf8').toString('base64'), e: {}, s: 'rrmp.o.l' } },
  };
}

function buildPingFrame(midStr) {
  return { v: 1, t: 2, m: midStr, b: { d: { a: 1, s: 6, b: {} } } };
}

/* ---------------- 帧解析 ---------------- */

function ackInfo(frame) {
  const a = frame && frame.b && frame.b.a;
  if (!a || typeof a !== 'object') return null;
  const code = Number(a.c);
  return { code: Number.isFinite(code) ? code : -1, msg: typeof a.m === 'string' ? a.m : '' };
}

/** 从 t=4 推送帧中取出各条 item 的 base64 数据 */
function parsePushFrame(frame) {
  if (!frame || Number(frame.t) !== 4) return [];
  const b = frame.b || {};
  const d = b.d && typeof b.d === 'object' ? b.d : b; // 兼容 b.d.b 与 b.b 两种结构
  const list = Array.isArray(d.b) ? d.b : [];
  const out = [];
  for (const item of list) {
    if (item && typeof item.d === 'string' && item.d) out.push({ msgId: String(item.m || ''), d: item.d });
  }
  return out;
}

function decodeBase64Any(s) {
  try { return Buffer.from(s, 'base64').toString('utf8'); } catch (_) { /* 继续 */ }
  try { return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'); } catch (_) { /* 继续 */ }
  return '';
}

/** 解码 item.d：base64 → JSON → { roomMsg, customData } */
function decodeItem(d) {
  if (!d) return null;
  const raw = decodeBase64Any(d);
  let roomMsg;
  try { roomMsg = JSON.parse(raw); } catch (_) { return null; }
  if (!roomMsg || typeof roomMsg !== 'object') return null;
  let cd = roomMsg.customData;
  if (typeof cd === 'string') {
    try { cd = JSON.parse(cd); } catch (_) { return null; }
  }
  if (!cd || typeof cd !== 'object') return null;
  return { roomMsg, customData: cd };
}

function str(v) {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return '';
}

function num(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function pick(obj, ...keys) {
  for (const k of keys) {
    if (obj && obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
  }
  return '';
}

function userFrom(obj) {
  const p = obj && typeof obj === 'object' ? obj : {};
  return {
    id: str(pick(p, 'user_id', 'userId', 'id')),
    name: str(pick(p, 'nickname', 'nick_name', 'name')),
    avatar: str(pick(p, 'avatar', 'images', 'imageb', 'image')),
  };
}

function profileOf(cd) {
  const p = cd.profile || cd.user_info || cd.send_user_info || null;
  return userFrom(p);
}

/**
 * 把 customData 映射为统一事件。
 * 返回 [] 表示忽略；返回 [event, ...] 表示可产生多条（通常一条）。
 */
function mapCustomData(cd, meta = {}) {
  if (!cd || typeof cd !== 'object') return [];
  const type = str(cd.type);
  if (!type || IGNORED_TYPES.has(type)) return [];

  if (type === 'text' || type === 'text_message') {
    const user = profileOf(cd);
    const content = str(pick(cd, 'desc', 'content', 'text'));
    if (!content) return [];
    return [{ type: 'danmaku', user, content }];
  }

  if (type === 'audience_join_v2' || type === 'fansgroup_join_room_effect') {
    return [{ type: 'enter', user: profileOf(cd) }];
  }

  if (['praise', 'like', 'combo_praise', 'light', 'like_comment', 'live_like', 'live_common_msg_action'].includes(type)) {
    const user = profileOf(cd);
    if (!user.name && user.id) user.name = user.id;
    const count = Math.max(1, Math.round(num(cd.praise_info && cd.praise_info.count) || 1));
    return [{ type: 'like', user, count }];
  }

  if (['gift_dock_and_effect', 'gift_comment', 'gift_settle'].includes(type)) {
    const user = userFrom(cd.send_user_info || cd.profile || {});
    const gi = cd.base_gift_info || cd.gift_info || {};
    const name = str(gi.name) || '礼物';
    const count = Math.max(1, Math.round(num(pick(cd, 'count', 'num')) || 1));
    const coins = num(pick(gi, 'coins', 'price'));
    // 小红书礼物以「薯币」计价，1 薯币 ≈ 0.1 元
    const unit = coins > 0 ? coins / 10 : 0;
    return [{ type: 'gift', user, gift: { name, count, unit } }];
  }

  if (type === 'follow_emcee') {
    return [{ type: 'follow', user: profileOf(cd) }];
  }

  const rawType = type.startsWith('share') ? 'share' : '';
  if (rawType) return [{ type: 'share', user: profileOf(cd) }];

  void meta;
  return [];
}

/** 整帧 → 事件数组（含原始 customData 供调试） */
function parsePushFrameToEvents(frame) {
  const out = [];
  for (const item of parsePushFrame(frame)) {
    const decoded = decodeItem(item.d);
    if (!decoded) continue;
    for (const ev of mapCustomData(decoded.customData)) {
      out.push({ ...ev, _msgId: item.msgId || decoded.roomMsg.msgId || '', _custom: decoded.customData });
    }
  }
  return out;
}

/* ---------------- 连接器 ---------------- */

class XiaohongshuConnector extends BaseConnector {
  constructor(room, ctx) {
    super(room, ctx);
    this.ws = null;
    this.roomId = '';
    this.session = null;
    this.pingTimer = null;
    this.heartTimer = null;
    this.pending = new Map();
    this.joined = false;
    this.finished = false;
  }

  async connect() {
    this.closed = false;
    this.finished = false;
    this.joined = false;
    const roomId = parseXhsRoomId(this.room.roomId);
    if (!roomId) throw fatal('小红书直播间 ID 格式不正确：请填写直播链接或 livestream/ 后面的数字');
    this.roomId = roomId;

    const cookie = this.cookieFor();
    try {
      this.session = cookie
        ? await auth.sessionFromCookie(cookie)
        : await auth.createGuestSession();
    } catch (err) {
      throw retryable(this._decorateError(err));
    }

    await this._open();
  }

  _decorateError(err) {
    const msg = (err && err.message) || String(err);
    if (/网络存在风险|300012|风控/.test(msg) || (err && (err.code === -1 || err.code === 300012))) {
      return `${msg}（小红书风控：当前网络或 IP 被限制，请更换网络，或在浏览器登录后使用登录态重试）`;
    }
    return msg;
  }

  _open() {
    return new Promise((resolve, reject) => {
      let ws;
      try {
        ws = new WebSocket(RWP_URL, { headers: { 'User-Agent': UA, Origin: 'https://www.xiaohongshu.com' } });
      } catch (err) {
        reject(retryable(`小红书弹幕通道创建失败：${err.message}`));
        return;
      }
      this.ws = ws;
      let opened = false;
      let settled = false;

      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        if (err) {
          this._cleanupTimers();
          try { ws.close(); } catch (_) { /* noop */ }
          reject(err);
        } else {
          resolve();
        }
      };

      const connectTimer = setTimeout(() => {
        finish(retryable('小红书弹幕通道握手超时'));
      }, 20000);
      if (connectTimer.unref) connectTimer.unref();

      ws.addEventListener('open', () => {
        opened = true;
        this._handshake().then(() => {
          if (this.closed) { finish(retryable('已断开')); return; }
          this.joined = true;
          this._startTimers();
          finish(null);
        }).catch((err) => finish(err));
      });

      ws.addEventListener('message', (ev) => {
        if (typeof ev.data !== 'string') return;
        let frame;
        try { frame = JSON.parse(ev.data); } catch (_) { return; }
        if (!frame || typeof frame !== 'object') return;
        const t = Number(frame.t);
        if (t === 4) {
          this._handlePush(frame);
          return;
        }
        const ack = ackInfo(frame);
        if (ack) {
          const key = frame.m && this.pending.has(frame.m) ? frame.m : null;
          if (key) {
            const { resolve: res } = this.pending.get(key);
            this.pending.delete(key);
            res(ack);
          }
        }
      });

      ws.addEventListener('error', (e) => {
        const msg = (e && e.message) || (e && e.error && e.error.message) || '';
        if (!opened) finish(retryable(`小红书弹幕通道连接失败${msg ? `：${msg}` : ''}`));
      });

      ws.addEventListener('close', (ev) => {
        this._cleanupTimers();
        if (!opened) {
          finish(retryable(`小红书弹幕通道关闭（code=${ev && ev.code}）`));
          return;
        }
        if (this.closed) {
          finish(null);
          return;
        }
        if (!this.joined) {
          finish(retryable('小红书弹幕通道在入房前断开'));
          return;
        }
        if (!this.finished) {
          this.finished = true;
          this.emit('close', { fatal: false, reason: '小红书弹幕连接已断开' });
        }
      });
    });
  }

  _send(obj) {
    if (!this.ws || this.ws.readyState !== 1) throw retryable('小红书弹幕通道未就绪');
    this.ws.send(JSON.stringify(obj));
  }

  _request(buildFrame, label, timeoutMs = ACK_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const m = mid();
      const timer = setTimeout(() => {
        this.pending.delete(m);
        reject(retryable(`小红书${label}超时`));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this.pending.set(m, {
        resolve: (ack) => {
          clearTimeout(timer);
          if (ack.code === 0) return resolve(ack);
          if (ack.code === 9001 || /房间已关闭|已关闭/.test(ack.msg)) {
            return reject(fatal('小红书直播间不存在、未开播或已关闭'));
          }
          reject(retryable(`小红书${label}失败：${ack.msg || `code=${ack.code}`}`));
        },
      });
      try {
        this._send(buildFrame(m));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(m);
        reject(err);
      }
    });
  }

  async _handshake() {
    const s = this.session;
    await this._request(
      (m) => buildAuthFrame(m, { aLt: s.aLt, uid: s.userId, deviceId: s.deviceId }),
      '认证',
    );
    await this._request((m) => buildRegisterFrame(m), '订阅');
    await this._request((m) => buildJoinFrame(m, this.roomId), '进入直播间');
    // 入房成功后立即发一次业务心跳
    try { this._send(buildHeartbeatFrame(mid(), this.roomId, s.userId)); } catch (_) { /* 忽略 */ }
    this.emitMeta({ title: '', uid: this.roomId });
  }

  _startTimers() {
    this._cleanupTimers();
    this.pingTimer = setInterval(() => {
      try { this._send(buildPingFrame(mid())); } catch (_) { /* 断线由 close 处理 */ }
    }, PING_EVERY_MS);
    this.heartTimer = setInterval(() => {
      try { this._send(buildHeartbeatFrame(mid(), this.roomId, this.session && this.session.userId)); } catch (_) { /* 忽略 */ }
    }, HEART_EVERY_MS);
    if (this.pingTimer.unref) this.pingTimer.unref();
    if (this.heartTimer.unref) this.heartTimer.unref();
  }

  _cleanupTimers() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.heartTimer) clearInterval(this.heartTimer);
    this.pingTimer = null;
    this.heartTimer = null;
  }

  _handlePush(frame) {
    let events = [];
    try { events = parsePushFrameToEvents(frame); } catch (_) { return; }
    for (const ev of events) {
      const { _msgId, _custom, ...clean } = ev;
      const user = { ...(clean.user || {}) };
      if (!user.name) user.name = '小红书用户';
      const now = Date.now();
      if (clean.type === 'danmaku') {
        this.emitEvent({ type: 'danmaku', ts: now, user, content: clean.content });
      } else if (clean.type === 'like') {
        this.emitEvent({ type: 'like', ts: now, user, count: clean.count });
      } else if (clean.type === 'gift') {
        this.emitEvent({ type: 'gift', ts: now, user, gift: clean.gift });
      } else if (clean.type === 'enter' || clean.type === 'follow' || clean.type === 'share') {
        const content = clean.type === 'enter' ? '进入直播间' : clean.type === 'follow' ? '关注了主播' : '分享了直播间';
        this.emitEvent({ type: clean.type, ts: now, user, content });
      }
    }
  }

  disconnect() {
    this.closed = true;
    this._cleanupTimers();
    this.pending.clear();
    if (this.ws) {
      try { this.ws.close(); } catch (_) { /* noop */ }
      this.ws = null;
    }
  }
}

module.exports = {
  XiaohongshuConnector,
  RWP_URL,
  parseXhsRoomId,
  mid,
  buildAuthFrame,
  buildRegisterFrame,
  buildJoinFrame,
  buildHeartbeatFrame,
  buildPingFrame,
  ackInfo,
  parsePushFrame,
  decodeItem,
  mapCustomData,
  parsePushFrameToEvents,
};
