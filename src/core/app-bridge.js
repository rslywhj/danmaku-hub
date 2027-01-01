'use strict';

/**
 * 本机直播 APP（哔哩哔哩直播姬、抖音直播伴侣、快手直播伴侣等）旁听基础设施。
 *
 * 原理：这些 APP 都是 Chromium 内核（CEF / Electron）。
 *  - 用 `--remote-debugging-port=<port>` 启动（或用户已这样启动）后，APP 会在 127.0.0.1 开出 DevTools 端口；
 *  - 通过 Chrome DevTools Protocol（CDP）连上 APP 的各个页面 target，开启 Network 域，
 *    监听 `Network.webSocketFrameReceived`，即可拿到 APP 自己（已登录、已完成签名/鉴权）收到的弹幕 WebSocket 帧；
 *  - 帧的解码复用各平台已有的协议解码器（见 connectors/app.js），因此不依赖签名算法、不受风控影响；
 *  - 另外可读取 APP 的 Cookie 罐（`Network.getAllCookies`），把登录态导入到本工具的 AccountStore。
 *
 * 所有 CDP / 网络访问都只针对 127.0.0.1，不向外部发送任何数据；也不修改 APP 文件与系统设置。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { CdpClient, sleep } = require('./browser');

/** 各直播 APP 的预设：默认调试端口、安装路径、Cookie 域名要求 */
const APP_PRESETS = {
  bilibili: {
    id: 'bilibili',
    appName: '哔哩哔哩直播姬',
    short: '直播姬',
    defaultPort: 9333,
    cookieDomains: ['bilibili.com'],
    requiredCookie: 'SESSDATA',
    envExe: 'DANMAKU_LIVEHIME_EXE',
    exeNames: ['livehime.exe'],
    dirs: ['bililive/livehime'],
    darwinApps: ['直播姬', 'LiveHime'],
  },
  douyin: {
    id: 'douyin',
    appName: '抖音直播伴侣',
    short: '直播伴侣',
    defaultPort: 9334,
    cookieDomains: ['douyin.com'],
    requiredCookie: '',
    envExe: 'DANMAKU_DOUYIN_APP_EXE',
    exeNames: ['StreamingTool.exe', 'webcast_mate.exe', 'DouyinStreamingTool.exe', '直播伴侣.exe'],
    dirs: [
      'DouyinStreamingTool',
      'webcast_mate',
      'Programs/DouyinStreamingTool',
    ],
  },
  kuaishou: {
    id: 'kuaishou',
    appName: '快手直播伴侣',
    short: '快手伴侣',
    defaultPort: 9335,
    cookieDomains: ['kuaishou.com'],
    requiredCookie: '',
    envExe: 'DANMAKU_KUAISHOU_APP_EXE',
    exeNames: ['KwaiLive.exe', 'LivePartner.exe', '快手直播伴侣.exe'],
    dirs: ['KwaiLive', 'Programs/KwaiLive'],
  },
};

/** 可选的 APP 旁听平台（弹幕帧能被现有解码器识别） */
const APP_SNIFF_PLATFORMS = ['douyin', 'kuaishou'];

function expandEnv(p, env) {
  return String(p || '').replace(/%([^%]+)%/g, (m, name) => env[name] || env[name.toUpperCase()] || m);
}

/** 在 Windows 上枚举常见安装盘符；其他系统返回空数组 */
function driveRoots() {
  if (process.platform !== 'win32') return [];
  const roots = [];
  for (const letter of ['C', 'D', 'E', 'F', 'G']) {
    try { if (fs.existsSync(`${letter}:\\`)) roots.push(`${letter}:\\`); } catch (_) { /* 忽略 */ }
  }
  return roots;
}

/** 生成某平台 APP 的候选可执行文件路径列表（按优先级排序） */
function appExeCandidates(platform, { env = process.env, platformName = process.platform } = {}) {
  const preset = APP_PRESETS[platform];
  if (!preset) return [];
  const out = [];
  const override = env[preset.envExe];
  if (override) out.push(expandEnv(override, env));
  const exeNames = preset.exeNames || [];
  if (platformName === 'win32') {
    const roots = driveRoots();
    const local = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    for (const root of roots) {
      for (const pf of [path.join(root, 'Program Files'), path.join(root, 'Program Files (x86)')]) {
        for (const rel of preset.dirs) {
          if (/^Programs\//.test(rel)) continue; // Programs\ 只出现在 LOCALAPPDATA 下
          for (const exe of exeNames) out.push(path.join(pf, rel, exe));
        }
      }
    }
    for (const rel of preset.dirs) {
      if (rel === 'KwaiLive') {
        // 快手直播伴侣常见于安装盘的 Program Files\KwaiLive，LOCALAPPDATA 下仅在 Programs\KwaiLive
        for (const exe of exeNames) out.push(path.join(local, 'Programs', rel, exe));
        continue;
      }
      for (const exe of exeNames) out.push(path.join(local, rel, exe));
    }
  } else if (platformName === 'darwin') {
    const names = preset.darwinApps || [];
    for (const name of names) out.push(`/Applications/${name}.app/Contents/MacOS/${name}`);
  }
  return out;
}

/** 在候选路径（含版本子目录）中查找 APP 可执行文件；找不到返回空字符串 */
function findAppExe(platform, { env = process.env, platformName = process.platform, existsSync = fs.existsSync, readdirSync = fs.readdirSync } = {}) {
  for (const exe of appExeCandidates(platform, { env, platformName })) {
    try {
      if (existsSync(exe)) return exe;
    } catch (_) { /* 忽略 */ }
  }
  // 有些 APP（如直播姬）实际 exe 在版本子目录中
  const preset = APP_PRESETS[platform];
  if (!preset) return '';
  for (const dir of appExeCandidates(platform, { env, platformName })) {
    const parent = path.dirname(dir);
    const exeName = path.basename(dir);
    try {
      const entries = readdirSync(parent, { withFileTypes: true });
      const subdirs = entries.filter((e) => e && e.isDirectory()).map((e) => e.name).sort().reverse();
      for (const sub of subdirs.slice(0, 6)) {
        const p = path.join(parent, sub, exeName);
        if (existsSync(p)) return p;
      }
    } catch (_) { /* 忽略 */ }
  }
  return '';
}

/** 从 `/json/list` 响应中提取页面目标 */
function parseTargets(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const t of list) {
    if (!t || !t.webSocketDebuggerUrl) continue;
    const type = String(t.type || 'page');
    if (type === 'service_worker' || type === 'worker' || type === 'shared_worker') continue;
    out.push({
      id: String(t.id || ''),
      type,
      title: String(t.title || ''),
      url: String(t.url || ''),
      wsUrl: String(t.webSocketDebuggerUrl),
    });
  }
  return out;
}

/** 探测本机某个端口上的 DevTools 服务；不可用返回 null */
async function probeDevTools(port, { fetchImpl = fetch, timeoutMs = 1200 } = {}) {
  const p = Number(port);
  if (!Number.isInteger(p) || p <= 0 || p > 65535) return null;
  const base = `http://127.0.0.1:${p}`;
  try {
    const sig = () => (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined);
    const vr = await fetchImpl(`${base}/json/version`, { signal: sig() });
    if (!vr || !vr.ok) return null;
    const version = await vr.json();
    if (!version || !version.webSocketDebuggerUrl) return null;
    let targets = [];
    try {
      const lr = await fetchImpl(`${base}/json/list`, { signal: sig() });
      if (lr && lr.ok) targets = parseTargets(await lr.json());
    } catch (_) { /* 忽略列表失败 */ }
    return {
      port: p,
      browser: String(version.Browser || ''),
      userAgent: String(version['User-Agent'] || ''),
      wsUrl: String(version.webSocketDebuggerUrl || ''),
      targets,
    };
  } catch (_) {
    return null;
  }
}

/** 等待 DevTools 端口就绪 */
async function waitForDevTools(port, { timeoutMs = 25000, intervalMs = 400, fetchImpl = fetch } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await probeDevTools(port, { fetchImpl });
    if (info) return info;
    await sleep(intervalMs);
  }
  return null;
}

const appErrors = {
  code: (code, message, status) => {
    const e = new Error(message);
    e.code = code;
    if (status) e.status = status;
    return e;
  },
};

/** 以远程调试端口拉起 APP（只监听 127.0.0.1；不改变 APP 的任何文件） */
function launchAppWithDebug(exe, { port, args = [], env = process.env } = {}) {
  const argv = [`--remote-debugging-port=${port}`, '--remote-allow-origins=*', ...args];
  const child = spawn(exe, argv, {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
    env,
  });
  child.on('error', () => { /* 由调用方通过端口探测兜底 */ });
  try { child.unref(); } catch (_) { /* 忽略 */ }
  return { pid: child.pid || 0, exe, args: argv };
}

/** 确保 APP 的调试端口可用：已开则直接复用；否则尝试查找安装并用调试端口拉起 */
async function ensureAppDebugPort(platform, {
  port,
  exe,
  launch = true,
  timeoutMs = 25000,
  fetchImpl = fetch,
  env = process.env,
  log = () => {},
  platformName = process.platform,
  waitImpl = waitForDevTools,
  launchImpl = launchAppWithDebug,
  probeImpl = probeDevTools,
} = {}) {
  const preset = APP_PRESETS[platform];
  if (!preset) throw appErrors.code('APP_UNSUPPORTED', `暂不支持从该平台 APP 获取（${platform}）`, 400);
  const p = Number(port) || preset.defaultPort;
  const existing = await probeImpl(p, { fetchImpl });
  if (existing) return { port: p, info: existing, launched: false };

  const exePath = exe || findAppExe(platform, { env, platformName });
  if (!launch || !exePath) {
    throw appErrors.code(
      'APP_NOT_FOUND',
      `未检测到${preset.appName}的调试端口 ${p}${exePath ? '' : '，也未在本机找到其安装目录'}：` +
      `请先完全退出${preset.short}，再用 \`--remote-debugging-port=${p}\` 参数启动它（或在房间 options.appExe 中指定可执行文件路径）`,
      400,
    );
  }

  log('info', `正在以调试端口 ${p} 启动${preset.appName}：${exePath}`);
  launchImpl(exePath, { port: p, env });
  const info = await waitImpl(p, { timeoutMs, fetchImpl });
  if (!info) {
    throw appErrors.code(
      'APP_PORT_TIMEOUT',
      `已尝试启动${preset.appName}，但调试端口 ${p} 在 ${Math.round(timeoutMs / 1000)} 秒内未就绪：请确认 APP 能正常打开、未被安全软件拦截；若 APP 已在运行（不带调试参数），请先完全退出后重试`,
      504,
    );
  }
  return { port: p, info, launched: true, exe: exePath };
}

/**
 * APP 调试会话：连接 APP 的所有页面 target，旁听 WebSocket 帧。
 * 事件：
 *  - 'attached'  (target)
 *  - 'wsCreated' ({requestId, url})
 *  - 'frame'     ({requestId, url, opcode, data})  data 为 Buffer
 *  - 'closed'    ()  所有已连接 target 断开
 */
class AppSession {
  constructor({ port, log = () => {}, clientFactory = null, refreshMs = 2000, fetchImpl = fetch } = {}) {
    this.port = Number(port);
    this.log = log;
    this.clientFactory = clientFactory;
    this.refreshMs = refreshMs;
    this.fetchImpl = fetchImpl;
    this.clients = new Map();
    this.failed = new Map();
    this.wsUrls = new Map();
    this.listeners = new Map();
    this.info = null;
    this.stopped = false;
    this.timer = null;
    this.started = false;
    this._hadTargets = false;
  }

  on(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(fn);
    return () => this.off(event, fn);
  }

  off(event, fn) {
    const set = this.listeners.get(event);
    if (set) set.delete(fn);
  }

  _emit(event, payload) {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      try { fn(payload); } catch (_) { /* 忽略监听器异常 */ }
    }
  }

  get targetCount() {
    return this.clients.size;
  }

  /** 当前已连接页面里取一个标题，供房间 meta 使用 */
  pageTitle() {
    for (const { target } of this.clients.values()) {
      if (target && target.title) return target.title;
    }
    return '';
  }

  async start() {
    if (this.started) return this;
    this.started = true;
    const info = await probeDevTools(this.port, { fetchImpl: this.fetchImpl });
    if (!info) {
      throw appErrors.code('APP_PORT_UNAVAILABLE', `未检测到调试端口 ${this.port}`, 400);
    }
    this.info = info;
    for (const target of info.targets) {
      // 逐个 attach，互不阻塞
      this._attachTarget(target).catch(() => {});
    }
    this.timer = setInterval(() => { this._refresh().catch(() => {}); }, this.refreshMs);
    if (this.timer.unref) this.timer.unref();
    // 给已存在的页面一点时间完成 CDP 握手
    for (let i = 0; i < 10 && this.clients.size === 0; i++) await sleep(100);
    return this;
  }

  async _refresh() {
    if (this.stopped) return;
    const info = await probeDevTools(this.port, { fetchImpl: this.fetchImpl });
    if (!info) return;
    this.info = info;
    const seen = new Set(info.targets.map((t) => t.id));
    for (const t of info.targets) {
      if (this.clients.has(t.id)) continue;
      const failAt = this.failed.get(t.id) || 0;
      if (Date.now() - failAt < 8000) continue;
      this._attachTarget(t).catch(() => {});
    }
    // target 已消失的旧连接直接关闭
    for (const [id, entry] of [...this.clients]) {
      if (seen.has(id)) continue;
      try { entry.client.close(); } catch (_) { /* 忽略 */ }
      this.clients.delete(id);
    }
    if (this._hadTargets && this.clients.size === 0) {
      this._hadTargets = false;
      this._emit('closed', {});
    }
  }

  async _attachTarget(target) {
    if (this.stopped || this.clients.has(target.id)) return;
    const client = this.clientFactory ? this.clientFactory(target.wsUrl, target) : new CdpClient(target.wsUrl);
    try {
      await client.connect();
    } catch (_) {
      this.failed.set(target.id, Date.now());
      return;
    }
    if (this.stopped) { try { client.close(); } catch (_) { /* 忽略 */ } return; }
    this.failed.delete(target.id);
    this.wsUrls.set(target.id, target.url); // 便于日志定位
    try { await client.send('Network.enable', {}, 8000); } catch (_) { /* 老版本可能不支持参数 */ }
    client.on('Network.webSocketCreated', (p) => {
      if (!p || !p.requestId) return;
      const url = String(p.url || '');
      if (url) this.wsUrls.set(p.requestId, url);
      this._emit('wsCreated', { requestId: String(p.requestId), url });
    });
    client.on('Network.webSocketFrameReceived', (p) => {
      if (this.stopped || !p || !p.response) return;
      const resp = p.response;
      const requestId = String(p.requestId || '');
      const opcode = Number(resp.opcode);
      let data;
      if (opcode === 2) {
        // 二进制帧在 CDP 中为 base64
        data = Buffer.from(String(resp.payloadData || ''), 'base64');
      } else {
        data = Buffer.from(String(resp.payloadData || ''), 'utf8');
      }
      if (!data.length) return;
      this._emit('frame', {
        requestId,
        url: this.wsUrls.get(requestId) || '',
        opcode,
        data,
      });
    });
    client.on('_closed', () => {
      const cur = this.clients.get(target.id);
      if (cur && cur.client === client) this.clients.delete(target.id);
      if (!this.stopped && this._hadTargets && this.clients.size === 0) {
        this._hadTargets = false;
        this._emit('closed', {});
      }
    });
    this.clients.set(target.id, { client, target });
    this._hadTargets = true;
    this._emit('attached', target);
  }

  /** 读取 APP 的 Cookie 罐（含 HttpOnly），失败返回 null */
  async getAllCookies() {
    for (const { client } of this.clients.values()) {
      try {
        const r = await client.send('Network.getAllCookies', {}, 8000);
        if (r && Array.isArray(r.cookies)) return r.cookies;
      } catch (_) { /* 继续尝试 */ }
      try {
        const r = await client.send('Storage.getCookies', {}, 8000);
        if (r && Array.isArray(r.cookies)) return r.cookies;
      } catch (_) { /* 继续尝试 */ }
    }
    return null;
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const { client } of this.clients.values()) {
      try { client.close(); } catch (_) { /* 忽略 */ }
    }
    this.clients.clear();
  }
}

/** 按域名过滤 Cookie 并拼成请求头（同名 Cookie 只保留第一个） */
function buildCookieHeader(cookies, domains) {
  const list = Array.isArray(cookies) ? cookies : [];
  const wanted = (Array.isArray(domains) ? domains : [domains]).filter(Boolean).map((d) => String(d).replace(/^\./, '').toLowerCase());
  const seen = new Set();
  const picked = [];
  for (const c of list) {
    if (!c || !c.name) continue;
    const domain = String(c.domain || '').replace(/^\./, '').toLowerCase();
    if (wanted.length && !wanted.some((d) => domain === d || domain.endsWith(`.${d}`))) continue;
    if (seen.has(c.name)) continue;
    seen.add(c.name);
    picked.push(c);
  }
  const header = picked.map((c) => `${c.name}=${c.value}`).join('; ');
  return { header, cookies: picked };
}

/**
 * 从本机 APP 提取登录态 Cookie：
 *  - 复用/拉起 APP 的调试端口 → 读取 Cookie 罐 → 按平台域名过滤并检查必需 Cookie。
 *  - 不会关闭 APP（用户可能正在用它直播）。
 */
async function extractAppCookies(platform, {
  port,
  exe,
  launch = true,
  timeoutMs = 25000,
  fetchImpl = fetch,
  env = process.env,
  log = () => {},
  platformName = process.platform,
  sessionFactory = null,
  waitImpl = waitForDevTools,
} = {}) {
  const preset = APP_PRESETS[platform];
  if (!preset) throw appErrors.code('APP_UNSUPPORTED', '该平台暂不支持从 APP 导入登录态', 400);
  const ensured = await ensureAppDebugPort(platform, { port, exe, launch, timeoutMs, fetchImpl, env, log, platformName, waitImpl });
  const session = sessionFactory
    ? sessionFactory({ port: ensured.port })
    : new AppSession({ port: ensured.port, log, fetchImpl });
  try {
    await session.start();
    for (let i = 0; i < 30 && session.targetCount === 0; i++) await sleep(100);
    if (session.targetCount === 0) {
      throw appErrors.code('APP_NO_PAGE', `${preset.appName}已启动，但没有可调试的页面（请等 APP 加载完成或先登录后重试）`, 504);
    }
    const all = await session.getAllCookies();
    if (!all) {
      throw appErrors.code('APP_COOKIE_FAILED', `读取${preset.appName} Cookie 失败（调试协议未返回数据）`, 502);
    }
    const { header, cookies } = buildCookieHeader(all, preset.cookieDomains);
    if (preset.requiredCookie && !cookies.some((c) => c.name === preset.requiredCookie && c.value)) {
      throw appErrors.code(
        'APP_NOT_LOGGED_IN',
        `${preset.appName}当前未登录或登录态已失效：请先在${preset.short}中完成登录（如需扫码/点击），再重新点击导入`,
        400,
      );
    }
    if (!header) {
      throw appErrors.code('APP_NOT_LOGGED_IN', `未在${preset.appName}中找到该平台登录态：请先在${preset.short}中登录后重试`, 400);
    }
    return { platform, cookie: header, cookies, port: ensured.port, launched: ensured.launched, exe: ensured.exe || exe || '' };
  } finally {
    try { session.stop(); } catch (_) { /* 忽略 */ }
  }
}

module.exports = {
  APP_PRESETS,
  APP_SNIFF_PLATFORMS,
  appExeCandidates,
  findAppExe,
  parseTargets,
  probeDevTools,
  waitForDevTools,
  launchAppWithDebug,
  ensureAppDebugPort,
  AppSession,
  buildCookieHeader,
  extractAppCookies,
  appErrors,
};
