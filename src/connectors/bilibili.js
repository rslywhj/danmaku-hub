'use strict';

const zlib = require('zlib');
const crypto = require('crypto');
const { BaseConnector } = require('./base');
const { eachField } = require('./proto');

/**
 * B 站直播弹幕真实连接器（纯协议实现，无第三方依赖）。
 *
 * 流程：
 *   1. room/v1/Room/get_info 获取真实房间号、标题、开播状态
 *   2. xlive/web-room/v1/index/getDanmuInfo 获取弹幕服务器地址与 token（需携带有效 Cookie 以通过风控）
 *   3. WebSocket 连接 /sub，发送 op=7 认证包，之后每 30s 发送 op=2 心跳
 *   4. 解析 op=5 消息包（protover 2/3 分别对应 zlib / brotli 压缩），映射为统一事件
 */

const HEADER_LEN = 16;
const OP_HEARTBEAT = 2;
const OP_HEARTBEAT_REPLY = 3;
const OP_MESSAGE = 5;
const OP_AUTH = 7;
const OP_AUTH_REPLY = 8;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// 统一事件模型：1 舰长 / 2 提督 / 3 总督；B 站 guard_level：1 总督 / 2 提督 / 3 舰长
const GUARD_NAMES = ['', '舰长', '提督', '总督'];
function biliGuard(raw) {
  const n = Math.round(Number(raw && typeof raw === 'object' ? raw.guard_level : raw) || 0);
  if (n < 1 || n > 3) return null;
  const level = 4 - n;
  return { level, name: GUARD_NAMES[level] };
}

function encodePacket(op, body, protover = 1) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  const buf = Buffer.alloc(HEADER_LEN + payload.length);
  buf.writeUInt32BE(buf.length, 0);
  buf.writeUInt16BE(HEADER_LEN, 4);
  buf.writeUInt16BE(protover, 6);
  buf.writeUInt32BE(op, 8);
  buf.writeUInt32BE(1, 12);
  payload.copy(buf, HEADER_LEN);
  return buf;
}

/** 递归解包：把 TCP 流中的粘连/压缩包还原为若干 {op, body} */
function decodePackets(buf, depth = 0) {
  const out = [];
  let offset = 0;
  while (offset + HEADER_LEN <= buf.length) {
    const total = buf.readUInt32BE(offset);
    const headerLen = buf.readUInt16BE(offset + 4);
    const protover = buf.readUInt16BE(offset + 6);
    const op = buf.readUInt32BE(offset + 8);
    if (total < HEADER_LEN || headerLen < HEADER_LEN || offset + total > buf.length) break;
    const body = buf.subarray(offset + headerLen, offset + total);
    if (protover === 2 && depth < 3) {
      try { out.push(...decodePackets(zlib.inflateSync(body), depth + 1)); } catch (_) { /* 忽略损坏包 */ }
    } else if (protover === 3 && depth < 3) {
      try { out.push(...decodePackets(zlib.brotliDecompressSync(body), depth + 1)); } catch (_) { /* 忽略损坏包 */ }
    } else {
      out.push({ op, protover, body: Buffer.from(body) });
    }
    offset += total;
  }
  return out;
}

async function fetchJson(url, { cookie = '', timeout = 10000 } = {}) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': UA,
      Referer: 'https://live.bilibili.com/',
      Origin: 'https://live.bilibili.com',
      Accept: 'application/json, text/plain, */*',
      ...(cookie ? { Cookie: cookie } : {}),
    },
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// ---------------- 用户头像补全（弹幕包不含头像，按 uid 查询名片并缓存） ----------------
const AVATAR_CONCURRENCY = 6;
const AVATAR_WAIT_MS = 1500;
const AVATAR_CACHE_MAX = 1500;
const AVATAR_FAIL_TTL = 10 * 60 * 1000;
const AVATAR_BACKOFF_MS = 30 * 1000;

function pickAvatarUrl(raw) {
  const url = String(raw == null ? '' : raw).trim();
  if (url.startsWith('//')) return `https:${url}`;
  return /^https?:\/\//i.test(url) ? url : '';
}

/**
 * 查询单个用户名片（匿名即可，不带 Cookie，避免账号登录态触发接口 412 风控）。
 * 返回 { url, limited }：limited=true 表示被限流（-799/-412/429），调用方进入短暂退避。
 */
async function fetchAvatarSingle(uid) {
  try {
    const res = await fetch(`https://api.bilibili.com/x/web-interface/card?mid=${encodeURIComponent(uid)}`, {
      headers: { 'User-Agent': UA, Referer: 'https://live.bilibili.com/' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return { url: '', limited: res.status === 412 || res.status === 429 };
    const json = await res.json();
    const code = Number(json.code);
    if (code !== 0) return { url: '', limited: code === -799 || code === -412 };
    return { url: pickAvatarUrl(json.data && json.data.card && json.data.card.face), limited: false };
  } catch (_) {
    return { url: '', limited: false };
  }
}

// ---------------- SEND_GIFT_V2（B 站新版礼物：data.pb 为 base64 protobuf） ----------------
/**
 * 解析 SEND_GIFT_V2 的 pb 字段。
 * 顶层：1 uid / 2 uname / 3 face / 5 guard_level / 8 medal_info{5 level,6 name} / 10 gift(可多条)
 * 礼物：1 giftId / 2 giftName / 3 num / 5 price(单价) / 7 total_coin(实付总额) / 8 coin_type /
 *       10 timestamp / 18 action / 35 gift_info{1 png}
 */
function decodeSendGiftV2(pbBase64) {
  const raw = String(pbBase64 || '').trim();
  if (!raw) return null;
  let buf;
  try { buf = Buffer.from(raw, 'base64'); } catch (_) { return null; }
  if (!buf.length) return null;
  const out = { uid: '', uname: '', face: '', guardLevel: 0, medal: null, gifts: [] };

  const parseGift = (sub) => {
    const gift = {
      giftId: '', giftName: '', num: 1, price: 0, totalCoin: 0, coinType: 'gold', timestamp: 0, action: '', icon: '',
      // 连击信息：11=连击次数（累计）、12=batch_combo_id（同一批次唯一）、14=连击累计金瓜子
      comboNum: 1, batchComboId: '', comboTotalCoin: 0,
    };
    eachField(sub, (field, wire, r) => {
      if (field === 1 && wire === 0) gift.giftId = String(r.readInt());
      else if (field === 2 && wire === 2) gift.giftName = r.readString();
      else if (field === 3 && wire === 0) gift.num = r.readInt();
      else if (field === 5 && wire === 0) gift.price = r.readInt();
      else if (field === 7 && wire === 0) gift.totalCoin = r.readInt();
      else if (field === 8 && wire === 2) gift.coinType = r.readString();
      else if (field === 10 && wire === 0) gift.timestamp = r.readInt();
      else if (field === 11 && wire === 0) gift.comboNum = r.readInt();
      else if (field === 12 && wire === 2) gift.batchComboId = r.readString();
      else if (field === 14 && wire === 0) gift.comboTotalCoin = r.readInt();
      else if (field === 18 && wire === 2) gift.action = r.readString();
      else if (field === 35 && wire === 2) {
        eachField(r.readBytes(), (f2, w2, r2) => {
          if (f2 === 1 && w2 === 2) gift.icon = r2.readString();
        });
      }
    });
    return gift;
  };

  try {
    eachField(buf, (field, wire, r) => {
      if (field === 1 && wire === 0) out.uid = String(r.readInt());
      else if (field === 2 && wire === 2) out.uname = r.readString();
      else if (field === 3 && wire === 2) out.face = r.readString();
      else if (field === 5 && wire === 0) out.guardLevel = r.readInt();
      else if (field === 8 && wire === 2) {
        const medal = { name: '', level: 0 };
        eachField(r.readBytes(), (f2, w2, r2) => {
          if (f2 === 5 && w2 === 0) medal.level = r2.readInt();
          else if (f2 === 6 && w2 === 2) medal.name = r2.readString();
        });
        if (medal.name) out.medal = { name: medal.name, level: medal.level };
      } else if (field === 10 && wire === 2) {
        const g = parseGift(r.readBytes());
        if (g.giftName || g.giftId) out.gifts.push(g);
      }
    });
  } catch (_) {
    return null;
  }
  return out;
}

// ---------------- WBI 签名（getDanmuInfo 不带 w_rid/wts 时容易被风控返回 -352） ----------------
const WBI_MIXIN_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];
const WBI_CACHE_MS = 30 * 60 * 1000;
let wbiCache = { raw: '', at: 0 };

/** 64 位 imgKey+subKey 按混排表重排并截取前 32 位，得到 mixin key */
function wbiMixinKey(rawKey) {
  return WBI_MIXIN_TAB.map((i) => rawKey[i] || '').join('').slice(0, 32);
}

/** 对参数按字典序排序并追加 wts / w_rid（md5(query + mixinKey)） */
function wbiSign(params, rawKey, wts = Math.round(Date.now() / 1000)) {
  const mixin = wbiMixinKey(String(rawKey || ''));
  const all = { ...params, wts };
  const query = Object.keys(all)
    .sort()
    .map((k) => {
      const v = String(all[k]).replace(/[!'()*]/g, '');
      return `${encodeURIComponent(k)}=${encodeURIComponent(v)}`;
    })
    .join('&');
  const wRid = crypto.createHash('md5').update(query + mixin).digest('hex');
  return `${query}&w_rid=${wRid}`;
}

/** 从 nav 接口取 WBI 密钥并缓存；未登录时 nav 也会返回 wbi_img */
async function fetchWbiKey(cookie) {
  if (wbiCache.raw && Date.now() - wbiCache.at < WBI_CACHE_MS) return wbiCache.raw;
  try {
    const nav = await fetchJson('https://api.bilibili.com/x/web-interface/nav', { cookie });
    const imgUrl = String((nav && nav.data && nav.data.wbi_img && nav.data.wbi_img.img_url) || '');
    const subUrl = String((nav && nav.data && nav.data.wbi_img && nav.data.wbi_img.sub_url) || '');
    const imgKey = imgUrl.split('/').pop().split('.')[0];
    const subKey = subUrl.split('/').pop().split('.')[0];
    if (/^[0-9a-f]{32}$/i.test(imgKey) && /^[0-9a-f]{32}$/i.test(subKey)) {
      wbiCache = { raw: imgKey + subKey, at: Date.now() };
      return wbiCache.raw;
    }
  } catch (_) { /* 取不到密钥时退回未签名请求 */ }
  return '';
}

async function danmuQuery(roomId, cookie) {
  const rawKey = await fetchWbiKey(cookie);
  const params = { id: roomId, type: 0, web_location: '444.8' };
  return rawKey ? wbiSign(params, rawKey) : `id=${roomId}&type=0`;
}

function fatal(message) {
  const err = new Error(message);
  err.fatal = true;
  return err;
}

class BilibiliConnector extends BaseConnector {
  constructor(room, ctx) {
    super(room, ctx);
    this.ws = null;
    this.heartbeat = null;
    this.realRoomId = 0;
    this.token = '';
    this.buvid = '';
    this.uid = 0;
    this.manualClose = false;
    this.connectResolve = null;
    this.connectReject = null;
    this._avatars = new Map();
    this._avatarPending = new Map();
    this._avatarFailedAt = new Map();
    this._avatarQueue = [];
    this._avatarActive = 0;
    this._avatarBackoffUntil = 0;
    this._emitQueue = [];
    this._emitDraining = false;
  }

  async connect() {
    const inputId = String(this.room.roomId || '').trim();
    if (!/^\d+$/.test(inputId)) throw fatal('B 站房间号必须为纯数字');
    const cookie = this.cookieFor();

    // 1. 房间信息（校验房间并拿到真实房号）
    let info;
    try {
      info = await fetchJson(`https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${encodeURIComponent(inputId)}`);
    } catch (err) {
      const e = new Error(`查询房间信息失败：${err.message}`);
      e.fatal = false;
      throw e;
    }
    if (info.code !== 0 || !info.data) throw fatal(`房间不存在或查询失败（code=${info.code}）`);
    const room = info.data;
    this.realRoomId = Number(room.room_id || inputId);
    this.emitMeta({ title: room.title || '', online: room.online ?? null, uid: String(room.uid || '') });
    if (Number(room.live_status) !== 1) throw fatal('直播间当前未开播，开播后再连接弹幕');

    // 2. 弹幕服务器与 token（风控严格：带 WBI 签名 + Cookie）
    let danmu;
    try {
      const query = await danmuQuery(this.realRoomId, cookie);
      danmu = await fetchJson(
        `https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo?${query}`,
        { cookie }
      );
    } catch (err) {
      const e = new Error(`获取弹幕服务器失败：${err.message}`);
      e.fatal = false;
      throw e;
    }
    if (danmu.code !== 0 || !danmu.data) {
      if (Number(danmu.code) === -352) {
        throw fatal('B 站风控拦截（-352）：请先完成登录（扫码 / 浏览器登录 / 从直播姬导入），或在房间高级设置中填写含 buvid3 的有效 Cookie 后重试');
      }
      if (Number(danmu.code) === -101) throw fatal('账号未登录（-101）：请更新 Cookie');
      throw fatal(`获取弹幕 token 失败（code=${danmu.code} ${danmu.message || ''}）`);
    }
    this.token = danmu.data.token;
    this.buvid = (cookie.match(/buvid3=([^;]+)/) || [])[1] || '';
    // 已登录的 token 必须用对应 uid 认证：uid=0 会被弹幕服务器直接断开（1006 / 提前关闭）
    this.uid = Number((cookie.match(/DedeUserID=(\d+)/) || [])[1] || 0);
    const hosts = Array.isArray(danmu.data.host_list) && danmu.data.host_list.length
      ? danmu.data.host_list
      : [{ host: 'broadcastlv.chat.bilibili.com', wss_port: 443 }];

    // 3. 逐个尝试弹幕服务器
    let lastErr = null;
    for (const h of hosts.slice(0, 4)) {
      if (this.closed) return;
      try {
        await this._connectHost(h);
        return;
      } catch (err) {
        lastErr = err;
        this._teardownSocket();
        if (err && err.fatal) throw err;
      }
    }
    throw lastErr || fatal('无法连接 B 站弹幕服务器');
  }

  _connectHost(h) {
    return new Promise((resolve, reject) => {
      const port = h.wss_port || 443;
      const host = h.host || 'broadcastlv.chat.bilibili.com';
      const url = `wss://${host}:${port}/sub`;
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.connectResolve = null;
        this.connectReject = null;
        if (err) reject(err); else resolve();
      };
      const timer = setTimeout(() => finish(new Error('连接弹幕服务器超时')), 10000);

      let ws;
      try {
        ws = new WebSocket(url);
      } catch (err) {
        finish(err);
        return;
      }
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      ws.onopen = () => {
        if (this.closed || this.ws !== ws) { try { ws.close(); } catch (_) { /* noop */ } return; }
        const auth = {
          uid: this.uid || 0,
          roomid: this.realRoomId,
          protover: 3,
          buvid: this.buvid,
          platform: 'web',
          type: 2,
          key: this.token,
        };
        try {
          ws.send(encodePacket(OP_AUTH, JSON.stringify(auth)));
        } catch (err) {
          finish(err);
        }
      };

      ws.onmessage = (evt) => {
        if (this.ws !== ws) return;
        let buf;
        try {
          buf = Buffer.from(evt.data instanceof ArrayBuffer ? evt.data : Buffer.from(evt.data));
        } catch (_) { return; }
        const packets = decodePackets(buf);
        for (const p of packets) {
          if (p.op === OP_AUTH_REPLY) {
            let ok = false;
            try { ok = JSON.parse(p.body.toString('utf8')).code === 0; } catch (_) { ok = false; }
            if (ok) {
              this._startHeartbeat(ws);
              finish(null);
            } else {
              const err = fatal('弹幕服务器认证失败，token 或 Cookie 已失效');
              finish(err);
              this._teardownSocket();
              return;
            }
          } else if (p.op === OP_HEARTBEAT_REPLY) {
            // 人气值，可忽略
          } else if (p.op === OP_MESSAGE) {
            let msg;
            try { msg = JSON.parse(p.body.toString('utf8')); } catch (_) { continue; }
            try { this._handleCommand(msg); } catch (_) { /* 单条消息异常不影响连接 */ }
          }
        }
      };

      ws.onerror = () => {
        if (!settled) finish(new Error(`弹幕服务器连接失败（${host}）`));
      };

      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = null;
        if (!settled) {
          finish(new Error('弹幕服务器提前关闭连接'));
          return;
        }
        this._stopHeartbeat();
        if (!this.manualClose && !this.closed) {
          this.emit('close', { fatal: false, reason: '弹幕服务器连接关闭' });
        }
      };
    });
  }

  _startHeartbeat(ws) {
    this._stopHeartbeat();
    const beat = () => {
      if (this.ws !== ws || this.closed) return;
      try { ws.send(encodePacket(OP_HEARTBEAT, '[object Object]')); } catch (_) { /* noop */ }
    };
    beat();
    this.heartbeat = setInterval(beat, 30000);
  }

  _stopHeartbeat() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  _teardownSocket() {
    this._stopHeartbeat();
    const ws = this.ws;
    this.ws = null;
    if (ws) { try { ws.close(); } catch (_) { /* noop */ } }
  }

  /** 查询用户头像：命中缓存直接返回；未命中进入并发受限的查询队列（失败短暂缓存并退避） */
  _avatarOf(uid) {
    const id = String(uid == null ? '' : uid).trim();
    if (!/^\d+$/.test(id) || id === '0') return Promise.resolve('');
    if (this._avatars.has(id)) return Promise.resolve(this._avatars.get(id));
    if (this._avatarFailedAt.has(id)) {
      if (Date.now() - this._avatarFailedAt.get(id) < AVATAR_FAIL_TTL) return Promise.resolve('');
      this._avatarFailedAt.delete(id);
    }
    if (this._avatarPending.has(id)) return this._avatarPending.get(id);
    if (Date.now() < this._avatarBackoffUntil) return Promise.resolve('');
    const p = new Promise((resolve) => {
      this._avatarQueue.push({ id, resolve });
      this._drainAvatars();
    });
    this._avatarPending.set(id, p);
    return p;
  }

  _rememberAvatar(id, url) {
    if (this._avatars.size >= AVATAR_CACHE_MAX) {
      const oldest = this._avatars.keys().next().value;
      if (oldest !== undefined) this._avatars.delete(oldest);
    }
    this._avatars.set(id, url);
  }

  _rememberAvatarFailure(id) {
    if (this._avatarFailedAt.size >= AVATAR_CACHE_MAX) {
      const oldest = this._avatarFailedAt.keys().next().value;
      if (oldest !== undefined) this._avatarFailedAt.delete(oldest);
    }
    this._avatarFailedAt.set(id, Date.now());
  }

  _drainAvatars() {
    while (this._avatarActive < AVATAR_CONCURRENCY && this._avatarQueue.length) {
      const item = this._avatarQueue.shift();
      if (Date.now() < this._avatarBackoffUntil) {
        this._avatarPending.delete(item.id);
        this._rememberAvatarFailure(item.id);
        item.resolve('');
        continue;
      }
      this._avatarActive++;
      fetchAvatarSingle(item.id).then((res) => {
        this._avatarActive--;
        this._avatarPending.delete(item.id);
        if (res.url) {
          this._rememberAvatar(item.id, res.url);
          this._avatarFailedAt.delete(item.id);
        } else {
          this._rememberAvatarFailure(item.id);
          if (res.limited) this._avatarBackoffUntil = Date.now() + AVATAR_BACKOFF_MS;
        }
        item.resolve(res.url || '');
        this._drainAvatars();
      }, () => {
        this._avatarActive--;
        this._avatarPending.delete(item.id);
        this._rememberAvatarFailure(item.id);
        item.resolve('');
        this._drainAvatars();
      });
    }
  }

  /** 发出事件前补全头像：按到达顺序排队，未命中时最多等待 AVATAR_WAIT_MS 再发出 */
  _emitWithAvatar(event) {
    const uid = event && event.user ? String(event.user.id == null ? '' : event.user.id) : '';
    if (event && event.user && /^https?:\/\//i.test(String(event.user.avatar || ''))) {
      this.emitEvent(event);
      return;
    }
    let wait;
    if (this._avatars.has(uid)) {
      wait = Promise.resolve(this._avatars.get(uid) || '');
    } else if (!/^\d+$/.test(uid) || uid === '0') {
      wait = Promise.resolve('');
    } else {
      let timer = null;
      wait = Promise.race([
        this._avatarOf(uid).catch(() => ''),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(''), AVATAR_WAIT_MS);
          if (typeof timer.unref === 'function') timer.unref();
        }),
      ]).then((url) => { clearTimeout(timer); return url || ''; });
    }
    this._emitQueue.push({ event, wait });
    if (!this._emitDraining) this._drainEmit();
  }

  /** 顺序发出事件，避免异步补头像打乱弹幕顺序 */
  async _drainEmit() {
    this._emitDraining = true;
    try {
      while (this._emitQueue.length) {
        const item = this._emitQueue.shift();
        const url = await item.wait;
        if (item.event && item.event.user) item.event.user.avatar = url || '';
        this.emitEvent(item.event);
      }
    } finally {
      this._emitDraining = false;
    }
  }

  _handleCommand(msg) {
    const cmd = String(msg.cmd || '');
    const d = msg.data || {};
    const now = Date.now();
    // 直接以本连接器调用时补全头像；被 APP 连接器借用时退回直接发出
    const emitEvent = typeof this._emitWithAvatar === 'function'
      ? (e) => this._emitWithAvatar(e)
      : (e) => this.emitEvent(e);

    if (cmd === 'DANMU_MSG' || cmd.startsWith('DANMU_MSG:')) {
      const info = msg.info || [];
      const content = String(info[1] ?? '');
      const u = Array.isArray(info[2]) ? info[2] : [];
      const medalArr = Array.isArray(info[3]) ? info[3] : [];
      const medal = medalArr[1] ? { name: String(medalArr[1]), level: Number(medalArr[0] || 0) } : null;
      // info[4][0] 为用户等级；info[7] 为舰队身份（B 站 guard_level：3 舰长 / 2 提督 / 1 总督）
      const userLevel = Array.isArray(info[4]) ? Number(info[4][0]) || 0 : 0;
      const guard = biliGuard(info[7]);
      emitEvent({
        type: 'danmaku',
        content,
        ts: now,
        user: { id: String(u[0] ?? ''), name: String(u[1] ?? '匿名用户'), level: userLevel, medal, guard },
      });
    } else if (cmd === 'SEND_GIFT') {
      const num = Math.max(1, Number(d.num || 1));
      const totalCoin = Number(d.total_coin || 0);
      const unit = totalCoin > 0 ? totalCoin / num / 1000 : Number(d.price || 0) / 1000;
      const gift = { name: d.giftName || '礼物', count: num, unit: Math.max(0, unit) };
      if (d.batch_combo_id) gift.comboId = String(d.batch_combo_id);
      emitEvent({
        type: 'gift',
        content: `送出 ${d.giftName || '礼物'} ×${num}`,
        ts: now,
        user: { id: String(d.uid ?? ''), name: String(d.uname ?? '匿名用户'), guard: biliGuard(d.guard_level) },
        gift,
      });
    } else if (cmd === 'SEND_GIFT_V2') {
      // 新版礼物走 data.pb（base64 protobuf），可包含多条礼物；旧版 SEND_GIFT JSON 仍保留兼容
      const parsed = decodeSendGiftV2(d.pb);
      if (parsed) {
        const guard = biliGuard(parsed.guardLevel);
        for (const item of parsed.gifts) {
          const num = Math.max(1, Number(item.num || 1));
          // 单次单价（金瓜子）：total_coin 是本次数量对应金额，缺省退回 price
          const perCoin = item.totalCoin > 0 ? item.totalCoin / num : item.price;
          // 连击时每次推送会带累计连击数 combo_num 与累计金瓜子 combo_total_coin，
          // 展示总数取连击累计数量（按金额换算更稳妥），不要只显示本次 num
          let count = num;
          if (item.comboTotalCoin > 0 && perCoin > 0) count = Math.max(num, Math.round(item.comboTotalCoin / perCoin));
          else if (item.comboNum > 1) count = Math.max(num, item.comboNum);
          const gift = { name: item.giftName || '礼物', count, unit: Math.max(0, perCoin / 1000) };
          if (item.batchComboId) gift.comboId = item.batchComboId;
          emitEvent({
            type: 'gift',
            content: `送出 ${gift.name} ×${count}`,
            ts: now,
            user: {
              id: parsed.uid,
              name: parsed.uname || '匿名用户',
              avatar: parsed.face || '',
              guard,
              medal: parsed.medal,
            },
            gift,
          });
        }
      }
    } else if (cmd === 'GUARD_BUY') {
      const num = Math.max(1, Number(d.num || 1));
      emitEvent({
        type: 'gift',
        content: `开通 ${d.gift_name || '大航海'} ×${num}`,
        ts: now,
        user: { id: String(d.uid ?? ''), name: String(d.username ?? '匿名用户'), guard: biliGuard(d.guard_level) },
        gift: { name: d.gift_name || '大航海', count: num, unit: Number(d.price || 0) / 1000 },
      });
    } else if (cmd === 'INTERACT_WORD') {
      const msgType = Number(d.msg_type || 0);
      const user = { id: String(d.uid ?? ''), name: String(d.uname ?? '匿名用户'), guard: biliGuard(d.guard_level) };
      if (msgType === 1) emitEvent({ type: 'enter', content: '进入直播间', user, ts: now });
      else if (msgType === 2) emitEvent({ type: 'follow', content: '关注了主播', user, ts: now });
      else if (msgType === 3) emitEvent({ type: 'share', content: '分享了直播间', user, ts: now });
    } else if (cmd === 'LIKE_INFO_V3_UPDATE') {
      const count = Number(d.click_count || 0);
      if (count > 0) {
        emitEvent({
          type: 'like',
          count,
          content: `为主播点赞 ×${count}`,
          user: { id: '', name: '直播间观众' },
          ts: now,
        });
      }
    } else if (cmd === 'SUPER_CHAT_MESSAGE') {
      const u = d.user_info || {};
      const mi = d.medal_info || {};
      const guardRaw = [d.guard_level, u.guard_level, mi.guard_level].find((v) => v != null);
      const medal = mi.medal_name ? { name: String(mi.medal_name), level: Number(mi.medal_level || 0) } : null;
      emitEvent({
        type: 'superchat',
        content: String(d.message || ''),
        ts: now,
        user: { id: String(d.uid ?? ''), name: String(u.uname ?? '匿名用户'), avatar: u.face || '', guard: biliGuard(guardRaw), medal },
        gift: { name: '醒目留言', count: 1, unit: Number(d.price || 0) / 1000 },
      });
    }
  }

  disconnect() {
    this.closed = true;
    this.manualClose = true;
    this._teardownSocket();
  }
}

module.exports = { BilibiliConnector, encodePacket, decodePackets, wbiMixinKey, wbiSign, biliGuard, decodeSendGiftV2 };
