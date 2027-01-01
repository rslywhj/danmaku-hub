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
