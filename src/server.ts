// The whiteboard + the API Boita talks to. Local only: binds 127.0.0.1.
//
//   node src/server.ts            → http://127.0.0.1:7461
//
// API (JSON). See API.md for the full contract.
//   GET    /api/graph                      everything the board draws
//   GET    /api/sparks?status=&source=&node=&q=&limit=
//   GET    /api/sparks/:id                 one spark with its links
//   POST   /api/sparks                     add a spark (from Boita, a share sheet, anything)
//   PATCH  /api/sparks/:id                 { status, x, y, seen }
//   GET    /api/nodes?type=                projects, threads, thoughts, candidates
//   GET    /api/nodes/:id                  a node with the sparks and nodes tied to it
//   POST   /api/nodes                      { type, title, body }
//   PATCH  /api/nodes/:id                  { title, body, type, status, x, y }
//   POST   /api/thoughts                   { text, sparks: [id], to?: nodeId }  → a thought, sparks sprout
//   POST   /api/links                      { src, dst, rel }   (drawn by you)
//   DELETE /api/links                      { src, dst, rel? }
//   GET    /api/search?q=
//   GET    /api/events?since=<id>          change feed (Boita polls this)
//   GET    /api/shores                     the shore cards, read into the graph when they change
//   GET    /api/analysis[?format=text&project=]   nearest shore, bottlenecks, the one rope, pressure, drift, loops, merges

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, extname, normalize } from "node:path";
import { open, upsertSpark, upsertNode, link, unlink, log, now, parseRow, MEDIA, ROOT,
  type SparkIn, type NodeType, type Rel } from "./db.ts";
import { analyse, importShores, readCards, render, SHORE_TYPES } from "./shores.ts";

const PORT = Number(process.env.BRAIN_PORT ?? 7461);
const UI = join(ROOT, "src/ui");
const d = open();

const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
  ".jpg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml", ".json": "application/json" };

const LIGHT = `id, source, url, title, author, collection, saved_at, kind, summary, status, alive, local_media, tags, x, y, seen_at`;

function send(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": "http://127.0.0.1" });
  res.end(JSON.stringify(body));
}

async function body(req: IncomingMessage): Promise<Record<string, any>> {
  let s = "";
  for await (const c of req) s += c;
  return s ? JSON.parse(s) : {};
}

function sparkFull(id: string) {
  const r = d.prepare("SELECT * FROM sparks WHERE id=?").get(id) as Record<string, unknown> | undefined;
  if (!r) return null;
  const links = d.prepare(`SELECT l.*, n.title, n.type FROM links l JOIN nodes n ON n.id = l.dst WHERE l.src=?`).all(id);
  return { ...parseRow(r), links };
}

function nodeFull(id: string) {
  const n = d.prepare("SELECT * FROM nodes WHERE id=?").get(id);
  if (!n) return null;
  const sparks = d.prepare(`SELECT ${LIGHT.split(", ").map((c) => "s." + c).join(", ")}, l.rel, l.by, l.confidence, l.note
    FROM links l JOIN sparks s ON s.id=l.src WHERE l.dst=? ORDER BY l.by DESC, l.confidence DESC`).all(id).map((r) => parseRow(r as Record<string, unknown>));
  const out = d.prepare(`SELECT l.*, n.title, n.type FROM links l JOIN nodes n ON n.id=l.dst WHERE l.src=?`).all(id);
  const inn = d.prepare(`SELECT l.*, n.title, n.type FROM links l JOIN nodes n ON n.id=l.src WHERE l.dst=?`).all(id);
  return { ...n, sparks, nodes: [...out, ...inn] };
}

type Route = (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray, q: URLSearchParams) => unknown;
// Shore nodes (shore, owed, who) and their links stay off the board's drawing unless asked for (?shores).
const NO_SHORES = `type NOT IN (${SHORE_TYPES.map((t) => `'${t}'`).join(",")})`;
const routes: [string, RegExp, Route][] = [
  ["GET", /^\/api\/graph$/, (_q, _r, _m, q) => ({
    nodes: d.prepare(`SELECT * FROM nodes ${q.has("shores") ? "" : "WHERE " + NO_SHORES}`).all(),
    sparks: d.prepare(`SELECT ${LIGHT} FROM sparks WHERE status!='compost'`).all().map((r) => parseRow(r as Record<string, unknown>)),
    links: d.prepare(`SELECT src, dst, rel, by, confidence FROM links ${q.has("shores") ? "" : "WHERE rel NOT IN ('aims','owes','waits-on')"}`).all(),
    lastEvent: (d.prepare("SELECT max(id) m FROM events").get() as { m: number }).m,
  })],
  // Shores and the analysis over them (src/shores.ts). The cards in data/shores are the truth; reading re-imports them when they change.
  ["GET", /^\/api\/shores$/, () => ({ ...importShores(), cards: readCards() })],
  ["POST", /^\/api\/shores\/import$/, () => importShores(true)],
  ["GET", /^\/api\/analysis$/, (_q, res, _m, q) => {
    const a = analyse();
    if (q.get("format") !== "text") return a;
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end(render(a, q.get("project") ?? undefined) + "\n");
    return undefined;
  }],
  ["GET", /^\/api\/sparks$/, (_q, _r, _m, q) => {
    const where: string[] = [], args: (string | number)[] = [];
    if (q.get("status")) { where.push("s.status=?"); args.push(q.get("status")!); }
    if (q.get("source")) { where.push("s.source=?"); args.push(q.get("source")!); }
    if (q.get("node")) { where.push("s.id IN (SELECT src FROM links WHERE dst=?)"); args.push(q.get("node")!); }
    if (q.get("q")) { where.push("s.rowid IN (SELECT rowid FROM sparks_fts WHERE sparks_fts MATCH ?)"); args.push(q.get("q")!); }
    args.push(Number(q.get("limit") ?? 200));
    return d.prepare(`SELECT s.* FROM sparks s ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY s.saved_at DESC LIMIT ?`)
      .all(...args).map((r) => parseRow(r as Record<string, unknown>));
  }],
  ["GET", /^\/api\/sparks\/([\w-]+)$/, (_q, _r, m) => sparkFull(m[1]) ?? 404],
  ["POST", /^\/api\/sparks$/, async (req) => {
    const b = await body(req) as SparkIn & { to?: string; rel?: Rel };
    if (!b.url && !b.text) return 400;
    const r = upsertSpark({ ...b, source: b.source ?? "manual", source_id: b.source_id ?? (b.url ?? now()) });
    if (b.to) link(r.id, b.to, b.rel ?? "feeds", "you");
    return sparkFull(r.id);
  }],
  ["PATCH", /^\/api\/sparks\/([\w-]+)$/, async (req, _r, m) => {
    const b = await body(req);
    if (b.status) { d.prepare("UPDATE sparks SET status=? WHERE id=?").run(b.status, m[1]); log("spark.status", m[1], { status: b.status }); }
    if ("x" in b) d.prepare("UPDATE sparks SET x=?, y=? WHERE id=?").run(b.x, b.y, m[1]);
    if (b.seen) d.prepare("UPDATE sparks SET seen_at=? WHERE id=?").run(now(), m[1]);
    return sparkFull(m[1]) ?? 404;
  }],
  ["GET", /^\/api\/nodes$/, (_q, _r, _m, q) => q.get("type")
    ? d.prepare("SELECT * FROM nodes WHERE type=? ORDER BY title").all(q.get("type")!)
    : d.prepare("SELECT * FROM nodes ORDER BY type, title").all()],
  ["GET", /^\/api\/nodes\/(.+)$/, (_q, _r, m) => nodeFull(decodeURIComponent(m[1])) ?? 404],
  ["POST", /^\/api\/nodes$/, async (req) => {
    const b = await body(req);
    if (!b.title || !b.type) return 400;
    return nodeFull(upsertNode({ type: b.type as NodeType, title: b.title, body: b.body, origin: b.origin ?? "board" }));
  }],
  ["PATCH", /^\/api\/nodes\/(.+)$/, async (req, _r, m) => {
    const id = decodeURIComponent(m[1]), b = await body(req);
    const n = d.prepare("SELECT * FROM nodes WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if (!n) return 404;
    if ("x" in b) d.prepare("UPDATE nodes SET x=?, y=? WHERE id=?").run(b.x, b.y, id);
    if (b.title || b.body !== undefined || b.type || b.status) {
      d.prepare("UPDATE nodes SET title=coalesce(?,title), body=coalesce(?,body), type=coalesce(?,type), status=coalesce(?,status), updated_at=? WHERE id=?")
        .run(b.title ?? null, b.body ?? null, b.type ?? null, b.status ?? null, now(), id);
      log("node.edit", id, b);
    }
    return nodeFull(id);
  }],
  ["POST", /^\/api\/thoughts$/, async (req) => {
    const b = await body(req);
    const text = String(b.text ?? "").trim();
    if (!text) return 400;
    const title = text.split(/[.\n!?]/)[0].slice(0, 80);
    const id = upsertNode({ id: `thought:${Date.now().toString(36)}`, type: "thought", title, body: text, origin: b.origin ?? "board" });
    for (const s of b.sparks ?? []) {
      link(s, id, "sparked", "you");
      d.prepare("UPDATE sparks SET status='sprouted', seen_at=? WHERE id=?").run(now(), s);
    }
    if (b.to) link(id, b.to, "grew", "you");
    log("thought", id, { sparks: b.sparks, to: b.to });
    return nodeFull(id);
  }],
  ["POST", /^\/api\/links$/, async (req) => {
    const b = await body(req);
    if (!b.src || !b.dst) return 400;
    link(b.src, b.dst, (b.rel ?? "related") as Rel, "you", 1, b.note);
    return { ok: true };
  }],
  ["DELETE", /^\/api\/links$/, async (req) => { const b = await body(req); unlink(b.src, b.dst, b.rel); return { ok: true }; }],
  ["GET", /^\/api\/search$/, (_q, _r, _m, q) => {
    const term = (q.get("q") ?? "").trim();
    if (!term) return [];
    const fts = term.split(/\s+/).map((w) => `"${w.replace(/"/g, "")}"*`).join(" ");
    return d.prepare(`SELECT s.id, s.title, s.source, s.collection FROM sparks_fts f JOIN sparks s ON s.rowid=f.rowid
      WHERE sparks_fts MATCH ? ORDER BY rank LIMIT 60`).all(fts);
  }],
  ["GET", /^\/api\/events$/, (_q, _r, _m, q) =>
    d.prepare("SELECT * FROM events WHERE id > ? ORDER BY id LIMIT 500").all(Number(q.get("since") ?? 0))],
];

function file(res: ServerResponse, root: string, rel: string) {
  const p = normalize(join(root, rel));
  if (!p.startsWith(root) || !existsSync(p) || statSync(p).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { "content-type": TYPES[extname(p)] ?? "application/octet-stream",
    "cache-control": root === MEDIA ? "max-age=31536000, immutable" : "no-cache" });
  res.end(readFileSync(p));
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  try {
    if (url.pathname.startsWith("/api/")) {
      for (const [method, re, fn] of routes) {
        const m = url.pathname.match(re);
        if (m && req.method === method) {
          const out = await fn(req, res, m, url.searchParams);
          if (res.writableEnded) return;
          return typeof out === "number" ? send(res, out, { error: out }) : send(res, 200, out);
        }
      }
      return send(res, 404, { error: "no such route" });
    }
    if (url.pathname.startsWith("/media/")) return file(res, MEDIA, decodeURIComponent(url.pathname.slice(7)));
    return file(res, UI, url.pathname === "/" ? "index.html" : url.pathname.slice(1));
  } catch (e) {
    send(res, 500, { error: String(e) });
  }
}).listen(PORT, "127.0.0.1", () => console.log(`brainMapping on http://127.0.0.1:${PORT}`));
