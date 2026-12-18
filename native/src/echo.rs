//! Echoes: the saves nearest in meaning to a save, from the vectors `scripts/embed.py` writes
//! (table `embeddings`, BAAI/bge-small-en-v1.5). Loaded once, reloaded when the table changes size.

use crate::store::Brain;
use std::sync::Mutex;

struct Cache { n: i64, ids: Vec<String>, vecs: Vec<f32>, dim: usize }
static CACHE: Mutex<Option<Cache>> = Mutex::new(None);

fn load(b: &Brain) -> Result<Option<Cache>, String> {
    let db = b.db.lock().map_err(|e| e.to_string())?;
    let n: i64 = match db.query_row("SELECT count(*) FROM embeddings", [], |r| r.get(0)) { Ok(n) => n, Err(_) => return Ok(None) };
    let mut st = db
        .prepare("SELECT e.id, e.vec FROM embeddings e JOIN sparks s ON s.id = e.id WHERE s.status != 'compost'")
        .map_err(|e| e.to_string())?;
    let (mut ids, mut vecs, mut dim) = (Vec::new(), Vec::new(), 0);
    let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?))).map_err(|e| e.to_string())?;
    for row in rows.flatten() {
        let v: Vec<f32> = row.1.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect();
        if dim == 0 { dim = v.len() }
        if v.len() != dim { continue }
        let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt().max(1e-6);
        vecs.extend(v.iter().map(|x| x / norm));
        ids.push(row.0);
    }
    Ok(Some(Cache { n, ids, vecs, dim }))
}

pub fn near(b: &Brain, id: &str, k: usize) -> Result<Vec<(String, f32)>, String> {
    let n: i64 = {
        let db = b.db.lock().map_err(|e| e.to_string())?;
        db.query_row("SELECT count(*) FROM embeddings", [], |r| r.get(0)).unwrap_or(-1)
    };
    if n < 0 { return Ok(vec![]) }
    let mut cache = CACHE.lock().map_err(|e| e.to_string())?;
    if cache.as_ref().map(|c| c.n) != Some(n) { *cache = load(b)? }
    let Some(c) = cache.as_ref() else { return Ok(vec![]) };
    let Some(i) = c.ids.iter().position(|x| x == id) else { return Ok(vec![]) };
    let q = &c.vecs[i * c.dim..(i + 1) * c.dim];
    let mut best: Vec<(usize, f32)> = (0..c.ids.len())
        .filter(|&j| j != i)
        .map(|j| (j, c.vecs[j * c.dim..(j + 1) * c.dim].iter().zip(q).map(|(a, b)| a * b).sum()))
        .collect();
    // take the closest 64, then skip near-copies of something already picked (the same note saved twice)
    let pool = 64.min(best.len());
    if pool > 0 { best.select_nth_unstable_by(pool - 1, |a, b| b.1.total_cmp(&a.1)); }
    best.truncate(pool);
    best.sort_by(|a, b| b.1.total_cmp(&a.1));
    let row = |j: usize| &c.vecs[j * c.dim..(j + 1) * c.dim];
    let mut picked: Vec<(usize, f32)> = Vec::new();
    for (j, s) in best {
        if picked.len() == k { break }
        if picked.iter().all(|&(p, _)| row(p).iter().zip(row(j)).map(|(a, b)| a * b).sum::<f32>() < 0.94) { picked.push((j, s)) }
    }
    let best = picked;
    Ok(best.into_iter().map(|(j, s)| (c.ids[j].clone(), s)).collect())
}
