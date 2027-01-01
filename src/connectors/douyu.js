'use strict';

const { BaseConnector } = require('./base');

/**
 * 斗鱼直播弹幕真实连接器（STT 文本协议，零第三方依赖）。
 *
 * 流程：
 *   1. open.douyucdn.cn RoomApi 取房间标题、开播状态与在线人数
 *   2. 连接 wss://danmuproxy.douyu.com:8506，发送 loginreq / joingroup（689 包）
 *   3. 每 45s 发送 mrkl 心跳；服务端推 chatmsg / uenter / dgb / rss / oni 等 STT 消息
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const WS_URL = 'wss://danmuproxy.douyu.com:8506';
const CLIENT_SEND = 689;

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

/** 斗鱼 STT 包：小端，长度字段写两遍，随后 msgType(2) + 加密位 + 保留位 + body + \0 */
function serialize(body) {
  const bytes = Buffer.from(String(body), 'utf8');
  const buf = Buffer.alloc(bytes.length + 13);
  const len = 4 + 4 + bytes.length + 1;
  buf.writeUInt32LE(len, 0);
  buf.writeUInt32LE(len, 4);
  buf.writeUInt16LE(CLIENT_SEND, 8);
  buf[10] = 0;
  buf[11] = 0;
  bytes.copy(buf, 12);
  buf[buf.length - 1] = 0;
  return buf;
}

/** 一个 WS 帧可能粘多个 STT 包，按包长循环切分并返回消息体字符串数组 */
function unpackPackets(buf) {
  const out = [];
  let offset = 0;
  while (offset + 13 <= buf.length) {
    const packetLength = buf.readUInt32LE(offset);
    if (packetLength < 9 || offset + packetLength + 4 > buf.length) break;
    const bodyLen = packetLength - 9;
    out.push(buf.toString('utf8', offset + 12, offset + 12 + bodyLen));
    offset += packetLength + 4;
  }
  return out;
}

function unescapeStt(s) {
  return String(s).replace(/@S/g, '/').replace(/@A/g, '@');
}

/** 解析 STT 消息体为字段表；重复 key 取第一个 */
function parseStt(body) {
  const fields = {};
  for (const seg of String(body).split('//')) {
    for (const part of seg.split('/')) {
      const idx = part.indexOf('@=');
      if (idx <= 0) continue;
      const key = part.slice(0, idx);
      if (fields[key] === undefined) fields[key] = unescapeStt(part.slice(idx + 2));
    }
  }
  return fields;
}

/** "1.4万" / "3796814" → 数字 */
function parseCount(value) {
  const s = String(value == null ? '' : value).trim();
  if (!s) return 0;
  if (s.endsWith('万')) return Math.round(Number(s.slice(0, -1)) * 10000) || 0;
  if (s.endsWith('亿')) return Math.round(Number(s.slice(0, -1)) * 100000000) || 0;
  return Math.max(0, Math.round(Number(s) || 0));
}

/** 从 STT 字段构建用户对象：uid / 昵称 / 等级 / 粉丝牌 */
function userOf(f) {
  const user = { id: String(f.uid || ''), name: String(f.nn || '匿名用户').slice(0, 40) };
  const level = Number(f.level);
  if (Number.isFinite(level) && level > 0) user.level = Math.min(999, Math.round(level));
  if (f.bnn) user.medal = { name: String(f.bnn).slice(0, 12), level: Math.max(0, Math.min(999, Number(f.bl) || 0)) };
  const avatar = f.ic ? unescapeStt(f.ic) : '';
  if (/^https?:\/\//i.test(avatar)) user.avatar = avatar;
  return user;
}

class DouyuConnector extends BaseConnector {
  constructor(room, ctx) {
    super(room, ctx);
    this.ws = null;
    this.heartbeat = null;
    this.manualClose = false;
    this.rid = '';
  }

  async connect() {
    const rid = String(this.room.roomId || '').trim();
    if (!/^\d+$/.test(rid)) throw fatal('斗鱼房间号必须为纯数字');
    this.rid = rid;

    let info;
    try {
      const res = await fetch(`https://open.douyucdn.cn/api/RoomApi/room/${rid}`, {
        headers: { 'User-Agent': UA, Referer: 'https://www.douyu.com/' },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      info = await res.json();
    } catch (err) {
      throw retryable(`查询斗鱼房间信息失败：${err.message}`);
    }
    // 接口新旧版本字段名不同：旧版 error_code，新版 error
    const code = info && info.error_code != null ? info.error_code : info && info.error;
    if (!info || Number(code) !== 0 || !info.data) {
      throw fatal(`斗鱼房间不存在或查询失败${code != null && Number(code) !== 0 ? `（code=${code}）` : ''}`);
    }
    const d = info.data;
    this.emitMeta({
      title: String(d.room_name || '').slice(0, 80),
      uid: String(d.room_id || rid),
      online: d.online != null ? Number(d.online) || 0 : null,
    });
    if (String(d.room_status) !== '1') throw fatal('主播当前未开播，开播后再连接弹幕');

    await this._connectSocket();
  }

  _connectSocket() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err); else resolve();
      };
      const timer = setTimeout(() => finish(retryable('连接斗鱼弹幕服务器超时')), 12000);

      let ws;
      try {
        ws = new WebSocket(WS_URL, { headers: { 'User-Agent': UA, Origin: 'https://www.douyu.com' } });
      } catch (err) {
        finish(retryable(`连接斗鱼弹幕服务器失败：${err.message}`));
        return;
      }
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      ws.onopen = () => {
        if (this.ws !== ws) return;
        try {
          ws.send(serialize(`type@=loginreq/roomid@=${this.rid}/`));
          ws.send(serialize(`type@=joingroup/rid@=${this.rid}/gid@=-9999/`));
        } catch (err) {
          finish(err);
          return;
        }
        this._startHeartbeat(ws);
      };

      ws.onmessage = (ev) => {
        if (this.ws !== ws) return;
        let buf;
        try { buf = Buffer.isBuffer(ev.data) ? ev.data : Buffer.from(ev.data); } catch (_) { return; }
        for (const body of unpackPackets(buf)) {
          try {
            const handled = this._handleStt(body);
            if (handled === 'loginres') finish(null);
          } catch (_) { /* 单条异常不影响连接 */ }
        }
      };

      ws.onerror = () => {
        if (!settled) finish(retryable('斗鱼弹幕服务器连接失败'));
      };

      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = null;
        this._stopHeartbeat();
        if (!settled) {
          finish(retryable('斗鱼弹幕服务器提前关闭连接'));
          return;
        }
        if (!this.manualClose && !this.closed) {
          this.emit('close', { fatal: false, reason: '斗鱼弹幕服务器连接关闭' });
        }
      };
    });
  }

  _handleStt(body) {
    const f = parseStt(body);
    const type = String(f.type || '');
    const now = Date.now();
    if (type === 'loginres') {
      return 'loginres';
    }
    if (type === 'chatmsg') {
      const content = String(f.txt || '');
      if (!content) return '';
      this.emitEvent({ type: 'danmaku', content, ts: now, user: userOf(f) });
    } else if (type === 'uenter') {
      this.emitEvent({ type: 'enter', content: '进入直播间', ts: now, user: userOf(f) });
    } else if (type === 'dgb') {
      const name = String(f.gfn || '').trim();
      if (!name) return '';
      const count = Math.max(1, Number(f.gfcnt) || 1);
      this.emitEvent({
        type: 'gift',
        content: `送出 ${name} ×${count}`,
        ts: now,
        user: userOf(f),
        gift: { name: name.slice(0, 30), count, unit: 0 },
      });
    } else if (type === 'rss') {
      this.emitEvent({ type: 'follow', content: '关注了主播', ts: now, user: userOf(f) });
    } else if (type === 'oni') {
      const online = parseCount(f.un);
      if (online > 0) this.emitMeta({ online });
    } else if (type === 'error') {
      // 服务端错误（如房间号非法）：不断开，由超时兜底
    }
    return '';
  }

  _startHeartbeat(ws) {
    this._stopHeartbeat();
    this.heartbeat = setInterval(() => {
      if (this.ws !== ws || this.closed) return;
      try { ws.send(serialize('type@=mrkl/')); } catch (_) { /* noop */ }
    }, 45000);
  }

  _stopHeartbeat() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  disconnect() {
    this.closed = true;
    this.manualClose = true;
    this._stopHeartbeat();
    const ws = this.ws;
    this.ws = null;
    if (ws) { try { ws.close(); } catch (_) { /* noop */ } }
  }
}

module.exports = {
  DouyuConnector,
  serialize,
  unpackPackets,
  parseStt,
  parseCount,
  unescapeStt,
};
