'use strict';

/**
 * 平台与接入方式注册表。新增平台时在这里登记，并补充对应 Connector 即可。
 */
const PLATFORMS = {
  bilibili: {
    id: 'bilibili', name: '哔哩哔哩', short: 'B站', color: '#FB7299', abbr: '哔',
    modes: ['real', 'demo', 'bridge'],
    roomHint: '直播间房间号（短号或长号均可）',
  },
  douyin: {
    id: 'douyin', name: '抖音', short: '抖音', color: '#FE2C55', abbr: '抖',
    modes: ['demo', 'bridge'],
    roomHint: '抖音号 / 直播间房间号',
  },
  kuaishou: {
    id: 'kuaishou', name: '快手', short: '快手', color: '#FF7A1A', abbr: '快',
    modes: ['demo', 'bridge'],
    roomHint: '快手号 / 直播间房间号',
  },
  weixin: {
    id: 'weixin', name: '微信视频号', short: '视频号', color: '#07C160', abbr: '视',
    modes: ['demo', 'bridge'],
    roomHint: '视频号昵称 / 直播间 ID',
  },
  huya: {
    id: 'huya', name: '虎牙直播', short: '虎牙', color: '#F5A623', abbr: '虎',
    modes: ['demo', 'bridge'],
    roomHint: '虎牙房间号',
  },
  xiaohongshu: {
    id: 'xiaohongshu', name: '小红书直播', short: '小红书', color: '#EF4444', abbr: '薯',
    modes: ['demo', 'bridge'],
    roomHint: '小红书号 / 直播间 ID',
  },
  bridge: {
    id: 'bridge', name: '自定义接入', short: '自定义', color: '#818CF8', abbr: '桥',
    modes: ['bridge'],
    roomHint: '自定义房间标识，由外部采集器按此 ID 推送事件',
  },
};

const MODES = {
  real: { id: 'real', name: '真实连接', desc: '直接连接平台弹幕服务器' },
  demo: { id: 'demo', name: '模拟弹幕', desc: '本地生成模拟事件，用于演示与联调' },
  bridge: { id: 'bridge', name: '外部推流', desc: '由外部采集器通过 HTTP 推送事件' },
};

const EVENT_TYPES = ['danmaku', 'gift', 'like', 'enter', 'follow', 'share', 'superchat', 'system'];

module.exports = { PLATFORMS, MODES, EVENT_TYPES };
