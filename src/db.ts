// The store. One SQLite file (data/brain.db) is the contract between the
// whiteboard, the CLI, Claude's sorting passes and Boita.
//
//   spark  — something you saved somewhere (a pin, a bookmark, a reel, a note's link)
//   node   — something a spark can feed: a project, a learning thread, one of your
//            thoughts, or a candidate project (a cluster nothing owns yet)
//   link   — spark→node or node→node, with who drew it (claude | you)

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const DATA = process.env.BRAIN_DATA ?? join(ROOT, "data");
export const MEDIA = join(DATA, "media");

export type Source =
  | "arc" | "obsidian" | "pinterest" | "x" | "youtube" | "instagram" | "notion" | "whatsapp" | "manual";

export type SparkStatus =
  | "raw"       // just ingested, nobody has looked at it
  | "read"      // Claude has written its reading
  | "asked"     // in an interview, waiting for your answer
  | "sprouted"  // you wrote a thought about it
  | "compost";  // you decided it's not worth keeping on the board

export type NodeType = "project" | "thread" | "thought" | "candidate" | "person";

export type Rel =
  | "feeds"     // spark → project: useful material for it
  | "teaches"   // spark → thread: learning material
  | "sparked"   // spark → thought: the thought came from this save
  | "member"    // spark → candidate: part of a cluster that might become a project
  | "grew"      // thought/candidate → project: this is where a project came from
  | "related"   // anything ↔ anything
  | "shared"    // spark → person: it came up with them (they sent it, you sent it to them, or you talked it through)
  | "helps"     // person → project: they have given this project something (an idea, feedback, a test, code, an intro)
  | "nurturing";// person → project: you are bringing them along so they can help with it later

export interface SparkIn {
  source: Source;
  source_id: string;
  url?: string | null;
  title?: string | null;
  text?: string | null;
  author?: string | null;
  collection?: string | null;   // your own sorting at the source: board, space, folder
  saved_at?: string | null;     // ISO
  media?: string[];             // remote URLs; local copies go in data/media
  raw?: unknown;
}

let db: DatabaseSync | null = null;

export function open(): DatabaseSync {
  if (db) return db;
  mkdirSync(MEDIA, { recursive: true });
  db = new DatabaseSync(join(DATA, "brain.db"));
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
  migrate(db);
  return db;
}

function migrate(d: DatabaseSync) {
  d.exec(`
  CREATE TABLE IF NOT EXISTS sparks (
    id          TEXT PRIMARY KEY,
    source      TEXT NOT NULL,
    source_id   TEXT NOT NULL,
    url         TEXT,
    title       TEXT,
    text        TEXT,
    author      TEXT,
    collection  TEXT,
    saved_at    TEXT,
    ingested_at TEXT NOT NULL,
    media       TEXT NOT NULL DEFAULT '[]',   -- remote urls (json)
    local_media TEXT NOT NULL DEFAULT '[]',   -- files under data/media (json)
    kind        TEXT,     -- technique | reference | tool | concept | quote | place | product | story | person | note
    summary     TEXT,     -- Claude: what it is, one line
    reading     TEXT,     -- Claude: what it could be for in your work
    question    TEXT,     -- Claude: the interview question
    tags        TEXT NOT NULL DEFAULT '[]',
    status      TEXT NOT NULL DEFAULT 'raw',
    alive       INTEGER NOT NULL DEFAULT 1,   -- 0 = gone at the source (a ghost)
    seen_at     TEXT,     -- last time you opened it on the board
    x REAL, y REAL,       -- where you put it (null = let gravity decide)
    raw         TEXT,
    UNIQUE (source, source_id)
  );
  CREATE TABLE IF NOT EXISTS nodes (
    id          TEXT PRIMARY KEY,
    type        TEXT NOT NULL,
    title       TEXT NOT NULL,
    body        TEXT,
    origin      TEXT,     -- where it came from: a file path, 'interview', 'board'
    status      TEXT,     -- project: active | shipped | parked
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    x REAL, y REAL
  );
  CREATE TABLE IF NOT EXISTS links (
    src         TEXT NOT NULL,
    dst         TEXT NOT NULL,
    rel         TEXT NOT NULL,
    by          TEXT NOT NULL,          -- claude | you
    confidence  REAL,                   -- claude's guess; you = 1
    note        TEXT,
    created_at  TEXT NOT NULL,
    PRIMARY KEY (src, dst, rel)
  );
  CREATE INDEX IF NOT EXISTS links_dst ON links(dst);
  CREATE TABLE IF NOT EXISTS messages (     -- chats, word for word (WhatsApp); people's stats come from here
    id          TEXT PRIMARY KEY,
    chat        TEXT NOT NULL,      -- the export's title: a number or a group name
    chat_name   TEXT NOT NULL,      -- what the board calls it: the other person's name, or the group's
    at          TEXT NOT NULL,      -- ISO
    sender      TEXT NOT NULL,      -- 'you' or their name as saved in your phone
    person      TEXT,               -- person:<slug> for their messages
    text        TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS messages_chat ON messages(chat, at);
  CREATE INDEX IF NOT EXISTS messages_person ON messages(person, at);
  CREATE TABLE IF NOT EXISTS events (       -- append-only history: what happened when
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    at          TEXT NOT NULL,
    kind        TEXT NOT NULL,
    ref         TEXT,
    data        TEXT
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS sparks_fts USING fts5(
    title, text, summary, reading, collection, content='sparks', content_rowid='rowid'
  );
  CREATE TRIGGER IF NOT EXISTS sparks_ai AFTER INSERT ON sparks BEGIN
    INSERT INTO sparks_fts(rowid, title, text, summary, reading, collection)
    VALUES (new.rowid, new.title, new.text, new.summary, new.reading, new.collection);
  END;
  CREATE TRIGGER IF NOT EXISTS sparks_ad AFTER DELETE ON sparks BEGIN
    INSERT INTO sparks_fts(sparks_fts, rowid, title, text, summary, reading, collection)
    VALUES ('delete', old.rowid, old.title, old.text, old.summary, old.reading, old.collection);
  END;
  CREATE TRIGGER IF NOT EXISTS sparks_au AFTER UPDATE ON sparks BEGIN
    INSERT INTO sparks_fts(sparks_fts, rowid, title, text, summary, reading, collection)
    VALUES ('delete', old.rowid, old.title, old.text, old.summary, old.reading, old.collection);
    INSERT INTO sparks_fts(rowid, title, text, summary, reading, collection)
    VALUES (new.rowid, new.title, new.text, new.summary, new.reading, new.collection);
  END;
  `);
}

export const now = () => new Date().toISOString();

export function sparkId(source: string, sourceId: string) {
  return source.slice(0, 2) + "_" + createHash("sha1").update(source + ":" + sourceId).digest("hex").slice(0, 10);
}

export function slug(s: string) {
  return s.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 60);
}

export function log(kind: string, ref: string | null, data?: unknown) {
  open().prepare("INSERT INTO events(at, kind, ref, data) VALUES (?,?,?,?)")
    .run(now(), kind, ref, data === undefined ? null : JSON.stringify(data));
}

/** Insert or refresh a spark. Never overwrites Claude's reading, your status or placement. */
export function upsertSpark(s: SparkIn): { id: string; isNew: boolean } {
  const d = open();
  const id = sparkId(s.source, s.source_id);
  const existing = d.prepare("SELECT id FROM sparks WHERE id = ?").get(id);
  if (existing) {
    d.prepare(`UPDATE sparks SET url=coalesce(?,url), title=coalesce(?,title), text=coalesce(?,text),
      author=coalesce(?,author), collection=coalesce(?,collection), saved_at=coalesce(saved_at,?),
      media=CASE WHEN ?='[]' THEN media ELSE ? END, alive=1 WHERE id=?`)
      .run(s.url ?? null, s.title ?? null, s.text ?? null, s.author ?? null, s.collection ?? null,
        s.saved_at ?? null, JSON.stringify(s.media ?? []), JSON.stringify(s.media ?? []), id);
    return { id, isNew: false };
  }
  d.prepare(`INSERT INTO sparks (id, source, source_id, url, title, text, author, collection, saved_at,
      ingested_at, media, raw) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, s.source, s.source_id, s.url ?? null, s.title ?? null, s.text ?? null, s.author ?? null,
      s.collection ?? null, s.saved_at ?? null, now(), JSON.stringify(s.media ?? []),
      s.raw === undefined ? null : JSON.stringify(s.raw));
  log("spark.new", id, { source: s.source });
  return { id, isNew: true };
}

export function upsertNode(n: { id?: string; type: NodeType; title: string; body?: string | null;
  origin?: string | null; status?: string | null }): string {
  const d = open();
  const id = n.id ?? `${n.type}:${slug(n.title)}`;
  const t = now();
  const ex = d.prepare("SELECT id FROM nodes WHERE id=?").get(id);
  if (ex) {
    d.prepare("UPDATE nodes SET title=?, body=coalesce(?,body), origin=coalesce(?,origin), status=coalesce(?,status), updated_at=? WHERE id=?")
      .run(n.title, n.body ?? null, n.origin ?? null, n.status ?? null, t, id);
  } else {
    d.prepare("INSERT INTO nodes (id,type,title,body,origin,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(id, n.type, n.title, n.body ?? null, n.origin ?? null, n.status ?? null, t, t);
    log("node.new", id, { type: n.type });
  }
  return id;
}

/** Your links always win over Claude's: Claude can't overwrite a link you drew. */
export function link(src: string, dst: string, rel: Rel, by: "claude" | "you", confidence?: number, note?: string) {
  const d = open();
  const ex = d.prepare("SELECT by FROM links WHERE src=? AND dst=? AND rel=?").get(src, dst, rel) as { by: string } | undefined;
  if (ex && ex.by === "you" && by === "claude") return;
  d.prepare(`INSERT INTO links (src,dst,rel,by,confidence,note,created_at) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(src,dst,rel) DO UPDATE SET by=excluded.by, confidence=excluded.confidence, note=coalesce(excluded.note, note)`)
    .run(src, dst, rel, by, by === "you" ? 1 : (confidence ?? 0.5), note ?? null, now());
  log("link", src, { dst, rel, by });
}

export function unlink(src: string, dst: string, rel?: string) {
  const d = open();
  if (rel) d.prepare("DELETE FROM links WHERE src=? AND dst=? AND rel=?").run(src, dst, rel);
  else d.prepare("DELETE FROM links WHERE src=? AND dst=?").run(src, dst);
  log("unlink", src, { dst, rel });
}

export function parseRow<T extends Record<string, unknown>>(r: T): T {
  const o: Record<string, unknown> = { ...r };
  for (const k of ["media", "local_media", "tags"]) if (typeof o[k] === "string") o[k] = JSON.parse(o[k] as string);
  delete o.raw;
  return o as T;
}

/** Create a node only if it doesn't exist yet (for nodes implied by a tag). */
export function ensureNode(id: string, type: NodeType, title: string): string {
  const d = open();
  if (!d.prepare("SELECT 1 FROM nodes WHERE id=?").get(id)) upsertNode({ id, type, title });
  return id;
}
