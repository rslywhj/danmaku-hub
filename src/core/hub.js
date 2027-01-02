'use strict';

const fs = require('fs');
const path = require('path');
const { Room, normalizeEvent } = require('./room');
const { createConnector } = require('../connectors');
const { PLATFORMS, MODES, EVENT_TYPES } = require('./platforms');
const {
  OVERLAY_DEFAULTS, OVERLAY_THEMES, OVERLAY_TYPE_OPTIONS, OVERLAY_EXTRA_OPTIONS,
  normalizeOverlay, normalizeAliases,
} = require('./overlay');
const {
  SEND_CAPABILITIES, MAX_SEND_TEXT, normalizeSendText, getSendCapability, sendToRoom,
} = require('./sender');

const INGEST_TYPES = new Set(['danmaku', 'gift', 'like', 'enter', 'follow', 'share', 'superchat']);
// 礼物连击批次保留时长：同一 batch 期间持续推送会不断续期，连击结束后过期自动清理
const GIFT_COMBO_TTL = 10 * 60 * 1000;
const GIFT_COMBO_MAX = 800;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const DEFAULT_CONFIG = {
  version: 1,
  ingestToken: '',
  rooms: [],
  overlay: { ...OVERLAY_DEFAULTS },
  platformAliases: {},
};

class Hub {
  constructor({ store, broadcast, dataDir, log, accounts }) {
    this.store = store;
    this.broadcast = typeof broadcast === 'function' ? broadcast : () => {};
    this.dataDir = dataDir || path.join(__dirname, '..', '..', 'data');
    this.configPath = path.join(this.dataDir, 'config.json');
    this.accounts = accounts || null;
    this.rooms = new Map();
    this.config = { ...DEFAULT_CONFIG, overlay: { ...OVERLAY_DEFAULTS, extras: { ...OVERLAY_DEFAULTS.extras } }, platformAliases: {} };
    this.saveTimer = null;
    this.statsTimer = null;
    this.statsDirty = false;
    this.sysSeq = 0;
    this.giftCombos = new Map();
    this.log = log || ((level, msg) => console.log(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] [${level}] ${msg}`));
    this.connectorContext = {
      log: this.log,
      dataDir: this.dataDir,
      getCookie: (platform) => (this.accounts ? this.accounts.getCookie(platform) : ''),
    };
    this.startedAt = Date.now();
    this._loadConfig();
  }

  /* ---------------- 配置持久化 ---------------- */

  _loadConfig() {
    try {
      if (fs.existsSync(this.configPath)) {
        const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
        this.config = { ...DEFAULT_CONFIG, ...raw };
        if (typeof this.config.ingestToken !== 'string') this.config.ingestToken = '';
        if (!Array.isArray(this.config.rooms)) this.config.rooms = [];
        this.config.overlay = normalizeOverlay(this.config.overlay, OVERLAY_DEFAULTS);
        this.config.platformAliases = normalizeAliases(this.config.platformAliases);
      }
    } catch (err) {
      this.log('warn', `读取配置失败，使用空配置：${err.message}`);
      this.config = { ...DEFAULT_CONFIG, rooms: [], overlay: { ...OVERLAY_DEFAULTS, extras: { ...OVERLAY_DEFAULTS.extras } }, platformAliases: {} };
    }
    for (const data of this.config.rooms) {
      if (!data || !PLATFORMS[data.platform] || !data.roomId) continue;
      const room = new Room(data, this);
      room.autoConnect = Boolean(data.autoConnect);
      this.rooms.set(room.key, room);
    }
  }

  saveConfig() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const payload = {
        version: 1,
        ingestToken: this.config.ingestToken || '',
        overlay: this.config.overlay,
        platformAliases: this.config.platformAliases,
        rooms: Array.from(this.rooms.values()).map((r) => ({
          platform: r.platform,
          roomId: r.roomId,
          label: r.label,
          mode: r.mode,
          options: r.options,
          autoConnect: r.autoConnect,
        })),
      };
      fs.writeFileSync(this.configPath, JSON.stringify(payload, null, 2), 'utf8');
    } catch (err) {
      this.log('warn', `保存配置失败：${err.message}`);
    }
  }

  saveConfigDebounced() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveConfig(), 250);
  }

  /** 启动时自动恢复上次处于连接状态的房间 */
  restoreConnections() {
    const targets = Array.from(this.rooms.values()).filter((r) => r.autoConnect);
    targets.forEach((room, i) => {
      setTimeout(() => { room.connect({ silent: true }).catch(() => {}); }, 200 + i * 350);
    });
    return targets.length;
  }

  createConnector(room) {
    return createConnector(room);
  }

  /* ---------------- 全局设置（浮层样式 / 平台别名） ---------------- */

  getSettings() {
    return {
      overlay: {
        ...this.config.overlay,
        types: [...this.config.overlay.types],
        platforms: [...this.config.overlay.platforms],
        extras: { ...this.config.overlay.extras },
      },
      platformAliases: { ...this.config.platformAliases },
      overlayDefaults: { ...OVERLAY_DEFAULTS, extras: { ...OVERLAY_DEFAULTS.extras } },
      overlayThemes: OVERLAY_THEMES,
      overlayTypes: OVERLAY_TYPE_OPTIONS,
      overlayExtras: OVERLAY_EXTRA_OPTIONS,
    };
  }

  /**
   * 更新全局设置。overlay 只覆盖传入字段（缺省沿用当前值）；
   * platformAliases 为整体替换（传 {} 即清空全部别名）。
   */
  updateSettings(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw this._err(400, '参数格式不正确');
    if (patch.overlay !== undefined) {
      if (!patch.overlay || typeof patch.overlay !== 'object' || Array.isArray(patch.overlay)) {
        throw this._err(400, 'overlay 配置格式不正确');
      }
      this.config.overlay = normalizeOverlay(patch.overlay, this.config.overlay);
    }
    if (patch.platformAliases !== undefined) {
      if (!patch.platformAliases || typeof patch.platformAliases !== 'object' || Array.isArray(patch.platformAliases)) {
        throw this._err(400, 'platformAliases 配置格式不正确');
      }
      this.config.platformAliases = normalizeAliases(patch.platformAliases);
    }
    this.saveConfig();
    const settings = this.getSettings();
    this.log('info', '已更新全局设置（浮层样式 / 平台别名）');
    this.broadcast({ type: 'settings', settings });
    return settings;
  }

  /* ---------------- 登录态 ---------------- */

  listAccounts() {
    return this.accounts ? this.accounts.listSafe() : {};
  }

  /** 登录态新增或自动续期后，让该平台使用登录态的在连房间按新凭据重连 */
  handleAccountUpdate(platform) {
    for (const room of this.rooms.values()) {
      if (room.platform !== platform || room.mode !== 'real') continue;
      const wasLive = room.status === 'live' || room.status === 'connecting' || room.status === 'reconnecting';
      if (!wasLive) continue;
      room.disconnect({ silent: true, persist: false })
        .then(() => room.connect({ silent: true }))
        .catch(() => {});
      this.log('info', `登录态已更新，房间 ${room.key} 将使用新凭据重新连接`);
    }
  }

  /* ---------------- 房间管理 ---------------- */

  keyOf(platform, roomId) {
    return `${platform}:${roomId}`;
  }

  listRooms() {
    return Array.from(this.rooms.values()).map((r) => r.toJSON());
  }

  getRoom(key) {
    return this.rooms.get(key) || null;
  }

  addRoom(input = {}) {
    const platform = String(input.platform || '').trim();
    const roomId = String(input.roomId ?? '').trim();
    const label = String(input.label || '').trim().slice(0, 30);
    const mode = String(input.mode || '').trim();
    const options = input.options && typeof input.options === 'object' ? input.options : {};

    if (!PLATFORMS[platform]) throw this._err(400, '不支持的平台');
    if (!roomId) throw this._err(400, '请填写房间号 / 房间标识');
    if (roomId.length > 64) throw this._err(400, '房间号过长');
    if (!PLATFORMS[platform].modes.includes(mode)) throw this._err(400, `${PLATFORMS[platform].name} 不支持该接入方式`);

    const key = this.keyOf(platform, roomId);
    if (this.rooms.has(key)) throw this._err(409, '该平台房间已存在');

    const cleanOptions = {};
    if (typeof options.cookie === 'string' && options.cookie.trim()) {
      cleanOptions.cookie = options.cookie.trim().slice(0, 4000);
    }
    if (typeof options.token === 'string' && options.token.trim()) {
      cleanOptions.token = options.token.trim().slice(0, 128);
    }
    // APP 旁听模式：可选调试端口 / 可执行文件路径 / 是否允许自动拉起 APP
    const appPort = Number(options.appPort);
    if (Number.isInteger(appPort) && appPort >= 1024 && appPort <= 65535) cleanOptions.appPort = appPort;
    if (typeof options.appExe === 'string' && options.appExe.trim()) {
      cleanOptions.appExe = options.appExe.trim().slice(0, 500);
    }
    if (options.autoLaunch === false) cleanOptions.autoLaunch = false;

    const room = new Room({ platform, roomId, label, mode, options: cleanOptions }, this);
    this.rooms.set(key, room);
    this.saveConfigDebounced();
    this.log('info', `新增房间 ${key}（${MODES[mode]?.name || mode}）`);
    return room;
  }

  removeRoom(key) {
    const room = this.rooms.get(key);
    if (!room) throw this._err(404, '房间不存在');
    room.disconnect({ silent: true, persist: false }).catch(() => {});
    this.rooms.delete(key);
    this.store.resetRoom(key);
    clearTimeout(this.saveTimer);
    this.saveConfig();
    this.broadcast({ type: 'roomRemoved', key });
    this.scheduleStats();
  }

  async connectRoom(key) {
    const room = this.rooms.get(key);
    if (!room) throw this._err(404, '房间不存在');
    if (room.status === 'live' || room.status === 'connecting') return room;
    // 不阻塞 HTTP 响应
    room.connect().catch(() => {});
    return room;
  }

  async disconnectRoom(key) {
    const room = this.rooms.get(key);
    if (!room) throw this._err(404, '房间不存在');
    await room.disconnect();
    return room;
  }

  updateRoom(key, patch = {}) {
    const room = this.rooms.get(key);
    if (!room) throw this._err(404, '房间不存在');
    if (typeof patch.label === 'string') room.label = patch.label.trim().slice(0, 30);
    this.saveConfigDebounced();
    this.broadcastRoom(room);
    return room;
  }

  _err(status, message) {
    const e = new Error(message);
    e.status = status;
    return e;
  }

  /* ---------------- 事件处理 ---------------- */

  handleConnectorEvent(room, raw) {
    if (!raw || typeof raw !== 'object') return 'ignored';
    if (this.rooms.get(room.key) !== room) return 'ignored';
    const ev = normalizeEvent(room, raw);
    if (!INGEST_TYPES.has(ev.type)) ev.type = 'danmaku';
    ev.ts = Date.now();
    // 同一连击批次的礼物合并到第一条事件上，数量原地递增而不是逐条刷屏或被去重丢掉
    const combo = this._mergeGiftCombo(ev);
    if (combo.status === 'ignored') return 'ignored';
    if (combo.status === 'merged') {
      if (combo.delta && typeof this.store.updateGiftValue === 'function') {
        this.store.updateGiftValue(combo.event, combo.delta);
      }
      this.broadcast({ type: 'event', event: combo.event, update: true });
      this.scheduleStats();
      return 'merged';
    }
    if (!this.store.push(ev)) return 'dropped';
    this._rememberGiftCombo(ev);
    this.broadcast({ type: 'event', event: ev });
    this.scheduleStats();
    return 'new';
  }

  /** 合并同一组合批次的礼物连击：累计数量只增不减，重复累计值直接忽略 */
  _mergeGiftCombo(ev) {
    if (!ev || ev.type !== 'gift' || !ev.gift || !ev.gift.comboId) return { status: 'new' };
    const key = `${ev.roomKey}|${ev.gift.comboId}`;
    const now = ev.ts || Date.now();
    const rec = this.giftCombos.get(key);
    if (!rec || now - rec.lastAt > GIFT_COMBO_TTL) return { status: 'new' };
    rec.lastAt = now;
    const prev = rec.event;
    if (ev.gift.count <= (prev.gift.count || 1)) return { status: 'ignored' };
    const before = round2(prev.gift.value || 0);
    prev.gift.count = ev.gift.count;
    prev.gift.value = round2((prev.gift.unit || 0) * prev.gift.count);
    prev.content = `送出 ${prev.gift.name} ×${prev.gift.count}`;
    return { status: 'merged', event: prev, delta: round2(prev.gift.value - before) };
  }

  _rememberGiftCombo(ev) {
    if (!ev || ev.type !== 'gift' || !ev.gift || !ev.gift.comboId) return;
    const key = `${ev.roomKey}|${ev.gift.comboId}`;
    this.giftCombos.set(key, { event: ev, lastAt: ev.ts || Date.now() });
    if (this.giftCombos.size <= GIFT_COMBO_MAX) return;
    const cutoff = Date.now() - GIFT_COMBO_TTL;
    for (const [k, rec] of this.giftCombos) {
      if (rec.lastAt < cutoff) this.giftCombos.delete(k);
    }
    while (this.giftCombos.size > GIFT_COMBO_MAX) {
      this.giftCombos.delete(this.giftCombos.keys().next().value);
    }
  }

  pushSystemEvent(room, content) {
    if (!room || this.rooms.get(room.key) !== room) return;
    // 系统提示只做实时展示，不进入统计与回放缓冲，避免污染事件总量、速率与礼物数据
    const ev = {
      id: `sys-${++this.sysSeq}`,
      platform: room.platform,
      roomId: room.roomId,
      roomKey: room.key,
      roomLabel: room.label || PLATFORMS[room.platform]?.name || room.platform,
      type: 'system',
      user: { id: '', name: '聚合台', avatar: '', level: 0, medal: null, guard: null, member: '' },
      content: String(content).slice(0, 200),
      gift: null,
      count: null,
      ts: Date.now(),
    };
    this.broadcast({ type: 'event', event: ev });
  }

  /** 外部采集器推送入口 */
  ingest(payload = {}) {
    const platform = String(payload.platform || '').trim();
    const roomId = String(payload.roomId ?? '').trim();
    if (!PLATFORMS[platform]) throw this._err(400, 'platform 不合法');
    if (!roomId) throw this._err(400, '缺少 roomId');

    const token = String(payload.token || '');
    const globalToken = this.config.ingestToken || '';
    const key = this.keyOf(platform, roomId);
    let room = this.rooms.get(key);

    if (!room) {
      if (payload.autoCreate && !globalToken) {
        room = this.addRoom({ platform, roomId, label: payload.label || '', mode: 'bridge' });
      } else {
        throw this._err(404, globalToken ? '房间不存在或未授权' : '房间不存在（可先创建房间或传 autoCreate: true）');
      }
    } else if (room.mode !== 'bridge') {
      throw this._err(409, '目标房间不是外部推流模式，无法写入');
    }

    const requiredToken = room.options?.token || globalToken;
    if (requiredToken && token !== requiredToken) throw this._err(401, '推流令牌无效');

    const events = Array.isArray(payload.events) ? payload.events : (payload.event ? [payload.event] : []);
    if (!events.length) throw this._err(400, '缺少 events');
    if (events.length > 200) throw this._err(413, '单次最多推送 200 条事件');

    let accepted = 0;
    let skipped = 0;
    for (const raw of events) {
      if (!raw || typeof raw !== 'object') { skipped++; continue; }
      const result = this.handleConnectorEvent(room, raw);
      if (result === 'new' || result === 'merged') accepted++; else skipped++;
    }
    return { accepted, skipped, room: room.toJSON() };
  }

  /* ---------------- 跨平台发送弹幕 ---------------- */

  /** 房间发送用 Cookie：优先房间自带 Cookie，其次平台登录态仓库 */
  cookieForSend(room) {
    const own = room && room.options ? room.options.cookie : '';
    if (typeof own === 'string' && own.trim()) return own.trim();
    return this.accounts ? (this.accounts.getCookie(room.platform) || '') : '';
  }

  /**
   * 同时向多个房间发送一条弹幕。
   * 模拟弹幕 / 外部推流房间做「本地回显」（仅进入聚合台看板与浮层）；
   * 真实房间按平台调用发送接口；不支持的平台返回明确的失败原因。
   */
  async sendDanmaku(payload = {}) {
    const text = normalizeSendText(payload && payload.text);
    if (!text) throw this._err(400, '请输入要发送的弹幕内容');

    let targets = Array.isArray(payload.targets)
      ? payload.targets.map((k) => String(k == null ? '' : k).trim()).filter(Boolean)
      : [];
    if (!targets.length && payload.all) {
      targets = Array.from(this.rooms.values()).filter((r) => getSendCapability(r).supported).map((r) => r.key);
    }
    targets = Array.from(new Set(targets));
    if (!targets.length) throw this._err(400, '请选择要发送的房间');
    if (targets.length > 50) throw this._err(400, '单次最多同时发送到 50 个房间');

    const results = await Promise.all(targets.map(async (key) => {
      const room = this.rooms.get(key);
      const base = {
        key,
        platform: room ? room.platform : '',
        roomId: room ? room.roomId : '',
        label: room ? (room.label || PLATFORMS[room.platform]?.name || room.platform) : key,
      };
      if (!room) return { ...base, ok: false, code: 'NOT_FOUND', message: '房间不存在' };
      const cap = getSendCapability(room);
      if (!cap.supported) return { ...base, ok: false, code: 'UNSUPPORTED', message: cap.reason || '该平台暂不支持直接发送' };
      if (cap.local) {
        const r = this.handleConnectorEvent(room, {
          type: 'danmaku',
          content: text,
          user: { id: 'self', name: '聚合台' },
          ts: Date.now(),
        });
        if (r !== 'new') {
          return { ...base, ok: false, code: 'DROPPED', message: '内容与 2.5 秒内的上一条相同，已被本地去重忽略' };
        }
        return { ...base, ok: true, local: true, message: '已回显到聚合台（本地房间，不会发送到外部平台）' };
      }
      try {
        const res = await sendToRoom(room, text, { cookie: this.cookieForSend(room), log: this.log });
        if (res && res.ok) return { ...base, ok: true, message: res.message || '已发送' };
        return { ...base, ok: false, code: (res && res.code) || 'FAILED', message: (res && res.message) || '发送失败' };
      } catch (err) {
        return { ...base, ok: false, code: 'ERROR', message: err && err.message ? err.message : String(err) };
      }
    }));

    const sent = results.filter((r) => r.ok).length;
    const failed = results.length - sent;
    const brief = Array.from(text).slice(0, 24).join('');
    this.log('info', `发送弹幕「${brief}${Array.from(text).length > 24 ? '…' : ''}」：成功 ${sent} / 失败 ${failed}`);
    return { ok: failed === 0, text, total: results.length, sent, failed, results };
  }

  /* ---------------- 广播 ---------------- */

  broadcastRoom(room) {
    if (!room) return;
    this.broadcast({ type: 'room', room: room.toJSON() });
  }

  scheduleStats() {
    this.statsDirty = true;
    if (this.statsTimer) return;
    this.statsTimer = setTimeout(() => {
      this.statsTimer = null;
      if (!this.statsDirty) return;
      this.statsDirty = false;
      this.broadcast({ type: 'stats', stats: this.store.stats() });
    }, 700);
  }

  snapshot() {
    return {
      now: Date.now(),
      startedAt: this.startedAt,
      rooms: this.listRooms(),
      events: this.store.recent(160),
      stats: this.store.stats(),
      platforms: Object.values(PLATFORMS),
      modes: MODES,
      settings: this.getSettings(),
      accounts: this.listAccounts(),
      sendCapabilities: SEND_CAPABILITIES,
      sendLimit: MAX_SEND_TEXT,
    };
  }

  /* ---------------- 生命周期 ---------------- */

  async shutdown() {
    clearTimeout(this.saveTimer);
    clearTimeout(this.statsTimer);
    await Promise.all(Array.from(this.rooms.values()).map((r) => r.disconnect({ silent: true, persist: false }).catch(() => {})));
    this.saveConfig();
  }
}

module.exports = { Hub, EVENT_TYPES };
