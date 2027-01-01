'use strict';

const crypto = require('crypto');
const { BaseConnector } = require('./base');
const { TarsWriter, TarsReader } = require('./tars');

/**
 * 虎牙直播弹幕真实连接器（Tars 协议，零第三方依赖）。
 *
 * 流程：
 *   1. mp.huya.com profileRoom 接口取主播 uid、标题与开播状态
 *   2. 连接 wss://wsapi.huya.com/?baseinfo=<Tars(base64)>，命令 16 订阅 live:<uid> / chat:<uid>
 *   3. 服务端以命令 7（单条）与命令 22（按组批量）推送，消息体按 uri 区分：
 *        1400 弹幕 / 8006 人气 / 6501 礼物 / 6111 用户进房
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const WS_URL = 'wss://wsapi.huya.com/';
const BASEINFO_UA = 'webh5&2608121011&websocket';

const CMD_PUSH = 7;
const CMD_SUBSCRIBE = 16;
const CMD_GROUP_PUSH = 22;
const CMD_SUBSCRIBE_ACK = 17;

const URI_CHAT = 1400;
const URI_POPULARITY = 8006;
const URI_GIFT = 6501;
const URI_ENTER = 6111;

function fatal(message) {
  const err = new Error(message);
  err.fatal = true;
  return err;
}

function retryable(message) {
  const err = new Error(message);
  err.fatal = false;
  return err;
}

/** baseinfo：设备/语言标识的 Tars 编码，base64 后再 URL 转义 */
function encodeBaseinfo(guid) {
  const w = new TarsWriter();
  w.writeInt(0, 0);
  w.writeString(1, guid);
  w.writeString(2, BASEINFO_UA);
  w.writeString(3, 'HUYA&ZH&2052');
  w.writeString(4, '');
  w.writeString(5, '');
  w.writeInt(6, 0);
  w.writeString(7, '');
  w.writeString(8, '');
  w.writeString(9, '');
  return encodeURIComponent(w.toBuffer().toString('base64'));
}

/** 命令 16：订阅消息组 */
function buildSubscribe(uid) {
  const payload = new TarsWriter();
  payload.writeStringList(0, [`live:${uid}`, `chat:${uid}`]);
  payload.writeString(1, '');
  const frame = new TarsWriter();
  frame.writeInt(0, CMD_SUBSCRIBE);
  frame.writeBytes(1, payload.toBuffer());
  return frame.toBuffer();
}

/** 心跳/保活：命令 33 空负载 */
function buildKeepalive() {
  const frame = new TarsWriter();
  frame.writeInt(0, 33);
  return frame.toBuffer();
}

/** 解析一条 uri 消息体为原始字段集合（供单测与调试） */
function decodeChat(body) {
  const r = new TarsReader(body);
  let uid = '';
  let nick = '';
  let avatar = '';
  if (r.enterStruct(0)) {
    uid = String(r.readInt(0));
    nick = r.readString(2);
    avatar = r.readString(4);
    r.endStruct();
  }
  const content = r.readString(3);
  let color = 0;
  if (r.enterStruct(6)) {
    color = r.readInt(0);
    r.endStruct();
  }
  return { uid, nick, avatar, content, color };
}

function decodeGift(body) {
  // Tars 顺序读取：必须按 tag 升序读，否则先读大 tag 会跳过低 tag 字段
  const r = new TarsReader(body);
  const count = r.readInt(2) || 1;
  const uid = String(r.readInt(4));
  const nick = r.readString(6);
  const combo = r.readInt(9) || 1;
  const name = r.readString(20).trim();
  const payTotal = r.readInt(41);
  if (!name) return null;
  // 价格：lPayTotal 单位为金豆，1 虎牙币(1 元) = 1000 金豆
  return { name, count, combo, unit: payTotal > 0 ? payTotal / count / 1000 : 0, uid, nick };
}

function decodeEnter(body) {
  const r = new TarsReader(body);
  const uid = String(r.readInt(0));
  const nick = r.readString(1);
  return { uid, nick };
}

function decodePopularity(body) {
  return new TarsReader(body).readInt(0);
}

/** 解析 WS 帧，返回 { cmd, uri, body, err } 之类的中间结果；供连接器与单测复用 */
function parseFrame(buf) {
  const r = new TarsReader(buf);
  const cmd = r.readInt(0);
  const payload = r.readBytes(1);
  if (cmd === CMD_SUBSCRIBE_ACK) {
    return { cmd, err: new TarsReader(payload).readInt(0) };
  }
  if (cmd === CMD_PUSH) {
    const p = new TarsReader(payload);
    p.readInt(0); // pushType
    const uri = p.readInt(1);
    return { cmd, items: [{ uri, body: p.readBytes(2) }] };
  }
  if (cmd === CMD_GROUP_PUSH) {
    const g = new TarsReader(payload);
    g.readString(0); // 组名
    const n = g.enterList(1);
    const items = [];
    for (let i = 0; i < n; i++) {
      if (!g.enterStructElement()) break;
      const uri = g.readInt(0);
      const body = g.readBytes(1);
      g.endStruct();
      items.push({ uri, body });
    }
    return { cmd, items };
  }
  return { cmd, items: [] };
}

class HuyaConnector extends BaseConnector {
  constructor(room, ctx) {
    super(room, ctx);
    this.ws = null;
    this.uid = '';
    this.keepalive = null;
    this.manualClose = false;
  }

  async connect() {
    const rid = String(this.room.roomId || '').trim();
    if (!/^\d+$/.test(rid)) throw fatal('虎牙房间号必须为纯数字');

    let info;
    try {
      const res = await fetch(`https://mp.huya.com/cache.php?m=Live&do=profileRoom&roomid=${rid}`, {
        headers: { 'User-Agent': UA, Referer: 'https://www.huya.com/' },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      info = await res.json();
    } catch (err) {
      throw retryable(`查询虎牙房间信息失败：${err.message}`);
    }
    const data = info && info.data;
    if (!data || !data.profileInfo || !data.profileInfo.uid) throw fatal('虎牙房间不存在或查询失败');
    this.uid = String(data.profileInfo.uid);
    const live = data.liveData || {};
    const title = String(live.roomName || live.introduction || live.contentIntro || '').trim();
    this.emitMeta({
      title: title || data.profileInfo.nick || '',
      uid: this.uid,
      online: live.userCount != null ? Number(live.userCount) : null,
    });
    if (String(data.liveStatus) !== 'ON') throw fatal('主播当前未开播，开播后再连接弹幕');

    await this._connectSocket();
  }

  _connectSocket() {
    return new Promise((resolve, reject) => {
      const url = WS_URL + '?baseinfo=' + encodeBaseinfo(crypto.randomBytes(16).toString('hex'));
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err); else resolve();
      };
      const timer = setTimeout(() => finish(retryable('连接虎牙弹幕服务器超时')), 12000);

      let ws;
      try {
        ws = new WebSocket(url, { headers: { Origin: 'https://www.huya.com', 'User-Agent': UA } });
      } catch (err) {
        finish(retryable(`连接虎牙弹幕服务器失败：${err.message}`));
        return;
      }
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      ws.onopen = () => {
        if (this.ws !== ws) return;
        try { ws.send(buildSubscribe(this.uid)); } catch (err) { finish(err); }
      };

      ws.onmessage = (ev) => {
        if (this.ws !== ws) return;
        let buf;
        try {
          buf = Buffer.isBuffer(ev.data) ? ev.data : Buffer.from(ev.data);
        } catch (_) { return; }
        let frame;
        try {
          frame = parseFrame(buf);
        } catch (_) { return; }

        if (frame.cmd === CMD_SUBSCRIBE_ACK) {
          if (frame.err === 0) {
            this._startKeepalive(ws);
            finish(null);
          } else {
            const err = fatal(`虎牙弹幕订阅失败（错误码 ${frame.err}），主播可能未开播或 uid 无效`);
            finish(err);
            this._teardown();
          }
          return;
        }
        if (frame.items && frame.items.length) {
          if (!settled) {
            // 已收到推送说明订阅生效，容错：个别房间不下发命令 17
            this._startKeepalive(ws);
            finish(null);
          }
          for (const item of frame.items) {
            try { this._dispatch(item.uri, item.body, ws); } catch (_) { /* 单条异常不影响连接 */ }
          }
        }
      };

      ws.onerror = () => {
        if (!settled) finish(retryable('虎牙弹幕服务器连接失败'));
      };

      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = null;
        this._stopKeepalive();
        if (!settled) {
          finish(retryable('虎牙弹幕服务器提前关闭连接'));
          return;
        }
        if (!this.manualClose && !this.closed) {
          this.emit('close', { fatal: false, reason: '虎牙弹幕服务器连接关闭' });
        }
      };
    });
  }

  _dispatch(uri, body, ws) {
    if (!body || !body.length) return;
    const now = Date.now();
    if (uri === URI_CHAT) {
      const m = decodeChat(body);
      if (!m.content) return;
      this.emitEvent({
        type: 'danmaku',
        content: m.content,
        ts: now,
        user: { id: m.uid, name: m.nick || '匿名用户', avatar: m.avatar || '' },
      });
    } else if (uri === URI_POPULARITY) {
      const online = decodePopularity(body);
      if (online > 0) this.emitMeta({ online });
    } else if (uri === URI_ENTER) {
      const m = decodeEnter(body);
      if (!m.uid && !m.nick) return;
      this.emitEvent({
        type: 'enter',
        content: '进入直播间',
        ts: now,
        user: { id: m.uid, name: m.nick || '匿名用户' },
      });
    } else if (uri === URI_GIFT) {
      const g = decodeGift(body);
      if (!g) return;
      this.emitEvent({
        type: 'gift',
        content: `送出 ${g.name} ×${g.count}`,
        ts: now,
        user: { id: g.uid, name: g.nick || '匿名用户' },
        gift: { name: g.name, count: g.count, unit: g.unit },
      });
    }
  }

  _startKeepalive(ws) {
    this._stopKeepalive();
    const beat = () => {
      if (this.ws !== ws || this.closed) return;
      try { ws.send(buildKeepalive()); } catch (_) { /* noop */ }
    };
    this.keepalive = setInterval(beat, 30000);
  }

  _stopKeepalive() {
    if (this.keepalive) clearInterval(this.keepalive);
    this.keepalive = null;
  }

  _teardown() {
    this._stopKeepalive();
    const ws = this.ws;
    this.ws = null;
    if (ws) { try { ws.close(); } catch (_) { /* noop */ } }
  }

  disconnect() {
    this.closed = true;
    this.manualClose = true;
    this._teardown();
  }
}

module.exports = {
  HuyaConnector,
  encodeBaseinfo,
  buildSubscribe,
  buildKeepalive,
  parseFrame,
  decodeChat,
  decodeGift,
  decodeEnter,
  decodePopularity,
};
