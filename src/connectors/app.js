'use strict';

/**
 * APP 旁听连接器（mode = 'app'）：
 * 不直接连平台服务器，而是连上本机 Chromium 内核直播 APP（抖音直播伴侣、快手直播伴侣等）的
 * DevTools 端口，旁听 APP 自己收到的弹幕 WebSocket 帧，再交给各平台已有的协议解码器解析。
 *
 * 好处：复用 APP 自己的登录态与签名/鉴权，无需 Cookie、不受签名风控影响，也不改动 APP 文件。
 * 限制：只能旁听该 APP 当前正在展示的直播间；需要 APP 以 `--remote-debugging-port` 启动（本工具会自动尝试拉起）。
 */

const { BaseConnector } = require('./base');
const { DouyinConnector, decodePushFrame } = require('./douyin');
const { KuaishouConnector, parseSocketMessage } = require('./kuaishou');
const { BilibiliConnector, decodePackets } = require('./bilibili');
const {
  APP_PRESETS,
  APP_SNIFF_PLATFORMS,
  AppSession,
  ensureAppDebugPort,
} = require('../core/app-bridge');

function appFatal(message) {
  const e = new Error(message);
  e.fatal = true;
  return e;
}

function appRetryable(message) {
  const e = new Error(message);
  e.fatal = false;
  return e;
}

const DOUYIN_HINT = '（抖音：若直播伴侣已在本工具之外打开，请先完全退出，再重试让它带调试端口自动启动；调试端口只监听 127.0.0.1）';
const KUAISHOU_HINT = '（快手：请先用 `--remote-debugging-port=9335` 启动快手直播伴侣，或在房间 options.appPort 指定其调试端口）';

/**
 * 用平台现有解码器解析一帧 APP 旁听到的 WebSocket 数据。
 * 返回 { recognized, count }：recognized 表示这一帧属于该平台的弹幕协议（心跳等空载帧也算），
 * count 表示解析出的业务消息条数。
 */
function decodeAppFrame(platform, buf, handlers = {}) {
  if (!buf || !buf.length) return { recognized: false, count: 0 };
  try {
    if (platform === 'douyin') {
      const frame = decodePushFrame(buf);
      const messages = Array.isArray(frame.messages) ? frame.messages : [];
      const recognized = messages.length > 0 || Boolean(frame.needAck) || (frame.logId && frame.logId !== 0n);
      if (!recognized) return { recognized: false, count: 0 };
      for (const msg of messages) {
        if (typeof handlers.douyin === 'function') handlers.douyin(msg.method, msg.body);
      }
      return { recognized: true, count: messages.length };
    }
    if (platform === 'kuaishou') {
      const msg = parseSocketMessage(buf);
      if (msg.payloadType === 310) {
        if (typeof handlers.kuaishou === 'function') handlers.kuaishou(msg.payload);
        return { recognized: true, count: 1 };
      }
      if (msg.payloadType === 300 || msg.payloadType === 103) return { recognized: true, count: 0 };
      return { recognized: false, count: 0 };
    }
    if (platform === 'bilibili') {
      const packets = decodePackets(buf);
      if (!packets.length) return { recognized: false, count: 0 };
      let count = 0;
      for (const p of packets) {
        if (p.op === 5) {
          let parsed = null;
          try { parsed = JSON.parse(p.body.toString('utf8')); } catch (_) { parsed = null; }
          if (parsed && typeof handlers.bilibili === 'function') {
            handlers.bilibili(parsed);
            count++;
          }
        }
      }
      return { recognized: true, count };
    }
  } catch (_) {
    return { recognized: false, count: 0 };
  }
  return { recognized: false, count: 0 };
}

class AppConnector extends BaseConnector {
  constructor(room, ctx) {
    super(room, ctx);
    this.session = null;
    this.manualClose = false;
    this._lastOnline = 0;
    this._frameCount = 0;
    this._log = (ctx && typeof ctx.log === 'function') ? ctx.log : () => {};
  }

  /** 快手 push 解析里会回调 this._emitOnline，这里补齐（与 KuaishouConnector 相同语义：去重后写 meta） */
  _emitOnline(online) {
    const n = Number(online) || 0;
    if (n <= 0 || n === this._lastOnline) return;
    this._lastOnline = n;
    this.emitMeta({ online: n });
  }

  _handlers() {
    return {
      douyin: (method, body) => DouyinConnector.prototype._handleMessage.call(this, method, body),
      kuaishou: (payload) => KuaishouConnector.prototype._handlePushPayload.call(this, payload),
      bilibili: (msg) => BilibiliConnector.prototype._handleCommand.call(this, msg),
    };
  }

  async connect() {
    const platform = this.room.platform;
    if (!APP_SNIFF_PLATFORMS.includes(platform)) {
      if (platform === 'bilibili') {
        throw appFatal('哔哩哔哩直播姬的弹幕由原生进程直接接收，无法通过调试端口旁听；请在登录区点「从直播姬导入」保存登录态后，改用「真实连接」');
      }
      throw appFatal('该平台暂不支持 APP 旁听模式，请改用真实连接、模拟弹幕或外部推流');
    }
    const opts = this.room.options || {};
    const preset = APP_PRESETS[platform] || {
      id: platform, appName: '直播 APP', short: 'APP', defaultPort: 9334,
    };
    const envPort = Number(process.env.DANMAKU_APP_PORT) || 0;
    const port = Number(opts.appPort) || envPort || preset.defaultPort;
    const hint = platform === 'douyin' ? DOUYIN_HINT : KUAISHOU_HINT;

    // 1) 找到 / 拉起带调试端口的 APP
    let ensured;
    try {
      ensured = await ensureAppDebugPort(platform, {
        port,
        exe: opts.appExe,
        launch: opts.autoLaunch !== false,
        timeoutMs: 25000,
        env: process.env,
        log: this._log,
      });
    } catch (err) {
      const msg = `${err.message}${err.code === 'APP_NOT_FOUND' ? hint : ''}`;
      const out = err.code === 'APP_PORT_TIMEOUT' || err.code === 'APP_UNSUPPORTED' ? appRetryable(msg) : appFatal(msg);
      throw out;
    }
    if (this.closed) throw appFatal('已取消连接');
    this._log('info', `${preset.appName} 调试端口 ${ensured.port} 就绪（${ensured.info.browser || 'Chromium'}），开始旁听弹幕帧`);

    // 2) 连接 APP 的页面 target，旁听 WebSocket 帧
    const session = new AppSession({ port: ensured.port, log: this._log });
    this.session = session;
    const handlers = this._handlers();
    const titleFromPage = () => {
      const t = session.pageTitle();
      return t && t.length <= 40 ? t : '';
    };

    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(metaTimer);
        if (err) reject(err); else resolve();
      };
      const timer = setTimeout(() => {
        finish(appRetryable(
          `已连接${preset.appName}调试端口，但 ${READY_TIMEOUT_MS / 1000} 秒内没有收到弹幕数据：` +
          `请在${preset.short}中确认已登录并进入直播间 / 开始直播后重试${hint}`,
        ));
      }, READY_TIMEOUT_MS);
      if (timer.unref) timer.unref();
      const metaTimer = setInterval(() => {
        const t = titleFromPage();
        if (t) {
          this.emitMeta({ title: t });
          clearInterval(metaTimer);
        }
      }, 1000);
      if (metaTimer.unref) metaTimer.unref();

      session.on('attached', (target) => {
        this._log('info', `${preset.appName} 已挂上调试目标：${target.title || target.type || 'page'}${target.url ? ` (${String(target.url).slice(0, 80)})` : ''}`);
      });

      session.on('frame', ({ url, opcode, data }) => {
        if (this.closed) return;
        if (opcode !== 2) return; // 弹幕推送都是二进制帧
        let result;
        try {
          result = decodeAppFrame(platform, data, handlers);
        } catch (_) {
          return;
        }
        if (!result || !result.recognized) return;
        if (this._frameCount === 0) {
          this.emitMeta({ title: titleFromPage() || `${preset.short} · APP 旁听` });
          this.emitMeta({ uid: this.room.roomId || '' });
          if (url) this._log('info', `${preset.appName} 弹幕 WebSocket：${String(url).slice(0, 120)}`);
        }
        this._frameCount++;
        if (!settled) finish(null);
      });

      session.on('closed', () => {
        if (this.closed || this.manualClose) return;
        if (!settled) {
          finish(appRetryable(`${preset.appName}调试连接已断开：请确认${preset.short}仍在运行并处于直播间`));
        } else if (!this.closed) {
          this.emit('close', { fatal: false, reason: `${preset.appName}调试连接已断开（APP 已关闭或页面已刷新）` });
        }
      });

      session.start().catch((err) => {
        finish(appRetryable(`连接${preset.appName}调试端口失败：${err.message}`));
      });
    });
  }

  disconnect() {
    this.closed = true;
    this.manualClose = true;
    if (this.session) {
      try { this.session.stop(); } catch (_) { /* 忽略 */ }
      this.session = null;
    }
  }
}

const READY_TIMEOUT_MS = 15000;

module.exports = { AppConnector, decodeAppFrame, READY_TIMEOUT_MS };
