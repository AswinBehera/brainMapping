// "Gravity": where everything sits, worked out from the ties (ported from the old src/ui/app.js).
//  - nodes (projects, threads, thoughts, candidates) settle with a force pass, then an overlap-only pass
//  - a spark grows around its home node (its strongest tie) in a sunflower; sparks also tied
//    elsewhere take the slots facing those other ties
//  - untied sparks wait in piles by where you saved them, in "the drift" below the map
//  - anything you placed by hand stays where you put it
//
// `board()` hands the window everything it draws in one compact payload.

use crate::store::{Brain, all, last_event, now_ms, parse_iso};
use serde_json::{Value, json};
use std::collections::HashMap;

const CARD: f64 = 74.0;
const DAY: f64 = 864e5;

struct N {
    id: String,
    typ: String,
    title: String,
    status: Option<String>,
    fx: Option<(f64, f64)>,
}
struct S {
    id: String,
    source: String,
    status: String,
    alive: bool,
    collection: Option<String>,
    title: String,
    thumb: Option<String>,
    age: f64,
    fx: Option<(f64, f64)>,
}

fn src_name(s: &str) -> &str {
    match s {
        "x" => "X",
        "youtube" => "YouTube",
        "pinterest" => "Pinterest",
        "arc" => "Arc",
        "obsidian" => "Obsidian",
        "instagram" => "Instagram",
        "notion" => "Notion",
        "whatsapp" => "WhatsApp",
        "manual" => "you",
        o => o,
    }
}

fn type_w(t: &str) -> f64 {
    match t {
        "project" => 1.2,
        "candidate" => 1.1,
        "thought" => 1.05,
        "person" => 0.8, // a discussion settles on its project; only what came from a person alone sits by them
        _ => 1.0,
    }
}

fn node_r(typ: &str, count: usize) -> f64 {
    let inner = if typ == "project" { 100.0 } else { 70.0 };
    if count > 0 {
        let base: f64 = if typ == "project" { 150.0 } else { 0.0 };
        base.max(CARD * 0.62 * (count as f64 + (inner / (CARD * 0.62)).powi(2)).sqrt() + CARD * 0.6)
    } else if typ == "thought" {
        120.0
    } else if typ == "project" {
        150.0
    } else {
        90.0
    }
}

fn get_f(v: &Value, k: &str) -> Option<f64> {
    v.get(k).and_then(|x| x.as_f64())
}
fn get_s(v: &Value, k: &str) -> Option<String> {
    v.get(k).and_then(|x| x.as_str()).map(String::from)
}

// Shore cards (src/shores.ts) live in the same graph as types shore / owed / who and rels aims / owes /
// waits-on; the board doesn't draw them until there's a design for it (12 Dec).
pub fn board(b: &Brain) -> Result<Value, String> {
    let c = b.db.lock().map_err(|e| e.to_string())?;
    let e = |e: rusqlite::Error| e.to_string();
    let nodes_raw = all(&c, "SELECT id, type, title, status, x, y FROM nodes WHERE type NOT IN ('shore','owed','who') ORDER BY rowid", vec![]).map_err(e)?;
    let sparks_raw = all(
        &c,
        "SELECT id, source, status, alive, collection, title, url, local_media, saved_at, seen_at, x, y FROM sparks WHERE status!='compost' ORDER BY rowid",
        vec![],
    )
    .map_err(e)?;
    let links_raw = all(&c, "SELECT src, dst, rel, by, confidence FROM links WHERE rel NOT IN ('aims','owes','waits-on') ORDER BY rowid", vec![]).map_err(e)?;
    let last = last_event(&c);
    let talked = crate::store::person_last(&c).unwrap_or_default();
    drop(c);

    let now = now_ms() as f64;
    let nodes: Vec<N> = nodes_raw
        .iter()
        .map(|n| N {
            id: get_s(n, "id").unwrap_or_default(),
            typ: get_s(n, "type").unwrap_or_default(),
            title: get_s(n, "title").unwrap_or_default(),
            status: get_s(n, "status"),
            fx: get_f(n, "x").zip(get_f(n, "y")),
        })
        .collect();
    let sparks: Vec<S> = sparks_raw
        .iter()
        .map(|s| {
            let status = get_s(s, "status").unwrap_or_else(|| "raw".into());
            let age = if status == "sprouted" {
                0.0
            } else {
                let t = get_s(s, "seen_at").or_else(|| get_s(s, "saved_at")).and_then(|t| parse_iso(&t)).map(|t| t as f64).unwrap_or(now);
                ((now - t) / (365.0 * DAY)).clamp(0.0, 1.0)
            };
            let thumb = s.get("local_media").and_then(|m| m.get(0)).and_then(|m| m.as_str()).map(|m| {
                let stem = m.rsplit_once('.').map(|(a, _)| a).unwrap_or(m);
                format!("{stem}.jpg")
            });
            let title: String = get_s(s, "title").or_else(|| get_s(s, "url")).unwrap_or_default().chars().take(160).collect();
            S {
                id: get_s(s, "id").unwrap_or_default(),
                source: get_s(s, "source").unwrap_or_default(),
                status,
                alive: s.get("alive").and_then(|a| a.as_i64()).unwrap_or(1) != 0,
                collection: get_s(s, "collection"),
                title,
                thumb,
                age,
                fx: get_f(s, "x").zip(get_f(s, "y")),
            }
        })
        .collect();

    let node_ix: HashMap<&str, usize> = nodes.iter().enumerate().map(|(i, n)| (n.id.as_str(), i)).collect();
    let spark_ix: HashMap<&str, usize> = sparks.iter().enumerate().map(|(i, s)| (s.id.as_str(), i)).collect();

    // ties: spark → [(node, weight)], in link order; node ↔ node springs
    let mut ties: Vec<Vec<(usize, f64)>> = vec![Vec::new(); sparks.len()];
    let mut tie_order: Vec<usize> = Vec::new();
    let mut nn: Vec<(usize, usize, f64)> = Vec::new();
    let mut links_out = Vec::with_capacity(links_raw.len());
    for l in &links_raw {
        let (Some(src), Some(dst)) = (get_s(l, "src"), get_s(l, "dst")) else { continue };
        let by_you = get_s(l, "by").as_deref() == Some("you");
        let conf = get_f(l, "confidence");
        let src_known = node_ix.contains_key(src.as_str()) || spark_ix.contains_key(src.as_str());
        let dst_known = node_ix.contains_key(dst.as_str()) || spark_ix.contains_key(dst.as_str());
        if !src_known || !dst_known {
            continue;
        }
        if let (Some(&si), Some(&di)) = (spark_ix.get(src.as_str()), node_ix.get(dst.as_str())) {
            let w = if by_you { 1.0 } else { conf.unwrap_or(0.5) };
            if ties[si].is_empty() {
                tie_order.push(si);
            }
            ties[si].push((di, w));
        } else if let (Some(&a), Some(&bb)) = (node_ix.get(src.as_str()), node_ix.get(dst.as_str())) {
            nn.push((a, bb, 1.0));
        }
        links_out.push(json!([src, dst, get_s(l, "rel"), if by_you { "you" } else { "claude" }, conf]));
    }

    // a spark's home is its strongest tie (projects win ties over threads); the rest only pull
    let mut count = vec![0usize; nodes.len()];
    let mut pair: HashMap<(usize, usize), f64> = HashMap::new();
    let mut pair_order: Vec<(usize, usize)> = Vec::new();
    for &si in &tie_order {
        let t = &mut ties[si];
        t.sort_by(|a, b| (b.1 * type_w(&nodes[b.0].typ)).partial_cmp(&(a.1 * type_w(&nodes[a.0].typ))).unwrap_or(std::cmp::Ordering::Equal));
        count[t[0].0] += 1;
        for i in 0..t.len() {
            for j in i + 1..t.len() {
                let (a, bb) = (t[i].0, t[j].0);
                let k = if nodes[a].id <= nodes[bb].id { (a, bb) } else { (bb, a) };
                let e = pair.entry(k).or_insert_with(|| {
                    pair_order.push(k);
                    0.0
                });
                *e += 0.15;
            }
        }
    }
    for k in &pair_order {
        nn.push((k.0, k.1, pair[k].min(2.0)));
    }

    // seed: projects on an outer ring, threads inside, others between
    struct P {
        x: f64,
        y: f64,
        r: f64,
        vx: f64,
        vy: f64,
        fixed: bool,
    }
    let mut p: Vec<P> = nodes
        .iter()
        .enumerate()
        .map(|(i, n)| {
            let ring = match n.typ.as_str() {
                "project" => 1800.0,
                "thread" => 900.0,
                _ => 1300.0,
            };
            let a = i as f64 * 2.399;
            let (x, y) = n.fx.unwrap_or((a.cos() * ring, a.sin() * ring));
            P { x, y, r: node_r(&n.typ, count[i]), vx: 0.0, vy: 0.0, fixed: n.fx.is_some() }
        })
        .collect();
    let mut temp = 1.0;
    for _ in 0..500 {
        for i in 0..p.len() {
            for j in i + 1..p.len() {
                let (mut dx, mut dy) = (p[j].x - p[i].x, p[j].y - p[i].y);
                let d = { let d = dx.hypot(dy); if d == 0.0 { 1.0 } else { d } };
                let min = p[i].r + p[j].r + 40.0;
                let f = if d < min { (min - d) * 0.5 } else { 4e5 / (d * d) };
                dx /= d;
                dy /= d;
                p[i].vx -= dx * f;
                p[i].vy -= dy * f;
                p[j].vx += dx * f;
                p[j].vy += dy * f;
            }
        }
        for &(a, bb, w) in &nn {
            let (dx, dy) = (p[bb].x - p[a].x, p[bb].y - p[a].y);
            let d = { let d = dx.hypot(dy); if d == 0.0 { 1.0 } else { d } };
            let rest = p[a].r + p[bb].r + 80.0;
            let f = (d - rest) * 0.02 * w;
            p[a].vx += dx / d * f;
            p[a].vy += dy / d * f;
            p[bb].vx -= dx / d * f;
            p[bb].vy -= dy / d * f;
        }
        for q in p.iter_mut() {
            q.vx -= q.x * 0.0015;
            q.vy -= q.y * 0.0015;
            if !q.fixed {
                q.x += (q.vx * 0.1 * temp).clamp(-60.0, 60.0);
                q.y += (q.vy * 0.1 * temp).clamp(-60.0, 60.0);
            }
            q.vx *= 0.5;
            q.vy *= 0.5;
        }
        temp *= 0.992;
    }
    // settle: just push overlapping clusters apart until none overlap
    for _ in 0..400 {
        let mut moved = false;
        for i in 0..p.len() {
            for j in i + 1..p.len() {
                let (mut dx, mut dy) = (p[j].x - p[i].x, p[j].y - p[i].y);
                let d = { let d = dx.hypot(dy); if d == 0.0 { 0.01 } else { d } };
                let min = p[i].r + p[j].r + 30.0;
                if d >= min {
                    continue;
                }
                let push = (min - d) / 2.0;
                dx /= d;
                dy /= d;
                moved = true;
                if !p[i].fixed {
                    p[i].x -= dx * push;
                    p[i].y -= dy * push;
                }
                if !p[j].fixed {
                    p[j].x += dx * push;
                    p[j].y += dy * push;
                }
            }
        }
        if !moved {
            break;
        }
    }

    // sparks: sunflower around home, the multi-tied ones facing their other ties
    let phi = std::f64::consts::PI * (3.0 - 5f64.sqrt());
    let mut spos: Vec<Option<(f64, f64)>> = vec![None; sparks.len()];
    let mut by_home: Vec<Vec<usize>> = vec![Vec::new(); nodes.len()];
    let mut home_order: Vec<usize> = Vec::new();
    for &si in &tie_order {
        let h = ties[si][0].0;
        if by_home[h].is_empty() {
            home_order.push(h);
        }
        by_home[h].push(si);
    }
    for &h in &home_order {
        let ids = &by_home[h];
        let (cx, cy) = (p[h].x, p[h].y);
        let inner = if nodes[h].typ == "project" { 100.0 } else { 70.0 };
        let k0 = (inner / (CARD * 0.62)).powi(2);
        let mut slots: Vec<(f64, f64, bool)> = (0..ids.len())
            .map(|i| {
                let k = i as f64 + k0;
                let r = CARD * 0.62 * k.sqrt();
                (cx + (k * phi).cos() * r, cy + (k * phi).sin() * r, true)
            })
            .collect();
        let outer = CARD * 0.62 * (ids.len() as f64 + k0).sqrt();
        let mut want: Vec<(usize, f64, f64, u8)> = ids
            .iter()
            .map(|&si| {
                let sprouted = sparks[si].status == "sprouted";
                let rest = &ties[si][1..];
                if rest.is_empty() {
                    return (si, cx, cy, if sprouted { 2 } else { 0 });
                }
                let (mut dx, mut dy) = (0.0, 0.0);
                for &(n, w) in rest {
                    let d = { let d = (p[n].x - cx).hypot(p[n].y - cy); if d == 0.0 { 1.0 } else { d } };
                    dx += (p[n].x - cx) / d * w;
                    dy += (p[n].y - cy) / d * w;
                }
                let d = { let d = dx.hypot(dy); if d == 0.0 { 1.0 } else { d } };
                (si, cx + dx / d * outer, cy + dy / d * outer, 1 + if sprouted { 2 } else { 0 })
            })
            .collect();
        want.sort_by(|a, b| b.3.cmp(&a.3));
        for (si, wx, wy, _) in want {
            let mut best = usize::MAX;
            let mut bd = f64::INFINITY;
            for (i, s) in slots.iter().enumerate() {
                if s.2 {
                    let d = (s.0 - wx).powi(2) + (s.1 - wy).powi(2);
                    if d < bd {
                        bd = d;
                        best = i;
                    }
                }
            }
            if best != usize::MAX {
                slots[best].2 = false;
                spos[si] = Some((slots[best].0, slots[best].1));
            }
        }
    }

    // the drift: untied sparks in piles by where you saved them
    let (mut min_x, mut max_x, mut min_y, mut max_y) = (f64::INFINITY, f64::NEG_INFINITY, f64::INFINITY, f64::NEG_INFINITY);
    for q in &p {
        min_x = min_x.min(q.x);
        max_x = max_x.max(q.x);
        min_y = min_y.min(q.y);
        max_y = max_y.max(q.y);
    }
    for (x, y) in spos.iter().flatten() {
        min_x = min_x.min(*x);
        max_x = max_x.max(*x);
        min_y = min_y.min(*y);
        max_y = max_y.max(*y);
    }
    if !min_x.is_finite() {
        (min_x, max_x, max_y) = (0.0, 0.0, 0.0);
    }
    let mut piles: Vec<(String, String, String, Vec<usize>)> = Vec::new();
    let mut pile_ix: HashMap<String, usize> = HashMap::new();
    for (si, s) in sparks.iter().enumerate() {
        if !ties[si].is_empty() {
            continue;
        }
        let label = s.collection.clone().unwrap_or_else(|| src_name(&s.source).to_string());
        let key = format!("{}::{}", s.source, label);
        let i = *pile_ix.entry(key.clone()).or_insert_with(|| {
            piles.push((key, label, s.source.clone(), Vec::new()));
            piles.len() - 1
        });
        piles[i].3.push(si);
    }
    piles.sort_by(|a, b| b.3.len().cmp(&a.3.len()));
    let mut spile = vec![-1i64; sparks.len()];
    let mut piles_out = Vec::new();
    let width = 4000f64.max(max_x - min_x);
    let (mut px, mut py, mut row_h) = (min_x, max_y + 700.0, 0.0f64);
    for (pi, (_, label, source, list)) in piles.iter().enumerate() {
        let r = CARD * 0.66 * (list.len() as f64).sqrt() + 40.0;
        if px + 2.0 * r > min_x + width && px > min_x {
            px = min_x;
            py += row_h + 140.0;
            row_h = 0.0;
        }
        let (cx, cy) = (px + r, py + r);
        for (i, &si) in list.iter().enumerate() {
            let rr = CARD * 0.66 * (i as f64 + 0.5).sqrt();
            let a = i as f64 * 2.39996;
            spos[si] = Some((cx + a.cos() * rr, cy + a.sin() * rr));
            spile[si] = pi as i64;
        }
        piles_out.push(json!({ "label": label, "source": source, "n": list.len(), "x": cx, "y": cy - r - 36.0 }));
        px += 2.0 * r + 120.0;
        row_h = row_h.max(2.0 * r);
    }
    // sparks you placed by hand keep their place
    for (si, s) in sparks.iter().enumerate() {
        if let Some(f) = s.fx {
            spos[si] = Some(f);
        }
    }

    let nodes_out: Vec<Value> = nodes
        .iter()
        .enumerate()
        .map(|(i, n)| json!({ "id": n.id, "type": n.typ, "title": n.title, "status": n.status, "x": p[i].x, "y": p[i].y,
            "days": talked.get(&n.id).map(|d| d.round()) }))
        .collect();
    let sparks_out: Vec<Value> = sparks
        .iter()
        .enumerate()
        .map(|(i, s)| {
            let (x, y) = spos[i].unwrap_or((min_x, max_y + 400.0));
            json!({ "id": s.id, "x": (x * 10.0).round() / 10.0, "y": (y * 10.0).round() / 10.0, "s": s.source, "st": s.status,
                "a": s.alive, "g": (s.age * 100.0).round() / 100.0, "t": s.thumb, "ti": s.title, "p": spile[i] })
        })
        .collect();
    Ok(json!({
        "nodes": nodes_out,
        "sparks": sparks_out,
        "links": links_out,
        "piles": piles_out,
        "drift": { "x": min_x, "y": max_y + 420.0 },
        "last": last,
    }))
}
