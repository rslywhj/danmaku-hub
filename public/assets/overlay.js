/* global window, document, WebSocket, URLSearchParams, fetch */
(function () {
  'use strict';

  const params = new URLSearchParams(window.location.search);
  const root = document.documentElement;
  const stage = document.getElementById('stage');
  const hint = document.getElementById('hint');
  if (window.parent !== window) document.body.classList.add('embedded');

  const DEFAULTS = {
    theme: 'glass',
    size: 22,
    bgOpacity: 0.66,
    radius: 12,
    width: 640,
    layout: 'stack',
    align: 'left',
    position: 'bottom',
    max: 7,
    ttl: 16000,
    anim: 'slide',
    badge: true,
    types: ['danmaku', 'gift', 'superchat'],
    platforms: [],
    keyword: '',
    extras: { avatar: false, medal: false, guard: false, member: false, wealth: false },
  };
  const THEME_IDS = ['glass', 'neon', 'bubble', 'minimal', 'light'];
  const LAYOUT_IDS = ['stack', 'line'];
  const ALIGN_IDS = ['left', 'center', 'right'];
  const POS_IDS = ['bottom', 'top'];
  const ANIM_IDS = ['slide', 'fade', 'none'];
  const TYPE_IDS = ['danmaku', 'gift', 'superchat', 'enter', 'follow', 'like', 'share'];
  const EXTRA_IDS = ['avatar', 'medal', 'guard', 'member', 'wealth'];

  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
  const num = (v, min, max, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) ? clamp(n, min, max) : fallback;
  };
  const listOf = (v) => (Array.isArray(v) ? v : String(v == null ? '' : v).split(','))
    .map((s) => String(s).trim())
    .filter(Boolean);

  function normalizeExtras(value, fallback) {
    const base = fallback || {};
    const out = {};
    for (const id of EXTRA_IDS) {
      if (value && typeof value === 'object' && !Array.isArray(value)) out[id] = Boolean(value[id]);
      else if (typeof value === 'string') out[id] = listOf(value).includes(id);
      else out[id] = Boolean(base[id]);
    }
    return out;
  }

  /** 将任意来源的配置归一化并夹取范围；缺省字段沿用 base */
  function normalize(src, base) {
    const b = base || DEFAULTS;
    const s = src && typeof src === 'object' ? src : {};
    const pick = (key) => (s[key] !== undefined ? s[key] : b[key]);
    const types = TYPE_IDS.filter((t) => listOf(pick('types')).includes(t));
    const rawPlatforms = listOf(pick('platforms'));
    const platforms = rawPlatforms.filter((p, i) => rawPlatforms.indexOf(p) === i);
    let badge;
    if (typeof pick('badge') === 'boolean') badge = pick('badge');
    else badge = !['0', 'false', 'off', 'no'].includes(String(pick('badge')).toLowerCase());
    return {
      theme: THEME_IDS.includes(pick('theme')) ? pick('theme') : b.theme,
      size: Math.round(num(pick('size'), 12, 56, b.size)),
      bgOpacity: Math.round(num(pick('bgOpacity'), 0, 1, b.bgOpacity) * 100) / 100,
      radius: Math.round(num(pick('radius'), 0, 28, b.radius)),
      width: Math.round(num(pick('width'), 240, 1600, b.width)),
      layout: LAYOUT_IDS.includes(pick('layout')) ? pick('layout') : b.layout,
      align: ALIGN_IDS.includes(pick('align')) ? pick('align') : b.align,
      position: POS_IDS.includes(pick('position')) ? pick('position') : b.position,
      max: Math.round(num(pick('max'), 1, 20, b.max)),
      ttl: (pick('ttl') === 0 || pick('ttl') === '0') ? 0 : Math.round(num(pick('ttl'), 3000, 120000, b.ttl)),
      anim: ANIM_IDS.includes(pick('anim')) ? pick('anim') : b.anim,
      badge,
      types: types.length ? types : b.types.slice(),
      platforms,
      keyword: String(pick('keyword') || '').trim().slice(0, 40),
      extras: normalizeExtras(pick('extras'), b.extras),
    };
  }

  /** URL 查询参数优先级最高，覆盖在已保存配置之上（便于一个 OBS 里放多套风格） */
  function applyUrlOverrides(cfg) {
    const has = (k) => params.has(k);
    if (has('theme') && THEME_IDS.includes(params.get('theme'))) cfg.theme = params.get('theme');
    if (has('size')) cfg.size = Math.round(num(params.get('size'), 12, 56, cfg.size));
    if (has('bg')) cfg.bgOpacity = Math.round(num(params.get('bg'), 0, 1, cfg.bgOpacity) * 100) / 100;
    if (has('radius')) cfg.radius = Math.round(num(params.get('radius'), 0, 28, cfg.radius));
    if (has('width')) cfg.width = Math.round(num(params.get('width'), 240, 1600, cfg.width));
    if (has('layout') && LAYOUT_IDS.includes(params.get('layout'))) cfg.layout = params.get('layout');
    if (has('align') && ALIGN_IDS.includes(params.get('align'))) cfg.align = params.get('align');
    const pos = params.get('pos') || params.get('position');
    if (pos && POS_IDS.includes(pos)) cfg.position = pos;
    if (has('max')) cfg.max = Math.round(num(params.get('max'), 1, 20, cfg.max));
    if (has('ttl')) {
      const raw = String(params.get('ttl')).trim().toLowerCase();
      cfg.ttl = (raw === '0' || raw === 'forever' || raw === 'perm')
        ? 0
        : Math.round(num(raw, 3000, 120000, cfg.ttl));
    }
    if (has('anim') && ANIM_IDS.includes(params.get('anim'))) cfg.anim = params.get('anim');
    if (has('badge')) {
      cfg.badge = !['0', 'false', 'off', 'no'].includes(String(params.get('badge')).toLowerCase());
    }
    if (has('types')) {
      const picked = TYPE_IDS.filter((t) => listOf(params.get('types')).includes(t));
      if (picked.length) cfg.types = picked;
    }
    if (has('platforms')) {
      const raw = listOf(params.get('platforms'));
      cfg.platforms = raw.filter((p, i) => raw.indexOf(p) === i);
    }
    if (has('keyword')) cfg.keyword = String(params.get('keyword') || '').trim().slice(0, 40);
    if (has('extras')) cfg.extras = normalizeExtras(params.get('extras'), cfg.extras);
    return cfg;
  }

  function parseAliasesParam(raw) {
    const out = {};
    if (!raw) return out;
    for (const part of String(raw).split(',')) {
      const i = part.indexOf('=');
      if (i <= 0) continue;
      const key = part.slice(0, i).trim();
      if (!key) continue;
      // 允许 "id=" 空值：表示忽略已保存别名、回退默认简称
      out[key] = part.slice(i + 1).trim().slice(0, 12);
    }
    return out;
  }

  const demo = params.get('demo') === '1' || params.get('demo') === 'true';
  const urlAliases = parseAliasesParam(params.get('aliases'));
  const platformMap = new Map();
  let savedAliases = {};
  let previewAliases = null; // 预览模式下来自父页面的草稿别名（整体覆盖已保存别名）
  let previewActive = false;

  let cfg = normalize({}, DEFAULTS);
  let allowedTypes = new Set(cfg.types);
  let keyword = '';

  function applyConfig() {
    document.body.dataset.theme = cfg.theme;
    document.body.dataset.pos = cfg.position;
    document.body.dataset.anim = cfg.anim;
    document.body.classList.toggle('no-badge', !cfg.badge);
    document.body.classList.toggle('layout-stack', cfg.layout === 'stack');
    document.body.classList.toggle('align-center', cfg.align === 'center');
    document.body.classList.toggle('align-right', cfg.align === 'right');
    root.style.setProperty('--size', `${cfg.size}px`);
    root.style.setProperty('--bg-opacity', String(cfg.bgOpacity));
    root.style.setProperty('--radius', `${cfg.radius}px`);
    root.style.setProperty('--max-w', `${cfg.width}px`);
    for (const id of EXTRA_IDS) {
      document.body.classList.toggle(`x-${id}`, Boolean(cfg.extras && cfg.extras[id]));
    }
    allowedTypes = new Set(cfg.types);
    keyword = cfg.keyword.toLowerCase();
  }

  function labelOf(id) {
    let alias = '';
    if (previewAliases) {
      alias = previewAliases[id] || '';
    } else if (Object.prototype.hasOwnProperty.call(urlAliases, id)) {
      alias = urlAliases[id] || '';
    } else {
      alias = savedAliases[id] || '';
    }
    if (alias) return alias;
    const pf = platformMap.get(id);
    return (pf && (pf.short || pf.name)) || id;
  }

  function platformOf(id) {
    const pf = platformMap.get(id) || { id, short: id, color: '#94a3b8' };
    return { color: pf.color || '#94a3b8', label: labelOf(id) };
  }

  function refreshRows() {
    for (const row of Array.from(stage.children)) {
      const id = row.dataset.platform;
      if (!id) continue;
      const badge = row.querySelector('.o-badge');
      if (badge) badge.textContent = labelOf(id);
      row.style.setProperty('--pc', platformOf(id).color);
    }
  }

  /* ---------------- 行渲染 ---------------- */

  function isAvatarUrl(value) {
    const url = String(value == null ? '' : value).trim();
    if (!url || url.length > 2048) return false;
    return /^https?:\/\//i.test(url) || /^data:image\/(png|jpe?g|webp|gif|svg\+xml)[;,]?/i.test(url);
  }

  function createRow(ev) {
    const pf = platformOf(ev.platform);
    const row = document.createElement('div');
    row.className = 'o-row';
    row.dataset.platform = ev.platform || '';
    row.style.setProperty('--pc', pf.color);

    const user = ev.user || {};

    // 舰长 / 提督 / 总督：整行高亮描边（1 舰长 蓝 / 2 提督 紫 / 3 总督 金）
    const guard = user.guard;
    const guardLevel = guard ? Math.min(3, Math.max(1, Math.round(Number(guard.level) || 1))) : 0;
    if (guardLevel) row.classList.add(`guard-${guardLevel}`);

    // 单行：head + main 横向排列；双行：head 在上、main 在下（由 body.layout-stack 控制）
    const head = document.createElement('span');
    head.className = 'o-head';
    const main = document.createElement('span');
    main.className = 'o-main';

    // 头像：真实图片加载失败时回退为首字母色块（显隐由 x-avatar 开关控制）
    const avatar = document.createElement('span');
    avatar.className = 'o-avatar';
    avatar.textContent = String(user.name || '?').trim().slice(0, 1) || '?';
    if (isAvatarUrl(user.avatar)) {
      const img = document.createElement('img');
      img.alt = '';
      img.decoding = 'async';
      // B 站等平台的图片 CDN 有防盗链：携带 127.0.0.1 / OBS 页面来源的 Referer 会返回 403，必须不带 Referer 请求
      img.referrerPolicy = 'no-referrer';
      img.src = user.avatar;
      img.addEventListener('error', () => { if (img.parentNode === avatar) avatar.removeChild(img); });
      avatar.appendChild(img);
    }
    head.appendChild(avatar);

    const badge = document.createElement('span');
    badge.className = 'o-badge';
    badge.textContent = pf.label;
    head.appendChild(badge);

    // 扩展信息：舰长 / 粉丝团 / 财富等级 / 会员
    if (guard && guard.name) {
      const el = document.createElement('span');
      el.className = `o-guard g${guardLevel || 1}`;
      el.textContent = guard.name;
      head.appendChild(el);
    }
    const medal = user.medal;
    if (medal && medal.name) {
      const el = document.createElement('span');
      el.className = 'o-medal';
      const mn = document.createElement('b');
      mn.textContent = medal.name;
      el.appendChild(mn);
      if (Number(medal.level) > 0) {
        const ml = document.createElement('i');
        ml.textContent = String(medal.level);
        el.appendChild(ml);
      }
      head.appendChild(el);
    }
    const wealth = Math.floor(Number(user.level) || 0);
    if (wealth > 0) {
      const el = document.createElement('span');
      el.className = 'o-wealth';
      el.textContent = `LV.${wealth}`;
      head.appendChild(el);
    }
    if (user.member) {
      const el = document.createElement('span');
      el.className = 'o-member';
      el.textContent = String(user.member).slice(0, 8);
      head.appendChild(el);
    }

    const nameOf = () => {
      const s = document.createElement('span');
      s.className = 'o-user';
      s.textContent = user.name || '匿名用户';
      return s;
    };

    if (ev.type === 'superchat') {
      // 醒目留言：独立卡片样式 + 金额等级，与普通弹幕明显区分
      row.classList.add('superchat');
      const value = scValue(ev);
      row.classList.add(`sc-tier-${scTier(value)}`);
      head.appendChild(nameOf());
      const tag = document.createElement('span');
      tag.className = 'o-sc-tag';
      tag.textContent = '醒目留言';
      head.appendChild(tag);
      const text = document.createElement('span');
      text.className = 'o-text';
      text.textContent = String(ev.content == null || ev.content === '' ? '发送了醒目留言' : ev.content);
      main.appendChild(text);
      const val = document.createElement('span');
      val.className = 'o-val';
      val.textContent = `¥${Math.round(value * 100) / 100}`;
      main.appendChild(val);
      row.appendChild(head);
      row.appendChild(main);
      return row;
    }

    if (ev.type === 'gift') {
      row.classList.add('gift');
      head.appendChild(nameOf());
      const g = ev.gift || {};
      const text = document.createElement('span');
      text.className = 'o-text';
      text.appendChild(document.createTextNode('送出 '));
      const gn = document.createElement('span');
      gn.className = 'o-gift-name';
      gn.textContent = g.name || '礼物';
      text.appendChild(gn);
      const countNode = document.createTextNode(` ×${g.count || 1}`);
      text.appendChild(countNode);
      main.appendChild(text);
      const val = document.createElement('span');
      val.className = 'o-val';
      const fmtVal = (gg) => `¥${Math.round((gg.value != null ? gg.value : (gg.unit || 0) * (gg.count || 1)) * 100) / 100}`;
      val.textContent = fmtVal(g);
      main.appendChild(val);
      row.appendChild(head);
      row.appendChild(main);
      // 连击合并更新：原地更新数量与金额，不新增行
      row._updateWith = (next) => {
        const ng = (next && next.gift) || {};
        if (ng.name) gn.textContent = ng.name;
        countNode.nodeValue = ` ×${ng.count || 1}`;
        val.textContent = fmtVal(ng);
      };
      return row;
    }

    if (ev.type === 'danmaku') {
      head.appendChild(nameOf());
      const text = document.createElement('span');
      text.className = 'o-text';
      text.textContent = String(ev.content == null ? '' : ev.content);
      main.appendChild(text);
      row.appendChild(head);
      row.appendChild(main);
      return row;
    }

    // 互动类（进场/关注/点赞/分享）
    row.classList.add('action');
    head.appendChild(nameOf());
    const text = document.createElement('span');
    text.className = 'o-text';
    text.textContent = ev.content || '';
    main.appendChild(text);
    row.appendChild(head);
    row.appendChild(main);
    return row;
  }

  function shouldShow(ev) {
    if (!ev || !ev.type) return false;
    if (cfg.platforms.length && !cfg.platforms.includes(ev.platform)) return false;
    if (!allowedTypes.has(ev.type)) return false;
    if (keyword) {
      const hay = `${ev.content || ''} ${(ev.user && ev.user.name) || ''}`.toLowerCase();
      if (!hay.includes(keyword)) return false;
    }
    return true;
  }

  function trimRows() {
    while (stage.children.length > cfg.max) stage.removeChild(stage.firstElementChild);
    hint.classList.toggle('hide', stage.children.length > 0);
  }

  /* ---------------- 醒目留言（SC）：金额与停留时长 ---------------- */

  const SC_EXTRA_MS = 5000;
  const SC_PER_YUAN_MS = 300;
  const SC_MAX_MS = 15 * 60 * 1000;

  function scValue(ev) {
    const g = (ev && ev.gift) || {};
    const raw = g.value != null ? Number(g.value) : Number(g.unit || 0) * Number(g.count || 1);
    return Number.isFinite(raw) && raw > 0 ? raw : 0;
  }

  function scTier(value) {
    if (value >= 1000) return 4;
    if (value >= 200) return 3;
    if (value >= 50) return 2;
    return 1;
  }

  /** 普通消息按配置 ttl；醒目留言至少停留双倍时长，并随金额递增，上限 15 分钟；ttl=0 永久时同样永久 */
  function displayMsFor(ev) {
    const base = cfg.ttl;
    if (!ev || ev.type !== 'superchat' || base === 0) return base;
    const extra = SC_EXTRA_MS + Math.round(scValue(ev) * SC_PER_YUAN_MS);
    return Math.min(SC_MAX_MS, Math.max(base * 2, base + extra));
  }

  function pushRow(ev) {
    const row = createRow(ev);
    row.dataset.id = ev.id || '';
    row._ev = ev;
    stage.appendChild(row);
    trimRows();
    let removed = false;
    const remove = () => {
      if (removed) return;
      removed = true;
      row.classList.add('out');
      setTimeout(() => {
        if (row.parentNode === stage) stage.removeChild(row);
        trimRows();
      }, 480);
    };
    // ttl 为 0 表示永久停留：不设定时器，只会在超过同屏条数时被新消息挤出
    row._scheduleRemove = (ms) => {
      if (row._timer) { clearTimeout(row._timer); row._timer = null; }
      if (ms > 0) row._timer = setTimeout(remove, ms);
    };
    row._scheduleRemove(displayMsFor(ev));
  }

  /** 连击礼物更新：找到同 id 的行原地更新数量/金额，并重新计算停留时间 */
  function updateRow(ev) {
    if (!ev || !ev.id) return false;
    for (const row of Array.from(stage.children)) {
      if (row.dataset.id !== ev.id || row.classList.contains('out')) continue;
      if (typeof row._updateWith === 'function') row._updateWith(ev);
      row._ev = ev;
      if (typeof row._scheduleRemove === 'function') row._scheduleRemove(displayMsFor(ev));
      return true;
    }
    return false;
  }

  /** 停留时长配置变化时，同步已显示行的移除计时（醒目留言按各自金额重新计算） */
  function rescheduleRows() {
    for (const row of Array.from(stage.children)) {
      if (typeof row._scheduleRemove === 'function') row._scheduleRemove(displayMsFor(row._ev));
    }
  }

  function reset() {
    stage.innerHTML = '';
    hint.classList.remove('hide');
  }

  /* ---------------- 服务端设置同步 ---------------- */

  function applyServerSettings(settings) {
    if (!settings) return;
    if (settings.platformAliases && typeof settings.platformAliases === 'object') {
      savedAliases = { ...settings.platformAliases };
    }
    if (!previewActive && settings.overlay && typeof settings.overlay === 'object') {
      const prevTtl = cfg.ttl;
      cfg = applyUrlOverrides(normalize(settings.overlay, DEFAULTS));
      applyConfig();
      if (cfg.ttl !== prevTtl) rescheduleRows();
    }
    refreshRows();
  }

  /* ---------------- 示例弹幕（样式预览 / 本地测试） ---------------- */

  const DEMO_USERS = [
    { name: '夜航星', level: 32, medal: { name: '小电视', level: 21 }, guard: { level: 2, name: '提督' }, member: '大会员' },
    { name: '芝士猫', level: 18, medal: { name: '小电视', level: 12 }, guard: null, member: '大会员' },
    { name: '小满', level: 45, medal: { name: '元气', level: 26 }, guard: { level: 3, name: '总督' }, member: '大会员' },
    { name: '橘子汽水', level: 12, medal: { name: '魔法', level: 8 }, guard: { level: 1, name: '舰长' }, member: '' },
    { name: '阿柚', level: 27, medal: { name: '星光', level: 15 }, guard: null, member: 'VIP' },
    { name: '不睡觉的鱼', level: 6, medal: null, guard: null, member: '' },
    { name: '南风', level: 38, medal: { name: '小电视', level: 30 }, guard: { level: 1, name: '舰长' }, member: '大会员' },
    { name: '一只鹿', level: 21, medal: { name: '小电视', level: 9 }, guard: null, member: '' },
  ];
  function demoAvatar(name) {
    const initial = String(name || '?').slice(0, 1);
    let hue = 0;
    for (const ch of String(name || '')) hue = (hue * 31 + ch.codePointAt(0)) % 360;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue},70%,58%)"/><stop offset="1" stop-color="hsl(${(hue + 48) % 360},66%,40%)"/></linearGradient></defs><rect width="64" height="64" rx="32" fill="url(#g)"/><text x="32" y="45" font-size="32" font-family="sans-serif" font-weight="700" fill="#fff" text-anchor="middle">${initial}</text></svg>`;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  }
  for (const u of DEMO_USERS) u.avatar = demoAvatar(u.name);
  const DEMO_TEXTS = ['主播好！', '这波操作太顶了', '666666', '刚进来就被吸引住了', '求个歌单', '画面好清楚', '哈哈哈哈哈', '蹲一个返场'];
  const DEMO_GIFTS = [
    { name: '小心心', unit: 0.1 }, { name: '辣条', unit: 1 }, { name: '奶茶', unit: 15 }, { name: '火箭', unit: 1000 },
  ];
  const DEMO_TYPES = ['danmaku', 'gift', 'danmaku', 'enter', 'danmaku', 'superchat', 'danmaku', 'like', 'follow', 'danmaku', 'share'];
  let demoSeq = 0;

  function makeSampleEvent(index) {
    const fallback = ['bilibili', 'douyin', 'kuaishou', 'xiaohongshu'];
    const pool = cfg.platforms.length ? cfg.platforms : fallback;
    const platform = pool[index % pool.length];
    const type = DEMO_TYPES[index % DEMO_TYPES.length];
    const user = { ...DEMO_USERS[(index * 3) % DEMO_USERS.length] };
    const base = { id: `demo-${index}`, platform, roomId: 'demo', type, ts: Date.now(), user };
    if (type === 'gift') {
      const g = DEMO_GIFTS[index % DEMO_GIFTS.length];
      const count = 1 + (index % 3);
      return { ...base, content: `送出 ${g.name} ×${count}`, gift: { name: g.name, count, unit: g.unit, value: g.unit * count } };
    }
    if (type === 'superchat') {
      const amounts = [30, 50, 100, 500, 1000];
      const value = amounts[Math.floor(index / DEMO_TYPES.length) % amounts.length];
      return { ...base, content: '加油，今天状态很好', gift: { name: '醒目留言', count: 1, unit: value, value } };
    }
    if (type === 'enter') return { ...base, content: '进入了直播间' };
    if (type === 'follow') return { ...base, content: '关注了主播' };
    if (type === 'like') return { ...base, content: '为主播点赞 ×10' };
    if (type === 'share') return { ...base, content: '分享直播间' };
    return { ...base, content: DEMO_TEXTS[index % DEMO_TEXTS.length] };
  }

  function startDemo() {
    const tick = () => {
      for (let tries = 0; tries < 16; tries++) {
        const ev = makeSampleEvent(demoSeq++);
        if (shouldShow(ev)) { pushRow(ev); break; }
      }
    };
    setTimeout(tick, 350);
    setInterval(tick, 1250);
  }

  /* ---------------- WebSocket ---------------- */

  function connect() {
    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
    let ws;
    try {
      ws = new WebSocket(`${proto}://${window.location.host}/ws`);
    } catch (_) {
      setTimeout(connect, 1500);
      return;
    }
    ws.onmessage = (evt) => {
      let msg;
      try { msg = JSON.parse(evt.data); } catch (_) { return; }
      if (msg.type === 'snapshot') {
        const data = msg.state || {};
        platformMap.clear();
        for (const p of data.platforms || []) platformMap.set(p.id, p);
        refreshRows();
        if (data.settings) applyServerSettings(data.settings);
        if (demo) return;
        reset();
        const recent = (data.events || []).filter(shouldShow).slice(-cfg.max);
        for (const ev of recent) pushRow(ev);
      } else if (msg.type === 'settings') {
        applyServerSettings(msg.settings);
      } else if (msg.type === 'event' && !demo) {
        if (!shouldShow(msg.event)) return;
        if (msg.update && updateRow(msg.event)) return;
        pushRow(msg.event);
      } else if (msg.type === 'cleared' && !demo) {
        reset();
      }
    };
    ws.onclose = () => setTimeout(connect, 1500);
    ws.onerror = () => { try { ws.close(); } catch (_) { /* noop */ } };
  }

  /* ---------------- 预览：父页面实时下发草稿样式 ---------------- */

  window.addEventListener('message', (event) => {
    if (window.parent === window) return;
    if (event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || data.type !== 'danmaku-hub:preview') return;
    previewActive = true;
    if (data.overlay) {
      const prevTtl = cfg.ttl;
      cfg = normalize(data.overlay, DEFAULTS);
      applyConfig();
      if (cfg.ttl !== prevTtl) rescheduleRows();
    }
    if (data.platformAliases && typeof data.platformAliases === 'object') {
      previewAliases = {};
      for (const key of Object.keys(data.platformAliases)) {
        const val = String(data.platformAliases[key] == null ? '' : data.platformAliases[key]).trim().slice(0, 12);
        if (val) previewAliases[key] = val;
      }
    }
    refreshRows();
  });

  /* ---------------- 启动 ---------------- */

  if (demo && hint) {
    hint.innerHTML = '正在生成示例弹幕…<span>样式实时预览中，实际使用时 OBS 浮层只展示真实事件</span>';
  }

  cfg = applyUrlOverrides(cfg);
  applyConfig();

  fetch('/api/settings', { headers: { Accept: 'application/json' } })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => { if (data) applyServerSettings(data); })
    .catch(() => {})
    .then(() => {
      connect();
      if (demo) startDemo();
    });
})();
