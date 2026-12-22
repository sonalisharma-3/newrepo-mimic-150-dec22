// A small raster toolkit so pixels can be handed to an agent as a PNG: RGB canvas, lines, text, resize, montage.
// No dependency: PNG is written with node:zlib. Images made here are views for reading, never stored in the record.
import zlib from 'node:zlib';

const FONT_ROWS = {
  A: '01110 10001 10001 11111 10001 10001 10001', B: '11110 10001 10001 11110 10001 10001 11110', C: '01110 10001 10000 10000 10000 10001 01110',
  D: '11110 10001 10001 10001 10001 10001 11110', E: '11111 10000 10000 11110 10000 10000 11111', F: '11111 10000 10000 11110 10000 10000 10000',
  G: '01110 10001 10000 10111 10001 10001 01111', H: '10001 10001 10001 11111 10001 10001 10001', I: '01110 00100 00100 00100 00100 00100 01110',
  J: '00111 00010 00010 00010 00010 10010 01100', K: '10001 10010 10100 11000 10100 10010 10001', L: '10000 10000 10000 10000 10000 10000 11111',
  M: '10001 11011 10101 10101 10001 10001 10001', N: '10001 11001 10101 10011 10001 10001 10001', O: '01110 10001 10001 10001 10001 10001 01110',
  P: '11110 10001 10001 11110 10000 10000 10000', Q: '01110 10001 10001 10001 10101 10010 01101', R: '11110 10001 10001 11110 10100 10010 10001',
  S: '01111 10000 10000 01110 00001 00001 11110', T: '11111 00100 00100 00100 00100 00100 00100', U: '10001 10001 10001 10001 10001 10001 01110',
  V: '10001 10001 10001 10001 10001 01010 00100', W: '10001 10001 10001 10101 10101 11011 10001', X: '10001 10001 01010 00100 01010 10001 10001',
  Y: '10001 10001 01010 00100 00100 00100 00100', Z: '11111 00001 00010 00100 01000 10000 11111',
  0: '01110 10001 10011 10101 11001 10001 01110', 1: '00100 01100 00100 00100 00100 00100 01110', 2: '01110 10001 00001 00010 00100 01000 11111',
  3: '11110 00001 00001 01110 00001 00001 11110', 4: '00010 00110 01010 10010 11111 00010 00010', 5: '11111 10000 11110 00001 00001 10001 01110',
  6: '00110 01000 10000 11110 10001 10001 01110', 7: '11111 00001 00010 00100 01000 01000 01000', 8: '01110 10001 10001 01110 10001 10001 01110',
  9: '01110 10001 10001 01111 00001 00010 01100',
  '.': '00000 00000 00000 00000 00000 01100 01100', '-': '00000 00000 00000 11111 00000 00000 00000', '/': '00001 00001 00010 00100 01000 10000 10000',
  ':': '00000 01100 01100 00000 01100 01100 00000', '%': '11000 11001 00010 00100 01000 10011 00011', '(': '00010 00100 01000 01000 01000 00100 00010',
  ')': '01000 00100 00010 00010 00010 00100 01000', '+': '00000 00100 00100 11111 00100 00100 00000', '=': '00000 00000 11111 00000 11111 00000 00000',
  '<': '00010 00100 01000 10000 01000 00100 00010', '>': '01000 00100 00010 00001 00010 00100 01000', ',': '00000 00000 00000 00000 01100 00100 01000',
  '#': '01010 01010 11111 01010 11111 01010 01010', _: '00000 00000 00000 00000 00000 00000 11111',
};
const FONT = Object.fromEntries(Object.entries(FONT_ROWS).map(([ch, rows]) => [ch, rows.split(' ').map((r) => parseInt(r, 2))]));
export const WHITE = [255, 255, 255]; export const BLACK = [0, 0, 0]; export const YELLOW = [255, 220, 0]; export const CYAN = [0, 220, 255]; export const RED = [230, 40, 40]; export const GREEN = [40, 200, 90];

export class Canvas {
  constructor(width, height, fill = BLACK) {
    this.width = Math.max(1, Math.round(width)); this.height = Math.max(1, Math.round(height)); this.data = new Uint8Array(this.width * this.height * 3);
    if (fill[0] || fill[1] || fill[2]) for (let i = 0; i < this.data.length; i += 3) { this.data[i] = fill[0]; this.data[i + 1] = fill[1]; this.data[i + 2] = fill[2]; }
  }
  static fromGray(gray, width, height) { const c = new Canvas(width, height); for (let i = 0, j = 0; i < width * height; i += 1, j += 3) { const g = gray[i]; c.data[j] = g; c.data[j + 1] = g; c.data[j + 2] = g; } return c; }
  static fromRGB(rgb, width, height) { const c = new Canvas(width, height); c.data.set(rgb.subarray(0, width * height * 3)); return c; }
  static fromRGBA(rgba, width, height) { const c = new Canvas(width, height); for (let i = 0, j = 0; i < width * height * 4; i += 4, j += 3) { c.data[j] = rgba[i]; c.data[j + 1] = rgba[i + 1]; c.data[j + 2] = rgba[i + 2]; } return c; }
  set(x, y, color) { x = Math.round(x); y = Math.round(y); if (x < 0 || y < 0 || x >= this.width || y >= this.height) return; const i = (y * this.width + x) * 3; this.data[i] = color[0]; this.data[i + 1] = color[1]; this.data[i + 2] = color[2]; }
  fillRect(x, y, w, h, color) { for (let yy = Math.max(0, Math.round(y)); yy < Math.min(this.height, Math.round(y + h)); yy += 1) for (let xx = Math.max(0, Math.round(x)); xx < Math.min(this.width, Math.round(x + w)); xx += 1) this.set(xx, yy, color); }
  rect(x, y, w, h, color) { this.line(x, y, x + w, y, color); this.line(x + w, y, x + w, y + h, color); this.line(x + w, y + h, x, y + h, color); this.line(x, y + h, x, y, color); }
  line(x0, y0, x1, y1, color, thickness = 1) {
    x0 = Math.round(x0); y0 = Math.round(y0); x1 = Math.round(x1); y1 = Math.round(y1);
    const dx = Math.abs(x1 - x0); const dy = -Math.abs(y1 - y0); const sx = x0 < x1 ? 1 : -1; const sy = y0 < y1 ? 1 : -1; let err = dx + dy; let guard = 0;
    for (;;) {
      if (thickness <= 1) this.set(x0, y0, color); else this.fillRect(x0 - Math.floor(thickness / 2), y0 - Math.floor(thickness / 2), thickness, thickness, color);
      if ((x0 === x1 && y0 === y1) || (guard += 1) > 100000) break;
      const e2 = 2 * err; if (e2 >= dy) { err += dy; x0 += sx; } if (e2 <= dx) { err += dx; y0 += sy; }
    }
  }
  polyline(points, color, { close = false, thickness = 1 } = {}) { for (let i = 0; i + 1 < points.length; i += 1) this.line(points[i][0], points[i][1], points[i + 1][0], points[i + 1][1], color, thickness); if (close && points.length > 2) this.line(points.at(-1)[0], points.at(-1)[1], points[0][0], points[0][1], color, thickness); }
  /** 5x7 bitmap text. Letters are upper-cased; an unknown character is a space. background: a box behind the text so it reads on any image. */
  text(x, y, value, color = WHITE, { scale = 1, background = BLACK } = {}) {
    const s = String(value).toUpperCase(); x = Math.round(x); y = Math.round(y);
    if (background) this.fillRect(x - 1, y - 1, s.length * 6 * scale + 1, 7 * scale + 2, background);
    for (let k = 0; k < s.length; k += 1) { const g = FONT[s[k]]; if (!g) continue; for (let r = 0; r < 7; r += 1) for (let c = 0; c < 5; c += 1) if (g[r] & (1 << (4 - c))) this.fillRect(x + (k * 6 + c) * scale, y + r * scale, scale, scale, color); }
    return this;
  }
  static textWidth(value, scale = 1) { return String(value).length * 6 * scale; }
  blit(other, x0, y0) { for (let y = 0; y < other.height; y += 1) { if (y + y0 < 0 || y + y0 >= this.height) continue; for (let x = 0; x < other.width; x += 1) { if (x + x0 < 0 || x + x0 >= this.width) continue; const s = (y * other.width + x) * 3; const d = ((y + y0) * this.width + x + x0) * 3; this.data[d] = other.data[s]; this.data[d + 1] = other.data[s + 1]; this.data[d + 2] = other.data[s + 2]; } } return this; }
  crop(x, y, w, h) { x = Math.max(0, Math.floor(x)); y = Math.max(0, Math.floor(y)); w = Math.min(this.width - x, Math.ceil(w)); h = Math.min(this.height - y, Math.ceil(h)); const c = new Canvas(w, h); for (let yy = 0; yy < h; yy += 1) c.data.set(this.data.subarray(((y + yy) * this.width + x) * 3, ((y + yy) * this.width + x + w) * 3), yy * w * 3); return c; }
  /** Area-averaged shrink (or nearest-neighbour enlarge) to fit inside max x max. Returns { canvas, scale } with scale = output pixels per input pixel. */
  fit(max) {
    const scale = Math.min(1, max / Math.max(this.width, this.height));
    if (scale >= 1) return { canvas: this, scale: 1 };
    const w = Math.max(1, Math.round(this.width * scale)); const h = Math.max(1, Math.round(this.height * scale)); const out = new Canvas(w, h);
    const fx = this.width / w; const fy = this.height / h;
    for (let y = 0; y < h; y += 1) {
      const ys = Math.floor(y * fy); const ye = Math.max(ys + 1, Math.min(this.height, Math.floor((y + 1) * fy)));
      for (let x = 0; x < w; x += 1) {
        const xs = Math.floor(x * fx); const xe = Math.max(xs + 1, Math.min(this.width, Math.floor((x + 1) * fx)));
        let r = 0; let g = 0; let b = 0; let n = 0;
        for (let yy = ys; yy < ye; yy += 1) for (let xx = xs; xx < xe; xx += 1) { const i = (yy * this.width + xx) * 3; r += this.data[i]; g += this.data[i + 1]; b += this.data[i + 2]; n += 1; }
        const o = (y * w + x) * 3; out.data[o] = r / n; out.data[o + 1] = g / n; out.data[o + 2] = b / n;
      }
    }
    return { canvas: out, scale: w / this.width };
  }
  png() { return encodePng(this.data, this.width, this.height); }
}

const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type, 'latin1'), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body)); return Buffer.concat([len, body, crc]); }
/** RGB bytes -> PNG file bytes (8-bit truecolour, no interlace). */
export function encodePng(rgb, width, height) {
  const head = Buffer.alloc(13); head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = 2;
  const stride = width * 3; const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) { raw[y * (stride + 1)] = 0; Buffer.from(rgb.buffer, rgb.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1); }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}
/** Reads back the size of a PNG made here (for tests and for callers that check an image arrived whole). */
export function pngInfo(bytes) { const b = Buffer.from(bytes); if (b.length < 24 || b.readUInt32BE(0) !== 0x89504e47) return null; return { width: b.readUInt32BE(16), height: b.readUInt32BE(20), bitDepth: b[24], colourType: b[25] }; }

/** Coordinate ticks along the top and left edges, labelled in the caller's own units (original image pixels), so points can be read off the picture. */
export function drawTicks(canvas, { originX = 0, originY = 0, unitsPerPixel = 1, color = YELLOW, background = BLACK } = {}) {
  const spanX = canvas.width * unitsPerPixel; const spanY = canvas.height * unitsPerPixel; const span = Math.max(spanX, spanY);
  const step = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000].find((s) => span / s <= 10) || 50000;
  for (let v = Math.ceil(originX / step) * step; v < originX + spanX; v += step) { const x = (v - originX) / unitsPerPixel; canvas.line(x, 0, x, 6, color); if (x + 4 < canvas.width - 20) canvas.text(x + 2, 8, String(v), color, { background }); }
  for (let v = Math.ceil(originY / step) * step; v < originY + spanY; v += step) { const y = (v - originY) / unitsPerPixel; canvas.line(0, y, 6, y, color); if (y > 16 && y + 8 < canvas.height) canvas.text(8, y - 3, String(v), color, { background }); }
  return step;
}
/** Tiles of equal size in a grid, each with a caption. */
export function montage(tiles, { columns, gap = 4, captionHeight = 10 }) {
  const cols = Math.max(1, columns || Math.ceil(Math.sqrt(tiles.length))); const rows = Math.ceil(tiles.length / cols);
  const tw = Math.max(...tiles.map((t) => t.canvas.width)); const th = Math.max(...tiles.map((t) => t.canvas.height));
  const out = new Canvas(cols * (tw + gap) + gap, rows * (th + captionHeight + gap) + gap, [24, 24, 24]);
  tiles.forEach((t, i) => { const x = gap + (i % cols) * (tw + gap); const y = gap + Math.floor(i / cols) * (th + captionHeight + gap); out.blit(t.canvas, x, y + captionHeight); if (t.caption) out.text(x + 1, y + 1, t.caption, YELLOW, { background: null }); });
  return out;
}
