/* 生成 PWA 图标（纯 Node，无外部依赖）：node tools/make-icons.js */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT = path.resolve(__dirname, '..', 'icons');
if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });

// ── 最小 PNG 编码器 ──────────────────────────────────────────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}
function writePNG(file, w, h, rgba) {
  const stride = w * 4 + 1;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    raw[y * stride] = 0; // filter: none
    rgba.copy(raw, y * stride + 1, y * w * 4, (y + 1) * w * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
  fs.writeFileSync(file, png);
  return png.length;
}

// ── 图形 ────────────────────────────────────────────────────
const BARS = [0.31, 0.69, 1.00, 0.54, 0.85, 0.23];
function inRoundRect(px, py, x0, y0, x1, y1, r) {
  if (px < x0 || px > x1 || py < y0 || py > y1) return false;
  const cx = px < x0 + r ? x0 + r : (px > x1 - r ? x1 - r : px);
  const cy = py < y0 + r ? y0 + r : (py > y1 - r ? y1 - r : py);
  const dx = px - cx, dy = py - cy;
  return dx * dx + dy * dy <= r * r;
}
function render(size, maskable) {
  const SS = 2, R = size * SS;
  const hi = Buffer.alloc(R * R * 4);
  const span = maskable ? 0.50 : 0.60;
  const maxBarH = maskable ? 0.40 : 0.52;
  const barW = span / 6 * 0.52;
  const step = span / 6;
  const x0Base = (1 - span) / 2;
  for (let y = 0; y < R; y++) {
    const v = (y + 0.5) / R;
    const gr = Math.round(106 + (64 - 106) * v);
    const gg = Math.round(96 + (56 - 96) * v);
    const gb = Math.round(245 + (201 - 245) * v);
    for (let x = 0; x < R; x++) {
      const u = (x + 0.5) / R;
      const vig = 1 - 0.10 * ((u - .5) ** 2 + (v - .5) ** 2) * 4;
      let r = Math.round(gr * vig), g = Math.round(gg * vig), b = Math.round(gb * vig);
      // 白色波形条
      let onBar = false;
      for (let i = 0; i < BARS.length; i++) {
        const x0 = x0Base + i * step + (step - barW) / 2;
        const x1 = x0 + barW;
        if (u < x0 - barW || u > x1 + barW) continue;
        const h = maxBarH * BARS[i];
        if (inRoundRect(u, v, x0, 0.5 - h / 2, x1, 0.5 + h / 2, barW / 2)) { onBar = true; break; }
      }
      if (onBar) { r = 255; g = 255; b = 255; }
      const o = (y * R + x) * 4;
      hi[o] = r; hi[o + 1] = g; hi[o + 2] = b; hi[o + 3] = 255;
    }
  }
  // 2× 盒式降采样做抗锯齿
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0;
      for (let dy = 0; dy < SS; dy++) for (let dx = 0; dx < SS; dx++) {
        const o = ((y * SS + dy) * R + (x * SS + dx)) * 4;
        r += hi[o]; g += hi[o + 1]; b += hi[o + 2];
      }
      const n = SS * SS, o = (y * size + x) * 4;
      out[o] = Math.round(r / n); out[o + 1] = Math.round(g / n); out[o + 2] = Math.round(b / n); out[o + 3] = 255;
    }
  }
  return out;
}

const jobs = [
  ['icon-192.png', 192, false],
  ['icon-512.png', 512, false],
  ['icon-maskable-512.png', 512, true],
  ['apple-touch-icon.png', 180, false]
];
for (const [name, size, maskable] of jobs) {
  const bytes = writePNG(path.join(OUT, name), size, size, render(size, maskable));
  console.log('  ' + name + '  ' + size + '×' + size + '  ' + (bytes / 1024).toFixed(1) + ' KB');
}
console.log('图标已生成：' + OUT);

// ── 供 APK 构建使用：node tools/make-icons.js --android ──────────
// 生成各密度的启动图标，输出到 android/res/mipmap-*/ic_launcher.png
if (process.argv.indexOf('--android') !== -1) {
  const RES = path.resolve(__dirname, '..', 'android', 'res');
  const densities = {
    'mipmap-mdpi': 48,
    'mipmap-hdpi': 72,
    'mipmap-xhdpi': 96,
    'mipmap-xxhdpi': 144,
    'mipmap-xxxhdpi': 192
  };
  for (const dir of Object.keys(densities)) {
    const size = densities[dir];
    const target = path.join(RES, dir);
    if (!fs.existsSync(target)) fs.mkdirSync(target, { recursive: true });
    writePNG(path.join(target, 'ic_launcher.png'), size, size, render(size, false));
    writePNG(path.join(target, 'ic_launcher_round.png'), size, size, render(size, true));
  }
  console.log('Android 启动图标已生成：' + RES);
}
