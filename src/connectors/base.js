'use strict';

const { EventEmitter } = require('events');

class BaseConnector extends EventEmitter {
  constructor(room, ctx) {
    super();
    this.room = room;
    this.ctx = ctx;
    this.closed = false;
  }

  /** 建立连接，成功 resolve，失败 reject（err.fatal=false 表示可重试） */
  async connect() {}

  /** 主动断开，不再触发重连 */
  disconnect() {
    this.closed = true;
  }

  /** 优先使用房间自带的 Cookie，否则回退到本机持久化的平台登录态 */
  cookieFor() {
    const own = this.room && this.room.options ? this.room.options.cookie : '';
    if (typeof own === 'string' && own.trim()) return own.trim();
    if (this.ctx && typeof this.ctx.getCookie === 'function') {
      try {
        const saved = this.ctx.getCookie(this.room.platform);
        if (typeof saved === 'string' && saved.trim()) return saved.trim();
      } catch (_) { /* 忽略 */ }
    }
    return '';
  }

  emitEvent(event) {
    if (this.closed) return;
    this.emit('event', event);
  }

  emitMeta(meta) {
    if (this.closed) return;
    this.emit('meta', meta);
  }
}

module.exports = { BaseConnector };
