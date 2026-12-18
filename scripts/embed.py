# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["fastembed>=0.4", "numpy"]
# ///
"""Embed every spark and node on the board, locally (BAAI/bge-small-en-v1.5 via fastembed, ONNX on the CPU).
Vectors are cached in data/brain.db (table embeddings), keyed by a hash of the text, so reruns only embed changes.
   uv run scripts/embed.py
"""
import hashlib, json, sqlite3, sys, time
from pathlib import Path
import numpy as np
from fastembed import TextEmbedding

MODEL = "BAAI/bge-small-en-v1.5"
DB = Path(__file__).resolve().parent.parent / "data" / "brain.db"

def spark_text(r):
    tags = ", ".join(json.loads(r["tags"] or "[]"))
    raw = json.loads(r["raw"] or "{}") if r["source"] == "instagram" else {}
    hashtags = " ".join("#" + h for h in raw.get("hashtags", []))
    parts = [r["title"], r["summary"], r["reading"], (r["text"] or "")[:1200], hashtags, tags,
             (r["collection"] or "").split(" / ", 1)[-1], r["author"]]
    return "\n".join(p for p in parts if p and p.strip())

def node_text(r):
    return f'{r["title"]}\n{(r["body"] or "")[:1500]}'

def main():
    d = sqlite3.connect(DB); d.row_factory = sqlite3.Row
    d.execute("CREATE TABLE IF NOT EXISTS embeddings (id TEXT PRIMARY KEY, model TEXT NOT NULL, sha TEXT NOT NULL, vec BLOB NOT NULL)")
    items = [(r["id"], spark_text(r)) for r in d.execute("SELECT * FROM sparks WHERE status!='compost'")]
    items += [(r["id"], node_text(r)) for r in d.execute("SELECT * FROM nodes")]
    have = {r["id"]: r["sha"] for r in d.execute("SELECT id, sha FROM embeddings WHERE model=?", (MODEL,))}
    todo = [(i, t, hashlib.sha1(t.encode()).hexdigest()) for i, t in items]
    todo = [x for x in todo if have.get(x[0]) != x[2]]
    print(f"{len(items)} items, {len(todo)} to embed", flush=True)
    if todo:
        t0 = time.time()
        m = TextEmbedding(MODEL)
        vecs = list(m.embed([t for _, t, _ in todo], batch_size=64))
        d.executemany("INSERT OR REPLACE INTO embeddings VALUES (?,?,?,?)",
                      [(i, MODEL, sha, np.asarray(v, dtype=np.float32).tobytes()) for (i, _, sha), v in zip(todo, vecs)])
        d.commit()
        print(f"embedded {len(todo)} in {time.time() - t0:.1f}s", flush=True)

if __name__ == "__main__":
    main()
