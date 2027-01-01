'use strict';

const { DemoConnector } = require('./demo');
const { BridgeConnector } = require('./bridge');
const { BilibiliConnector } = require('./bilibili');
const { PLATFORMS } = require('../core/platforms');

/** 根据平台 + 接入方式选择连接器实现 */
function createConnector(room) {
  if (room.mode === 'demo') return DemoConnector;
  if (room.mode === 'bridge') return BridgeConnector;
  if (room.mode === 'real') {
    if (room.platform === 'bilibili') return BilibiliConnector;
    throw new Error(`${PLATFORMS[room.platform]?.name || room.platform} 暂未内置真实连接，请改用模拟弹幕或外部推流`);
  }
  throw new Error(`未知的接入方式：${room.mode}`);
}

module.exports = { createConnector };
