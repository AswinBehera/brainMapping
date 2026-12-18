// brainMapping whiteboard. Plain JS, no build.
//
// Layout is "gravity", computed from the links, not stored, unless you drag:
//  - nodes (projects, threads, thoughts, candidates) settle with a small force pass
//  - a spark tied to one node grows around it in a sunflower spiral
//  - a spark tied to several sits between them, pulled by each tie's weight
//  - untied sparks wait in piles by where you saved them (your own board/space names)

const $ = (s, el = document) => el.querySelector(s);
const board = $("#board"), world = $("#world"), layer = $("#layer"), wires = $("#wires");
const SRC = { x: "X", youtube: "YT", pinterest: "PIN", arc: "ARC", obsidian: "OBS", instagram: "IG", notion: "NOT", manual: "ME" };
const SRC_NAME = { x: "X", youtube: "YouTube", pinterest: "Pinterest", arc: "Arc", obsidian: "Obsidian", instagram: "Instagram", notion: "Notion", manual: "you" };

let G = { nodes: [], sparks: [], links: [] };
const byId = new Map();
const els = new Map();
const pos = new Map();       // id -> {x,y}
const offSources = new Set();
let view = { x: 0, y: 0, k: 0.35 };
let selected = null;

const api = (path, opts = {}) => fetch(path, { headers: { "content-type": "application/json" }, ...opts,
  body: opts.body ? JSON.stringify(opts.body) : undefined }).then((r) => r.json());

// ---------------------------------------------------------------- load
async function load() {
  G = await api("/api/graph");
  byId.clear();
  for (const n of G.nodes) byId.set(n.id, { ...n, kind: "node" });
  for (const s of G.sparks) byId.set(s.id, { ...s, kind: "spark" });
  layout();
  render();
  diet();
}

// ---------------------------------------------------------------- layout
const PHI = Math.PI * (3 - Math.sqrt(5));
const CARD = 74;
const nodeR = (n, count) => { const inner = n.type === "project" ? 100 : 70; return count ? Math.max(n.type === "project" ? 150 : 0, CARD * 0.62 * Math.sqrt(count + (inner / (CARD * 0.62)) ** 2) + CARD * 0.6) : (n.type === "thought" ? 120 : n.type === "project" ? 150 : 90); };

function layout() {
  pos.clear();
  const nodes = G.nodes;
  const sparkTies = new Map();  // spark -> [{node, w}]
  const nodeCount = new Map(nodes.map((n) => [n.id, 0]));
  const nn = [];
  for (const l of G.links) {
    const s = byId.get(l.src), d = byId.get(l.dst);
    if (!s || !d) continue;
    if (s.kind === "spark" && d.kind === "node") {
      const w = l.by === "you" ? 1 : (l.confidence ?? 0.5);
      (sparkTies.get(l.src) ?? sparkTies.set(l.src, []).get(l.src)).push({ node: l.dst, w });
    } else if (s.kind === "node" && d.kind === "node") nn.push([l.src, l.dst, 1]);
  }
  // a spark's home is its strongest tie (projects win ties over threads); the rest only pull
  const TYPE_W = { project: 1.2, candidate: 1.1, thought: 1.05, thread: 1 };
  const home = new Map();
  const pair = new Map();
  for (const [sid, ties] of sparkTies) {
    ties.sort((a, b) => b.w * (TYPE_W[byId.get(b.node)?.type] ?? 1) - a.w * (TYPE_W[byId.get(a.node)?.type] ?? 1));
    home.set(sid, ties[0].node);
    nodeCount.set(ties[0].node, (nodeCount.get(ties[0].node) ?? 0) + 1);
    for (let i = 0; i < ties.length; i++) for (let j = i + 1; j < ties.length; j++) {
      const k = [ties[i].node, ties[j].node].sort().join("|");
      pair.set(k, (pair.get(k) ?? 0) + 0.15);
    }
  }
  for (const [k, w] of pair) { const [a, b] = k.split("|"); nn.push([a, b, Math.min(w, 2)]); }

  // seed: projects on an outer ring, threads inside, others scattered between
  const P = nodes.map((n, i) => {
    const ring = n.type === "project" ? 1800 : n.type === "thread" ? 900 : 1300;
    const a = i * 2.399;
    return { id: n.id, x: n.x ?? Math.cos(a) * ring, y: n.y ?? Math.sin(a) * ring, fixed: n.x != null,
      r: nodeR(n, nodeCount.get(n.id) ?? 0), vx: 0, vy: 0 };
  });
  const ix = new Map(P.map((p, i) => [p.id, i]));
  for (let it = 0, T = 1; it < 500; it++, T *= 0.992) {
    for (let i = 0; i < P.length; i++) for (let j = i + 1; j < P.length; j++) {
      const a = P[i], b = P[j];
      let dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1;
      const min = a.r + b.r + 40;
      const f = d < min ? (min - d) * 0.5 : 4e5 / (d * d);
      dx /= d; dy /= d;
      a.vx -= dx * f; a.vy -= dy * f; b.vx += dx * f; b.vy += dy * f;
    }
    for (const [s, t, w] of nn) {
      const a = P[ix.get(s)], b = P[ix.get(t)];
      if (!a || !b) continue;
      const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1;
      const rest = a.r + b.r + 80;
      const f = (d - rest) * 0.02 * w;
      a.vx += (dx / d) * f; a.vy += (dy / d) * f; b.vx -= (dx / d) * f; b.vy -= (dy / d) * f;
    }
    for (const p of P) {
      p.vx -= p.x * 0.0015; p.vy -= p.y * 0.0015;  // gentle pull to centre
      if (!p.fixed) { p.x += Math.max(-60, Math.min(60, p.vx * 0.1 * T)); p.y += Math.max(-60, Math.min(60, p.vy * 0.1 * T)); }
      p.vx *= 0.5; p.vy *= 0.5;
    }
  }
  // settle: nothing cooled, just push overlapping clusters apart until none overlap
  for (let it = 0; it < 400; it++) {
    let moved = 0;
    for (let i = 0; i < P.length; i++) for (let j = i + 1; j < P.length; j++) {
      const a = P[i], b = P[j];
      let dx = b.x - a.x, dy = b.y - a.y; const d = Math.hypot(dx, dy) || 0.01;
      const min = a.r + b.r + 30;
      if (d >= min) continue;
      const push = (min - d) / 2; dx /= d; dy /= d; moved++;
      if (!a.fixed) { a.x -= dx * push; a.y -= dy * push; }
      if (!b.fixed) { b.x += dx * push; b.y += dy * push; }
    }
    if (!moved) break;
  }
  for (const p of P) pos.set(p.id, { x: p.x, y: p.y, r: p.r });

  // sparks grow around their home node in a sunflower; the ones also tied elsewhere
  // take the slots facing those other ties, so you can see the pull
  const byHome = new Map();
  for (const [sid, h] of home) (byHome.get(h) ?? byHome.set(h, []).get(h)).push(sid);
  for (const [h, ids] of byHome) {
    const c = pos.get(h); if (!c) continue;
    const inner = byId.get(h).type === "project" ? 100 : 70;
    const k0 = (inner / (CARD * 0.62)) ** 2;
    const slots = ids.map((_, i) => { const k = i + k0, r = CARD * 0.62 * Math.sqrt(k); return { x: c.x + Math.cos(k * PHI) * r, y: c.y + Math.sin(k * PHI) * r, free: true }; });
    const outer = CARD * 0.62 * Math.sqrt(ids.length + k0);
    const want = ids.map((id) => {
      const rest = sparkTies.get(id).slice(1).map((t) => ({ p: pos.get(t.node), w: t.w })).filter((t) => t.p);
      const sprouted = byId.get(id).status === "sprouted";
      if (!rest.length) return { id, x: c.x, y: c.y, pri: sprouted ? 2 : 0 };
      let dx = 0, dy = 0;
      for (const t of rest) { const d = Math.hypot(t.p.x - c.x, t.p.y - c.y) || 1; dx += (t.p.x - c.x) / d * t.w; dy += (t.p.y - c.y) / d * t.w; }
      const d = Math.hypot(dx, dy) || 1;
      return { id, x: c.x + dx / d * outer, y: c.y + dy / d * outer, pri: 1 + (sprouted ? 2 : 0) };
    }).sort((a, b) => b.pri - a.pri);
    for (const w of want) {
      let best = null, bd = Infinity;
      for (const s of slots) if (s.free) { const d = (s.x - w.x) ** 2 + (s.y - w.y) ** 2; if (d < bd) { bd = d; best = s; } }
      best.free = false; pos.set(w.id, { x: best.x, y: best.y });
    }
  }

  // untied sparks: piles by collection, laid out in a band below the map
  let minY = Infinity, maxY = -Infinity, minX = Infinity, maxX = -Infinity;
  for (const p of pos.values()) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y); }
  if (!isFinite(minX)) { minX = maxX = minY = maxY = 0; }
  const loose = G.sparks.filter((s) => !sparkTies.has(s.id));
  const piles = new Map();
  for (const s of loose) {
    const key = `${s.source}::${s.collection ?? SRC_NAME[s.source]}`;
    (piles.get(key) ?? piles.set(key, []).get(key)).push(s);
  }
  const pileList = [...piles.entries()].sort((a, b) => b[1].length - a[1].length);
  G.piles = [];
  let px = minX, py = maxY + 700, rowH = 0;
  const width = Math.max(4000, maxX - minX);
  G.drift = { x: minX, y: maxY + 420 };
  for (const [key, list] of pileList) {
    const R = CARD * 0.66 * Math.sqrt(list.length) + 40;
    if (px + 2 * R > minX + width && px > minX) { px = minX; py += rowH + 140; rowH = 0; }
    const cx = px + R, cy = py + R;
    list.forEach((s, i) => {
      const r = CARD * 0.66 * Math.sqrt(i + 0.5), a = i * 2.39996;
      if (s.x != null) pos.set(s.id, { x: s.x, y: s.y }); else pos.set(s.id, { x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
    });
    G.piles.push({ key, label: key.split("::")[1], source: key.split("::")[0], n: list.length, x: cx, y: cy - R - 36,
      ids: list.map((s) => s.id) });
    px += 2 * R + 120; rowH = Math.max(rowH, 2 * R);
  }
  // sparks you placed by hand keep their place
  for (const s of G.sparks) if (s.x != null) pos.set(s.id, { x: s.x, y: s.y });
}

// ---------------------------------------------------------------- render
const DAY = 864e5;
function age(s) {
  // how long it has sat without you thinking about it: 0 (fresh) … 1 (a year or more)
  if (s.status === "sprouted") return 0;
  const t = Date.parse(s.seen_at ?? s.saved_at ?? "") || Date.now();
  return Math.max(0, Math.min(1, (Date.now() - t) / (365 * DAY)));
}

function render() {
  layer.textContent = ""; els.clear();
  const frag = document.createDocumentFragment();

  const reg = document.createElement("div");
  reg.className = "region"; reg.textContent = "the drift · saved, not yet tied to anything";
  reg.style.left = G.drift.x + "px"; reg.style.top = G.drift.y + "px";
  frag.append(reg);

  for (const p of G.piles) {
    const el = document.createElement("div");
    el.className = "pile"; el.dataset.source = p.source;
    el.innerHTML = `<b>${esc(p.label)}</b> · ${p.n}`;
    el.style.left = p.x + "px"; el.style.top = p.y + "px";
    p.el = el; frag.append(el);
  }

  for (const s of G.sparks) {
    const p = pos.get(s.id); if (!p) continue;
    const el = document.createElement("div");
    el.className = `spark ${s.status}${s.alive ? "" : " ghost"}`;
    el.dataset.id = s.id;
    el.style.left = p.x + "px"; el.style.top = p.y + "px";
    el.style.setProperty("--age", age(s).toFixed(2));
    const img = s.local_media?.[0];
    el.innerHTML = (img ? `<img loading="lazy" decoding="async" src="/media/t/${img.replace(/\.\w+$/, ".jpg")}" alt="">` : `<div class="slip">${esc(s.title ?? s.url ?? "")}</div>`)
      + `<span class="src">${SRC[s.source] ?? s.source}</span>`;
    el.title = (s.alive ? "" : "gone from the source · ") + (s.title ?? "");
    els.set(s.id, el); frag.append(el);
  }

  for (const n of G.nodes) {
    const p = pos.get(n.id); if (!p) continue;
    const el = document.createElement("div");
    el.className = `node ${n.type}`; el.dataset.id = n.id;
    el.style.left = p.x + "px"; el.style.top = p.y + "px";
    if (n.type === "thought") el.style.setProperty("--tilt", ((hash(n.id) % 5) - 2) * 0.6 + "deg");
    const count = G.links.filter((l) => l.dst === n.id && byId.get(l.src)?.kind === "spark").length;
    el.innerHTML = `<span class="t">${esc(n.type === "thought" ? clip(n.title, 90) : n.title)}</span>`
      + (count ? `<span class="s">${count} spark${count > 1 ? "s" : ""}${n.status ? " · " + esc(n.status) : ""}</span>` : n.status ? `<span class="s">${esc(n.status)}</span>` : "");
    els.set(n.id, el); frag.append(el);
  }
  layer.append(frag);
  drawWires();
  applyFilters();
  tally();
}

function drawWires(lit = null) {
  let d = "";
  const parts = { nn: [], you: [], claude: [], lit: [] };
  for (const l of G.links) {
    const a = pos.get(l.src), b = pos.get(l.dst);
    if (!a || !b) continue;
    const isNN = byId.get(l.src)?.kind === "node";
    const on = lit && (lit.has(l.src) && lit.has(l.dst));
    // spark→node wires are only drawn when lit, or when the spark sits away from its node
    if (!isNN && !on && Math.hypot(a.x - b.x, a.y - b.y) < 900) continue;
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2 - Math.abs(a.x - b.x) * 0.08;
    const path = `M${a.x.toFixed(0)},${a.y.toFixed(0)} Q${mx.toFixed(0)},${my.toFixed(0)} ${b.x.toFixed(0)},${b.y.toFixed(0)}`;
    (on ? parts.lit : isNN ? parts.nn : l.by === "you" ? parts.you : parts.claude).push(path);
  }
  wires.innerHTML = Object.entries(parts).map(([k, ps]) => ps.length ? `<path class="${k === "lit" ? "lit" : k === "nn" ? "nn" : k}" d="${ps.join(" ")}"/>` : "").join("");
}

// ---------------------------------------------------------------- filters, focus, search
function applyFilters() {
  for (const s of G.sparks) els.get(s.id)?.style.setProperty("display", offSources.has(s.source) ? "none" : "");
  for (const p of G.piles) p.el.style.display = offSources.has(p.source) ? "none" : "";
}

function focusOn(ids) {
  layer.classList.toggle("focus", !!ids);
  for (const el of layer.querySelectorAll(".on")) el.classList.remove("on");
  if (!ids) { drawWires(); return; }
  for (const id of ids) els.get(id)?.classList.add("on");
  for (const p of G.piles) if (p.ids.some((i) => ids.has(i))) p.el.classList.add("on");
  drawWires(ids);
}

/** Lineage: the thing, everything tied to it directly, and the ideas those lead to
 *  (node-to-node ties only on the second step, so a thread doesn't light up all its sparks). */
function lineage(id) {
  const out = new Set([id]);
  const first = new Set();
  for (const l of G.links) {
    if (l.src === id) first.add(l.dst);
    if (l.dst === id) first.add(l.src);
  }
  for (const n of first) out.add(n);
  for (const l of G.links) {
    const sk = byId.get(l.src)?.kind, dk = byId.get(l.dst)?.kind;
    if (sk !== "node" || dk !== "node") continue;
    if (first.has(l.src) && byId.get(l.src)?.kind === "node") out.add(l.dst);
    if (first.has(l.dst) && byId.get(l.dst)?.kind === "node") out.add(l.src);
  }
  return out;
}

let searchT;
$("#q").addEventListener("input", (e) => {
  clearTimeout(searchT);
  const q = e.target.value.trim();
  searchT = setTimeout(async () => {
    if (!q) return focusOn(null);
    const hits = await api("/api/search?q=" + encodeURIComponent(q));
    const ids = new Set(hits.map((h) => h.id));
    for (const n of G.nodes) if (n.title.toLowerCase().includes(q.toLowerCase())) ids.add(n.id);
    focusOn(ids);
    if (ids.size) fitTo([...ids]);
  }, 180);
});

// ---------------------------------------------------------------- tally + diet label
function tally() {
  const n = G.sparks.length, sprouted = G.sparks.filter((s) => s.status === "sprouted").length;
  const ghosts = G.sparks.filter((s) => !s.alive).length;
  $("#tally").textContent = `${n} sparks · ${n - sprouted} never thought about${ghosts ? ` · ${ghosts} gone at source` : ""}`;
}

function diet() {
  const tied = new Set(G.links.filter((l) => byId.get(l.dst)?.type === "project" || byId.get(l.dst)?.type === "candidate").map((l) => l.src));
  const rows = Object.keys(SRC).map((src) => {
    const list = G.sparks.filter((s) => s.source === src);
    return { src, n: list.length, fed: list.filter((s) => tied.has(s.id)).length, spr: list.filter((s) => s.status === "sprouted").length };
  }).filter((r) => r.n).sort((a, b) => b.n - a.n);
  const max = Math.max(...rows.map((r) => r.n));
  $("#diet").innerHTML = `<h3>Where your ideas come from</h3><p>what you saved, what feeds a project, what you've thought about</p>`
    + rows.map((r) => `<div class="row"><span>${SRC_NAME[r.src]}</span><span class="bar">
      <i class="all" style="width:${(r.n / max) * 100}%"></i><i class="fed" style="width:${(r.fed / max) * 100}%"></i>
      <i class="spr" style="width:${(r.spr / max) * 100}%"></i></span><span class="num">${r.n} · ${r.fed} · ${r.spr}</span></div>`).join("")
    + `<div class="key"><span style="--c:var(--rule)">saved</span><span style="--c:var(--ink-2)">feeds a project</span><span style="--c:var(--moss)">thought about</span></div>`;

  $("#sources").innerHTML = rows.map((r) => `<button data-src="${r.src}" class="${offSources.has(r.src) ? "off" : ""}">${SRC_NAME[r.src]} ${r.n}</button>`).join("");
}
$("#sources").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  const s = b.dataset.src; offSources.has(s) ? offSources.delete(s) : offSources.add(s);
  b.classList.toggle("off"); applyFilters();
});

// ---------------------------------------------------------------- panel
const panel = $("#panel"), pbody = $("#panel-body");
$("#panel .close").onclick = () => closePanel();
function closePanel() { panel.hidden = true; selected = null; focusOn(null); }

const projectsOptions = () => G.nodes.filter((n) => n.type === "project" || n.type === "candidate" || n.type === "thread")
  .sort((a, b) => a.type.localeCompare(b.type) || a.title.localeCompare(b.title))
  .map((n) => `<option value="${esc(n.id)}">${n.type === "thread" ? "thread · " : n.type === "candidate" ? "candidate · " : ""}${esc(n.title)}</option>`).join("");

async function openSpark(id) {
  selected = id;
  const s = await api("/api/sparks/" + id);
  api("/api/sparks/" + id, { method: "PATCH", body: { seen: true } });
  const img = s.local_media?.[0];
  const date = s.saved_at ? new Date(s.saved_at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "";
  pbody.innerHTML = `
    ${img ? `<img class="hero" src="/media/${img}" alt="">` : ""}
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
  focusOn(lineage(id));
  $("#keep").onclick = async () => {
    const text = $("#thought").value.trim(); if (!text) return;
    await api("/api/thoughts", { method: "POST", body: { text, sparks: [id], to: $("#towards").value || undefined } });
    await load(); openSpark(id);
  };
  $("#thought").onkeydown = (e) => { if (e.key === "Enter" && e.metaKey) $("#keep").click(); };
  $("#tie-go").onclick = async () => { await tie(id, $("#tie").value); openSpark(id); };
  $("#compost").onclick = async () => { await api("/api/sparks/" + id, { method: "PATCH", body: { status: "compost" } }); closePanel(); load(); };
  bindTies(id);
}

async function openNode(id) {
  selected = id;
  const n = await api("/api/nodes/" + encodeURIComponent(id));
  pbody.innerHTML = `
    <div class="meta">${n.type}${n.status ? " · " + esc(n.status) : ""}${n.origin && n.origin.startsWith("/") ? `<br>${esc(n.origin.replace(/^\/Users\/[^/]+/, "~"))}` : ""}${n.origin && n.origin.startsWith("http") ? `<br><a href="${esc(n.origin)}" target="_blank" rel="noreferrer">open in Notion ↗</a>` : ""}</div>
    <h2>${esc(n.title)}</h2>
    ${n.body ? `<p class="body">${esc(clip(n.body, 1200))}</p>` : ""}
    ${n.type === "candidate" ? `<div class="row"><button class="act primary" id="promote">this is a project now</button></div>` : ""}
    <h4>${n.sparks.length} spark${n.sparks.length === 1 ? "" : "s"}</h4>
    <div class="grid">${n.sparks.map((s) => s.local_media?.[0]
      ? `<img data-spark="${s.id}" src="/media/t/${s.local_media[0].replace(/\.\w+$/, ".jpg")}" title="${esc(s.title ?? "")}">`
      : `<div data-spark="${s.id}">${esc(clip(s.title ?? "", 60))}</div>`).join("")}</div>
    <h4>tied to</h4>
    <ul class="ties">${n.nodes.map((l) => { const other = l.src === id ? l.dst : l.src;
      return `<li><a data-node="${esc(other)}">${esc(l.title)}</a><span>${l.rel}</span></li>`; }).join("") || "<li><span>nothing</span></li>"}</ul>`;
  panel.hidden = false;
  focusOn(lineage(id));
  $("#promote")?.addEventListener("click", async () => { await api("/api/nodes/" + encodeURIComponent(id), { method: "PATCH", body: { type: "project" } }); await load(); openNode(id); });
  pbody.querySelectorAll("[data-spark]").forEach((el) => el.onclick = () => { openSpark(el.dataset.spark); centerOn(el.dataset.spark); });
  bindTies(id);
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
  world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.k})`;
  const g = 32 * view.k * 4;
  board.style.setProperty("--grid", g + "px");
  board.style.setProperty("--gx", view.x % g + "px");
  board.style.setProperty("--gy", view.y % g + "px");
  board.classList.toggle("far", view.k < 0.22);
  // node labels grow as you zoom out, so the map stays legible from far away
  layer.style.setProperty("--ns", Math.min(2.4, Math.max(1, 0.3 / view.k)).toFixed(3));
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

function fitTo(ids) {
  const pts = ids.map((i) => pos.get(i)).filter(Boolean);
  if (!pts.length) return;
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  const x0 = Math.min(...xs) - 200, x1 = Math.max(...xs) + 200, y0 = Math.min(...ys) - 200, y1 = Math.max(...ys) + 200;
  const W = innerWidth - (panel.hidden ? 0 : 400), H = innerHeight - 60;
  view.k = Math.max(0.04, Math.min(1.2, Math.min(W / (x1 - x0), H / (y1 - y0))));
  view.x = (W - (x0 + x1) * view.k) / 2; view.y = 60 + (H - (y0 + y1) * view.k) / 2; apply();
}
function centerOn(id) {
  const p = pos.get(id); if (!p) return;
  const W = innerWidth - (panel.hidden ? 0 : 400);
  view.k = Math.max(view.k, 0.6); view.x = W / 2 - p.x * view.k; view.y = innerHeight / 2 - p.y * view.k; apply();
}
$("#fit").onclick = () => fitTo([...pos.keys()]);

let drag = null;
board.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || e.target.closest("#panel, #bar, #diet, #jot")) return;
  const target = e.target.closest(".spark, .node");
  drag = { sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y, el: target, moved: false };
  if (target) { const p = pos.get(target.dataset.id); drag.px = p.x; drag.py = p.y; }
  board.setPointerCapture(e.pointerId);
});
board.addEventListener("pointermove", (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
  if (!drag.moved && Math.hypot(dx, dy) < 4) return;
  drag.moved = true;
  if (!drag.el) { board.classList.add("panning"); view.x = drag.vx + dx; view.y = drag.vy + dy; apply(); return; }
  drag.el.classList.add("dragging");
  const x = drag.px + dx / view.k, y = drag.py + dy / view.k;
  drag.el.style.left = x + "px"; drag.el.style.top = y + "px";
  pos.set(drag.el.dataset.id, { ...pos.get(drag.el.dataset.id), x, y });
  // dropping a spark onto a node ties it
  if (drag.el.classList.contains("spark")) {
    drag.el.style.pointerEvents = "none";
    const under = document.elementFromPoint(e.clientX, e.clientY)?.closest(".node");
    drag.el.style.pointerEvents = "";
    if (drag.over !== under) { drag.over?.classList.remove("drop-target"); under?.classList.add("drop-target"); drag.over = under; }
  }
});
board.addEventListener("pointerup", async (e) => {
  if (!drag) return;
  const d = drag; drag = null;
  board.classList.remove("panning");
  if (!d.moved) {
    if (d.el?.classList.contains("spark")) openSpark(d.el.dataset.id);
    else if (d.el) openNode(d.el.dataset.id);
    else if (!panel.hidden) closePanel();
    return;
  }
  if (!d.el) return;
  d.el.classList.remove("dragging");
  const id = d.el.dataset.id, p = pos.get(id);
  if (d.over) {
    d.over.classList.remove("drop-target");
    await tie(id, d.over.dataset.id);
    return;
  }
  const kind = d.el.classList.contains("spark") ? "sparks" : "nodes";
  await api(`/api/${kind}/${encodeURIComponent(id)}`, { method: "PATCH", body: { x: p.x, y: p.y } });
  byId.get(id).x = p.x; byId.get(id).y = p.y;
  const g = (kind === "sparks" ? G.sparks : G.nodes).find((s) => s.id === id); g.x = p.x; g.y = p.y;
  drawWires(selected ? lineage(selected) : null);
});

// double-click empty paper: jot a thought there
const jot = $("#jot");
board.addEventListener("dblclick", (e) => {
  if (e.target.closest(".spark, .node, #panel, #bar, #diet")) return;
  jot.hidden = false; jot.style.left = e.clientX + "px"; jot.style.top = e.clientY + "px";
  jot.dataset.x = (e.clientX - view.x) / view.k; jot.dataset.y = (e.clientY - view.y) / view.k;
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
  if (e.target.closest("input, textarea")) { if (e.key === "Escape") e.target.blur(); return; }
  if (e.key === "/") { e.preventDefault(); $("#q").focus(); }
  if (e.key === "0") fitTo([...pos.keys()]);
  if (e.key === "Escape") closePanel();
});

// live: pick up changes from Claude's sorting passes or Boita
let last = 0;
setInterval(async () => {
  const ev = await api("/api/events?since=" + last).catch(() => []);
  if (!ev.length) return;
  last = ev.at(-1).id;
  if (!drag && document.activeElement?.tagName !== "TEXTAREA") load();
}, 5000);

// ---------------------------------------------------------------- utils
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function clip(s, n) { s = String(s ?? ""); return s.length > n ? s.slice(0, n - 1) + "…" : s; }
function hash(s) { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0; return Math.abs(h); }

await load();
last = G.lastEvent ?? 0;
apply();
fitTo([...pos.keys()]);
