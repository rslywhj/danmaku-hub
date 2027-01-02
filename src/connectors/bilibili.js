'use strict';

const zlib = require('zlib');
const crypto = require('crypto');
const { BaseConnector } = require('./base');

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

  _handleCommand(msg) {
    const cmd = String(msg.cmd || '');
    const d = msg.data || {};
    const now = Date.now();

    if (cmd === 'DANMU_MSG' || cmd.startsWith('DANMU_MSG:')) {
      const info = msg.info || [];
      const content = String(info[1] ?? '');
      const u = Array.isArray(info[2]) ? info[2] : [];
      const medalArr = Array.isArray(info[3]) ? info[3] : [];
      const medal = medalArr[1] ? { name: String(medalArr[1]), level: Number(medalArr[0] || 0) } : null;
      this.emitEvent({
        type: 'danmaku',
        content,
        ts: now,
        user: { id: String(u[0] ?? ''), name: String(u[1] ?? '匿名用户'), level: Number(medalArr[0] ?? 0) || 0, medal },
      });
    } else if (cmd === 'SEND_GIFT') {
      const num = Math.max(1, Number(d.num || 1));
      const totalCoin = Number(d.total_coin || 0);
      const unit = totalCoin > 0 ? totalCoin / num / 1000 : Number(d.price || 0) / 1000;
      this.emitEvent({
        type: 'gift',
        content: `送出 ${d.giftName || '礼物'} ×${num}`,
        ts: now,
        user: { id: String(d.uid ?? ''), name: String(d.uname ?? '匿名用户') },
        gift: { name: d.giftName || '礼物', count: num, unit: Math.max(0, unit) },
      });
    } else if (cmd === 'GUARD_BUY') {
      const num = Math.max(1, Number(d.num || 1));
      this.emitEvent({
        type: 'gift',
        content: `开通 ${d.gift_name || '大航海'} ×${num}`,
        ts: now,
        user: { id: String(d.uid ?? ''), name: String(d.username ?? '匿名用户') },
        gift: { name: d.gift_name || '大航海', count: num, unit: Number(d.price || 0) / 1000 },
      });
    } else if (cmd === 'INTERACT_WORD') {
      const msgType = Number(d.msg_type || 0);
      const user = { id: String(d.uid ?? ''), name: String(d.uname ?? '匿名用户') };
      if (msgType === 1) this.emitEvent({ type: 'enter', content: '进入直播间', user, ts: now });
      else if (msgType === 2) this.emitEvent({ type: 'follow', content: '关注了主播', user, ts: now });
      else if (msgType === 3) this.emitEvent({ type: 'share', content: '分享了直播间', user, ts: now });
    } else if (cmd === 'LIKE_INFO_V3_UPDATE') {
      const count = Number(d.click_count || 0);
      if (count > 0) {
        this.emitEvent({
          type: 'like',
          count,
          content: `为主播点赞 ×${count}`,
          user: { id: '', name: '直播间观众' },
          ts: now,
        });
      }
    } else if (cmd === 'SUPER_CHAT_MESSAGE') {
      const u = d.user_info || {};
      this.emitEvent({
        type: 'superchat',
        content: String(d.message || ''),
        ts: now,
        user: { id: String(d.uid ?? ''), name: String(u.uname ?? '匿名用户') },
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

module.exports = { BilibiliConnector, encodePacket, decodePackets, wbiMixinKey, wbiSign };
