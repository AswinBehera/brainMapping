// Obsidian + the site's project notes: these are *your* words, so they become
// nodes (projects, threads, thoughts, candidates), not sparks. Links you put
// inside a note become sparks tied to that note, drawn by you.
//
//   project/<x> tag      → project node
//   topic/<x> tag        → thread node (a learning thread)
//   type/project note    → the project node itself (note body attached)
//   type/idea note       → candidate (a project that hasn't started)
//   other notes          → thought
//   type/reference notes → not a node; only their links are read

import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename } from "node:path";
import { open, upsertNode, ensureNode, upsertSpark, link, slug, type NodeType } from "../db.ts";

export const VAULT = process.env.OBSIDIAN_VAULT ?? join(homedir(), "Thoughts/vault-obs/SolitarySpace");
export const SITE_TODO = join(homedir(), "thoughts/solitaryfunc_fyi/todo");

// Vault project tags that are the same project as a site note under another name.
const ALIAS: Record<string, string> = { "bbsr-arg": "sutradhar", solitaryfunc: "solitaryfunc-site" };
export const projectId = (tag: string) => `project:${ALIAS[tag] ?? tag}`;

function frontmatter(src: string): { fm: Record<string, string | string[]>; body: string } {
  const m = src.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { fm: {}, body: src };
  const fm: Record<string, string | string[]> = {};
  let key = "";
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^([\w-]+):\s*(.*)$/);
    if (kv) { key = kv[1]; fm[key] = kv[2] ? kv[2].replace(/^["']|["']$/g, "") : []; continue; }
    const li = line.match(/^\s+-\s+(.*)$/);
    if (li && key) { const v = fm[key]; (Array.isArray(v) ? v : (fm[key] = [])).push(li[1].replace(/^["']|["']$/g, "")); }
  }
  return { fm, body: src.slice(m[0].length) };
}

// Notes whose links are a pipeline, not ideas.
const SKIP_LINKS = /Job Leads$/;

const URL_RE = /https?:\/\/[^\s)>\]|"'`]+/g;

/** Site notes in ~/thoughts/solitaryfunc_fyi/todo: the canonical list of your projects. */
export function ingestSiteProjects(dir = SITE_TODO) {
  if (!existsSync(dir)) return { source: "site-notes", added: 0 };
  let n = 0;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".md") || f === "README.md") continue;
    const { fm, body } = frontmatter(readFileSync(join(dir, f), "utf8"));
    const title = (fm.project as string) || basename(f, ".md");
    const pitch = body.trim().replace(/^#.*\n/, "").trim().split("\n\n")[0]?.trim() ?? null;
    upsertNode({ id: `project:${basename(f, ".md")}`, type: "project", title, body: pitch,
      origin: join(dir, f), status: (fm.status as string) || null });
    n++;
  }
  return { source: "site-notes", added: n };
}

export function ingestObsidian(vault = VAULT) {
  let notes = 0, sparks = 0;
  for (const f of readdirSync(vault)) {
    if (!f.endsWith(".md")) continue;
    const path = join(vault, f);
    const src = readFileSync(path, "utf8");
    const { fm, body } = frontmatter(src);
    const tags = (Array.isArray(fm.tags) ? fm.tags : []) as string[];
    const type = tags.find((t) => t.startsWith("type/"))?.slice(5);
    const projects = tags.filter((t) => t.startsWith("project/")).map((t) => t.slice(8));
    const topics = tags.filter((t) => t.startsWith("topic/")).map((t) => t.slice(6));
    const title = basename(f, ".md");
    const excerpt = body.replace(/^#.*\n/gm, "").trim().slice(0, 600) || null;

    for (const p of projects) ensureNode(projectId(p), "project", p.replace(/-/g, " "));
    for (const t of topics) ensureNode(`thread:${t}`, "thread", t.replace(/-/g, " "));

    let nodeId: string | null = null;
    if (type !== "reference") {
      let nt: NodeType = "thought";
      if (type === "project") nt = "project";
      else if (type === "idea") nt = "candidate";
      nodeId = nt === "project"
        ? (projects.length === 1 ? projectId(projects[0]) : `project:${slug(title)}`)
        : `${nt}:${slug(title)}`;
      // A project note keeps the project's (tag) id but lends it its real title and text.
      // Site notes name your projects; a vault note about one only fills in what's missing.
      const ex = open().prepare("SELECT origin, body FROM nodes WHERE id=?").get(nodeId) as { origin: string | null; body: string | null } | undefined;
      if (ex?.origin?.startsWith(SITE_TODO)) { if (!ex.body) upsertNode({ id: nodeId, type: nt, title: (open().prepare("SELECT title FROM nodes WHERE id=?").get(nodeId) as { title: string }).title, body: excerpt }); }
      else upsertNode({ id: nodeId, type: nt, title, body: excerpt, origin: path });
      notes++;
      for (const p of projects) if (projectId(p) !== nodeId) link(nodeId, projectId(p), "grew", "you");
      for (const t of topics) link(nodeId, `thread:${t}`, "related", "you");
    }

    if (SKIP_LINKS.test(title)) continue;
    const urls = [...new Set(body.match(URL_RE) ?? [])].map((u) => u.replace(/[.,;:]+$/, ""));
    for (const url of urls) {
      // The line the link sits on is the closest thing to why you saved it.
      const line = body.split("\n").find((l) => l.includes(url))?.replace(url, "").replace(/[\[\]()*_`>-]+/g, " ").trim();
      const r = upsertSpark({
        source: "obsidian", source_id: `${f}::${url}`, url,
        title: line && line.length > 3 ? line.slice(0, 140) : url,
        text: line || null, collection: title,
        saved_at: new Date(statSync(path).birthtimeMs).toISOString(),
      });
      if (r.isNew) sparks++;
      if (nodeId) {
        const rel = nodeId.startsWith("project:") || nodeId.startsWith("candidate:") ? "feeds" : "sparked";
        link(r.id, nodeId, rel, "you", 1, `linked in “${title}”`);
      }
    }
  }
  return { source: "obsidian", notes, added: sparks };
}
