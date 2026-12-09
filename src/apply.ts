// Write Claude's sorting pass back into the map. Input (see SORTING.md):
//
// { "nodes":  [{ "id": "thread:shaders", "type": "thread", "title": "Shaders", "body": "…" }],
//   "sparks": [{ "id": "ar_…", "kind": "tool", "summary": "…", "reading": "…", "question": "…",
//                "tags": ["…"], "links": [{ "to": "project:boita", "rel": "feeds", "confidence": 0.7, "note": "…" }] }] }

import { open, upsertNode, link, log, type NodeType, type Rel } from "./db.ts";

type In = {
  nodes?: { id?: string; type: NodeType; title: string; body?: string }[];
  sparks?: { id: string; kind?: string; summary?: string; reading?: string; question?: string; tags?: string[];
    status?: string; links?: { to: string; rel: Rel; confidence?: number; note?: string }[] }[];
};

export function applyReadings(input: In) {
  const d = open();
  let nodes = 0, sparks = 0, links = 0, missing: string[] = [];
  d.exec("BEGIN");
  try {
    for (const n of input.nodes ?? []) { upsertNode({ ...n, origin: n.id?.startsWith("candidate:") ? "claude" : null }); nodes++; }
    for (const s of input.sparks ?? []) {
      const r = d.prepare(`UPDATE sparks SET kind=coalesce(?,kind), summary=coalesce(?,summary), reading=coalesce(?,reading),
        question=coalesce(?,question), tags=coalesce(?,tags),
        status=CASE WHEN status IN ('raw') THEN coalesce(?, 'read') ELSE status END WHERE id=?`)
        .run(s.kind ?? null, s.summary ?? null, s.reading ?? null, s.question ?? null,
          s.tags ? JSON.stringify(s.tags) : null, s.status ?? null, s.id);
      if (!r.changes) { missing.push(s.id); continue; }
      sparks++;
      for (const l of s.links ?? []) {
        if (!d.prepare("SELECT 1 FROM nodes WHERE id=?").get(l.to)) { missing.push(l.to); continue; }
        link(s.id, l.to, l.rel, "claude", l.confidence, l.note); links++;
      }
      log("spark.read", s.id);
    }
    d.exec("COMMIT");
  } catch (e) { d.exec("ROLLBACK"); throw e; }
  return { nodes, sparks, links, missing };
}
