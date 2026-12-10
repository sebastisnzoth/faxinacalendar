/* Genera los iconos PNG de la PWA de Reservas (192, 512 y apple-touch 180)
   sin dependencias: codificador PNG mínimo (zlib de node) + dibujo por
   píxeles del mismo motivo que icon.svg. Ejecutar: node scripts/make-icons.mjs */
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OUT = path.join(root, 'site', 'reservas');

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const GREEN = [8, 125, 90];
const WHITE = [255, 255, 255];

function roundedRect(x, y, w, h, r, px, py) {
  if (px < x || px > x + w || py < y || py > y + h) return false;
  const cx = Math.max(x + r, Math.min(px, x + w - r));
  const cy = Math.max(y + r, Math.min(py, y + h - r));
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy <= r * r;
}

function segDist(x1, y1, x2, y2, px, py) {
  const vx = x2 - x1;
  const vy = y2 - y1;
  const t = Math.max(0, Math.min(1, ((px - x1) * vx + (py - y1) * vy) / (vx * vx + vy * vy)));
  const dx = px - (x1 + t * vx);
  const dy = py - (y1 + t * vy);
  return Math.hypot(dx, dy);
}

/* Motivo en coordenadas 512×512, idéntico a icon.svg. */
function colorAt(x, y) {
  if (!roundedRect(0, 0, 512, 512, 96, x, y)) return null;
  let color = GREEN;
  if (roundedRect(96, 124, 320, 292, 36, x, y)) color = WHITE;
  if (y >= 194 && y <= 218 && x >= 96 && x <= 416) color = GREEN;   // linha do cabeçalho
  if (x >= 158 && x <= 182 && y >= 96 && y <= 166) color = GREEN;   // alça esquerda
  if (x >= 330 && x <= 354 && y >= 96 && y <= 166) color = GREEN;   // alça direita
  const check = Math.min(
    segDist(170, 306, 227, 363, x, y),
    segDist(227, 363, 343, 247, x, y),
  );
  if (check <= 15) color = GREEN;
  return color;
}

function render(size) {
  const scale = size / 512;
  const rgba = Buffer.alloc(size * size * 4);
  const ss = 2; // supermuestreo 2×2
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0; let g = 0; let b = 0; let a = 0;
      for (let sy = 0; sy < ss; sy += 1) {
        for (let sx = 0; sx < ss; sx += 1) {
          const px = (x + (sx + 0.5) / ss) / scale;
          const py = (y + (sy + 0.5) / ss) / scale;
          const color = colorAt(px, py);
          if (color) { r += color[0]; g += color[1]; b += color[2]; a += 255; }
        }
      }
      const n = ss * ss;
      const o = (y * size + x) * 4;
      rgba[o] = Math.round(r / n);
      rgba[o + 1] = Math.round(g / n);
      rgba[o + 2] = Math.round(b / n);
      rgba[o + 3] = Math.round(a / n);
    }
  }
  return encodePng(size, rgba);
}

for (const [size, name] of [[192, 'icon-192.png'], [512, 'icon-512.png'], [180, 'icon-180.png']]) {
  const file = path.join(OUT, name);
  fs.writeFileSync(file, render(size));
  console.log(`${name}: ${fs.statSync(file).size} bytes`);
}
