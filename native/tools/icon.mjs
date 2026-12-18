// The app icon: the board's own sunflower layout on paper. Ink dots are saves; the moss ones
// near the centre have sprouted into thoughts. Writes icons/icon-1024.png (no dependencies).
import { deflateSync } from "node:zlib";
import { writeFileSync } from "node:fs";
const S = 1024, SS = 3;                       // size, supersampling per axis
const px = new Float32Array(S * S * 4);
const paper = [241, 235, 223], ink = [35, 31, 27], moss = [70, 85, 58], card = [251, 248, 241];
// macOS squircle-ish rounded square with the standard margin
const M = 100, R = 185;
const inRound = (x, y) => {
  const cx = Math.min(Math.max(x, M + R), S - M - R), cy = Math.min(Math.max(y, M + R), S - M - R);
  return (x - cx) ** 2 + (y - cy) ** 2 <= R * R && x >= M && x <= S - M && y >= M && y <= S - M;
};
const PHI = Math.PI * (3 - Math.sqrt(5));
const dots = [];
for (let i = 0; i < 150; i++) {
  const k = i + 2.2, r = 23 * Math.sqrt(k), a = k * PHI;
  if (r > 300) break;
  dots.push({ x: 512 + Math.cos(a) * r, y: 512 + Math.sin(a) * r, rad: 11 - i * 0.025, c: [3, 8, 14, 22, 30, 41].includes(i) ? moss : ink, al: [3, 8, 14, 22, 30, 41].includes(i) ? 1 : 0.88 - i * 0.0035 });
}
for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
  let acc = [0, 0, 0, 0];
  for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
    const X = x + (sx + 0.5) / SS, Y = y + (sy + 0.5) / SS;
    if (!inRound(X, Y)) continue;
    let c = [...paper];
    // the centre plate (a project) as a small ink card
    if (Math.abs(X - 512) < 46 && Math.abs(Y - 512) < 30) c = ink;
    else for (const d of dots) {
      if ((X - d.x) ** 2 + (Y - d.y) ** 2 <= d.rad * d.rad) { c = c.map((v, i) => v + (d.c[i] - v) * d.al); break; }
    }
    acc[0] += c[0]; acc[1] += c[1]; acc[2] += c[2]; acc[3] += 255;
  }
  const n = SS * SS, a = acc[3] / n, o = (y * S + x) * 4;
  px[o] = a ? acc[0] / (acc[3] / 255) : 0; px[o + 1] = a ? acc[1] / (acc[3] / 255) : 0; px[o + 2] = a ? acc[2] / (acc[3] / 255) : 0; px[o + 3] = a;
}
// encode PNG (RGBA 8-bit)
const raw = Buffer.alloc(S * (S * 4 + 1));
for (let y = 0; y < S; y++) { raw[y * (S * 4 + 1)] = 0; for (let x = 0; x < S * 4; x++) raw[y * (S * 4 + 1) + 1 + x] = Math.round(px[y * S * 4 + x]); }
const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b) => { let c = 0xffffffff; for (const v of b) c = crcT[(c ^ v) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (t, d) => { const len = Buffer.alloc(4); len.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(S, 0); ihdr.writeUInt32BE(S, 4); ihdr[8] = 8; ihdr[9] = 6;
writeFileSync("icons/icon-1024.png", Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]));
console.log("icons/icon-1024.png");
