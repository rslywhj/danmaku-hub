'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { URL } = require('url');
const { WsServer } = require('./src/ws/ws-server');
const { Store } = require('./src/core/store');
const { Hub } = require('./src/core/hub');
const { serveStatic } = require('./src/static');
const { PLATFORMS, MODES } = require('./src/core/platforms');
const { AccountStore } = require('./src/core/accounts');
const { BrowserLoginManager } = require('./src/core/browser-login');
const { APP_PRESETS, extractAppCookies } = require('./src/core/app-bridge');
const { fetchKuaishouMe } = require('./src/core/browser-login');
const biliAuth = require('./src/core/bilibili-auth');
const { SEND_CAPABILITIES } = require('./src/core/sender');

const PKG_INFO = require('./package.json');
const VERSION = PKG_INFO.version || '1.0.0';
const IS_PACKAGED = !!process.pkg;
const ARGV = process.argv.slice(1);
function argFlag(name) { return ARGV.includes(name); }
function argValue(name) {
  const pref = name + '=';
  const hit = ARGV.find((a) => a.startsWith(pref));
  if (hit) return hit.slice(pref.length);
  const i = ARGV.indexOf(name);
  return i >= 0 && ARGV[i + 1] && !ARGV[i + 1].startsWith('--') ? ARGV[i + 1] : '';
}

const PORT = Number(argValue('--port') || process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
// 打包成单文件 exe 后内部快照只读：数据目录改到 exe 同目录的 data/（可用 DANMAKU_DATA_DIR 覆盖）
const DATA_DIR = process.env.DANMAKU_DATA_DIR || (IS_PACKAGED ? path.join(path.dirname(process.execPath), 'data') : path.join(ROOT, 'data'));
// 单文件 exe 默认启动后自动打开浏览器（--no-open 或 DANMAKU_OPEN=0 可关闭）；node 直接运行时只认 --open
const AUTO_OPEN = argFlag('--open') || (IS_PACKAGED && !argFlag('--no-open') && process.env.DANMAKU_OPEN !== '0');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const MAX_BODY = 1024 * 1024;

function localUrl() {
  return `http://${HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST}:${PORT}`;
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch (_) { /* 打开浏览器失败不影响服务 */ }
}

function probeExistingService(url, cb) {
  const req = http.get(`${url}/api/health`, (res) => {
    let body = '';
    res.on('data', (c) => { body += c; });
    res.on('end', () => {
      try { cb(JSON.parse(body).ok === true); } catch (_) { cb(false); }
    });
  });
  req.on('error', () => cb(false));
  req.setTimeout(800, () => { req.destroy(); cb(false); });
}

const store = new Store({ max: 4000 });
const ws = new WsServer();
const accounts = new AccountStore({ dataDir: DATA_DIR, log, autoStart: false });
let hub;

accounts.on('updated', ({ platform, change }) => {
  ws.broadcast({ type: 'accounts', accounts: accounts.listSafe() });
  if ((change === 'added' || change === 'refreshed') && hub) hub.handleAccountUpdate(platform);
});

// 原平台登录页「陪看式」登录：打开本机浏览器，轮询 Cookie，登录成功后自动提取并持久化
const browserLogin = new BrowserLoginManager({
  dataDir: DATA_DIR,
  log: (level, msg) => log(level, msg),
  onSuccess: async (platform, result) => {
    accounts.setFromBrowser(platform, result);
  },
});

function log(level, msg) {
  const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  console.log(`[${t}] [${level}] ${msg}`);
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        const e = new Error('请求体过大');
        e.status = 413;
        reject(e);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (_) {
        const e = new Error('JSON 解析失败');
        e.status = 400;
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function seedDemoRooms() {
  const seeds = [
    { platform: 'bilibili', roomId: '9001001', label: '深夜游戏电台', mode: 'demo' },
    { platform: 'douyin', roomId: '8848001', label: '好物分享直播间', mode: 'demo' },
    { platform: 'kuaishou', roomId: '520520', label: '老铁手作工坊', mode: 'demo' },
    { platform: 'xiaohongshu', roomId: 'xhs-7721', label: '周末穿搭笔记', mode: 'demo' },
  ];
  for (const s of seeds) {
    try {
      const room = hub.addRoom(s);
      room.autoConnect = true;
    } catch (_) { /* 忽略重复 */ }
  }
  hub.saveConfig();
  setTimeout(() => {
    for (const room of hub.rooms.values()) {
      if (room.autoConnect && room.status === 'idle') room.connect({ silent: true }).catch(() => {});
    }
  }, 400);
}

/**
 * 从本机直播 APP（哔哩哔哩直播姬 / 抖音直播伴侣 / 快手直播伴侣）提取登录态并保存。
 * 会复用已运行的 APP 调试端口；未运行时自动带 `--remote-debugging-port` 拉起（不会关闭 APP）。
 */
async function importAccountFromApp(platform) {
  const preset = APP_PRESETS[platform];
  if (!preset) {
    const e = new Error('该平台暂不支持从 APP 导入登录态');
    e.status = 400;
    throw e;
  }
  const extracted = await extractAppCookies(platform, {
    log: (level, msg) => log(level, msg),
  });
  if (platform === 'bilibili') {
    const profile = await biliAuth.fetchNav(extracted.cookie);
    if (!profile) {
      const e = new Error(`${preset.appName}的 B 站登录态已失效：请在${preset.short}中重新登录后再点「从直播姬导入」`);
      e.status = 400;
      throw e;
    }
    const account = accounts.setFromApp('bilibili', { cookie: extracted.cookie, profile });
    log('info', `已从${preset.appName}导入登录态：${profile.uname || profile.uid}`);
    return { account, app: { name: preset.appName, launched: extracted.launched } };
  }
  if (platform === 'douyin') {
    const account = accounts.setFromApp('douyin', { cookie: extracted.cookie, profile: null });
    log('info', `已从${preset.appName}导入登录态`);
    return { account, app: { name: preset.appName, launched: extracted.launched } };
  }
  if (platform === 'kuaishou') {
    const profile = await fetchKuaishouMe(extracted.cookie);
    if (!profile) {
      const e = new Error(`${preset.appName}的登录态无效或已过期：请在${preset.short}中重新登录后重试`);
      e.status = 400;
      throw e;
    }
    const account = accounts.setFromApp('kuaishou', { cookie: extracted.cookie, profile });
    log('info', `已从${preset.appName}导入登录态：${profile.uname || profile.uid}`);
    return { account, app: { name: preset.appName, launched: extracted.launched } };
  }
  const e = new Error('该平台暂不支持从 APP 导入登录态');
  e.status = 400;
  throw e;
}

async function handleApi(req, res, url) {
  const { pathname } = url;
  const method = req.method || 'GET';

  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    });
    res.end();
    return;
  }

  try {
    if (pathname === '/api/health' && method === 'GET') {
      return sendJson(res, 200, { ok: true, uptime: process.uptime(), rooms: hub.rooms.size, version: VERSION });
    }

    if (pathname === '/api/platforms' && method === 'GET') {
      return sendJson(res, 200, {
        platforms: Object.values(PLATFORMS).map((p) => ({ ...p, send: SEND_CAPABILITIES[p.id] || null, modeInfo: p.modes.map((m) => MODES[m]) })),
        modes: MODES,
      });
    }

    if (pathname === '/api/settings' && method === 'GET') {
      return sendJson(res, 200, hub.getSettings());
    }

    if (pathname === '/api/settings' && (method === 'PUT' || method === 'PATCH')) {
      const body = await readJsonBody(req);
      return sendJson(res, 200, hub.updateSettings(body));
    }

    if (pathname === '/api/state' && method === 'GET') {
      return sendJson(res, 200, hub.snapshot());
    }

    /* ---------------- 平台登录态（扫码登录 / 持久化 / 自动续期） ---------------- */

    if (pathname === '/api/accounts' && method === 'GET') {
      return sendJson(res, 200, { accounts: accounts.listSafe(), browserLogin: browserLogin.statuses() });
    }

    const accountMatch = pathname.match(/^\/api\/accounts\/([^/]+)(?:\/(qrcode|cookie|refresh|browser-login|app-import))?$/);
    if (accountMatch) {
      const platform = decodeURIComponent(accountMatch[1]);
      const action = accountMatch[2];
      if (!PLATFORMS[platform]) return sendJson(res, 404, { error: '不支持的平台' });
      if (!action && method === 'GET') {
        return sendJson(res, 200, { account: accounts.getSafe(platform) });
      }
      if (!action && method === 'DELETE') {
        return sendJson(res, 200, accounts.remove(platform));
      }
      if (action === 'browser-login' && method === 'POST') {
        const state = await browserLogin.start(platform);
        return sendJson(res, 200, { state });
      }
      if (action === 'browser-login' && method === 'GET') {
        return sendJson(res, 200, {
          state: browserLogin.status(platform),
          account: accounts.getSafe(platform),
        });
      }
      if (action === 'browser-login' && method === 'DELETE') {
        const state = await browserLogin.cancel(platform);
        return sendJson(res, 200, { state });
      }
      if (action === 'app-import' && method === 'POST') {
        const result = await importAccountFromApp(platform);
        return sendJson(res, 200, result);
      }
      if (action === 'qrcode' && method === 'POST') {
        if (platform !== 'bilibili') return sendJson(res, 400, { error: '该平台暂不支持扫码登录' });
        const qr = await biliAuth.generateQr();
        return sendJson(res, 200, qr);
      }
      if (action === 'qrcode' && method === 'GET') {
        if (platform !== 'bilibili') return sendJson(res, 400, { error: '该平台暂不支持扫码登录' });
        const key = url.searchParams.get('key') || '';
        if (!key) return sendJson(res, 400, { error: '缺少扫码 key' });
        const result = await biliAuth.pollQr(key);
        if (result.state !== 'success') {
          const { cookies, cookie, refreshToken, profile, ...safe } = result;
          return sendJson(res, 200, safe);
        }
        // 凭据只落盘到 data/accounts.json，不通过接口回传
        const account = accounts.setFromQr(platform, result);
        return sendJson(res, 200, { state: 'success', account });
      }
      if (action === 'cookie' && method === 'POST') {
        const body = await readJsonBody(req);
        const account = await accounts.setManual(platform, body.cookie);
        return sendJson(res, 200, { account });
      }
      if (action === 'refresh' && method === 'POST') {
        const result = await accounts.checkPlatform(platform, { force: true });
        return sendJson(res, 200, { account: accounts.getSafe(platform), result });
      }
      return sendJson(res, 405, { error: '接口方法不支持' });
    }

    if (pathname === '/api/events' && method === 'GET') {
      const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit') || 200)));
      return sendJson(res, 200, { events: store.recent(limit), stats: store.stats() });
    }

    if (pathname === '/api/rooms' && method === 'POST') {
      const body = await readJsonBody(req);
      // 真实连接手动填写的 Cookie 统一收进登录态仓库持久化，避免散落在 config.json 里
      let payload = body;
      const manualCookie = body && body.mode === 'real' && body.options && typeof body.options.cookie === 'string'
        ? body.options.cookie.trim()
        : '';
      if (manualCookie && PLATFORMS[body.platform]) {
        await accounts.setManual(String(body.platform), manualCookie);
        payload = { ...body, options: { ...body.options } };
        delete payload.options.cookie;
      }
      const room = hub.addRoom(payload);
      await hub.connectRoom(room.key);
      return sendJson(res, 201, { room: room.toJSON() });
    }

    const roomMatch = pathname.match(/^\/api\/rooms\/([^/]+)(?:\/(connect|disconnect))?$/);
    if (roomMatch) {
      const key = decodeURIComponent(roomMatch[1]);
      const action = roomMatch[2];
      if (action === 'connect' && method === 'POST') {
        const room = await hub.connectRoom(key);
        return sendJson(res, 200, { room: room.toJSON() });
      }
      if (action === 'disconnect' && method === 'POST') {
        const room = await hub.disconnectRoom(key);
        return sendJson(res, 200, { room: room.toJSON() });
      }
      if (!action && method === 'DELETE') {
        hub.removeRoom(key);
        return sendJson(res, 200, { ok: true });
      }
      if (!action && method === 'PATCH') {
        const body = await readJsonBody(req);
        const room = hub.updateRoom(key, body);
        return sendJson(res, 200, { room: room.toJSON() });
      }
    }

    if (pathname === '/api/send' && method === 'POST') {
      const body = await readJsonBody(req);
      const result = await hub.sendDanmaku(body);
      return sendJson(res, 200, result);
    }

    if (pathname === '/api/ingest' && method === 'POST') {
      const body = await readJsonBody(req);
      const result = hub.ingest(body);
      return sendJson(res, 202, result);
    }

    if (pathname === '/api/events/clear' && method === 'POST') {
      store.events = [];
      hub.broadcast({ type: 'cleared' });
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { error: '接口不存在' });
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) log('error', err.stack || err.message);
    return sendJson(res, status, { error: err.message || '服务器内部错误' });
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url);
    return;
  }
  serveStatic(req, res, PUBLIC_DIR, url.pathname);
});

ws.onOpen = (client) => {
  if (!hub) return;
  client.sendJson({ type: 'snapshot', state: hub.snapshot() });
};
ws.onMessage = (client, msg) => {
  if (msg.type === 'ping') client.sendJson({ type: 'pong', t: Date.now() });
};

hub = new Hub({
  store,
  broadcast: (msg) => ws.broadcast(msg),
  dataDir: DATA_DIR,
  log,
  accounts,
});
accounts.start();

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  ws.handleUpgrade(req, socket);
});

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    const url = localUrl();
    log('error', `端口 ${PORT} 已被占用，正在检查是否已有弹幕聚合台在运行…`);
    probeExistingService(url, (running) => {
      if (running) {
        log('info', `检测到已有实例在运行：${url}${AUTO_OPEN ? '，直接打开浏览器' : ''}`);
        if (AUTO_OPEN) openBrowser(url);
        setTimeout(() => process.exit(0), AUTO_OPEN ? 1600 : 200);
      } else {
        log('error', `端口 ${PORT} 被其他程序占用：请换一个端口，例如 danmaku-hub.exe --port 8790（或设置环境变量 PORT）`);
        setTimeout(() => process.exit(1), 300);
      }
    });
    return;
  }
  log('error', `服务启动失败：${err && err.stack ? err.stack : err}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const url = localUrl();
  log('info', '====================================================');
  log('info', `  弹幕聚合台已启动  ${url}  v${VERSION}${IS_PACKAGED ? '（Windows 便携版）' : ''}`);
  log('info', `  OBS 浮层地址      ${url}/overlay`);
  log('info', `  数据目录          ${DATA_DIR}`);
  log('info', '====================================================');
  if (AUTO_OPEN) {
    log('info', '即将自动打开浏览器（--no-open 可关闭）…');
    setTimeout(() => openBrowser(url), 400);
  }
  if (process.env.DANMAKU_NO_SEED === '1') return;
  if (!fs.existsSync(CONFIG_FILE)) {
    log('info', '首次启动，写入一组演示房间（模拟弹幕）');
    seedDemoRooms();
  } else {
    const n = hub.restoreConnections();
    if (n) log('info', `自动恢复 ${n} 个房间连接`);
  }
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('info', `收到 ${signal}，正在保存配置并退出…`);
  ws.close();
  try { await browserLogin.stopAll(); } catch (_) { /* noop */ }
  try { await hub.shutdown(); } catch (_) { /* noop */ }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 800).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (err) => log('error', `uncaughtException: ${err.stack || err.message}`));
process.on('unhandledRejection', (err) => log('error', `unhandledRejection: ${err && err.stack ? err.stack : err}`));
