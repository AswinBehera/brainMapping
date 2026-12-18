// Write Claude's sorting pass back into the map. Input (see SORTING.md):
//
// { "nodes":  [{ "id": "thread:shaders", "type": "thread", "title": "Shaders", "body": "…" }],
//   "sparks": [{ "id": "ar_…", "kind": "tool", "summary": "…", "reading": "…", "question": "…",
//                "tags": ["…"], "links": [{ "to": "project:boita", "rel": "feeds", "confidence": 0.7, "note": "…" }] }] }

import { open, upsertNode, upsertSpark, link, log, sparkId, type NodeType, type Rel, type SparkIn } from "./db.ts";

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

/** Graft a batch of nodes, sparks and links in one go (used for sources read through an MCP, like Notion).
 *  { nodes: [{id,type,title,body,origin,status}], sparks: [SparkIn & {ties?: [{to,rel,by?,confidence?,note?}]}],
 *    links: [{src,dst,rel,by?,confidence?,note?}] } */
export function graft(input: {
  nodes?: { id: string; type: NodeType; title: string; body?: string; origin?: string; status?: string }[];
  sparks?: (SparkIn & { ties?: { to: string; rel: Rel; by?: "you" | "claude"; confidence?: number; note?: string }[]; status?: string;
    kind?: string; summary?: string; reading?: string; question?: string })[];
  links?: { src: string; dst: string; rel: Rel; by?: "you" | "claude"; confidence?: number; note?: string }[];
}) {
  const d = open();
  let nodes = 0, sparks = 0, links = 0;
  const missing: string[] = [];
  const exists = (id: string) => !!(d.prepare("SELECT 1 FROM nodes WHERE id=?").get(id) || d.prepare("SELECT 1 FROM sparks WHERE id=?").get(id));
  d.exec("BEGIN");
  try {
    for (const n of input.nodes ?? []) { upsertNode(n); nodes++; }
    for (const s of input.sparks ?? []) {
      const { ties, status, kind, summary, reading, question, ...sp } = s;
      // a bare {source, source_id} only ties an existing spark; it never creates an empty one
      if (!sp.url && !sp.title && !sp.text && !d.prepare("SELECT 1 FROM sparks WHERE id=?").get(sparkId(sp.source, sp.source_id))) {
        missing.push(`${sp.source}:${sp.source_id}`); continue;
      }
      const r = upsertSpark(sp); sparks++;
      if (kind || summary || reading || question)
        d.prepare("UPDATE sparks SET kind=coalesce(?,kind), summary=coalesce(?,summary), reading=coalesce(?,reading), question=coalesce(?,question) WHERE id=?")
          .run(kind ?? null, summary ?? null, reading ?? null, question ?? null, r.id);
      if (status) d.prepare("UPDATE sparks SET status=? WHERE id=? AND status='raw'").run(status, r.id);
      for (const t of ties ?? []) { if (!exists(t.to)) { missing.push(t.to); continue; } link(r.id, t.to, t.rel, t.by ?? "claude", t.confidence, t.note); links++; }
    }
    for (const l of input.links ?? []) {
      if (!exists(l.src) || !exists(l.dst)) { missing.push(`${l.src}→${l.dst}`); continue; }
      link(l.src, l.dst, l.rel, l.by ?? "claude", l.confidence, l.note); links++;
    }
    d.exec("COMMIT");
  } catch (e) { d.exec("ROLLBACK"); throw e; }
  return { nodes, sparks, links, missing };
}
