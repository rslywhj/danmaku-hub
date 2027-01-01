'use strict';

const crypto = require('crypto');
const zlib = require('zlib');
const { BaseConnector } = require('./base');
const { ProtoReader, ProtoWriter, eachField } = require('./proto');

/**
 * 抖音直播弹幕真实连接器（零第三方依赖）。
 *
 * 流程：
 *   1. 打开 live.douyin.com/<房间号> 页面，取 ttwid Cookie、真实 roomId、昵称与开播状态
 *   2. 本地生成 X-Bogus 签名，连接 webcast im/push/v2 WebSocket（gzip + protobuf PushFrame）
 *   3. 每 10s 发送 hb 心跳；服务端 needAck 时按 logId 回 ack
 *   4. 映射 WebcastChatMessage / GiftMessage / LikeMessage / MemberMessage / SocialMessage / RoomUserSeqMessage
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const WS_HOST = 'wss://webcast100-ws-web-lq.douyin.com/webcast/im/push/v2/';
const VERSION_CODE = '180800';
const SDK_VERSION = '1.0.14-beta.0';
const XBOGUS_ALPHABET = 'Dkdpgh4ZKsQB80/Mfvw36XI1R25+WUAlEi7NLboqYTOPuzmFjJnryx9HVGcaStCe';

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

function md5(buf) {
  return crypto.createHash('md5').update(buf).digest();
}

function md5Hex(str) {
  return crypto.createHash('md5').update(str, 'utf8').digest('hex');
}

/**
 * 本地 X-Bogus 签名（移植自公开的 pure_live / stream-rec 算法）：
 * 输入为 32 位 md5 十六进制，输出 16 字符签名串。random1/random2 可注入便于单测对拍。
 */
function xbogus(msStub, counter, random1, random2) {
  if (msStub.length !== 32) throw new Error('X-Bogus 输入必须为 32 位 md5');
  const header = 0x40 | (random1 & 0x1f);
  const digest = md5(Buffer.from(msStub, 'hex'));
  const payload = [
    counter & 0x3f, 0, 1, 0x0e, 0x45, 0x3f,
    digest[14], digest[15], random2 & 0xff, 0,
  ];
  let checksum = 0;
  for (let i = 0; i < 9; i++) checksum ^= payload[i] & 0xff;
  payload[9] = checksum;

  // 单字节 key 的 RC4（原地加解密）
  const s = new Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + s[i] + (random2 & 0xff)) & 0xff;
    [s[i], s[j]] = [s[j], s[i]];
  }
  let ii = 0;
  j = 0;
  for (let k = 0; k < payload.length; k++) {
    ii = (ii + 1) & 0xff;
    j = (j + s[ii]) & 0xff;
    [s[ii], s[j]] = [s[j], s[ii]];
    payload[k] ^= s[(s[ii] + s[j]) & 0xff];
  }

  const data = [header, random2 & 0xff, ...payload];
  let out = '';
  for (let i = 0; i < data.length; i += 3) {
    const b0 = data[i] & 0xff;
    const b1 = data[i + 1] & 0xff;
    const b2 = data[i + 2] & 0xff;
    out += XBOGUS_ALPHABET[(b0 >> 2) & 0x3f];
    out += XBOGUS_ALPHABET[((b0 << 4) | (b1 >> 4)) & 0x3f];
    out += XBOGUS_ALPHABET[((b1 << 2) | (b2 >> 6)) & 0x3f];
    out += XBOGUS_ALPHABET[b2 & 0x3f];
  }
  return out;
}

/** 签名原文：13 个 k=v 以逗号连接，取 md5 后送入 X-Bogus */
function signature(roomId, userId) {
  const pairs = [
    ['live_id', '1'], ['aid', '6383'], ['version_code', VERSION_CODE],
    ['webcast_sdk_version', SDK_VERSION], ['room_id', roomId],
    ['sub_room_id', ''], ['sub_channel_id', ''], ['did_rule', '3'],
    ['user_unique_id', userId], ['device_platform', 'web'], ['device_type', ''],
    ['ac', ''], ['identity', 'audience'],
  ];
  const raw = pairs.map(([k, v]) => `${k}=${v}`).join(',');
  return xbogus(md5Hex(raw), 1, Math.floor(Math.random() * 256), Math.floor(Math.random() * 255));
}

function buildQuery(roomId, userId, ts) {
  const params = {
    app_name: 'douyin_web',
    version_code: VERSION_CODE,
    webcast_sdk_version: SDK_VERSION,
    update_version_code: SDK_VERSION,
    compress: 'gzip',
    cursor: `h-1_t-${ts}_r-1_d-1_u-1`,
    host: 'https://live.douyin.com',
    aid: '6383',
    live_id: '1',
    did_rule: '3',
    debug: 'false',
    maxCacheMessageNumber: '20',
    endpoint: 'live_pc',
    support_wrds: '1',
    im_path: '/webcast/im/fetch/',
    user_unique_id: userId,
    device_platform: 'web',
    cookie_enabled: 'true',
    screen_width: '1920',
    screen_height: '1080',
    browser_language: 'zh-CN',
    browser_platform: 'Win32',
    browser_name: 'Mozilla',
    browser_version: UA.replace('Mozilla/', ''),
    browser_online: 'true',
    tz_name: 'Asia/Shanghai',
    identity: 'audience',
    room_id: roomId,
    heartbeatDuration: '0',
  };
  const query = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  return `${WS_HOST}?${query}&signature=${signature(roomId, userId)}`;
}

/** 心跳帧：PushFrame{ payloadType: "hb" } */
function hbFrame() {
  return new ProtoWriter().stringField(7, 'hb').toBuffer();
}

/** ack 帧：PushFrame{ logId, payloadType: internalExt || "ack" } */
function ackFrame(logId, internalExt) {
  return new ProtoWriter()
    .varintField(2, logId)
    .stringField(7, internalExt || 'ack')
    .toBuffer();
}

/** 从页面 HTML 抽取直播间元信息 */
function parseRoomPage(html) {
  const roomMatch = html.match(/roomId\\":\\"(\d+)/) || html.match(/"roomId":"(\d+)"/);
  const nickMatch = html.match(/\\"nickname\\":\\"([^"\\]+)/) || html.match(/"nickname":"([^"\\]+)"/);
  // 页面里第一个 "title" 往往是导航/页脚文案，这里只认 <title> 与 og:title
  const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  const ogMatch = html.match(/property=["']og:title["'][^>]*content=["']([^"']+)["']/i);
  const statusMatch = html.match(/\\"status\\":(\d+)/) || html.match(/"status":(\d+)/);
  const clean = (s) => {
    if (!s) return '';
    const v = String(s).trim();
    return v.startsWith('$') ? '' : v;
  };
  return {
    roomId: roomMatch ? roomMatch[1] : '',
    nick: clean(nickMatch && nickMatch[1]),
    title: clean((ogMatch && ogMatch[1]) || (titleMatch && titleMatch[1]) || '')
      .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'"),
    status: statusMatch ? Number(statusMatch[1]) : null,
  };
}

/** 解析 Image{ urlListList: repeated string = 1 } 取首个地址 */
function parseImage(buf) {
  if (!buf || !buf.length) return '';
  let url = '';
  try {
    eachField(buf, (field, wire, r) => {
      if (field === 1 && wire === 2 && !url) url = r.readString();
    });
  } catch (_) { /* 容错 */ }
  return url;
}

/** 解析 User 消息：[id, nickName, Level, AvatarThumb, FansClub] */
function parseUser(buf) {
  const out = { id: '', name: '', level: 0, avatar: '', medal: null };
  if (!buf || !buf.length) return out;
  try {
    eachField(buf, (field, wire, r) => {
      if (field === 1 && wire === 0) out.id = String(r.readVarint());
      else if (field === 3 && wire === 2) out.name = r.readString().slice(0, 40);
      else if (field === 6 && wire === 0) out.level = Math.max(0, Math.min(999, r.readInt()));
      else if (field === 9 && wire === 2) out.avatar = parseImage(r.readBytes());
      else if (field === 24 && wire === 2) out.medal = parseFansClub(r.readBytes());
    });
  } catch (_) { /* 容错 */ }
  return out;
}

/** FansClub 取 1 级嵌套 FansClubData{clubName=1, level=2, status=3} */
function parseFansClub(buf) {
  let medal = null;
  try {
    eachField(buf, (field, wire, r) => {
      if (field !== 1 || wire !== 2) return;
      let name = '';
      let level = 0;
      let status = 0;
      eachField(r.readBytes(), (f2, w2, r2) => {
        if (f2 === 1 && w2 === 2) name = r2.readString().slice(0, 12);
        else if (f2 === 2 && w2 === 0) level = r2.readInt();
        else if (f2 === 3 && w2 === 0) status = r2.readInt();
      });
      // status: 0 无 / 1 审核中 / 2 正常
      if (name && status !== 0) medal = { name, level: Math.max(0, Math.min(999, level)) };
    });
  } catch (_) { /* 容错 */ }
  return medal;
}

/** 解包 PushFrame → Response → 消息列表；返回 { frames: [...], } 供连接器处理 */
function decodePushFrame(buf) {
  let logId = 0n;
  let payload = null;
  eachField(buf, (field, wire, r) => {
    if (field === 2 && wire === 0) logId = r.readVarint();
    else if (field === 8 && wire === 2) payload = r.readBytes();
  });
  if (!payload || !payload.length) return { logId, messages: [], internalExt: '', needAck: false };
  let raw;
  try { raw = zlib.gunzipSync(payload); } catch (_) { raw = payload; }
  const messages = [];
  let internalExt = '';
  let needAck = false;
  eachField(raw, (field, wire, r) => {
    if (field === 1 && wire === 2) {
      const msg = r.readBytes();
      let method = '';
      let body = null;
      eachField(msg, (mf, mw, mr) => {
        if (mf === 1 && mw === 2) method = mr.readString();
        else if (mf === 2 && mw === 2) body = mr.readBytes();
      });
      if (method) messages.push({ method, body });
    } else if (field === 5 && wire === 2) internalExt = r.readString();
    else if (field === 9 && wire === 0) needAck = r.readBool();
  });
  return { logId, messages, internalExt, needAck };
}

function parseGiftMessage(buf) {
  let user = null;
  let count = 0;
  let repeatCount = 0;
  let comboCount = 0;
  let totalCount = 0;
  let groupCount = 0;
  let giftName = '';
  let diamond = 0;
  eachField(buf, (field, wire, r) => {
    if (field === 7 && wire === 2) user = parseUser(r.readBytes());
    else if (field === 4 && wire === 0) groupCount = r.readInt();
    else if (field === 5 && wire === 0) repeatCount = r.readInt();
    else if (field === 6 && wire === 0) comboCount = r.readInt();
    else if (field === 29 && wire === 0) totalCount = r.readInt();
    else if (field === 15 && wire === 2) {
      eachField(r.readBytes(), (gf, gw, gr) => {
        if (gf === 16 && gw === 2) giftName = gr.readString().slice(0, 30);
        else if (gf === 12 && gw === 0) diamond = gr.readInt();
      });
    }
  });
  count = comboCount || repeatCount || totalCount || groupCount || 1;
  return { user, giftName, count, diamond };
}

class DouyinConnector extends BaseConnector {
  constructor(room, ctx) {
    super(room, ctx);
    this.ws = null;
    this.heartbeat = null;
    this.manualClose = false;
    this.roomId = '';
  }

  async connect() {
    const input = String(this.room.roomId || '').trim();
    if (!/^\d+$/.test(input)) throw fatal('抖音房间号/抖音号必须为纯数字（live.douyin.com/ 后的号码）');
    const cookieOpt = this.cookieFor();

    let html = '';
    let ttwid = (cookieOpt.match(/ttwid=([^;]+)/) || [])[1] || '';
    try {
      const res = await fetch(`https://live.douyin.com/${input}`, {
        headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', ...(cookieOpt ? { Cookie: cookieOpt } : {}) },
        redirect: 'follow',
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      html = await res.text();
      if (!ttwid) {
        const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
        const c = setCookies.find((x) => x.startsWith('ttwid=')) || '';
        ttwid = c.split(';')[0].replace(/^ttwid=/, '');
      }
    } catch (err) {
      throw retryable(`查询抖音直播间失败：${err.message}`);
    }

    const info = parseRoomPage(html);
    this.roomId = info.roomId || (/^\d{15,20}$/.test(input) ? input : '');
    if (!this.roomId) throw fatal('未找到抖音直播间：请填写 live.douyin.com 后的房间号/抖音号，并确认主播已开播');
    if (info.status === 4) throw fatal('主播当前未开播（直播已结束），开播后再连接弹幕');
    this.emitMeta({ title: info.title || info.nick || `抖音直播间 ${input}`, uid: input });

    const userId = String(Math.floor(1e12 + Math.random() * 9e12));
    const cookie = [cookieOpt, ttwid && !/ttwid=/.test(cookieOpt) ? `ttwid=${ttwid}` : ''].filter(Boolean).join('; ');
    await this._connectSocket(buildQuery(this.roomId, userId, Date.now()), cookie);
  }

  _connectSocket(url, cookie) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let gotFrame = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err); else resolve();
      };
      const timer = setTimeout(() => finish(retryable('连接抖音弹幕服务器超时')), 15000);

      let ws;
      try {
        ws = new WebSocket(url, {
          headers: {
            'User-Agent': UA,
            Origin: 'https://live.douyin.com',
            ...(cookie ? { Cookie: cookie } : {}),
          },
        });
      } catch (err) {
        finish(retryable(`连接抖音弹幕服务器失败：${err.message}`));
        return;
      }
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      ws.onopen = () => {
        if (this.ws !== ws) return;
        try { ws.send(hbFrame()); } catch (_) { /* noop */ }
        this._startHeartbeat(ws);
      };

      ws.onmessage = (ev) => {
        if (this.ws !== ws) return;
        let buf;
        try { buf = Buffer.isBuffer(ev.data) ? ev.data : Buffer.from(ev.data); } catch (_) { return; }
        let frame;
        try { frame = decodePushFrame(buf); } catch (_) { return; }
        if (!gotFrame) {
          gotFrame = true;
          finish(null);
        }
        if (frame.needAck) {
          try { ws.send(ackFrame(frame.logId, frame.internalExt)); } catch (_) { /* noop */ }
        }
        for (const msg of frame.messages) {
          try { this._handleMessage(msg.method, msg.body); } catch (_) { /* 单条异常不影响连接 */ }
        }
      };

      ws.onerror = () => {
        if (!settled) finish(retryable('抖音弹幕服务器连接失败'));
      };

      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = null;
        this._stopHeartbeat();
        if (!settled) {
          finish(retryable(gotFrame ? '抖音弹幕服务器连接关闭' : '抖音弹幕握手被拒绝（签名或 Cookie 未通过校验）'));
          return;
        }
        if (!this.manualClose && !this.closed) {
          this.emit('close', { fatal: false, reason: '抖音弹幕服务器连接关闭' });
        }
      };
    });
  }

  _startHeartbeat(ws) {
    this._stopHeartbeat();
    this.heartbeat = setInterval(() => {
      if (this.ws !== ws || this.closed) return;
      try { ws.send(hbFrame()); } catch (_) { /* noop */ }
    }, 10000);
  }

  _stopHeartbeat() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  _handleMessage(method, body) {
    if (!body || !body.length) return;
    const now = Date.now();
    if (method === 'WebcastChatMessage') {
      let user = null;
      let content = '';
      eachField(body, (field, wire, r) => {
        if (field === 2 && wire === 2) user = parseUser(r.readBytes());
        else if (field === 3 && wire === 2) content = r.readString();
      });
      if (!content) return;
      this.emitEvent({ type: 'danmaku', content, ts: now, user: user || { name: '匿名用户' } });
    } else if (method === 'WebcastGiftMessage') {
      const g = parseGiftMessage(body);
      if (!g.giftName) return;
      const unit = g.diamond > 0 ? g.diamond / 10 : 0; // 1 抖币 = 0.1 元
      this.emitEvent({
        type: 'gift',
        content: `送出 ${g.giftName} ×${g.count}`,
        ts: now,
        user: g.user || { name: '匿名用户' },
        gift: { name: g.giftName, count: g.count, unit },
      });
    } else if (method === 'WebcastMemberMessage') {
      let user = null;
      eachField(body, (field, wire, r) => {
        if (field === 2 && wire === 2) user = parseUser(r.readBytes());
      });
      this.emitEvent({ type: 'enter', content: '进入直播间', ts: now, user: user || { name: '匿名用户' } });
    } else if (method === 'WebcastLikeMessage') {
      let user = null;
      let count = 0;
      eachField(body, (field, wire, r) => {
        if (field === 2 && wire === 0) count = r.readInt();
        else if (field === 5 && wire === 2) user = parseUser(r.readBytes());
      });
      if (count > 0) {
        this.emitEvent({
          type: 'like',
          count,
          content: `为主播点赞 ×${count}`,
          ts: now,
          user: user || { name: '直播间观众' },
        });
      }
    } else if (method === 'WebcastSocialMessage') {
      let user = null;
      eachField(body, (field, wire, r) => {
        if (field === 2 && wire === 2) user = parseUser(r.readBytes());
      });
      this.emitEvent({ type: 'follow', content: '关注了主播', ts: now, user: user || { name: '匿名用户' } });
    } else if (method === 'WebcastRoomUserSeqMessage') {
      let totalUser = 0;
      let total = 0;
      eachField(body, (field, wire, r) => {
        if (field === 7 && wire === 0) totalUser = r.readInt();
        else if (field === 3 && wire === 0) total = r.readInt();
      });
      const online = totalUser || total;
      if (online > 0) this.emitMeta({ online });
    }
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
  DouyinConnector,
  xbogus,
  signature,
  buildQuery,
  hbFrame,
  ackFrame,
  parseRoomPage,
  parseUser,
  parseFansClub,
  parseGiftMessage,
  decodePushFrame,
};
