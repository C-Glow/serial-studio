/**
 * 字节与文本之间的转换、校验和计算。
 * 这一层不做 DOM 访问,便于单独测试。
 */

export const BAUD_PRESETS = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200,
  230400, 460800, 921600, 1500000, 2000000];

const HEX_ONLY = /^[0-9a-fA-F]+$/;

/**
 * 解析 HEX 输入。接受 "48 65"、"4865"、"0x48,0x65"、"48-65" 等写法。
 * @param {string} input
 * @returns {Uint8Array}
 */
export function hexToBytes(input) {
  const raw = String(input ?? '');
  if (!raw.trim()) return new Uint8Array(0);

  const cleaned = raw.replace(/0x/gi, '').replace(/[\s,;:_-]+/g, '');
  if (!cleaned) return new Uint8Array(0);
  if (!HEX_ONLY.test(cleaned)) {
    const bad = cleaned.replace(/[0-9a-fA-F]/g, '').charAt(0) || '?';
    throw new Error(`HEX 中包含非法字符「${bad}」`);
  }
  if (cleaned.length % 2 !== 0) {
    throw new Error('HEX 长度为奇数,请补全为完整字节');
  }

  const out = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * @param {Uint8Array} bytes
 * @param {{upper?: boolean, sep?: string, limit?: number}} [opts]
 */
export function bytesToHex(bytes, opts = {}) {
  const { upper = true, sep = ' ', limit = Infinity } = opts;
  const n = Math.min(bytes.length, limit);
  const parts = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const h = bytes[i].toString(16).padStart(2, '0');
    parts[i] = upper ? h.toUpperCase() : h;
  }
  let out = parts.join(sep);
  if (bytes.length > n) out += ` … (+${bytes.length - n})`;
  return out;
}

const TEXT_DECODER = new TextDecoder('utf-8', { fatal: false });
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function printableByte(b) {
  if (b === 0x0a || b === 0x0d) return '\n';
  if (b === 0x09) return '  ';
  if (b >= 0x20 && b <= 0x7e) return String.fromCharCode(b);
  return '·';
}

/**
 * 把一帧字节渲染成可读文本。合法 UTF-8 直接解码,
 * 否则退化为逐字节可打印形式,避免整帧变成替换字符。
 * @param {Uint8Array} bytes
 */
export function bytesToText(bytes) {
  const decoded = TEXT_DECODER.decode(bytes);
  let text = decoded;
  if (decoded.includes('\uFFFD')) {
    text = '';
    for (let i = 0; i < bytes.length; i += 1) text += printableByte(bytes[i]);
  }
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(CONTROL_RE, '·');
}

/** UTF-8 编码发送内容。 */
export function textToBytes(text) {
  return new TextEncoder().encode(text);
}

export function concatBytes(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/** CRC16/Modbus,多项式 0xA001,初值 0xFFFF。 */
export function crc16Modbus(bytes, init = 0xffff) {
  let crc = init & 0xffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) ? ((crc >>> 1) ^ 0xa001) : (crc >>> 1);
    }
  }
  return crc & 0xffff;
}

/** 累加和,取低 8 位。 */
export function sum8(bytes) {
  let sum = 0;
  for (let i = 0; i < bytes.length; i += 1) sum = (sum + bytes[i]) & 0xff;
  return sum;
}

/** 异或校验。 */
export function xor8(bytes) {
  let x = 0;
  for (let i = 0; i < bytes.length; i += 1) x ^= bytes[i];
  return x;
}

/**
 * 追加校验字节。
 * @param {Uint8Array} bytes
 * @param {'none'|'crc16'|'sum8'|'xor8'} kind
 * @param {'le'|'be'} [endian] crc16 的两字节顺序
 */
export function appendChecksum(bytes, kind = 'none', endian = 'le') {
  if (kind === 'none' || bytes.length === 0) return bytes;
  if (kind === 'sum8' || kind === 'xor8') {
    const v = kind === 'sum8' ? sum8(bytes) : xor8(bytes);
    const out = new Uint8Array(bytes.length + 1);
    out.set(bytes, 0);
    out[bytes.length] = v;
    return out;
  }
  const crc = crc16Modbus(bytes);
  const lo = crc & 0xff;
  const hi = (crc >>> 8) & 0xff;
  const out = new Uint8Array(bytes.length + 2);
  out.set(bytes, 0);
  out[bytes.length] = endian === 'le' ? lo : hi;
  out[bytes.length + 1] = endian === 'le' ? hi : lo;
  return out;
}

/** 人可读的字节数。 */
export function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) {
    const v = n / 1024;
    return `${v < 10 ? v.toFixed(2) : v.toFixed(1)} KB`;
  }
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

/** 毫秒 → mm:ss / hh:mm:ss。 */
export function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  const pad = (v) => String(v).padStart(2, '0');
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** 本地时间 HH:mm:ss.SSS */
export function formatClock(date = new Date()) {
  const pad = (v, n = 2) => String(v).padStart(n, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}
