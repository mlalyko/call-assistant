// Рисует иконку приложения без сторонних картинок: два облачка реплик на синем фоне.
// Квадрат без скруглений: углы iOS и Android скругляют сами.
// Запуск: node scripts/make_icon.mjs  → web/icons/icon-180.png, icon-192.png, icon-512.png
import { writeFileSync, mkdirSync } from "node:fs";
import { deflateSync } from "node:zlib";

const OUT = new URL("../web/icons/", import.meta.url);
const SS = 4; // сглаживание: столько×столько точек на пиксель

// Фигуры в координатах 0..1. Порядок — снизу вверх.
const BLUE_TOP = [10, 132, 255];
const BLUE_BOTTOM = [0, 88, 208];
const WHITE = [255, 255, 255];
const YELLOW = [255, 214, 10];

function roundRect(x, y, x0, y0, x1, y1, r) {
  const cx = Math.max(x0 + r, Math.min(x, x1 - r));
  const cy = Math.max(y0 + r, Math.min(y, y1 - r));
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r && x >= x0 && x <= x1 && y >= y0 && y <= y1;
}

function triangle(x, y, [ax, ay], [bx, by], [cx, cy]) {
  const s = (p, q, r) => (p[0] - r[0]) * (q[1] - r[1]) - (q[0] - r[0]) * (p[1] - r[1]);
  const pt = [x, y];
  const d1 = s(pt, [ax, ay], [bx, by]);
  const d2 = s(pt, [bx, by], [cx, cy]);
  const d3 = s(pt, [cx, cy], [ax, ay]);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}

function color(x, y) {
  // жёлтое облачко (ответ) — справа снизу, с хвостиком вправо
  const yellow = roundRect(x, y, 0.40, 0.47, 0.84, 0.76, 0.12) || triangle(x, y, [0.70, 0.72], [0.84, 0.86], [0.80, 0.66]);
  // белое облачко (собеседник) — слева сверху, с хвостиком влево, перекрывает жёлтое
  const white = roundRect(x, y, 0.16, 0.22, 0.66, 0.56, 0.13) || triangle(x, y, [0.22, 0.50], [0.14, 0.66], [0.36, 0.54]);
  if (white) {
    // три точки «говорит»
    for (const dx of [0.29, 0.41, 0.53]) if ((x - dx) ** 2 + (y - 0.39) ** 2 <= 0.038 ** 2) return BLUE_TOP;
    return WHITE;
  }
  if (yellow) return YELLOW;
  return BLUE_TOP.map((c, i) => c + (BLUE_BOTTOM[i] - c) * y);
}

function render(size) {
  const px = Buffer.alloc(size * (size * 3 + 1));
  for (let j = 0; j < size; j++) {
    px[j * (size * 3 + 1)] = 0; // фильтр строки PNG: нет
    for (let i = 0; i < size; i++) {
      const sum = [0, 0, 0];
      for (let a = 0; a < SS; a++) for (let b = 0; b < SS; b++) {
        const c = color((i + (a + 0.5) / SS) / size, (j + (b + 0.5) / SS) / size);
        for (let k = 0; k < 3; k++) sum[k] += c[k];
      }
      for (let k = 0; k < 3; k++) px[j * (size * 3 + 1) + 1 + i * 3 + k] = Math.round(sum[k] / SS / SS);
    }
  }
  return png(size, px);
}

function png(size, raw) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // бит на канал
  ihdr[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function crc32(buf) {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

mkdirSync(OUT, { recursive: true });
for (const size of [180, 192, 512]) writeFileSync(new URL(`icon-${size}.png`, OUT), render(size));
console.log("web/icons: 180, 192, 512");
