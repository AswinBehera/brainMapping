// The map in SQLite, and the API over it. Same database and same routes as the old
// Node server (src/server.ts), so the CLI, the MCP and Boita all keep working.
//
//   GET    /api/graph                      everything, as JSON (the board uses `board` instead)
//   GET    /api/sparks?status=&source=&node=&q=&limit=
//   GET    /api/sparks/:id                 one spark with its links
//   POST   /api/sparks                     add a spark
//   PATCH  /api/sparks/:id                 { status, x, y, seen }
//   GET    /api/nodes?type=
//   GET    /api/nodes/:id                  a node with its sparks and the nodes tied to it
//   POST   /api/nodes                      { type, title, body }
//   PATCH  /api/nodes/:id                  { title, body, type, status, x, y }
//   POST   /api/thoughts                   { text, sparks: [id], to? }
//   POST   /api/links                      { src, dst, rel, note? }   (drawn by you)
//   DELETE /api/links                      { src, dst, rel? }
//   GET    /api/search?q=
//   GET    /api/events?since=

use rusqlite::types::{Value as Sv, ValueRef};
use rusqlite::{Connection, OptionalExtension, params, params_from_iter};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

pub struct Brain {
    pub db: Mutex<Connection>,
    pub data: PathBuf,
}

type R<T> = rusqlite::Result<T>;

pub fn open(path: &std::path::Path) -> R<Connection> {
    let c = Connection::open(path)?;
    c.busy_timeout(std::time::Duration::from_secs(5))?;
    c.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;")?;
    c.execute_batch(SCHEMA)?;
    Ok(c)
}

// Kept in step with migrate() in src/db.ts.
const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS sparks (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, source_id TEXT NOT NULL, url TEXT, title TEXT, text TEXT,
  author TEXT, collection TEXT, saved_at TEXT, ingested_at TEXT NOT NULL,
  media TEXT NOT NULL DEFAULT '[]', local_media TEXT NOT NULL DEFAULT '[]',
  kind TEXT, summary TEXT, reading TEXT, question TEXT, tags TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'raw', alive INTEGER NOT NULL DEFAULT 1, seen_at TEXT, x REAL, y REAL, raw TEXT,
  UNIQUE (source, source_id));
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY, type TEXT NOT NULL, title TEXT NOT NULL, body TEXT, origin TEXT, status TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, x REAL, y REAL);
CREATE TABLE IF NOT EXISTS links (
  src TEXT NOT NULL, dst TEXT NOT NULL, rel TEXT NOT NULL, by TEXT NOT NULL, confidence REAL, note TEXT,
  created_at TEXT NOT NULL, PRIMARY KEY (src, dst, rel));
CREATE INDEX IF NOT EXISTS links_dst ON links(dst);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, chat TEXT NOT NULL, chat_name TEXT NOT NULL, at TEXT NOT NULL,
  sender TEXT NOT NULL, person TEXT, text TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS messages_chat ON messages(chat, at);
CREATE INDEX IF NOT EXISTS messages_person ON messages(person, at);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT, data TEXT);
CREATE VIRTUAL TABLE IF NOT EXISTS sparks_fts USING fts5(
  title, text, summary, reading, collection, content='sparks', content_rowid='rowid');
CREATE TRIGGER IF NOT EXISTS sparks_ai AFTER INSERT ON sparks BEGIN
  INSERT INTO sparks_fts(rowid, title, text, summary, reading, collection)
  VALUES (new.rowid, new.title, new.text, new.summary, new.reading, new.collection); END;
CREATE TRIGGER IF NOT EXISTS sparks_ad AFTER DELETE ON sparks BEGIN
  INSERT INTO sparks_fts(sparks_fts, rowid, title, text, summary, reading, collection)
  VALUES ('delete', old.rowid, old.title, old.text, old.summary, old.reading, old.collection); END;
CREATE TRIGGER IF NOT EXISTS sparks_au AFTER UPDATE ON sparks BEGIN
  INSERT INTO sparks_fts(sparks_fts, rowid, title, text, summary, reading, collection)
  VALUES ('delete', old.rowid, old.title, old.text, old.summary, old.reading, old.collection);
  INSERT INTO sparks_fts(rowid, title, text, summary, reading, collection)
  VALUES (new.rowid, new.title, new.text, new.summary, new.reading, new.collection); END;
"#;

// ------------------------------------------------------------------ time

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// ISO 8601 in UTC with milliseconds, like JavaScript's toISOString().
pub fn now() -> String {
    let ms = now_ms();
    let (secs, milli) = (ms.div_euclid(1000), ms.rem_euclid(1000));
    let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{milli:03}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = z.div_euclid(146097);
    let doe = z.rem_euclid(146097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + if m <= 2 { 1 } else { 0 }, m, d)
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// Milliseconds since the epoch for "YYYY-MM-DD[THH:MM[:SS]]…" (enough for saved_at / seen_at).
pub fn parse_iso(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    let num = |a: usize, n: usize| -> Option<i64> { s.get(a..a + n)?.parse().ok() };
    if b.len() < 10 {
        return None;
    }
    let (y, m, d) = (num(0, 4)?, num(5, 2)?, num(8, 2)?);
    let (mut hh, mut mm, mut ss) = (0, 0, 0);
    if b.len() >= 16 && (b[10] == b'T' || b[10] == b' ') {
        hh = num(11, 2)?;
        mm = num(14, 2)?;
        ss = num(17, 2).unwrap_or(0);
    }
    Some(((days_from_civil(y, m, d) * 86400) + hh * 3600 + mm * 60 + ss) * 1000)
}

// ------------------------------------------------------------------ helpers

pub fn slug(s: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for ch in s.to_lowercase().chars() {
        if ch.is_alphanumeric() {
            out.push(ch);
            dash = false;
        } else if !dash {
            out.push('-');
            dash = true;
        }
    }
    out.trim_matches('-').chars().take(60).collect()
}

pub fn spark_id(source: &str, source_id: &str) -> String {
    let h = sha1_smol::Sha1::from(format!("{source}:{source_id}")).digest().to_string();
    format!("{}_{}", &source.chars().take(2).collect::<String>(), &h[..10])
}

fn sv(v: Option<&Value>) -> Sv {
    match v {
        None | Some(Value::Null) => Sv::Null,
        Some(Value::Bool(b)) => Sv::Integer(*b as i64),
        Some(Value::Number(n)) => n.as_i64().map(Sv::Integer).unwrap_or_else(|| Sv::Real(n.as_f64().unwrap_or(0.0))),
        Some(Value::String(s)) => Sv::Text(s.clone()),
        Some(other) => Sv::Text(other.to_string()),
    }
}

fn s<'a>(b: &'a Value, k: &str) -> Option<&'a str> {
    b.get(k).and_then(|v| v.as_str()).filter(|v| !v.is_empty())
}

fn row_json(r: &rusqlite::Row, names: &[String]) -> Value {
    let mut m = Map::new();
    for (i, n) in names.iter().enumerate() {
        if n == "raw" {
            continue;
        }
        let v = match r.get_ref(i) {
            Ok(ValueRef::Integer(x)) => json!(x),
            Ok(ValueRef::Real(f)) => json!(f),
            Ok(ValueRef::Text(t)) => {
                let t = String::from_utf8_lossy(t).into_owned();
                if matches!(n.as_str(), "media" | "local_media" | "tags") {
                    serde_json::from_str(&t).unwrap_or(json!([]))
                } else {
                    Value::String(t)
                }
            }
            _ => Value::Null,
        };
        m.insert(n.clone(), v);
    }
    Value::Object(m)
}

pub fn all(c: &Connection, sql: &str, args: Vec<Sv>) -> R<Vec<Value>> {
    let mut st = c.prepare_cached(sql)?;
    let names: Vec<String> = st.column_names().map(|s| s.to_string()).collect();
    let rows = st.query_map(params_from_iter(args), |r| Ok(row_json(r, &names)))?;
    rows.collect()
}

fn one(c: &Connection, sql: &str, args: Vec<Sv>) -> R<Option<Value>> {
    Ok(all(c, sql, args)?.into_iter().next())
}

// ------------------------------------------------------------------ writes (same rules as src/db.ts)

pub fn log(c: &Connection, kind: &str, r: Option<&str>, data: Option<Value>) -> R<()> {
    c.execute(
        "INSERT INTO events(at, kind, ref, data) VALUES (?,?,?,?)",
        params![now(), kind, r, data.map(|d| d.to_string())],
    )?;
    Ok(())
}

/// Your links always win: Claude can't overwrite a link you drew.
pub fn link(c: &Connection, src: &str, dst: &str, rel: &str, by: &str, confidence: Option<f64>, note: Option<&str>) -> R<()> {
    let ex: Option<String> = c
        .query_row("SELECT by FROM links WHERE src=? AND dst=? AND rel=?", params![src, dst, rel], |r| r.get(0))
        .optional()?;
    if ex.as_deref() == Some("you") && by == "claude" {
        return Ok(());
    }
    let conf = if by == "you" { 1.0 } else { confidence.unwrap_or(0.5) };
    c.execute(
        "INSERT INTO links (src,dst,rel,by,confidence,note,created_at) VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(src,dst,rel) DO UPDATE SET by=excluded.by, confidence=excluded.confidence, note=coalesce(excluded.note, note)",
        params![src, dst, rel, by, conf, note, now()],
    )?;
    log(c, "link", Some(src), Some(json!({ "dst": dst, "rel": rel, "by": by })))
}

pub fn unlink(c: &Connection, src: &str, dst: &str, rel: Option<&str>) -> R<()> {
    match rel {
        Some(rel) => c.execute("DELETE FROM links WHERE src=? AND dst=? AND rel=?", params![src, dst, rel])?,
        None => c.execute("DELETE FROM links WHERE src=? AND dst=?", params![src, dst])?,
    };
    log(c, "unlink", Some(src), Some(json!({ "dst": dst, "rel": rel })))
}

pub fn upsert_node(c: &Connection, id: Option<&str>, typ: &str, title: &str, body: Option<&str>, origin: Option<&str>, status: Option<&str>) -> R<String> {
    let id = id.map(String::from).unwrap_or_else(|| format!("{typ}:{}", slug(title)));
    let t = now();
    let ex: Option<String> = c.query_row("SELECT id FROM nodes WHERE id=?", [&id], |r| r.get(0)).optional()?;
    if ex.is_some() {
        c.execute(
            "UPDATE nodes SET title=?, body=coalesce(?,body), origin=coalesce(?,origin), status=coalesce(?,status), updated_at=? WHERE id=?",
            params![title, body, origin, status, t, id],
        )?;
    } else {
        c.execute(
            "INSERT INTO nodes (id,type,title,body,origin,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
            params![id, typ, title, body, origin, status, t, t],
        )?;
        log(c, "node.new", Some(&id), Some(json!({ "type": typ })))?;
    }
    Ok(id)
}

/// Insert or refresh a spark. Never overwrites Claude's reading, your status or placement.
pub fn upsert_spark(c: &Connection, b: &Value) -> R<String> {
    let source = s(b, "source").unwrap_or("manual");
    let fallback = now();
    let source_id = s(b, "source_id").or(s(b, "url")).unwrap_or(&fallback);
    let id = spark_id(source, source_id);
    let media = b.get("media").filter(|m| m.is_array()).cloned().unwrap_or(json!([])).to_string();
    let ex: Option<String> = c.query_row("SELECT id FROM sparks WHERE id=?", [&id], |r| r.get(0)).optional()?;
    if ex.is_some() {
        c.execute(
            "UPDATE sparks SET url=coalesce(?,url), title=coalesce(?,title), text=coalesce(?,text), author=coalesce(?,author),
             collection=coalesce(?,collection), saved_at=coalesce(saved_at,?), media=CASE WHEN ?='[]' THEN media ELSE ? END, alive=1 WHERE id=?",
            params![s(b, "url"), s(b, "title"), s(b, "text"), s(b, "author"), s(b, "collection"), s(b, "saved_at"), media, media, id],
        )?;
        return Ok(id);
    }
    c.execute(
        "INSERT INTO sparks (id, source, source_id, url, title, text, author, collection, saved_at, ingested_at, media, raw)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        params![id, source, source_id, s(b, "url"), s(b, "title"), s(b, "text"), s(b, "author"), s(b, "collection"),
            s(b, "saved_at"), now(), media, b.get("raw").map(|r| r.to_string())],
    )?;
    log(c, "spark.new", Some(&id), Some(json!({ "source": source })))?;
    Ok(id)
}

// ------------------------------------------------------------------ reads

const LIGHT: &str = "id, source, url, title, author, collection, saved_at, kind, summary, status, alive, local_media, tags, x, y, seen_at";

fn spark_full(c: &Connection, id: &str) -> R<Option<Value>> {
    let Some(mut sp) = one(c, "SELECT * FROM sparks WHERE id=?", vec![Sv::Text(id.into())])? else { return Ok(None) };
    let links = all(c, "SELECT l.*, n.title, n.type FROM links l JOIN nodes n ON n.id = l.dst WHERE l.src=?", vec![Sv::Text(id.into())])?;
    sp["links"] = Value::Array(links);
    Ok(Some(sp))
}

fn node_full(c: &Connection, id: &str) -> R<Option<Value>> {
    let Some(mut n) = one(c, "SELECT * FROM nodes WHERE id=?", vec![Sv::Text(id.into())])? else { return Ok(None) };
    let cols: String = LIGHT.split(", ").map(|c| format!("s.{c}")).collect::<Vec<_>>().join(", ");
    let sparks = all(
        c,
        &format!("SELECT {cols}, l.rel, l.by, l.confidence, l.note FROM links l JOIN sparks s ON s.id=l.src WHERE l.dst=? ORDER BY l.by DESC, l.confidence DESC"),
        vec![Sv::Text(id.into())],
    )?;
    let mut nodes = all(c, "SELECT l.*, n.title, n.type FROM links l JOIN nodes n ON n.id=l.dst WHERE l.src=?", vec![Sv::Text(id.into())])?;
    nodes.extend(all(c, "SELECT l.*, n.title, n.type FROM links l JOIN nodes n ON n.id=l.src WHERE l.dst=?", vec![Sv::Text(id.into())])?);
    n["sparks"] = Value::Array(sparks);
    n["nodes"] = Value::Array(nodes);
    if id.starts_with("person:") {
        n["stats"] = person_stats(c, id)?;
    }
    Ok(Some(n))
}

// ------------------------------------------------------------------ people

/// Chats where this person is the only other one (1:1), so your messages there are to them.
const ONES: &str = "SELECT chat_name FROM messages WHERE person IS NOT NULL GROUP BY chat_name HAVING count(DISTINCT person)=1";

/// What the chats say about one person: who talks, who starts, who sends links, how long since.
pub fn person_stats(c: &Connection, id: &str) -> R<Value> {
    let t = |v: &str| Sv::Text(v.to_string());
    let q = |sql: &str| -> R<Value> { Ok(one(c, sql, vec![t(id)])?.unwrap_or(Value::Null)) };
    let base = q(&format!(
        "SELECT (SELECT count(*) FROM messages WHERE person=?1) theirs,
                (SELECT count(*) FROM messages WHERE sender='you' AND chat_name IN ({ONES}) AND chat_name IN (SELECT chat_name FROM messages WHERE person=?1)) yours,
                (SELECT group_concat(DISTINCT chat_name) FROM messages WHERE person=?1) chats,
                (SELECT min(at) FROM messages WHERE person=?1 OR (sender='you' AND chat_name IN ({ONES}) AND chat_name IN (SELECT chat_name FROM messages WHERE person=?1))) first,
                (SELECT max(at) FROM messages WHERE person=?1 OR (sender='you' AND chat_name IN ({ONES}) AND chat_name IN (SELECT chat_name FROM messages WHERE person=?1))) last"
    ))?;
    // a conversation starts after six quiet hours; who broke the silence?
    let starts = q(&format!(
        "WITH m AS (SELECT sender, person, at, lag(at) OVER (ORDER BY at) prev FROM messages
                    WHERE chat_name IN ({ONES}) AND chat_name IN (SELECT chat_name FROM messages WHERE person=?1))
         SELECT sum(sender='you') you_start, sum(sender!='you') they_start FROM m
         WHERE prev IS NULL OR (julianday(at) - julianday(prev)) * 24 >= 6"
    ))?;
    let shared = q(
        "SELECT sum(note='they sent it to you') they_sent, sum(note='you sent it to them') you_sent
         FROM links WHERE dst=?1 AND rel='shared' AND src IN (SELECT id FROM sparks WHERE source='whatsapp' AND url IS NOT NULL)",
    )?;
    let mut out = base;
    for v in [starts, shared] {
        if let (Some(o), Value::Object(m)) = (out.as_object_mut(), v) {
            o.extend(m);
        }
    }
    let days = out.get("last").and_then(|v| v.as_str()).and_then(parse_iso).map(|t| ((now_ms() - t) as f64 / 864e5).floor());
    out["days_since"] = json!(days);
    Ok(out)
}

/// Days since you last talked with each person (for the board's warmth).
pub fn person_last(c: &Connection) -> R<HashMap<String, f64>> {
    let rows = all(c, &format!(
        "WITH pc AS (SELECT DISTINCT person, chat_name FROM messages WHERE person IS NOT NULL)
         SELECT pc.person id, max(m.at) last FROM pc JOIN messages m ON m.chat_name=pc.chat_name
           AND (m.person=pc.person OR (m.sender='you' AND pc.chat_name IN ({ONES}))) GROUP BY pc.person"), vec![])?;
    let now = now_ms();
    Ok(rows.iter().filter_map(|r| {
        let id = r.get("id")?.as_str()?.to_string();
        let t = parse_iso(r.get("last")?.as_str()?)?;
        Some((id, ((now - t) as f64 / 864e5).max(0.0)))
    }).collect())
}

pub fn last_event(c: &Connection) -> i64 {
    c.query_row("SELECT coalesce(max(id),0) FROM events", [], |r| r.get(0)).unwrap_or(0)
}

// ------------------------------------------------------------------ router

pub fn decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' if i + 2 < b.len() => {
                if let Some(v) = s.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok()) {
                    out.push(v);
                    i += 3;
                    continue;
                }
                out.push(b'%');
            }
            b'+' => out.push(b' '),
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn query(qs: &str) -> HashMap<String, String> {
    qs.split('&')
        .filter(|p| !p.is_empty())
        .map(|p| {
            let (k, v) = p.split_once('=').unwrap_or((p, ""));
            (decode(k), decode(v))
        })
        .collect()
}

/// One entry point for the window (`api` command) and for HTTP (Boita, scripts).
pub fn route(b: &Brain, method: &str, target: &str, body: Value) -> (u16, Value) {
    let c = match b.db.lock() {
        Ok(c) => c,
        Err(e) => return (500, json!({ "error": e.to_string() })),
    };
    match route_in(&c, method, target, &body) {
        Ok(Ok(v)) => (200, v),
        Ok(Err(code)) => (code, json!({ "error": code })),
        Err(e) => (500, json!({ "error": e.to_string() })),
    }
}

fn route_in(c: &Connection, method: &str, target: &str, b: &Value) -> R<Result<Value, u16>> {
    let (path, qs) = target.split_once('?').unwrap_or((target, ""));
    let q = query(qs);
    let Some(rest) = path.strip_prefix("/api/") else { return Ok(Err(404)) };
    let (head, tail) = match rest.split_once('/') {
        Some((h, t)) => (h, Some(decode(t))),
        None => (rest, None),
    };
    let text = |v: &str| Sv::Text(v.to_string());
    let found = |v: Option<Value>| v.map(Ok).unwrap_or(Err(404));

    Ok(match (method, head, tail.as_deref()) {
        ("GET", "graph", None) => Ok(json!({
            "nodes": all(c, "SELECT * FROM nodes WHERE type NOT IN ('shore','owed','who')", vec![])?,
            "sparks": all(c, &format!("SELECT {LIGHT} FROM sparks WHERE status!='compost'"), vec![])?,
            "links": all(c, "SELECT src, dst, rel, by, confidence FROM links WHERE rel NOT IN ('aims','owes','waits-on')", vec![])?,
            "lastEvent": last_event(c),
        })),
        ("GET", "people", None) => {
            let mut people = all(c, "SELECT id, title, body FROM nodes WHERE type='person' ORDER BY title", vec![])?;
            for p in people.iter_mut() {
                let id = p["id"].as_str().unwrap_or_default().to_string();
                p["stats"] = person_stats(c, &id)?;
                p["helps"] = Value::Array(all(c, "SELECT l.dst id, n.title, l.by, l.confidence, l.note FROM links l JOIN nodes n ON n.id=l.dst WHERE l.src=? AND l.rel='helps'", vec![text(&id)])?);
                p["nurturing"] = Value::Array(all(c, "SELECT l.dst id, n.title, l.by, l.confidence, l.note FROM links l JOIN nodes n ON n.id=l.dst WHERE l.src=? AND l.rel='nurturing'", vec![text(&id)])?);
            }
            Ok(Value::Array(people))
        }
        ("GET", "sparks", None) => {
            let (mut wh, mut args) = (Vec::<&str>::new(), Vec::<Sv>::new());
            if let Some(v) = q.get("status") { wh.push("s.status=?"); args.push(text(v)); }
            if let Some(v) = q.get("source") { wh.push("s.source=?"); args.push(text(v)); }
            if let Some(v) = q.get("node") { wh.push("s.id IN (SELECT src FROM links WHERE dst=?)"); args.push(text(v)); }
            if let Some(v) = q.get("q") { wh.push("s.rowid IN (SELECT rowid FROM sparks_fts WHERE sparks_fts MATCH ?)"); args.push(text(v)); }
            args.push(Sv::Integer(q.get("limit").and_then(|l| l.parse().ok()).unwrap_or(200)));
            let w = if wh.is_empty() { String::new() } else { format!("WHERE {}", wh.join(" AND ")) };
            Ok(Value::Array(all(c, &format!("SELECT s.* FROM sparks s {w} ORDER BY s.saved_at DESC LIMIT ?"), args)?))
        }
        ("GET", "sparks", Some(id)) => found(spark_full(c, id)?),
        ("POST", "sparks", None) => {
            if s(b, "url").is_none() && s(b, "text").is_none() {
                return Ok(Err(400));
            }
            let id = upsert_spark(c, b)?;
            if let Some(to) = s(b, "to") {
                link(c, &id, to, s(b, "rel").unwrap_or("feeds"), "you", None, None)?;
            }
            found(spark_full(c, &id)?)
        }
        ("PATCH", "sparks", Some(id)) => {
            if let Some(st) = s(b, "status") {
                c.execute("UPDATE sparks SET status=? WHERE id=?", params![st, id])?;
                log(c, "spark.status", Some(id), Some(json!({ "status": st })))?;
            }
            if b.get("x").is_some() {
                c.execute("UPDATE sparks SET x=?, y=? WHERE id=?", params![sv(b.get("x")), sv(b.get("y")), id])?;
            }
            if b.get("seen").and_then(|v| v.as_bool()).unwrap_or(false) {
                c.execute("UPDATE sparks SET seen_at=? WHERE id=?", params![now(), id])?;
            }
            found(spark_full(c, id)?)
        }
        ("GET", "nodes", None) => Ok(Value::Array(match q.get("type") {
            Some(t) => all(c, "SELECT * FROM nodes WHERE type=? ORDER BY title", vec![text(t)])?,
            None => all(c, "SELECT * FROM nodes ORDER BY type, title", vec![])?,
        })),
        ("GET", "nodes", Some(id)) => found(node_full(c, id)?),
        ("POST", "nodes", None) => {
            let (Some(title), Some(typ)) = (s(b, "title"), s(b, "type")) else { return Ok(Err(400)) };
            let id = upsert_node(c, None, typ, title, s(b, "body"), Some(s(b, "origin").unwrap_or("board")), None)?;
            found(node_full(c, &id)?)
        }
        ("PATCH", "nodes", Some(id)) => {
            let exists: Option<String> = c.query_row("SELECT id FROM nodes WHERE id=?", [id], |r| r.get(0)).optional()?;
            if exists.is_none() {
                return Ok(Err(404));
            }
            if b.get("x").is_some() {
                c.execute("UPDATE nodes SET x=?, y=? WHERE id=?", params![sv(b.get("x")), sv(b.get("y")), id])?;
            }
            let body_given = b.get("body").is_some();
            if s(b, "title").is_some() || body_given || s(b, "type").is_some() || s(b, "status").is_some() {
                c.execute(
                    "UPDATE nodes SET title=coalesce(?,title), body=coalesce(?,body), type=coalesce(?,type), status=coalesce(?,status), updated_at=? WHERE id=?",
                    params![s(b, "title"), b.get("body").and_then(|v| v.as_str()), s(b, "type"), s(b, "status"), now(), id],
                )?;
                log(c, "node.edit", Some(id), Some(b.clone()))?;
            }
            found(node_full(c, id)?)
        }
        ("POST", "thoughts", None) => {
            let t = b.get("text").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
            if t.is_empty() {
                return Ok(Err(400));
            }
            let title: String = t.split(['.', '\n', '!', '?']).next().unwrap_or("").chars().take(80).collect();
            let id = format!("thought:{}", base36(now_ms()));
            let id = upsert_node(c, Some(&id), "thought", &title, Some(&t), Some(s(b, "origin").unwrap_or("board")), None)?;
            let sparks: Vec<String> = b.get("sparks").and_then(|v| v.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
            for sp in &sparks {
                link(c, sp, &id, "sparked", "you", None, None)?;
                c.execute("UPDATE sparks SET status='sprouted', seen_at=? WHERE id=?", params![now(), sp])?;
            }
            if let Some(to) = s(b, "to") {
                link(c, &id, to, "grew", "you", None, None)?;
            }
            log(c, "thought", Some(&id), Some(json!({ "sparks": sparks, "to": s(b, "to") })))?;
            found(node_full(c, &id)?)
        }
        ("POST", "links", None) => {
            let (Some(src), Some(dst)) = (s(b, "src"), s(b, "dst")) else { return Ok(Err(400)) };
            link(c, src, dst, s(b, "rel").unwrap_or("related"), "you", Some(1.0), s(b, "note"))?;
            Ok(json!({ "ok": true }))
        }
        ("DELETE", "links", None) => {
            let (Some(src), Some(dst)) = (s(b, "src"), s(b, "dst")) else { return Ok(Err(400)) };
            unlink(c, src, dst, s(b, "rel"))?;
            Ok(json!({ "ok": true }))
        }
        ("GET", "search", None) => {
            let term = q.get("q").map(|t| t.trim().to_string()).unwrap_or_default();
            if term.is_empty() {
                return Ok(Ok(json!([])));
            }
            let fts = term.split_whitespace().map(|w| format!("\"{}\"*", w.replace('"', ""))).collect::<Vec<_>>().join(" ");
            Ok(Value::Array(all(
                c,
                "SELECT s.id, s.title, s.source, s.collection FROM sparks_fts f JOIN sparks s ON s.rowid=f.rowid WHERE sparks_fts MATCH ? ORDER BY rank LIMIT 60",
                vec![Sv::Text(fts)],
            )?))
        }
        ("GET", "events", None) => {
            let since: i64 = q.get("since").and_then(|v| v.parse().ok()).unwrap_or(0);
            Ok(Value::Array(all(c, "SELECT * FROM events WHERE id > ? ORDER BY id LIMIT 500", vec![Sv::Integer(since)])?))
        }
        _ => Err(404),
    })
}

fn base36(mut n: i64) -> String {
    let digits = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = Vec::new();
    while n > 0 {
        out.push(digits[(n % 36) as usize]);
        n /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}
