'use strict';

const { BaseConnector } = require('./base');

/**
 * 外部推流连接器：本身不主动拉取数据，等待采集器通过 POST /api/ingest 推送事件。
 * 适用于抖音、快手、视频号、小红书、虎牙等需要签名/登录态的平台：
 * 由浏览器插件、开放平台或自建采集服务把消息转换成统一事件后推给聚合台。
 */
class BridgeConnector extends BaseConnector {
  async connect() {
    this.emit('status', { status: 'live', detail: '等待外部推送' });
  }

  disconnect() {
    this.closed = true;
  }
}

module.exports = { BridgeConnector };
