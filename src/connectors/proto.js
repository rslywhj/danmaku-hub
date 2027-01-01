'use strict';

/**
 * 极简 protobuf wire-format 读写器（仅 varint / length-delimited / 固定宽度），
 * 用于抖音、快手等直播弹幕消息，避免引入 protobuf 依赖。
 * varint 统一用 BigInt 读写，避免 64 位字段（如 logId）被 32 位位运算截断。
 */

const WIRE_VARINT = 0;
const WIRE_64BIT = 1;
const WIRE_LEN = 2;
const WIRE_32BIT = 5;

class ProtoReader {
  constructor(buf, offset = 0, limit) {
    this.buf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
    this.pos = offset;
    this.limit = limit == null ? this.buf.length : Math.min(limit, this.buf.length);
    this._tag = 0;
  }

  get done() { return this.pos >= this.limit; }

  /** 移动到下一个字段，返回是否成功 */
  next() {
    if (this.pos >= this.limit) return false;
    this._tag = Number(this._varint());
    return true;
  }

  field() { return this._tag >>> 3; }
  wire() { return this._tag & 7; }
  tag() { return this._tag >>> 3; }

  _varint() {
    let v = 0n;
    let shift = 0n;
    while (true) {
      if (this.pos >= this.limit) throw new Error('protobuf varint 越界');
      const b = this.buf[this.pos++];
      v |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return v;
      shift += 7n;
      if (shift >= 70n) throw new Error('protobuf varint 过长');
    }
  }

  /** 原生 varint（BigInt） */
  readVarint() { return this._varint(); }

  /** 作为安全整数读取（超出 2^53 时取 Number 近似值） */
  readInt() { return Number(this._varint()); }

  readBool() { return this._varint() !== 0n; }

  readBytes() {
    const len = Number(this._varint());
    if (len < 0 || this.pos + len > this.limit) throw new Error(`protobuf 长度越界: ${len}`);
    const out = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }

  readString() { return this.readBytes().toString('utf8'); }

  /** 跳过当前字段的值 */
  skip() {
    switch (this.wire()) {
      case WIRE_VARINT: this._varint(); break;
      case WIRE_64BIT: this.pos += 8; break;
      case WIRE_LEN: {
        const len = Number(this._varint());
        this.pos += len;
        break;
      }
      case WIRE_32BIT: this.pos += 4; break;
      default: throw new Error(`protobuf 未知 wire 类型: ${this.wire()}`);
    }
    if (this.pos > this.limit) throw new Error('protobuf 数据越界');
  }
}

class ProtoWriter {
  constructor() {
    this.parts = [];
  }

  _varint(v) {
    let n = BigInt(v);
    if (n < 0n) n += 1n << 64n;
    const out = [];
    while (n > 0x7fn) {
      out.push(Number(n & 0x7fn) | 0x80);
      n >>= 7n;
    }
    out.push(Number(n));
    return Buffer.from(out);
  }

  varintField(field, value) {
    this.parts.push(this._varint((field << 3) | WIRE_VARINT));
    this.parts.push(this._varint(value));
    return this;
  }

  bytesField(field, buf) {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
    this.parts.push(this._varint((field << 3) | WIRE_LEN));
    this.parts.push(this._varint(b.length));
    this.parts.push(b);
    return this;
  }

  stringField(field, str) {
    return this.bytesField(field, Buffer.from(String(str == null ? '' : str), 'utf8'));
  }

  toBuffer() { return Buffer.concat(this.parts); }
}

/** 遍历一条消息的所有字段：cb(field, wire, reader) 中可自行读取或跳过；未读的字段会自动 skip */
function eachField(buf, cb) {
  const r = new ProtoReader(buf);
  while (r.next()) {
    const field = r.field();
    const wire = r.wire();
    const start = r.pos;
    cb(field, wire, r);
    if (r.pos === start) r.skip();
  }
}

module.exports = { ProtoReader, ProtoWriter, eachField };
