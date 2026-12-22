// A tiny RGB raster with PNG output (zlib only): enough to compose comparison strips, crops, scale bars and overlays
// for agents without any image library.
import zlib from 'node:zlib';

const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
function crc32(buf) { let c = -1; for (let i = 0; i < buf.length; i += 1) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

export class Raster {
  constructor(w, h, bg = [0, 0, 0]) { this.w = Math.max(1, Math.round(w)); this.h = Math.max(1, Math.round(h)); this.px = Buffer.alloc(this.w * this.h * 3); this.fill(bg); }
  fill([r, g, b]) { for (let i = 0; i < this.px.length; i += 3) { this.px[i] = r; this.px[i + 1] = g; this.px[i + 2] = b; } }
  set(x, y, [r, g, b]) { x = Math.round(x); y = Math.round(y); if (x < 0 || y < 0 || x >= this.w || y >= this.h) return; const i = (y * this.w + x) * 3; this.px[i] = r; this.px[i + 1] = g; this.px[i + 2] = b; }
  rect(x, y, w, h, c) { for (let j = Math.max(0, Math.round(y)); j < Math.min(this.h, Math.round(y + h)); j += 1) for (let i = Math.max(0, Math.round(x)); i < Math.min(this.w, Math.round(x + w)); i += 1) this.set(i, j, c); }
  line(x0, y0, x1, y1, c, thick = 1) {
    const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
    for (let k = 0; k <= n; k += 1) { const x = x0 + ((x1 - x0) * k) / n; const y = y0 + ((y1 - y0) * k) / n; for (let a = 0; a < thick; a += 1) for (let b = 0; b < thick; b += 1) this.set(x + a - (thick >> 1), y + b - (thick >> 1), c); }
  }
  /** Draw a grayscale or RGB source scaled (nearest/bilinear) into the box. src: { w, h, channels, data } */
  blit(src, dx, dy, dw, dh) {
    const ch = src.channels || 1;
    for (let y = 0; y < dh; y += 1) {
      const sy = Math.min(src.h - 1, ((y + 0.5) * src.h) / dh - 0.5); const y0 = Math.max(0, Math.floor(sy)); const y1 = Math.min(src.h - 1, y0 + 1); const fy = Math.max(0, sy - y0);
      for (let x = 0; x < dw; x += 1) {
        const sx = Math.min(src.w - 1, ((x + 0.5) * src.w) / dw - 0.5); const x0 = Math.max(0, Math.floor(sx)); const x1 = Math.min(src.w - 1, x0 + 1); const fx = Math.max(0, sx - x0);
        const px = [];
        for (let c = 0; c < 3; c += 1) {
          const cc = ch === 1 ? 0 : c;
          const a = src.data[(y0 * src.w + x0) * ch + cc]; const b = src.data[(y0 * src.w + x1) * ch + cc];
          const d = src.data[(y1 * src.w + x0) * ch + cc]; const e = src.data[(y1 * src.w + x1) * ch + cc];
          px.push(Math.round(a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + d * (1 - fx) * fy + e * fx * fy));
        }
        this.set(dx + x, dy + y, px);
      }
    }
  }
  text(str, x, y, c = [255, 255, 0], scale = 2) { drawText(this, String(str), x, y, c, scale); }
  png() {
    const raw = Buffer.alloc((this.w * 3 + 1) * this.h);
    for (let y = 0; y < this.h; y += 1) { raw[y * (this.w * 3 + 1)] = 0; this.px.copy(raw, y * (this.w * 3 + 1) + 1, y * this.w * 3, (y + 1) * this.w * 3); }
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(this.w, 0); ihdr.writeUInt32BE(this.h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
  }
}

// 5x7 bitmap font (ASCII 32..126 subset that labels need).
const F = {
  ' ': '00000000000000000000000000000000000', '0': '01110100011001110101110011000101110', '1': '00100011000010000100001000010001110', '2': '01110100010000100010001000100011111',
  '3': '11111000100010000010000011000101110', '4': '00010001100101010010111110001000010', '5': '11111100001111000001000011000101110', '6': '00110010001000011110100011000101110',
  '7': '11111000010001000100010000100001000', '8': '01110100011000101110100011000101110', '9': '01110100011000101111000010001001100', '.': '00000000000000000000000000110001100',
  ':': '00000011000110000000011000110000000', '-': '00000000000000011111000000000000000', '/': '00000000010001000100010001000000000', '%': '11000110010001000100010001001100011',
  '+': '00000001000010011111001000010000000', '(': '00010001000100001000010000010000010', ')': '01000001000001000010000100010001000', '=': '00000000001111100000111110000000000',
  '<': '00010001000100010000010000010000010', '>': '01000001000001000001000100010001000', '#': '01010010101111101010111110101001010', '_': '00000000000000000000000000000011111',
  ',': '00000000000000000000001100010001000', "'": '00100001000100000000000000000000000', '*': '00000001001010101110101010010000000',
};
const LETTERS = {
  A: '01110100011000111111100011000110001', B: '11110100011000111110100011000111110', C: '01110100011000010000100001000101110', D: '11100100101000110001100011001011100',
  E: '11111100001000011110100001000011111', F: '11111100001000011110100001000010000', G: '01110100011000010111100011000101111', H: '10001100011000111111100011000110001',
  I: '01110001000010000100001000010001110', J: '00111000100001000010000101001001100', K: '10001100101010011000101001001010001', L: '10000100001000010000100001000011111',
  M: '10001110111010110101100011000110001', N: '10001100011100110101100111000110001', O: '01110100011000110001100011000101110', P: '11110100011000111110100001000010000',
  Q: '01110100011000110001101011001001101', R: '11110100011000111110101001001010001', S: '01111100001000001110000010000111110', T: '11111001000010000100001000010000100',
  U: '10001100011000110001100011000101110', V: '10001100011000110001100010101000100', W: '10001100011000110101101011010101010', X: '10001100010101000100010101000110001',
  Y: '10001100010101000100001000010000100', Z: '11111000010001000100010001000011111',
};
Object.assign(F, LETTERS);
function drawText(r, str, x, y, c, s) {
  let cx = x;
  for (const ch0 of str) {
    const ch = F[ch0] ? ch0 : F[ch0.toUpperCase()] ? ch0.toUpperCase() : ' ';
    const bits = F[ch];
    for (let j = 0; j < 7; j += 1) for (let i = 0; i < 5; i += 1) if (bits[j * 5 + i] === '1') r.rect(cx + i * s, y + j * s, s, s, c);
    cx += 6 * s;
  }
  return cx;
}
export const textWidth = (str, s = 2) => String(str).length * 6 * s;

/** Apply a window (centre/width) to a numeric frame and return 8-bit gray. */
export function windowTo8(values, { center, width, invert = false, slope = 1, intercept = 0 }) {
  const out = new Uint8Array(values.length); const lo = center - width / 2; const w = Math.max(1, width);
  for (let i = 0; i < values.length; i += 1) { const v = values[i] * slope + intercept; let g = ((v - lo) / w) * 255; g = g < 0 ? 0 : g > 255 ? 255 : g; out[i] = invert ? 255 - g : g; }
  return out;
}
/** Window an already-8-bit image (JPEG-decoded) by remapping levels. */
export function window8(data, { center = 127.5, width = 255, invert = false }) {
  const lut = new Uint8Array(256); const lo = center - width / 2;
  for (let v = 0; v < 256; v += 1) { let g = ((v - lo) / Math.max(1, width)) * 255; g = g < 0 ? 0 : g > 255 ? 255 : g; lut[v] = invert ? 255 - g : g; }
  const out = new Uint8Array(data.length); for (let i = 0; i < data.length; i += 1) out[i] = lut[data[i]]; return out;
}
export const dataUri = (buf, mime = 'image/png') => `data:${mime};base64,${Buffer.from(buf).toString('base64')}`;
