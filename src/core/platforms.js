'use strict';

/**
 * 平台与接入方式注册表。新增平台时在这里登记，并补充对应 Connector 即可。
 */
const PLATFORMS = {
  bilibili: {
    id: 'bilibili', name: '哔哩哔哩', short: 'B站', color: '#FB7299', abbr: '哔',
    modes: ['real', 'demo', 'bridge'],
    roomHint: '直播间房间号（短号或长号均可）',
    cookieTip: {
      label: '手动粘贴 Cookie',
      tag: '备选',
      placeholder: 'buvid3=...; SESSDATA=...;',
      hint: '推荐使用上方「扫码登录」：自动获取并保存登录态，到期前自动续期。手动粘贴的 Cookie 不含 refresh_token，无法续期，到期后需重新登录。Cookie 仅保存在本机 data/accounts.json。',
    },
  },
  douyin: {
    id: 'douyin', name: '抖音', short: '抖音', color: '#FE2C55', abbr: '抖',
    modes: ['real', 'app', 'demo', 'bridge'],
    roomHint: '抖音直播间号：live.douyin.com/ 后面的数字（APP 旁听模式可填任意标识）',
    cookieTip: {
      label: '手动粘贴 Cookie',
      tag: '可选',
      placeholder: 'ttwid=...; __ac_nonce=...;',
      hint: '无需填写：连接时会自动获取 ttwid 并在每次重连时自动更换。若提示握手被拒绝，可粘贴浏览器访问 live.douyin.com 时的 Cookie 提升通过率，保存后各房间自动复用。Cookie 仅保存在本机 data/accounts.json。',
    },
  },
  kuaishou: {
    id: 'kuaishou', name: '快手', short: '快手', color: '#FF7A1A', abbr: '快',
    modes: ['real', 'app', 'demo', 'bridge'],
    roomHint: '快手号（live.kuaishou.com/u/ 后面的部分，如 3x7cff8hm8b9uwi）；APP 旁听模式可填任意标识',
    cookieTip: {
      label: '手动粘贴 Cookie',
      tag: '可选',
      placeholder: 'kuaishou.server.web_st=...; kwfv1=...;',
      hint: '不填也能连接：匿名可用移动端实时评论流（弹幕 + 在线人数）。登录后（粘贴含 kwfv1 与 kuaishou.server.web_st 的网页 Cookie）可走 WebSocket 通道，额外获得点赞、礼物与分享事件。Cookie 仅保存在本机 data/accounts.json。',
    },
  },
  weixin: {
    id: 'weixin', name: '微信视频号', short: '视频号', color: '#07C160', abbr: '视',
    modes: ['real', 'demo', 'bridge'],
    roomHint: '视频号昵称 / 直播间标识（真实连接会旁听当前登录账号的直播消息）',
    cookieTip: {
      label: '视频号助手登录态',
      tag: '需登录',
      placeholder: '',
      hint: '实验性连接：需先点上方「浏览器登录」在视频号助手（channels.weixin.qq.com）用微信扫码登录，并确保该账号正在开播、本机装有 Chrome / Edge。连接时会复用该登录态在后台无头浏览器旁听直播消息（弹幕 / 进场 / 礼物 / 点赞）；无需手动粘贴 Cookie。登录态仅保存在本机 data/accounts.json 与 data/browser-profiles/weixin。',
    },
  },
  huya: {
    id: 'huya', name: '虎牙直播', short: '虎牙', color: '#F5A623', abbr: '虎',
    modes: ['real', 'demo', 'bridge'],
    roomHint: '虎牙房间号（www.huya.com/ 后面的数字）',
  },
  douyu: {
    id: 'douyu', name: '斗鱼直播', short: '斗鱼', color: '#FF5D23', abbr: '鱼',
    modes: ['real', 'demo', 'bridge'],
    roomHint: '斗鱼房间号（www.douyu.com/ 后面的数字）',
  },
  xiaohongshu: {
    id: 'xiaohongshu', name: '小红书直播', short: '小红书', color: '#EF4444', abbr: '薯',
    modes: ['real', 'demo', 'bridge'],
    roomHint: '小红书直播间 ID（xiaohongshu.com/livestream/ 后面的数字）或完整直播链接',
    cookieTip: {
      label: '手动粘贴 Cookie',
      tag: '可选',
      placeholder: 'a1=...; web_session=...;',
      hint: '游客模式即可收听（自动申请游客 web_session 与弹幕令牌）。若提示「当前网络存在风险」或想提升稳定性，可在浏览器登录小红书后粘贴 Cookie（至少含 a1 与 web_session），保存后各房间自动复用。Cookie 仅保存在本机 data/accounts.json。',
    },
  },
  bridge: {
    id: 'bridge', name: '自定义接入', short: '自定义', color: '#818CF8', abbr: '桥',
    modes: ['bridge'],
    roomHint: '自定义房间标识，由外部采集器按此 ID 推送事件',
  },
};

const MODES = {
  real: { id: 'real', name: '真实连接', desc: '直接连接平台弹幕服务器' },
  app: { id: 'app', name: 'APP 旁听', desc: '从本机直播伴侣等 APP 的调试端口旁听弹幕（实验性）' },
  demo: { id: 'demo', name: '模拟弹幕', desc: '本地生成模拟事件，用于演示与联调' },
  bridge: { id: 'bridge', name: '外部推流', desc: '由外部采集器通过 HTTP 推送事件' },
};

const EVENT_TYPES = ['danmaku', 'gift', 'like', 'enter', 'follow', 'share', 'superchat', 'system'];

module.exports = { PLATFORMS, MODES, EVENT_TYPES };
