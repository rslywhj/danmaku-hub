'use strict';

/**
 * 极简 Tars(JCE) 编解码器：虎牙弹幕协议使用。
 * 头字节：低 4 位是类型，高 4 位是 tag（tag=15 时后跟 1 字节真实 tag）；整数大端。
 */

const TYPE = {
  BYTE: 0, SHORT: 1, INT: 2, LONG: 3, FLOAT: 4, DOUBLE: 5,
  STRING1: 6, STRING4: 7, MAP: 8, LIST: 9,
  SBEGIN: 10, SEND: 11, ZERO: 12, SLIST: 13,
};

class TarsWriter {
  constructor() {
    this.chunks = [];
  }

  _byte(b) { this.chunks.push(b & 0xff); }

  _head(type, tag) {
    if (tag < 15) {
      this._byte((tag << 4) | type);
    } else if (tag < 256) {
      this._byte((15 << 4) | type);
      this._byte(tag);
    } else {
      throw new Error(`Tars tag 过大: ${tag}`);
    }
  }

  _u32(n) {
    this._byte((n >>> 24) & 0xff);
    this._byte((n >>> 16) & 0xff);
    this._byte((n >>> 8) & 0xff);
    this._byte(n & 0xff);
  }

  /** 写整数字段，按取值范围自动选择 BYTE/SHORT/INT/LONG/ZERO */
  writeInt(tag, n) {
    const v = Number(n);
    if (v === 0) {
      this._head(TYPE.ZERO, tag);
    } else if (v >= -128 && v <= 127) {
      this._head(TYPE.BYTE, tag);
      this._byte(v);
    } else if (v >= -32768 && v <= 32767) {
      this._head(TYPE.SHORT, tag);
      this._byte((v >> 8) & 0xff);
      this._byte(v & 0xff);
    } else if (v >= -2147483648 && v <= 2147483647) {
      this._head(TYPE.INT, tag);
      this._u32(v | 0);
    } else {
      this._head(TYPE.LONG, tag);
      const big = BigInt(v);
      for (let i = 7; i >= 0; i--) this._byte(Number((big >> BigInt(i * 8)) & 0xffn));
    }
  }

  writeString(tag, s) {
    const buf = Buffer.from(String(s == null ? '' : s), 'utf8');
    if (buf.length > 255) {
      this._head(TYPE.STRING4, tag);
      this._u32(buf.length);
    } else {
      this._head(TYPE.STRING1, tag);
      this._byte(buf.length);
    }
    for (const b of buf) this.chunks.push(b);
  }

  /** 字节数组：SIMPLE_LIST（元素类型 BYTE + 长度 + 原始字节） */
  writeBytes(tag, data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data || []);
    this._head(TYPE.SLIST, tag);
    this._head(TYPE.BYTE, 0);
    this.writeInt(0, buf.length);
    for (const b of buf) this.chunks.push(b);
  }

  /** 字符串列表：LIST + 逐个 tag0 字符串 */
  writeStringList(tag, items) {
    this._head(TYPE.LIST, tag);
    this.writeInt(0, items.length);
    for (const item of items) this.writeString(0, item);
  }

  /** 嵌套结构体：STRUCT_BEGIN + 负载 + STRUCT_END */
  writeStruct(tag, payload) {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || []);
    this._head(TYPE.SBEGIN, tag);
    for (const b of buf) this.chunks.push(b);
    this._head(TYPE.SEND, 0);
  }

  toBuffer() { return Buffer.from(this.chunks); }
}

class TarsReader {
  constructor(buf, offset = 0, limit) {
    this.buf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
    this.pos = offset;
    this.limit = limit == null ? this.buf.length : Math.min(limit, this.buf.length);
  }

  _head() {
    if (this.pos >= this.limit) throw new Error('Tars 数据越界');
    const b = this.buf[this.pos++];
    const type = b & 0x0f;
    let tag = (b >> 4) & 0x0f;
    if (tag === 15) tag = this.buf[this.pos++];
    return { type, tag };
  }

  _u16() {
    const v = this.buf.readUInt16BE(this.pos);
    this.pos += 2;
    return v;
  }

  _u32() {
    const v = this.buf.readUInt32BE(this.pos);
    this.pos += 4;
    return v;
  }

  _lenFromHead(h) {
    switch (h.type) {
      case TYPE.ZERO: return 0;
      case TYPE.BYTE: return this.buf[this.pos++];
      case TYPE.SHORT: return this._u16();
      case TYPE.INT: return this._u32();
      case TYPE.LONG: {
        let v = 0n;
        for (let i = 0; i < 8; i++) v = (v << 8n) | BigInt(this.buf[this.pos + i]);
        this.pos += 8;
        return Number(v);
      }
      default: throw new Error(`Tars 长度类型错误: ${h.type}`);
    }
  }

  _readLen() {
    return this._lenFromHead(this._head());
  }

  _skipField(type) {
    switch (type) {
      case TYPE.BYTE: this.pos += 1; break;
      case TYPE.ZERO:
      case TYPE.SEND: break;
      case TYPE.SHORT: this.pos += 2; break;
      case TYPE.INT:
      case TYPE.FLOAT: this.pos += 4; break;
      case TYPE.LONG:
      case TYPE.DOUBLE: this.pos += 8; break;
      case TYPE.STRING1: this.pos += 1 + this.buf[this.pos]; break;
      case TYPE.STRING4: {
        const n = this._u32();
        this.pos += n;
        break;
      }
      case TYPE.MAP:
      case TYPE.LIST: {
        const n = this._readLen();
        const total = n * (type === TYPE.MAP ? 2 : 1);
        for (let i = 0; i < total; i++) {
          const h = this._head();
          this._skipField(h.type);
        }
        break;
      }
      case TYPE.SLIST: {
        const inner = this._head();
        if (inner.type !== TYPE.BYTE) {
          // 非常规 SimpleList：按元素类型逐个跳过
          const n = this._readLen();
          for (let i = 0; i < n; i++) this._skipField(inner.type);
        } else {
          const n = this._readLen();
          this.pos += n;
        }
        break;
      }
      case TYPE.SBEGIN: {
        let h;
        do {
          h = this._head();
          this._skipField(h.type);
        } while (h.type !== TYPE.SEND && this.pos < this.limit);
        break;
      }
      default:
        throw new Error(`Tars 未知类型: ${type}`);
    }
    if (this.pos > this.limit) throw new Error('Tars 数据越界');
  }

  /** 顺序跳到指定 tag；遇到 STRUCT_END 提前终止 */
  _skipToTag(tag) {
    while (this.pos < this.limit) {
      const cur = this.pos;
      const h = this._head();
      if (tag <= h.tag || h.type === TYPE.SEND) {
        this.pos = cur;
        return tag === h.tag && h.type !== TYPE.SEND;
      }
      this._skipField(h.type);
    }
    return false;
  }

  _skipToStructEnd() {
    let h;
    do {
      h = this._head();
      this._skipField(h.type);
    } while (h.type !== TYPE.SEND && this.pos < this.limit);
  }

  /** 读整数字段（不存在返回 0），按无符号处理 */
  readInt(tag) {
    if (!this._skipToTag(tag)) return 0;
    const h = this._head();
    switch (h.type) {
      case TYPE.ZERO: return 0;
      case TYPE.BYTE: return this.buf[this.pos++];
      case TYPE.SHORT: return this._u16();
      case TYPE.INT: return this._u32();
      case TYPE.LONG: {
        let v = 0n;
        for (let i = 0; i < 8; i++) v = (v << 8n) | BigInt(this.buf[this.pos + i]);
        this.pos += 8;
        return Number(v);
      }
      default: throw new Error(`Tars 整数类型错误: ${h.type}`);
    }
  }

  /** 读字符串字段（不存在返回空串） */
  readString(tag) {
    if (!this._skipToTag(tag)) return '';
    const h = this._head();
    let len;
    if (h.type === TYPE.STRING1) len = this.buf[this.pos++];
    else if (h.type === TYPE.STRING4) len = this._u32();
    else if (h.type === TYPE.ZERO) return '';
    else throw new Error(`Tars 字符串类型错误: ${h.type}`);
    if (len < 0 || this.pos + len > this.limit) throw new Error(`Tars 字符串越界: ${len}`);
    const s = this.buf.toString('utf8', this.pos, this.pos + len);
    this.pos += len;
    return s;
  }

  /** 读字节数组字段（SimpleList，不存在返回空 Buffer） */
  readBytes(tag) {
    if (!this._skipToTag(tag)) return Buffer.alloc(0);
    const h = this._head();
    if (h.type !== TYPE.SLIST) throw new Error(`Tars 字节类型错误: ${h.type}`);
    const inner = this._head();
    if (inner.type !== TYPE.BYTE) throw new Error(`Tars 字节元素类型错误: ${inner.type}`);
    const size = this._readLen();
    if (size < 0 || this.pos + size > this.limit) throw new Error(`Tars 字节越界: ${size}`);
    const out = this.buf.subarray(this.pos, this.pos + size);
    this.pos += size;
    return out;
  }

  /** 进入 tag 处的结构体（消费 STRUCT_BEGIN），之后按 tag 顺序读取字段，最后 endStruct() */
  enterStruct(tag) {
    if (!this._skipToTag(tag)) return false;
    const h = this._head();
    return h.type === TYPE.SBEGIN;
  }

  /** 进入 tag 处的 LIST，返回元素个数；随后对每个元素 enterStructElement() → 读字段 → endStruct() */
  enterList(tag) {
    if (!this._skipToTag(tag)) return 0;
    const h = this._head();
    if (h.type !== TYPE.LIST) return 0;
    return this._readLen();
  }

  /** 消费列表中一个结构体元素的 STRUCT_BEGIN */
  enterStructElement() {
    if (this.pos >= this.limit) return false;
    const h = this._head();
    return h.type === TYPE.SBEGIN;
  }

  /** 同步到结构体结束（容错：失败不影响已读字段） */
  endStruct() {
    try {
      if (this.pos < this.limit) this._skipToStructEnd();
    } catch (_) { /* noop */ }
  }
}

module.exports = { TarsWriter, TarsReader, TYPE };
