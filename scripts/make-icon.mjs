/** Generate PNG icon with xAI-style X on dark tile. */
import { writeFileSync } from "fs";
import { deflateSync } from "zlib";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const size = 128;
const rowSize = 1 + size * 4;
const data = Buffer.alloc(rowSize * size);

function setPx(x, y, r, g, b, a = 255) {
  if (x < 0 || y < 0 || x >= size || y >= size) return;
  const i = y * rowSize + 1 + x * 4;
  data[i] = r;
  data[i + 1] = g;
  data[i + 2] = b;
  data[i + 3] = a;
}

function inRoundedRect(x, y, pad, radius) {
  const lx = Math.max(pad, Math.min(size - 1 - pad, x));
  const ly = Math.max(pad, Math.min(size - 1 - pad, y));
  // corner checks
  const left = pad + radius;
  const right = size - 1 - pad - radius;
  const top = pad + radius;
  const bottom = size - 1 - pad - radius;
  if (x >= left && x <= right && y >= pad && y <= size - 1 - pad) return true;
  if (y >= top && y <= bottom && x >= pad && x <= size - 1 - pad) return true;
  const corners = [
    [left, top],
    [right, top],
    [left, bottom],
    [right, bottom],
  ];
  for (const [cx, cy] of corners) {
    const dx = x - cx;
    const dy = y - cy;
    if (dx * dx + dy * dy <= radius * radius) {
      // only outside the inner box toward the corner
      if (
        (cx === left && x <= left) ||
        (cx === right && x >= right) ||
        (cy === top && y <= top) ||
        (cy === bottom && y >= bottom)
      ) {
        // refine: point is in this corner quadrant
        if (cx === left && x > left) continue;
        if (cx === right && x < right) continue;
        if (cy === top && y > top) continue;
        if (cy === bottom && y < bottom) continue;
        return true;
      }
    }
  }
  // simpler approach: distance to clamped point
  const cx = Math.max(pad + radius, Math.min(size - 1 - pad - radius, x));
  const cy = Math.max(pad + radius, Math.min(size - 1 - pad - radius, y));
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius;
}

// Draw X by two thick diagonals
function onX(x, y) {
  const cx = size / 2;
  const cy = size / 2;
  // normalize to -1..1
  const nx = (x - cx) / 38;
  const ny = (y - cy) / 38;
  if (Math.abs(nx) > 1 || Math.abs(ny) > 1) return false;
  // band around y=x and y=-x
  const d1 = Math.abs(nx - ny);
  const d2 = Math.abs(nx + ny);
  const thick = 0.22;
  // cut corners a bit like xAI X (thicker center)
  return d1 < thick || d2 < thick;
}

for (let y = 0; y < size; y++) {
  data[y * rowSize] = 0;
  for (let x = 0; x < size; x++) {
    if (!inRoundedRect(x, y, 8, 22)) {
      setPx(x, y, 0, 0, 0, 0);
      continue;
    }
    // dark tile
    let r = 17,
      g = 17,
      b = 19,
      a = 255;
    if (onX(x, y)) {
      r = 244;
      g = 244;
      b = 245;
    }
    setPx(x, y, r, g, b, a);
  }
}

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return ~c >>> 0;
}

function chunk(type, payload) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(payload.length);
  const crcBuf = Buffer.concat([typeBuf, payload]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcBuf));
  return Buffer.concat([len, typeBuf, payload, crc]);
}

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(size, 0);
ihdr.writeUInt32BE(size, 4);
ihdr[8] = 8;
ihdr[9] = 6;
const png = Buffer.concat([
  signature,
  chunk("IHDR", ihdr),
  chunk("IDAT", deflateSync(data)),
  chunk("IEND", Buffer.alloc(0)),
]);
const out = join(__dirname, "..", "media", "icon.png");
writeFileSync(out, png);
console.log("wrote", out);
