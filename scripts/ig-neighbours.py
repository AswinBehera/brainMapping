# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["numpy"]
# ///
"""How do the Instagram saves connect to the rest of the board? Uses the vectors from scripts/embed.py.
For each Instagram post: its nearest non-Instagram saves, and a score for every project/thread/candidate/thought,
blending (a) how close the post is to the node's own text and (b) a vote by its nearest neighbours that are tied to that node.
   uv run scripts/ig-neighbours.py <out.json>
"""
import json, sqlite3, sys
from collections import defaultdict
from pathlib import Path
import numpy as np

DB = Path(__file__).resolve().parent.parent / "data" / "brain.db"
K = 12
d = sqlite3.connect(DB); d.row_factory = sqlite3.Row
vec = {r["id"]: np.frombuffer(r["vec"], dtype=np.float32) for r in d.execute("SELECT id, vec FROM embeddings")}
sparks = {r["id"]: dict(r) for r in d.execute("SELECT id, source, title, collection, status FROM sparks WHERE status!='compost'")}
nodes = {r["id"]: dict(r) for r in d.execute("SELECT id, type, title FROM nodes")}
ties = defaultdict(list)  # spark -> [(node, weight)]
for r in d.execute("SELECT src, dst, by, confidence FROM links"):
    if r["src"] in sparks and r["dst"] in nodes and sparks[r["src"]]["source"] != "instagram":
        ties[r["src"]].append((r["dst"], 1.0 if r["by"] == "you" else (r["confidence"] or 0.5)))

ig = [i for i, s in sparks.items() if s["source"] == "instagram" and i in vec]
other = [i for i, s in sparks.items() if s["source"] != "instagram" and i in vec]
nid = [n for n in nodes if n in vec]
def norm(m): return m / np.linalg.norm(m, axis=1, keepdims=True)
IG, OT, ND = norm(np.stack([vec[i] for i in ig])), norm(np.stack([vec[i] for i in other])), norm(np.stack([vec[n] for n in nid]))
S_ot, S_nd, S_ig = IG @ OT.T, IG @ ND.T, IG @ IG.T

out = []
for a, i in enumerate(ig):
    nn = np.argsort(-S_ot[a])[:K]
    vote = defaultdict(float); tot = 0.0
    for j in nn:
        w = float(S_ot[a, j]) ** 4; tot += w
        for n, tw in ties.get(other[j], []): vote[n] += w * tw
    scores = {}
    for b, n in enumerate(nid):
        knn = vote.get(n, 0.0) / tot if tot else 0.0
        scores[n] = 0.5 * float(S_nd[a, b]) + 0.5 * knn
    top = sorted(scores.items(), key=lambda x: -x[1])[:3]
    sim_ig = np.argsort(-S_ig[a])[1:4]
    out.append({"id": i, "title": sparks[i]["title"], "collection": sparks[i]["collection"],
                "nodes": [{"id": n, "title": nodes[n]["title"], "type": nodes[n]["type"], "score": round(s, 3),
                           "direct": round(float(S_nd[a, nid.index(n)]), 3), "vote": round(vote.get(n, 0) / tot, 3)} for n, s in top],
                "near": [{"id": other[j], "source": sparks[other[j]]["source"], "title": sparks[other[j]]["title"][:90],
                          "sim": round(float(S_ot[a, j]), 3)} for j in nn[:4]],
                "near_ig": [{"id": ig[j], "title": sparks[ig[j]]["title"][:90], "sim": round(float(S_ig[a, j]), 3)} for j in sim_ig]})
json.dump(out, open(sys.argv[1], "w"), ensure_ascii=False, indent=1)
best = np.array([o["nodes"][0]["score"] for o in out])
print("posts", len(out), "best-score percentiles 10/25/50/75/90:", np.percentile(best, [10, 25, 50, 75, 90]).round(3))
print("nearest-save source mix:", dict(sorted(defaultdict(int, {}).items())))
mix = defaultdict(int)
for o in out: mix[o["near"][0]["source"]] += 1
print(dict(mix))
