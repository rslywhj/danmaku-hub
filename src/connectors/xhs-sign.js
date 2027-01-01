'use strict';

/**
 * 小红书 edith 接口签名（x-s / x-s-common / x-t 等）与 a1 生成。
 * 纯 JS 实现，无第三方依赖；算法与开源实现 xhshow（MIT）保持一致。
 */

const crypto = require('crypto');

const XSEC_APP_ID = 'xhs-pc-web';
const XYS_PREFIX = 'XYS_';
const X3_PREFIX = 'mns0301_';
const B1_SECRET_KEY = 'xhswebmplfbt';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0';

const CUSTOM_B64_ALPHA = 'ZmserbBoHQtNP+wOcza/LpngG8yJq42KWYj0DSfdikx3VT16IlUAFM97hECvuRX5';
const X3_B64_ALPHA = 'MfgqrsbcyzPQRStuvC7mn501HIJBo2DEFTKdeNOwxWXYZap89+/A4UVLhijkl63G';
const STD_B64_ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const HEX_KEY = '71a302257793271ddd273bcee3e4b98d9d7935e1da33f5765e2ea8afb6dc77a51a499d23b67c20660025860cbf13d4540d92497f58686c574e508f46e1956344f39139bf4faf22a3eef120b79258145b2feb5193b6478669961298e79bedca646e1a693a926154a5a7a1bd1cf0dedb742f917a747a1e388b234f2277516db7116035439730fa61e9822a0eca7bff72d8';

const VERSION_BYTES = [121, 104, 96, 41];
const A3_PREFIX = [2, 97, 51, 16];
const ENV_TABLE = [115, 248, 83, 102, 103, 201, 181, 131, 99, 94, 4, 68, 250, 132, 21];
const ENV_CHECKS = [0, 1, 18, 1, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0];
const HASH_IV = [1831565813, 461845907, 2246822507, 3266489909];
const HEX_KEY_BYTES = Buffer.from(HEX_KEY, 'hex');

const CUSTOM_MAP = buildCharMap(CUSTOM_B64_ALPHA);
const X3_MAP = buildCharMap(X3_B64_ALPHA);

/** 构造标准 base64 字符 → 目标字符表的映射表 */
function buildCharMap(alpha) {
  const map = new Array(128).fill(-1);
  for (let i = 0; i < STD_B64_ALPHA.length; i++) map[STD_B64_ALPHA.charCodeAt(i)] = alpha.charCodeAt(i);
  return map;
}

function remapB64(buf, map) {
  const std = buf.toString('base64');
  const out = Buffer.allocUnsafe(std.length);
  for (let i = 0; i < std.length; i++) {
    const c = std.charCodeAt(i);
    out[i] = c < 128 && map[c] >= 0 ? map[c] : c;
  }
  return out.toString('latin1');
}

function encodeCustomB64(buf) {
  return remapB64(buf, CUSTOM_MAP);
}

function encodeX3B64(buf) {
  return remapB64(buf, X3_MAP);
}

function md5Hex(s) {
  return crypto.createHash('md5').update(s, 'utf8').digest('hex');
}

function randomInt(n) {
  return crypto.randomInt(n);
}

const A1_CHARSET = 'abcdefghijklmnopqrstuvwxyz1234567890';

/** 生成 52 字符的 a1 Cookie（xhshow 算法） */
function generateA1(nowMs) {
  const ts = nowMs || Date.now();
  let out = ts.toString(16);
  for (let i = 0; i < 30; i++) out += A1_CHARSET[randomInt(A1_CHARSET.length)];
  out += '50000';
  const crc = crc32IEEE(Buffer.from(out, 'latin1'));
  out += String(crc >>> 0);
  return out.slice(0, 52);
}

function generateWebId(a1) {
  return md5Hex(a1);
}

/* ---------------- CRC32（JS 版本，返回有符号 32 位整数） ---------------- */

let CRC_TABLE = null;
function crcTable() {
  if (CRC_TABLE) return CRC_TABLE;
  const t = new Uint32Array(256);
  for (let d = 0; d < 256; d++) {
    let r = d;
    for (let i = 0; i < 8; i++) r = r & 1 ? (r >>> 1) ^ 0xedb88320 : r >>> 1;
    t[d] = r >>> 0;
  }
  CRC_TABLE = t;
  return t;
}

function crc32IEEE(buf) {
  const table = crcTable();
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function crc32JS(buf) {
  const table = crcTable();
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = table[(c & 0xff) ^ buf[i]] ^ (c >>> 8);
  const u = ((0xffffffff ^ c) ^ 0xedb88320) >>> 0;
  return u | 0;
}

/* ---------------- 报文处理 ---------------- */

function intToLE(value, length) {
  const out = Buffer.alloc(length);
  let v = BigInt(value);
  for (let i = 0; i < length; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function rotl32(val, n) {
  return ((val << n) | (val >>> (32 - n))) >>> 0;
}

/** 自定义 128 位哈希 */
function customHashV2(input) {
  let s0 = HASH_IV[0] >>> 0;
  let s1 = HASH_IV[1] >>> 0;
  let s2 = HASH_IV[2] >>> 0;
  let s3 = HASH_IV[3] >>> 0;
  const len = input.length;
  s0 = (s0 ^ len) >>> 0;
  s1 = (s1 ^ (len << 8)) >>> 0;
  s2 = (s2 ^ (len << 16)) >>> 0;
  s3 = (s3 ^ (len << 24)) >>> 0;
  for (let i = 0; i < Math.floor(len / 8); i++) {
    const v0 = input.readUInt32LE(i * 8);
    const v1 = input.readUInt32LE(i * 8 + 4);
    s0 = rotl32(((s0 + v0) >>> 0) ^ s2, 7);
    s1 = rotl32((((v0 ^ s1) >>> 0) + s3) >>> 0, 11);
    s2 = rotl32(((s2 + v1) >>> 0) ^ s0, 13);
    s3 = rotl32((((s3 ^ v1) >>> 0) + s1) >>> 0, 17);
  }
  const t0 = (s0 ^ len) >>> 0;
  const t1 = (s1 ^ t0) >>> 0;
  const t2 = (s2 + t1) >>> 0;
  const t3 = (s3 ^ t2) >>> 0;
  const r0 = rotl32(t0, 9);
  const r1 = rotl32(t1, 13);
  const r2 = rotl32(t2, 17);
  const r3 = rotl32(t3, 19);
  const o0 = (r0 + r2) >>> 0;
  const o1 = (r1 ^ r3) >>> 0;
  const o2 = (r2 + o0) >>> 0;
  const o3 = (r3 ^ o1) >>> 0;
  const out = Buffer.alloc(16);
  out.writeUInt32LE(o0, 0);
  out.writeUInt32LE(o1, 4);
  out.writeUInt32LE(o2, 8);
  out.writeUInt32LE(o3, 12);
  return out;
}

/**
 * 生成签名报文主体（144 字节）
 * @param {string} hexParam md5(content) 的十六进制
 * @param {string} hexMd5Path md5(path) 的十六进制（POST 时用）
 * @param {string} a1
 * @param {string} appId
 * @param {string} stringParam 参与签名的原始字符串（GET: uri[?query] / POST: uri + body）
 * @param {number} ts 秒级时间戳（可带小数）
 * @param {object} [rnd] 测试用：{seed, timeOffset, seq, win}
 */
function buildPayloadArray(hexParam, hexMd5Path, a1, appId, stringParam, ts, rnd) {
  const seed = rnd && rnd.seed !== undefined ? rnd.seed >>> 0 : crypto.randomBytes(4).readUInt32LE(0);
  const seedByte = seed & 0xff;
  const parts = [];
  parts.push(Buffer.from(VERSION_BYTES));
  parts.push(intToLE(seed, 4));
  const tsMs = BigInt(Math.trunc(ts * 1000));
  const tsBytes = intToLE(tsMs, 8);
  parts.push(tsBytes);
  const timeOffset = rnd && rnd.timeOffset !== undefined ? rnd.timeOffset : 10 + randomInt(41);
  const effTs = BigInt(Math.trunc((ts - timeOffset) * 1000));
  parts.push(intToLE(effTs, 8));
  const seq = rnd && rnd.seq !== undefined ? rnd.seq : 15 + randomInt(36);
  parts.push(intToLE(seq, 4));
  const win = rnd && rnd.win !== undefined ? rnd.win : 1000 + randomInt(201);
  parts.push(intToLE(win, 4));
  const uriLen = Buffer.byteLength(stringParam, 'utf8');
  parts.push(intToLE(uriLen, 4));

  const md5Bytes = Buffer.from(hexParam, 'hex');
  const p8 = Buffer.alloc(8);
  for (let i = 0; i < 8; i++) p8[i] = md5Bytes[i] ^ seedByte;
  parts.push(p8);

  const a1b = Buffer.alloc(52);
  Buffer.from(a1, 'utf8').copy(a1b, 0, 0, 52);
  parts.push(Buffer.from([a1b.length]), a1b);

  const appb = Buffer.alloc(10);
  Buffer.from(appId, 'utf8').copy(appb, 0, 0, 10);
  parts.push(Buffer.from([appb.length]), appb);

  const env = Buffer.alloc(16);
  env[0] = 1;
  env[1] = seedByte ^ ENV_TABLE[0];
  for (let i = 1; i < 15; i++) env[1 + i] = ENV_TABLE[i] ^ ENV_CHECKS[i];
  parts.push(env);

  const md5Path = Buffer.from(hexMd5Path, 'hex');
  const hashIn = Buffer.concat([tsBytes, md5Path]);
  const h = customHashV2(hashIn);
  parts.push(Buffer.from(A3_PREFIX));
  const hx = Buffer.alloc(16);
  for (let i = 0; i < 16; i++) hx[i] = h[i] ^ seedByte;
  parts.push(hx);

  let out = Buffer.concat(parts);
  if (out.length > 144) out = out.subarray(0, 144);
  return out;
}

function xorTransform(src) {
  const out = Buffer.allocUnsafe(src.length);
  for (let i = 0; i < src.length; i++) out[i] = i < HEX_KEY_BYTES.length ? src[i] ^ HEX_KEY_BYTES[i] : src[i];
  return out;
}

/** 按 xhshow 的 quote(value, safe=",") 规则编码 query 值 */
function quoteValue(v) {
  return encodeURIComponent(String(v)).replace(/%2C/g, ',').replace(/%20/g, '%20');
}

/** 生成参与签名的原文 */
function buildContentString(method, uri, payload) {
  const m = String(method || 'GET').toUpperCase();
  if (m === 'POST') {
    if (payload === null || payload === undefined) return uri + '{}';
    if (typeof payload === 'string') return uri + payload;
    return uri + JSON.stringify(payload);
  }
  if (!payload || typeof payload !== 'object') return uri;
  const keys = Object.keys(payload).sort();
  if (!keys.length) return uri;
  const qs = keys.map((k) => `${k}=${quoteValue(payload[k])}`).join('&');
  return `${uri}?${qs}`;
}

/**
 * 生成 x-s 请求头
 * @param {string} method GET / POST
 * @param {string} uri 形如 /api/sns/web/v1/...
 * @param {string} a1 a1 Cookie 值
 * @param {string|object|null} payload POST 时为原始 JSON 字符串（需与实际发送的 body 完全一致），GET 时为 query 对象或 null
 * @param {number} [tsSec] 秒级时间戳
 * @param {object} [rnd] 测试用随机参数
 */
function signXS(method, uri, a1, payload, tsSec, rnd) {
  const m = String(method || 'GET').toUpperCase();
  const ts = tsSec || Date.now() / 1000;
  const content = buildContentString(m, uri, payload);
  const d = md5Hex(content);
  const mp = m === 'POST' ? md5Hex(uri) : d;
  const arr = buildPayloadArray(d, mp, a1, XSEC_APP_ID, content, ts, rnd);
  const xored = arr.length > 144 ? arr.subarray(0, 144) : arr;
  const x3 = encodeX3B64(xorTransform(xored));
  const sigData = `{"x0":"4.3.5","x1":"${XSEC_APP_ID}","x2":"Windows","x3":"${X3_PREFIX}${x3}","x4":"object"}`;
  return XYS_PREFIX + encodeCustomB64(Buffer.from(sigData, 'utf8'));
}

/** RC4 加密（b1 指纹用） */
function rc4(key, data) {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  let j = 0;
  const k = Buffer.from(key, 'utf8');
  for (let i = 0; i < 256; i++) {
    j = (j + s[i] + k[i % k.length]) & 0xff;
    const t = s[i]; s[i] = s[j]; s[j] = t;
  }
  const out = Buffer.allocUnsafe(data.length);
  let i = 0; j = 0;
  for (let n = 0; n < data.length; n++) {
    i = (i + 1) & 0xff;
    j = (j + s[i]) & 0xff;
    const t = s[i]; s[i] = s[j]; s[j] = t;
    out[n] = data[n] ^ s[(s[i] + s[j]) & 0xff];
  }
  return out;
}

const B1_KEYS = ['x33', 'x34', 'x35', 'x36', 'x37', 'x38', 'x39', 'x42', 'x43', 'x44', 'x45', 'x46', 'x48', 'x49', 'x50', 'x51', 'x52', 'x82'];

/** 生成 b1 指纹（x-s-common 需要） */
function generateB1(nowMs) {
  const now = nowMs || Date.now();
  const fp = {
    x33: '0',
    x34: '0',
    x35: '0',
    x36: String(1 + randomInt(20)),
    x37: '0|0|0|0|0|0|0|0|0|1|0|0|0|0|0|0|0|0|1|0|0|0|0|0',
    x38: '0|0|1|0|1|0|0|0|0|0|1|0|1|0|1|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0',
    x39: 0,
    x42: '3.4.4',
    x43: md5Hex(String(ivRandomInt63())),
    x44: String(now),
    x45: '__SEC_CAV__1-1-1-1-1|__SEC_WSA__|',
    x46: 'false',
    x48: '',
    x49: '{list:[],type:}',
    x50: '',
    x51: '',
    x52: '',
    x82: '_0x17a2|_0x1954',
  };
  const ordered = {};
  for (const k of B1_KEYS) ordered[k] = fp[k];
  const ct = rc4(B1_SECRET_KEY, Buffer.from(JSON.stringify(ordered), 'utf8'));
  return encodeCustomB64(ct);
}

function ivRandomInt63() {
  const b = crypto.randomBytes(8);
  return Number(b.readBigUInt64BE(0) & 0x7fffffffffffffffn);
}

/** 生成 x-s-common */
function signXSCommon(cookies, nowMs) {
  const a1 = cookies.a1 || '';
  const b1 = generateB1(nowMs);
  const x9 = crc32JS(Buffer.from(b1, 'utf8'));
  const s = {
    s0: 5, s1: '', x0: '1', x1: '4.3.5', x2: 'Windows', x3: XSEC_APP_ID, x4: '4.86.0',
    x5: a1, x6: '', x7: '', x8: b1, x9, x10: 0, x11: 'normal',
  };
  return encodeCustomB64(Buffer.from(JSON.stringify(s), 'utf8'));
}

function randomHex(n) {
  const chars = 'abcdef0123456789';
  let out = '';
  for (let i = 0; i < n; i++) out += chars[randomInt(16)];
  return out;
}

function xrayTraceId(tsMs) {
  const seq = randomInt(1 << 23);
  const part1 = ((BigInt(tsMs) << 23n) | BigInt(seq)).toString(16).padStart(16, '0');
  return part1 + randomHex(16);
}

/**
 * 生成 edith 接口所需的全部签名头。
 * 注意：POST 时 payload 必须与真实发送的 body 字符串完全一致。
 */
function signHeaders(method, uri, cookies, payload, tsMs) {
  const a1 = cookies && cookies.a1;
  if (!a1) throw new Error('缺少 a1 Cookie，无法签名');
  const ms = tsMs || Date.now();
  const ts = ms / 1000;
  const xs = signXS(method, uri, a1, payload, ts);
  return {
    'x-s': xs,
    'x-s-common': signXSCommon(cookies, ms),
    'x-t': String(ms),
    'x-b3-traceid': randomHex(16),
    'x-xray-traceid': xrayTraceId(ms),
    'x-mns': 'unload',
    'xy-direction': String(10 + randomInt(91)),
  };
}

module.exports = {
  UA,
  XSEC_APP_ID,
  generateA1,
  generateWebId,
  buildContentString,
  buildPayloadArray,
  customHashV2,
  signXS,
  generateB1,
  signXSCommon,
  signHeaders,
  crc32JS,
  encodeCustomB64,
  encodeX3B64,
};
