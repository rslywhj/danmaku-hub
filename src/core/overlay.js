'use strict';

/**
 * OBS 浮层的样式配置：主题模板、默认值、归一化与平台别名。
 * 服务端只负责保存与校验；具体视觉由 public/assets/overlay.css 的主题令牌实现。
 */
const { PLATFORMS } = require('./platforms');

const OVERLAY_THEMES = [
  { id: 'glass', name: '玻璃', desc: '深色半透明，百搭耐看' },
  { id: 'neon', name: '霓虹', desc: '平台色发光描边，科技感' },
  { id: 'bubble', name: '气泡', desc: '大圆角胶囊，轻松活泼' },
  { id: 'minimal', name: '极简', desc: '无底框描边文字，画面更干净' },
  { id: 'light', name: '浅色', desc: '白色卡片，适合明亮画面' },
];
const THEME_IDS = OVERLAY_THEMES.map((t) => t.id);

const OVERLAY_TYPE_OPTIONS = [
  { id: 'danmaku', name: '弹幕' },
  { id: 'gift', name: '礼物' },
  { id: 'superchat', name: '醒目留言' },
  { id: 'enter', name: '进场' },
  { id: 'follow', name: '关注' },
  { id: 'like', name: '点赞' },
  { id: 'share', name: '分享' },
];
const OVERLAY_TYPE_IDS = OVERLAY_TYPE_OPTIONS.map((t) => t.id);

/** 扩展信息开关：头像 / 粉丝团 / 舰长 / 会员 / 财富等级 */
const OVERLAY_EXTRA_OPTIONS = [
  { id: 'avatar', name: '头像' },
  { id: 'medal', name: '粉丝团' },
  { id: 'guard', name: '舰长' },
  { id: 'member', name: '会员' },
  { id: 'wealth', name: '财富等级' },
];
const OVERLAY_EXTRA_IDS = OVERLAY_EXTRA_OPTIONS.map((e) => e.id);
const DEFAULT_EXTRAS = { avatar: false, medal: false, guard: false, member: false, wealth: false };
const ALIGN_IDS = ['left', 'center', 'right'];
/** 行布局：line 单行；stack 双行（第一行用户信息/身份徽章，第二行弹幕正文） */
const OVERLAY_LAYOUT_OPTIONS = [
  { id: 'stack', name: '双行', desc: '用户信息在上、弹幕正文在下，适合开启头像与徽章' },
  { id: 'line', name: '单行', desc: '所有内容排成一行，紧凑省空间' },
];
const LAYOUT_IDS = OVERLAY_LAYOUT_OPTIONS.map((l) => l.id);
const POSITION_IDS = ['bottom', 'top'];
const ANIM_IDS = ['slide', 'fade', 'none'];

const OVERLAY_DEFAULTS = {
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
  extras: { ...DEFAULT_EXTRAS },
};

function clampNum(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 停留时长：显式 0 表示永久停留（不自动消失），其余夹取到 3000–120000 毫秒 */
function normalizeTtl(value, fallback) {
  if (value === 0 || value === '0') return 0;
  return Math.round(clampNum(value, 3000, 120000, fallback));
}

function normalizeTypes(value, fallback) {
  const raw = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(',') : []);
  const picked = OVERLAY_TYPE_IDS.filter((id) => raw.map((v) => String(v).trim()).includes(id));
  return picked.length ? picked : fallback.slice();
}

function normalizePlatforms(value, fallback) {
  const raw = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(',') : []);
  const picked = [];
  for (const item of raw) {
    const id = String(item).trim();
    if (PLATFORMS[id] && !picked.includes(id)) picked.push(id);
  }
  return picked.length ? picked : fallback.slice();
}

function normalizeExtras(value, fallback) {
  const base = fallback || DEFAULT_EXTRAS;
  let src = null;
  if (value && typeof value === 'object' && !Array.isArray(value)) src = value;
  else if (typeof value === 'string') {
    const picked = value.split(',').map((s) => s.trim()).filter(Boolean);
    src = {};
    for (const id of OVERLAY_EXTRA_IDS) src[id] = picked.includes(id);
  }
  const out = {};
  for (const id of OVERLAY_EXTRA_IDS) out[id] = src ? Boolean(src[id]) : Boolean(base[id]);
  return out;
}

/** 将任意输入归一化为合法的浮层配置：缺省字段沿用 base，数值/枚举统一夹取 */
function normalizeOverlay(input, base) {
  const b = { ...OVERLAY_DEFAULTS, ...(base && typeof base === 'object' ? base : {}) };
  const src = input && typeof input === 'object' ? input : {};
  const pick = (key) => (src[key] !== undefined ? src[key] : b[key]);

  return {
    theme: THEME_IDS.includes(pick('theme')) ? pick('theme') : b.theme,
    size: Math.round(clampNum(pick('size'), 12, 56, b.size)),
    bgOpacity: Math.round(clampNum(pick('bgOpacity'), 0, 1, b.bgOpacity) * 100) / 100,
    radius: Math.round(clampNum(pick('radius'), 0, 28, b.radius)),
    width: Math.round(clampNum(pick('width'), 240, 1600, b.width)),
    layout: LAYOUT_IDS.includes(pick('layout')) ? pick('layout') : b.layout,
    align: ALIGN_IDS.includes(pick('align')) ? pick('align') : b.align,
    position: POSITION_IDS.includes(pick('position')) ? pick('position') : b.position,
    max: Math.round(clampNum(pick('max'), 1, 20, b.max)),
    ttl: normalizeTtl(pick('ttl'), b.ttl),
    anim: ANIM_IDS.includes(pick('anim')) ? pick('anim') : b.anim,
    badge: typeof pick('badge') === 'boolean' ? pick('badge') : b.badge !== false,
    types: normalizeTypes(pick('types'), b.types),
    platforms: Array.isArray(src.platforms) || typeof src.platforms === 'string'
      ? normalizePlatforms(src.platforms, [])
      : b.platforms.slice(),
    keyword: String(pick('keyword') || '').trim().slice(0, 40),
    extras: normalizeExtras(pick('extras'), b.extras),
  };
}

/** 平台别名：{ platformId: '别名' }，空字符串表示移除别名、回退默认简称 */
function normalizeAliases(input) {
  const out = {};
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  for (const id of Object.keys(PLATFORMS)) {
    const raw = src[id];
    if (typeof raw !== 'string') continue;
    const alias = raw.trim().slice(0, 12);
    if (alias) out[id] = alias;
  }
  return out;
}

module.exports = {
  OVERLAY_THEMES,
  THEME_IDS,
  OVERLAY_TYPE_OPTIONS,
  OVERLAY_TYPE_IDS,
  OVERLAY_EXTRA_OPTIONS,
  OVERLAY_EXTRA_IDS,
  DEFAULT_EXTRAS,
  ALIGN_IDS,
  OVERLAY_LAYOUT_OPTIONS,
  LAYOUT_IDS,
  POSITION_IDS,
  ANIM_IDS,
  OVERLAY_DEFAULTS,
  normalizeOverlay,
  normalizeExtras,
  normalizeAliases,
};
