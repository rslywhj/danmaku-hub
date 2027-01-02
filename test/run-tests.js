'use strict';

/**
 * 自动化测试：协议编解码、事件统一、去重统计、HTTP/WS 端到端链路。
 * 运行：node test/run-tests.js
 */

const assert = require('assert');
const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const { Store } = require('../src/core/store');
const { encodePacket, decodePackets, BilibiliConnector, wbiMixinKey, wbiSign, decodeSendGiftV2 } = require('../src/connectors/bilibili');
const { normalizeEvent } = require('../src/core/room');
const { normalizeOverlay, normalizeAliases, OVERLAY_DEFAULTS } = require('../src/core/overlay');
const { PLATFORMS } = require('../src/core/platforms');
const { createConnector, REAL_CONNECTORS } = require('../src/connectors');
const { TarsWriter, TarsReader } = require('../src/connectors/tars');
const { ProtoReader, ProtoWriter, eachField } = require('../src/connectors/proto');
const huya = require('../src/connectors/huya');
const douyin = require('../src/connectors/douyin');
const douyu = require('../src/connectors/douyu');
const biliAuth = require('../src/core/bilibili-auth');
const { AccountStore } = require('../src/core/accounts');
const xhsSign = require('../src/connectors/xhs-sign');
const xhsAuth = require('../src/core/xiaohongshu-auth');
const xhs = require('../src/connectors/xiaohongshu');
const ks = require('../src/connectors/kuaishou');
const wx = require('../src/connectors/weixin');
const { BrowserLoginManager } = require('../src/core/browser-login');
const appBridge = require('../src/core/app-bridge');
const { AppConnector, decodeAppFrame } = require('../src/connectors/app');
const sender = require('../src/core/sender');
const http = require('http');

let passed = 0;
function ok(name) { passed++; console.log(`  ✓ ${name}`); }
async function test(name, fn) {
  try {
    await fn();
    ok(name);
  } catch (err) {
    console.error(`  ✗ ${name}\n    ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function mockResponse({ status = 200, json, text = '', cookies = [] } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { getSetCookie: () => cookies },
    json: async () => (typeof json === 'function' ? json() : (json === undefined ? {} : json)),
    text: async () => (typeof text === 'function' ? text() : text),
  };
}

function mockFetch(routes) {
  return async (url, opts = {}) => {
    const target = String(url);
    for (const [pattern, handler] of routes) {
      if (target.includes(pattern)) {
        return typeof handler === 'function' ? handler(target, opts) : handler;
      }
    }
    throw new Error(`未预期的请求：${target}`);
  };
}

function buildDouyinPushFrame(method, content, userName = '直播伴侣观众', logId = 12345n) {
  const user = new ProtoWriter().varintField(1, 2001n).stringField(3, userName).toBuffer();
  let body;
  if (method === 'WebcastGiftMessage') {
    body = new ProtoWriter().bytesField(7, user).varintField(4, 1).varintField(5, 1).varintField(6, 2)
      .bytesField(15, new ProtoWriter().stringField(16, '小心心').varintField(12, 10).toBuffer()).toBuffer();
  } else {
    body = new ProtoWriter().bytesField(2, user).stringField(3, content).toBuffer();
  }
  const msg = new ProtoWriter().stringField(1, method).bytesField(2, body).toBuffer();
  const resp = new ProtoWriter().bytesField(1, msg).stringField(5, `ext-${logId}`).varintField(9, 1).toBuffer();
  return new ProtoWriter().varintField(2, logId).bytesField(8, zlib.gzipSync(resp)).toBuffer();
}

async function main() {
  console.log('单元测试');

  await test('B 站协议包编码/解码（明文）', () => {
    const pkt = encodePacket(2, '[object Object]');
    const out = decodePackets(pkt);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].op, 2);
    assert.strictEqual(out[0].body.toString(), '[object Object]');
  });

  await test('B 站协议包解码（zlib 与 brotli 压缩，多包粘连）', () => {
    const inner1 = encodePacket(5, JSON.stringify({ cmd: 'DANMU_MSG', info: [[], '第一条'] }));
    const inner2 = encodePacket(5, JSON.stringify({ cmd: 'DANMU_MSG', info: [[], '第二条'] }));
    const zlibFrame = encodePacket(5, zlib.deflateSync(Buffer.concat([inner1, inner2])), 2);
    const brotliFrame = encodePacket(5, zlib.brotliCompressSync(inner1), 3);
    const unknown = encodePacket(3, Buffer.from([0, 0, 0, 1]));
    const merged = Buffer.concat([zlibFrame, brotliFrame, unknown]);
    const out = decodePackets(merged);
    const texts = out.filter((p) => p.op === 5).map((p) => JSON.parse(p.body.toString()).info[1]);
    assert.deepStrictEqual(texts, ['第一条', '第二条', '第一条']);
    assert.ok(out.some((p) => p.op === 3));
  });

  await test('B 站命令映射为统一事件', async () => {
    const events = [];
    const fakeRoom = { platform: 'bilibili', roomId: '1', key: 'bilibili:1', options: {} };
    const conn = new BilibiliConnector(fakeRoom, {});
    conn.emitEvent = (e) => events.push(e);
    conn._avatarOf = async () => '';

    conn._handleCommand({ cmd: 'DANMU_MSG', info: [[], '主播好', [1001, '夜航星'], [12, '小电视']] });
    conn._handleCommand({ cmd: 'SEND_GIFT', data: { uid: 2, uname: '芝士猫', giftName: '小电视', num: 2, total_coin: 200000 } });
    conn._handleCommand({ cmd: 'INTERACT_WORD', data: { uid: 3, uname: '路人甲', msg_type: 2 } });
    conn._handleCommand({ cmd: 'INTERACT_WORD', data: { uid: 3, uname: '路人甲', msg_type: 1 } });
    conn._handleCommand({ cmd: 'LIKE_INFO_V3_UPDATE', data: { click_count: 15 } });
    conn._handleCommand({ cmd: 'SUPER_CHAT_MESSAGE', data: { uid: 4, message: '加油', price: 30000, user_info: { uname: '土豪' } } });
    conn._handleCommand({ cmd: 'COMBO_SEND', data: {} });
    await new Promise((r) => setTimeout(r, 10));

    assert.strictEqual(events.length, 6);
    assert.strictEqual(events[0].type, 'danmaku');
    assert.strictEqual(events[0].content, '主播好');
    assert.strictEqual(events[0].user.name, '夜航星');
    assert.strictEqual(events[0].user.medal.name, '小电视');
    assert.strictEqual(events[1].type, 'gift');
    assert.strictEqual(events[1].gift.name, '小电视');
    assert.strictEqual(events[1].gift.count, 2);
    assert.ok(Math.abs(events[1].gift.unit - 100) < 1e-6, '100 元/个');
    assert.strictEqual(events[2].type, 'follow');
    assert.strictEqual(events[3].type, 'enter');
    assert.strictEqual(events[4].type, 'like');
    assert.strictEqual(events[4].count, 15);
    assert.strictEqual(events[5].type, 'superchat');
    assert.strictEqual(events[5].gift.unit, 30);
  });

  await test('B 站舰长 / 提督 / 总督身份识别、用户等级与头像补全', async () => {
    const events = [];
    const conn = new BilibiliConnector({ platform: 'bilibili', roomId: '1', key: 'bilibili:1', options: {} }, {});
    conn.emitEvent = (e) => events.push(e);
    conn._avatarOf = async (uid) => (uid === '1001' ? 'https://example.com/1001.jpg' : '');
    conn._handleCommand({ cmd: 'DANMU_MSG', info: [[], '舰长来了', [1001, '夜航星'], [12, '小电视'], [18], [], 0, 3] });
    conn._handleCommand({ cmd: 'DANMU_MSG', info: [[], '提督来了', [1002, '芝士猫'], [], [25], [], 0, 2] });
    conn._handleCommand({ cmd: 'DANMU_MSG', info: [[], '总督来了', [1003, '小满'], [], [30], [], 0, 1] });
    conn._handleCommand({ cmd: 'DANMU_MSG', info: [[], '普通观众', [1004, '路人'], [], [5], [], 0, 0] });
    conn._handleCommand({ cmd: 'DANMU_MSG', info: [[], '对象形式', [1001, '夜航星'], [], [18], [], 0, { guard_level: 3 }] });
    conn._handleCommand({ cmd: 'SEND_GIFT', data: { uid: 1001, uname: '夜航星', giftName: '辣条', num: 1, total_coin: 1000, guard_level: 3 } });
    conn._handleCommand({ cmd: 'SUPER_CHAT_MESSAGE', data: { uid: 1002, message: '加油', price: 30000, user_info: { uname: '芝士猫' }, guard_level: 2 } });
    conn._handleCommand({ cmd: 'GUARD_BUY', data: { uid: 1005, username: '新舰长', gift_name: '舰长', num: 1, price: 138000, guard_level: 3 } });
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(events.length, 8);
    assert.deepStrictEqual(events[0].user.guard, { level: 1, name: '舰长' });
    assert.strictEqual(events[0].user.level, 18);
    assert.strictEqual(events[0].user.avatar, 'https://example.com/1001.jpg');
    assert.deepStrictEqual(events[1].user.guard, { level: 2, name: '提督' });
    assert.ok(!events[1].user.avatar);
    assert.deepStrictEqual(events[2].user.guard, { level: 3, name: '总督' });
    assert.strictEqual(events[3].user.guard, null);
    assert.deepStrictEqual(events[4].user.guard, { level: 1, name: '舰长' });
    assert.strictEqual(events[4].user.avatar, 'https://example.com/1001.jpg');
    assert.deepStrictEqual(events[5].user.guard, { level: 1, name: '舰长' });
    assert.deepStrictEqual(events[6].user.guard, { level: 2, name: '提督' });
    assert.deepStrictEqual(events[7].user.guard, { level: 1, name: '舰长' });
    assert.strictEqual(events[7].gift.name, '舰长');
  });

  await test('B 站新版礼物 SEND_GIFT_V2（pb protobuf）：字段解析、多礼物与映射', async () => {
    const medal = new ProtoWriter().varintField(5, 21).stringField(6, '小电视').toBuffer();
    const giftInfo = new ProtoWriter().stringField(1, 'https://i0.hdslb.com/gift.png').toBuffer();
    const gift1 = new ProtoWriter().varintField(1, 31036).stringField(2, '小花花').varintField(3, 3)
      .varintField(5, 100).varintField(7, 300).stringField(8, 'gold').varintField(10, 1798897982)
      .varintField(11, 3).stringField(12, 'batch:combo:gift1').varintField(13, 10).varintField(14, 300)
      .stringField(18, '投喂').bytesField(35, giftInfo).toBuffer();
    const gift2 = new ProtoWriter().varintField(1, 33988).stringField(2, '人气票').varintField(3, 10)
      .varintField(5, 100).varintField(7, 1000).stringField(8, 'gold').toBuffer();
    const pb = new ProtoWriter()
      .varintField(1, 1926543779).stringField(2, '嘟比嘟比嘟吧_').stringField(3, 'https://i2.hdslb.com/avatar.jpg')
      .varintField(4, 0x00d1f1).varintField(5, 3).bytesField(8, medal).bytesField(10, gift1).bytesField(10, gift2)
      .varintField(11, 1).toBuffer();
    const pb64 = pb.toString('base64');

    const parsed = decodeSendGiftV2(pb64);
    assert.strictEqual(parsed.uid, '1926543779');
    assert.strictEqual(parsed.uname, '嘟比嘟比嘟吧_');
    assert.strictEqual(parsed.face, 'https://i2.hdslb.com/avatar.jpg');
    assert.strictEqual(parsed.guardLevel, 3);
    assert.deepStrictEqual(parsed.medal, { name: '小电视', level: 21 });
    assert.strictEqual(parsed.gifts.length, 2);
    assert.strictEqual(parsed.gifts[0].giftName, '小花花');
    assert.strictEqual(parsed.gifts[0].num, 3);
    assert.strictEqual(parsed.gifts[0].price, 100);
    assert.strictEqual(parsed.gifts[0].totalCoin, 300);
    assert.strictEqual(parsed.gifts[0].coinType, 'gold');
    assert.strictEqual(parsed.gifts[0].icon, 'https://i0.hdslb.com/gift.png');
    assert.strictEqual(parsed.gifts[0].comboNum, 3, '字段 11 为累计连击次数');
    assert.strictEqual(parsed.gifts[0].batchComboId, 'batch:combo:gift1', '字段 12 为连击批次号');
    assert.strictEqual(parsed.gifts[0].comboTotalCoin, 300, '字段 14 为连击累计金瓜子');
    assert.strictEqual(decodeSendGiftV2(''), null);

    const events = [];
    const conn = new BilibiliConnector({ platform: 'bilibili', roomId: '1', key: 'bilibili:1', options: {} }, {});
    conn.emitEvent = (e) => events.push(e);
    conn._handleCommand({ cmd: 'SEND_GIFT_V2', data: { dmscore: 84, pb: pb64 } });
    conn._handleCommand({ cmd: 'SUPER_CHAT_MESSAGE', data: { uid: 9, message: '加油', price: 30000, user_info: { uname: '土豪', face: 'https://example.com/sc.jpg', guard_level: 3 } } });
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(events.length, 3);
    assert.strictEqual(events[0].type, 'gift');
    assert.strictEqual(events[0].content, '送出 小花花 ×3');
    assert.strictEqual(events[0].user.id, '1926543779');
    assert.strictEqual(events[0].user.name, '嘟比嘟比嘟吧_');
    assert.strictEqual(events[0].user.avatar, 'https://i2.hdslb.com/avatar.jpg');
    assert.deepStrictEqual(events[0].user.guard, { level: 1, name: '舰长' });
    assert.deepStrictEqual(events[0].user.medal, { name: '小电视', level: 21 });
    assert.strictEqual(events[0].gift.name, '小花花');
    assert.strictEqual(events[0].gift.count, 3);
    assert.ok(Math.abs(events[0].gift.unit - 0.1) < 1e-9, '300 金瓜子 / 3 个 = 0.1 元/个');
    assert.strictEqual(events[0].gift.comboId, 'batch:combo:gift1', '礼物事件应保留连击批次号');
    assert.strictEqual(events[1].gift.name, '人气票');
    assert.strictEqual(events[1].gift.count, 10);
    assert.ok(Math.abs(events[1].gift.unit - 0.1) < 1e-9);
    assert.strictEqual(events[2].type, 'superchat');
    assert.strictEqual(events[2].user.avatar, 'https://example.com/sc.jpg');
    assert.deepStrictEqual(events[2].user.guard, { level: 1, name: '舰长' });
    assert.strictEqual(events[2].gift.unit, 30);
  });

  await test('B 站礼物连击：按累计连击金额换算数量并保留批次号', async () => {
    // 真实 SEND_GIFT_V2 连击样本：num=1、单价 100、combo_num=3、combo_total_coin=300
    const comboGift = new ProtoWriter().varintField(1, 33988).stringField(2, '人气票').varintField(3, 1)
      .varintField(5, 100).varintField(7, 100).stringField(8, 'gold').varintField(10, 1798897982)
      .varintField(11, 3).stringField(12, 'batch:gift:combo_id:1:2:33988:1798900890').varintField(13, 10).varintField(14, 300)
      .toBuffer();
    const pb = new ProtoWriter().varintField(1, 100).stringField(2, '连击观众').stringField(3, 'https://i2.hdslb.com/combo.jpg').bytesField(10, comboGift).toBuffer();
    const events = [];
    const conn = new BilibiliConnector({ platform: 'bilibili', roomId: '1', key: 'bilibili:1', options: {} }, {});
    conn.emitEvent = (e) => events.push(e);
    conn._handleCommand({ cmd: 'SEND_GIFT_V2', data: { pb: pb.toString('base64') } });
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].type, 'gift');
    assert.strictEqual(events[0].content, '送出 人气票 ×3');
    assert.strictEqual(events[0].gift.count, 3, '连击数量应为累计连击数，而不是单次 num');
    assert.ok(Math.abs(events[0].gift.unit - 0.1) < 1e-9);
    assert.strictEqual(events[0].gift.comboId, 'batch:gift:combo_id:1:2:33988:1798900890');
  });

  await test('B 站头像查询：匿名名片接口、并发缓存与限流退避', async () => {
    const conn = new BilibiliConnector({ platform: 'bilibili', roomId: '1', key: 'bilibili:1', options: {} }, {});
    const originalFetch = global.fetch;
    const calls = [];
    global.fetch = async (url) => {
      calls.push(String(url));
      const mid = (String(url).match(/mid=(\d+)/) || [])[1];
      return { ok: true, status: 200, json: async () => ({ code: 0, data: { card: { face: `https://example.com/${mid}.jpg` } } }) };
    };
    try {
      const [a, b] = await Promise.all([conn._avatarOf('2001'), conn._avatarOf('2002'), conn._avatarOf('2001')]);
      assert.strictEqual(a, 'https://example.com/2001.jpg');
      assert.strictEqual(b, 'https://example.com/2002.jpg');
      assert.strictEqual(calls.length, 2);
      assert.ok(calls.every((u) => u.includes('x/web-interface/card?mid=')), calls.join(' | '));
      // 命中缓存不再请求
      assert.strictEqual(await conn._avatarOf('2001'), 'https://example.com/2001.jpg');
      assert.strictEqual(calls.length, 2);
      // 限流（-799）→ 当前返回空并进入退避，后续新 uid 不再发请求
      global.fetch = async (url) => {
        calls.push(String(url));
        return { ok: true, status: 200, json: async () => ({ code: -799, message: '请求过于频繁' }) };
      };
      assert.strictEqual(await conn._avatarOf('2003'), '');
      const before = calls.length;
      assert.strictEqual(await conn._avatarOf('2004'), '');
      assert.strictEqual(calls.length, before);
      // 已失败过的 uid 在冷却期内同样不再请求
      assert.strictEqual(await conn._avatarOf('2003'), '');
      assert.strictEqual(calls.length, before);
    } finally {
      global.fetch = originalFetch;
    }
  });

  await test('B 站 WBI 签名：mixin key / 参数排序 / w_rid 计算', () => {
    const rawKey = '7cd084941338484aae1ad9425b84077c4932caff0ff746eab6f01bf08b70ac45';
    const mixin = wbiMixinKey(rawKey);
    assert.strictEqual(mixin, 'ea1db124af3c7062474693fa704f4ff8');
    const signed = wbiSign({ foo: '114', bar: '514', zab: '1919810', empty: "a'b(c)d!*" }, rawKey, 1702204169);
    const query = 'bar=514&empty=abcd&foo=114&wts=1702204169&zab=1919810';
    assert.strictEqual(signed, `${query}&w_rid=${crypto.createHash('md5').update(query + mixin).digest('hex')}`);
  });

  await test('统一事件模型：gift 金额计算与字段收敛', () => {
    const room = { platform: 'douyin', roomId: '88', key: 'douyin:88', label: '抖音测试房' };
    const ev = normalizeEvent(room, {
      type: 'gift',
      user: { id: 1, name: '观众A', level: 9 },
      gift: { name: '小心心', count: 3, unit: 0.1 },
    });
    assert.strictEqual(ev.platform, 'douyin');
    assert.strictEqual(ev.roomKey, 'douyin:88');
    assert.strictEqual(ev.roomLabel, '抖音测试房');
    assert.strictEqual(ev.gift.value, 0.3);
    assert.strictEqual(ev.gift.count, 3);
    const d = normalizeEvent(room, { type: 'danmaku', user: { name: 'x' }, content: 'a'.repeat(500) });
    assert.strictEqual(d.content.length, 300);

    // 扩展信息：头像 / 粉丝团 / 舰长 / 会员 / 财富等级
    const rich = normalizeEvent(room, {
      type: 'danmaku',
      user: {
        id: 7, name: '舰长用户', avatar: 'https://example.com/a.png', level: 9999,
        medal: { name: '粉丝团名字超过十二个字吗测试一下', level: 30 },
        guard: 2, member: true,
      },
      content: 'hi',
    });
    assert.strictEqual(rich.user.avatar, 'https://example.com/a.png');
    assert.strictEqual(rich.user.level, 999);
    assert.strictEqual(rich.user.medal.name.length, 12);
    assert.deepStrictEqual(rich.user.guard, { level: 2, name: '提督' });
    assert.strictEqual(rich.user.member, '会员');
    const customGuard = normalizeEvent(room, { type: 'danmaku', user: { name: 'x', guard: { level: 9, name: '守护骑士团长' }, member: '大会员' }, content: 'x' });
    assert.deepStrictEqual(customGuard.user.guard, { level: 3, name: '守护骑士团长' });
    assert.strictEqual(customGuard.user.member, '大会员');
    assert.strictEqual(normalizeEvent(room, { type: 'danmaku', user: { name: 'x', avatar: 'javascript:alert(1)' }, content: 'x' }).user.avatar, '');
    assert.strictEqual(normalizeEvent(room, { type: 'danmaku', user: { name: 'x', avatar: '//i0.hdslb.com/bfs/face/a.jpg' }, content: 'x' }).user.avatar, 'https://i0.hdslb.com/bfs/face/a.jpg', '协议相对头像地址补全 https');
    assert.strictEqual(normalizeEvent(room, { type: 'danmaku', user: { name: 'x', guard: 0, member: '' }, content: 'x' }).user.guard, null);
    assert.ok(normalizeEvent(room, { type: 'danmaku', user: { name: 'x', avatar: 'data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E' }, content: 'x' }).user.avatar.startsWith('data:image/svg+xml'));
  });

  await test('Store：去重、统计、礼物榜、热词与分钟序列', () => {
    const store = new Store();
    const base = {
      platform: 'douyin', roomId: '1', roomKey: 'douyin:1', roomLabel: 'x',
      user: { id: '1', name: 'A', level: 1, medal: null },
      gift: null, count: null, ts: Date.now(),
    };
    assert.strictEqual(store.push({ ...base, type: 'danmaku', content: '666666' }), true);
    assert.strictEqual(store.push({ ...base, type: 'danmaku', content: '666666' }), false, '短窗口重复应被丢弃');
    assert.strictEqual(store.push({ ...base, type: 'gift', content: '送出 小心心', gift: { name: '小心心', count: 5, unit: 0.1, value: 0.5 } }), true);
    assert.strictEqual(store.push({ ...base, user: { name: 'B', id: '2' }, type: 'danmaku', content: '666666' }), true, '不同用户不算重复');
    assert.strictEqual(store.push({ ...base, type: 'follow', content: '关注了主播' }), true);
    store.push({ ...base, type: 'like', count: 10, content: '为主播点赞 ×10' });
    const s = store.stats();
    assert.strictEqual(s.totals.total, 5);
    assert.strictEqual(s.totals.danmaku, 2);
    assert.strictEqual(s.totals.giftValue, 0.5);
    assert.strictEqual(s.byRoom['douyin:1'].total, 5);
    assert.strictEqual(s.topGifters[0].name, 'A');
    assert.strictEqual(s.hotWords[0].word, '666666');
    assert.strictEqual(s.hotWords[0].count, 2);
    assert.ok(s.series.length >= 12);
    assert.strictEqual(s.windowMinutes, 12);
    assert.strictEqual(s.series[s.series.length - 1].total, 5);
    assert.strictEqual(s.platformShare[0].platform, 'douyin');
  });

  await test('浮层配置与平台别名归一化', () => {
    const cfg = normalizeOverlay({
      theme: 'bubble', size: '30', bgOpacity: 0.333, types: [], platforms: ['bilibili', 'bad'],
      align: 'diagonal', position: 'middle', anim: 'spin', max: 999, ttl: 10, width: 99999,
    }, OVERLAY_DEFAULTS);
    assert.strictEqual(cfg.theme, 'bubble');
    assert.strictEqual(cfg.size, 30);
    assert.strictEqual(cfg.bgOpacity, 0.33);
    assert.strictEqual(cfg.align, OVERLAY_DEFAULTS.align);
    assert.strictEqual(cfg.position, OVERLAY_DEFAULTS.position);
    assert.strictEqual(cfg.anim, OVERLAY_DEFAULTS.anim);
    assert.strictEqual(cfg.max, 20);
    assert.strictEqual(cfg.ttl, 3000);
    assert.strictEqual(normalizeOverlay({ ttl: 0 }, OVERLAY_DEFAULTS).ttl, 0, 'ttl=0 表示永久停留');
    assert.strictEqual(normalizeOverlay({ ttl: '0' }, OVERLAY_DEFAULTS).ttl, 0);
    assert.strictEqual(normalizeOverlay({ ttl: -1 }, OVERLAY_DEFAULTS).ttl, 3000);
    assert.strictEqual(cfg.width, 1600);
    assert.strictEqual(cfg.layout, OVERLAY_DEFAULTS.layout);
    assert.strictEqual(normalizeOverlay({ layout: 'line' }, OVERLAY_DEFAULTS).layout, 'line');
    assert.strictEqual(normalizeOverlay({ layout: 'diagonal' }, OVERLAY_DEFAULTS).layout, OVERLAY_DEFAULTS.layout);
    assert.deepStrictEqual(cfg.types, OVERLAY_DEFAULTS.types);
    assert.deepStrictEqual(cfg.platforms, ['bilibili']);
    // 扩展信息开关：对象 / 逗号字符串均可，未列出的为关闭
    assert.deepStrictEqual(cfg.extras, { avatar: false, medal: false, guard: false, member: false, wealth: false });
    assert.deepStrictEqual(
      normalizeOverlay({ extras: { avatar: true, medal: 1, guard: 'yes', bogus: true } }, OVERLAY_DEFAULTS).extras,
      { avatar: true, medal: true, guard: true, member: false, wealth: false },
    );
    assert.deepStrictEqual(
      normalizeOverlay({ extras: 'avatar,wealth' }, OVERLAY_DEFAULTS).extras,
      { avatar: true, medal: false, guard: false, member: false, wealth: true },
    );
    // 未传字段沿用 base
    const kept = normalizeOverlay({ size: 26 }, cfg);
    assert.strictEqual(kept.size, 26);
    assert.strictEqual(kept.theme, 'bubble');
    // 别名：仅保留有效平台、去空白、限长 12、空值忽略
    assert.deepStrictEqual(
      normalizeAliases({ bilibili: '  小破站  ', douyin: '   ', kuaishou: '一二三四五六七八九十十一十二十三', unknown: 'x' }),
      { bilibili: '小破站', kuaishou: '一二三四五六七八九十十一' },
    );
  });

  await test('平台注册表：内置真实连接器覆盖 7 个平台', () => {
    for (const p of ['bilibili', 'douyin', 'huya', 'douyu', 'xiaohongshu', 'kuaishou', 'weixin']) {
      assert.ok(PLATFORMS[p].modes.includes('real'), `${p} 应支持 real 模式`);
      assert.strictEqual(typeof REAL_CONNECTORS[p], 'function', `${p} 应有真实连接器`);
      const Cls = createConnector({ platform: p, mode: 'real', roomId: '1' });
      assert.strictEqual(Cls, REAL_CONNECTORS[p]);
    }
    assert.ok(!PLATFORMS.bridge.modes.includes('real'));
    assert.throws(() => createConnector({ platform: 'bridge', mode: 'real' }), /暂未内置真实连接/);
    for (const p of ['bilibili', 'douyin', 'kuaishou', 'weixin', 'huya', 'douyu', 'xiaohongshu', 'bridge']) {
      assert.ok(PLATFORMS[p], `缺少平台 ${p}`);
    }
    for (const p of ['bilibili', 'douyin', 'kuaishou', 'xiaohongshu', 'weixin']) {
      assert.ok(PLATFORMS[p].cookieTip && PLATFORMS[p].cookieTip.hint, `${p} 应有登录提示`);
    }
  });

  await test('APP 旁听：模式注册、连接器工厂与 bilibili 兜底提示', async () => {
    const { MODES } = require('../src/core/platforms');
    assert.ok(MODES.app && MODES.app.name.includes('APP'));
    assert.ok(PLATFORMS.douyin.modes.includes('app'), '抖音应支持 APP 旁听');
    assert.ok(PLATFORMS.kuaishou.modes.includes('app'), '快手应支持 APP 旁听');
    assert.ok(PLATFORMS.bilibili.modes.includes('real'));
    assert.ok(!PLATFORMS.bilibili.modes.includes('app'), '直播姬弹幕由原生进程接收，不提供 APP 旁听模式');
    for (const p of ['douyin', 'kuaishou']) {
      assert.strictEqual(createConnector({ platform: p, mode: 'app', roomId: 'x' }), AppConnector);
    }
    // 直接把 AppConnector 指向 bilibili 时给出明确指引
    const conn = new AppConnector({ platform: 'bilibili', roomId: '1', mode: 'app', options: {} }, { log: () => {} });
    let err = null;
    try { await conn.connect(); } catch (e) { err = e; }
    assert.ok(err && err.fatal === true);
    assert.ok(/从直播姬导入/.test(err.message) && /原生进程/.test(err.message));
  });

  await test('虎牙协议：baseinfo / 订阅 / 帧解析 / 弹幕 / 礼物 / 进房', () => {
    const decoded = Buffer.from(decodeURIComponent(huya.encodeBaseinfo('abc123')), 'base64');
    const rb = new TarsReader(decoded);
    assert.strictEqual(rb.readInt(0), 0);
    assert.strictEqual(rb.readString(1), 'abc123');
    assert.ok(rb.readString(2).startsWith('webh5&'));

    const sub = new TarsReader(huya.buildSubscribe('1394575534'));
    assert.strictEqual(sub.readInt(0), 16);
    assert.ok(sub.readBytes(1).length > 0);
    const keep = new TarsReader(huya.buildKeepalive());
    assert.strictEqual(keep.readInt(0), 33);

    // 命令 17 订阅回执
    const ackPayload = new TarsWriter();
    ackPayload.writeInt(0, 0);
    const ack = new TarsWriter();
    ack.writeInt(0, 17);
    ack.writeBytes(1, ackPayload.toBuffer());
    assert.deepStrictEqual(huya.parseFrame(ack.toBuffer()), { cmd: 17, err: 0 });

    // 弹幕消息体
    const chatInner = new TarsWriter();
    chatInner.writeInt(0, 1001);
    chatInner.writeString(2, '夜航星');
    chatInner.writeString(4, 'https://i/a.png');
    const chat = new TarsWriter();
    chat.writeStruct(0, chatInner.toBuffer());
    chat.writeString(3, '虎牙弹幕测试');
    const color = new TarsWriter();
    color.writeInt(0, 16777215);
    chat.writeStruct(6, color.toBuffer());
    const chatBody = chat.toBuffer();
    assert.deepStrictEqual(huya.decodeChat(chatBody), {
      uid: '1001', nick: '夜航星', avatar: 'https://i/a.png', content: '虎牙弹幕测试', color: 16777215,
    });

    // 命令 7 单条推送
    const pushPayload = new TarsWriter();
    pushPayload.writeInt(0, 0);
    pushPayload.writeInt(1, 1400);
    pushPayload.writeBytes(2, chatBody);
    const frame = new TarsWriter();
    frame.writeInt(0, 7);
    frame.writeBytes(1, pushPayload.toBuffer());
    const parsed = huya.parseFrame(frame.toBuffer());
    assert.strictEqual(parsed.cmd, 7);
    assert.strictEqual(parsed.items.length, 1);
    assert.strictEqual(parsed.items[0].uri, 1400);
    assert.strictEqual(huya.decodeChat(parsed.items[0].body).content, '虎牙弹幕测试');

    // 礼物（字段按 tag 升序）
    const gift = new TarsWriter();
    gift.writeInt(2, 2);
    gift.writeInt(4, 555);
    gift.writeString(6, '送礼观众');
    gift.writeInt(9, 3);
    gift.writeString(20, '宝图');
    gift.writeInt(41, 10000);
    const g = huya.decodeGift(gift.toBuffer());
    assert.strictEqual(g.name, '宝图');
    assert.strictEqual(g.count, 2);
    assert.strictEqual(g.combo, 3);
    assert.strictEqual(g.uid, '555');
    assert.strictEqual(g.nick, '送礼观众');
    assert.ok(Math.abs(g.unit - 5) < 1e-9, '10000 金豆 / 2 份 / 1000 = 5 元');
    assert.strictEqual(huya.decodeGift(Buffer.alloc(0)), null);

    const enter = new TarsWriter();
    enter.writeInt(0, 8888);
    enter.writeString(1, '路人甲');
    assert.deepStrictEqual(huya.decodeEnter(enter.toBuffer()), { uid: '8888', nick: '路人甲' });
    const pop = new TarsWriter();
    pop.writeInt(0, 123456);
    assert.strictEqual(huya.decodePopularity(pop.toBuffer()), 123456);
  });

  await test('抖音协议：X-Bogus / 心跳 / ack / 拆帧 / 页面解析 / 礼物与用户', () => {
    const ALPHA = 'Dkdpgh4ZKsQB80/Mfvw36XI1R25+WUAlEi7NLboqYTOPuzmFjJnryx9HVGcaStCe';
    const stub = '0123456789abcdef0123456789abcdef';
    const sig = douyin.xbogus(stub, 1, 7, 123);
    assert.strictEqual(sig.length, 16);
    assert.ok([...sig].every((ch) => ALPHA.includes(ch)), '输出应只含自定义字符表');
    assert.strictEqual(sig, douyin.xbogus(stub, 1, 7, 123), '参数相同时签名稳定');
    assert.throws(() => douyin.xbogus('short', 1, 1, 1), /32 位 md5/);
    assert.strictEqual(douyin.signature('7725601613020236559', '1234567890123').length, 16);
    assert.ok(douyin.buildQuery('7725601613020236559', '1234567890123', 1700000000000).includes('signature='));

    // 心跳帧
    const hr = new ProtoReader(douyin.hbFrame());
    assert.ok(hr.next());
    assert.strictEqual(hr.field(), 7);
    assert.strictEqual(hr.readString(), 'hb');

    // ack 保留 64 位 logId（BigInt 不截断）
    const logId = 7725601613020236559n;
    const ar = new ProtoReader(douyin.ackFrame(logId, 'ext-1'));
    let gotLog = 0n;
    let gotExt = '';
    while (ar.next()) {
      if (ar.field() === 2) gotLog = ar.readVarint();
      else if (ar.field() === 7) gotExt = ar.readString();
      else ar.skip();
    }
    assert.strictEqual(gotLog, logId);
    assert.strictEqual(gotExt, 'ext-1');

    // 页面解析：忽略导航 title，只认 <title>/og:title；*$undefined* 视为空
    const html = '<html><head><title>某主播的直播间 - 抖音直播</title></head><body>'
      + '{"nickname":"$undefined","title":"广告投放","image":1}'
      + '<script>{"roomId\\":\\"7725601613020236559\\",\\"status\\":2}</script></body></html>';
    const page = douyin.parseRoomPage(html);
    assert.strictEqual(page.roomId, '7725601613020236559');
    assert.strictEqual(page.nick, '');
    assert.strictEqual(page.title, '某主播的直播间 - 抖音直播');
    assert.strictEqual(page.status, 2);
    assert.strictEqual(douyin.parseRoomPage('<html></html>').roomId, '');

    // 用户 / 财富等级（PayGrade）/ 粉丝团（FansClub）：字段号与真实抓包一致
    const user = new ProtoWriter()
      .varintField(1, 1001n)
      .stringField(3, '抖音观众')
      .varintField(6, 15) // 旧版 User.Level，仅作兜底
      .bytesField(9, new ProtoWriter().stringField(1, 'https://p/avatar.png').toBuffer())
      .bytesField(21, new ProtoWriter().bytesField(8, new ProtoWriter()
        .varintField(3, 18).toBuffer()).toBuffer()) // 荣誉等级徽章
      .bytesField(23, new ProtoWriter().varintField(6, 24).bytesField(19,
        new ProtoWriter().stringField(1, 'https://p/level.png').toBuffer()).toBuffer()) // 财富等级 24
      .bytesField(24, new ProtoWriter().bytesField(1, new ProtoWriter()
        .varintField(2, 3).varintField(3, 1).bytesField(4, Buffer.from('badge')).toBuffer()).toBuffer())
      .toBuffer();
    const u = douyin.parseUser(user);
    assert.strictEqual(u.id, '1001');
    assert.strictEqual(u.name, '抖音观众');
    assert.strictEqual(u.level, 24, '财富等级取 PayGrade(23).level(6)，而非 User.Level(6)');
    assert.strictEqual(u.avatar, 'https://p/avatar.png');
    assert.deepStrictEqual(u.medal, { name: '粉丝团', level: 3 }, '粉丝团无 clubName 时以「粉丝团」兜底');

    // 兼容旧结构：clubName 存在时保留名称；无 PayGrade 时退回荣誉等级徽章 / 旧版 Level
    const legacyUser = new ProtoWriter()
      .varintField(1, 1002n)
      .stringField(3, '老用户')
      .bytesField(24, new ProtoWriter().bytesField(1, new ProtoWriter()
        .stringField(1, '粉丝团A').varintField(2, 7).varintField(3, 2).toBuffer()).toBuffer())
      .toBuffer();
    const lu = douyin.parseUser(legacyUser);
    assert.strictEqual(lu.level, 0);
    assert.deepStrictEqual(lu.medal, { name: '粉丝团A', level: 7 });

    const honorUser = new ProtoWriter()
      .varintField(1, 1003n)
      .stringField(3, '荣誉观众')
      .bytesField(21, new ProtoWriter().bytesField(8, new ProtoWriter().varintField(3, 18).toBuffer()).toBuffer())
      .bytesField(24, new ProtoWriter().bytesField(1, new ProtoWriter()
        .bytesField(4, Buffer.from('only-badge')).toBuffer()).toBuffer())
      .toBuffer();
    const hu = douyin.parseUser(honorUser);
    assert.strictEqual(hu.level, 18, '缺少 PayGrade 时以荣誉等级兜底');
    assert.strictEqual(hu.medal, null, '未加入粉丝团（无等级）不显示粉丝团');

    // preferData：多个粉丝团时取等级最高的一条
    const preferUser = new ProtoWriter()
      .varintField(1, 1004n)
      .stringField(3, '多团用户')
      .bytesField(24, new ProtoWriter()
        .bytesField(1, new ProtoWriter().varintField(2, 2).varintField(3, 1).toBuffer())
        .bytesField(2, new ProtoWriter().varintField(1, 9n)
          .bytesField(2, new ProtoWriter().stringField(1, '主播粉丝团').varintField(2, 11).varintField(3, 1).toBuffer()).toBuffer())
        .toBuffer())
      .toBuffer();
    const pu = douyin.parseUser(preferUser);
    assert.deepStrictEqual(pu.medal, { name: '主播粉丝团', level: 11 });

    // 礼物消息
    const giftMsg = new ProtoWriter()
      .bytesField(7, user)
      .varintField(4, 1)
      .varintField(5, 2)
      .varintField(6, 2)
      .bytesField(15, new ProtoWriter().stringField(16, '小心心').varintField(12, 10).toBuffer())
      .toBuffer();
    const gm = douyin.parseGiftMessage(giftMsg);
    assert.strictEqual(gm.giftName, '小心心');
    assert.strictEqual(gm.count, 2);
    assert.strictEqual(gm.diamond, 10);
    assert.strictEqual(gm.user.name, '抖音观众');

    // PushFrame → gzip → Response → Message
    const chatMsg = new ProtoWriter().bytesField(2, user).stringField(3, '抖音弹幕测试').toBuffer();
    const msg = new ProtoWriter().stringField(1, 'WebcastChatMessage').bytesField(2, chatMsg).toBuffer();
    const resp = new ProtoWriter().bytesField(1, msg).stringField(5, 'ext-ack').varintField(9, 1).toBuffer();
    const frame = new ProtoWriter().varintField(2, logId).bytesField(8, zlib.gzipSync(resp)).toBuffer();
    const dec = douyin.decodePushFrame(frame);
    assert.strictEqual(dec.logId, logId);
    assert.strictEqual(dec.needAck, true);
    assert.strictEqual(dec.internalExt, 'ext-ack');
    assert.strictEqual(dec.messages.length, 1);
    assert.strictEqual(dec.messages[0].method, 'WebcastChatMessage');
    let content = '';
    eachField(dec.messages[0].body, (field, wire, r) => {
      if (field === 3 && wire === 2) content = r.readString();
    });
    assert.strictEqual(content, '抖音弹幕测试');
  });

  await test('斗鱼协议：STT 封包 / 粘包拆分 / 消息解析 / 人数换算', () => {
    const body1 = 'type@=loginreq/roomid@=9999/';
    const body2 = 'type@=chatmsg/txt@=hello@Sworld@A/nn@=观众/uid@=42/level@=12/bnn@=粉丝牌/bl@=9/ic@=https:@S@Sexample.com@Sa.png/';
    const a = douyu.serialize(body1);
    const b = douyu.serialize(body2);
    assert.strictEqual(a.readUInt32LE(0), body1.length + 9);
    assert.strictEqual(a.length, body1.length + 13);
    assert.strictEqual(a.readUInt16LE(8), 689);
    const out = douyu.unpackPackets(Buffer.concat([a, b]));
    assert.strictEqual(out.length, 2);
    assert.strictEqual(out[0], body1);
    assert.strictEqual(douyu.unpackPackets(Buffer.from([1, 2, 3])).length, 0);
    const f = douyu.parseStt(out[1]);
    assert.strictEqual(f.type, 'chatmsg');
    assert.strictEqual(f.txt, 'hello/world@');
    assert.strictEqual(f.nn, '观众');
    assert.strictEqual(f.uid, '42');
    assert.strictEqual(f.ic, 'https://example.com/a.png');
    assert.strictEqual(douyu.parseCount('1.4万'), 14000);
    assert.strictEqual(douyu.parseCount('3796814'), 3796814);
    assert.strictEqual(douyu.parseCount(''), 0);
  });

  await test('B 站登录态：Cookie 解析 / correspondPath / 扫码轮询 / 自动续期流程', async () => {
    const headers = {
      getSetCookie: () => [
        'SESSDATA=abc%2Cdef,xyz; Path=/; Domain=.bilibili.com; HttpOnly',
        'bili_jct=csrf123; Path=/',
        'DedeUserID=10086; Path=/',
        'garbage',
      ],
    };
    const parsed = biliAuth.parseSetCookies(headers);
    assert.strictEqual(parsed.SESSDATA, 'abc%2Cdef,xyz', 'SESSDATA 值内的逗号不应被截断');
    assert.strictEqual(parsed.bili_jct, 'csrf123');
    assert.deepStrictEqual(biliAuth.cookieToMap('a=1; b=x=y'), { a: '1', b: 'x=y' });
    assert.strictEqual(
      biliAuth.cookieMapToString({ bili_jct: 'c', SESSDATA: 's', DedeUserID: '1' }),
      'SESSDATA=s; bili_jct=c; DedeUserID=1',
    );
    assert.deepStrictEqual(
      biliAuth.cookiesFromUrl('https://passport.biligame.com/x/passport-login/web/crossDomain?DedeUserID=1&SESSDATA=s2&bili_jct=c2&gourl=x'),
      { SESSDATA: 's2', bili_jct: 'c2', DedeUserID: '1' },
    );

    const p1 = biliAuth.correspondPath(1700000000000);
    const p2 = biliAuth.correspondPath(1700000000000);
    assert.ok(/^[0-9a-f]{256}$/.test(p1), 'correspondPath 应为 256 位小写 hex');
    assert.notStrictEqual(p1, p2, 'OAEP 带随机种子，每次密文不同');

    assert.strictEqual((await biliAuth.pollQr('k', mockFetch([
      ['qrcode/poll', mockResponse({ json: { code: 0, data: { code: 86101 } } })],
    ]))).state, 'waiting');
    assert.strictEqual((await biliAuth.pollQr('k', mockFetch([
      ['qrcode/poll', mockResponse({ json: { code: 0, data: { code: 86090 } } })],
    ]))).state, 'scanned');
    assert.strictEqual((await biliAuth.pollQr('k', mockFetch([
      ['qrcode/poll', mockResponse({ json: { code: 0, data: { code: 86038 } } })],
    ]))).state, 'expired');

    const qr = await biliAuth.generateQr(mockFetch([
      ['qrcode/generate', mockResponse({ json: { code: 0, data: { qrcode_key: 'qk-1', url: 'https://account.bilibili.com/scan?qrcode_key=qk-1' } } })],
    ]));
    assert.deepStrictEqual(qr, { key: 'qk-1', url: 'https://account.bilibili.com/scan?qrcode_key=qk-1' });

    const ok = await biliAuth.pollQr('qk-1', mockFetch([
      ['qrcode/poll', mockResponse({
        json: { code: 0, data: { code: 0, url: 'https://passport.biligame.com/crossDomain?SESSDATA=fromUrl&bili_jct=urlCsrf&DedeUserID=7', refresh_token: 'rt-1' } },
        cookies: ['SESSDATA=sessSet; Path=/', 'bili_jct=csrfSet; Path=/', 'DedeUserID=7; Path=/'],
      })],
      ['web-interface/nav', mockResponse({ json: { code: 0, data: { isLogin: true, mid: 7, uname: '夜航星', face: 'https://i/face.png' } } })],
    ]));
    assert.strictEqual(ok.state, 'success');
    assert.strictEqual(ok.cookie, 'SESSDATA=sessSet; bili_jct=csrfSet; DedeUserID=7', 'Set-Cookie 优先于 data.url');
    assert.strictEqual(ok.refreshToken, 'rt-1');
    assert.strictEqual(ok.profile.uname, '夜航星');

    // cookie/info：无需刷新
    const noNeed = await biliAuth.refreshIfNeeded({ cookie: 'SESSDATA=s; bili_jct=c', refreshToken: 'rt' }, mockFetch([
      ['cookie/info', mockResponse({ json: { code: 0, data: { refresh: false, timestamp: 1 } } })],
    ]));
    assert.deepStrictEqual(noNeed, { refreshed: false });
    // cookie/info：已失效
    const dead = await biliAuth.refreshIfNeeded({ cookie: 'SESSDATA=s; bili_jct=c', refreshToken: 'rt' }, mockFetch([
      ['cookie/info', mockResponse({ json: { code: -101, message: '账号未登录', data: null } })],
    ]));
    assert.deepStrictEqual(dead, { needsLogin: true });
    // 无 refresh_token 的手动 Cookie 不续期
    assert.deepStrictEqual(await biliAuth.refreshIfNeeded({ cookie: 'SESSDATA=s; bili_jct=c', refreshToken: '' }, mockFetch([])), { refreshed: false });

    // 完整续期链路
    const oldCookie = 'SESSDATA=old; bili_jct=oldCsrf; DedeUserID=7';
    const rr = await biliAuth.refreshIfNeeded({ cookie: oldCookie, refreshToken: 'rt-old' }, mockFetch([
      ['cookie/info', (url) => {
        assert.ok(url.includes('csrf=oldCsrf'));
        return mockResponse({ json: { code: 0, data: { refresh: true, timestamp: 1700000000000 } } });
      }],
      ['/correspond/1/', (url) => {
        assert.ok(/\/correspond\/1\/[0-9a-f]{256}$/.test(url));
        return mockResponse({ text: '<html><body><div id="1-name">rcsrf-9</div></body></html>' });
      }],
      ['cookie/refresh', (url, opts) => {
        assert.strictEqual(opts.method, 'POST');
        const p = new URLSearchParams(opts.body);
        assert.strictEqual(p.get('csrf'), 'oldCsrf');
        assert.strictEqual(p.get('refresh_csrf'), 'rcsrf-9');
        assert.strictEqual(p.get('source'), 'main_web');
        assert.strictEqual(p.get('refresh_token'), 'rt-old');
        return mockResponse({
          json: { code: 0, data: { refresh_token: 'rt-new' } },
          cookies: ['SESSDATA=new; Path=/', 'bili_jct=newCsrf; Path=/'],
        });
      }],
      ['confirm/refresh', (url, opts) => {
        const p = new URLSearchParams(opts.body);
        assert.strictEqual(p.get('csrf'), 'newCsrf', 'confirm 应使用新 bili_jct');
        assert.strictEqual(p.get('refresh_token'), 'rt-old', 'confirm 应使用旧 refresh_token');
        assert.ok(String(opts.headers.Cookie).includes('SESSDATA=new'));
        return mockResponse({ json: { code: 0 } });
      }],
    ]));
    assert.strictEqual(rr.refreshed, true);
    assert.strictEqual(rr.refreshToken, 'rt-new');
    assert.strictEqual(rr.cookie, 'SESSDATA=new; bili_jct=newCsrf; DedeUserID=7');
  });

  await test('AccountStore：登录态持久化、脱敏、校验续期与清理', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'danmaku-acc-'));
    const fetchImpl = async (url, opts = {}) => {
      const target = String(url);
      if (target.includes('web-interface/nav')) {
        const cookie = String((opts.headers && opts.headers.Cookie) || '');
        if (cookie.includes('valid=1')) {
          return mockResponse({ json: { code: 0, data: { isLogin: true, mid: 42, uname: '测试账号', face: 'https://i/f.png' } } });
        }
        return mockResponse({ json: { code: -101, data: { isLogin: false } } });
      }
      if (target.includes('cookie/info')) {
        return mockResponse({ json: { code: 0, data: { refresh: false, timestamp: 1 } } });
      }
      throw new Error(`未预期的请求：${target}`);
    };
    const store = new AccountStore({ dataDir: dir, fetchImpl, autoStart: false });
    const saved = store.setFromQr('bilibili', {
      cookie: 'SESSDATA=abc; bili_jct=def',
      refreshToken: 'rt',
      profile: { uid: '42', uname: '夜航星', avatar: 'https://i/a.png' },
    });
    assert.strictEqual(saved.loggedIn, true);
    assert.strictEqual(saved.uname, '夜航星');
    assert.strictEqual(saved.refreshable, true);
    assert.ok(!('cookie' in saved) && !('refreshToken' in saved), '脱敏视图不得包含凭据');
    assert.strictEqual(store.getCookie('bilibili'), 'SESSDATA=abc; bili_jct=def');
    const file = path.join(dir, 'accounts.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(raw.accounts.bilibili.refreshToken, 'rt');
    assert.strictEqual(raw.accounts.bilibili.cookie, 'SESSDATA=abc; bili_jct=def');

    // 重新加载：凭据仍在
    const store2 = new AccountStore({ dataDir: dir, fetchImpl, autoStart: false });
    assert.strictEqual(store2.getCookie('bilibili'), 'SESSDATA=abc; bili_jct=def');

    // 手动粘贴：无效 Cookie 拒绝，有效则补全资料
    await assert.rejects(() => store2.setManual('bilibili', 'SESSDATA=bad'), /无效|过期/);
    const manual = await store2.setManual('bilibili', 'valid=1; SESSDATA=ok; bili_jct=csrf');
    assert.strictEqual(manual.uname, '测试账号');
    assert.strictEqual(manual.refreshable, false);
    assert.strictEqual(manual.source, 'manual');
    assert.strictEqual(manual.status, 'valid');

    // 定时检查：有效 Cookie 保持不变
    let r = await store2.checkPlatform('bilibili', { force: true });
    assert.strictEqual(r.valid, true);
    assert.strictEqual(store2.getSafe('bilibili').status, 'valid');

    // 失效 Cookie 标记 expired
    store2.setFromQr('bilibili', { cookie: 'SESSDATA=gone; bili_jct=x', refreshToken: '', profile: {} });
    r = await store2.checkPlatform('bilibili', { force: true });
    assert.strictEqual(r.needsLogin, true);
    assert.strictEqual(store2.getSafe('bilibili').status, 'expired');

    // 非登录必需平台（抖音）只保存不校验
    const dy = await store2.setManual('douyin', 'ttwid=abc');
    assert.strictEqual(dy.status, 'saved');
    assert.strictEqual(store2.getCookie('douyin'), 'ttwid=abc');
    assert.strictEqual((await store2.checkPlatform('douyin', { force: true })).skipped, true);

    // 清除
    store2.remove('bilibili');
    assert.strictEqual(store2.getCookie('bilibili'), '');
    assert.ok(!JSON.parse(fs.readFileSync(file, 'utf8')).accounts.bilibili);
    await assert.rejects(() => store2.setManual('nope', 'x'), /不支持/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await test('AccountStore：浏览器登录保存与小红书 / 快手登录态校验', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'danmaku-acc2-'));
    let valid = true;
    const xhsStub = {
      fetchMe: async (cookie) => (valid && cookie.includes('web_session=ok')
        ? { uid: 'x1', uname: '小红薯', avatar: 'https://i/x.png' } : null),
    };
    const ksStub = async (cookie) => (valid && cookie.includes('kwfv1=ok')
      ? { uid: 'k1', uname: '老铁', avatar: 'https://i/k.png' } : null);
    const store = new AccountStore({
      dataDir: dir, autoStart: false, xhsAuthImpl: xhsStub, fetchKuaishouMeImpl: ksStub,
    });

    // 浏览器登录保存：脱敏、持久化、来源为 browser
    const b = store.setFromBrowser('xiaohongshu', {
      cookie: 'a1=a; web_session=ok',
      profile: { uid: 'x1', uname: '小红薯', avatar: 'https://i/x.png' },
    });
    assert.strictEqual(b.loggedIn, true);
    assert.strictEqual(b.source, 'browser');
    assert.strictEqual(b.status, 'valid');
    assert.ok(!('cookie' in b) && !('refreshToken' in b), '脱敏视图不得包含凭据');
    const savedFile = JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8'));
    assert.strictEqual(savedFile.accounts.xiaohongshu.cookie, 'a1=a; web_session=ok');
    assert.strictEqual(savedFile.accounts.xiaohongshu.source, 'browser');

    // 校验：有效 → valid；失效 → expired
    let r = await store.checkPlatform('xiaohongshu', { force: true });
    assert.strictEqual(r.valid, true);
    assert.strictEqual(store.getSafe('xiaohongshu').status, 'valid');
    valid = false;
    r = await store.checkPlatform('xiaohongshu', { force: true });
    assert.strictEqual(r.needsLogin, true);
    assert.strictEqual(store.getSafe('xiaohongshu').status, 'expired');

    // 手动粘贴：无效报错，有效补全资料
    valid = true;
    await assert.rejects(() => store.setManual('xiaohongshu', 'a1=a; web_session=bad'), /无效或已过期/);
    const ksManual = await store.setManual('kuaishou', 'kwfv1=ok; kuaishou.server.web_st=st');
    assert.strictEqual(ksManual.uname, '老铁');
    assert.strictEqual(ksManual.status, 'valid');
    assert.strictEqual(ksManual.source, 'manual');
    r = await store.checkPlatform('kuaishou', { force: true });
    assert.strictEqual(r.valid, true);
    valid = false;
    r = await store.checkPlatform('kuaishou', { force: true });
    assert.strictEqual(r.needsLogin, true);

    // 浏览器重新登录缺少资料时沿用旧的昵称/头像
    const again = store.setFromBrowser('kuaishou', { cookie: 'kwfv1=ok; kuaishou.server.web_st=st2', profile: {} });
    assert.strictEqual(again.uname, '老铁');
    assert.strictEqual(again.source, 'browser');
    assert.strictEqual(store.getCookie('kuaishou'), 'kwfv1=ok; kuaishou.server.web_st=st2');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await test('小红书签名：a1 / webId / x-s / x-s-common 头', () => {
    const CUSTOM_ALPHA = 'ZmserbBoHQtNP+wOcza/LpngG8yJq42KWYj0DSfdikx3VT16IlUAFM97hECvuRX5';
    const STD_ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const decodeCustom = (s) => {
      let std = '';
      for (const ch of s) {
        if (ch === '=') { std += '='; continue; }
        const i = CUSTOM_ALPHA.indexOf(ch);
        std += i >= 0 ? STD_ALPHA[i] : ch;
      }
      return Buffer.from(std, 'base64').toString('utf8');
    };

    const a1 = xhsSign.generateA1(1700000000000);
    assert.strictEqual(a1.length, 52);
    assert.ok(/^[0-9a-f]{11}/.test(a1), 'a1 以十六进制毫秒时间戳开头');
    assert.strictEqual(xhsSign.generateWebId(a1), require('crypto').createHash('md5').update(a1).digest('hex'));
    const crc = xhsSign.crc32JS(Buffer.from('123456789'));
    assert.ok(Number.isInteger(crc) && Math.abs(crc) <= 0x80000000, 'crc32JS 应返回 32 位整数');
    assert.strictEqual(crc, xhsSign.crc32JS(Buffer.from('123456789')), 'crc32JS 应对相同输入稳定');

    // 参与签名的原文：GET 参数按 key 排序且逗号不转义；POST 直接拼 body
    assert.strictEqual(xhsSign.buildContentString('GET', '/api/x', { b: '2', a: '1', c: ',' }), '/api/x?a=1&b=2&c=,');
    assert.strictEqual(xhsSign.buildContentString('GET', '/api/x', null), '/api/x');
    assert.strictEqual(xhsSign.buildContentString('POST', '/api/x', '{"a":1}'), '/api/x{"a":1}');
    assert.strictEqual(xhsSign.buildContentString('POST', '/api/x', { a: 1 }), '/api/x{"a":1}');
    assert.strictEqual(xhsSign.buildContentString('POST', '/api/x', null), '/api/x{}');

    // x-s：XYS_ 前缀 + 自定义 base64（JSON）
    const xs = xhsSign.signXS('GET', '/api/sns/web/v1/user/me', a1, null, 1700000000);
    assert.ok(xs.startsWith('XYS_'));
    const sig = JSON.parse(decodeCustom(xs.slice(4)));
    assert.strictEqual(sig.x0, '4.3.5');
    assert.strictEqual(sig.x1, 'xhs-pc-web');
    assert.strictEqual(sig.x2, 'Windows');
    assert.ok(sig.x3.startsWith('mns0301_') && sig.x3.length > 20);
    assert.strictEqual(sig.x4, 'object');
    const xsPost = xhsSign.signXS('POST', '/api/sns/web/v1/login/activate', a1, '{"client_public_key_base64":"x"}', 1700000000);
    assert.ok(xsPost.startsWith('XYS_'));
    assert.throws(() => xhsSign.signHeaders('GET', '/api/x', {}, null), /缺少 a1/);

    // 完整头
    const headers = xhsSign.signHeaders('GET', '/api/sns/web/v1/user/me', { a1 }, null, 1700000000123);
    assert.strictEqual(headers['x-t'], '1700000000123');
    assert.strictEqual(headers['x-mns'], 'unload');
    assert.ok(/^[0-9a-f]{16}$/.test(headers['x-b3-traceid']));
    assert.ok(headers['x-xray-traceid'].length >= 32);
    assert.ok(headers['x-s'].startsWith('XYS_'));
    const common = JSON.parse(decodeCustom(headers['x-s-common']));
    assert.strictEqual(common.s0, 5);
    assert.strictEqual(common.x3, 'xhs-pc-web');
    assert.strictEqual(common.x5, a1);
    assert.ok(typeof common.x8 === 'string' && common.x8.length > 0, '应包含加密指纹 b1');
    assert.ok(Number.isInteger(common.x9), 'x9 应为 b1 的 crc32');
  });

  await test('小红书会话：游客激活 / 令牌 / Cookie 会话 / 用户信息', async () => {
    const jr = (json, extra = {}) => mockResponse({ json, text: JSON.stringify(json), ...extra });
    const routes = [
      ['login/activate', (url, opts) => {
        assert.strictEqual(opts.method, 'POST');
        const body = JSON.parse(opts.body);
        assert.strictEqual(typeof body.client_public_key_base64, 'string');
        assert.strictEqual(Buffer.from(body.client_public_key_base64, 'base64').length, 32);
        assert.ok(opts.headers['x-s'].startsWith('XYS_'));
        assert.ok(String(opts.headers.Cookie).includes('a1='));
        return jr({ code: 0, success: true, data: { user_id: 'guest-1', session: 'sess-1' } }, {
          cookies: ['web_session=sess-1; Path=/'],
        });
      }],
      ['celestial/lt', (url, opts) => {
        assert.strictEqual(opts.method, 'GET');
        assert.ok(opts.headers.c_device_id, '请求令牌需带 c_device_id');
        assert.ok(opts.headers['x-s-common'], '请求令牌需带 x-s-common');
        return jr({ code: 0, success: true, data: { a_lt: 'lt-1', r_lt: 'rlt-1', expired_time: 7200 } });
      }],
      ['user/me', (url, opts) => {
        if (String(opts.headers.Cookie).includes('web_session=ok')) {
          return jr({ code: 0, success: true, data: { userInfo: { userId: 'u9', nickname: '小红薯', images: 'https://i/a.png' } } });
        }
        return jr({ code: -100, success: false, msg: '未登录' });
      }],
    ];
    const fetchImpl = mockFetch(routes);
    const sess = await xhsAuth.createGuestSession({ fetchImpl, now: 1700000000000 });
    assert.strictEqual(sess.webSession, 'sess-1');
    assert.strictEqual(sess.userId, 'guest-1');
    assert.strictEqual(sess.aLt, 'lt-1');
    assert.strictEqual(sess.a1.length, 52);
    assert.strictEqual(sess.cookies.web_session, 'sess-1');
    assert.strictEqual(sess.expiredAt, 1700000000000 + (7200 * 1000) / 2, '令牌按半寿期缓存');

    // 游客激活被风控/拒绝：错误信息透传 code
    let err = null;
    try {
      await xhsAuth.createGuestSession({
        fetchImpl: mockFetch([['login/activate', () => {
          const body = { code: -1, success: false, msg: 'error' };
          return mockResponse({ json: body, text: JSON.stringify(body) });
        }]]),
      });
    } catch (e) { err = e; }
    assert.ok(err && /激活失败：error/.test(err.message));
    assert.strictEqual(err.code, -1);

    // 用 Cookie 构建会话：缺 web_session 直接致命错误
    await assert.rejects(() => xhsAuth.sessionFromCookie('a1=abc', { fetchImpl }), /缺少 web_session/);
    const fromCookie = await xhsAuth.sessionFromCookie('a1=abc; web_session=ok; user_id=7', { fetchImpl });
    assert.strictEqual(fromCookie.aLt, 'lt-1');
    assert.strictEqual(fromCookie.webId, xhsSign.generateWebId('abc'));
    assert.strictEqual(fromCookie.userId, '7');

    // 令牌接口未登录 → needsLogin
    err = null;
    try {
      await xhsAuth.sessionFromCookie('a1=abc; web_session=ok', {
        fetchImpl: mockFetch([['celestial/lt', () => {
          const body = { code: -101, success: false, msg: '未登录' };
          return mockResponse({ json: body, text: JSON.stringify(body) });
        }]]),
      });
    } catch (e) { err = e; }
    assert.ok(err && err.needsLogin === true);

    // 用户信息
    assert.strictEqual(await xhsAuth.fetchMe('a1=abc', { fetchImpl }), null, '缺 web_session 不请求');
    assert.deepStrictEqual(
      await xhsAuth.fetchMe('a1=abc; web_session=ok', { fetchImpl }),
      { uid: 'u9', uname: '小红薯', avatar: 'https://i/a.png' },
    );
    assert.strictEqual(await xhsAuth.fetchMe('a1=abc; web_session=bad', { fetchImpl }), null);
  });

  await test('小红书连接器：房间号 / RWP 帧 / 事件映射 / 推送帧解析', () => {
    assert.strictEqual(xhs.parseXhsRoomId('https://www.xiaohongshu.com/livestream/621234567890?x=1'), '621234567890');
    assert.strictEqual(xhs.parseXhsRoomId('621234567890'), '621234567890');
    assert.strictEqual(xhs.parseXhsRoomId('bad'), '');

    const auth = xhs.buildAuthFrame('m1', { aLt: 'lt', uid: 'u9', deviceId: 'dev-1', fingerprint: 'fp-1' });
    assert.strictEqual(auth.t, 2);
    assert.strictEqual(auth.b.d.s, 0);
    assert.strictEqual(auth.b.d.b.authInfo.sid, 'lt');
    assert.strictEqual(auth.b.d.b.appId, 'xhs-pc');
    assert.strictEqual(auth.b.d.b.bizInfos[0].bizName, 'push');
    assert.strictEqual(auth.b.d.b.deviceInfo.deviceId, 'dev-1');
    assert.ok(auth.b.d.b.deviceInfo.userAgent.includes('Chrome'));

    const reg = xhs.buildRegisterFrame('m2');
    assert.strictEqual(reg.b.d.s, 1);
    assert.strictEqual(reg.b.d.b.register, true);
    const join = xhs.buildJoinFrame('m3', '621234');
    assert.strictEqual(join.b.d.s, 8);
    assert.deepStrictEqual(join.b.d.b.info, { bizName: 'room', roomId: '621234', roomType: 'LIVE' });
    const hb = xhs.buildHeartbeatFrame('m4', '621234', 'u9');
    assert.strictEqual(hb.t, 3);
    assert.strictEqual(hb.b.d.c, 'liveHeartBeat');
    const hbBody = JSON.parse(Buffer.from(hb.b.d.b, 'base64').toString('utf8'));
    assert.strictEqual(hbBody.roomId, '621234');
    assert.strictEqual(hbBody.roomType, 'LIVE');
    assert.strictEqual(JSON.parse(hbBody.customData).type, 'viewer_heart');
    const ping = xhs.buildPingFrame('m5');
    assert.strictEqual(ping.b.d.s, 6);
    assert.strictEqual(JSON.stringify(ping.b.d.b), '{}');

    // ack
    assert.deepStrictEqual(xhs.ackInfo({ b: { a: { c: 0, m: 'success' } } }), { code: 0, msg: 'success' });
    assert.strictEqual(xhs.ackInfo({ b: { a: {} } }).code, -1);
    assert.strictEqual(xhs.ackInfo({}), null);

    // customData 映射
    const dm = xhs.mapCustomData({ type: 'text', desc: '你好呀', profile: { nickname: '阿薯', user_id: 'u1', avatar: 'https://i/a.png' } });
    assert.strictEqual(dm.length, 1);
    assert.deepStrictEqual(dm[0], { type: 'danmaku', user: { id: 'u1', name: '阿薯', avatar: 'https://i/a.png' }, content: '你好呀' });
    assert.strictEqual(xhs.mapCustomData({ type: 'audience_join_v2', profile: { nickname: '路人' } })[0].type, 'enter');
    assert.strictEqual(xhs.mapCustomData({ type: 'fansgroup_join_room_effect', user_info: { nickname: '团粉' } })[0].type, 'enter');
    const like = xhs.mapCustomData({ type: 'praise', profile: { nickname: '点赞人' }, praise_info: { count: 3 } })[0];
    assert.strictEqual(like.type, 'like');
    assert.strictEqual(like.count, 3);
    assert.strictEqual(xhs.mapCustomData({ type: 'combo_praise', profile: { user_id: 'u2' }, praise_info: { count: 5 } })[0].user.name, 'u2');
    const gift = xhs.mapCustomData({
      type: 'gift_dock_and_effect',
      send_user_info: { id: 'u3', nick_name: '送礼人' },
      base_gift_info: { name: '薯条', coins: 100 },
      count: 2,
    })[0];
    assert.strictEqual(gift.type, 'gift');
    assert.strictEqual(gift.user.name, '送礼人');
    assert.deepStrictEqual(gift.gift, { name: '薯条', count: 2, unit: 10 });
    assert.strictEqual(xhs.mapCustomData({ type: 'follow_emcee', profile: { nickname: '新粉' } })[0].type, 'follow');
    assert.strictEqual(xhs.mapCustomData({ type: 'share_guide', profile: { nickname: '分享人' } })[0].type, 'share');
    assert.deepStrictEqual(xhs.mapCustomData({ type: 'viewer_heart', profile: {} }), [], '心跳应被忽略');
    assert.deepStrictEqual(xhs.mapCustomData({ type: 'text', desc: '' }), [], '空弹幕应忽略');

    // t=4 推送帧 → 事件
    const roomMsg = {
      command: 1,
      msgId: 'msg-1',
      roomId: '621234',
      roomType: 'LIVE',
      customData: JSON.stringify({ type: 'text', desc: '弹幕内容', profile: { nickname: '观众甲', user_id: 'u7' } }),
    };
    const frame = {
      t: 4,
      b: { d: { b: [{ d: Buffer.from(JSON.stringify(roomMsg), 'utf8').toString('base64'), m: 'item-1' }] } },
    };
    assert.strictEqual(xhs.parsePushFrame(frame).length, 1);
    const events = xhs.parsePushFrameToEvents(frame);
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].type, 'danmaku');
    assert.strictEqual(events[0].content, '弹幕内容');
    assert.strictEqual(events[0].user.name, '观众甲');
    assert.strictEqual(events[0]._msgId, 'item-1');
    assert.strictEqual(xhs.decodeItem('not-base64-json'), null);
  });

  await test('快手连接器：房间状态解析 / 评论流 / protobuf 往返', () => {
    assert.strictEqual(ks.parseKuaishouRoomId('3x7cff8hm8b9uwi'), '3x7cff8hm8b9uwi');
    assert.strictEqual(ks.parseKuaishouRoomId('https://live.kuaishou.com/u/3x7cff8hm8b9uwi?x=1'), '3x7cff8hm8b9uwi');
    assert.strictEqual(ks.parseKuaishouRoomId(''), '');

    assert.strictEqual(ks.parseCount('2.9w'), 29000);
    assert.strictEqual(ks.parseCount('1.2万'), 12000);
    assert.strictEqual(ks.parseCount('1.5亿'), 150000000);
    assert.strictEqual(ks.parseCount('1.2k'), 1200);
    assert.strictEqual(ks.parseCount(1234), 1234);
    assert.strictEqual(ks.parseCount(''), null);

    // 页面内嵌状态（含 undefined）→ 房间信息
    const html = `<html><script>window.__INITIAL_STATE__={"liveroom":{"token":"tok-1","websocketUrls":["wss://ws.example/a"],"watchingCount":"2.9w","playList":[{"isLiving":true,"liveStream":{"id":"ls-1","caption":"夜聊电台"},"author":{"id":"au-1","name":"主播甲","avatar":"https://i/av.png"}}]}};</script></html>`;
    const state = ks.extractInitialState(html);
    const info = ks.parseRoomInfo(state);
    assert.strictEqual(info.living, true);
    assert.strictEqual(info.liveStreamId, 'ls-1');
    assert.strictEqual(info.title, '夜聊电台');
    assert.strictEqual(info.authorName, '主播甲');
    assert.strictEqual(info.avatar, 'https://i/av.png');
    assert.strictEqual(info.token, 'tok-1');
    assert.deepStrictEqual(Array.from(info.wsUrls), ['wss://ws.example/a']);
    assert.strictEqual(info.online, 29000);

    const undefState = ks.extractInitialState('x=1;window.__INITIAL_STATE__={"liveroom":{"token":undefined,"websocketUrls":undefined,"playList":[{"isLiving":true,"liveStream":{"id":"ls-2"},"author":{"name":"乙"}}]}};window.__X__={}');
    assert.ok(undefState && undefState.liveroom);
    const info2 = ks.parseRoomInfo(undefState);
    assert.strictEqual(info2.living, true);
    assert.strictEqual(info2.liveStreamId, 'ls-2');
    assert.strictEqual(info2.token, '');
    assert.strictEqual(info2.wsUrls.length, 0);
    assert.strictEqual(ks.parseRoomInfo({ liveroom: { playList: [{ isLiving: false, liveStream: {}, errorType: { title: '未开播' } }] } }).living, false);
    assert.strictEqual(ks.extractInitialState('<html></html>'), null);

    // 评论流：响应是「JSON 字符串里再包一层 JSON」
    const inner = JSON.stringify({
      result: 1,
      cursor: 'c1',
      pullCycleSeconds: 4,
      currentWatchingCount: '2.9w',
      liveStreamFeeds: [{
        type: 'comment',
        content: '老铁来了',
        time: 1700000000123,
        author: { userId: 123, userName: '老铁甲', headurl: 'https://i/h.png' },
        id: 'f1',
      }, { type: 'like', content: '点赞' }],
    });
    const payload = ks.parseFeedPayload(JSON.stringify(inner));
    assert.strictEqual(payload.result, 1);
    assert.strictEqual(payload.cursor, 'c1');
    assert.strictEqual(payload.pullCycleSeconds, 4);
    assert.strictEqual(payload.watching, 29000);
    assert.strictEqual(payload.feeds.length, 2);
    const feedEv = ks.mapFeedItem(payload.feeds[0]);
    assert.deepStrictEqual(feedEv, {
      type: 'danmaku', content: '老铁来了', ts: 1700000000123,
      user: { id: '123', name: '老铁甲', avatar: 'https://i/h.png' }, id: 'ks:f1',
    });
    assert.strictEqual(ks.mapFeedItem(payload.feeds[1]), null);

    // protobuf：进房 / 心跳
    const enter = ks.buildEnterRoom({ token: 'tk', liveStreamId: 'ls-1', pageId: 'pid-1' });
    const sm = ks.parseSocketMessage(enter);
    assert.strictEqual(sm.payloadType, 200);
    assert.strictEqual(sm.compressionType, 1);
    const fields = {};
    eachField(sm.payload, (f, w, r) => { fields[f] = f === 3 ? r.readInt() : r.readString(); });
    assert.deepStrictEqual(fields, { 1: 'tk', 2: 'ls-1', 3: 0, 7: 'pid-1' });
    const hbMsg = ks.parseSocketMessage(ks.buildHeartbeat(1700000000000));
    assert.strictEqual(hbMsg.payloadType, 1);
    let hbTs = 0;
    eachField(hbMsg.payload, (f, w, r) => { if (f === 1) hbTs = r.readInt(); });
    assert.strictEqual(hbTs, 1700000000000);

    // protobuf：SCWebFeedPush 解析
    const wUser = new ProtoWriter();
    wUser.stringField(1, 'u1');
    wUser.stringField(2, '老铁乙');
    wUser.stringField(3, 'https://i/u.png');
    const userBytes = wUser.toBuffer();
    const wCmt = new ProtoWriter();
    wCmt.stringField(1, 'c1'); wCmt.bytesField(2, userBytes); wCmt.stringField(3, '666');
    const wLike = new ProtoWriter();
    wLike.stringField(1, 'l1'); wLike.bytesField(2, userBytes);
    const wGift = new ProtoWriter();
    wGift.stringField(1, 'g1'); wGift.bytesField(2, userBytes); wGift.varintField(4, 7); wGift.varintField(7, 2); wGift.varintField(8, 5);
    const wNotice = new ProtoWriter();
    wNotice.stringField(1, 'n1'); wNotice.bytesField(2, userBytes); wNotice.stringField(4, '欢迎来到直播间');
    const wShare = new ProtoWriter();
    wShare.stringField(1, 's1'); wShare.bytesField(2, userBytes);
    const wOuter = new ProtoWriter();
    wOuter.stringField(1, '1.2w');
    wOuter.bytesField(5, wCmt.toBuffer());
    wOuter.bytesField(8, wLike.toBuffer());
    wOuter.bytesField(9, wGift.toBuffer());
    wOuter.bytesField(11, wNotice.toBuffer());
    wOuter.bytesField(12, wShare.toBuffer());
    const push = ks.parseFeedPush(wOuter.toBuffer());
    assert.strictEqual(push.watching, '1.2w');
    assert.strictEqual(push.comments.length, 1);
    assert.strictEqual(push.comments[0].content, '666');
    assert.strictEqual(push.comments[0].user.name, '老铁乙');
    assert.strictEqual(push.comments[0].user.id, 'u1');
    assert.strictEqual(push.likes.length, 1);
    assert.strictEqual(push.likes[0].user.avatar, 'https://i/u.png');
    assert.strictEqual(push.gifts[0].giftId, 7);
    assert.strictEqual(push.gifts[0].batchSize, 2);
    assert.strictEqual(push.gifts[0].comboCount, 5);
    assert.strictEqual(push.notices[0].content, '欢迎来到直播间');
    assert.strictEqual(push.shares.length, 1);
    assert.ok(ks.genPageId().length > 16);
  });

  await test('视频号连接器：live/msg 响应解析（弹幕 / 进场 / 礼物 / 点赞）', () => {
    const b64 = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
    const json = {
      data: {
        totalOnline: 321,
        msgList: [
          { type: 1, nickname: '观众甲', content: '视频号弹幕', username: 'wx-a', clientMsgId: 'm1' },
          { type: 10005, nickname: '路人乙', username: 'wx-b' },
          { type: 1, nickname: '', content: '   ', username: 'wx-c' },
        ],
        appMsgList: [
          {
            msgType: 20009, clientMsgId: 'g1',
            fromUserContact: { contact: { nickname: '送礼人', username: 'wx-d' } },
            payload: b64({ reward_product_id: '1001', reward_product_name: '小心心', reward_product_count: 1, reward_amount_in_wecoin: 10 }),
          },
          {
            msgType: 20013,
            fromUserContact: { contact: { nickname: '连击人' } },
            payload: b64({ reward_product_id: '1002', combo_product_count: 5, reward_amount_in_wecoin: 50 }),
          },
          { msgType: 20006, fromUserContact: { contact: { nickname: '点赞人' } }, payload: '' },
        ],
      },
    };
    const { events } = wx.parseLiveMsgResponse(json);
    assert.strictEqual(events.length, 5);
    assert.strictEqual(events[0].type, 'danmaku');
    assert.strictEqual(events[0].content, '视频号弹幕');
    assert.strictEqual(events[0].user.name, '观众甲');
    assert.strictEqual(events[0].id, 'wx:m1');
    assert.strictEqual(events[1].type, 'enter');
    assert.strictEqual(events[1].user.name, '路人乙');
    assert.strictEqual(events[2].type, 'gift');
    assert.strictEqual(events[2].user.name, '送礼人');
    assert.strictEqual(events[2].gift.name, '小心心');
    assert.strictEqual(events[2].gift.count, 1);
    assert.strictEqual(events[2].gift.unit, 1, '10 微信豆 = 1 元');
    assert.strictEqual(events[3].gift.name, '微信豆礼物#1002');
    assert.strictEqual(events[3].gift.count, 5);
    assert.strictEqual(events[3].gift.unit, 1, '50 微信豆 / 5 个 = 1 元/个');
    assert.strictEqual(events[4].type, 'like');
    assert.strictEqual(events[4].user.name, '点赞人');
    assert.deepStrictEqual(wx.b64Json('!!!'), {});
    assert.deepStrictEqual(wx.parseLiveMsgResponse({}), { events: [], rawCount: 0 });
    assert.ok(wx.LIVE_PAGE.includes('channels.weixin.qq.com'));
  });

  await test('BrowserLoginManager：陪看式登录（Cookie 检测 / 取消 / 超时 / 无浏览器）', async () => {
    const opened = [];
    const closeCalls = [];
    let cookies = [{ name: 'a1', value: 'x', domain: '.douyin.com' }];
    const pageUrl = 'https://www.douyin.com/';
    const fakeClient = {
      closed: false,
      evaluate: async () => pageUrl,
      send: async (method) => (method === 'Network.getAllCookies' ? { cookies } : {}),
    };
    const openBrowserImpl = async (opts) => {
      opened.push(opts);
      return {
        client: fakeClient,
        close: async () => { closeCalls.push(opts.profileDir); fakeClient.closed = true; },
      };
    };
    const results = [];
    const makeMgr = (extra = {}) => new BrowserLoginManager(Object.assign({
      dataDir: path.join(os.tmpdir(), 'danmaku-bl'),
      log: () => {},
      pollIntervalMs: 15,
      timeoutMs: 400,
      openBrowserImpl,
      findBrowserImpl: () => 'C:/fake/chrome.exe',
      onSuccess: async (platform, res) => { results.push({ platform, res }); },
    }, extra));

    const mgr = makeMgr();
    assert.strictEqual(mgr.status('douyin').status, 'idle');
    const st = await mgr.start('douyin');
    assert.strictEqual(st.status, 'waiting');
    assert.ok(opened[0].url.includes('douyin.com'));
    assert.ok(opened[0].profileDir.endsWith(path.join('browser-profiles', 'douyin')));
    assert.strictEqual(opened[0].headless, false, '陪看登录应使用有头浏览器');

    // 非登录必需 Cookie：保持等待
    cookies = [{ name: 'ttwid', value: 't', domain: '.douyin.com' }];
    await sleep(70);
    assert.strictEqual(mgr.status('douyin').status, 'waiting');

    // 出现登录凭据：成功 → 回调 onSuccess → 关闭浏览器
    cookies = [
      { name: 'ttwid', value: 't', domain: '.douyin.com' },
      { name: 'sessionid', value: 'sid-1', domain: '.douyin.com' },
    ];
    await sleep(150);
    assert.strictEqual(mgr.status('douyin').status, 'success');
    assert.strictEqual(results.length, 1);
    assert.strictEqual(results[0].platform, 'douyin');
    assert.ok(results[0].res.cookie.includes('sessionid=sid-1'));
    assert.strictEqual(closeCalls.length, 1);

    // 取消
    fakeClient.closed = false;
    cookies = [];
    const st2 = await mgr.start('douyin');
    assert.strictEqual(st2.status, 'waiting');
    const cancelled = await mgr.cancel('douyin');
    assert.strictEqual(cancelled.status, 'cancelled');
    assert.ok(mgr.statuses().douyin && mgr.statuses().douyin.status === 'cancelled');

    // 不支持的平台
    await assert.rejects(() => mgr.start('huya'), /不支持浏览器登录/);

    // 超时
    fakeClient.closed = false;
    const mgr2 = makeMgr({ timeoutMs: 70 });
    await mgr2.start('douyin');
    await sleep(200);
    assert.strictEqual(mgr2.status('douyin').status, 'error');
    assert.ok(/超时/.test(mgr2.status('douyin').message));

    // 没有浏览器
    const mgr3 = makeMgr({ findBrowserImpl: () => null });
    await assert.rejects(() => mgr3.start('douyin'), /未找到本机 Chrome/);
  });

  await test('APP 桥接：DevTools 探测 / 目标解析 / Cookie 过滤 / 安装路径 / 登录态提取', async () => {
    // 目标解析：过滤 service worker 与无调试地址的条目
    const targets = appBridge.parseTargets([
      { id: 'a', type: 'page', title: '直播伴侣', url: 'https://www.douyin.com/', webSocketDebuggerUrl: 'ws://127.0.0.1:9334/devtools/page/a' },
      { id: 'b', type: 'service_worker', title: 'sw', url: 'https://www.douyin.com/sw.js', webSocketDebuggerUrl: 'ws://127.0.0.1:9334/devtools/page/b' },
      { id: 'c', type: 'page', title: 'no-ws', url: 'https://www.douyin.com/' },
    ]);
    assert.strictEqual(targets.length, 1);
    assert.strictEqual(targets[0].id, 'a');

    // 探测 /json/version + /json/list
    const fakeFetch = async (url) => {
      if (String(url).endsWith('/json/version')) {
        return { ok: true, json: async () => ({ Browser: 'Chrome/105', 'User-Agent': 'UA', webSocketDebuggerUrl: 'ws://127.0.0.1:9334/devtools/browser/1' }) };
      }
      if (String(url).endsWith('/json/list')) {
        return { ok: true, json: async () => [{ id: 'p1', type: 'page', title: '抖音直播伴侣', url: 'https://www.douyin.com/', webSocketDebuggerUrl: 'ws://127.0.0.1:9334/devtools/page/p1' }] };
      }
      throw new Error(`未预期请求：${url}`);
    };
    const info = await appBridge.probeDevTools(9334, { fetchImpl: fakeFetch });
    assert.strictEqual(info.browser, 'Chrome/105');
    assert.strictEqual(info.targets.length, 1);
    assert.strictEqual(info.targets[0].title, '抖音直播伴侣');
    assert.strictEqual(await appBridge.probeDevTools(9334, { fetchImpl: async () => { throw new Error('ECONNREFUSED'); } }), null);
    assert.strictEqual(await appBridge.probeDevTools(0), null);

    // Cookie 按域名过滤、同名去重
    const picked = appBridge.buildCookieHeader([
      { name: 'SESSDATA', value: 's1', domain: '.bilibili.com' },
      { name: 'buvid3', value: 'b1', domain: 'bilibili.com' },
      { name: 'DedeUserID', value: '9', domain: '.bilibili.com' },
      { name: 'SESSDATA', value: 'dup', domain: '.bilibili.com' },
      { name: 'a1', value: 'x', domain: '.xiaohongshu.com' },
    ], ['bilibili.com']);
    assert.strictEqual(picked.header, 'SESSDATA=s1; buvid3=b1; DedeUserID=9');
    assert.strictEqual(picked.cookies.length, 3);

    // 安装路径候选：环境变量优先，其次常见目录
    const cands = appBridge.appExeCandidates('bilibili', {
      env: { ProgramFiles: 'C:/Program Files', LOCALAPPDATA: 'C:/Users/u/AppData/Local', DANMAKU_LIVEHIME_EXE: 'E:/livehime/livehime.exe' },
      platformName: 'win32',
    });
    assert.strictEqual(cands[0], 'E:/livehime/livehime.exe');
    assert.ok(cands.some((p) => p.replace(/\\/g, '/').endsWith('AppData/Local/bililive/livehime/livehime.exe')));
    if (process.platform === 'win32') {
      // Program Files 候选来自枚举本机存在的盘符，只在 Windows 上断言
      assert.ok(cands.some((p) => p.replace(/\\/g, '/').endsWith('Program Files/bililive/livehime/livehime.exe')));
    }
    // 版本子目录中查找（直播姬新版布局）
    const found = appBridge.findAppExe('bilibili', {
      env: { DANMAKU_LIVEHIME_EXE: 'X:/none/livehime.exe' },
      platformName: 'win32',
      existsSync: (p) => p.replace(/\\/g, '/') === 'X:/none/5.15.0.7025/livehime.exe',
      readdirSync: () => [
        { isDirectory: () => true, name: '4.64.0.6430' },
        { isDirectory: () => true, name: '5.15.0.7025' },
      ],
    });
    assert.strictEqual(found.replace(/\\/g, '/'), 'X:/none/5.15.0.7025/livehime.exe');

    // ensureAppDebugPort：不允许启动时直接报未找到
    const noPort = async () => null;
    let err = null;
    try {
      await appBridge.ensureAppDebugPort('douyin', { port: 9334, exe: 'C:/fake/StreamingTool.exe', launch: false, probeImpl: noPort });
    } catch (e) { err = e; }
    assert.ok(err && err.code === 'APP_NOT_FOUND' && err.status === 400 && /直播伴侣/.test(err.message));
    // 自动带调试端口拉起（注入 launchImpl / waitImpl，不真正启动进程）
    const launches = [];
    const ensured = await appBridge.ensureAppDebugPort('douyin', {
      port: 9334,
      exe: 'C:/fake/StreamingTool.exe',
      launch: true,
      probeImpl: noPort,
      launchImpl: (exe, opts) => { launches.push({ exe, opts }); return { pid: 1 }; },
      waitImpl: async () => ({ port: 9334, browser: 'Chrome/120', targets: [] }),
    });
    assert.strictEqual(ensured.launched, true);
    assert.strictEqual(launches.length, 1);
    assert.strictEqual(launches[0].opts.port, 9334);
    // 启动后端口仍未就绪 → APP_PORT_TIMEOUT
    let timeoutErr = null;
    try {
      await appBridge.ensureAppDebugPort('douyin', {
        port: 9334, exe: 'C:/fake/StreamingTool.exe', launch: true,
        probeImpl: noPort, launchImpl: () => ({}), waitImpl: async () => null, timeoutMs: 10,
      });
    } catch (e) { timeoutErr = e; }
    assert.ok(timeoutErr && timeoutErr.code === 'APP_PORT_TIMEOUT' && timeoutErr.status === 504);

    // AppSession：二进制帧按 base64 解码，文本帧按 utf8
    const listeners = {};
    const sent = [];
    const fakeClient = {
      connect: async () => fakeClient,
      send: async (method) => { sent.push(method); return { cookies: [] }; },
      on: (ev, fn) => { listeners[ev] = fn; },
      close: () => {},
    };
    const session = new appBridge.AppSession({ port: 9334, clientFactory: () => fakeClient, refreshMs: 60000, fetchImpl: fakeFetch });
    const frames = [];
    session.on('frame', (f) => frames.push(f));
    await session.start();
    assert.ok(sent.includes('Network.enable'), '应开启 Network 域');
    listeners['Network.webSocketCreated']({ requestId: 'rq1', url: 'wss://webcast/im/push/v2' });
    listeners['Network.webSocketFrameReceived']({ requestId: 'rq1', response: { opcode: 2, payloadData: Buffer.from('hello-bin').toString('base64') } });
    listeners['Network.webSocketFrameReceived']({ requestId: 'rq1', response: { opcode: 1, payloadData: 'hello-text' } });
    assert.strictEqual(frames.length, 2);
    assert.strictEqual(frames[0].url, 'wss://webcast/im/push/v2');
    assert.strictEqual(frames[0].data.toString(), 'hello-bin');
    assert.strictEqual(frames[1].data.toString(), 'hello-text');
    session.stop();

    // extractAppCookies：正常提取 / 未登录（缺 SESSDATA）
    const fakeSession = (cookies) => ({ start: async () => {}, get targetCount() { return 1; }, getAllCookies: async () => cookies, stop: () => {} });
    const ext = await appBridge.extractAppCookies('douyin', {
      port: 9334,
      fetchImpl: fakeFetch,
      sessionFactory: () => fakeSession([
        { name: 'sessionid', value: 'sid-1', domain: '.douyin.com' },
        { name: 'other', value: 'x', domain: '.example.com' },
      ]),
    });
    assert.strictEqual(ext.cookie, 'sessionid=sid-1');
    assert.strictEqual(ext.launched, false);
    let notLogged = null;
    try {
      await appBridge.extractAppCookies('bilibili', {
        port: 9333,
        fetchImpl: fakeFetch,
        sessionFactory: () => fakeSession([{ name: 'buvid3', value: 'b', domain: '.bilibili.com' }]),
      });
    } catch (e) { notLogged = e; }
    assert.ok(notLogged && notLogged.code === 'APP_NOT_LOGGED_IN' && notLogged.status === 400 && /未登录/.test(notLogged.message));
  });

  await test('APP 旁听：帧解码复用抖音/快手/B站解码器并映射事件', () => {
    const events = [];
    const metas = [];
    const mk = (platform) => {
      const c = new AppConnector({ platform, roomId: 'r1', mode: 'app', options: {} }, { log: () => {} });
      c.emitEvent = (e) => events.push(e);
      c.emitMeta = (m) => metas.push(m);
      return c;
    };
    // 抖音：弹幕 + 礼物（复用 DouyinConnector._handleMessage）
    const dc = mk('douyin');
    const r1 = decodeAppFrame('douyin', buildDouyinPushFrame('WebcastChatMessage', '来自直播伴侣的弹幕'), dc._handlers());
    assert.deepStrictEqual(r1, { recognized: true, count: 1 });
    const r2 = decodeAppFrame('douyin', buildDouyinPushFrame('WebcastGiftMessage', ''), dc._handlers());
    assert.strictEqual(r2.count, 1);
    assert.strictEqual(events[0].type, 'danmaku');
    assert.strictEqual(events[0].content, '来自直播伴侣的弹幕');
    assert.strictEqual(events[0].user.name, '直播伴侣观众');
    assert.strictEqual(events[1].type, 'gift');
    assert.strictEqual(events[1].gift.name, '小心心');
    assert.strictEqual(events[1].gift.count, 2);
    assert.strictEqual(events[1].gift.unit, 1, '10 抖币/个 = 1 元');
    // 无法识别的二进制帧不误判
    assert.deepStrictEqual(decodeAppFrame('douyin', Buffer.from([1, 2, 3, 4, 5])), { recognized: false, count: 0 });

    // 快手：310 SCWebFeedPush → 弹幕 + 在线人数（复用 KuaishouConnector._handlePushPayload）
    const kc = mk('kuaishou');
    const wUser = new ProtoWriter().stringField(1, 'u1').stringField(2, '老铁甲').stringField(3, 'https://i/a.png');
    const wCmt = new ProtoWriter().stringField(1, 'c1').bytesField(2, wUser.toBuffer()).stringField(3, '快手弹幕');
    const wOuter = new ProtoWriter().stringField(1, '1.5w').bytesField(5, wCmt.toBuffer());
    const kFrame = ks.buildSocketMessage(310, wOuter.toBuffer());
    const kr = decodeAppFrame('kuaishou', kFrame, kc._handlers());
    assert.strictEqual(kr.recognized, true);
    assert.strictEqual(events[2].type, 'danmaku');
    assert.strictEqual(events[2].content, '快手弹幕');
    assert.strictEqual(events[2].user.name, '老铁甲');
    assert.ok(metas.some((m) => m.online === 15000), '快手 APP 帧应带出在线人数');

    // 哔哩哔哩帧格式同样受支持（供支持 CDP 的网页 / 混合场景复用）
    const bc = mk('bilibili');
    const bFrame = encodePacket(5, JSON.stringify({ cmd: 'DANMU_MSG', info: [[], 'B站弹幕测试', [42, 'B站观众']] }));
    const br = decodeAppFrame('bilibili', bFrame, bc._handlers());
    assert.deepStrictEqual(br, { recognized: true, count: 1 });
    assert.strictEqual(events[3].type, 'danmaku');
    assert.strictEqual(events[3].content, 'B站弹幕测试');
    assert.strictEqual(events[3].user.name, 'B站观众');
  });

  await test('AccountStore：APP 导入登录态（source=app）持久化', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'danmaku-app-acc-'));
    try {
      const store = new AccountStore({ dataDir: dir, log: () => {}, autoStart: false });
      const acc = store.setFromApp('bilibili', {
        cookie: 'SESSDATA=app-cookie; bili_jct=1',
        profile: { uid: '900', uname: '直播姬主播', avatar: 'https://i/a.jpg' },
      });
      assert.strictEqual(acc.source, 'app');
      assert.strictEqual(acc.loggedIn, true);
      assert.strictEqual(acc.refreshable, false);
      assert.strictEqual(acc.uname, '直播姬主播');
      const saved = JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8'));
      assert.strictEqual(saved.accounts.bilibili.source, 'app');
      const reloaded = new AccountStore({ dataDir: dir, log: () => {}, autoStart: false });
      assert.strictEqual(reloaded.getSafe('bilibili').source, 'app');
      assert.strictEqual(reloaded.getCookie('bilibili'), 'SESSDATA=app-cookie; bili_jct=1');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('APP 旁听端到端：无头 Chrome 旁听页面 WebSocket 二进制帧', async () => {
    const { findBrowser, openBrowser } = require('../src/core/browser');
    const { WsServer } = require('../src/ws/ws-server');
    if (!findBrowser()) {
      console.log('    （跳过：本机未找到 Chrome / Edge）');
      return;
    }
    const wsSrv = new WsServer();
    let wsPort = 0;
    wsSrv.onOpen = (client) => {
      let n = 0;
      const t = setInterval(() => {
        if (client.closed || n >= 40) { clearInterval(t); return; }
        n++;
        client.sendBinary(buildDouyinPushFrame('WebcastChatMessage', `直播伴侣弹幕#${n}`));
      }, 180);
      if (t.unref) t.unref();
    };
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><meta charset="utf-8"><title>抖音直播伴侣</title><script>new WebSocket('ws://127.0.0.1:${wsPort}/webcast/im/push/v2');</script>`);
    });
    srv.on('upgrade', (req, socket) => wsSrv.handleUpgrade(req, socket));
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    wsPort = srv.address().port;
    let browser = null;
    try {
      browser = await openBrowser({ url: `http://127.0.0.1:${wsPort}/`, headless: true, timeoutMs: 25000 });
      const conn = new AppConnector({
        platform: 'douyin', roomId: 'demo', mode: 'app', label: '',
        options: { appPort: browser.port, autoLaunch: false },
      }, { log: () => {} });
      const events = [];
      conn.on('event', (e) => events.push(e));
      await conn.connect();
      for (let i = 0; i < 40 && !events.some((e) => e.type === 'danmaku'); i++) await sleep(100);
      conn.disconnect();
      const dm = events.find((e) => e.type === 'danmaku');
      assert.ok(dm, '应旁听到弹幕事件');
      assert.ok(/^直播伴侣弹幕#\d+$/.test(dm.content), `弹幕内容异常：${dm && dm.content}`);
      assert.strictEqual(dm.user.name, '直播伴侣观众');
    } finally {
      if (browser) { try { await browser.close(); } catch (_) { /* 忽略 */ } }
      wsSrv.close();
      await new Promise((r) => srv.close(r));
    }
  });

  await test('跨平台发送：文本清洗、Cookie 解析与平台能力', () => {
    assert.strictEqual(sender.normalizeSendText('  a\r\n\tb   c  '), 'a b c');
    assert.strictEqual(sender.normalizeSendText(null), '');
    assert.strictEqual(sender.normalizeSendText('a\u0000b'), 'ab');
    const long = '弹'.repeat(250);
    assert.strictEqual(Array.from(sender.normalizeSendText(long)).length, sender.MAX_SEND_TEXT);
    const cut = sender.normalizeSendText('😀'.repeat(210));
    assert.strictEqual(Array.from(cut).length, 200, '按码点截断，不切断代理对');
    assert.ok(!/\uFFFD/.test(cut));

    assert.deepStrictEqual(sender.parseCookie('a=1; b=2=3; ;c=;d=x'), { a: '1', b: '2=3', c: '', d: 'x' });
    assert.deepStrictEqual(sender.parseCookie(''), {});
    assert.strictEqual(sender.parseCookie(undefined).a, undefined);

    assert.strictEqual(sender.getSendCapability({ mode: 'demo', platform: 'bilibili' }).local, true);
    assert.strictEqual(sender.getSendCapability({ mode: 'bridge', platform: 'douyin' }).supported, true);
    assert.strictEqual(sender.getSendCapability({ mode: 'app', platform: 'douyin' }).supported, false);
    assert.strictEqual(sender.getSendCapability({ mode: 'real', platform: 'bilibili' }).supported, true);
    const dy = sender.getSendCapability({ mode: 'real', platform: 'douyin' });
    assert.strictEqual(dy.supported, false);
    assert.ok(dy.reason && dy.reason.length > 4);
    assert.strictEqual(sender.getSendCapability(null).supported, false);
    for (const p of Object.values(PLATFORMS)) {
      const cap = sender.SEND_CAPABILITIES[p.id];
      assert.ok(cap, `缺少平台 ${p.id} 的发送能力声明`);
      if (!cap.supported) assert.ok(cap.reason, `${p.id} 不支持时应给出原因`);
    }
    assert.strictEqual(sender.getSendCapability({ mode: 'real', platform: 'bridge' }).supported, false);
  });

  await test('B 站发送：表单构造、错误映射与 mock 发送', async () => {
    const form = sender.buildBilibiliSendForm({ content: '你好', roomId: 12345, csrf: 'csrf123', now: 1700000000000 });
    assert.strictEqual(form.msg, '你好');
    assert.strictEqual(form.csrf, 'csrf123');
    assert.strictEqual(form.csrf_token, 'csrf123');
    assert.strictEqual(form.roomid, '12345');
    assert.strictEqual(form.rnd, '1700000000');
    assert.strictEqual(form.dm_type, '0');
    assert.strictEqual(form.color, '16777215');
    assert.ok(sender.bilibiliSendError(-101).includes('登录'));
    assert.ok(/风控/.test(sender.bilibiliSendError('-352', '拦截')));
    assert.ok(sender.bilibiliSendError(99999, '未知').includes('code=99999'));

    const room = { mode: 'real', platform: 'bilibili', roomId: '1846968', key: 'bilibili:1846968' };
    const noLogin = await sender.sendBilibili({ room, content: 'x', cookie: 'foo=1' });
    assert.strictEqual(noLogin.ok, false);
    assert.strictEqual(noLogin.code, 'NO_LOGIN');

    const tooLong = await sender.sendBilibili({ room, content: 'a'.repeat(21), cookie: 'SESSDATA=1; bili_jct=2' });
    assert.strictEqual(tooLong.code, 'TOO_LONG');

    const badRoom = await sender.sendBilibili({ room: { ...room, roomId: 'abc' }, content: 'hi', cookie: 'SESSDATA=1; bili_jct=2' });
    assert.strictEqual(badRoom.code, 'BAD_ROOM');

    const calls = [];
    let sentCode = 0;
    let sentMsg = '';
    const fetchImpl = mockFetch([
      ['Room/get_info', (url) => { calls.push(url); return mockResponse({ json: { code: 0, data: { room_id: 22222 } } }); }],
      ['msg/send', (url, opts) => {
        calls.push(opts);
        return mockResponse({ text: JSON.stringify({ code: sentCode, msg: sentMsg }) });
      }],
    ]);
    const good = await sender.sendBilibili({ room, content: '晚上好', cookie: 'SESSDATA=abc; bili_jct=csrf9', fetchImpl, now: 1700000000000 });
    assert.strictEqual(good.ok, true);
    const sendOpts = calls.find((c) => c && c.method === 'POST');
    assert.ok(sendOpts, '应调用 msg/send');
    assert.strictEqual(sendOpts.headers.Referer, 'https://live.bilibili.com/22222');
    assert.strictEqual(sendOpts.headers.Origin, 'https://live.bilibili.com');
    assert.ok(String(sendOpts.headers.Cookie).includes('SESSDATA=abc'));
    const body = new URLSearchParams(sendOpts.body);
    assert.strictEqual(body.get('msg'), '晚上好');
    assert.strictEqual(body.get('roomid'), '22222', '短号应转换为真实房间号');
    assert.strictEqual(body.get('csrf'), 'csrf9');
    assert.strictEqual(body.get('csrf_token'), 'csrf9');

    sentCode = -352;
    sentMsg = '风控拦截';
    const risk = await sender.sendBilibili({ room, content: '另一条', cookie: 'SESSDATA=abc; bili_jct=csrf9', fetchImpl });
    assert.strictEqual(risk.ok, false);
    assert.strictEqual(risk.code, 'PLATFORM');
    assert.strictEqual(risk.platformCode, -352);
    assert.ok(risk.message.includes('风控'));

    const network = await sender.sendBilibili({
      room, content: '断网', cookie: 'SESSDATA=abc; bili_jct=csrf9',
      fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); },
    });
    assert.strictEqual(network.code, 'NETWORK');
  });

  await test('斗鱼发送：STT 转义、vk 签名与登录/弹幕包', async () => {
    assert.strictEqual(sender.escapeDouyuStt('a@b/c'), 'a@Ab@Sc');
    assert.strictEqual(sender.escapeDouyuStt(null), '');
    const stt = sender.buildDouyuStt({ type: 'x', k: '@/' });
    assert.strictEqual(stt, 'type@=x/k@=@A@S/');
    assert.deepStrictEqual({ ...douyu.parseStt(stt) }, { type: 'x', k: '@/' });

    const jar = sender.parseCookie('acf_jwt_token=jwt1; acf_ltkid=lk1; acf_stk=stk1; acf_did=dev1; acf_username=user1; auth_wl=pw1');
    const login = douyu.parseStt(sender.buildDouyuLogin({ roomId: '9999', jar, now: 1700000000000 }));
    assert.strictEqual(login.type, 'loginreq');
    assert.strictEqual(login.roomid, '9999');
    assert.strictEqual(login.jwt, 'jwt1');
    assert.strictEqual(login.username, 'user1');
    assert.strictEqual(login.password, 'pw1');
    assert.strictEqual(login.ltkid, 'lk1');
    assert.strictEqual(login.stk, 'stk1');
    assert.strictEqual(login.devid, 'dev1');
    assert.strictEqual(login.rt, '1700000000');
    assert.strictEqual(login.vk, sender.douyuVk(1700000000, 'dev1'));
    assert.strictEqual(login.vk, crypto.createHash('md5').update('1700000000' + sender.DOUYU_VK_SALT + 'dev1').digest('hex'));
    assert.strictEqual(login.ver, '20220825');
    assert.strictEqual(login.biz, '1');

    const join = douyu.parseStt(sender.buildDouyuJoin('9999'));
    assert.deepStrictEqual({ ...join }, { type: 'joingroup', rid: '9999', gid: '1' });

    const chat = douyu.parseStt(sender.buildDouyuChat({ content: '你好\\世界@/测试', devid: 'dev1', uid: '42', now: 1700000000123 }));
    assert.strictEqual(chat.type, 'chatmessage');
    assert.strictEqual(chat.content, '你好＼世界@/测试');
    assert.strictEqual(chat.sender, '42');
    assert.strictEqual(chat.dy, 'dev1');
    assert.strictEqual(chat.cst, '1700000000123');
    assert.strictEqual(chat.col, '0');
    assert.strictEqual(chat.pe, '0');

    const noLogin = await sender.sendDouyu({ room: { mode: 'real', platform: 'douyu', roomId: '9999' }, content: 'x', cookie: '' });
    assert.strictEqual(noLogin.code, 'NO_LOGIN');
    const badRoom = await sender.sendDouyu({ room: { mode: 'real', platform: 'douyu', roomId: 'room' }, content: 'x', cookie: 'acf_jwt_token=a; acf_ltkid=b; acf_stk=c' });
    assert.strictEqual(badRoom.code, 'BAD_ROOM');

    const unsupported = await sender.sendToRoom({ mode: 'real', platform: 'douyin', roomId: '1' }, 'x');
    assert.strictEqual(unsupported.code, 'UNSUPPORTED');
    const local = await sender.sendToRoom({ mode: 'demo', platform: 'bilibili', roomId: '1' }, 'x');
    assert.strictEqual(local.ok, true);
    assert.strictEqual(local.local, true);
  });

  await test('快手发送：结果映射与 mock 发送流程', async () => {
    assert.strictEqual(sender.mapKuaishouSendResponse(200, { data: { sendLiveComment: { result: '1' } } }).ok, true);
    assert.strictEqual(sender.mapKuaishouSendResponse(401, {}).code, 'NO_LOGIN');
    assert.strictEqual(sender.mapKuaishouSendResponse(200, { result: '109' }).code, 'NO_LOGIN');
    assert.strictEqual(sender.mapKuaishouSendResponse(200, { result: '400002' }).code, 'RISK');
    assert.strictEqual(sender.mapKuaishouSendResponse(200, { errors: [{ message: 'captcha required' }] }).code, 'RISK');
    assert.strictEqual(sender.mapKuaishouSendResponse(200, { errors: [{ message: 'something bad' }] }).code, 'PLATFORM');
    assert.strictEqual(sender.mapKuaishouSendResponse(200, { data: { sendLiveComment: { result: '0' } } }).code, 'PLATFORM');
    assert.ok(sender.mapKuaishouSendResponse(200, { data: { sendLiveComment: { result: '0' } } }).message.includes('result=0'));
    assert.strictEqual(sender.mapKuaishouSendResponse(200, null, '<html>').code, 'HTTP');

    const room = { mode: 'real', platform: 'kuaishou', roomId: '3x7cff8hm8b9uwi', key: 'kuaishou:3x7cff8hm8b9uwi' };
    const noLogin = await sender.sendKuaishou({ room, content: 'hi', cookie: '' });
    assert.strictEqual(noLogin.code, 'NO_LOGIN');
    const badRoom = await sender.sendKuaishou({ room: { ...room, roomId: 'https://example.com/xx' }, content: 'hi', cookie: 'kuaishou.server.web_st=st' });
    assert.strictEqual(badRoom.code, 'BAD_ROOM');

    const liveHtml = (living) => `<html><script>window.__INITIAL_STATE__={"liveroom":{"token":"tok","websocketUrls":[],"playList":[{"isLiving":${living},"liveStream":{"id":"ls-9","caption":"测试直播"},"author":{"id":"au-1","name":"主播"}}]}};</script></html>`;
    let living = true;
    let gqlBody = null;
    let gqlHeaders = null;
    let pageStatus = 200;
    const fetchImpl = async (url, opts = {}) => {
      const target = String(url);
      if (target.includes('live.kuaishou.com/u/')) {
        if (pageStatus !== 200) return mockResponse({ status: pageStatus, text: '' });
        return mockResponse({ text: liveHtml(living) });
      }
      if (target.includes('live_graphql')) {
        gqlBody = JSON.parse(opts.body);
        gqlHeaders = opts.headers;
        return mockResponse({ text: JSON.stringify({ data: { sendLiveComment: { result: '1' } } }) });
      }
      throw new Error(`未预期请求：${target}`);
    };
    const cookie = 'kuaishou.server.web_st=st; kwfv1=kw1';
    const good = await sender.sendKuaishou({ room, content: '晚上好', cookie, fetchImpl });
    assert.strictEqual(good.ok, true);
    assert.strictEqual(gqlBody.operationName, 'SendLiveComment');
    assert.strictEqual(gqlBody.variables.liveStreamId, 'ls-9');
    assert.strictEqual(gqlBody.variables.content, '晚上好');
    assert.ok(String(gqlHeaders.Cookie).includes('kuaishou.server.web_st'));
    assert.strictEqual(gqlHeaders.kww, 'kw1');
    assert.ok(String(gqlHeaders.Referer).includes('/u/3x7cff8hm8b9uwi'));

    living = false;
    const notLive = await sender.sendKuaishou({ room, content: '晚上好', cookie, fetchImpl });
    assert.strictEqual(notLive.code, 'NOT_LIVE');

    living = true;
    pageStatus = 404;
    const notFound = await sender.sendKuaishou({ room, content: '晚上好', cookie, fetchImpl });
    assert.strictEqual(notFound.code, 'HTTP');
  });

  console.log('\n端到端测试（临时端口 + 临时数据目录）');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'danmaku-hub-test-'));
  const port = 18787 + Math.floor(Math.random() * 200);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), DANMAKU_DATA_DIR: tmpDir, DANMAKU_NO_SEED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout.on('data', (d) => { serverLog += d.toString(); });
  child.stderr.on('data', (d) => { serverLog += d.toString(); });

  async function api(method, url, body) {
    const res = await fetch(base + url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }

  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await api('GET', '/api/health');
        if (r.status === 200) { ready = true; break; }
      } catch (_) { /* 等待启动 */ }
      await sleep(150);
    }
    assert.ok(ready, `服务未能启动：\n${serverLog}`);

    await test('健康检查与初始状态', async () => {
      const h = await api('GET', '/api/health');
      assert.strictEqual(h.data.ok, true);
      const s = await api('GET', '/api/state');
      assert.strictEqual(s.data.rooms.length, 0);
      assert.ok(s.data.platforms.length >= 6);
      assert.ok(s.data.modes.demo && s.data.modes.real && s.data.modes.bridge);
      assert.ok(s.data.modes.app && /APP/.test(s.data.modes.app.name), '应注册 APP 旁听模式');
      const dy = s.data.platforms.find((p) => p.id === 'douyin');
      assert.ok(dy && dy.modes.includes('app'), '抖音平台应开放 app 模式');
    });

    let wsClient;
    await test('WebSocket 握手、快照与实时事件推送', async () => {
      const messages = [];
      wsClient = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      wsClient.addEventListener('message', (e) => {
        try { messages.push(JSON.parse(e.data)); } catch (_) { /* noop */ }
      });
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('WS 连接超时')), 3000);
        wsClient.addEventListener('open', () => { clearTimeout(t); resolve(); });
        wsClient.addEventListener('error', () => { clearTimeout(t); reject(new Error('WS 连接失败')); });
      });
      for (let i = 0; i < 30 && !messages.some((m) => m.type === 'snapshot'); i++) await sleep(50);
      const snap = messages.find((m) => m.type === 'snapshot');
      assert.ok(snap, '应收到 snapshot');
      assert.strictEqual(snap.state.rooms.length, 0);

      // 新增一个模拟房间，应通过 WS 推送 room / event 消息
      const res = await api('POST', '/api/rooms', { platform: 'bilibili', roomId: '10001', label: '测试B站房', mode: 'demo' });
      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.data.room.key, 'bilibili:10001');
      for (let i = 0; i < 60 && !messages.some((m) => m.type === 'event'); i++) await sleep(100);
      assert.ok(messages.some((m) => m.type === 'room' && m.room.key === 'bilibili:10001'), '应收到 room 更新');
      const evt = messages.find((m) => m.type === 'event');
      assert.ok(evt, '应收到实时事件');
      assert.strictEqual(evt.event.platform, 'bilibili');
      assert.ok(evt.event.id && evt.event.ts);
      for (let i = 0; i < 40 && !messages.some((m) => m.type === 'stats'); i++) await sleep(100);
      assert.ok(messages.some((m) => m.type === 'stats'), '应收到节流后的 stats 推送');

      const dup = await api('POST', '/api/rooms', { platform: 'bilibili', roomId: '10001', mode: 'demo' });
      assert.strictEqual(dup.status, 409, '重复房间应返回 409');
    });

    await test('模拟房间状态为 live 且持续产出多类型事件', async () => {
      await sleep(2200);
      const s = await api('GET', '/api/state');
      const room = s.data.rooms.find((r) => r.key === 'bilibili:10001');
      assert.strictEqual(room.status, 'live');
      assert.strictEqual(room.detail, '已连接');
      assert.ok(room.meta.title, '应生成直播间标题');
      const ev = await api('GET', '/api/events?limit=500');
      assert.ok(ev.data.events.length >= 5, '应积累若干事件');
      assert.ok(ev.data.events.every((e) => e.roomKey === 'bilibili:10001'));
      assert.strictEqual(ev.data.stats.totals.total, ev.data.events.length);
      assert.ok(ev.data.stats.platformShare.some((p) => p.platform === 'bilibili'));
    });

    await test('外部推流：bridge 房间创建、事件写入、去重与令牌校验', async () => {
      const created = await api('POST', '/api/rooms', { platform: 'douyin', roomId: 'dy-888', label: '抖音桥接', mode: 'bridge' });
      assert.strictEqual(created.status, 201);
      await sleep(150);
      const st = await api('GET', '/api/state');
      const room = st.data.rooms.find((r) => r.key === 'douyin:dy-888');
      assert.strictEqual(room.status, 'live');
      assert.strictEqual(room.detail, '等待外部推送');

      const payload = {
        platform: 'douyin', roomId: 'dy-888',
        events: [
          {
            type: 'danmaku',
            user: {
              id: 'u1', name: '观众甲', level: 8, avatar: 'https://example.com/u1.png',
              medal: { name: '粉丝团', level: 5 }, guard: { level: 1 }, member: 'VIP',
            },
            content: '外部推送测试',
          },
          { type: 'gift', user: { name: '观众乙' }, gift: { name: '小心心', count: 3, unit: 0.1 } },
          { type: 'danmaku', user: { id: 'u1', name: '观众甲', level: 8 }, content: '外部推送测试' },
        ],
      };
      const r = await api('POST', '/api/ingest', payload);
      assert.strictEqual(r.status, 202);
      assert.strictEqual(r.data.accepted, 2);
      assert.strictEqual(r.data.skipped, 1);
      assert.strictEqual(r.data.room.stats.total, 2);
      assert.ok(Math.abs(r.data.room.stats.giftValue - 0.3) < 1e-9);

      const missing = await api('POST', '/api/ingest', { platform: 'douyin', roomId: 'not-exist', events: [{ type: 'danmaku', content: 'x' }] });
      assert.strictEqual(missing.status, 404);
      const wrongMode = await api('POST', '/api/ingest', { platform: 'bilibili', roomId: '10001', events: [{ type: 'danmaku', content: 'x' }] });
      assert.strictEqual(wrongMode.status, 409);
      const empty = await api('POST', '/api/ingest', { platform: 'douyin', roomId: 'dy-888', events: [] });
      assert.strictEqual(empty.status, 400);

      const ev = await api('GET', '/api/events?limit=500');
      const pushed = ev.data.events.filter((e) => e.roomKey === 'douyin:dy-888');
      assert.strictEqual(pushed.length, 2);
      assert.strictEqual(pushed[1].gift.value, 0.3);
      assert.strictEqual(pushed[1].user.name, '观众乙');
      assert.strictEqual(pushed[0].user.avatar, 'https://example.com/u1.png');
      assert.deepStrictEqual(pushed[0].user.medal, { name: '粉丝团', level: 5 });
      assert.deepStrictEqual(pushed[0].user.guard, { level: 1, name: '舰长' });
      assert.strictEqual(pushed[0].user.member, 'VIP');
    });

    await test('礼物连击合并：同一 comboId 原地计数，逐条推进不刷屏也不丢失', async () => {
      const created = await api('POST', '/api/rooms', { platform: 'douyin', roomId: 'dy-combo', label: '连击测试', mode: 'bridge' });
      assert.strictEqual(created.status, 201);
      const wsMsgs = [];
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.addEventListener('message', (e) => {
        try { wsMsgs.push(JSON.parse(e.data)); } catch (_) { /* noop */ }
      });
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('WS 连接超时')), 3000);
        ws.addEventListener('open', () => { clearTimeout(t); resolve(); });
        ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('WS 连接失败')); });
      });
      const g = (count, comboId = 'combo-1') => ({
        type: 'gift', user: { id: 'u9', name: '连击观众' },
        gift: { name: '小心心', count, unit: 0.1, comboId },
      });
      try {
        const pushed = await api('POST', '/api/ingest', {
          platform: 'douyin', roomId: 'dy-combo',
          events: [g(1), g(2), g(3), g(3), g(1, 'combo-2')],
        });
        assert.strictEqual(pushed.status, 202);
        assert.strictEqual(pushed.data.accepted, 4, '首次 + 递增 2/3 + 新批次 = 4 条；重复累计值忽略');
        assert.strictEqual(pushed.data.skipped, 1);
        let rows = [];
        for (let i = 0; i < 30; i++) {
          const ev = await api('GET', '/api/events?limit=500');
          rows = ev.data.events.filter((e) => e.roomKey === 'douyin:dy-combo');
          if (rows.length >= 2) break;
          await sleep(100);
        }
        assert.strictEqual(rows.length, 2, '同一连击批次只保留一条事件');
        assert.strictEqual(rows[0].gift.count, 3);
        assert.ok(Math.abs(rows[0].gift.value - 0.3) < 1e-9);
        assert.strictEqual(rows[0].content, '送出 小心心 ×3');
        assert.strictEqual(rows[1].gift.count, 1);
        const stats = await api('GET', '/api/state');
        assert.strictEqual(stats.data.stats.byRoom['douyin:dy-combo'].gift, 2);
        assert.ok(Math.abs(stats.data.stats.byRoom['douyin:dy-combo'].giftValue - 0.4) < 1e-9, '礼物金额按合并后的累计数量统计');
        let updates = [];
        for (let i = 0; i < 30; i++) {
          updates = wsMsgs.filter((m) => m.type === 'event' && m.update && m.event.roomKey === 'douyin:dy-combo');
          if (updates.length >= 2) break;
          await sleep(100);
        }
        assert.deepStrictEqual(updates.map((m) => m.event.gift.count), [2, 3], '连击更新应广播递增后的数量');
        assert.ok(updates.every((m) => m.event.id === rows[0].id), '更新沿用同一事件 id，前端据此原地更新');
      } finally {
        try { ws.close(); } catch (_) { /* noop */ }
      }
    });

    await test('跨平台发送弹幕：本地回显、不支持原因、all 模式与参数校验', async () => {
      const st = await api('GET', '/api/state');
      assert.ok(st.data.sendCapabilities, '快照应包含 sendCapabilities');
      assert.strictEqual(st.data.sendLimit, 200);
      assert.strictEqual(st.data.sendCapabilities.bilibili.supported, true);
      assert.strictEqual(st.data.sendCapabilities.douyin.supported, false);
      assert.ok(st.data.sendCapabilities.douyin.reason);
      const pfs = await api('GET', '/api/platforms');
      const biliPf = pfs.data.platforms.find((p) => p.id === 'bilibili');
      const dyPf = pfs.data.platforms.find((p) => p.id === 'douyin');
      assert.ok(biliPf && biliPf.send && biliPf.send.supported === true, '/api/platforms 应附带 send 能力');
      assert.ok(dyPf && dyPf.send && dyPf.send.supported === false);

      // 参数校验
      assert.strictEqual((await api('POST', '/api/send', { text: '   ', targets: ['bilibili:10001'] })).status, 400);
      assert.strictEqual((await api('POST', '/api/send', { text: 'hi', targets: [] })).status, 400);
      assert.strictEqual((await api('POST', '/api/send', { text: 'hi', targets: Array.from({ length: 51 }, (_, i) => `bilibili:${i}`) })).status, 400);

      const now = Date.now();
      const text = `跨平台本地回显 ${now}`;
      const wsMsgs = [];
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.addEventListener('message', (e) => { try { wsMsgs.push(JSON.parse(e.data)); } catch (_) { /* noop */ } });
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('WS 连接超时')), 3000);
        ws.addEventListener('open', () => { clearTimeout(t); resolve(); });
        ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('WS 连接失败')); });
      });
      try {
        // 一条内容同时发到 demo 与 bridge 两个本地房间
        const r = await api('POST', '/api/send', { text, targets: ['bilibili:10001', 'douyin:dy-888'] });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.data.ok, true);
        assert.strictEqual(r.data.total, 2);
        assert.strictEqual(r.data.sent, 2);
        assert.strictEqual(r.data.failed, 0);
        assert.strictEqual(r.data.text, text);
        assert.ok(r.data.results.every((x) => x.ok && x.local), '本地房间结果应标记 local');
        for (let i = 0; i < 30 && wsMsgs.filter((m) => m.type === 'event' && m.event.content === text).length < 2; i++) await sleep(100);
        const pushed = wsMsgs.filter((m) => m.type === 'event' && m.event.content === text);
        assert.strictEqual(pushed.length, 2, '两个房间都应收到实时广播');
        assert.deepStrictEqual(new Set(pushed.map((m) => m.event.roomKey)), new Set(['bilibili:10001', 'douyin:dy-888']));
        assert.strictEqual(pushed[0].event.type, 'danmaku');
        assert.strictEqual(pushed[0].event.user.name, '聚合台');
        const ev = await api('GET', '/api/events?limit=500');
        assert.ok(ev.data.events.some((e) => e.content === text && e.roomKey === 'bilibili:10001'));
        assert.ok(ev.data.events.some((e) => e.content === text && e.roomKey === 'douyin:dy-888'));

        // 2.5 秒内相同内容被本地去重，结果明确标记 DROPPED
        const dup = await api('POST', '/api/send', { text, targets: ['bilibili:10001'] });
        assert.strictEqual(dup.status, 200);
        assert.strictEqual(dup.data.ok, false);
        assert.strictEqual(dup.data.failed, 1);
        assert.strictEqual(dup.data.results[0].code, 'DROPPED');

        // 不存在的房间 → 200，但对应结果标记 NOT_FOUND
        const missing = await api('POST', '/api/send', { text: `missing ${now}`, targets: ['bilibili:404404'] });
        assert.strictEqual(missing.status, 200);
        assert.strictEqual(missing.data.ok, false);
        assert.strictEqual(missing.data.results[0].code, 'NOT_FOUND');
        assert.strictEqual(missing.data.results[0].message, '房间不存在');

        // APP 旁听房间明确不支持发送，不制造假成功
        const net = require('net');
        const deadPort = await new Promise((resolve) => {
          const s = net.createServer();
          s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
        });
        const appRoom = await api('POST', '/api/rooms', {
          platform: 'douyin', roomId: 'send-app-1', mode: 'app', label: '旁听发送测试',
          options: { appPort: deadPort, autoLaunch: false },
        });
        assert.strictEqual(appRoom.status, 201);
        const appSend = await api('POST', '/api/send', { text: `app ${now}`, targets: ['douyin:send-app-1'] });
        assert.strictEqual(appSend.status, 200);
        assert.strictEqual(appSend.data.ok, false);
        assert.strictEqual(appSend.data.results[0].code, 'UNSUPPORTED');
        assert.ok(/APP 旁听/.test(appSend.data.results[0].message));
        await api('DELETE', `/api/rooms/${encodeURIComponent('douyin:send-app-1')}`);

        // all: true → 只选中可发送的本地房间（bilibili:10001 / douyin:dy-888 / douyin:dy-combo）
        const all = await api('POST', '/api/send', { text: `all ${now}`, all: true });
        assert.strictEqual(all.status, 200);
        assert.strictEqual(all.data.sent, 3);
        assert.deepStrictEqual(new Set(all.data.results.map((x) => x.key)), new Set(['bilibili:10001', 'douyin:dy-888', 'douyin:dy-combo']));
      } finally {
        try { ws.close(); } catch (_) { /* noop */ }
      }
    });

    await test('断开 / 重连 / 移除房间', async () => {
      const off = await api('POST', `/api/rooms/${encodeURIComponent('bilibili:10001')}/disconnect`);
      assert.strictEqual(off.status, 200);
      assert.strictEqual(off.data.room.status, 'idle');
      const before = (await api('GET', '/api/events?limit=1000')).data.events.length;
      await sleep(1600);
      const after = (await api('GET', '/api/events?limit=1000')).data.events.length;
      assert.strictEqual(after, before, '断开后不应再产生事件');

      const on = await api('POST', `/api/rooms/${encodeURIComponent('bilibili:10001')}/connect`);
      assert.strictEqual(on.status, 200);
      await sleep(500);
      const state = await api('GET', '/api/state');
      assert.strictEqual(state.data.rooms.find((r) => r.key === 'bilibili:10001').status, 'live');

      const del = await api('DELETE', `/api/rooms/${encodeURIComponent('bilibili:10001')}`);
      assert.strictEqual(del.status, 200);
      const state2 = await api('GET', '/api/state');
      assert.ok(!state2.data.rooms.some((r) => r.key === 'bilibili:10001'));
      const config = JSON.parse(fs.readFileSync(path.join(tmpDir, 'config.json'), 'utf8'));
      assert.ok(!config.rooms.some((r) => r.roomId === '10001'), '移除后应写回配置');
    });

    await test('全局设置：浮层样式持久化、别名归一化、快照与 WS 广播', async () => {
      const init = await api('GET', '/api/settings');
      assert.strictEqual(init.status, 200);
      assert.strictEqual(init.data.overlay.theme, 'glass');
      assert.ok(Array.isArray(init.data.overlayThemes) && init.data.overlayThemes.length >= 5);
      assert.ok(init.data.overlayTypes.some((t) => t.id === 'superchat'));
      assert.deepStrictEqual(init.data.platformAliases, {});

      const bad = await api('PUT', '/api/settings', { overlay: 'oops' });
      assert.strictEqual(bad.status, 400);
      assert.strictEqual((await api('PUT', '/api/settings', { platformAliases: [] })).status, 400);

      const put = await api('PUT', '/api/settings', {
        overlay: {
          theme: 'neon', size: 99, bgOpacity: 0.5, radius: -5, align: 'center', position: 'top',
          badge: false, types: ['danmaku', 'gift', 'bogus'], platforms: ['douyin', 'nope'],
          max: 100, ttl: 500, anim: 'zoom',
          extras: { avatar: true, medal: true, guard: false, member: true, wealth: 'yes' },
        },
        platformAliases: { bilibili: '小破站', douyin: '   ', kuaishou: '老铁', nope: 'x' },
      });
      assert.strictEqual(put.status, 200);
      assert.strictEqual(put.data.overlay.theme, 'neon');
      assert.strictEqual(put.data.overlay.size, 56);
      assert.strictEqual(put.data.overlay.radius, 0);
      assert.strictEqual(put.data.overlay.max, 20);
      assert.strictEqual(put.data.overlay.ttl, 3000);
      assert.strictEqual(put.data.overlay.anim, 'slide');
      assert.strictEqual(put.data.overlay.badge, false);
      assert.deepStrictEqual(put.data.overlay.types, ['danmaku', 'gift']);
      assert.deepStrictEqual(put.data.overlay.platforms, ['douyin']);
      assert.deepStrictEqual(put.data.overlay.extras, { avatar: true, medal: true, guard: false, member: true, wealth: true });
      assert.ok(Array.isArray(put.data.overlayExtras) && put.data.overlayExtras.length === 5);
      assert.deepStrictEqual(put.data.platformAliases, { bilibili: '小破站', kuaishou: '老铁' });

      // 部分更新：只改传入字段，其余保留
      const patch = await api('PATCH', '/api/settings', { overlay: { size: 28 } });
      assert.strictEqual(patch.status, 200);
      assert.strictEqual(patch.data.overlay.size, 28);
      assert.strictEqual(patch.data.overlay.theme, 'neon');
      assert.strictEqual(patch.data.platformAliases.bilibili, '小破站');
      // 停留时长支持「永久」：ttl=0 应被原样保存而不是夹回 3000
      const permPatch = await api('PATCH', '/api/settings', { overlay: { ttl: 0 } });
      assert.strictEqual(permPatch.status, 200);
      assert.strictEqual(permPatch.data.overlay.ttl, 0);

      // 写盘 + 快照下发
      const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, 'config.json'), 'utf8'));
      assert.strictEqual(saved.overlay.theme, 'neon');
      assert.strictEqual(saved.overlay.ttl, 0);
      assert.strictEqual(saved.overlay.size, 28);
      assert.strictEqual(saved.platformAliases.kuaishou, '老铁');
      const state = await api('GET', '/api/state');
      assert.strictEqual(state.data.settings.overlay.theme, 'neon');
      assert.strictEqual(state.data.settings.platformAliases.bilibili, '小破站');

      // 变更通过 WS 广播给在线页面（含浮层）
      const waitSettings = new Promise((resolve) => {
        const onMsg = (e) => {
          try {
            const m = JSON.parse(e.data);
            if (m.type === 'settings') { wsClient.removeEventListener('message', onMsg); resolve(m); }
          } catch (_) { /* noop */ }
        };
        wsClient.addEventListener('message', onMsg);
      });
      const cleared = await api('PUT', '/api/settings', { platformAliases: {} });
      assert.strictEqual(cleared.status, 200);
      assert.deepStrictEqual(cleared.data.platformAliases, {});
      const pushed = await Promise.race([waitSettings, sleep(1500).then(() => null)]);
      assert.ok(pushed, '应通过 WS 收到 settings 广播');
      assert.deepStrictEqual(pushed.settings.platformAliases, {});
      assert.strictEqual(pushed.settings.overlay.theme, 'neon');
    });

    await test('真实连接错误路径：B 站房间号校验 / 未开播或风控提示', async () => {
      const bad = await api('POST', '/api/rooms', { platform: 'bilibili', roomId: 'abc', mode: 'real' });
      assert.strictEqual(bad.status, 201);
      await sleep(400);
      let s = await api('GET', '/api/state');
      let room = s.data.rooms.find((r) => r.key === 'bilibili:abc');
      assert.strictEqual(room.status, 'error');
      assert.ok(room.error.includes('纯数字'));
      await api('DELETE', `/api/rooms/${encodeURIComponent('bilibili:abc')}`);

      const noRoom = await api('POST', '/api/rooms', { platform: 'bilibili', roomId: '99999999999', mode: 'real' });
      assert.strictEqual(noRoom.status, 201);
      // 该房间号需要真实请求 B 站接口（网络慢时可能超过 1 秒），轮询等待进入 error 状态
      for (let i = 0; i < 40; i++) {
        await sleep(500);
        s = await api('GET', '/api/state');
        room = s.data.rooms.find((r) => r.key === 'bilibili:99999999999');
        if (room && room.status === 'error') break;
      }
      assert.strictEqual(room && room.status, 'error');
      assert.ok(room.error && (room.error.includes('房间') || room.error.includes('风控') || room.error.includes('Cookie')), room.error);
      await api('DELETE', `/api/rooms/${encodeURIComponent('bilibili:99999999999')}`);

      const unsupported = await api('POST', '/api/rooms', { platform: 'bridge', roomId: 'x1', mode: 'real' });
      assert.strictEqual(unsupported.status, 400, '不支持 real 的平台应拒绝 real 模式');
    });

    await test('登录态接口：保存可选 Cookie、脱敏返回与清除', async () => {
      const saved = await api('POST', '/api/accounts/douyin/cookie', { cookie: 'ttwid=abc; __ac_nonce=1' });
      assert.strictEqual(saved.status, 200);
      assert.strictEqual(saved.data.account.loggedIn, true);
      assert.strictEqual(saved.data.account.source, 'manual');
      assert.ok(!('cookie' in saved.data.account) && !('refreshToken' in saved.data.account), '接口不得回传凭据');
      const list = await api('GET', '/api/accounts');
      assert.ok(list.data.accounts.douyin && list.data.accounts.douyin.loggedIn);
      const st = await api('GET', '/api/state');
      assert.ok(st.data.accounts && st.data.accounts.douyin, '快照应包含脱敏登录态');
      const accFile = JSON.parse(fs.readFileSync(path.join(tmpDir, 'accounts.json'), 'utf8'));
      assert.strictEqual(accFile.accounts.douyin.cookie, 'ttwid=abc; __ac_nonce=1');

      assert.strictEqual((await api('GET', '/api/accounts/nope')).status, 404);
      assert.strictEqual((await api('POST', '/api/accounts/douyin/qrcode')).status, 400);
      assert.strictEqual((await api('POST', '/api/accounts/douyin/cookie', { cookie: '' })).status, 400);
      assert.strictEqual((await api('POST', '/api/accounts/douyin/refresh')).status, 200);

      // 浏览器登录接口（不实际启动浏览器：仅验证状态查询、取消与不支持平台的错误路径）
      const blState = await api('GET', '/api/accounts/kuaishou/browser-login');
      assert.strictEqual(blState.status, 200);
      assert.strictEqual(blState.data.state.status, 'idle');
      assert.strictEqual((await api('DELETE', '/api/accounts/kuaishou/browser-login')).status, 200);
      const blUnsupported = await api('POST', '/api/accounts/huya/browser-login');
      assert.strictEqual(blUnsupported.status, 400);
      assert.ok(/不支持/.test(blUnsupported.data.error));
      const accList = await api('GET', '/api/accounts');
      assert.ok(accList.data.browserLogin && accList.data.browserLogin.bilibili, '账号列表应附带浏览器登录状态');

      const del = await api('DELETE', '/api/accounts/douyin');
      assert.strictEqual(del.status, 200);
      const after = await api('GET', '/api/accounts');
      assert.strictEqual(after.data.accounts.douyin, undefined);

      // 从 APP 导入登录态：不支持的平台直接拒绝（不实际启动 APP）
      const appUnsupported = await api('POST', '/api/accounts/huya/app-import');
      assert.strictEqual(appUnsupported.status, 400);
      assert.ok(/不支持/.test(appUnsupported.data.error));
    });

    await test('APP 旁听：房间创建与调试端口缺失错误', async () => {
      const net = require('net');
      const deadPort = await new Promise((resolve) => {
        const s = net.createServer();
        s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
      });
      const created = await api('POST', '/api/rooms', {
        platform: 'douyin', roomId: 'app-room-1', mode: 'app', label: '伴侣旁听',
        options: { appPort: deadPort, autoLaunch: false },
      });
      assert.strictEqual(created.status, 201);
      assert.strictEqual(created.data.room.mode, 'app');
      let room = created.data.room;
      for (let i = 0; i < 40 && room.status !== 'error'; i++) {
        await sleep(100);
        const st = await api('GET', '/api/state');
        room = st.data.rooms.find((r) => r.key === 'douyin:app-room-1') || room;
      }
      assert.strictEqual(room.status, 'error');
      assert.ok(/直播伴侣|调试端口/.test(room.error || ''), `应提示直播伴侣调试端口：${room.error}`);
      const del = await api('DELETE', `/api/rooms/${encodeURIComponent('douyin:app-room-1')}`);
      assert.strictEqual(del.status, 200);
    });

    await test('参数校验与静态资源', async () => {
      assert.strictEqual((await api('POST', '/api/rooms', { platform: 'nope', roomId: '1', mode: 'demo' })).status, 400);
      assert.strictEqual((await api('POST', '/api/rooms', { platform: 'bilibili', roomId: '', mode: 'demo' })).status, 400);
      assert.strictEqual((await api('POST', '/api/rooms', { platform: 'kuaishou', roomId: '1', mode: 'bogus' })).status, 400);
      const html = await fetch(base + '/');
      assert.strictEqual(html.status, 200);
      assert.ok((await html.text()).includes('弹幕聚合台'));
      const overlay = await fetch(base + '/overlay');
      assert.strictEqual(overlay.status, 200);
      const trav = await fetch(base + '/%2e%2e/package.json');
      assert.ok([403, 404].includes(trav.status), '应阻止路径穿越');
      const css = await fetch(base + '/assets/app.css');
      assert.strictEqual(css.status, 200);
      assert.ok((css.headers.get('content-type') || '').includes('text/css'));
    });

    await test('未匹配接口返回 404 JSON', async () => {
      const r = await api('GET', '/api/nope');
      assert.strictEqual(r.status, 404);
      assert.ok(r.data.error);
    });
  } finally {
    try { if (wsClient) wsClient.close(); } catch (_) { /* noop */ }
    child.kill('SIGTERM');
    await sleep(400);
    try { child.kill('SIGKILL'); } catch (_) { /* noop */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* noop */ }
  }

  if (process.exitCode) console.error(`\n测试失败，已通过 ${passed} 项`);
  else console.log(`\n全部通过：${passed} 项测试`);
}

main().catch((err) => { console.error(err); process.exit(1); });
