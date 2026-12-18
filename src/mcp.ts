// brainMapping as an MCP server (stdio), so any Claude Code session — including
// Boita's boats — can read your map and write thoughts back into it.
//
//   claude mcp add brainmapping -- node /Users/…/brainMapping/src/mcp.ts
//
// No SDK: MCP over stdio is newline-delimited JSON-RPC 2.0.

import { createInterface } from "node:readline";
import { open, upsertSpark, upsertNode, link, now, parseRow, type Rel } from "./db.ts";
import { analyse, render } from "./shores.ts";

const d = open();
const LIGHT = "id, source, url, title, summary, reading, kind, collection, status, saved_at";

const tools = [
  { name: "search_sparks", description: "Full-text search over everything Aswin has saved (X, YouTube, Pinterest, Arc, Obsidian…), with Claude's reading of each. Use before designing something to find references he already collected.",
    inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "number" } }, required: ["query"] },
    run: (a: { query: string; limit?: number }) => {
      const q = a.query.split(/\s+/).filter(Boolean).map((w) => `"${w.replace(/"/g, "")}"*`).join(" OR ");
      return d.prepare(`SELECT ${LIGHT.split(", ").map((c) => "s." + c).join(", ")} FROM sparks_fts f JOIN sparks s ON s.rowid=f.rowid
        WHERE sparks_fts MATCH ? AND s.status!='compost' ORDER BY rank LIMIT ?`).all(q, a.limit ?? 20);
    } },
  { name: "list_nodes", description: "List Aswin's projects, learning threads, candidate projects and thoughts on the map, with how many saves feed each.",
    inputSchema: { type: "object", properties: { type: { type: "string", enum: ["project", "thread", "candidate", "thought", "person"] } } },
    run: (a: { type?: string }) => d.prepare(`SELECT n.id, n.type, n.title, n.status, (SELECT count(*) FROM links l WHERE l.dst=n.id) AS ties
      FROM nodes n ${a.type ? "WHERE n.type=?" : ""} ORDER BY ties DESC`).all(...(a.type ? [a.type] : [])) },
  { name: "get_node", description: "One project/thread/thought with its description and every save tied to it (strongest first). Use to load a project's references, e.g. get_node('project:boita').",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    run: (a: { id: string }) => {
      const n = d.prepare("SELECT * FROM nodes WHERE id=?").get(a.id);
      if (!n) return { error: "no such node; call list_nodes" };
      const sparks = d.prepare(`SELECT ${LIGHT.split(", ").map((c) => "s." + c).join(", ")}, l.rel, l.by, l.confidence
        FROM links l JOIN sparks s ON s.id=l.src WHERE l.dst=? ORDER BY l.by DESC, l.confidence DESC LIMIT 200`).all(a.id);
      const nodes = d.prepare(`SELECT l.rel, n.id, n.title, n.type FROM links l JOIN nodes n ON n.id = CASE WHEN l.src=? THEN l.dst ELSE l.src END
        WHERE (l.src=? OR l.dst=?) AND n.id != ?`).all(a.id, a.id, a.id, a.id);
      return { ...n, sparks, nodes };
    } },
  { name: "people", description: "Who helps Aswin's projects and who he is bringing along (from his WhatsApp chats): each person with who they are to his work, the projects they help, the ones he's nurturing them for, message counts and when they last talked. Pass project to get only the people around one project, e.g. people({project:'project:serverbound'}).",
    inputSchema: { type: "object", properties: { project: { type: "string" } } },
    run: (a: { project?: string }) => {
      const ppl = d.prepare(`SELECT id, title, body FROM nodes WHERE type='person' ${a.project ? "AND id IN (SELECT src FROM links WHERE dst=? AND rel IN ('helps','nurturing'))" : ""} ORDER BY title`)
        .all(...(a.project ? [a.project] : [])) as { id: string }[];
      return ppl.map((p) => ({
        ...p,
        helps: d.prepare("SELECT l.dst AS id, n.title, l.by, l.confidence, l.note FROM links l JOIN nodes n ON n.id=l.dst WHERE l.src=? AND l.rel='helps'").all(p.id),
        nurturing: d.prepare("SELECT l.dst AS id, n.title, l.by, l.confidence, l.note FROM links l JOIN nodes n ON n.id=l.dst WHERE l.src=? AND l.rel='nurturing'").all(p.id),
        their_messages: (d.prepare("SELECT count(*) n FROM messages WHERE person=?").get(p.id) as { n: number }).n,
        last_heard: (d.prepare("SELECT max(at) t FROM messages WHERE person=?").get(p.id) as { t: string | null }).t,
      }));
    } },
  { name: "shores", description: "Where Aswin's projects stand against their shores (the point each is feasible and used completely by one person), from the shore cards he marked: what each still owes and who it waits on, the bottlenecks across projects, the one action that pulls the most boats ashore, hoard pressure, drift, loops and possible merges. Pass project (e.g. 'project:datafolks') for one project's owed list. Read this before planning work on a project.",
    inputSchema: { type: "object", properties: { project: { type: "string" }, format: { type: "string", enum: ["text", "json"] } } },
    run: (a: { project?: string; format?: string }) => {
      const x = analyse();
      return a.format === "json" ? (a.project ? { ...x, nearest: x.nearest.filter((n) => n.project === a.project) } : x) : render(x, a.project);
    } },
  { name: "get_spark", description: "One save in full, with its ties.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    run: (a: { id: string }) => {
      const s = d.prepare("SELECT * FROM sparks WHERE id=?").get(a.id) as Record<string, unknown> | undefined;
      return s ? { ...parseRow(s), links: d.prepare("SELECT dst, rel, by, confidence FROM links WHERE src=?").all(a.id) } : { error: "not found" };
    } },
  { name: "add_spark", description: "Save a new reference onto the map (a link, an image URL, a quote) and optionally tie it to a node. Saved as from Claude unless Aswin asked for it.",
    inputSchema: { type: "object", properties: { url: { type: "string" }, title: { type: "string" }, text: { type: "string" },
      to: { type: "string", description: "node id, e.g. project:boita" }, rel: { type: "string" } }, required: ["title"] },
    run: (a: { url?: string; title: string; text?: string; to?: string; rel?: Rel }) => {
      const r = upsertSpark({ source: "manual", source_id: a.url ?? `${now()}:${a.title}`, url: a.url, title: a.title, text: a.text, collection: "added by an agent" });
      if (a.to) link(r.id, a.to, a.rel ?? "feeds", "claude", 0.7);
      return { id: r.id };
    } },
  { name: "add_thought", description: "Write down a thought Aswin said (in his words, not a summary), tied to the saves that sparked it and the project it moves. This is how a session's insight lands on his map.",
    inputSchema: { type: "object", properties: { text: { type: "string" }, sparks: { type: "array", items: { type: "string" } }, to: { type: "string" } }, required: ["text"] },
    run: (a: { text: string; sparks?: string[]; to?: string }) => {
      const id = upsertNode({ id: `thought:${Date.now().toString(36)}`, type: "thought", title: a.text.split(/[.\n!?]/)[0].slice(0, 80), body: a.text, origin: "mcp" });
      for (const s of a.sparks ?? []) { link(s, id, "sparked", "you"); d.prepare("UPDATE sparks SET status='sprouted' WHERE id=?").run(s); }
      if (a.to) link(id, a.to, "grew", "you");
      return { id };
    } },
];

const send = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\n");

createInterface({ input: process.stdin }).on("line", (line) => {
  let m: { id?: number | string; method: string; params?: Record<string, any> };
  try { m = JSON.parse(line); } catch { return; }
  const reply = (result: unknown) => m.id !== undefined && send({ jsonrpc: "2.0", id: m.id, result });
  switch (m.method) {
    case "initialize":
      return reply({ protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} },
        serverInfo: { name: "brainmapping", version: "0.1.0" },
        instructions: "Aswin's map of everything he has saved and thought, tied to his projects. Search it for references before designing; write his own insights back with add_thought." });
    case "tools/list":
      return reply({ tools: tools.map(({ run, ...t }) => t) });
    case "tools/call": {
      const t = tools.find((x) => x.name === m.params?.name);
      try {
        const out = t ? t.run((m.params?.arguments ?? {}) as never) : { error: "unknown tool" };
        return reply({ content: [{ type: "text", text: JSON.stringify(out, null, 1) }] });
      } catch (e) {
        return reply({ content: [{ type: "text", text: String(e) }], isError: true });
      }
    }
    case "ping": return reply({});
    default:
      if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not found" } });
  }
});
