'use strict';

/**
 * 自动化测试：协议编解码、事件统一、去重统计、HTTP/WS 端到端链路。
 * 运行：node test/run-tests.js
 */

const assert = require('assert');
const zlib = require('zlib');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const { Store } = require('../src/core/store');
const { encodePacket, decodePackets, BilibiliConnector } = require('../src/connectors/bilibili');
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

  await test('B 站命令映射为统一事件', () => {
    const events = [];
    const fakeRoom = { platform: 'bilibili', roomId: '1', key: 'bilibili:1', options: {} };
    const conn = new BilibiliConnector(fakeRoom, {});
    conn.emitEvent = (e) => events.push(e);

    conn._handleCommand({ cmd: 'DANMU_MSG', info: [[], '主播好', [1001, '夜航星'], [12, '小电视']] });
    conn._handleCommand({ cmd: 'SEND_GIFT', data: { uid: 2, uname: '芝士猫', giftName: '小电视', num: 2, total_coin: 200000 } });
    conn._handleCommand({ cmd: 'INTERACT_WORD', data: { uid: 3, uname: '路人甲', msg_type: 2 } });
    conn._handleCommand({ cmd: 'INTERACT_WORD', data: { uid: 3, uname: '路人甲', msg_type: 1 } });
    conn._handleCommand({ cmd: 'LIKE_INFO_V3_UPDATE', data: { click_count: 15 } });
    conn._handleCommand({ cmd: 'SUPER_CHAT_MESSAGE', data: { uid: 4, message: '加油', price: 30000, user_info: { uname: '土豪' } } });
    conn._handleCommand({ cmd: 'COMBO_SEND', data: {} });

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
    assert.strictEqual(cfg.width, 1200);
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

  await test('平台注册表：抖音 / 虎牙 / 斗鱼支持内置真实连接', () => {
    for (const p of ['bilibili', 'douyin', 'huya', 'douyu']) {
      assert.ok(PLATFORMS[p].modes.includes('real'), `${p} 应支持 real 模式`);
      assert.strictEqual(typeof REAL_CONNECTORS[p], 'function', `${p} 应有真实连接器`);
      const Cls = createConnector({ platform: p, mode: 'real', roomId: '1' });
      assert.strictEqual(Cls, REAL_CONNECTORS[p]);
    }
    assert.ok(!PLATFORMS.kuaishou.modes.includes('real'));
    assert.throws(() => createConnector({ platform: 'kuaishou', mode: 'real' }), /暂未内置真实连接/);
    for (const p of ['bilibili', 'douyin', 'kuaishou', 'weixin', 'huya', 'douyu', 'xiaohongshu', 'bridge']) {
      assert.ok(PLATFORMS[p], `缺少平台 ${p}`);
    }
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

    // 用户 / 粉丝团
    const user = new ProtoWriter()
      .varintField(1, 1001n)
      .stringField(3, '抖音观众')
      .varintField(6, 15)
      .bytesField(9, new ProtoWriter().stringField(1, 'https://p/avatar.png').toBuffer())
      .bytesField(24, new ProtoWriter().bytesField(1, new ProtoWriter()
        .stringField(1, '粉丝团A').varintField(2, 7).varintField(3, 2).toBuffer()).toBuffer())
      .toBuffer();
    const u = douyin.parseUser(user);
    assert.strictEqual(u.id, '1001');
    assert.strictEqual(u.name, '抖音观众');
    assert.strictEqual(u.level, 15);
    assert.strictEqual(u.avatar, 'https://p/avatar.png');
    assert.deepStrictEqual(u.medal, { name: '粉丝团A', level: 7 });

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

      // 写盘 + 快照下发
      const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, 'config.json'), 'utf8'));
      assert.strictEqual(saved.overlay.theme, 'neon');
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
      await sleep(1200);
      s = await api('GET', '/api/state');
      room = s.data.rooms.find((r) => r.key === 'bilibili:99999999999');
      assert.strictEqual(room.status, 'error');
      assert.ok(room.error && (room.error.includes('房间') || room.error.includes('风控') || room.error.includes('Cookie')), room.error);
      await api('DELETE', `/api/rooms/${encodeURIComponent('bilibili:99999999999')}`);

      const unsupported = await api('POST', '/api/rooms', { platform: 'kuaishou', roomId: '1', mode: 'real' });
      assert.strictEqual(unsupported.status, 400, '未内置真实连接的平台应拒绝 real 模式');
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

      const del = await api('DELETE', '/api/accounts/douyin');
      assert.strictEqual(del.status, 200);
      const after = await api('GET', '/api/accounts');
      assert.strictEqual(after.data.accounts.douyin, undefined);
    });

    await test('参数校验与静态资源', async () => {
      assert.strictEqual((await api('POST', '/api/rooms', { platform: 'nope', roomId: '1', mode: 'demo' })).status, 400);
      assert.strictEqual((await api('POST', '/api/rooms', { platform: 'bilibili', roomId: '', mode: 'demo' })).status, 400);
      assert.strictEqual((await api('POST', '/api/rooms', { platform: 'kuaishou', roomId: '1', mode: 'real' })).status, 400);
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
