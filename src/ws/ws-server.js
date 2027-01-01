'use strict';

const crypto = require('crypto');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_BUFFER = 4 * 1024 * 1024;

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(len, 6);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

class WsClient {
  constructor(socket, server) {
    this.socket = socket;
    this.server = server;
    this.alive = true;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.closed = false;
  }

  send(data) {
    if (this.closed || this.socket.destroyed) return;
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    try {
      this.socket.write(encodeFrame(0x1, payload));
    } catch (_) {
      this.destroy();
    }
  }

  sendJson(obj) {
    this.send(JSON.stringify(obj));
  }

  /** 发送二进制帧（opcode 0x2），用于测试等场景 */
  sendBinary(data) {
    if (this.closed || this.socket.destroyed) return;
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
    try {
      this.socket.write(encodeFrame(0x2, payload));
    } catch (_) {
      this.destroy();
    }
  }

  ping() {
    if (this.closed || this.socket.destroyed) return;
    try { this.socket.write(encodeFrame(0x9, Buffer.alloc(0))); } catch (_) { this.destroy(); }
  }

  destroy() {
    if (this.closed) return;
    this.closed = true;
    try { this.socket.destroy(); } catch (_) { /* noop */ }
    this.server.clients.delete(this);
  }

  close(code = 1000) {
    if (this.closed) return;
    try {
      const body = Buffer.alloc(2);
      body.writeUInt16BE(code, 0);
      this.socket.write(encodeFrame(0x8, body));
    } catch (_) { /* noop */ }
    this.destroy();
  }

  onData(chunk) {
    if (this.closed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    if (this.buffer.length > MAX_BUFFER) {
      this.close(1009);
      return;
    }
    try {
      let offset = 0;
      while (this.buffer.length - offset >= 2) {
        const b0 = this.buffer[offset];
        const b1 = this.buffer[offset + 1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let pos = offset + 2;
        if (payloadLen === 126) {
          if (this.buffer.length - pos < 2) break;
          payloadLen = this.buffer.readUInt16BE(pos);
          pos += 2;
        } else if (payloadLen === 127) {
          if (this.buffer.length - pos < 8) break;
          const high = this.buffer.readUInt32BE(pos);
          const low = this.buffer.readUInt32BE(pos + 4);
          payloadLen = high * 4294967296 + low;
          pos += 8;
        }
        let maskKey = null;
        if (masked) {
          if (this.buffer.length - pos < 4) break;
          maskKey = this.buffer.subarray(pos, pos + 4);
          pos += 4;
        }
        if (payloadLen > MAX_BUFFER) { this.close(1009); return; }
        if (this.buffer.length - pos < payloadLen) break;

        const payload = Buffer.from(this.buffer.subarray(pos, pos + payloadLen));
        if (maskKey) {
          for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
        }
        offset = pos + payloadLen;
        this.handleFrame(fin, opcode, payload);
        if (this.closed) return;
      }
      this.buffer = offset > 0 ? Buffer.from(this.buffer.subarray(offset)) : this.buffer;
    } catch (_) {
      this.close(1002);
    }
  }

  handleFrame(fin, opcode, payload) {
    switch (opcode) {
      case 0x0: { // continuation
        this.fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragments);
          this.fragments = [];
          if (this.fragmentOpcode === 0x1) this.handleMessage(full.toString('utf8'));
          this.fragmentOpcode = 0;
        }
        break;
      }
      case 0x1: { // text
        if (fin) {
          this.handleMessage(payload.toString('utf8'));
        } else {
          this.fragmentOpcode = 0x1;
          this.fragments = [payload];
        }
        break;
      }
      case 0x2: { // binary (unused)
        if (!fin) { this.fragmentOpcode = 0x2; this.fragments = [payload]; }
        break;
      }
      case 0x8: // close
        this.close(1000);
        break;
      case 0x9: // ping -> pong
        try { this.socket.write(encodeFrame(0xa, payload)); } catch (_) { this.destroy(); }
        break;
      case 0xa: // pong
        this.alive = true;
        break;
      default:
        break;
    }
  }

  handleMessage(text) {
    let msg;
    try { msg = JSON.parse(text); } catch (_) { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ping') { this.sendJson({ type: 'pong', t: Date.now() }); return; }
    if (typeof this.server.onMessage === 'function') {
      try { this.server.onMessage(this, msg); } catch (_) { /* noop */ }
    }
  }
}

class WsServer {
  constructor() {
    this.clients = new Set();
    this.onMessage = null;
    this.heartbeatTimer = setInterval(() => this._heartbeat(), 25000);
    if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
  }

  _heartbeat() {
    for (const client of this.clients) {
      if (client.closed) { this.clients.delete(client); continue; }
      client.ping();
    }
  }

  handleUpgrade(req, socket) {
    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    if (!key || upgrade !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
    const client = new WsClient(socket, this);
    this.clients.add(client);
    socket.on('data', (chunk) => client.onData(chunk));
    socket.on('close', () => { client.closed = true; this.clients.delete(client); });
    socket.on('error', () => { client.closed = true; this.clients.delete(client); try { socket.destroy(); } catch (_) { /* noop */ } });
    if (typeof this.onOpen === 'function') {
      try { this.onOpen(client); } catch (_) { /* noop */ }
    }
  }

  broadcast(obj) {
    if (!this.clients.size) return;
    let data;
    try { data = Buffer.from(JSON.stringify(obj), 'utf8'); } catch (_) { return; }
    for (const client of this.clients) client.send(data);
  }

  close() {
    clearInterval(this.heartbeatTimer);
    for (const client of this.clients) client.close(1001);
    this.clients.clear();
  }
}

module.exports = { WsServer };
