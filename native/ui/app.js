// brainMapping, the window. Plain JS, no build.
//
// Rust (native/src) owns the map, the layout and the contact sheets. This file keeps the
// board's state and hands it to the GPU (gl.js):
//  - every spark is one instance in one draw call; panning only changes three uniforms
//  - pictures come from contact-sheet pages (data/atlas); zoomed in, sharp 256px thumbnails
//    stream into a fixed pool of GPU layers for what's on screen (least recently used goes)
//  - plates and labels are drawn once into a label texture, not every frame
//  - the database tells the window when it changes (no polling); a change re-lays out in Rust

import { createRenderer } from "./gl.js";

const T = window.__TAURI__;
const invoke = T.core.invoke, listen = T.event.listen, fileSrc = T.core.convertFileSrc;
const $ = (s, el = document) => el.querySelector(s);
const board = $("#board"), cv = $("#cv");
const R = createRenderer(cv);
const measure = document.createElement("canvas").getContext("2d");

const SRC = { x: "X", youtube: "YT", pinterest: "PIN", arc: "ARC", obsidian: "OBS", instagram: "IG", notion: "NOT", whatsapp: "WA", manual: "ME" };
const SRC_NAME = { x: "X", youtube: "YouTube", pinterest: "Pinterest", arc: "Arc", obsidian: "Obsidian", instagram: "Instagram", notion: "Notion", whatsapp: "WhatsApp", manual: "you" };
const C = { paper: "#f1ebdf", card: "#fbf8f1", ink: "#231f1b", ink2: "#4a433b", pencil: "#8c8376", rule: "#d6ccb9",
  ochre: "#dcc79a", ochreInk: "#5a4517", moss: "#46553a" };
const SERIF = '"Iowan Old Style", Palatino, "Book Antiqua", Georgia, serif', MONO = 'ui-monospace, "SF Mono", Menlo, monospace';
const HALF = 32, CELL = 128;
const ORDER = { candidate: 0, thought: 1, thread: 2, person: 2.5, project: 3 };

const api = (path, o = {}) => invoke("api", { method: o.method ?? "GET", path, body: o.body ?? null });
const bytesOf = async (path, type = "image/jpeg") => createImageBitmap(new Blob([await invoke("bytes", { path })], { type }));

let PATHS = { media: "" };
let nodes = [], sparks = [], links = [], piles = [], drift = { x: 0, y: 0 };
const byId = new Map(), sparkCount = new Map(), gives = new Map();   // gives: person → how many projects they help
let grid = new Map();
let view = { x: 0, y: 0, k: 0.35 };
let focus = null, pileOn = null;
let selected = null, hover = null, drag = null, dropTarget = null;
// echoes: hover a save and the saves nearest to it in meaning light up in gold, wherever they're pinned
let echoes = [], echoFor = null, echoTimer = 0;
let lastEvent = 0, touched = false;
const off = new Set();
let W = 0, H = 0, DPR = 1;
let perf = false, lastDraw = 0, frameNo = 0;
const dirty = { sparks: true, sprites: true, labels: true };
let labels = null;                    // { uv: Map(key -> [u0,v0,u1,v1,w,h]) }

// ---------------------------------------------------------------- load
async function load() {
  const B = await invoke("board");
  nodes = B.nodes; sparks = B.sparks; links = B.links; piles = B.piles; drift = B.drift;
  lastEvent = Math.max(lastEvent, B.last);
  byId.clear(); sparkCount.clear(); gives.clear();
  for (const n of nodes) { n.kind = "node"; byId.set(n.id, n); }
  for (const s of sparks) { s.kind = "spark"; byId.set(s.id, s); if (atlas && s.t) s.tile = atlas.map[s.t]; }
  for (const [src, dst, rel] of links) {
    if (byId.get(src)?.kind === "spark" && byId.get(dst)?.kind === "node") sparkCount.set(dst, (sparkCount.get(dst) ?? 0) + 1);
    if (rel === "helps") gives.set(src, (gives.get(src) ?? 0) + 1);
  }
  for (const p of piles) p.ids = [];
  sparks.forEach((s) => { if (s.p >= 0) piles[s.p].ids.push(s.id); });
  for (const n of nodes) n.g = geom(n);
  buildGrid();
  dirty.labels = true;
  if (selected && byId.has(selected)) setFocus(lineage(selected)); else if (selected) closePanel(); else buildWires();
  diet(); tally();
  invalidate();
}

// ---------------------------------------------------------------- contact sheets
let atlas = null;
async function loadAtlas(m) {
  if (!m?.pages?.length) return;
  const pages = await Promise.all(m.pages.map((p) => bytesOf(p.file)));
  R.setAtlas(pages, m.tile, m.cols);
  pages.forEach((b) => b.close?.());
  atlas = m;
  for (const s of sparks) s.tile = s.t ? atlas.map[s.t] : undefined;
  dirty.sparks = true; invalidate();
}

// ---------------------------------------------------------------- sharp thumbnails: a pool of GPU layers
const sharpLayer = new Map();         // thumb -> layer (loaded)
const layerOwner = [], layerUsed = [];
const sharpPending = new Set();
let sharpOn = false, sharpBusy = 0, sharpError = null;
function sharpFor(s) { return sharpOn || s === hover ? (sharpLayer.get(s.t) ?? -1) : -1; }
function wantSharp(list) {
  for (const s of list) {
    if (!s.t) continue;
    const l = sharpLayer.get(s.t);
    if (l !== undefined) { layerUsed[l] = frameNo; continue; }
    if (sharpPending.size >= 24 || sharpPending.has(s.t)) continue;
    // a free layer, or the least recently used one that isn't on screen now
    let layer = layerOwner.length < R.SHARP_LAYERS ? layerOwner.length : -1, oldest = Infinity;
    if (layer < 0) for (let i = 0; i < R.SHARP_LAYERS; i++) if (layerUsed[i] < frameNo - 1 && layerUsed[i] < oldest) { oldest = layerUsed[i]; layer = i; }
    if (layer < 0) return;            // everything in the pool is on screen
    if (layerOwner[layer]) sharpLayer.delete(layerOwner[layer]);
    layerOwner[layer] = s.t; layerUsed[layer] = frameNo;
    sharpPending.add(s.t);
    loadSharp(s.t, layer);
  }
}
async function loadSharp(name, layer) {
  while (sharpBusy >= 6) await new Promise((r) => setTimeout(r, 16));
  sharpBusy++;
  try {
    const full = await bytesOf(PATHS.media + "/t/" + name);
    const side = Math.min(full.width, full.height);
    const bm = await createImageBitmap(full, (full.width - side) / 2, (full.height - side) / 2, side, side, { resizeWidth: 256, resizeHeight: 256, resizeQuality: "high" });
    full.close?.();
    if (layerOwner[layer] === name) { R.setSharp(layer, bm); sharpLayer.set(name, layer); dirty.sparks = true; invalidate(); }
    bm.close?.();
  } catch (e) { sharpError = String(e); if (layerOwner[layer] === name) layerOwner[layer] = undefined; }
  finally { sharpBusy--; sharpPending.delete(name); }
}

// ---------------------------------------------------------------- plates (sizes for hit tests + the label texture)
const tilt = (id) => (((hash(id) % 5) - 2) * 0.6 * Math.PI) / 180;
function wrap(c, text, font, maxW) {
  c.font = font;
  const out = []; let cur = "";
  for (const w of String(text).split(/\s+/)) {
    const t = cur ? cur + " " + w : w;
    if (cur && c.measureText(t).width > maxW) { out.push(cur); cur = w; } else cur = t;
  }
  if (cur) out.push(cur);
  return out;
}
const STYLE = {
  project:   { font: `600 24px ${SERIF}`, lh: 26.4, pad: [14, 20, 12], min: 150, max: 280, fg: C.paper },
  thread:    { font: `italic 15px ${SERIF}`, lh: 16.5, pad: [7, 14, 6], min: 0, max: 280, fg: C.ochreInk },
  thought:   { font: `italic 14px ${SERIF}`, lh: 15.4, pad: [10, 12, 10], min: 190, max: 190, fg: C.ink2 },
  candidate: { font: `18px ${SERIF}`, lh: 19.8, pad: [12, 16, 12], min: 140, max: 280, fg: C.moss },
  person:    { font: `600 18px ${SERIF}`, lh: 19.8, pad: [12, 18, 11], min: 150, max: 240, fg: C.ink },
};
// how long since you talked, in words; a person's card cools the longer it's been
const ago = (d) => d == null ? "" : d < 1 ? "today" : d < 2 ? "yesterday" : d < 14 ? `${d}d ago` : d < 60 ? `${Math.round(d / 7)}w ago` : `${Math.round(d / 30)}mo ago`;
const warmth = (n) => n.days == null ? 0.55 : Math.max(0.45, 1 - n.days / 120);
function geom(n) {
  const st = STYLE[n.type] ?? STYLE.thread;
  const cnt = sparkCount.get(n.id) ?? 0;
  let sub = n.type === "thread" ? "" : cnt ? `${cnt} spark${cnt > 1 ? "s" : ""}${n.status ? " · " + n.status : ""}` : (n.status ?? "");
  if (sub && n.type === "candidate") sub = "candidate · " + sub;
  if (n.type === "person") { const h = gives.get(n.id) ?? 0; sub = [h ? `helps ${h}` : "", ago(n.days)].filter(Boolean).join(" · "); }
  const lines = wrap(measure, n.type === "thought" ? clip(n.title, 90) : n.title, st.font, st.max - 2 * st.pad[1]);
  measure.font = st.font;
  const tw = Math.max(...lines.map((l) => measure.measureText(l).width));
  measure.font = `10px ${MONO}`;
  const sw = sub ? measure.measureText(sub.toUpperCase()).width : 0;
  const w = Math.min(st.max, Math.max(st.min, Math.max(tw, sw) + 2 * st.pad[1]));
  const h = st.pad[0] + lines.length * st.lh + (sub ? 19 : 0) + st.pad[2];
  return { st, lines, sub: sub.toUpperCase(), w, h, rot: n.type === "thought" ? tilt(n.id) : 0 };
}

function drawPlate(c, n, cx, cy, S) {
  const g = n.g, st = g.st, x = cx - g.w / 2, y = cy - g.h / 2;
  if (n.type === "project") {
    c.shadowColor = "rgba(35,31,27,.4)"; c.shadowBlur = 16 * S; c.shadowOffsetY = 6 * S;
    c.fillStyle = C.ink; c.beginPath(); c.roundRect(x, y, g.w, g.h, 3); c.fill();
  } else if (n.type === "thread") {
    c.fillStyle = C.ochre; c.beginPath(); c.roundRect(x, y, g.w, g.h, g.h / 2); c.fill();
  } else if (n.type === "thought") {
    c.shadowColor = "rgba(35,31,27,.22)"; c.shadowBlur = 8 * S; c.shadowOffsetY = 3 * S;
    c.fillStyle = C.card; c.fillRect(x, y, g.w, g.h);
  } else if (n.type === "person") {
    // a calling card: paper with a thin ink rule, faded by how long it's been since you talked
    c.globalAlpha = warmth(n);
    c.shadowColor = "rgba(35,31,27,.18)"; c.shadowBlur = 6 * S; c.shadowOffsetY = 2 * S;
    c.fillStyle = C.card; c.beginPath(); c.roundRect(x, y, g.w, g.h, 8); c.fill();
    c.shadowColor = "transparent"; c.strokeStyle = C.ink2; c.lineWidth = 1; c.stroke();
  } else {
    c.strokeStyle = C.moss; c.lineWidth = 1.5; c.setLineDash([5, 3]);
    c.beginPath(); c.roundRect(x, y, g.w, g.h, 4); c.stroke(); c.setLineDash([]);
  }
  c.shadowColor = "transparent";
  c.fillStyle = st.fg; c.font = st.font; c.textBaseline = "top";
  const left = n.type === "thought";
  c.textAlign = left ? "left" : "center";
  const tx = left ? x + st.pad[1] : cx;
  g.lines.forEach((l, i) => c.fillText(l, tx, y + st.pad[0] + i * st.lh));
  if (g.sub) { c.globalAlpha *= 0.7; c.font = `10px ${MONO}`; c.fillText(g.sub, tx, y + st.pad[0] + g.lines.length * st.lh + 6); }
  c.globalAlpha = 1;
}

/** Everything with words on it, drawn once into one texture (shelf-packed). */
function buildLabels() {
  const PAD = 18, items = [];
  for (const n of nodes) items.push({ key: n.id, w: n.g.w + 2 * PAD, h: n.g.h + 2 * PAD, draw: (c, S, w, h) => drawPlate(c, n, w / 2, h / 2, S) });
  measure.font = `11px ${MONO}`;
  for (const [i, p] of piles.entries()) {
    const text = `${p.label.toUpperCase()} · ${p.n}`, w = measure.measureText(text).width + 4;
    items.push({ key: "pile:" + i, w, h: 15, draw: (c, S, w2) => { c.font = `11px ${MONO}`; c.fillStyle = C.ink2; c.textAlign = "center"; c.textBaseline = "top"; c.fillText(text, w2 / 2, 2); } });
  }
  measure.font = `italic 44px ${SERIF}`;
  const dt = "the drift · saved, not yet tied to anything";
  items.push({ key: "drift", w: measure.measureText(dt).width + 8, h: 52, draw: (c) => { c.font = `italic 44px ${SERIF}`; c.fillStyle = C.rule; c.textAlign = "left"; c.textBaseline = "top"; c.fillText(dt, 4, 4); } });
  measure.font = `600 7.5px ${MONO}`;
  for (const [src, tag] of Object.entries(SRC)) {
    const w = measure.measureText(tag).width + 6;
    items.push({ key: "tag:" + src, w, h: 11, draw: (c, S, w2) => { c.fillStyle = C.ink; c.fillRect(0, 0, w2, 11); c.font = `600 7.5px ${MONO}`; c.fillStyle = C.paper; c.textAlign = "left"; c.textBaseline = "alphabetic"; c.fillText(tag, 3, 8.5); } });
  }
  for (const s of sparks) {
    if (s.t || !s.ti) continue;
    items.push({ key: "slip:" + s.id, w: 58, h: 58, draw: (c) => {
      const lines = wrap(c, s.ti, `8.5px ${SERIF}`, 52).slice(0, 6);
      c.font = `8.5px ${SERIF}`; c.fillStyle = C.ink2; c.textAlign = "left"; c.textBaseline = "top";
      lines.forEach((l, r) => c.fillText(l, 2, 2 + r * 10.2, 54));
    } });
  }
  // shelf packing, as sharp as fits in 4096 x 4096
  let S = 2, placed;
  for (;;) {
    placed = []; let x = 0, y = 0, rowH = 0;
    for (const it of [...items].sort((a, b) => b.h - a.h)) {
      const pw = Math.ceil(it.w * S) + 2, ph = Math.ceil(it.h * S) + 2;
      if (x + pw > 4096) { x = 0; y += rowH; rowH = 0; }
      placed.push({ it, x, y, pw, ph }); x += pw; rowH = Math.max(rowH, ph);
    }
    if (y + rowH <= 4096 || S <= 1) { placed.H = y + rowH; break; }
    S -= 0.25;
  }
  const cnv = document.createElement("canvas");
  cnv.width = 4096; cnv.height = Math.max(4, placed.H);
  const c = cnv.getContext("2d");
  const uv = new Map();
  for (const { it, x, y, pw, ph } of placed) {
    c.save(); c.translate(x + 1, y + 1); c.scale(S, S);
    it.draw(c, S, it.w, it.h);
    c.restore();
    uv.set(it.key, [(x + 1) / cnv.width, (y + 1) / cnv.height, (x + 1 + it.w * S) / cnv.width, (y + 1 + it.h * S) / cnv.height, it.w, it.h]);
  }
  R.setLabels(cnv);
  labels = { uv, S };
  dirty.labels = false; dirty.sprites = true; dirty.sparks = true;
}

// ---------------------------------------------------------------- instance buffers
function look(s, on) {
  if (focus && !on) return [1, 0, 0.88];
  if (!s.a) return [0, 0, 0.4];
  if (s.st === "sprouted") return [0, 0, 0];
  if (s.st === "read") return [0.35, 0.15, 0.1];
  return [0.55 + s.g * 0.3, 0.2 + s.g * 0.5, 0.18 + s.g * 0.25];   // grey, yellow, fade with age
}
function sparkInstance(a, o, s, scale, plain) {
  const L = plain ? [0, 0, 0] : look(s, focus?.has(s.id));
  a[o] = s.x; a[o + 1] = s.y; a[o + 2] = s.tile ? s.tile[0] : -1; a[o + 3] = s.tile ? s.tile[1] : 0;
  a[o + 4] = L[0]; a[o + 5] = L[1]; a[o + 6] = L[2]; a[o + 7] = scale;
  a[o + 8] = s.a ? 0 : 1; a[o + 9] = s.st === "sprouted" ? 1 : 0; a[o + 10] = sharpFor(s); a[o + 11] = focus && !focus.has(s.id) ? 1 : 0;
}
function buildSparks() {
  const F = R.SPARK_F, a = new Float32Array(sparks.length * F);
  let n = 0;
  for (const s of sparks) {
    if (off.has(s.s) || (drag?.moved && drag.obj === s)) continue;
    sparkInstance(a, n * F, s, 1, false); n++;
  }
  R.sparks(a.subarray(0, n * F), n);
  dirty.sparks = false;
}
function sprite(a, o, key, x, y, rot, scaleNs, alpha, anchor = "c") {
  const u = labels.uv.get(key); if (!u) return false;
  const [u0, v0, u1, v1, w, h] = u;
  a[o] = anchor === "tl" ? x + w / 2 : anchor === "t" ? x : x; a[o + 1] = anchor === "c" ? y : y + h / 2;
  a[o + 2] = w; a[o + 3] = h; a[o + 4] = u0; a[o + 5] = v0; a[o + 6] = u1; a[o + 7] = v1;
  a[o + 8] = rot; a[o + 9] = scaleNs; a[o + 10] = alpha; a[o + 11] = 0;
  return true;
}
function buildSprites() {
  const F = R.SPRITE_F;
  // under: drift title + pile labels
  const u = new Float32Array((piles.length + 1) * F); let n = 0;
  if (sprite(u, 0, "drift", drift.x, drift.y, 0, 0, 1, "tl")) n++;
  piles.forEach((p, i) => { if (!off.has(p.source) && sprite(u, n * F, "pile:" + i, p.x, p.y, 0, 0, pileOn && !pileOn.has(p) ? 0.15 : 1, "t")) n++; });
  R.under(u.subarray(0, n * F), n);
  // over: plates, in z order
  const o = new Float32Array(nodes.length * F); n = 0;
  for (const nd of [...nodes].sort((a, b) => (ORDER[a.type] ?? 0) - (ORDER[b.type] ?? 0))) {
    if (sprite(o, n * F, nd.id, nd.x, nd.y, nd.g.rot, 1, focus && !focus.has(nd.id) ? 0.1 : 1)) n++;
  }
  R.over(o.subarray(0, n * F), n);
  // tags + slip text (shown only zoomed in)
  const t = new Float32Array(sparks.length * 2 * F); n = 0;
  for (const s of sparks) {
    if (off.has(s.s) || (focus && !focus.has(s.id)) || (drag?.moved && drag.obj === s)) continue;
    const tu = labels.uv.get("tag:" + s.s);
    if (tu && sprite(t, n * F, "tag:" + s.s, s.x + HALF + 4 - tu[4] / 2, s.y + HALF + 6 - 5.5, 0, 0, 1)) n++;
    if (!s.t && sprite(t, n * F, "slip:" + s.id, s.x, s.y, 0, 0, s.a ? 1 : 0.3)) n++;
  }
  R.tags(t.subarray(0, n * F), n);
  dirty.sprites = false;
}
function buildDynamic() {
  // lifted: what's under your hand, or in it
  const F = R.SPARK_F, a = new Float32Array(2 * F); let n = 0;
  if (hover && hover !== drag?.obj) { sparkInstance(a, 0, hover, 2.2, true); n++; }
  if (drag?.moved && drag.obj?.kind === "spark") { sparkInstance(a, n * F, drag.obj, 1.25, true); n++; }
  R.lifted(a.subarray(0, n * F), n);
  // frames round the selected node and a drop target
  const fr = new Float32Array((2 + echoes.length) * R.FRAME_F); let m = 0;
  for (const e of echoes) {
    const strength = Math.min(1, Math.max(0.3, (e.sim - 0.6) / 0.25));
    fr.set([e.s.x, e.s.y, 80, 80, 0, 0, 6, strength], m * R.FRAME_F); m++;
  }
  for (const nd of [byId.get(selected), dropTarget]) {
    if (!nd || nd.kind !== "node") continue;
    fr.set([nd.x, nd.y, nd.g.w, nd.g.h, nd.g.rot, 1, 6, 0], m * R.FRAME_F); m++;
  }
  R.frames(fr.subarray(0, m * R.FRAME_F), m);
}

function curve(out, a, b) {
  const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2 - Math.abs(a.x - b.x) * 0.08;
  let px = a.x, py = a.y, d = 0;
  for (let i = 1; i <= 16; i++) {
    const t = i / 16, u = 1 - t;
    const x = u * u * a.x + 2 * u * t * mx + t * t * b.x, y = u * u * a.y + 2 * u * t * my + t * t * b.y;
    const seg = Math.hypot(x - px, y - py);
    out.push(px, py, d, x, y, d + seg);
    d += seg; px = x; py = y;
  }
}
function wantEcho(s) {
  clearTimeout(echoTimer);
  if (!s) {
    if (echoFor) { echoes = []; echoFor = null; R.lines("echo", new Float32Array(0)); setFocus(selected ? lineage(selected) : null); invalidate(); }
    return;
  }
  if (s === echoFor) return;
  echoTimer = setTimeout(async () => {
    const r = await invoke("near", { id: s.id, k: 8 }).catch(() => []);
    if (hover !== s) return;
    echoFor = s;
    echoes = r.map(([id, sim]) => ({ s: byId.get(id), sim })).filter((e) => e.s && !off.has(e.s.s));
    const P = [];
    const d = 0.8 / view.k;   // WebGL lines are one pixel: lay each thread four times, a pixel apart, so it reads
    for (const e of echoes) for (const [ox, oy] of [[0, 0], [d, 0], [0, d], [d, d]]) curve(P, { x: s.x + ox, y: s.y + oy }, { x: e.s.x + ox, y: e.s.y + oy });
    R.lines("echo", new Float32Array(P));
    setFocus(new Set([s.id, ...echoes.map((e) => e.s.id)]));   // the rest of the board steps back
    invalidate();
  }, 220);
}

// wires: quadratic curves cut into 16 segments, uploaded only when something changes
function buildWires() {
  const P = { nn: [], you: [], claude: [], lit: [] };
  for (const [src, dst, , by] of links) {
    const a = byId.get(src), b = byId.get(dst);
    if (!a || !b) continue;
    const isNN = a.kind === "node";
    const on = focus && focus.has(src) && focus.has(dst);
    if (!isNN && !on && Math.hypot(a.x - b.x, a.y - b.y) < 900) continue;   // short ties are implied by placement
    if (!isNN && off.has(a.s)) continue;
    const out = on ? P.lit : isNN ? P.nn : by === "you" ? P.you : P.claude;
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2 - Math.abs(a.x - b.x) * 0.08;
    let px = a.x, py = a.y, d = 0;
    for (let i = 1; i <= 16; i++) {
      const t = i / 16, u = 1 - t;
      const x = u * u * a.x + 2 * u * t * mx + t * t * b.x, y = u * u * a.y + 2 * u * t * my + t * t * b.y;
      const seg = Math.hypot(x - px, y - py);
      out.push(px, py, d, x, y, d + seg);
      d += seg; px = x; py = y;
    }
  }
  for (const k in P) R.lines(k, new Float32Array(P[k]));
  dirty.sparks = true; dirty.sprites = true;
  invalidate();
}

// ---------------------------------------------------------------- frame
let raf = 0;
function invalidate() { if (!raf) raf = requestAnimationFrame(frame); }
function resize() {
  DPR = devicePixelRatio || 1; W = innerWidth; H = innerHeight;
  R.resize(Math.round(W * DPR), Math.round(H * DPR));
  cv.style.width = W + "px"; cv.style.height = H + "px";
  if (!touched && sparks.length) fitAll(true); else invalidate();
}
addEventListener("resize", resize);
const ns = () => Math.min(2.4, Math.max(1, 0.3 / view.k));    // labels grow as you zoom out

function frame() {
  raf = 0; frameNo++;
  const t0 = performance.now();
  const k = view.k;
  // sharp thumbnails once a picture is bigger on screen than its contact-sheet tile
  const on = k * DPR * 58 > 96;
  if (on !== sharpOn) { sharpOn = on; dirty.sparks = true; }
  if (sharpOn || hover) {
    const x0 = -view.x / k, y0 = -view.y / k, x1 = (W - view.x) / k, y1 = (H - view.y) / k;
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    const vis = sharpOn ? sparks.filter((s) => s.t && !off.has(s.s) && s.x > x0 - 40 && s.x < x1 + 40 && s.y > y0 - 40 && s.y < y1 + 40)
      .sort((a, b) => (a.x - cx) ** 2 + (a.y - cy) ** 2 - ((b.x - cx) ** 2 + (b.y - cy) ** 2)) : [];
    if (hover) vis.unshift(hover);
    wantSharp(vis);
  }
  if (dirty.labels && labels !== undefined && nodes.length) buildLabels();
  if (labels && dirty.sprites) buildSprites();
  if (dirty.sparks) buildSparks();
  buildDynamic();
  R.draw(view, W, H, DPR, { ns: ns(), tags: k * DPR > 1.1 && k >= 0.22 });
  lastDraw = performance.now() - t0;
  if (perf) $("#tally").textContent = `${sparks.length - off.size} sparks · ${lastDraw.toFixed(1)} ms/frame (cpu) · zoom ${k.toFixed(2)} · ${sharpLayer.size} sharp`;
}

// ---------------------------------------------------------------- hit tests
const cellKey = (x, y) => (Math.floor(x / CELL) + 32768) * 65536 + (Math.floor(y / CELL) + 32768);
function buildGrid() {
  grid = new Map();
  for (const s of sparks) { const key = cellKey(s.x, s.y); (grid.get(key) ?? grid.set(key, []).get(key)).push(s); }
}
function hitNode(x, y) {
  const s2 = ns();
  let best = null, rank = -1;
  for (const n of nodes) {
    if (Math.abs(x - n.x) <= (n.g.w / 2) * s2 && Math.abs(y - n.y) <= (n.g.h / 2) * s2 && (ORDER[n.type] ?? 0) > rank) { best = n; rank = ORDER[n.type] ?? 0; }
  }
  return best;
}
function hitSpark(x, y) {
  if (hover && Math.abs(x - hover.x) <= HALF * 2.2 && Math.abs(y - hover.y) <= HALF * 2.2) return hover;
  const cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
  let best = null, bd = Infinity;
  for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
    for (const s of grid.get((cx + i + 32768) * 65536 + (cy + j + 32768)) ?? []) {
      if (off.has(s.s) || Math.abs(x - s.x) > HALF || Math.abs(y - s.y) > HALF) continue;
      const d = (x - s.x) ** 2 + (y - s.y) ** 2;
      if (d < bd) { bd = d; best = s; }
    }
  }
  return best;
}
const hitAt = (x, y) => hitNode(x, y) ?? hitSpark(x, y);
const toWorld = (e) => ({ x: (e.clientX - view.x) / view.k, y: (e.clientY - view.y) / view.k });

// ---------------------------------------------------------------- focus, lineage, search
function setFocus(ids) {
  focus = ids;
  pileOn = ids ? new Set(piles.filter((p) => p.ids.some((i) => ids.has(i)))) : null;
  buildWires();
}

/** Lineage: the thing, everything tied to it directly, and the ideas those lead to
 *  (node-to-node ties only on the second step, so a thread doesn't light up all its sparks). */
function lineage(id) {
  const out = new Set([id]), first = new Set();
  for (const [s, d] of links) { if (s === id) first.add(d); if (d === id) first.add(s); }
  for (const n of first) out.add(n);
  for (const [s, d] of links) {
    if (byId.get(s)?.kind !== "node" || byId.get(d)?.kind !== "node") continue;
    if (first.has(s)) out.add(d);
    if (first.has(d)) out.add(s);
  }
  return out;
}

let searchT;
$("#q").addEventListener("input", (e) => {
  clearTimeout(searchT);
  const q = e.target.value.trim();
  searchT = setTimeout(async () => {
    if (!q) return setFocus(selected ? lineage(selected) : null);
    const hits = await api("/api/search?q=" + encodeURIComponent(q));
    const ids = new Set(hits.map((h) => h.id).filter((i) => byId.has(i)));
    for (const n of nodes) if (n.title.toLowerCase().includes(q.toLowerCase())) ids.add(n.id);
    setFocus(ids);
    if (ids.size) fitTo([...ids]);
  }, 160);
});

// ---------------------------------------------------------------- tally + diet label
function tally() {
  if (perf) return;
  const n = sparks.length, sprouted = sparks.filter((s) => s.st === "sprouted").length, ghosts = sparks.filter((s) => !s.a).length;
  $("#tally").textContent = `${n} sparks · ${n - sprouted} never thought about${ghosts ? ` · ${ghosts} gone at source` : ""}`;
}
function diet() {
  const tied = new Set(links.filter(([, d]) => { const t = byId.get(d)?.type; return t === "project" || t === "candidate"; }).map(([s]) => s));
  const rows = Object.keys(SRC).map((src) => {
    const list = sparks.filter((s) => s.s === src);
    return { src, n: list.length, fed: list.filter((s) => tied.has(s.id)).length, spr: list.filter((s) => s.st === "sprouted").length };
  }).filter((r) => r.n).sort((a, b) => b.n - a.n);
  const max = Math.max(1, ...rows.map((r) => r.n));
  $("#diet").innerHTML = `<h3>Where your ideas come from</h3><p>what you saved, what feeds a project, what you've thought about</p>`
    + rows.map((r) => `<div class="row"><span>${SRC_NAME[r.src]}</span><span class="bar">
      <i class="all" style="width:${(r.n / max) * 100}%"></i><i class="fed" style="width:${(r.fed / max) * 100}%"></i>
      <i class="spr" style="width:${(r.spr / max) * 100}%"></i></span><span class="num">${r.n} · ${r.fed} · ${r.spr}</span></div>`).join("")
    + `<div class="key"><span style="--c:var(--rule)">saved</span><span style="--c:var(--ink-2)">feeds a project</span><span style="--c:var(--moss)">thought about</span></div>`;
  $("#sources").innerHTML = rows.map((r) => `<button data-src="${r.src}" class="${off.has(r.src) ? "off" : ""}">${SRC_NAME[r.src]} ${r.n}</button>`).join("");
}
$("#sources").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  const s = b.dataset.src; off.has(s) ? off.delete(s) : off.add(s);
  b.classList.toggle("off"); buildWires();
});

// ---------------------------------------------------------------- panel
const panel = $("#panel"), pbody = $("#panel-body");
$("#panel .close").onclick = () => closePanel();
function closePanel() { panel.hidden = true; selected = null; setFocus(null); }
const media = (f) => fileSrc(PATHS.media + "/" + f);
const thumb = (f) => fileSrc(PATHS.media + "/t/" + f.replace(/\.\w+$/, ".jpg"));

const projectsOptions = () => nodes.filter((n) => n.type === "project" || n.type === "candidate" || n.type === "thread")
  .sort((a, b) => a.type.localeCompare(b.type) || a.title.localeCompare(b.title))
  .map((n) => `<option value="${esc(n.id)}">${n.type === "thread" ? "thread · " : n.type === "candidate" ? "candidate · " : ""}${esc(n.title)}</option>`).join("");

async function openSpark(id) {
  selected = id;
  setFocus(lineage(id));
  const s = await api("/api/sparks/" + encodeURIComponent(id));
  api("/api/sparks/" + encodeURIComponent(id), { method: "PATCH", body: { seen: true } });
  const img = s.local_media?.[0];
  const date = s.saved_at ? new Date(s.saved_at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "";
  pbody.innerHTML = `
    ${img ? `<img class="hero" src="${media(img)}" alt="">` : ""}
    <h2>${esc(s.title ?? s.url)}</h2>
    <div class="meta">${SRC_NAME[s.source]}${s.collection ? " · " + esc(s.collection) : ""}${s.author ? " · " + esc(s.author) : ""}${date ? " · " + date : ""}
      ${s.alive ? "" : "<br><b>gone at the source</b>: this copy is all that's left"}
      ${s.url ? `<br><a href="${esc(s.url)}" target="_blank" rel="noreferrer">open the original ↗</a>` : ""}</div>
    ${s.text ? `<p class="body">${esc(clip(s.text, 900))}</p>` : ""}
    ${s.summary || s.reading ? `<div class="claude"><small>Claude's reading${s.kind ? " · " + esc(s.kind) : ""}</small>${esc(s.summary ?? "")}${s.reading ? `<br>${esc(s.reading)}` : ""}${s.question ? `<div class="q">${esc(s.question)}</div>` : ""}</div>` : ""}
    <h4>what does this make you think?</h4>
    <textarea id="thought" placeholder="in your own words…"></textarea>
    <div class="row"><select id="towards"><option value="">towards… (optional)</option>${projectsOptions()}</select>
      <button class="act primary" id="keep">keep thought</button></div>
    <h4>tied to</h4>
    <ul class="ties">${s.links.map((l) => `<li><a data-node="${esc(l.dst)}">${esc(l.title)}</a><span>${l.rel} · ${l.by === "you" ? "you" : "claude " + Math.round((l.confidence ?? 0) * 100) + "%"}
      <button data-unlink="${esc(l.dst)}" data-rel="${l.rel}" title="untie">×</button></span></li>`).join("") || "<li><span>nothing yet: drop it on a project, or pick one below</span></li>"}</ul>
    <div class="row"><select id="tie">${projectsOptions()}</select><button class="act" id="tie-go">tie</button>
      <button class="act" id="compost" title="take it off the board">compost</button></div>`;
  panel.hidden = false;
  $("#keep").onclick = async () => {
    const text = $("#thought").value.trim(); if (!text) return;
    await api("/api/thoughts", { method: "POST", body: { text, sparks: [id], to: $("#towards").value || undefined } });
    await load(); openSpark(id);
  };
  $("#thought").onkeydown = (e) => { if (e.key === "Enter" && e.metaKey) $("#keep").click(); };
  $("#tie-go").onclick = async () => { await tie(id, $("#tie").value); openSpark(id); };
  $("#compost").onclick = async () => { await api("/api/sparks/" + encodeURIComponent(id), { method: "PATCH", body: { status: "compost" } }); closePanel(); load(); };
  bindTies(id);
}

async function openNode(id) {
  selected = id;
  setFocus(lineage(id));
  const n = await api("/api/nodes/" + encodeURIComponent(id));
  pbody.innerHTML = `
    <div class="meta">${n.type}${n.status ? " · " + esc(n.status) : ""}${n.origin && n.origin.startsWith("/") ? `<br>${esc(n.origin.replace(/^\/Users\/[^/]+/, "~"))}` : ""}${n.origin && n.origin.startsWith("http") ? `<br><a href="${esc(n.origin)}" target="_blank" rel="noreferrer">open in Notion ↗</a>` : ""}</div>
    <h2>${esc(n.title)}</h2>
    ${n.body ? `<p class="body">${esc(clip(n.body, 1200))}</p>` : ""}
    ${n.type === "candidate" ? `<div class="row"><button class="act primary" id="promote">this is a project now</button></div>` : ""}
    ${n.type === "person" ? personBlock(n) : peopleBlock(n, id)}
    <h4>${n.sparks.length} spark${n.sparks.length === 1 ? "" : "s"}</h4>
    <div class="grid">${n.sparks.map((s) => s.local_media?.[0]
      ? `<img loading="lazy" decoding="async" data-spark="${s.id}" src="${thumb(s.local_media[0])}" title="${esc(s.title ?? "")}">`
      : `<div data-spark="${s.id}">${esc(clip(s.title ?? "", 60))}</div>`).join("")}</div>
    <h4>tied to</h4>
    <ul class="ties">${n.nodes.map((l) => { const other = l.src === id ? l.dst : l.src;
      return `<li><a data-node="${esc(other)}">${esc(l.title)}</a><span>${l.rel}</span></li>`; }).join("") || "<li><span>nothing</span></li>"}</ul>`;
  panel.hidden = false;
  $("#promote")?.addEventListener("click", async () => { await api("/api/nodes/" + encodeURIComponent(id), { method: "PATCH", body: { type: "project" } }); await load(); openNode(id); });
  pbody.querySelectorAll("[data-spark]").forEach((el) => el.onclick = () => { openSpark(el.dataset.spark); centerOn(el.dataset.spark); });
  bindTies(id);
  invalidate();
}

// ---------------------------------------------------------------- people
const day = (iso) => iso ? new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" }) : "";
function personBlock(n) {
  const s = n.stats ?? {}, helps = n.nodes.filter((l) => l.src === n.id && l.rel === "helps"), nurt = n.nodes.filter((l) => l.src === n.id && l.rel === "nurturing");
  const li = (l) => `<li><a data-node="${esc(l.dst)}">${esc(l.title)}</a><span>${l.by === "you" ? "you" : "claude's guess"}</span>${l.note ? `<small>${esc(l.note)}</small>` : ""}</li>`;
  const bal = (a, b) => (a ?? 0) + (b ?? 0) ? `${a ?? 0} · ${b ?? 0}` : "–";
  return `
    <table class="stats">
      <tr><th>talking since</th><td>${day(s.first)}${s.last ? ` · last ${ago(s.days_since)}` : ""}</td></tr>
      <tr><th>messages (them · you)</th><td>${bal(s.theirs, s.yours)}</td></tr>
      <tr><th>who starts (them · you)</th><td>${bal(s.they_start, s.you_start)}</td></tr>
      <tr><th>links sent (them · you)</th><td>${bal(s.they_sent, s.you_sent)}</td></tr>
    </table>
    <h4>helps with</h4><ul class="ties people">${helps.map(li).join("") || "<li><span>nothing yet</span></li>"}</ul>
    <h4>you're bringing them along for</h4><ul class="ties people">${nurt.map(li).join("") || "<li><span>nothing yet</span></li>"}</ul>`;
}
function peopleBlock(n, id) {
  const ppl = n.nodes.filter((l) => l.type === "person" && l.dst === id && (l.rel === "helps" || l.rel === "nurturing"));
  if (!ppl.length) return "";
  return `<h4>people</h4><ul class="ties people">${ppl.map((l) => `<li><a data-node="${esc(l.src)}">${esc(byId.get(l.src)?.title ?? l.src)}</a><span>${l.rel === "helps" ? "helps" : "you're bringing them along"}</span>${l.note ? `<small>${esc(l.note)}</small>` : ""}</li>`).join("")}</ul>`;
}

function bindTies(id) {
  pbody.querySelectorAll("[data-node]").forEach((a) => a.onclick = () => { openNode(a.dataset.node); centerOn(a.dataset.node); });
  pbody.querySelectorAll("[data-unlink]").forEach((b) => b.onclick = async () => {
    await api("/api/links", { method: "DELETE", body: { src: id, dst: b.dataset.unlink, rel: b.dataset.rel } });
    await load(); openSpark(id);
  });
}

async function tie(sparkId, nodeId) {
  const n = byId.get(nodeId); if (!n) return;
  const rel = n.type === "thread" ? "teaches" : n.type === "thought" ? "sparked" : n.type === "candidate" ? "member" : "feeds";
  await api("/api/links", { method: "POST", body: { src: sparkId, dst: nodeId, rel } });
  await load();
}

// ---------------------------------------------------------------- view: pan, zoom, drag
function apply() {
  touched = true;
  const g = 32 * view.k * 4;
  board.style.setProperty("--grid", g + "px");
  board.style.setProperty("--gx", (view.x % g) + "px");
  board.style.setProperty("--gy", (view.y % g) + "px");
  invalidate();
}
function zoomAt(cx, cy, f) {
  const k = Math.max(0.04, Math.min(3, view.k * f));
  view.x = cx - (cx - view.x) * (k / view.k); view.y = cy - (cy - view.y) * (k / view.k); view.k = k; apply();
}
board.addEventListener("wheel", (e) => {
  e.preventDefault();
  if (e.ctrlKey || e.metaKey) zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.01));
  else { view.x -= e.deltaX; view.y -= e.deltaY; apply(); }
}, { passive: false });
// WebKit sends trackpad pinches as gesture events
let gScale = 1;
addEventListener("gesturestart", (e) => { e.preventDefault(); gScale = 1; });
addEventListener("gesturechange", (e) => { e.preventDefault(); zoomAt(e.clientX, e.clientY, e.scale / gScale); gScale = e.scale; });
addEventListener("gestureend", (e) => e.preventDefault());

function fitTo(ids, auto = false) {
  const pts = ids.map((i) => byId.get(i)).filter(Boolean);
  if (!pts.length) return;
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  const x0 = Math.min(...xs) - 200, x1 = Math.max(...xs) + 200, y0 = Math.min(...ys) - 200, y1 = Math.max(...ys) + 200;
  const Wv = W - (panel.hidden ? 0 : 400), Hv = H - 60;
  view.k = Math.max(0.04, Math.min(1.2, Math.min(Wv / (x1 - x0), Hv / (y1 - y0))));
  view.x = (Wv - (x0 + x1) * view.k) / 2; view.y = 60 + (Hv - (y0 + y1) * view.k) / 2; apply();
  if (auto) touched = false;
}
function centerOn(id) {
  const p = byId.get(id); if (!p) return;
  const Wv = W - (panel.hidden ? 0 : 400);
  view.k = Math.max(view.k, 0.6); view.x = Wv / 2 - p.x * view.k; view.y = H / 2 - p.y * view.k; apply();
}
const fitAll = (auto = false) => fitTo([...byId.keys()].filter((i) => !off.has(byId.get(i).s)), auto);
$("#fit").onclick = () => fitAll();

cv.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  const w = toWorld(e), obj = hitAt(w.x, w.y);
  drag = { sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y, obj, moved: false, dx: obj ? obj.x - w.x : 0, dy: obj ? obj.y - w.y : 0 };
  cv.setPointerCapture(e.pointerId);
});
cv.addEventListener("pointermove", (e) => {
  if (!drag) {
    const w = toWorld(e), s = hitNode(w.x, w.y) ? null : hitSpark(w.x, w.y);
    const over = s ?? hitNode(w.x, w.y);
    board.classList.toggle("over", !!over);
    cv.title = over ? (over.kind === "spark" ? (over.a ? "" : "gone from the source · ") + (over.ti ?? "") : over.title) : "";
    if (s !== hover) { hover = s; wantEcho(s); invalidate(); }
    return;
  }
  const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
  if (!drag.moved && Math.hypot(dx, dy) < 4) return;
  if (!drag.moved) { drag.moved = true; hover = null; wantEcho(null); }
  if (!drag.obj) { board.classList.add("panning"); view.x = drag.vx + dx; view.y = drag.vy + dy; apply(); return; }
  board.classList.add("moving");
  const w = toWorld(e);
  drag.obj.x = w.x + drag.dx; drag.obj.y = w.y + drag.dy;
  if (drag.obj.kind === "spark") { const n = hitNode(w.x, w.y); if (n !== dropTarget) dropTarget = n; }
  buildWires(); invalidate();
});
cv.addEventListener("pointerup", async () => {
  if (!drag) return;
  const d = drag; drag = null;
  board.classList.remove("panning", "moving");
  if (!d.moved) {
    if (d.obj?.kind === "spark") openSpark(d.obj.id);
    else if (d.obj) openNode(d.obj.id);
    else if (!panel.hidden) closePanel();
    return;
  }
  if (!d.obj) return;
  if (dropTarget) { const n = dropTarget; dropTarget = null; await tie(d.obj.id, n.id); if (selected === d.obj.id) openSpark(d.obj.id); return; }
  await api(`/api/${d.obj.kind === "spark" ? "sparks" : "nodes"}/${encodeURIComponent(d.obj.id)}`, { method: "PATCH", body: { x: d.obj.x, y: d.obj.y } });
  buildGrid(); buildWires(); invalidate();
});
cv.addEventListener("pointerleave", () => { if (hover && !drag) { hover = null; wantEcho(null); invalidate(); } });

// double-click empty paper: jot a thought there
const jot = $("#jot");
cv.addEventListener("dblclick", (e) => {
  const w = toWorld(e);
  if (hitAt(w.x, w.y)) return;
  jot.hidden = false; jot.style.left = e.clientX + "px"; jot.style.top = e.clientY + "px";
  jot.dataset.x = w.x; jot.dataset.y = w.y;
  $("textarea", jot).value = ""; $("textarea", jot).focus();
});
jot.addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("textarea", jot).value.trim(); jot.hidden = true; if (!text) return;
  const n = await api("/api/thoughts", { method: "POST", body: { text } });
  await api("/api/nodes/" + encodeURIComponent(n.id), { method: "PATCH", body: { x: +jot.dataset.x, y: +jot.dataset.y } });
  load();
});
$("textarea", jot).addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.metaKey) jot.requestSubmit();
  if (e.key === "Escape") jot.hidden = true;
});

addEventListener("keydown", (e) => {
  if (e.target.closest("input, textarea, select")) { if (e.key === "Escape") e.target.blur(); return; }
  if (e.key === "/" || (e.key === "f" && e.metaKey)) { e.preventDefault(); $("#q").focus(); }
  if (e.key === "0") fitAll();
  if (e.key === "Escape") closePanel();
  if (e.key === "p") { perf = !perf; if (!perf) tally(); invalidate(); }   // frame timing in the title bar
});

// live: the app tells us when anything writes to the map (sorting passes, MCP, Boita)
listen("brain:changed", (e) => {
  if (e.payload <= lastEvent) return;
  lastEvent = e.payload;
  if (!drag && document.activeElement?.tagName !== "TEXTAREA") load();
});
listen("atlas:ready", (e) => loadAtlas(e.payload));

// ---------------------------------------------------------------- utils
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function clip(s, n) { s = String(s ?? ""); return s.length > n ? s.slice(0, n - 1) + "…" : s; }
function hash(s) { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0; return Math.abs(h); }

// ---------------------------------------------------------------- start
PATHS = await invoke("paths");
resize();
await Promise.all([load(), invoke("atlas").then(loadAtlas)]);
fitAll(true);

// for measuring (BRAIN_DRIVE scripts reach the board through this)
window.brain = { view, invalidate, zoomAt, apply, fitAll, load,
  stats: () => ({ lastDraw, sharp: sharpLayer.size, sharpError, pending: sharpPending.size, sharpOn, owners: layerOwner.filter(Boolean).length, atlas: !!atlas, sparks: sparks.length, nodes: nodes.length }),
  out: (o) => invoke("drive_out", { text: JSON.stringify(o, null, 1) }),
  // for recording: hover a save by id (its echoes light up), and centre the view on a point
  hoverSpark: (id) => { hover = id ? byId.get(id) : null; wantEcho(hover); invalidate(); return !!hover; },
  echoes: () => echoes.map((e) => ({ id: e.s.id, ti: e.s.ti, s: e.s.s, sim: +e.sim.toFixed(3) })),
  lookAt: (x, y, k) => { view.k = k; view.x = innerWidth / 2 - x * k; view.y = innerHeight / 2 - y * k; apply(); },
  byId: (id) => byId.get(id),
  openNode: (id) => openNode(id), openSpark: (id) => openSpark(id), closePanel: () => closePanel(),
  focusNode: (id) => { selected = id; setFocus(id ? lineage(id) : null); invalidate(); },
  nodes: () => nodes.map((n) => ({ id: n.id, x: n.x, y: n.y, title: n.title })) };
