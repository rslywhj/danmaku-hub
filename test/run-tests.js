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

      const unsupported = await api('POST', '/api/rooms', { platform: 'douyin', roomId: '1', mode: 'real' });
      assert.strictEqual(unsupported.status, 400);
    });

    await test('参数校验与静态资源', async () => {
      assert.strictEqual((await api('POST', '/api/rooms', { platform: 'nope', roomId: '1', mode: 'demo' })).status, 400);
      assert.strictEqual((await api('POST', '/api/rooms', { platform: 'bilibili', roomId: '', mode: 'demo' })).status, 400);
      assert.strictEqual((await api('POST', '/api/rooms', { platform: 'huya', roomId: '1', mode: 'real' })).status, 400);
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
