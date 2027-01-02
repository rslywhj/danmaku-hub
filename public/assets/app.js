/* global window, document, WebSocket, ResizeObserver */
(function () {
  'use strict';

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const MONO = '"JetBrains Mono","Cascadia Mono",Consolas,monospace';

  // 浮层默认值与主题清单（快照会带服务端的权威版本，这里是首屏兜底）
  const FALLBACK_OVERLAY = {
    theme: 'glass', size: 22, bgOpacity: 0.66, radius: 12, width: 640, layout: 'stack',
    align: 'left', position: 'bottom', max: 7, ttl: 16000, anim: 'slide',
    badge: true, types: ['danmaku', 'gift', 'superchat'], platforms: [], keyword: '',
    extras: { avatar: false, medal: false, guard: false, member: false, wealth: false },
  };
  const FALLBACK_EXTRAS = [
    { id: 'avatar', name: '头像' },
    { id: 'medal', name: '粉丝团' },
    { id: 'guard', name: '舰长' },
    { id: 'member', name: '会员' },
    { id: 'wealth', name: '财富等级' },
  ];
  const FALLBACK_THEMES = [
    { id: 'glass', name: '玻璃', desc: '深色半透明，百搭耐看' },
    { id: 'neon', name: '霓虹', desc: '平台色发光描边，科技感' },
    { id: 'bubble', name: '气泡', desc: '大圆角胶囊，轻松活泼' },
    { id: 'minimal', name: '极简', desc: '无底框描边文字，画面更干净' },
    { id: 'light', name: '浅色', desc: '白色卡片，适合明亮画面' },
  ];
  const FALLBACK_TYPES = [
    { id: 'danmaku', name: '弹幕' }, { id: 'gift', name: '礼物' }, { id: 'superchat', name: '醒目留言' },
    { id: 'enter', name: '进场' }, { id: 'follow', name: '关注' }, { id: 'like', name: '点赞' }, { id: 'share', name: '分享' },
  ];
  // 跨平台发送能力兜底（快照会带服务端权威版本）
  const FALLBACK_SEND_CAPS = {
    bilibili: { supported: true, requireLogin: true, maxLength: 20, note: '需要已登录的 B 站账号；单条最多 20 个字符' },
    douyu: { supported: true, requireLogin: true, maxLength: 40, note: '需要已登录的斗鱼网页账号' },
    kuaishou: { supported: true, requireLogin: true, maxLength: 40, note: '需要已登录的快手网页账号' },
    douyin: { supported: false, reason: '抖音网页端发送受设备指纹与签名风控限制，暂不支持直接发送，请在抖音直播间内手动发送' },
    huya: { supported: false, reason: '虎牙发送弹幕走登录态 RPC，协议未公开且易变，暂不支持直接发送，请在虎牙直播间内手动发送' },
    xiaohongshu: { supported: false, reason: '小红书发送弹幕需要额外签名接口，暂不支持直接发送，请在小红书直播间内手动发送' },
    weixin: { supported: false, reason: '视频号没有可用的网页端发送接口，暂不支持直接发送' },
    bridge: { supported: false, reason: '自定义接入房间只接受外部推流' },
  };
  const SEND_SELECT_KEY = 'danmakuHub.sendTargets';

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function fmtTime(ts) {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function fmtInt(n) {
    return (Number(n) || 0).toLocaleString('zh-CN');
  }

  function fmtMoney(v) {
    v = Number(v) || 0;
    if (v >= 100000) return '¥' + (v / 10000).toFixed(0) + '万';
    if (v >= 10000) return '¥' + (v / 10000).toFixed(1).replace(/\.0$/, '') + '万';
    if (v >= 10) return '¥' + Math.round(v).toLocaleString('zh-CN');
    return '¥' + (Math.round(v * 100) / 100).toString();
  }

  const state = {
    rooms: new Map(),
    events: [],
    platforms: new Map(),
    modes: {},
    stats: null,
    filters: { type: 'all', platforms: new Set(), keyword: '' },
    paused: false,
    pending: [],
    follow: true,
    wsOnline: false,
    roomsSig: '',
    chipsSig: '',
    accounts: {},
    qr: { key: '', timer: null, polling: false },
    browserLogin: { platform: '', timer: null, polling: false, starting: false },
    modal: { platform: 'bilibili', mode: 'demo', appPort: '', submitting: false },
    settings: {
      overlay: { ...FALLBACK_OVERLAY, types: [...FALLBACK_OVERLAY.types], platforms: [], extras: { ...FALLBACK_OVERLAY.extras } },
      platformAliases: {},
      overlayDefaults: FALLBACK_OVERLAY,
      overlayThemes: FALLBACK_THEMES,
      overlayTypes: FALLBACK_TYPES,
      overlayExtras: FALLBACK_EXTRAS,
    },
    styleDraft: null,
    previewReady: false,
    chartRaf: 0,
    sendCaps: FALLBACK_SEND_CAPS,
    send: { selected: new Set(), sending: false },
  };

  const els = {};

  function platformOf(id) {
    const base = state.platforms.get(id) || { id, name: id, short: id, color: '#94a3b8', abbr: '?', modes: [] };
    const alias = state.settings.platformAliases && state.settings.platformAliases[id];
    return alias ? { ...base, short: alias } : base;
  }

  function applySettingsLocal(settings) {
    if (!settings || typeof settings !== 'object') return;
    const ov = settings.overlay || {};
    state.settings = {
      overlay: {
        ...FALLBACK_OVERLAY,
        ...ov,
        types: [...(ov.types || FALLBACK_OVERLAY.types)],
        platforms: [...(ov.platforms || [])],
        extras: { ...FALLBACK_OVERLAY.extras, ...(ov.extras || {}) },
      },
      platformAliases: { ...(settings.platformAliases || {}) },
      overlayDefaults: { ...FALLBACK_OVERLAY, ...(settings.overlayDefaults || {}) },
      overlayThemes: Array.isArray(settings.overlayThemes) && settings.overlayThemes.length ? settings.overlayThemes : FALLBACK_THEMES,
      overlayTypes: Array.isArray(settings.overlayTypes) && settings.overlayTypes.length ? settings.overlayTypes : FALLBACK_TYPES,
      overlayExtras: Array.isArray(settings.overlayExtras) && settings.overlayExtras.length ? settings.overlayExtras : FALLBACK_EXTRAS,
    };
  }

  /** 别名变化后，刷新看板上所有用到平台简称的视图 */
  function refreshAliasViews() {
    state.roomsSig = '';
    state.chipsSig = '';
    renderRoomList(true);
    renderChips(true);
    renderFeed();
    renderInsights();
  }

  function modeName(mode) {
    return state.modes[mode]?.name || mode;
  }

  /* ---------------- WebSocket ---------------- */

  let ws = null;
  let reconnectTimer = null;

  function connectWS() {
    clearTimeout(reconnectTimer);
    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
    try {
      ws = new WebSocket(`${proto}://${window.location.host}/ws`);
    } catch (_) {
      scheduleReconnect();
      return;
    }
    ws.onopen = () => setOnline(true);
    ws.onmessage = (evt) => {
      let msg;
      try { msg = JSON.parse(evt.data); } catch (_) { return; }
      handleMessage(msg);
    };
    ws.onclose = () => {
      setOnline(false);
      scheduleReconnect();
    };
    ws.onerror = () => {
      try { ws.close(); } catch (_) { /* noop */ }
    };
  }

  function scheduleReconnect() {
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectWS, 1400);
  }

  function setOnline(online) {
    state.wsOnline = online;
    const pill = els.livePill;
    if (!pill) return;
    pill.classList.toggle('online', online);
    pill.classList.toggle('offline', !online);
    els.liveText.textContent = online ? '实时连接' : '连接断开';
  }

  function handleMessage(msg) {
    if (!msg || !msg.type) return;
    switch (msg.type) {
      case 'snapshot': applySnapshot(msg.state); break;
      case 'event': onEvent(msg.event, Boolean(msg.update)); break;
      case 'room': onRoom(msg.room); break;
      case 'roomRemoved':
        state.rooms.delete(msg.key);
        renderRoomList(true);
        renderChips();
        refreshSendModalIfOpen();
        break;
      case 'stats': applyStats(msg.stats); break;
      case 'settings':
        applySettingsLocal(msg.settings);
        refreshAliasViews();
        break;
      case 'cleared':
        state.events = [];
        renderFeed();
        break;
      case 'accounts':
        state.accounts = msg.accounts || {};
        refreshSendModalIfOpen();
        if (!els.addModal || els.addModal.classList.contains('hidden')) break;
        renderAccountBox();
        break;
      default: break;
    }
  }

  function applySnapshot(snap) {
    state.rooms = new Map();
    for (const room of snap.rooms || []) state.rooms.set(room.key, room);
    state.platforms = new Map();
    for (const p of snap.platforms || []) state.platforms.set(p.id, p);
    state.modes = snap.modes || {};
    state.accounts = snap.accounts || {};
    state.sendCaps = snap.sendCapabilities || FALLBACK_SEND_CAPS;
    if (snap.settings) applySettingsLocal(snap.settings);
    state.events = Array.isArray(snap.events) ? snap.events.slice() : [];
    state.stats = snap.stats || null;
    mergeStatsIntoRooms(state.stats);
    renderRoomList(true);
    renderChips();
    renderFeed();
    renderMetrics();
    renderInsights();
    renderChart();
    refreshSendModalIfOpen();
  }

  function mergeStatsIntoRooms(stats) {
    if (!stats || !stats.byRoom) return;
    for (const room of state.rooms.values()) {
      const rs = stats.byRoom[room.key];
      if (rs) room.stats = rs;
    }
  }

  function applyStats(stats) {
    state.stats = stats;
    mergeStatsIntoRooms(stats);
    updateRoomNumbers();
    updateChipCounts();
    renderMetrics();
    renderInsights();
    renderChart();
    const sig = roomsSignature();
    if (sig !== state.roomsSig) renderRoomList(true);
  }

  /* ---------------- Room ---------------- */

  function roomsSignature() {
    return Array.from(state.rooms.values()).map((r) => [
      r.key, r.status, r.detail || '', r.error || '', r.label || '', r.mode,
      r.meta && r.meta.title ? r.meta.title : '', r.stats ? r.stats.danmaku : 0, r.stats ? r.stats.giftValue : 0,
    ].join('|')).join('||');
  }

  function onRoom(room) {
    if (!room || !room.key) return;
    const prev = state.rooms.get(room.key);
    state.rooms.set(room.key, room);
    if (!prev) {
      renderRoomList(true);
      renderChips();
      refreshSendModalIfOpen();
      return;
    }
    // 状态变化时立即刷新；仅统计数字变化交给 updateRoomNumbers
    const sig = roomsSignature();
    if (sig !== state.roomsSig) renderRoomList(true);
  }

  function statusView(room) {
    switch (room.status) {
      case 'live':
        return { text: room.detail && room.detail !== '已连接' ? `已连接 · ${room.detail}` : '已连接', title: room.detail || '已连接' };
      case 'connecting':
        return { text: room.detail || '连接中…', title: room.detail || '连接中' };
      case 'reconnecting':
        return { text: room.detail || '重连中…', title: room.detail || '重连中' };
      case 'error':
        return { text: '连接异常', title: room.error || '连接异常' };
      default:
        return { text: '未连接', title: '未连接' };
    }
  }

  function renderRoomList(force) {
    const sig = roomsSignature();
    if (!force && sig === state.roomsSig) return;
    state.roomsSig = sig;
    const list = els.roomList;
    if (!list) return;
    if (!state.rooms.size) {
      list.innerHTML = '<div class="rooms-empty"><p>还没有直播源</p><span>点击上方「添加房间」接入第一个平台</span></div>';
      updateRoomsFoot();
      return;
    }
    const html = [];
    for (const room of state.rooms.values()) {
      const pf = platformOf(room.platform);
      const st = room.stats || { danmaku: 0, giftValue: 0 };
      const sv = statusView(room);
      const title = (room.meta && room.meta.title) || '';
      const name = room.label || `${pf.name} · ${room.roomId}`;
      const metaTitle = title || (room.mode === 'demo' ? '模拟生成的事件流' : room.mode === 'bridge' ? '等待外部采集器推送' : '未获取到直播间标题');
      const active = room.status === 'live' || room.status === 'connecting' || room.status === 'reconnecting';
      const toggleAction = active ? 'disconnect' : 'connect';
      const toggleText = active ? '断开' : (room.status === 'error' ? '重试' : '连接');
      html.push(`
        <div class="room-card status-${esc(room.status)}" data-key="${esc(room.key)}" style="--pc:${esc(pf.color)}">
          <div class="room-top">
            <span class="p-badge">${esc(pf.abbr)}</span>
            <div class="room-info">
              <div class="room-name" title="${esc(name)}">${esc(name)}</div>
              <div class="room-sub">${esc(pf.short)} · ${esc(room.roomId)}</div>
            </div>
            <button class="icon-btn" data-action="remove" title="移除房间"><svg><use href="#i-trash"/></svg></button>
          </div>
          <div class="room-meta">
            <span class="room-title" title="${esc(metaTitle)}">${esc(metaTitle)}</span>
            <span class="mode-tag mode-${esc(room.mode)}">${esc(modeName(room.mode))}</span>
          </div>
          <div class="room-status" title="${esc(sv.title)}">
            <span class="s-dot"></span><span class="s-text">${esc(sv.text)}</span>
          </div>
          ${room.status === 'error' && room.error ? `<div class="room-err" title="${esc(room.error)}">${esc(room.error)}</div>` : ''}
          <div class="room-foot">
            <div class="room-nums">
              <span>弹幕<b data-f="danmaku">${fmtInt(st.danmaku)}</b></span>
              <span class="gift">礼物<b data-f="gift">${fmtMoney(st.giftValue)}</b></span>
            </div>
            <button class="room-toggle" data-action="${toggleAction}">${toggleText}</button>
          </div>
        </div>`);
    }
    list.innerHTML = html.join('');
    updateRoomsFoot();
  }

  function updateRoomNumbers() {
    for (const room of state.rooms.values()) {
      const card = els.roomList?.querySelector(`.room-card[data-key="${cssEscape(room.key)}"]`);
      if (!card) continue;
      const st = room.stats || { danmaku: 0, giftValue: 0 };
      const d = card.querySelector('[data-f="danmaku"]');
      const g = card.querySelector('[data-f="gift"]');
      if (d) d.textContent = fmtInt(st.danmaku);
      if (g) g.textContent = fmtMoney(st.giftValue);
    }
  }

  function updateRoomsFoot() {
    if (!els.roomsFoot) return;
    let online = 0;
    for (const r of state.rooms.values()) if (r.status === 'live') online++;
    els.roomsFoot.textContent = `共 ${state.rooms.size} 个房间 · ${online} 个在线`;
  }

  function cssEscape(str) {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(str);
    return String(str).replace(/["\\]/g, '\\$&');
  }

  async function roomAction(key, action) {
    const room = state.rooms.get(key);
    if (!room) return;
    try {
      if (action === 'remove') {
        const name = room.label || `${platformOf(room.platform).name} · ${room.roomId}`;
        const res = await fetch(`/api/rooms/${encodeURIComponent(key)}`, { method: 'DELETE' });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || '移除失败');
        state.rooms.delete(key);
        state.filters.platforms.delete(room.platform);
        renderRoomList(true);
        renderChips(true);
        toast(`已移除「${name}」`, 'ok');
      } else if (action === 'connect') {
        const res = await fetch(`/api/rooms/${encodeURIComponent(key)}/connect`, { method: 'POST' });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || '连接失败');
      } else if (action === 'disconnect') {
        const res = await fetch(`/api/rooms/${encodeURIComponent(key)}/disconnect`, { method: 'POST' });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || '断开失败');
      }
    } catch (err) {
      toast(err.message || '操作失败', 'err');
    }
  }

  /* ---------------- Platform chips ---------------- */

  function platformCounts() {
    const counts = new Map();
    for (const room of state.rooms.values()) {
      const st = room.stats || { total: 0 };
      counts.set(room.platform, (counts.get(room.platform) || 0) + (st.total || 0));
    }
    return counts;
  }

  function chipsSignature() {
    const present = Array.from(new Set(Array.from(state.rooms.values()).map((r) => r.platform)));
    return present.join(',') + '#' + Array.from(state.filters.platforms).sort().join(',');
  }

  function renderChips(force) {
    const el = els.platformChips;
    if (!el) return;
    // 清理已不存在平台的选中状态
    const present = new Set(Array.from(state.rooms.values()).map((r) => r.platform));
    for (const p of Array.from(state.filters.platforms)) {
      if (!present.has(p)) state.filters.platforms.delete(p);
    }
    const sig = chipsSignature();
    if (!force && sig === state.chipsSig) { updateChipCounts(); return; }
    state.chipsSig = sig;

    const order = Array.from(state.platforms.keys());
    const presentList = order.filter((p) => present.has(p));
    const allActive = state.filters.platforms.size === 0;
    const parts = [
      `<button class="chip all-chip ${allActive ? 'active' : ''}" data-platform="__all__"><i></i>全部平台<b data-count="all">0</b></button>`,
    ];
    for (const pid of presentList) {
      const pf = platformOf(pid);
      const active = state.filters.platforms.has(pid);
      parts.push(`<button class="chip ${active ? 'active' : ''}" data-platform="${esc(pid)}" style="--pc:${esc(pf.color)}"><i></i>${esc(pf.short)}<b data-count="${esc(pid)}">0</b></button>`);
    }
    el.innerHTML = parts.join('');
    updateChipCounts();
  }

  function updateChipCounts() {
    const el = els.platformChips;
    if (!el) return;
    const counts = platformCounts();
    let total = 0;
    for (const n of counts.values()) total += n;
    const allB = el.querySelector('[data-count="all"]');
    if (allB) allB.textContent = fmtInt(total);
    for (const [pid, n] of counts) {
      const b = el.querySelector(`[data-count="${cssEscape(pid)}"]`);
      if (b) b.textContent = fmtInt(n);
    }
  }

  /* ---------------- Feed ---------------- */

  function passesFilter(ev) {
    const f = state.filters;
    if (f.type === 'danmaku' && ev.type !== 'danmaku') return false;
    if (f.type === 'gift' && ev.type !== 'gift' && ev.type !== 'superchat') return false;
    if (f.type === 'interact' && !['enter', 'follow', 'like', 'share'].includes(ev.type)) return false;
    if (f.type === 'system' && ev.type !== 'system') return false;
    if (f.platforms.size && !f.platforms.has(ev.platform)) return false;
    if (f.keyword) {
      const k = f.keyword;
      const hay = `${ev.content || ''} ${ev.user?.name || ''}`.toLowerCase();
      if (!hay.includes(k)) return false;
    }
    return true;
  }

  const ACTION_ICONS = { like: 'i-heart', enter: 'i-enter', follow: 'i-userplus', share: 'i-share' };

  function createMsgNode(ev) {
    const pf = platformOf(ev.platform);
    const row = document.createElement('div');
    row.className = `msg type-${ev.type}`;
    row.dataset.id = ev.id || '';

    const time = document.createElement('span');
    time.className = 'msg-time';
    time.textContent = fmtTime(ev.ts);
    row.appendChild(time);

    if (ev.type === 'system') {
      row.classList.add('msg-system');
      const dot = document.createElement('span');
      dot.className = 'sys-dot';
      const lineL = document.createElement('span');
      lineL.className = 'sys-line';
      const text = document.createElement('span');
      text.className = 'sys-text';
      text.textContent = ev.content || '';
      const lineR = document.createElement('span');
      lineR.className = 'sys-line';
      row.insertBefore(dot, time);
      row.appendChild(lineL);
      row.appendChild(text);
      row.appendChild(lineR);
      return row;
    }

    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.style.setProperty('--pc', pf.color);
    badge.textContent = pf.short || pf.name;
    row.appendChild(badge);

    // 舰长 / 提督 / 总督：身份徽章 + 整行高亮边框
    const guard = ev.user && ev.user.guard;
    if (guard) {
      const gLevel = Math.min(3, Math.max(1, Math.round(Number(guard.level) || 1)));
      row.classList.add(`guard-${gLevel}`);
      const chip = document.createElement('span');
      chip.className = `guard g${gLevel}`;
      chip.textContent = guard.name || ['', '舰长', '提督', '总督'][gLevel];
      row.appendChild(chip);
    }

    if (ev.type === 'gift' || ev.type === 'superchat') {
      row.className += ' msg-gift';
      const user = ev.user || {};
      const gift = ev.gift || { name: '礼物', count: 1, value: 0 };
      const isSc = ev.type === 'superchat';
      const ic = document.createElement('span');
      ic.className = 'gift-ic';
      ic.innerHTML = `<svg><use href="#${isSc ? 'i-chat' : 'i-gift'}"/></svg>`;
      row.appendChild(ic);

      const main = document.createElement('div');
      main.className = 'gift-main';
      if (!isSc) {
        const u = document.createElement('span');
        u.className = 'msg-user';
        u.textContent = user.name || '匿名用户';
        main.appendChild(u);
        const t = document.createElement('span');
        t.className = 'gift-text';
        t.innerHTML = `送出 <b>${esc(gift.name)}</b> ×${esc(gift.count)}`;
        main.appendChild(t);
      } else {
        const tag = document.createElement('span');
        tag.className = 'sc-tag';
        tag.textContent = 'SC';
        main.appendChild(tag);
        const u = document.createElement('span');
        u.className = 'msg-user';
        u.textContent = user.name || '匿名用户';
        main.appendChild(u);
        const t = document.createElement('span');
        t.className = 'gift-text';
        t.innerHTML = `发送醒目留言 <b>${esc(gift.name)}</b>`;
        main.appendChild(t);
        if (ev.content) {
          const c = document.createElement('span');
          c.className = 'gift-text';
          c.textContent = `「${ev.content}」`;
          main.appendChild(c);
        }
      }
      row.appendChild(main);

      const val = document.createElement('span');
      val.className = 'gift-val';
      val.textContent = fmtMoney(gift.value != null ? gift.value : (gift.unit || 0) * (gift.count || 1));
      row.appendChild(val);
      return row;
    }

    if (['like', 'enter', 'follow', 'share'].includes(ev.type)) {
      row.className += ' msg-action';
      const ic = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      ic.setAttribute('class', 'act-icon');
      const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
      use.setAttribute('href', `#${ACTION_ICONS[ev.type]}`);
      ic.appendChild(use);
      row.appendChild(ic);

      const body = document.createElement('span');
      body.className = 'msg-body';
      const u = document.createElement('span');
      u.className = 'msg-user';
      u.textContent = ev.user?.name || '匿名用户';
      body.appendChild(u);
      const t = document.createElement('span');
      t.className = 'msg-text';
      t.textContent = ev.content || '';
      body.appendChild(t);
      row.appendChild(body);
      return row;
    }

    // 普通弹幕
    const body = document.createElement('span');
    body.className = 'msg-body';
    if (ev.user?.medal?.name) {
      const medal = document.createElement('span');
      medal.className = 'medal';
      medal.textContent = `${ev.user.medal.name} ${ev.user.medal.level || ''}`.trim();
      row.appendChild(medal);
    }
    const u = document.createElement('span');
    u.className = 'msg-user' + (ev.user?.level >= 20 ? ' lv' : '');
    if (ev.user?.level >= 20) u.dataset.level = ev.user.level;
    u.textContent = ev.user?.name || '匿名用户';
    body.appendChild(u);
    const t = document.createElement('span');
    t.className = 'msg-text';
    t.textContent = ev.content || '';
    body.appendChild(t);
    row.appendChild(body);
    return row;
  }

  function feedIsEmpty() {
    return els.feed.children.length === 0;
  }

  function updateFeedMeta(visibleCount) {
    const total = state.events.length;
    els.feedCount.textContent = state.filters.type === 'all' && !state.filters.platforms.size && !state.filters.keyword
      ? `${fmtInt(total)} 条` : `${fmtInt(visibleCount)} / ${fmtInt(total)} 条`;
    els.emptyFeed.classList.toggle('show', visibleCount === 0);
  }

  function renderFeed() {
    const feed = els.feed;
    feed.innerHTML = '';
    const filtered = state.events.filter(passesFilter).slice(-260);
    const frag = document.createDocumentFragment();
    for (const ev of filtered) frag.appendChild(createMsgNode(ev));
    feed.appendChild(frag);
    updateFeedMeta(filtered.length);
    if (state.follow) scrollToBottom();
    els.jumpLatest.classList.toggle('hidden', state.follow || !filtered.length);
    window.requestAnimationFrame(renderChart);
  }

  function appendEventDom(ev) {
    if (!passesFilter(ev)) { updateFeedMeta(els.feed.children.length); return; }
    els.feed.appendChild(createMsgNode(ev));
    while (els.feed.children.length > 260) els.feed.removeChild(els.feed.firstChild);
    updateFeedMeta(els.feed.children.length);
    if (state.follow) scrollToBottom();
    else els.jumpLatest.classList.remove('hidden');
  }

  function scrollToBottom() {
    const wrap = els.feedWrap;
    window.requestAnimationFrame(() => { wrap.scrollTop = wrap.scrollHeight; });
  }

  function findFeedNode(id) {
    if (!id) return null;
    for (const node of els.feed.children) {
      if (node.dataset.id === id) return node;
    }
    return null;
  }

  function onEvent(ev, isUpdate) {
    if (!ev || !ev.type) return;
    if (isUpdate) {
      // 连击礼物合并更新：按事件 id 原地替换行，数量/金额递增，不新增刷屏
      const idx = ev.id ? state.events.findIndex((e) => e.id === ev.id) : -1;
      if (idx >= 0) state.events[idx] = ev;
      const pidx = ev.id ? state.pending.findIndex((e) => e.id === ev.id) : -1;
      if (pidx >= 0) state.pending[pidx] = ev;
      const node = findFeedNode(ev.id);
      if (node) {
        if (passesFilter(ev)) node.replaceWith(createMsgNode(ev));
        else { node.remove(); updateFeedMeta(els.feed.children.length); }
        return;
      }
      // 已滚出列表或尚未展示过则忽略；暂停中已更新暂存队列
      if (idx >= 0 || state.paused) return;
    }
    state.events.push(ev);
    if (state.events.length > 800) state.events.splice(0, state.events.length - 800);

    if (state.paused) {
      state.pending.push(ev);
      if (state.pending.length > 500) state.pending.splice(0, state.pending.length - 500);
      updatePauseUi();
      return;
    }
    appendEventDom(ev);
  }

  function applyFilters() {
    renderFeed();
    renderChips();
  }

  /* ---------------- Pause ---------------- */

  function updatePauseUi() {
    const btn = els.btnPause;
    if (!btn) return;
    btn.classList.toggle('paused', state.paused);
    btn.innerHTML = `<svg><use href="#${state.paused ? 'i-play' : 'i-pause'}"/></svg><span>${state.paused ? `继续${state.pending.length ? ` (${state.pending.length})` : ''}` : '暂停'}</span>`;
    els.feedHint.textContent = state.paused ? '已暂停 · 新弹幕正在暂存' : '实时滚动中';
    els.feedPending.textContent = state.paused && state.pending.length ? `暂存 ${state.pending.length} 条` : '';
  }

  function togglePause() {
    state.paused = !state.paused;
    if (!state.paused) {
      const queued = state.pending.slice(-200);
      state.pending = [];
      for (const ev of queued) {
        state.events.push(ev);
        if (passesFilter(ev)) {
          els.feed.appendChild(createMsgNode(ev));
        }
      }
      if (state.events.length > 800) state.events.splice(0, state.events.length - 800);
      while (els.feed.children.length > 260) els.feed.removeChild(els.feed.firstChild);
      updateFeedMeta(els.feed.children.length);
      if (state.follow) scrollToBottom();
    }
    updatePauseUi();
  }

  /* ---------------- Metrics & Insights ---------------- */

  function renderMetrics() {
    const stats = state.stats;
    let online = 0;
    for (const r of state.rooms.values()) if (r.status === 'live') online++;
    els.mRooms.textContent = `${online} / ${state.rooms.size}`;
    if (stats) {
      els.mRate.innerHTML = `${fmtInt(stats.ratePerMinute)}<small>/min</small>`;
      els.mTotal.textContent = fmtInt(stats.totals.total);
      els.mGift.textContent = fmtMoney(stats.totals.giftValue);
    }
  }

  function renderInsights() {
    const stats = state.stats;
    if (!stats) return;

    // 礼物榜
    const rank = stats.topGifters || [];
    if (!rank.length) {
      els.giftRank.innerHTML = '<div class="placeholder">还没有礼物记录</div>';
    } else {
      const max = Math.max(1, rank[0].value || 0);
      els.giftRank.innerHTML = rank.map((g, i) => {
        const pf = platformOf(g.platform);
        const pct = Math.max(4, Math.round((g.value / max) * 100));
        return `<div class="rank-row" style="--pc:${esc(pf.color)}">
          <span class="rank-no">${i + 1}</span>
          <div class="rank-main">
            <div class="rank-top"><span class="rank-name" title="${esc(g.name)}">${esc(g.name)}</span><span class="badge sm" style="--pc:${esc(pf.color)}">${esc(pf.short)}</span></div>
            <div class="rank-bar"><i style="width:${pct}%"></i></div>
          </div>
          <span class="rank-val">${fmtMoney(g.value)}</span>
        </div>`;
      }).join('');
    }

    // 平台占比
    const share = (stats.platformShare || []).filter((s) => s.total > 0);
    const total = share.reduce((s, x) => s + x.total, 0);
    if (!share.length) {
      els.platformShare.innerHTML = '<div class="placeholder">暂无平台数据</div>';
    } else {
      const max = share[0].total || 1;
      els.platformShare.innerHTML = share.map((s) => {
        const pf = platformOf(s.platform);
        const pct = total ? Math.round((s.total / total) * 100) : 0;
        return `<div class="share-row" style="--pc:${esc(pf.color)}">
          <span class="share-name"><i></i>${esc(pf.short)}</span>
          <span class="share-bar"><b style="width:${Math.max(4, Math.round((s.total / max) * 100))}%"></b></span>
          <span class="share-val">${fmtInt(s.total)} · ${pct}%</span>
        </div>`;
      }).join('');
    }

    // 热词
    const words = stats.hotWords || [];
    els.hotWords.innerHTML = words.length
      ? words.map((w) => `<span class="hot-chip" title="${esc(w.word)} · 出现 ${w.count} 次">${esc(w.word)}<b>×${w.count}</b></span>`).join('')
      : '<div class="placeholder">弹幕还不够多，再等等</div>';
  }

  /* ---------------- Chart ---------------- */

  function drawChart() {
    const canvas = els.trendChart;
    if (!canvas) return;
    const box = canvas.parentElement;
    const W = box.clientWidth;
    if (W < 120) return;
    const H = 128;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const series = (state.stats && state.stats.series) || [];
    const padL = 2, padR = 2, padT = 12, padB = 18;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const max = Math.max(5, ...series.map((d) => d.total || 0));

    // 网格与刻度
    ctx.strokeStyle = 'rgba(255,255,255,0.055)';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 4]);
    for (let i = 1; i <= 3; i++) {
      const y = Math.round(padT + plotH * (1 - i / 3)) + 0.5;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.fillStyle = 'rgba(135,148,171,0.75)';
    ctx.font = `9.5px ${MONO}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(String(max), padL + 2, 0);

    const n = Math.min(30, Math.max(12, Number((state.stats && state.stats.windowMinutes) || 30)));
    const slot = plotW / n;
    const bw = Math.max(3, Math.min(9, slot * 0.58));
    const order = Array.from(state.platforms.keys());
    const data = series.slice(-n);

    data.forEach((d, i) => {
      const x = padL + i * slot + (slot - bw) / 2;
      let acc = 0;
      for (const pid of order) {
        const c = (d.byPlatform && d.byPlatform[pid]) || 0;
        if (!c) continue;
        const segH = (c / max) * plotH;
        const y = padT + plotH - acc - segH;
        const pf = platformOf(pid);
        ctx.globalAlpha = i === data.length - 1 ? 1 : 0.78;
        ctx.fillStyle = pf.color;
        ctx.fillRect(x, y, bw, Math.max(1.2, segH - 0.8));
        acc += segH;
      }
      ctx.globalAlpha = 1;
    });

    // 时间刻度
    ctx.fillStyle = 'rgba(93,106,128,0.9)';
    ctx.font = `9px ${MONO}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    const labelStep = n <= 14 ? 3 : 6;
    for (let i = 0; i < n; i++) {
      if ((n - 1 - i) % labelStep !== 0) continue;
      const t = Date.now() - (n - 1 - i) * 60000;
      const dt = new Date(t);
      const label = `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
      const x = padL + i * slot + slot / 2;
      ctx.fillText(label, Math.min(W - 14, Math.max(16, x)), H - 2);
    }
  }

  function renderChart() {
    window.cancelAnimationFrame(state.chartRaf);
    state.chartRaf = window.requestAnimationFrame(() => {
      drawChart();
      renderLegend();
    });
  }

  function renderLegend() {
    const el = els.chartLegend;
    if (!el) return;
    const series = (state.stats && state.stats.series) || [];
    const range = els.trendRange;
    if (range && state.stats) range.textContent = `近 ${state.stats.windowMinutes || 30} 分钟 · 每分钟`;
    const seen = new Map();
    for (const d of series) {
      for (const pid of Object.keys(d.byPlatform || {})) {
        if (d.byPlatform[pid] > 0) seen.set(pid, true);
      }
    }
    if (!seen.size) { el.innerHTML = '<span style="color:var(--dim)">当前时段暂无事件</span>'; return; }
    el.innerHTML = Array.from(state.platforms.keys()).filter((pid) => seen.has(pid)).map((pid) => {
      const pf = platformOf(pid);
      return `<span style="--pc:${esc(pf.color)}"><i></i>${esc(pf.short)}</span>`;
    }).join('');
  }

  /* ---------------- Modal ---------------- */

  function openModal() {
    state.modal.platform = 'bilibili';
    state.modal.mode = 'demo';
    state.modal.appPort = '';
    state.modal.submitting = false;
    els.inputRoomId.value = '';
    els.inputLabel.value = '';
    els.inputCookie.value = '';
    els.formError.classList.add('hidden');
    els.formError.textContent = '';
    renderModalPlatforms();
    renderModalModes();
    updateModalDynamic();
    els.addModal.classList.remove('hidden');
    setTimeout(() => els.inputRoomId.focus(), 30);
  }

  function closeModal() {
    if (state.modal.submitting) return;
    stopQr();
    stopBrowserLogin(true);
    els.addModal.classList.add('hidden');
  }

  function renderModalPlatforms() {
    const list = Array.from(state.platforms.values());
    els.platformGrid.innerHTML = list.map((p) => `
      <button class="pf-tile ${p.id === state.modal.platform ? 'selected' : ''}" data-platform="${esc(p.id)}" style="--pc:${esc(p.color)}">
        <span class="p-badge">${esc(p.abbr)}</span><span class="pf-name">${esc(p.name)}</span>
      </button>`).join('');
  }

  function renderModalModes() {
    const pf = state.platforms.get(state.modal.platform);
    if (!pf) return;
    if (!pf.modes.includes(state.modal.mode)) {
      state.modal.mode = pf.modes.includes('demo') ? 'demo' : pf.modes[0];
    }
    els.modeList.innerHTML = pf.modes.map((m) => {
      const info = state.modes[m] || { name: m, desc: '' };
      return `<button class="mode-tile ${m === state.modal.mode ? 'selected' : ''}" data-mode="${esc(m)}">
        <b>${esc(info.name)}</b><small>${esc(info.desc)}</small>
      </button>`;
    }).join('');
  }

  function updateModalDynamic() {
    const pf = state.platforms.get(state.modal.platform);
    if (!pf) return;
    const { platform, mode } = state.modal;
    stopQr();
    stopBrowserLogin(true);
    els.inputRoomId.placeholder = mode === 'app'
      ? '直播间号或任意标识（旁听 APP 当前所在直播间）'
      : (pf.roomHint || '请输入房间号');
    const showCookie = !!(mode === 'real' && pf.cookieTip);
    els.cookieField.classList.toggle('hidden', !showCookie);
    if (showCookie) {
      const tip = pf.cookieTip;
      els.cookieLabel.textContent = tip.label || '平台 Cookie';
      els.cookieTag.textContent = tip.tag || '';
      els.cookieTag.style.display = tip.tag ? '' : 'none';
      els.inputCookie.placeholder = tip.placeholder || '';
      els.cookieHint.textContent = tip.hint || '';
    }
    renderAccountBox();
    const showBridge = mode === 'bridge';
    els.bridgeHint.classList.toggle('hidden', !showBridge);
    const showApp = mode === 'app';
    els.appHint.classList.toggle('hidden', !showApp);
    if (showApp) {
      const info = APP_HINTS[platform] || APP_HINTS.default;
      els.appHint.innerHTML = `<b>APP 旁听（实验性）</b>：不直连平台服务器，而是连接本机 <b>${esc(info.appName)}</b> 的远程调试端口，旁听它自己收到的弹幕（复用 APP 登录态与签名，不经过平台风控）。<br>
        · 若 ${esc(info.appName)} 未运行，本工具会自动带 <code>--remote-debugging-port=${info.port}</code> 将其拉起；<b>若它已在运行</b>，请先完全退出后再重试（单实例锁会吞掉调试参数）。<br>
        · 只能旁听该 APP 当前所在直播间；上方房间号/标识可随意填写（如直播间号或主播名）。调试端口只监听 127.0.0.1。<br>
        · 调试端口（可选，留空用默认）：<input id="inputAppPort" class="app-port-input" type="number" min="1024" max="65535" value="${esc(state.modal.appPort || '')}" placeholder="${info.port}">`;
    }
    if (showBridge) {
      const roomId = els.inputRoomId.value.trim() || '房间标识';
      els.bridgeHint.innerHTML = `<b>外部推流接入</b>：房间保持在线后，由采集器向聚合台推送标准事件（支持批量 events）：
        <pre>POST http://${esc(window.location.host)}/api/ingest
Content-Type: application/json

{
  "platform": "${esc(platform)}",
  "roomId": "${esc(roomId)}",
  "events": [
    { "type": "danmaku", "user": { "name": "观众A" }, "content": "666" },
    { "type": "gift", "user": { "name": "观众B" },
      "gift": { "name": "小心心", "count": 3, "unit": 0.1 } }
  ]
}</pre>
        可用 type：danmaku / gift / like / enter / follow / share / superchat`;
    }
  }

  /* ---------------- 平台登录态（扫码登录 / 浏览器登录 / 自动续期） ---------------- */

  const BROWSER_LOGIN_PLATFORMS = ['bilibili', 'douyin', 'kuaishou', 'xiaohongshu', 'weixin'];
  const APP_HINTS = {
    douyin: { appName: '抖音直播伴侣', port: 9334 },
    kuaishou: { appName: '快手直播伴侣', port: 9335 },
    default: { appName: '直播 APP', port: 9334 },
  };
  const APP_IMPORT_PLATFORMS = {
    bilibili: '从直播姬导入',
    douyin: '从直播伴侣导入',
    kuaishou: '从快手伴侣导入',
  };
  const ACCOUNT_HINTS = {
    bilibili: '扫码登录支持到期前自动续期；也可点「浏览器登录」打开 B 站登录页扫码，或点「从直播姬导入」直接读取本机直播姬的登录态（需直播姬已登录）。',
    douyin: '无需登录也能连接：连接时自动获取 ttwid 并在每次重连时更换；也可点「从直播伴侣导入」或「浏览器登录」保存登录态，或直接选 APP 旁听模式。',
    kuaishou: '不登录也能连接（匿名实时评论流：弹幕 + 在线人数）；登录后走 WebSocket 通道，额外获得点赞、礼物与分享事件，可点「从快手伴侣导入」读取直播伴侣登录态。',
    xiaohongshu: '游客模式即可收听；若提示「当前网络存在风险」或想提升稳定性，请登录小红书账号后连接。',
    weixin: '真实连接需先在浏览器登录「视频号助手」并正在开播：点「浏览器登录」用微信扫码，连接时复用该登录态在后台旁听直播消息（实验性）。',
  };

  function accountStatusText(acc) {
    if (!acc || !acc.loggedIn) return '';
    if (acc.status === 'expired') return '登录态已过期，请重新登录';
    if (acc.status === 'saved') return 'Cookie 已保存';
    if (acc.refreshable) return '已登录 · 已启用自动续期';
    if (acc.source === 'app') return '已登录 · 从本机 APP 导入（不会自动续期）';
    if (acc.source === 'browser') return '已登录 · 浏览器登录';
    if (acc.source === 'qr') return '已登录 · 扫码登录';
    return '已登录 · 手动粘贴（到期后需重新登录）';
  }

  function browserLoginWaiting(platform) {
    const bl = state.browserLogin;
    return bl.platform === platform && (Boolean(bl.timer) || bl.starting);
  }

  function renderAccountBox() {
    const box = els.accountBox;
    if (!box) return;
    if (els.cookieField.classList.contains('hidden')) {
      box.innerHTML = '';
      box.classList.add('hidden');
      return;
    }
    if (els.qrPanel && !els.qrPanel.classList.contains('hidden')) {
      // 扫码登录面板展示中：账号区让位，关闭扫码面板后再恢复
      box.innerHTML = '';
      box.classList.add('hidden');
      return;
    }
    const platform = state.modal.platform;
    const pf = state.platforms.get(platform) || { abbr: '?', name: platform, short: platform };
    const acc = (state.accounts && state.accounts[platform]) || null;
    const canBrowser = BROWSER_LOGIN_PLATFORMS.includes(platform);
    const canQr = platform === 'bilibili';
    const canCheck = platform === 'bilibili' || platform === 'kuaishou' || platform === 'xiaohongshu';

    if (browserLoginWaiting(platform)) {
      box.innerHTML = `<div class="acc-main">
          <div class="acc-text">
            <b>${esc(pf.name)}登录：已打开浏览器窗口</b>
            <span class="acc-sub">请在浏览器中扫码或登录，成功后自动提取并保存登录态（窗口会自动关闭）</span>
          </div>
          <div class="acc-actions">
            <button type="button" class="btn small ghost" data-acc="cancelLogin">取消登录</button>
          </div>
        </div>`;
      box.classList.remove('hidden');
      return;
    }

    let html = '';
    if (acc && acc.loggedIn && acc.status !== 'expired') {
      const avatar = acc.avatar
        ? `<img class="acc-avatar" src="${esc(acc.avatar)}" alt="" referrerpolicy="no-referrer">`
        : `<span class="acc-avatar fallback">${esc(pf.abbr || '?')}</span>`;
      const actions = [];
      if (canCheck) {
        const label = platform === 'bilibili' ? '立即续期' : '检查登录态';
        const dis = platform === 'bilibili' && !acc.refreshable ? 'disabled title="仅扫码登录支持自动续期"' : '';
        actions.push(`<button type="button" class="btn small ghost" data-acc="refresh" ${dis}>${label}</button>`);
      }
      if (canBrowser) actions.push('<button type="button" class="btn small ghost" data-acc="browserLogin">重新登录</button>');
      if (APP_IMPORT_PLATFORMS[platform]) actions.push(`<button type="button" class="btn small ghost" data-acc="appImport">${esc(APP_IMPORT_PLATFORMS[platform])}</button>`);
      actions.push('<button type="button" class="btn small ghost" data-acc="logout">退出登录</button>');
      html = `<div class="acc-main">
          ${avatar}
          <div class="acc-text">
            <b>${esc(acc.uname || `${pf.name} 已登录`)}</b>
            <span class="acc-sub">${esc(accountStatusText(acc))}</span>
          </div>
          <div class="acc-actions">${actions.join('')}</div>
        </div>`;
    } else {
      const expired = acc && acc.loggedIn && acc.status === 'expired';
      let title;
      if (expired) title = `${pf.short || pf.name}登录态已过期，请重新登录`;
      else if (canQr) title = '使用哔哩哔哩 App 扫码登录';
      else title = `${pf.name}登录`;
      const sub = ACCOUNT_HINTS[platform] || '';
      const actions = [];
      if (canQr) actions.push('<button type="button" class="btn small primary" data-acc="login">扫码登录</button>');
      if (canBrowser) {
        actions.push(`<button type="button" class="btn small ${canQr ? 'ghost' : 'primary'}" data-acc="browserLogin">浏览器登录</button>`);
      }
      if (APP_IMPORT_PLATFORMS[platform]) {
        actions.push(`<button type="button" class="btn small ${!canQr && !canBrowser ? 'primary' : 'ghost'}" data-acc="appImport">${esc(APP_IMPORT_PLATFORMS[platform])}</button>`);
      }
      html = `<div class="acc-main">
          <div class="acc-text">
            <b>${esc(title)}</b>
            ${sub ? `<span class="acc-sub">${esc(sub)}</span>` : ''}
          </div>
          ${actions.length ? `<div class="acc-actions">${actions.join('')}</div>` : ''}
        </div>`;
    }
    box.innerHTML = html;
    box.classList.toggle('hidden', !html);
  }

  function stopBrowserLogin(cancel) {
    const bl = state.browserLogin;
    const platform = bl.platform;
    if (bl.timer) clearInterval(bl.timer);
    bl.timer = null;
    bl.polling = false;
    bl.starting = false;
    bl.platform = '';
    if (cancel && platform) {
      fetch(`/api/accounts/${encodeURIComponent(platform)}/browser-login`, { method: 'DELETE' }).catch(() => {});
    }
  }

  async function refreshAccountFromServer(platform) {
    try {
      const res = await fetch(`/api/accounts/${encodeURIComponent(platform)}/browser-login`);
      const data = await res.json().catch(() => ({}));
      if (data.account && data.account.loggedIn) state.accounts[platform] = data.account;
    } catch (_) { /* noop */ }
    if (state.modal.platform === platform) renderAccountBox();
  }

  async function startBrowserLogin() {
    const platform = state.modal.platform;
    const pf = state.platforms.get(platform);
    const bl = state.browserLogin;
    if (bl.timer || bl.starting) return;
    stopQr();
    bl.starting = true;
    bl.platform = platform;
    renderAccountBox();
    let data = {};
    try {
      const res = await fetch(`/api/accounts/${encodeURIComponent(platform)}/browser-login`, { method: 'POST' });
      data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    } catch (err) {
      if (bl.platform === platform) {
        bl.starting = false;
        bl.platform = '';
        if (state.modal.platform === platform) renderAccountBox();
      }
      toast(`浏览器登录启动失败：${err.message}`, 'err');
      return;
    }
    if (bl.platform !== platform) {
      // 等待响应期间弹窗已关闭或切换了平台：清理刚启动的会话
      fetch(`/api/accounts/${encodeURIComponent(platform)}/browser-login`, { method: 'DELETE' }).catch(() => {});
      return;
    }
    bl.starting = false;
    const st = data.state || {};
    if (st.status === 'error') {
      bl.platform = '';
      if (state.modal.platform === platform) renderAccountBox();
      toast(`浏览器登录失败：${st.message || '请重试'}`, 'err');
      return;
    }
    if (st.status === 'success') {
      bl.platform = '';
      await refreshAccountFromServer(platform);
      toast(`${pf ? pf.name : platform}登录成功，登录态已保存`, 'ok');
      return;
    }
    bl.timer = setInterval(() => pollBrowserLogin(), 1500);
    if (state.modal.platform === platform) renderAccountBox();
    toast(`已打开${pf ? pf.name : ''}登录页，请在浏览器窗口中扫码或登录`, 'ok');
  }

  async function pollBrowserLogin() {
    const bl = state.browserLogin;
    const platform = bl.platform;
    if (!platform || bl.polling) return;
    bl.polling = true;
    try {
      const res = await fetch(`/api/accounts/${encodeURIComponent(platform)}/browser-login`);
      const data = await res.json().catch(() => ({}));
      if (bl.platform !== platform) return;
      const st = data.state || {};
      if (st.status === 'waiting') return;
      if (st.status === 'success') {
        if (data.account && data.account.loggedIn) state.accounts[platform] = data.account;
        stopBrowserLogin(false);
        if (state.modal.platform === platform) renderAccountBox();
        const pf = state.platforms.get(platform);
        toast(`${pf ? pf.name : platform}登录成功${data.account && data.account.uname ? `：${data.account.uname}` : ''}，登录态已保存`, 'ok');
        return;
      }
      if (st.status === 'error') {
        stopBrowserLogin(false);
        if (state.modal.platform === platform) renderAccountBox();
        toast(`登录未完成：${st.message || '请重试'}`, 'err');
        return;
      }
      if (st.status === 'cancelled' || st.status === 'idle') {
        stopBrowserLogin(false);
        if (state.modal.platform === platform) renderAccountBox();
      }
    } catch (_) {
      /* 网络抖动：下一次轮询继续 */
    } finally {
      bl.polling = false;
    }
  }

  function stopQr() {
    if (state.qr.timer) clearInterval(state.qr.timer);
    state.qr.key = '';
    state.qr.timer = null;
    state.qr.polling = false;
    if (els.qrPanel) els.qrPanel.classList.add('hidden');
  }

  function setQrStatus(title, sub) {
    els.qrStatus.textContent = title;
    els.qrSub.textContent = sub || '';
  }

  function renderQr(text) {
    if (typeof window.qrcode !== 'function') {
      els.qrBox.textContent = '二维码组件加载失败';
      return;
    }
    const qr = window.qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    els.qrBox.innerHTML = qr.createSvgTag({ cellSize: 5, margin: 8, scalable: true });
    const svg = els.qrBox.querySelector('svg');
    if (svg) {
      svg.removeAttribute('width');
      svg.removeAttribute('height');
      svg.setAttribute('role', 'img');
      svg.setAttribute('aria-label', '哔哩哔哩登录二维码');
    }
  }

  async function startQrLogin() {
    stopQr();
    stopBrowserLogin(true);
    els.qrPanel.classList.remove('hidden');
    els.accountBox.classList.add('hidden');
    els.qrBox.innerHTML = '';
    setQrStatus('正在生成二维码…', '');
    try {
      const res = await fetch('/api/accounts/bilibili/qrcode', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.key || !data.url) throw new Error(data.error || `生成二维码失败（HTTP ${res.status}）`);
      state.qr.key = data.key;
      renderQr(data.url);
      setQrStatus('请使用哔哩哔哩 App 扫码登录', '打开 B 站 App 右上角「扫一扫」，扫码并在手机上确认登录');
      state.qr.timer = setInterval(pollQr, 2000);
    } catch (err) {
      setQrStatus('生成二维码失败', err.message || '请稍后重试');
    }
  }

  async function pollQr() {
    const key = state.qr.key;
    if (!key || state.qr.polling) return;
    state.qr.polling = true;
    try {
      const res = await fetch(`/api/accounts/bilibili/qrcode?key=${encodeURIComponent(key)}`);
      const data = await res.json().catch(() => ({}));
      if (state.qr.key !== key) return;
      if (data.state === 'waiting') return;
      if (data.state === 'scanned') {
        setQrStatus('已扫码，请在手机上确认登录', '在哔哩哔哩 App 中点击「确认登录」');
        return;
      }
      if (data.state === 'expired') {
        stopQr();
        els.qrPanel.classList.remove('hidden');
        setQrStatus('二维码已过期', '请点击「刷新二维码」重新获取');
        return;
      }
      if (data.state === 'success') {
        stopQr();
        if (data.account) state.accounts.bilibili = data.account;
        renderAccountBox();
        toast(`B 站登录成功${data.account && data.account.uname ? `：${data.account.uname}` : ''}，已保存登录态并启用自动续期`, 'ok');
        return;
      }
      if (data.state === 'error') setQrStatus('扫码登录失败', data.message || '请点击「刷新二维码」重试');
    } catch (_) {
      /* 网络抖动：下一次轮询继续 */
    } finally {
      state.qr.polling = false;
    }
  }

  async function importAccountFromApp(platform, label) {
    const pf = state.platforms.get(platform) || { name: platform, short: platform };
    const info = APP_HINTS[platform] || APP_HINTS.default;
    const box = els.accountBox;
    if (box) {
      box.innerHTML = `<div class="acc-main">
          <div class="acc-text">
            <b>${esc(label)}…</b>
            <span class="acc-sub">正在连接本机 ${esc(info.appName)} 的调试端口并读取登录态（APP 未运行时会自动启动，最多等待约 25 秒）</span>
          </div>
        </div>`;
      box.classList.remove('hidden');
    }
    try {
      const res = await fetch(`/api/accounts/${encodeURIComponent(platform)}/app-import`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (data.account) state.accounts[platform] = data.account;
      if (state.modal.platform === platform) renderAccountBox();
      const appName = data.app && data.app.name ? data.app.name : info.appName;
      const uname = data.account && data.account.uname ? `：${data.account.uname}` : '';
      toast(`已从${appName}导入登录态${uname}`, 'ok');
    } catch (err) {
      if (state.modal.platform === platform) renderAccountBox();
      toast(`${label}失败：${err.message}`, 'err');
    }
  }

  async function handleAccountAction(action) {
    const platform = state.modal.platform;
    const pf = state.platforms.get(platform) || { name: platform, short: platform };
    if (action === 'login') { startQrLogin(); return; }
    if (action === 'browserLogin') { startBrowserLogin(); return; }
    if (action === 'appImport') {
      await importAccountFromApp(platform, APP_IMPORT_PLATFORMS[platform] || '从 APP 导入');
      return;
    }
    if (action === 'cancelLogin') {
      stopBrowserLogin(true);
      renderAccountBox();
      return;
    }
    if (action === 'logout') {
      stopBrowserLogin(true);
      stopQr();
      try {
        const res = await fetch(`/api/accounts/${encodeURIComponent(platform)}`, { method: 'DELETE' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        delete state.accounts[platform];
        renderAccountBox();
        toast('已清除保存的登录态');
      } catch (err) {
        toast(`清除失败：${err.message}`, 'err');
      }
      return;
    }
    if (action === 'refresh') {
      try {
        toast(platform === 'bilibili' ? '正在检查并续期登录态…' : '正在检查登录态…');
        const res = await fetch(`/api/accounts/${encodeURIComponent(platform)}/refresh`, { method: 'POST' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        if (data.account) state.accounts[platform] = data.account;
        renderAccountBox();
        const r = data.result || {};
        if (r.refreshed && r.valid !== false) toast('登录态已续期', 'ok');
        else if (r.needsLogin) toast(`${pf.short || pf.name}登录态已失效，请重新登录`, 'err');
        else if (r.error) toast(`检查失败：${r.error}`, 'err');
        else if (platform === 'bilibili') toast('登录态有效，当前无需续期', 'ok');
        else toast('登录态有效', 'ok');
      } catch (err) {
        toast(`${platform === 'bilibili' ? '续期' : '检查'}失败：${err.message}`, 'err');
      }
    }
  }

  function showFormError(message) {
    els.formError.textContent = message;
    els.formError.classList.remove('hidden');
  }

  async function submitAddRoom() {
    if (state.modal.submitting) return;
    const { platform, mode } = state.modal;
    const pf = state.platforms.get(platform);
    const roomId = els.inputRoomId.value.trim();
    const label = els.inputLabel.value.trim();
    if (!roomId) {
      showFormError('请填写房间号 / 房间标识');
      els.inputRoomId.focus();
      return;
    }
    const REAL_NUMERIC_PLATFORMS = { bilibili: true, douyin: true, huya: true, douyu: true };
    if (mode === 'real' && REAL_NUMERIC_PLATFORMS[platform] && !/^\d+$/.test(roomId)) {
      showFormError(`${pf.short || pf.name}真实连接需要填写纯数字房间号`);
      els.inputRoomId.focus();
      return;
    }
    const payload = { platform, roomId, label, mode };
    if (mode === 'app') {
      if (state.modal.appPort) {
        const port = Number(state.modal.appPort);
        if (!Number.isInteger(port) || port < 1024 || port > 65535) {
          showFormError('APP 调试端口需为 1024-65535 的整数（留空则使用默认端口）');
          return;
        }
        payload.options = { appPort: port };
      }
    }
    if (mode === 'real') {
      const cookie = els.inputCookie.value.trim();
      if (cookie) payload.options = { cookie };
    }
    state.modal.submitting = true;
    els.formError.classList.add('hidden');
    els.modalSubmit.disabled = true;
    const originalHtml = els.modalSubmit.innerHTML;
    els.modalSubmit.innerHTML = '<span>正在添加…</span>';
    try {
      const res = await fetch('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `添加失败（HTTP ${res.status}）`);
      state.modal.submitting = false;
      els.modalSubmit.disabled = false;
      els.modalSubmit.innerHTML = originalHtml;
      els.addModal.classList.add('hidden');
      toast(`已添加「${label || `${pf.name} · ${roomId}`}」，正在连接`, 'ok');
    } catch (err) {
      state.modal.submitting = false;
      els.modalSubmit.disabled = false;
      els.modalSubmit.innerHTML = originalHtml;
      showFormError(err.message || '添加失败');
    }
  }

  /* ---------------- 跨平台发送弹幕 ---------------- */

  function sendCapFor(room) {
    if (!room) return { supported: false, reason: '房间不存在' };
    if (room.mode === 'demo' || room.mode === 'bridge') {
      return { supported: true, local: true, note: '本地回显：仅显示在聚合台看板与浮层，不会发送到外部平台' };
    }
    if (room.mode === 'app') {
      return { supported: false, reason: 'APP 旁听房间不支持发送（房间号可能是任意标识），请添加该平台的「真实连接」房间后发送' };
    }
    return state.sendCaps[room.platform] || { supported: false, reason: '该平台暂不支持直接发送' };
  }

  function roomDisplayName(room) {
    const pf = platformOf(room.platform);
    return room.label || `${pf.name} · ${room.roomId}`;
  }

  function roomOpenUrl(room) {
    const id = encodeURIComponent(room.roomId || '');
    switch (room.platform) {
      case 'bilibili': return `https://live.bilibili.com/${id}`;
      case 'douyin': return `https://live.douyin.com/${id}`;
      case 'huya': return `https://www.huya.com/${id}`;
      case 'douyu': return `https://www.douyu.com/${id}`;
      case 'kuaishou': return `https://live.kuaishou.com/u/${id}`;
      case 'xiaohongshu': return `https://www.xiaohongshu.com/livestream/${id}`;
      case 'weixin': return 'https://channels.weixin.qq.com/platform/live/liveBuild';
      default: return '';
    }
  }

  function loadSendSelection() {
    try {
      const arr = JSON.parse(localStorage.getItem(SEND_SELECT_KEY) || 'null');
      return Array.isArray(arr) ? arr.map(String) : null;
    } catch (_) {
      return null;
    }
  }

  function saveSendSelection() {
    try { localStorage.setItem(SEND_SELECT_KEY, JSON.stringify(Array.from(state.send.selected))); } catch (_) { /* 忽略 */ }
  }

  function refreshSendModalIfOpen() {
    if (!els.sendModal || els.sendModal.classList.contains('hidden')) return;
    if (state.send.sending) return;
    renderSendTargets();
    updateSendSubmit();
  }

  function openSendModal() {
    if (!els.sendModal) return;
    const sendable = Array.from(state.rooms.values()).filter((r) => sendCapFor(r).supported).map((r) => r.key);
    const saved = loadSendSelection();
    let selected = null;
    if (saved && saved.length) selected = saved.filter((k) => sendable.includes(k));
    if (!selected || !selected.length) selected = sendable;
    state.send.selected = new Set(selected);
    els.sendResults.classList.add('hidden');
    els.sendResults.innerHTML = '';
    renderSendTargets();
    els.sendModal.classList.remove('hidden');
    setTimeout(() => { if (els.sendText) els.sendText.focus(); }, 30);
  }

  function closeSendModal() {
    if (state.send.sending) return;
    els.sendModal.classList.add('hidden');
  }

  function renderSendTargets() {
    if (!els.sendTargets) return;
    const rooms = Array.from(state.rooms.values()).sort((a, b) => {
      const na = platformOf(a.platform).name;
      const nb = platformOf(b.platform).name;
      return na === nb ? String(a.roomId).localeCompare(String(b.roomId)) : na.localeCompare(nb, 'zh-CN');
    });
    if (!rooms.length) {
      els.sendTargets.innerHTML = '<div class="send-empty">还没有直播源，请先在左侧添加房间</div>';
      els.sendTargetHint.textContent = '';
      updateSendSubmit();
      return;
    }
    let sendableCount = 0;
    let unsupportedCount = 0;
    els.sendTargets.innerHTML = rooms.map((room, idx) => {
      const pf = platformOf(room.platform);
      const cap = sendCapFor(room);
      const okCap = Boolean(cap.supported);
      const checked = okCap && state.send.selected.has(room.key);
      if (okCap) sendableCount++; else unsupportedCount++;
      const acct = state.accounts && state.accounts[room.platform];
      const loggedIn = Boolean(acct && acct.loggedIn);
      let tag;
      if (okCap && cap.local) tag = '<span class="st-tag local">本地回显</span>';
      else if (okCap) tag = `<span class="st-tag ${loggedIn ? 'ok' : 'warn'}">${loggedIn ? '可发送' : '需登录'}</span>`;
      else tag = '<span class="st-tag off">暂不支持</span>';
      const live = room.status === 'live';
      const stateText = live ? '在线' : (room.status === 'connecting' || room.status === 'reconnecting' ? '连接中' : '离线');
      const url = okCap ? '' : roomOpenUrl(room);
      const tip = okCap ? (cap.note || '') : (cap.reason || '');
      const inputId = `sendCb${idx}`;
      return `<div class="send-target ${checked ? 'checked' : ''} ${okCap ? '' : 'disabled'}" data-key="${esc(room.key)}" style="--pc:${esc(pf.color)}" title="${esc(tip)}">
        <input type="checkbox" id="${inputId}" data-target="${esc(room.key)}" ${checked ? 'checked' : ''} ${okCap ? '' : 'disabled'} />
        <label class="st-label" for="${inputId}">
          <span class="p-badge">${esc(pf.abbr)}</span>
          <span class="st-main"><b>${esc(roomDisplayName(room))}</b><em>${esc(pf.name)} · ${esc(room.roomId)}</em></span>
        </label>
        <span class="st-tags">
          <span class="st-dot ${live ? 'live' : ''}"></span>
          <span class="st-tag">${stateText}</span>
          ${tag}
          ${url ? `<a class="st-open" href="${esc(url)}" target="_blank" rel="noopener">打开直播间</a>` : ''}
        </span>
      </div>`;
    }).join('');
    els.sendTargetHint.textContent = `可发送 ${sendableCount} 个房间${unsupportedCount ? `；另有 ${unsupportedCount} 个房间所在平台暂不支持直接发送（悬停可看原因）` : ''}。勾选后将在各平台同时发送。`;
    updateSendSubmit();
  }

  function updateSendSubmit() {
    if (!els.sendSubmit) return;
    const raw = els.sendText ? els.sendText.value : '';
    const len = Array.from(raw).length;
    const trimmed = raw.trim();
    const n = state.send.selected ? state.send.selected.size : 0;
    if (els.sendCount) {
      let hasBili = false;
      for (const key of state.send.selected || []) {
        const r = state.rooms.get(key);
        if (r && r.platform === 'bilibili' && r.mode === 'real') { hasBili = true; break; }
      }
      const over = hasBili && len > 20;
      els.sendCount.textContent = over ? `${len} / 200 · 超出 B 站 20 字上限（仅 B 站会失败）` : `${len} / 200`;
      els.sendCount.classList.toggle('warn', over);
    }
    if (els.sendTargetCount) els.sendTargetCount.textContent = `已选 ${n} 个`;
    const busy = state.send.sending;
    els.sendSubmit.disabled = busy || !trimmed || n === 0;
    const label = els.sendSubmit.querySelector('span');
    if (label) label.textContent = busy ? '发送中…' : `发送到 ${n} 个房间`;
  }

  function renderSendResults(data) {
    if (!els.sendResults) return;
    const results = Array.isArray(data.results) ? data.results : [];
    const allOk = data.failed === 0;
    els.sendResults.classList.remove('hidden');
    els.sendResults.innerHTML = `
      <div class="send-results-head ${allOk ? 'ok' : 'warn'}">${allOk ? `全部发送成功（${data.sent || 0} / ${data.total || results.length}）` : `发送完成：成功 ${data.sent || 0}，失败 ${data.failed || 0}`}</div>
      ${results.map((r) => {
        const room = state.rooms.get(r.key);
        const name = room ? roomDisplayName(room) : (r.label || r.key);
        return `<div class="sr-row ${r.ok ? 'ok' : 'fail'}"><i class="sr-icon">${r.ok ? '✓' : '✕'}</i><div><b>${esc(name)}</b><span>${esc(r.message || (r.ok ? '已发送' : '发送失败'))}</span></div></div>`;
      }).join('')}`;
  }

  async function submitSend() {
    if (state.send.sending) return;
    const raw = els.sendText ? els.sendText.value : '';
    const text = raw.trim();
    const targets = Array.from(state.send.selected || []);
    if (!text) { toast('请输入要发送的弹幕内容', 'err'); return; }
    if (!targets.length) { toast('请至少选择一个发送目标', 'err'); return; }
    state.send.sending = true;
    updateSendSubmit();
    try {
      const res = await fetch('/api/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, targets }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `发送失败（HTTP ${res.status}）`);
      renderSendResults(data);
      if (data.failed) toast(`已发送 ${data.sent || 0} 个，失败 ${data.failed} 个`, data.sent ? '' : 'err');
      else {
        toast(`已发送到 ${data.sent} 个房间`, 'ok');
        els.sendText.value = '';
      }
    } catch (err) {
      toast(err.message || '发送失败', 'err');
    } finally {
      state.send.sending = false;
      updateSendSubmit();
    }
  }

  /* ---------------- Toast / Export ---------------- */

  function toast(message, kind) {
    const el = document.createElement('div');
    el.className = `toast ${kind || ''}`;
    el.textContent = message;
    els.toasts.appendChild(el);
    setTimeout(() => {
      el.classList.add('out');
      setTimeout(() => el.remove(), 280);
    }, 2600);
  }

  function exportData() {
    const payload = {
      exportedAt: new Date().toISOString(),
      rooms: Array.from(state.rooms.values()),
      stats: state.stats,
      events: state.events,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const now = new Date();
    const p = (n) => String(n).padStart(2, '0');
    a.href = url;
    a.download = `danmaku-hub-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    toast(`已导出 ${state.events.length} 条事件`, 'ok');
  }

  /* ---------------- OBS 浮层样式编辑器 ---------------- */

  function cleanAliasMap(map) {
    const out = {};
    for (const key of Object.keys(map || {})) {
      const val = String(map[key] == null ? '' : map[key]).trim().slice(0, 12);
      if (val) out[key] = val;
    }
    return out;
  }

  function cloneDraftFromSettings() {
    const o = state.settings.overlay || FALLBACK_OVERLAY;
    return {
      overlay: {
        ...FALLBACK_OVERLAY,
        ...o,
        types: [...(o.types || FALLBACK_OVERLAY.types)],
        platforms: [...(o.platforms || [])],
        extras: { ...FALLBACK_OVERLAY.extras, ...(o.extras || {}) },
      },
      platformAliases: { ...(state.settings.platformAliases || {}) },
    };
  }

  function openStyleModal() {
    state.styleDraft = cloneDraftFromSettings();
    renderStyleEditor();
    els.styleModal.classList.remove('hidden');
    if (!els.overlayPreview.dataset.loaded) {
      els.overlayPreview.dataset.loaded = '1';
      state.previewReady = false;
      els.overlayPreview.src = '/overlay?demo=1';
    } else {
      sendPreview();
    }
  }

  function closeStyleModal() {
    els.styleModal.classList.add('hidden');
  }

  function renderStyleEditor() {
    const draft = state.styleDraft;
    if (!draft) return;
    const o = draft.overlay;
    const themes = state.settings.overlayThemes || FALLBACK_THEMES;
    const typeOptions = state.settings.overlayTypes || FALLBACK_TYPES;
    const pfList = Array.from(state.platforms.values());

    els.themeGrid.innerHTML = themes.map((t) => `
      <button class="theme-card ${t.id === o.theme ? 'selected' : ''}" data-theme="${esc(t.id)}" title="${esc(t.desc || '')}">
        <span class="tc-preview">
          <i class="tc-bar" style="--c:#fb7299">B站 · 666666</i>
          <i class="tc-bar short" style="--c:#fbbf24">礼物 ¥30</i>
        </span>
        <b>${esc(t.name)}</b>
        <small>${esc(t.desc || '')}</small>
      </button>`).join('');

    els.typePicks.innerHTML = typeOptions.map((t) =>
      `<button class="pick-chip ${o.types.includes(t.id) ? 'active' : ''}" data-type="${esc(t.id)}">${esc(t.name)}</button>`).join('');

    const extraOptions = state.settings.overlayExtras || FALLBACK_EXTRAS;
    els.extraPicks.innerHTML = extraOptions.map((t) =>
      `<button class="pick-chip ${o.extras && o.extras[t.id] ? 'active' : ''}" data-extra="${esc(t.id)}">${esc(t.name)}</button>`).join('');

    els.platformPicks.innerHTML = pfList.map((p) => {
      const active = o.platforms.includes(p.id);
      return `<button class="pick-chip pf ${active ? 'active' : ''}" data-platform="${esc(p.id)}" style="--pc:${esc(p.color)}"><i></i>${esc(p.short)}</button>`;
    }).join('') + '<span class="pick-tip">不选 = 全部平台</span>';

    els.aliasGrid.innerHTML = pfList.map((p) => {
      const val = draft.platformAliases[p.id] || '';
      return `<label class="alias-row" style="--pc:${esc(p.color)}">
        <span class="p-badge">${esc(p.abbr)}</span>
        <span class="alias-meta"><b>${esc(p.name)}</b><em>默认：${esc(p.short)}</em></span>
        <input type="text" maxlength="12" data-alias="${esc(p.id)}" placeholder="${esc(p.short)}" value="${esc(val)}" autocomplete="off" />
      </label>`;
    }).join('');

    els.optSize.value = o.size;
    els.optBg.value = Math.round(o.bgOpacity * 100);
    els.optRadius.value = o.radius;
    els.optWidth.value = o.width;
    els.optMax.value = o.max;
    els.optTtl.value = o.ttl > 0 ? o.ttl : FALLBACK_OVERLAY.ttl;
    syncStyleControls();
    updateOverlayUrl();
  }

  function syncStyleControls() {
    const draft = state.styleDraft;
    if (!draft) return;
    const o = draft.overlay;
    els.valSize.textContent = `${o.size}px`;
    els.valBg.textContent = `${Math.round(o.bgOpacity * 100)}%`;
    els.valRadius.textContent = `${o.radius}px`;
    els.valWidth.textContent = `${o.width}px`;
    els.valMax.textContent = `${o.max} 条`;
    const ttlPerm = o.ttl === 0;
    els.optTtlPerm.checked = ttlPerm;
    els.optTtl.disabled = ttlPerm;
    if (!ttlPerm) els.optTtl.value = o.ttl;
    els.valTtl.textContent = ttlPerm ? '永久' : `${Math.round(o.ttl / 1000)} 秒`;
    for (const btn of $$('button', els.optLayout)) btn.classList.toggle('active', btn.dataset.val === o.layout);
    for (const btn of $$('button', els.optAlign)) btn.classList.toggle('active', btn.dataset.val === o.align);
    for (const btn of $$('button', els.optPos)) btn.classList.toggle('active', btn.dataset.val === o.position);
    for (const btn of $$('button', els.optAnim)) btn.classList.toggle('active', btn.dataset.val === o.anim);
    els.optBadge.checked = Boolean(o.badge);
    for (const card of $$('.theme-card', els.themeGrid)) card.classList.toggle('selected', card.dataset.theme === o.theme);
    for (const chip of $$('.pick-chip[data-type]', els.typePicks)) chip.classList.toggle('active', o.types.includes(chip.dataset.type));
    for (const chip of $$('.pick-chip[data-extra]', els.extraPicks)) chip.classList.toggle('active', Boolean(o.extras && o.extras[chip.dataset.extra]));
    for (const chip of $$('.pick-chip[data-platform]', els.platformPicks)) chip.classList.toggle('active', o.platforms.includes(chip.dataset.platform));
  }

  /** 与已保存配置的差异生成为 URL 查询串：保存后自然收敛为干净的 /overlay */
  function buildOverlayQuery() {
    const draft = state.styleDraft;
    if (!draft) return '';
    const o = draft.overlay;
    const base = { ...FALLBACK_OVERLAY, ...(state.settings.overlay || {}) };
    const joinTypes = (list) => [...(list || [])].sort().join(',');
    const p = new URLSearchParams();
    if (o.theme !== base.theme) p.set('theme', o.theme);
    if (o.size !== base.size) p.set('size', String(o.size));
    if (o.bgOpacity !== base.bgOpacity) p.set('bg', String(o.bgOpacity));
    if (o.radius !== base.radius) p.set('radius', String(o.radius));
    if (o.width !== base.width) p.set('width', String(o.width));
    if (o.layout !== base.layout) p.set('layout', o.layout);
    if (o.align !== base.align) p.set('align', o.align);
    if (o.position !== base.position) p.set('pos', o.position);
    if (o.max !== base.max) p.set('max', String(o.max));
    if (o.ttl !== base.ttl) p.set('ttl', String(o.ttl));
    if (o.anim !== base.anim) p.set('anim', o.anim);
    if (Boolean(o.badge) !== Boolean(base.badge)) p.set('badge', o.badge ? '1' : '0');
    if (joinTypes(o.types) !== joinTypes(base.types)) p.set('types', o.types.join(','));
    if (o.platforms.length || (base.platforms || []).length) p.set('platforms', o.platforms.join(','));
    if (o.keyword !== base.keyword) p.set('keyword', o.keyword || '');
    const extraOrder = (state.settings.overlayExtras || FALLBACK_EXTRAS).map((x) => x.id);
    const activeExtras = extraOrder.filter((id) => o.extras && o.extras[id]);
    const baseExtras = extraOrder.filter((id) => base.extras && base.extras[id]);
    if (activeExtras.join(',') !== baseExtras.join(',')) p.set('extras', activeExtras.join(','));

    const savedAliases = state.settings.platformAliases || {};
    const ids = new Set([...Object.keys(savedAliases), ...Object.keys(draft.platformAliases)]);
    const aliasParts = [];
    for (const id of ids) {
      const now = String(draft.platformAliases[id] || '').trim().slice(0, 12);
      const before = String(savedAliases[id] || '').trim();
      if (now !== before) aliasParts.push(`${id}=${now}`);
    }
    if (aliasParts.length) p.set('aliases', aliasParts.join(','));
    return p.toString();
  }

  function updateOverlayUrl() {
    const qs = buildOverlayQuery();
    const url = `${window.location.origin}/overlay${qs ? `?${qs}` : ''}`;
    if (els.overlayUrl) els.overlayUrl.value = url;
    return url;
  }

  function sendPreview() {
    if (!state.previewReady || !state.styleDraft) return;
    const frame = els.overlayPreview;
    if (!frame || !frame.contentWindow) return;
    frame.contentWindow.postMessage({
      type: 'danmaku-hub:preview',
      overlay: state.styleDraft.overlay,
      platformAliases: cleanAliasMap(state.styleDraft.platformAliases),
    }, window.location.origin);
  }

  function onDraftChange() {
    syncStyleControls();
    updateOverlayUrl();
    sendPreview();
  }

  function resetStyleDraft() {
    const def = state.settings.overlayDefaults || FALLBACK_OVERLAY;
    state.styleDraft = {
      overlay: {
        ...FALLBACK_OVERLAY, ...def,
        types: [...(def.types || FALLBACK_OVERLAY.types)],
        platforms: [...(def.platforms || [])],
        extras: { ...FALLBACK_OVERLAY.extras, ...(def.extras || {}) },
      },
      platformAliases: {},
    };
    renderStyleEditor();
    sendPreview();
  }

  async function saveStyleSettings() {
    if (!state.styleDraft) return;
    const btn = els.styleSave;
    const original = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<span>保存中…</span>';
    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          overlay: state.styleDraft.overlay,
          platformAliases: cleanAliasMap(state.styleDraft.platformAliases),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `保存失败（HTTP ${res.status}）`);
      applySettingsLocal(data);
      refreshAliasViews();
      updateOverlayUrl();
      closeStyleModal();
      toast('浮层样式已保存，OBS 浮层实时生效', 'ok');
    } catch (err) {
      toast(err.message || '保存失败', 'err');
    } finally {
      btn.disabled = false;
      btn.innerHTML = original;
    }
  }

  async function copyOverlayUrl() {
    const url = els.overlayUrl.value;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(url);
      } else {
        els.overlayUrl.select();
        document.execCommand('copy');
      }
      toast('OBS 地址已复制', 'ok');
    } catch (_) {
      els.overlayUrl.select();
      toast('复制失败，请手动复制地址', 'err');
    }
  }

  function bindStyleEvents() {
    els.btnStyle.addEventListener('click', openStyleModal);
    els.styleClose.addEventListener('click', closeStyleModal);
    els.styleCancel.addEventListener('click', closeStyleModal);
    els.styleSave.addEventListener('click', saveStyleSettings);
    els.styleReset.addEventListener('click', resetStyleDraft);
    els.btnCopyUrl.addEventListener('click', copyOverlayUrl);
    els.styleModal.addEventListener('mousedown', (e) => { if (e.target === els.styleModal) closeStyleModal(); });
    els.overlayPreview.addEventListener('load', () => {
      state.previewReady = true;
      sendPreview();
    });

    els.themeGrid.addEventListener('click', (e) => {
      const card = e.target.closest('.theme-card');
      if (!card || !state.styleDraft) return;
      state.styleDraft.overlay.theme = card.dataset.theme;
      onDraftChange();
    });

    const sliders = [
      ['optSize', (v) => ({ size: v })],
      ['optBg', (v) => ({ bgOpacity: v / 100 })],
      ['optRadius', (v) => ({ radius: v })],
      ['optWidth', (v) => ({ width: v })],
      ['optMax', (v) => ({ max: v })],
      ['optTtl', (v) => ({ ttl: v })],
    ];
    for (const [id, build] of sliders) {
      els[id].addEventListener('input', () => {
        if (!state.styleDraft) return;
        Object.assign(state.styleDraft.overlay, build(Number(els[id].value)));
        onDraftChange();
      });
    }

    const segGroups = [
      ['optLayout', 'layout'],
      ['optAlign', 'align'],
      ['optPos', 'position'],
      ['optAnim', 'anim'],
    ];
    for (const [id, key] of segGroups) {
      els[id].addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-val]');
        if (!btn || !state.styleDraft) return;
        state.styleDraft.overlay[key] = btn.dataset.val;
        onDraftChange();
      });
    }

    els.optTtlPerm.addEventListener('change', () => {
      if (!state.styleDraft) return;
      const o = state.styleDraft.overlay;
      o.ttl = els.optTtlPerm.checked ? 0 : (Number(els.optTtl.value) || FALLBACK_OVERLAY.ttl);
      onDraftChange();
    });

    els.optBadge.addEventListener('change', () => {
      if (!state.styleDraft) return;
      state.styleDraft.overlay.badge = els.optBadge.checked;
      onDraftChange();
    });

    els.typePicks.addEventListener('click', (e) => {
      const chip = e.target.closest('.pick-chip[data-type]');
      if (!chip || !state.styleDraft) return;
      const o = state.styleDraft.overlay;
      const id = chip.dataset.type;
      const idx = o.types.indexOf(id);
      if (idx >= 0) {
        if (o.types.length <= 1) { toast('至少保留一种展示类型', 'err'); return; }
        o.types.splice(idx, 1);
      } else {
        o.types.push(id);
      }
      onDraftChange();
    });

    els.extraPicks.addEventListener('click', (e) => {
      const chip = e.target.closest('.pick-chip[data-extra]');
      if (!chip || !state.styleDraft) return;
      const o = state.styleDraft.overlay;
      if (!o.extras) o.extras = { ...FALLBACK_OVERLAY.extras };
      const id = chip.dataset.extra;
      o.extras[id] = !o.extras[id];
      onDraftChange();
    });

    els.platformPicks.addEventListener('click', (e) => {
      const chip = e.target.closest('.pick-chip[data-platform]');
      if (!chip || !state.styleDraft) return;
      const o = state.styleDraft.overlay;
      const id = chip.dataset.platform;
      const idx = o.platforms.indexOf(id);
      if (idx >= 0) o.platforms.splice(idx, 1); else o.platforms.push(id);
      onDraftChange();
    });

    els.aliasGrid.addEventListener('input', (e) => {
      const input = e.target.closest('input[data-alias]');
      if (!input || !state.styleDraft) return;
      const id = input.dataset.alias;
      if (input.value.trim()) state.styleDraft.platformAliases[id] = input.value;
      else delete state.styleDraft.platformAliases[id];
      onDraftChange();
    });
  }

  /* ---------------- Init ---------------- */

  function bindSendEvents() {
    if (!els.sendModal) return;
    els.btnSend.addEventListener('click', openSendModal);
    els.sendClose.addEventListener('click', closeSendModal);
    els.sendCancel.addEventListener('click', closeSendModal);
    els.sendModal.addEventListener('mousedown', (e) => { if (e.target === els.sendModal) closeSendModal(); });
    els.sendText.addEventListener('input', updateSendSubmit);
    els.sendText.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        submitSend();
      }
    });
    els.sendSubmit.addEventListener('click', submitSend);

    els.sendTargets.addEventListener('change', (e) => {
      const cb = e.target.closest('input[data-target]');
      if (!cb || cb.disabled) return;
      const key = cb.dataset.target;
      if (cb.checked) state.send.selected.add(key);
      else state.send.selected.delete(key);
      const row = cb.closest('.send-target');
      if (row) row.classList.toggle('checked', cb.checked);
      saveSendSelection();
      updateSendSubmit();
    });

    const selectByFilter = (predicate) => {
      const next = new Set();
      for (const room of state.rooms.values()) {
        if (!sendCapFor(room).supported) continue;
        if (!predicate || predicate(room)) next.add(room.key);
      }
      state.send.selected = next;
      saveSendSelection();
      renderSendTargets();
    };
    els.sendSelectAll.addEventListener('click', () => selectByFilter(null));
    els.sendSelectLive.addEventListener('click', () => selectByFilter((room) => room.status === 'live'));
    els.sendClearSel.addEventListener('click', () => selectByFilter(() => false));
  }

  function bindEvents() {
    els.btnAdd.addEventListener('click', openModal);
    els.modalClose.addEventListener('click', closeModal);
    els.modalCancel.addEventListener('click', closeModal);
    els.modalSubmit.addEventListener('click', submitAddRoom);
    els.addModal.addEventListener('mousedown', (e) => { if (e.target === els.addModal) closeModal(); });

    els.platformGrid.addEventListener('click', (e) => {
      const tile = e.target.closest('[data-platform]');
      if (!tile) return;
      state.modal.platform = tile.dataset.platform;
      renderModalPlatforms();
      renderModalModes();
      updateModalDynamic();
      els.formError.classList.add('hidden');
    });
    els.modeList.addEventListener('click', (e) => {
      const tile = e.target.closest('[data-mode]');
      if (!tile) return;
      state.modal.mode = tile.dataset.mode;
      renderModalModes();
      updateModalDynamic();
      els.formError.classList.add('hidden');
    });
    els.inputRoomId.addEventListener('input', () => {
      if (state.modal.mode === 'bridge') updateModalDynamic();
      els.formError.classList.add('hidden');
    });
    els.appHint.addEventListener('input', (e) => {
      if (e.target && e.target.id === 'inputAppPort') {
        state.modal.appPort = e.target.value.trim();
        els.formError.classList.add('hidden');
      }
    });
    els.accountBox.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-acc]');
      if (!btn) return;
      handleAccountAction(btn.dataset.acc);
    });
    els.qrRefresh.addEventListener('click', startQrLogin);
    els.qrCancel.addEventListener('click', () => {
      stopQr();
      renderAccountBox();
    });

    // 房间操作（事件委托）
    els.roomList.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const card = btn.closest('.room-card');
      if (!card) return;
      const key = card.dataset.key;
      const action = btn.dataset.action;
      if (action === 'remove') {
        const room = state.rooms.get(key);
        const name = room ? (room.label || `${platformOf(room.platform).name} · ${room.roomId}`) : key;
        if (!window.confirm(`确定移除「${name}」吗？`)) return;
      }
      roomAction(key, action);
    });

    // 平台筛选
    els.platformChips.addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      const pid = chip.dataset.platform;
      if (pid === '__all__') {
        state.filters.platforms.clear();
      } else if (state.filters.platforms.has(pid)) {
        state.filters.platforms.delete(pid);
      } else {
        state.filters.platforms.add(pid);
      }
      state.chipsSig = '';
      renderChips(true);
      renderFeed();
    });

    // 类型筛选
    els.typeFilter.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-type]');
      if (!btn) return;
      for (const b of $$('button', els.typeFilter)) b.classList.toggle('active', b === btn);
      state.filters.type = btn.dataset.type;
      renderFeed();
    });

    // 搜索
    let searchTimer = null;
    els.searchInput.addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.filters.keyword = els.searchInput.value.trim().toLowerCase();
        renderFeed();
      }, 120);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === '/' && els.addModal.classList.contains('hidden') && els.sendModal.classList.contains('hidden') && !['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) {
        e.preventDefault();
        els.searchInput.focus();
      }
      if (e.key === 'Escape') {
        if (!els.sendModal.classList.contains('hidden')) closeSendModal();
        else if (!els.styleModal.classList.contains('hidden')) closeStyleModal();
        else if (!els.addModal.classList.contains('hidden')) closeModal();
        else if (document.activeElement === els.searchInput) { els.searchInput.blur(); }
      }
    });

    // 滚动跟随
    els.feedWrap.addEventListener('scroll', () => {
      const wrap = els.feedWrap;
      const nearBottom = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 70;
      state.follow = nearBottom;
      els.jumpLatest.classList.toggle('hidden', nearBottom || !els.feed.children.length);
    }, { passive: true });
    els.jumpLatest.addEventListener('click', () => {
      state.follow = true;
      els.jumpLatest.classList.add('hidden');
      scrollToBottom();
    });

    els.btnPause.addEventListener('click', togglePause);
    els.btnClear.addEventListener('click', () => {
      state.events = [];
      state.pending = [];
      renderFeed();
      updatePauseUi();
      toast('已清空当前视图（不影响服务端缓存）');
    });
    els.btnExport.addEventListener('click', exportData);
    els.btnOverlay.addEventListener('click', () => {
      window.open('/overlay', '_blank', 'noopener');
    });

    bindSendEvents();

    window.addEventListener('resize', renderChart);
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(() => renderChart());
      ro.observe(els.trendChart.parentElement);
    }
  }

  function startClock() {
    const tick = () => {
      const now = new Date();
      const p = (n) => String(n).padStart(2, '0');
      els.clock.textContent = `${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}`;
    };
    tick();
    setInterval(tick, 1000);
  }

  function init() {
    els.roomList = $('#roomList');
    els.roomsFoot = $('#roomsFoot');
    els.platformChips = $('#platformChips');
    els.feed = $('#feed');
    els.feedWrap = $('#feedWrap');
    els.feedCount = $('#feedCount');
    els.emptyFeed = $('#emptyFeed');
    els.jumpLatest = $('#jumpLatest');
    els.feedHint = $('#feedHint');
    els.feedPending = $('#feedPending');
    els.typeFilter = $('#typeFilter');
    els.searchInput = $('#searchInput');
    els.btnPause = $('#btnPause');
    els.btnClear = $('#btnClear');
    els.btnExport = $('#btnExport');
    els.btnOverlay = $('#btnOverlay');
    els.btnStyle = $('#btnStyle');
    els.btnAdd = $('#btnAdd');
    els.mRooms = $('#mRooms');
    els.mRate = $('#mRate');
    els.mTotal = $('#mTotal');
    els.mGift = $('#mGift');
    els.livePill = $('#livePill');
    els.liveText = $('#liveText');
    els.clock = $('#clock');
    els.trendChart = $('#trendChart');
    els.trendRange = $('#trendRange');
    els.chartLegend = $('#chartLegend');
    els.giftRank = $('#giftRank');
    els.platformShare = $('#platformShare');
    els.hotWords = $('#hotWords');
    els.addModal = $('#addModal');
    els.modalClose = $('#modalClose');
    els.modalCancel = $('#modalCancel');
    els.modalSubmit = $('#modalSubmit');
    els.platformGrid = $('#platformGrid');
    els.modeList = $('#modeList');
    els.inputRoomId = $('#inputRoomId');
    els.inputLabel = $('#inputLabel');
    els.inputCookie = $('#inputCookie');
    els.cookieField = $('#cookieField');
    els.cookieLabel = $('#cookieLabel');
    els.cookieTag = $('#cookieTag');
    els.cookieHint = $('#cookieHint');
    els.accountBox = $('#accountBox');
    els.qrPanel = $('#qrPanel');
    els.qrBox = $('#qrBox');
    els.qrStatus = $('#qrStatus');
    els.qrSub = $('#qrSub');
    els.qrRefresh = $('#qrRefresh');
    els.qrCancel = $('#qrCancel');
    els.bridgeHint = $('#bridgeHint');
    els.appHint = $('#appHint');
    els.formError = $('#formError');
    els.toasts = $('#toasts');

    els.styleModal = $('#styleModal');
    els.styleClose = $('#styleClose');
    els.styleCancel = $('#styleCancel');
    els.styleSave = $('#styleSave');
    els.styleReset = $('#styleReset');
    els.themeGrid = $('#themeGrid');
    els.optSize = $('#optSize');
    els.optBg = $('#optBg');
    els.optRadius = $('#optRadius');
    els.optWidth = $('#optWidth');
    els.optMax = $('#optMax');
    els.optTtl = $('#optTtl');
    els.optTtlPerm = $('#optTtlPerm');
    els.valSize = $('#valSize');
    els.valBg = $('#valBg');
    els.valRadius = $('#valRadius');
    els.valWidth = $('#valWidth');
    els.valMax = $('#valMax');
    els.valTtl = $('#valTtl');
    els.optLayout = $('#optLayout');
    els.optAlign = $('#optAlign');
    els.optPos = $('#optPos');
    els.optAnim = $('#optAnim');
    els.optBadge = $('#optBadge');
    els.typePicks = $('#typePicks');
    els.extraPicks = $('#extraPicks');
    els.platformPicks = $('#platformPicks');
    els.aliasGrid = $('#aliasGrid');
    els.overlayPreview = $('#overlayPreview');
    els.overlayUrl = $('#overlayUrl');
    els.btnCopyUrl = $('#btnCopyUrl');

    els.btnSend = $('#btnSend');
    els.sendModal = $('#sendModal');
    els.sendClose = $('#sendClose');
    els.sendCancel = $('#sendCancel');
    els.sendSubmit = $('#sendSubmit');
    els.sendText = $('#sendText');
    els.sendCount = $('#sendCount');
    els.sendTargets = $('#sendTargets');
    els.sendTargetHint = $('#sendTargetHint');
    els.sendTargetCount = $('#sendTargetCount');
    els.sendSelectAll = $('#sendSelectAll');
    els.sendSelectLive = $('#sendSelectLive');
    els.sendClearSel = $('#sendClearSel');
    els.sendResults = $('#sendResults');

    bindEvents();
    bindStyleEvents();
    startClock();
    renderChips(true);
    renderMetrics();
    connectWS();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
