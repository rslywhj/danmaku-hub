'use strict';

/**
 * 本机浏览器（Chrome / Edge）自动探测与 Chrome DevTools Protocol（CDP）极简客户端。
 * 仅使用 Node 内置能力（child_process / http / WebSocket），不引入第三方依赖。
 *
 * 用途：
 *  - 原平台登录页扫码登录后，从浏览器 Cookie 罐中自动提取登录凭据（持久化到 AccountStore）；
 *  - 浏览器型连接器（如视频号助手）：复用已登录的浏览器配置目录，旁听页面自己的实时请求。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const { spawn } = require('child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function candidatePaths() {
  const env = process.env;
  const out = [];
  if (env.DANMAKU_BROWSER) out.push(env.DANMAKU_BROWSER);
  if (process.platform === 'win32') {
    const pf = env.ProgramFiles || 'C:/Program Files';
    const pf86 = env['ProgramFiles(x86)'] || 'C:/Program Files (x86)';
    const local = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    out.push(
      path.join(pf, 'Google/Chrome/Application/chrome.exe'),
      path.join(pf86, 'Google/Chrome/Application/chrome.exe'),
      path.join(local, 'Google/Chrome/Application/chrome.exe'),
      path.join(pf, 'Microsoft/Edge/Application/msedge.exe'),
      path.join(pf86, 'Microsoft/Edge/Application/msedge.exe'),
    );
  } else if (process.platform === 'darwin') {
    out.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    out.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge');
  }
  return out;
}

/** 查找本机可用的 Chrome / Edge 可执行文件 */
function findBrowser() {
  for (const p of candidatePaths()) {
    try { if (p && fs.existsSync(p)) return p; } catch (_) { /* 继续 */ }
  }
  return '';
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function httpJson(url, method = 'GET', timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try { resolve(JSON.parse(text)); } catch (err) { reject(new Error(`响应不是 JSON: ${text.slice(0, 80)}`)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    req.end();
  });
}

/** 极简 CDP 客户端（页面级 WebSocket） */
class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      let ws;
      try { ws = new WebSocket(this.wsUrl); } catch (err) { reject(err); return; }
      this.ws = ws;
      let opened = false;
      ws.addEventListener('open', () => { opened = true; resolve(this); });
      ws.addEventListener('error', () => {
        if (!opened) reject(new Error('CDP 连接失败'));
      });
      ws.addEventListener('close', () => {
        this.closed = true;
        for (const { reject: rej, timer } of this.pending.values()) {
          clearTimeout(timer);
          try { rej(new Error('CDP 连接已关闭')); } catch (_) { /* noop */ }
        }
        this.pending.clear();
        this._emit('_closed', {});
      });
      ws.addEventListener('message', (ev) => {
        let msg;
        try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch (_) { return; }
        if (msg.id && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.reject(new Error(msg.error.message || 'CDP 调用失败'));
          else p.resolve(msg.result);
          return;
        }
        if (msg.method) this._emit(msg.method, msg.params || {});
      });
    });
  }

  send(method, params = {}, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.closed || this.ws.readyState !== 1) {
        reject(new Error('CDP 尚未连接'));
        return;
      }
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 调用超时：${method}`));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (err) { clearTimeout(timer); this.pending.delete(id); reject(err); }
    });
  }

  on(event, handler) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(handler);
    return () => this.off(event, handler);
  }

  off(event, handler) {
    const set = this.listeners.get(event);
    if (set) set.delete(handler);
  }

  _emit(event, params) {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      try { fn(params); } catch (_) { /* 忽略监听器异常 */ }
    }
  }

  async evaluate(expression, { awaitPromise = false, returnByValue = true } = {}) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise, returnByValue });
    if (r && r.exceptionDetails) throw new Error(r.exceptionDetails.text || '页面脚本执行失败');
    return r && r.result ? r.result.value : undefined;
  }

  close() {
    this.closed = true;
    if (this.ws) {
      try { this.ws.close(); } catch (_) { /* noop */ }
      this.ws = null;
    }
  }
}

/**
 * 启动浏览器并打开指定页面，返回页面级 CDP 会话。
 * @param {object} opts { url, profileDir, headless, exe, extraArgs, timeoutMs, windowSize }
 */
async function openBrowser(opts = {}) {
  const exe = opts.exe || findBrowser();
  if (!exe) {
    const err = new Error('未找到本机 Chrome / Edge，请安装浏览器或设置环境变量 DANMAKU_BROWSER 指向可执行文件');
    err.code = 'NO_BROWSER';
    throw err;
  }
  const profileDir = opts.profileDir || path.join(os.tmpdir(), `danmaku-hub-profile-${Date.now()}`);
  fs.mkdirSync(profileDir, { recursive: true });
  const port = await getFreePort();
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--mute-audio',
    `--window-size=${opts.windowSize || '1280,860'}`,
  ];
  if (opts.headless) args.push('--headless=new');
  if (Array.isArray(opts.extraArgs)) args.push(...opts.extraArgs);
  args.push('about:blank');

  const proc = spawn(exe, args, { stdio: 'ignore', windowsHide: Boolean(opts.headless) });
  let exited = false;
  proc.on('exit', () => { exited = true; });
  proc.on('error', () => { exited = true; });

  const deadline = Date.now() + (opts.timeoutMs || 25000);
  let version = null;
  while (Date.now() < deadline) {
    if (exited) break;
    try {
      version = await httpJson(`http://127.0.0.1:${port}/json/version`, 'GET', 1500);
      if (version && version.webSocketDebuggerUrl) break;
    } catch (_) { /* 等待启动 */ }
    await sleep(200);
  }
  if (!version || !version.webSocketDebuggerUrl) {
    try { proc.kill(); } catch (_) { /* noop */ }
    throw new Error('浏览器启动失败（调试端口未就绪）');
  }

  let target;
  try {
    target = await httpJson(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(opts.url || 'about:blank')}`, 'PUT', 8000);
  } catch (err) {
    try { proc.kill(); } catch (_) { /* noop */ }
    throw new Error(`浏览器打开页面失败：${err.message}`);
  }
  const client = new CdpClient(target.webSocketDebuggerUrl);
  await client.connect();
  await client.send('Network.enable').catch(() => {});
  await client.send('Page.enable').catch(() => {});
  await client.send('Runtime.enable').catch(() => {});

  let closedByUs = false;
  const close = async () => {
    if (closedByUs) return;
    closedByUs = true;
    try { client.close(); } catch (_) { /* noop */ }
    try { await httpJson(`http://127.0.0.1:${port}/json/close/${target.id}`, 'GET', 1500); } catch (_) { /* noop */ }
    try { proc.kill(); } catch (_) { /* noop */ }
    await sleep(250);
    try { proc.kill('SIGKILL'); } catch (_) { /* noop */ }
  };

  return { exe, port, proc, targetId: target.id, client, close, version };
}

/** 读取页面 Cookie（返回 name=value 组成的字符串与键值表） */
async function readCookies(client, filter) {
  const r = await client.send('Network.getAllCookies').catch(() => null);
  const list = (r && r.cookies) || [];
  const map = {};
  const all = [];
  for (const c of list) {
    if (filter && !filter(c)) continue;
    all.push(c);
    if (map[c.name] === undefined) map[c.name] = c.value;
  }
  return {
    all,
    map,
    header: all.map((c) => `${c.name}=${c.value}`).join('; '),
  };
}

function cookieStringFromMap(map) {
  return Object.entries(map).map(([k, v]) => `${k}=${v}`).join('; ');
}

module.exports = {
  findBrowser,
  getFreePort,
  openBrowser,
  CdpClient,
  readCookies,
  cookieStringFromMap,
  sleep,
};
