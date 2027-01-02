'use strict';

const { EventEmitter } = require('events');
const { PLATFORMS } = require('./platforms');

const GUARD_NAMES = ['', '舰长', '提督', '总督'];

/** 头像仅接受 http(s) 图片或常见位图/SVG 的 data URI，避免 javascript: 等注入 */
function normalizeAvatar(raw) {
  const value = String(raw == null ? '' : raw).trim();
  if (!value || value.length > 2048) return '';
  if (value.startsWith('//')) return `https:${value}`;
  if (/^https?:\/\//i.test(value)) return value;
  if (/^data:image\/(png|jpe?g|webp|gif|svg\+xml)[;,]?/i.test(value)) return value;
  return '';
}

/** 舰长 / 贵族：支持 1-3 级别数字、级别名称字符串或 { level, name } */
function normalizeGuard(raw) {
  if (!raw) return null;
  let level = 0;
  let name = '';
  if (typeof raw === 'number' || typeof raw === 'string') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 1 && n <= 3) {
      level = Math.round(n);
      name = GUARD_NAMES[level];
    } else if (typeof raw === 'string' && raw.trim()) {
      level = 1;
      name = raw.trim().slice(0, 6);
    }
  } else if (typeof raw === 'object') {
    level = Math.min(3, Math.max(1, Math.round(Number(raw.level) || 1)));
    name = String(raw.name == null ? '' : raw.name).trim().slice(0, 6) || GUARD_NAMES[level];
  }
  return level ? { level, name } : null;
}

/** 会员标识：true → “会员”，字符串 / { name } 取其文本 */
function normalizeMember(raw) {
  if (!raw) return '';
  if (typeof raw === 'object') return String(raw.name == null ? '' : raw.name).trim().slice(0, 8);
  if (raw === true) return '会员';
  return String(raw).trim().slice(0, 8);
}

/** 将各平台连接器的原始事件统一为内部事件模型 */
function normalizeEvent(room, raw) {
  const user = raw.user || {};
  const type = raw.type || 'danmaku';
  const event = {
    id: raw.id || '',
    platform: room.platform,
    roomId: room.roomId,
    roomKey: room.key,
    roomLabel: room.label || PLATFORMS[room.platform]?.name || room.platform,
    type,
    user: {
      id: String(user.id ?? ''),
      name: String(user.name ?? '匿名用户').slice(0, 40),
      avatar: normalizeAvatar(user.avatar),
      level: Math.max(0, Math.min(999, Math.floor(Number(user.level) || 0))),
      medal: user.medal && user.medal.name ? { name: String(user.medal.name).slice(0, 12), level: Math.max(0, Math.min(999, Math.floor(Number(user.medal.level) || 0))) } : null,
      guard: normalizeGuard(user.guard),
      member: normalizeMember(user.member),
    },
    content: String(raw.content ?? '').slice(0, 300),
    gift: null,
    count: raw.count != null ? Number(raw.count) : null,
    ts: Number(raw.ts) || Date.now(),
  };
  if (type === 'gift' || type === 'superchat') {
    const g = raw.gift || {};
    const count = Math.max(1, Number(g.count || 1));
    const unit = Math.max(0, Number(g.unit ?? g.value ?? 0));
    event.gift = {
      name: String(g.name || (type === 'superchat' ? '醒目留言' : '礼物')).slice(0, 30),
      count,
      unit,
      value: Math.round(unit * count * 100) / 100,
    };
    // 连击批次号：同一批次内的多次投喂在 Hub 中合并为一条事件并递增数量
    if (type === 'gift' && g.comboId) event.gift.comboId = String(g.comboId).slice(0, 120);
  }
  if (raw.content) event.content = String(raw.content).slice(0, 300);
  return event;
}

class Room extends EventEmitter {
  constructor(data, hub) {
    super();
    this.hub = hub;
    this.platform = data.platform;
    this.roomId = String(data.roomId);
    this.key = `${this.platform}:${this.roomId}`;
    this.label = data.label || '';
    this.mode = data.mode || 'demo';
    this.options = data.options && typeof data.options === 'object' ? data.options : {};
    this.status = 'idle';
    this.detail = '';
    this.error = null;
    this.meta = { title: '', online: null, avatar: '', uid: '' };
    this.connectedAt = null;
    this.autoConnect = false;
    this.connector = null;
    this.retries = 0;
    this.retryTimer = null;
    this.manualClose = false;
  }

  toJSON() {
    return {
      key: this.key,
      platform: this.platform,
      roomId: this.roomId,
      label: this.label,
      mode: this.mode,
      status: this.status,
      detail: this.detail,
      error: this.error,
      meta: this.meta,
      autoConnect: this.autoConnect,
      connectedAt: this.connectedAt,
      stats: this.hub.store.roomStats(this.key),
    };
  }

  _setStatus(status, detail = '', error = null) {
    this.status = status;
    this.detail = detail;
    if (error !== undefined) this.error = error;
    this.hub.broadcastRoom(this);
  }

  _disposeConnector() {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.connector) {
      const c = this.connector;
      this.connector = null;
      try { c.removeAllListeners(); c.disconnect(); } catch (_) { /* noop */ }
    }
  }

  async connect({ silent = false } = {}) {
    if (this.status === 'live' || this.status === 'connecting') return;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this._disposeConnector();
    this.autoConnect = true;
    this.error = null;
    this.manualClose = false;
    this._setStatus('connecting', '正在建立连接');

    let Connector;
    try {
      Connector = this.hub.createConnector(this);
    } catch (err) {
      this._fail(err);
      return;
    }

    const connector = new Connector(this, this.hub.connectorContext);
    this.connector = connector;

    connector.on('event', (raw) => {
      try {
        this.hub.handleConnectorEvent(this, raw);
      } catch (err) {
        this.hub.log('warn', `事件处理失败: ${err.message}`);
      }
    });
    connector.on('meta', (meta) => {
      if (meta && typeof meta === 'object') {
        this.meta = { ...this.meta, ...meta };
        this.hub.broadcastRoom(this);
      }
    });
    connector.on('status', ({ status, detail, error }) => {
      if (this.connector !== connector) return;
      if (status) this._setStatus(status, detail || '', error === undefined ? undefined : error);
    });
    connector.on('close', ({ fatal = false, reason = '' } = {}) => {
      if (this.connector !== connector) return;
      this._onConnectorClosed(connector, { fatal, reason });
    });

    try {
      await connector.connect();
      if (this.connector !== connector) return;
      this.retries = 0;
      this.connectedAt = Date.now();
      const liveDetail = this.detail && this.detail !== '正在建立连接' ? this.detail : '已连接';
      this._setStatus('live', liveDetail, null);
      if (!silent) this.hub.pushSystemEvent(this, '直播间已连接' + (this.meta.title ? `：${this.meta.title}` : ''));
      this._save();
    } catch (err) {
      if (this.connector !== connector) return;
      this._fail(err);
    }
  }

  _fail(err) {
    const message = err && err.message ? err.message : String(err);
    const fatal = !err || err.fatal !== false;
    this._disposeConnector();
    this.connectedAt = null;
    this.error = message;
    if (!fatal && this.autoConnect && this.retries < 4) {
      this._scheduleReconnect(message);
      return;
    }
    this.autoConnect = false;
    this._setStatus('error', message, message);
    this.hub.pushSystemEvent(this, `连接失败：${message}`);
    this._save();
  }

  _onConnectorClosed(connector, { fatal, reason }) {
    if (this.connector !== connector) return;
    this._disposeConnector();
    this.connectedAt = null;
    if (this.manualClose || !this.autoConnect) {
      this._setStatus('idle', '已断开', null);
      return;
    }
    if (fatal) {
      this.autoConnect = false;
      this.error = reason || '连接已断开';
      this._setStatus('error', this.error, this.error);
      return;
    }
    if (this.retries < 4) {
      this._scheduleReconnect(reason || '连接中断');
    } else {
      this.autoConnect = false;
      this.error = reason || '重连次数过多';
      this._setStatus('error', this.error, this.error);
    }
  }

  _scheduleReconnect(reason) {
    const attempt = ++this.retries;
    const delay = Math.min(30000, 1000 * Math.pow(2, attempt - 1)) + Math.floor(Math.random() * 400);
    this._setStatus('reconnecting', `${reason}，${Math.round(delay / 1000)} 秒后第 ${attempt} 次重连`);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      if (!this.autoConnect) return;
      this.status = 'idle';
      this.connect({ silent: true });
    }, delay);
  }

  async disconnect({ silent = false, persist = true } = {}) {
    this.manualClose = true;
    this.autoConnect = false;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const wasActive = this.status === 'live' || this.status === 'connecting' || this.status === 'reconnecting';
    this._disposeConnector();
    this.connectedAt = null;
    this.retries = 0;
    this.error = null;
    this._setStatus('idle', '', null);
    if (!silent && wasActive) this.hub.pushSystemEvent(this, '已断开连接');
    if (persist) this._save();
  }

  _save() { this.hub.saveConfigDebounced(); }
}

module.exports = { Room, normalizeEvent };
