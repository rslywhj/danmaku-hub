'use strict';

/**
 * 微信视频号直播弹幕连接器（浏览器旁听模式，实验性）。
 *
 * 视频号没有公开的、可直接连的弹幕 WebSocket：弹幕来自「视频号助手」直播管理页
 * 自己的轮询接口 `mmfinderassistant-bin/live/msg`（msgList 弹幕/进场，appMsgList 礼物/点赞/等级）。
 * 因此本连接器会复用登录时保存的浏览器配置目录（data/browser-profiles/weixin）启动无头
 * Chrome/Edge 打开直播管理页，通过 CDP 旁听该接口的 JSON 响应并解析为标准事件。
 *
 * 前置条件：
 *  1) 本机有 Chrome / Edge；
 *  2) 先在「添加直播源 → 微信视频号 → 登录」用微信扫码登录视频号助手；
 *  3) 该账号当前正在开播（未开播时后台没有消息通道）。
 */

const path = require('path');
const { BaseConnector } = require('./base');
const { openBrowser, findBrowser, sleep } = require('../core/browser');

const LIVE_PAGE = 'https://channels.weixin.qq.com/platform/live/liveBuild';
const MSG_API = 'mmfinderassistant-bin/live/msg';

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

function b64Json(payload) {
  if (!payload || typeof payload !== 'string') return {};
  try {
    const text = Buffer.from(payload, 'base64').toString('utf8');
    const obj = JSON.parse(text);
    return obj && typeof obj === 'object' ? obj : {};
  } catch (_) {
    return {};
  }
}

function contactOf(appMsg) {
  const c = (appMsg && appMsg.fromUserContact && appMsg.fromUserContact.contact) || {};
  return {
    id: String(c.username || c.openid || ''),
    name: String(c.nickname || '').trim() || '视频号用户',
  };
}

/**
 * 解析 live/msg 响应体。
 * @returns {{events: Array, rawCount: number}}
 */
function parseLiveMsgResponse(json) {
  const events = [];
  const data = (json && json.data) || {};
  const msgList = Array.isArray(data.msgList) ? data.msgList : [];
  const appMsgList = Array.isArray(data.appMsgList) ? data.appMsgList : [];

  for (const m of msgList) {
    if (!m || typeof m !== 'object') continue;
    const type = Number(m.type);
    const user = { id: String(m.username || ''), name: String(m.nickname || '').trim() || '视频号用户' };
    if (type === 1) {
      const content = String(m.content || '').trim();
      if (content) events.push({ type: 'danmaku', user, content, ts: Date.now(), id: m.clientMsgId ? `wx:${m.clientMsgId}` : undefined });
    } else if (type === 10005) {
      events.push({ type: 'enter', user, content: '进入直播间', ts: Date.now() });
    }
  }

  for (const a of appMsgList) {
    if (!a || typeof a !== 'object') continue;
    const msgType = Number(a.msgType);
    const user = contactOf(a);
    const payload = b64Json(a.payload);
    const id = a.clientMsgId ? `wx:${a.clientMsgId}` : undefined;
    if (msgType === 20009 || msgType === 20013) {
      const count = Math.max(1, Math.round(Number(payload.combo_product_count || payload.reward_product_count) || 1));
      const wecoin = Number(payload.reward_amount_in_wecoin) || 0; // 微信豆，10 豆 = 1 元
      const giftId = payload.reward_product_id != null ? String(payload.reward_product_id) : '';
      const name = String(payload.reward_product_name || payload.product_name || '').trim() || `微信豆礼物#${giftId || '未知'}`;
      const totalYuan = wecoin > 0 ? wecoin / 10 : 0;
      events.push({
        type: 'gift', user, ts: Date.now(), id,
        gift: { name, count, unit: totalYuan > 0 ? totalYuan / count : 0 },
      });
    } else if (msgType === 20006) {
      events.push({ type: 'like', user, ts: Date.now(), count: 1 });
    }
    // 20031 等级提升等其它类型暂忽略
  }
  return { events, rawCount: msgList.length + appMsgList.length };
}

class WeixinConnector extends BaseConnector {
  constructor(room, ctx) {
    super(room, ctx);
    this.browser = null;
    this.ready = false;
    this.msgCount = 0;
  }

  _log(level, msg) {
    if (this.ctx && typeof this.ctx.log === 'function') this.ctx.log(level, `[视频号 ${this.room.roomId}] ${msg}`);
  }

  async connect() {
    this.closed = false;
    if (!findBrowser()) throw fatal('微信视频号真实连接需要本机安装 Chrome / Edge 浏览器');
    const dataDir = (this.ctx && this.ctx.dataDir) || path.join(__dirname, '..', '..', 'data');
    const profileDir = path.join(dataDir, 'browser-profiles', 'weixin');

    let browser;
    try {
      browser = await openBrowser({
        url: LIVE_PAGE,
        profileDir,
        headless: process.env.DANMAKU_WEIXIN_HEADFUL ? false : true,
        timeoutMs: 30000,
      });
    } catch (err) {
      throw retryable(`启动浏览器失败：${err.message}`);
    }
    this.browser = browser;
    const { client } = browser;

    client.on('Network.responseReceived', (params) => {
      const url = (params && params.response && params.response.url) || '';
      if (!url.includes(MSG_API)) return;
      const status = Number(params.response && params.response.status);
      if (status && (status < 200 || status >= 400)) return;
      this._readBody(params.requestId).catch(() => {});
    });
    client.on('_closed', () => {
      if (!this.closed) this.emit('close', { fatal: false, reason: '视频号采集浏览器已关闭' });
    });

    await this._waitReady(client);
  }

  async _readBody(requestId) {
    if (!this.browser || this.closed) return;
    const r = await this.browser.client.send('Network.getResponseBody', { requestId }, 8000);
    let text = r && typeof r.body === 'string' ? r.body : '';
    if (r && r.base64Encoded) text = Buffer.from(text, 'base64').toString('utf8');
    let json;
    try { json = JSON.parse(text); } catch (_) { return; }
    const { events } = parseLiveMsgResponse(json);
    const data = (json && json.data) || {};
    if (typeof data.totalOnline === 'number') this.emitMeta({ online: data.totalOnline });
    if (!this.ready) {
      this.ready = true;
      this.msgCount++;
    }
    for (const ev of events) {
      const { id, ...clean } = ev;
      this.emitEvent(id ? { ...clean, _extId: id } : clean);
    }
  }

  async _waitReady(client) {
    const deadline = Date.now() + 45000;
    let loginHits = 0;
    while (Date.now() < deadline) {
      if (this.closed) throw retryable('已断开');
      if (this.ready) return;
      let url = '';
      try { url = String(await client.evaluate('location.href') || ''); } catch (_) { /* 页面跳转中 */ }
      if (/\/login(\.html)?(\?|$)/i.test(url) || /channels\.weixin\.qq\.com\/login/i.test(url)) {
        loginHits++;
        if (loginHits >= 4) {
          throw fatal('视频号助手未登录：请先在「添加直播源 → 微信视频号 → 登录」完成扫码，并确认该账号正在开播');
        }
      } else {
        loginHits = 0;
      }
      await sleep(1000);
    }
    if (this.ready) return;
    if (loginHits >= 2) {
      throw fatal('视频号助手未登录或登录态已过期：请先在「添加直播源 → 微信视频号 → 登录」重新扫码');
    }
    throw retryable('未检测到视频号直播消息通道：请确认已登录视频号助手且该账号正在开播');
  }

  async disconnect() {
    this.closed = true;
    const b = this.browser;
    this.browser = null;
    if (b) {
      try { await b.close(); } catch (_) { /* noop */ }
    }
  }
}

module.exports = {
  WeixinConnector,
  LIVE_PAGE,
  MSG_API,
  parseLiveMsgResponse,
  b64Json,
};
