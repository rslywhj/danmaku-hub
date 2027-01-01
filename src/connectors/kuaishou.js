'use strict';

/**
 * 快手直播弹幕连接器。
 *
 * 房间信息：请求 https://live.kuaishou.com/u/<快手号>，从页面内嵌的 __INITIAL_STATE__.liveroom
 * 取 liveStream.id、主播信息、开播状态；如页面状态已带 websocketUrls + token 可直接走 WebSocket。
 *
 * 两条实时通道：
 *  1) WebSocket（protobuf，弹幕/点赞/礼物/分享/在线人数齐全）——需要登录态 Cookie
 *     （有 Cookie 时调用 /live_api/liveroom/websocketinfo 换取 token 与 wss 地址）；
 *  2) 移动端实时评论流轮询（匿名可用，弹幕 + 在线人数）——
 *     GET https://livev.m.chenzhongtech.com/wap/live/feed?liveStreamId=…&cursor=…（备用域名 m.gifshow.com）。
 *     未登录或 WebSocket 获取不到 token 时自动降级到该通道。
 */

const crypto = require('crypto');
const vm = require('vm');
const { BaseConnector } = require('./base');
const { ProtoReader, ProtoWriter, eachField } = require('./proto');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Mobile Safari/537.36';
const FEED_HOSTS = ['https://livev.m.chenzhongtech.com', 'https://m.gifshow.com'];
const HEARTBEAT_MS = 20000;
const PAGE_ID_CHARS = 'bjectSymhasOwnProp-0123456789ABCDEFGHIJKLMNQRSTUVWXYZ_dfgiklquvxz';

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

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** 解析快手号：支持纯快手号或直播间链接 */
function parseKuaishouRoomId(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  if (/^[A-Za-z0-9_-]{2,64}$/.test(raw) && !/^https?:/i.test(raw)) return raw.replace(/^\/+/, '');
  const m = raw.match(/live\.kuaishou\.com\/u\/([A-Za-z0-9_-]+)/) || raw.match(/kuaishou\.com\/profile\/([A-Za-z0-9_-]+)/) || raw.match(/\/u\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : '';
}

/** 从快手直播页 HTML 提取 window.__INITIAL_STATE__（对象字面量，含 undefined，用沙箱求值） */
function extractInitialState(html) {
  const key = 'window.__INITIAL_STATE__=';
  const i = String(html || '').indexOf(key);
  if (i < 0) return null;
  const start = i + key.length;
  let depth = 0;
  let inStr = false;
  let esc = false;
  let quote = '';
  for (let j = start; j < html.length; j++) {
    const c = html[j];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === quote) inStr = false;
      continue;
    }
    if (c === '"' || c === "'") { inStr = true; quote = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        try {
          const literal = html.slice(start, j + 1);
          return vm.runInNewContext(`(${literal})`, Object.create(null), {
            timeout: 1000,
            contextCodeGeneration: { strings: false, wasm: false },
          });
        } catch (_) {
          return null;
        }
      }
    }
  }
  return null;
}

/** 从页面状态提取房间信息 */
function parseRoomInfo(state) {
  const lr = state && state.liveroom;
  if (!lr) return { living: false };
  const pl = Array.isArray(lr.playList) && lr.playList[0] ? lr.playList[0] : {};
  const ls = pl.liveStream || {};
  const author = pl.author || {};
  const liveStreamId = typeof ls.id === 'string' ? ls.id : '';
  const living = Boolean(pl.isLiving && liveStreamId);
  return {
    living,
    liveStreamId,
    title: String(ls.caption || ls.title || author.name || ''),
    authorId: String(author.id || ''),
    authorName: String(author.name || ''),
    avatar: String(author.avatar || ''),
    online: parseCount(lr.watchingCount != null ? lr.watchingCount : ls.watchingCount),
    token: typeof lr.token === 'string' ? lr.token : '',
    wsUrls: Array.isArray(lr.websocketUrls) ? lr.websocketUrls.filter((u) => typeof u === 'string' && u) : [],
    errorType: pl.errorType || null,
  };
}

/** 解析「2.9w」「1.2万」「1.3亿」「1234」等在线人数文本 */
function parseCount(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.max(0, Math.round(v));
  if (typeof v !== 'string') return null;
  const s = v.trim().replace(/,/g, '');
  if (!s) return null;
  const m = s.match(/^([\d.]+)\s*([wW万亿kK])?\+?$/);
  if (!m) {
    const n = parseInt(s.replace(/[^\d]/g, ''), 10);
    return Number.isFinite(n) ? n : null;
  }
  const base = parseFloat(m[1]);
  if (!Number.isFinite(base)) return null;
  const unit = (m[2] || '').toLowerCase();
  const mul = unit === 'w' || unit === '万' ? 10000 : unit === '亿' ? 100000000 : unit === 'k' ? 1000 : 1;
  return Math.round(base * mul);
}

/* ---------------- 移动端评论流 ---------------- */

/** 评论流响应是「JSON 字符串里再包一层 JSON」，做两次解析 */
function parseFeedPayload(text) {
  let j = typeof text === 'string' ? JSON.parse(text) : text;
  if (typeof j === 'string') j = JSON.parse(j);
  if (!j || typeof j !== 'object') return null;
  return {
    result: j.result,
    cursor: typeof j.cursor === 'string' ? j.cursor : '',
    pullCycleSeconds: Number(j.pullCycleSeconds) || 3,
    watching: parseCount(j.currentWatchingCount),
    feeds: Array.isArray(j.liveStreamFeeds) ? j.liveStreamFeeds : [],
  };
}

function feedUser(author) {
  const a = author && typeof author === 'object' ? author : {};
  return {
    id: a.userId != null ? String(a.userId) : '',
    name: String(a.userName || '').trim() || '快手用户',
    avatar: typeof a.headurl === 'string' ? a.headurl : '',
  };
}

/** 单条 feed → 统一事件（仅 comment 为弹幕，其余类型忽略） */
function mapFeedItem(item) {
  if (!item || typeof item !== 'object') return null;
  if (String(item.type || '').toLowerCase() !== 'comment') return null;
  const content = String(item.content || '').trim();
  if (!content) return null;
  return {
    type: 'danmaku',
    content,
    ts: Number(item.time) || Date.now(),
    user: feedUser(item.author),
    id: item.id != null ? `ks:${item.id}` : undefined,
  };
}

/* ---------------- WebSocket protobuf ---------------- */

function buildSocketMessage(payloadType, payload) {
  const w = new ProtoWriter();
  w.varintField(1, payloadType);
  w.varintField(2, 1); // compressionType = NONE
  w.bytesField(3, payload || Buffer.alloc(0));
  return w.toBuffer();
}

function genPageId() {
  let s = '';
  for (let i = 0; i < 16; i++) s += PAGE_ID_CHARS[crypto.randomInt(PAGE_ID_CHARS.length)];
  return `${s}_${Date.now()}`;
}

function buildEnterRoom({ token, liveStreamId, pageId }) {
  const w = new ProtoWriter();
  w.stringField(1, token);
  w.stringField(2, liveStreamId);
  w.varintField(3, 0);
  w.stringField(7, pageId || genPageId());
  return buildSocketMessage(200, w.toBuffer());
}

function buildHeartbeat(ts) {
  const w = new ProtoWriter();
  w.varintField(1, ts || Date.now());
  return buildSocketMessage(1, w.toBuffer());
}

/** 解析外层 SocketMessage */
function parseSocketMessage(buf) {
  let payloadType = 0;
  let compressionType = 0;
  let payload = Buffer.alloc(0);
  eachField(buf, (field, wire, r) => {
    if (field === 1) payloadType = r.readInt();
    else if (field === 2) compressionType = r.readInt();
    else if (field === 3) payload = Buffer.from(r.readBytes());
  });
  return { payloadType, compressionType, payload };
}

function parseUser(buf) {
  const u = { id: '', name: '', avatar: '' };
  eachField(buf, (field, wire, r) => {
    if (field === 1) u.id = r.readString();
    else if (field === 2) u.name = r.readString();
    else if (field === 3) u.avatar = r.readString();
  });
  return u;
}

/**
 * 解析 SCWebFeedPush（payloadType=310）。
 * @returns {{watching:string, comments:Array, likes:Array, gifts:Array, shares:Array, notices:Array}}
 */
function parseFeedPush(buf) {
  const out = { watching: '', comments: [], likes: [], gifts: [], shares: [], notices: [] };
  eachField(buf, (field, wire, r) => {
    if (field === 1) out.watching = r.readString();
    else if (field === 5) {
      const c = { id: '', user: null, content: '' };
      eachField(r.readBytes(), (f2, w2, r2) => {
        if (f2 === 1) c.id = r2.readString();
        else if (f2 === 2) c.user = parseUser(r2.readBytes());
        else if (f2 === 3) c.content = r2.readString();
      });
      out.comments.push(c);
    } else if (field === 8) {
      const l = { id: '', user: null };
      eachField(r.readBytes(), (f2, w2, r2) => {
        if (f2 === 1) l.id = r2.readString();
        else if (f2 === 2) l.user = parseUser(r2.readBytes());
      });
      out.likes.push(l);
    } else if (field === 9) {
      const g = { id: '', user: null, giftId: 0, comboCount: 0, batchSize: 0 };
      eachField(r.readBytes(), (f2, w2, r2) => {
        if (f2 === 1) g.id = r2.readString();
        else if (f2 === 2) g.user = parseUser(r2.readBytes());
        else if (f2 === 4) g.giftId = r2.readInt();
        else if (f2 === 7) g.batchSize = r2.readInt();
        else if (f2 === 8) g.comboCount = r2.readInt();
      });
      out.gifts.push(g);
    } else if (field === 11) {
      const n = { id: '', user: null, content: '' };
      eachField(r.readBytes(), (f2, w2, r2) => {
        if (f2 === 1) n.id = r2.readString();
        else if (f2 === 2) n.user = parseUser(r2.readBytes());
        else if (f2 === 4) n.content = r2.readString();
      });
      out.notices.push(n);
    } else if (field === 12) {
      const s = { id: '', user: null };
      eachField(r.readBytes(), (f2, w2, r2) => {
        if (f2 === 1) s.id = r2.readString();
        else if (f2 === 2) s.user = parseUser(r2.readBytes());
      });
      out.shares.push(s);
    }
  });
  return out;
}

/* ---------------- 连接器 ---------------- */

class KuaishouConnector extends BaseConnector {
  constructor(room, ctx) {
    super(room, ctx);
    this.ws = null;
    this.timer = null;
    this.heartTimer = null;
    this.pollAbort = false;
    this.polling = false;
    this.transport = '';
    this.principalId = '';
    this.info = null;
  }

  _log(level, msg) {
    if (this.ctx && typeof this.ctx.log === 'function') this.ctx.log(level, `[快手 ${this.room.roomId}] ${msg}`);
  }

  _emitOnline(online) {
    if (online === null || online === undefined) return;
    if (this.lastOnline === online) return;
    this.lastOnline = online;
    this.emitMeta({ online });
  }

  async connect() {
    this.closed = false;
    this.pollAbort = false;
    const principalId = parseKuaishouRoomId(this.room.roomId);
    if (!principalId) throw fatal('快手房间号格式不正确：请填写快手号（live.kuaishou.com/u/ 后面的部分）');
    this.principalId = principalId;

    let info;
    try {
      info = await this._fetchRoomInfo(principalId);
    } catch (err) {
      throw retryable(`快手直播间信息获取失败：${err.message}`);
    }
    if (!info.living || !info.liveStreamId) {
      const extra = info.liveStreamId === '' && info.errorType && info.errorType.title ? `（${info.errorType.title}）` : '';
      throw fatal(`快手直播间未开播或不存在${extra}`);
    }
    this.info = info;
    this.emitMeta({ title: info.title || info.authorName || '', uid: info.authorId || principalId, avatar: info.avatar || '' });

    // 1) 尝试 WebSocket（页面状态自带 token，或已登录 Cookie 换取 token）
    let wsInfo = null;
    if (info.token && info.wsUrls.length) {
      wsInfo = { token: info.token, urls: info.wsUrls };
    } else {
      const cookie = this.cookieFor();
      if (cookie) {
        try { wsInfo = await this._fetchWebsocketInfo(info.liveStreamId, cookie, principalId); }
        catch (err) { this._log('warn', `获取 WebSocket 信息失败，降级为评论流：${err.message}`); }
      }
    }
    if (wsInfo && wsInfo.token && wsInfo.urls.length) {
      try {
        await this._connectWs(wsInfo, info);
        this.transport = 'websocket';
        return;
      } catch (err) {
        this._cleanupWs();
        if (err && err.fatal) throw err;
        this._log('warn', `WebSocket 通道不可用，降级为移动端评论流：${err.message}`);
      }
    }

    // 2) 降级：移动端实时评论流轮询
    await this._startPolling(info);
    this.transport = 'feed';
  }

  async _fetchRoomInfo(principalId) {
    const res = await fetch(`https://live.kuaishou.com/u/${encodeURIComponent(principalId)}`, {
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
      signal: AbortSignal.timeout(15000),
    });
    const html = await res.text();
    if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
    const state = extractInitialState(html);
    if (!state) throw new Error('页面结构变化，未能解析直播间状态');
    const info = parseRoomInfo(state);
    info.cookie = (res.headers.getSetCookie ? res.headers.getSetCookie() : []).map((s) => s.split(';')[0]).join('; ');
    return info;
  }

  async _fetchWebsocketInfo(liveStreamId, cookie, principalId) {
    const kwfv1 = (String(cookie).match(/(?:^|;\s*)kwfv1=([^;]+)/) || [])[1] || '';
    const headers = {
      'User-Agent': UA,
      Accept: 'application/json',
      Referer: `https://live.kuaishou.com/u/${principalId}`,
      Cookie: cookie,
    };
    if (kwfv1) headers.kww = kwfv1;
    const res = await fetch(`https://live.kuaishou.com/live_api/liveroom/websocketinfo?liveStreamId=${encodeURIComponent(liveStreamId)}`, {
      headers,
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json().catch(() => null);
    const d = j && j.data;
    if (!d || !d.token || !Array.isArray(d.websocketUrls) || !d.websocketUrls.length) {
      throw new Error(`接口未返回 token${d && d.result !== undefined ? `（result=${d.result}，需要登录态）` : ''}`);
    }
    return { token: String(d.token), urls: d.websocketUrls.filter((u) => typeof u === 'string' && u) };
  }

  /* ---------------- WebSocket 通道 ---------------- */

  _connectWs(wsInfo, info) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let opened = false;
      const url = wsInfo.urls[0];
      let ws;
      try {
        ws = new WebSocket(url, { headers: { 'User-Agent': UA, Origin: 'https://live.kuaishou.com' } });
      } catch (err) {
        reject(retryable(`WebSocket 创建失败：${err.message}`));
        return;
      }
      this.ws = ws;
      const timer = setTimeout(() => finish(retryable('快手 WebSocket 入房超时')), 15000);
      if (timer.unref) timer.unref();

      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          try { ws.close(); } catch (_) { /* noop */ }
          reject(err);
        } else resolve();
      };

      ws.addEventListener('open', () => {
        opened = true;
        try {
          ws.send(buildEnterRoom({ token: wsInfo.token, liveStreamId: info.liveStreamId }));
        } catch (err) { finish(retryable(`发送进房包失败：${err.message}`)); return; }
        this.heartTimer = setInterval(() => {
          try { ws.send(buildHeartbeat(Date.now())); } catch (_) { /* 忽略 */ }
        }, HEARTBEAT_MS);
        if (this.heartTimer.unref) this.heartTimer.unref();
      });

      ws.addEventListener('message', async (ev) => {
        try {
          const data = ev.data;
          const buf = Buffer.isBuffer(data)
            ? data
            : Buffer.from(data instanceof ArrayBuffer ? data : await data.arrayBuffer());
          const msg = parseSocketMessage(buf);
          if (msg.payloadType === 310) {
            let payload = msg.payload;
            if (msg.compressionType === 2) {
              const zlib = require('zlib');
              payload = zlib.gunzipSync(payload);
            }
            this._handlePushPayload(payload);
            finish(null);
          } else if (msg.payloadType === 300) {
            finish(null); // SCWebEnterRoomAck
          } else if (msg.payloadType === 103) {
            const text = msg.payload.toString('utf8').slice(0, 120);
            if (!settled) finish(retryable(`快手弹幕服务返回错误：${text || 'SCWebError'}`));
          }
        } catch (err) {
          this._log('warn', `WebSocket 消息解析失败：${err.message}`);
        }
      });

      ws.addEventListener('error', () => {
        if (!opened) finish(retryable('快手 WebSocket 连接失败'));
      });

      ws.addEventListener('close', (ev) => {
        this._cleanupWs();
        if (!opened) { finish(retryable(`快手 WebSocket 关闭（code=${ev && ev.code}）`)); return; }
        if (!settled) { finish(retryable('快手 WebSocket 在入房前断开')); return; }
        if (!this.closed && this.transport === 'websocket') {
          this.emit('close', { fatal: false, reason: '快手弹幕连接已断开' });
        }
      });
    });
  }

  _handlePushPayload(payload) {
    // 仅在 payloadType=310 时才是 SCWebFeedPush；这里对无法解析的 payload 静默忽略
    if (!payload || !payload.length) return;
    let push;
    try { push = parseFeedPush(payload); } catch (_) { return; }
    if (push.watching) {
      this._emitOnline(parseCount(push.watching));
    }
    const now = Date.now();
    for (const c of push.comments) {
      if (!c.content) continue;
      this.emitEvent({ type: 'danmaku', content: c.content, ts: now, user: wsUser(c.user) });
    }
    for (const l of push.likes) {
      this.emitEvent({ type: 'like', ts: now, user: wsUser(l.user), count: 1 });
    }
    for (const g of push.gifts) {
      const count = Math.max(1, g.comboCount || g.batchSize || 1);
      this.emitEvent({
        type: 'gift',
        ts: now,
        user: wsUser(g.user),
        gift: { name: `快手礼物#${g.giftId}`, count, unit: 0 },
      });
    }
    for (const s of push.shares) {
      this.emitEvent({ type: 'share', ts: now, user: wsUser(s.user), content: '分享了直播间' });
    }
    for (const n of push.notices) {
      if (!n.content) continue;
      this.emitEvent({ type: 'danmaku', content: n.content, ts: now, user: { ...wsUser(n.user), name: wsUser(n.user).name || '系统通知' } });
    }
  }

  _cleanupWs() {
    if (this.heartTimer) clearInterval(this.heartTimer);
    this.heartTimer = null;
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try { ws.close(); } catch (_) { /* noop */ }
    }
  }

  /* ---------------- 移动端评论流轮询 ---------------- */

  async _startPolling(info) {
    let cursor = '';
    let hostIndex = 0;
    let resolveStart;
    let rejectStart;
    const started = new Promise((resolve, reject) => { resolveStart = resolve; rejectStart = reject; });
    let settled = false;
    let errors = 0;

    const pollOnce = async () => {
      const qs = `liveStreamId=${encodeURIComponent(info.liveStreamId)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      let lastErr = null;
      for (let attempt = 0; attempt < FEED_HOSTS.length; attempt++) {
        const base = FEED_HOSTS[(hostIndex + attempt) % FEED_HOSTS.length];
        try {
          const res = await fetch(`${base}/wap/live/feed?${qs}`, {
            headers: {
              'User-Agent': MOBILE_UA,
              Accept: 'application/json, text/plain, */*',
              Referer: 'https://livev.m.chenzhongtech.com/',
              'Accept-Language': 'zh-CN,zh;q=0.9',
            },
            signal: AbortSignal.timeout(10000),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const text = await res.text();
          const data = parseFeedPayload(text);
          if (!data) throw new Error('返回内容不是有效 JSON');
          if (data.result !== 1 && data.result !== undefined) throw new Error(`接口返回 result=${data.result}`);
          hostIndex = (hostIndex + attempt) % FEED_HOSTS.length;
          return data;
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr || new Error('评论流请求失败');
    };

    const tick = async () => {
      if (this.closed || this.pollAbort) return;
      try {
        const data = await pollOnce();
        errors = 0;
        if (data.cursor) cursor = data.cursor;
        this._emitOnline(data.watching);
        for (const item of data.feeds) {
          const ev = mapFeedItem(item);
          if (ev) this.emitEvent(ev);
        }
        if (!settled) { settled = true; resolveStart(); }
        const delay = Math.min(10000, Math.max(1200, (data.pullCycleSeconds || 3) * 1000));
        if (!this.closed && !this.pollAbort) {
          this.timer = setTimeout(tick, delay);
          if (this.timer.unref) this.timer.unref();
        }
      } catch (err) {
        errors++;
        if (!settled && errors >= 3) {
          settled = true;
          rejectStart(retryable(`快手评论流获取失败：${err.message}`));
          return;
        }
        if (!this.closed && !this.pollAbort) {
          this.timer = setTimeout(tick, Math.min(8000, 1500 * errors));
          if (this.timer.unref) this.timer.unref();
        }
      }
    };

    this.polling = true;
    tick();
    await started;
  }

  disconnect() {
    this.closed = true;
    this.pollAbort = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this._cleanupWs();
  }
}

function wsUser(u) {
  if (!u || typeof u !== 'object') return { name: '快手用户' };
  return {
    id: String(u.id || ''),
    name: String(u.name || '').trim() || '快手用户',
    avatar: String(u.avatar || ''),
  };
}

module.exports = {
  KuaishouConnector,
  parseKuaishouRoomId,
  extractInitialState,
  parseRoomInfo,
  parseCount,
  parseFeedPayload,
  mapFeedItem,
  buildSocketMessage,
  buildEnterRoom,
  buildHeartbeat,
  parseSocketMessage,
  parseFeedPush,
  genPageId,
};
