// Compact sorting format, one spark per line, for big passes:
//
//   id|kind|ties|summary|question
//   yo_123|technique|T:godot:t:8,P:serverbound:f:5|Godot dialogue addon|
//
// ties: <P|T|C|H>:<slug>:<f|t|m|s|r>:<confidence 1-9>
//   P project · T thread · C candidate · H thought
//   f feeds · t teaches · m member · s sparked · r related
// Lines starting with "node|" declare nodes:  node|thread:slug|Title|body

const PREFIX: Record<string, string> = { P: "project:", T: "thread:", C: "candidate:", H: "thought:" };
const REL: Record<string, string> = { f: "feeds", t: "teaches", m: "member", s: "sparked", r: "related" };

export function parseCompact(src: string) {
  const nodes: { id: string; type: string; title: string; body?: string }[] = [];
  const sparks: Record<string, unknown>[] = [];
  for (const raw of src.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const f = line.split("|");
    if (f[0] === "node") { nodes.push({ id: f[1], type: f[1].split(":")[0], title: f[2], body: f[3] || undefined }); continue; }
    const [id, kind, ties, summary, question] = f;
    sparks.push({
      id, kind: kind || undefined, summary: summary || undefined, question: question || undefined,
      links: (ties || "").split(",").filter(Boolean).map((t) => {
        const [p, slug, r, c] = t.split(":");
        return { to: PREFIX[p] + slug, rel: REL[r] ?? "related", confidence: Number(c ?? 5) / 10 };
      }),
    });
  }
  return { nodes, sparks };
}
