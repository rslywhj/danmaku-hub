'use strict';

const { DemoConnector } = require('./demo');
const { BridgeConnector } = require('./bridge');
const { BilibiliConnector } = require('./bilibili');
const { DouyinConnector } = require('./douyin');
const { HuyaConnector } = require('./huya');
const { DouyuConnector } = require('./douyu');
const { XiaohongshuConnector } = require('./xiaohongshu');
const { KuaishouConnector } = require('./kuaishou');
const { WeixinConnector } = require('./weixin');
const { AppConnector } = require('./app');
const { PLATFORMS } = require('../core/platforms');

/** 各平台内置的真实连接器实现 */
const REAL_CONNECTORS = {
  bilibili: BilibiliConnector,
  douyin: DouyinConnector,
  huya: HuyaConnector,
  douyu: DouyuConnector,
  xiaohongshu: XiaohongshuConnector,
  kuaishou: KuaishouConnector,
  weixin: WeixinConnector,
};

/** 根据平台 + 接入方式选择连接器实现 */
function createConnector(room) {
  if (room.mode === 'demo') return DemoConnector;
  if (room.mode === 'bridge') return BridgeConnector;
  if (room.mode === 'app') return AppConnector;
  if (room.mode === 'real') {
    const Connector = REAL_CONNECTORS[room.platform];
    if (Connector) return Connector;
    throw new Error(`${PLATFORMS[room.platform]?.name || room.platform} 暂未内置真实连接，请改用模拟弹幕或外部推流`);
  }
  throw new Error(`未知的接入方式：${room.mode}`);
}

module.exports = { createConnector, REAL_CONNECTORS };
