// Shores: where each project is heading, what still stands between it and
// there, and the graph analysis over all of it (Boita's graph engine, step 2).
//
// The cards in data/shores/*.md are the truth; this file reads them into the
// graph and analyses the graph. Only cards you've marked count: `draft` cards
// stay out until their status changes (README in data/shores).
//
//   shore:<project>          type "shore"  status = the card's status
//   owed:<project>/<n>       type "owed"   status open | done
//   who:you · who:login · who:outside/<name>   type "who" (anyone not on the board)
//
//   project → shore   aims
//   project → owed    owes       note = before | first | publish | after
//   owed → person/who/project    waits-on   note = "Claude can build it" when the card says so
//   project → who     waits-on   (a paused project, chained to what it waits on)
//
// Analysis needs no trained model (one person's history is too small for one):
// nearest shore, bottlenecks, the one rope, hoard pressure, drift, loops, merges.

import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import { createHash } from "node:crypto";
import { open, DATA, now, log, slug } from "./db.ts";

export const SHORES = join(DATA, "shores");
export const SHORE_TYPES = ["shore", "owed", "who"];
const RELS = ["aims", "owes", "waits-on"];

export type Kind = "first" | "before" | "publish" | "after";
export type Owed = { n: number; text: string; kind: Kind; done: boolean; waitsText: string; waits: string[]; claudeCan: boolean };
export type Card = {
  file: string; project: string; status: string; checked?: string; waitsOn?: string;
  title: string; shore: string; who: string; path: string; proof: string; owed: Owed[];
};

/** Statuses that count. A draft is Claude's guess and never counts. */
const COUNTS = new Set(["yours", "reached", "paused", "scrapped"]);

// ── Reading the cards ───────────────────────────────────────────────────────

const plain = (s: string) => s.replace(/\*\*|\*|`/g, "").trim();

function kindOf(heading: string): Kind | null {
  const h = heading.toLowerCase();
  if (h.includes("before everything")) return "first";
  if (h.includes("before the shore")) return "before";
  if (h.includes("to publish")) return "publish";
  if (h.includes("after the shore")) return "after";
  return null;
}

export function parseCard(file: string): Card | null {
  const text = readFileSync(file, "utf8");
  const fm: Record<string, string> = {};
  const m = text.match(/^---\n([\s\S]*?)\n---/);
  if (m) for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) fm[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  if (!fm.project) return null;
  const field = (label: RegExp) => {
    const l = text.split("\n").find((x) => label.test(x));
    return l ? plain(l.replace(/^\*\*[^*]+\*\*\s*/, "")) : "";
  };
  const owed: Owed[] = [];
  let kind: Kind | null = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("## ")) { kind = kindOf(line); continue; }
    const it = line.match(/^- \[( |x|X)\] (.*)$/);
    if (!it || !kind) continue;
    const body = it[2];
    const w = body.match(/Waits on:\s*(.+?)(?:\.\s|\.$|$)/);
    const waitsText = w ? plain(w[1]) : "";
    const what = plain(body.replace(/\s*Waits on:.*$/, "")).replace(/\.$/, "");
    owed.push({ n: owed.length + 1, text: what, kind, done: it[1] !== " ", waitsText, waits: [], claudeCan: /claude can build/i.test(waitsText) });
  }
  return {
    file, project: fm.project, status: fm.status ?? "draft", checked: fm.checked, waitsOn: fm.waits_on,
    title: plain((text.match(/^# (.+)$/m) ?? ["", basename(file, ".md")])[1]),
    shore: field(/^\*\*Shore:\*\*/), who: field(/^\*\*Who:\*\*/), path: field(/^\*\*The whole path:\*\*/), proof: field(/^\*\*Proof/),
    owed,
  };
}

export function readCards(): Card[] {
  if (!existsSync(SHORES)) return [];
  return readdirSync(SHORES).filter((f) => f.endsWith(".md") && f !== "README.md").sort()
    .map((f) => parseCard(join(SHORES, f))).filter((c): c is Card => !!c);
}

// ── Who an item waits on ────────────────────────────────────────────────────

type Who = { id: string; title: string };

/** "you", "Soumya", "outside (Preety Boro)", "you, confirming with Roshan ×BH", "login", a project's name. */
export function resolveWaits(text: string, people: Who[], projects: Who[]): Who[] {
  const t = text.toLowerCase();
  const out: Who[] = [];
  const add = (w: Who) => { if (!out.some((o) => o.id === w.id)) out.push(w); };
  if (/(^|[^a-z])you([^a-z]|$)/.test(t)) add({ id: "who:you", title: "You" });
  if (/\blogin\b/.test(t)) add({ id: "who:login", title: "A login" });
  // Brackets after a name are commentary ("you (Soumya sent the timeline)"), so people are matched outside them.
  const bare = t.replace(/\([^)]*\)/g, " ");
  for (const p of people) {
    const names = [p.title.toLowerCase(), p.title.toLowerCase().split(/\s+/)[0]].filter((n) => n.length >= 3);
    if (names.some((n) => new RegExp(`(^|[^\\p{L}])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\p{L}]|$)`, "u").test(bare))) add(p);
  }
  for (const p of projects) {
    const name = p.title.toLowerCase().split(" (")[0].split(":")[0].trim();
    if (name.length >= 4 && t.split(/,|\band\b/).some((seg) => seg.replace(/\(.*?\)/g, "").trim() === name)) add(p);
  }
  if (/\boutside\b/.test(t) && !out.some((o) => o.id.startsWith("person:"))) {
    const inside = text.match(/outside\s*\(([^)]+)\)/i)?.[1]?.trim();
    add(inside ? { id: `who:outside/${slug(inside)}`, title: `${inside} (not on the board)` } : { id: "who:outside", title: "Someone outside" });
  }
  if (!out.length && text) add({ id: `who:outside/${slug(text)}`, title: `${text} (not on the board)` });
  return out;
}

// ── Into the graph ──────────────────────────────────────────────────────────

/** Bump when the reading of cards changes, so the graph is rebuilt even if no card did. */
const READER = 2;
const hashOf = (cards: Card[]) => createHash("sha1").update(JSON.stringify([READER, cards.map((c) => [c.file, readFileSync(c.file, "utf8")])])).digest("hex");

/** Reads the cards into the graph when they've changed since the last import. Returns what's in it now. */
export function importShores(force = false) {
  const d = open();
  const all = readCards();
  const counted = all.filter((c) => COUNTS.has(c.status));
  const drafts = all.filter((c) => !COUNTS.has(c.status));
  const hash = hashOf(all);
  const last = d.prepare("SELECT data FROM events WHERE kind='shores.import' ORDER BY id DESC LIMIT 1").get() as { data: string } | undefined;
  const fresh = !force && last && JSON.parse(last.data).hash === hash;
  if (!fresh) {
    const people = d.prepare("SELECT id, title FROM nodes WHERE type='person'").all() as Who[];
    const projects = d.prepare("SELECT id, title FROM nodes WHERE type='project'").all() as Who[];
    const t = now();
    const node = d.prepare(`INSERT INTO nodes (id,type,title,body,origin,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, body=excluded.body, origin=excluded.origin, status=excluded.status, updated_at=excluded.updated_at`);
    const tie = d.prepare(`INSERT OR REPLACE INTO links (src,dst,rel,by,confidence,note,created_at) VALUES (?,?,?,?,1,?,?)`);
    let items = 0;
    d.exec("BEGIN");
    try {
      d.exec(`DELETE FROM links WHERE rel IN (${RELS.map((r) => `'${r}'`).join(",")})`);
      d.exec("DELETE FROM nodes WHERE type IN ('shore','owed')");
      for (const c of counted) {
        const ps = c.project.replace(/^project:/, "");
        if (!d.prepare("SELECT 1 FROM nodes WHERE id=?").get(c.project))
          node.run(c.project, "project", c.title, null, c.file, null, t, t);
        node.run(`shore:${ps}`, "shore", c.title, [c.shore && `Shore: ${c.shore}`, c.who && `Who: ${c.who}`, c.proof && `Proof: ${c.proof}`].filter(Boolean).join("\n"), c.file, c.status, t, t);
        tie.run(c.project, `shore:${ps}`, "aims", "you", null, t);
        if (c.status === "paused" && c.waitsOn) {
          const w = { id: `who:outside/${slug(c.waitsOn)}`, title: `${c.waitsOn} (not on the board)` };
          node.run(w.id, "who", w.title, null, "shore cards", null, t, t);
          tie.run(c.project, w.id, "waits-on", "you", "paused", t);
        }
        if (c.status === "scrapped") continue;   // its owed items are closed
        for (const o of c.owed) {
          const id = `owed:${ps}/${o.n}`;
          node.run(id, "owed", o.text, o.waitsText ? `Waits on: ${o.waitsText}` : null, c.file, o.done ? "done" : "open", t, t);
          tie.run(c.project, id, "owes", "you", o.kind, t);
          for (const w of resolveWaits(o.waitsText, people, projects)) {
            if (w.id.startsWith("who:")) node.run(w.id, "who", w.title, null, "shore cards", null, t, t);
            tie.run(id, w.id, "waits-on", "you", o.claudeCan ? "Claude can build it" : null, t);
          }
          items++;
        }
      }
      d.exec("DELETE FROM nodes WHERE type='who' AND id NOT IN (SELECT dst FROM links WHERE rel='waits-on')");
      d.exec("COMMIT");
    } catch (e) { d.exec("ROLLBACK"); throw e; }
    log("shores.import", null, { hash, cards: counted.length, drafts: drafts.map((c) => c.project), items });
  }
  return { imported: !fresh, counted: counted.map((c) => ({ project: c.project, status: c.status })), drafts: drafts.map((c) => c.project) };
}

// ── The analysis ────────────────────────────────────────────────────────────

type Item = { id: string; project: string; text: string; kind: Kind; waits: Who[]; claudeCan: boolean };
const DAY = 86_400_000;
const daysSince = (iso: string | null | undefined, at: number) => iso ? Math.floor((at - Date.parse(iso)) / DAY) : null;

/** When a project last moved: the later of its site note's `updated:` date and the note file's own time
 *  (`updated:` lags). Projects without a site note have no honest signal (an Obsidian file's time is sync noise). */
function lastMoved(origin: string | null): string | null {
  if (!origin || !/\/solitaryfunc_fyi\/todo\/[^/]+\.md$/.test(origin) || !existsSync(origin)) return null;
  const u = readFileSync(origin, "utf8").match(/^updated:\s*(\d{4}-\d{2}-\d{2})/m)?.[1] ?? "";
  const t = statSync(origin).mtime.toLocaleDateString("en-CA");
  return u > t ? u : t;
}

export function analyse(opts: { at?: string } = {}) {
  const at = opts.at ? Date.parse(opts.at) : Date.now();
  const im = importShores();
  const d = open();
  const title = new Map((d.prepare("SELECT id, title FROM nodes").all() as Who[]).map((n) => [n.id, n.title]));
  const shores = d.prepare(`SELECT l.src project, s.status, s.body, s.origin FROM links l JOIN nodes s ON s.id=l.dst WHERE l.rel='aims'`).all() as
    { project: string; status: string; body: string; origin: string }[];
  const items: (Item & { done: boolean; status: string })[] = (d.prepare(`SELECT o.id, l.src project, o.title text, l.note kind, o.status, s.status shoreStatus
      FROM links l JOIN nodes o ON o.id=l.dst JOIN links a ON a.src=l.src AND a.rel='aims' JOIN nodes s ON s.id=a.dst WHERE l.rel='owes'`).all() as any[])
    .map((r) => {
      const ws = d.prepare("SELECT dst, note FROM links WHERE src=? AND rel='waits-on'").all(r.id) as { dst: string; note: string | null }[];
      return { id: r.id, project: r.project, text: r.text, kind: r.kind, done: r.status === "done", status: r.shoreStatus,
        waits: ws.map((w) => ({ id: w.dst, title: title.get(w.dst) ?? w.dst })), claudeCan: ws.some((w) => w.note === "Claude can build it") };
    });
  const open_ = items.filter((i) => !i.done);
  const toShore = (i: Item) => i.kind === "before" || i.kind === "first";
  const publishOf = (p: string) => open_.filter((i) => i.project === p && i.kind === "publish")
    .map((i) => ({ id: i.id, text: i.text, waits: i.waits.map((w) => w.title) }));

  // 1. Nearest shore: counting projects by how few pieces they still owe before the shore.
  const sailing = shores.filter((s) => s.status === "yours");
  const nearest = sailing.map((s) => {
    const mine = open_.filter((i) => i.project === s.project && toShore(i));
    return {
      project: s.project, title: title.get(s.project) ?? s.project, owed: mine.length,
      done: items.filter((i) => i.project === s.project && toShore(i) && i.done).length,
      waitsOnYou: mine.filter((i) => i.waits.some((w) => w.id === "who:you")).length,
      claudeCan: mine.filter((i) => i.claudeCan).length,
      others: [...new Set(mine.flatMap((i) => i.waits.filter((w) => w.id !== "who:you").map((w) => w.title)))],
      items: mine.map((i) => ({ id: i.id, text: i.text, waits: i.waits.map((w) => w.title), claudeCan: i.claudeCan })),
      toPublish: open_.filter((i) => i.project === s.project && i.kind === "publish").length,
      publishItems: publishOf(s.project),
    };
  }).sort((a, b) => a.owed - b.owed || a.others.length - b.others.length);

  // 2. Bottlenecks: who or what the most projects are waiting on.
  const group = (pool: Item[]) => {
    const by = new Map<string, { id: string; title: string; projects: Set<string>; items: string[] }>();
    for (const i of pool) for (const w of i.waits) {
      const g = by.get(w.id) ?? { id: w.id, title: w.title, projects: new Set(), items: [] };
      g.projects.add(i.project); g.items.push(i.id); by.set(w.id, g);
    }
    return [...by.values()].map((g) => ({ id: g.id, title: g.title, projects: [...g.projects].map((p) => title.get(p) ?? p), items: g.items.length }))
      .sort((a, b) => b.projects.length - a.projects.length || b.items - a.items);
  };
  const counting = new Set(sailing.map((s) => s.project));
  const publishing = new Set(shores.filter((s) => s.status === "yours" || s.status === "reached").map((s) => s.project));
  const bottlenecks = {
    toShore: group(open_.filter((i) => counting.has(i.project) && toShore(i))),
    toPublish: group(open_.filter((i) => publishing.has(i.project) && i.kind === "publish")),
  };

  // 3. The one rope: the single action that pulls the most boats ashore. Someone other than you whom several
  //    boats wait on before their shores; else the nearest boat's next piece; else a shared publishing wait.
  const sharedShore = bottlenecks.toShore.filter((b) => b.id !== "who:you" && b.projects.length >= 2);
  const sharedPublish = bottlenecks.toPublish.filter((b) => b.id !== "who:you" && b.projects.length >= 2);
  const near = nearest.find((n) => n.owed > 0);
  const short = (s: string) => s.split(" (")[0].split(":")[0];
  const rope = sharedShore.length
    ? { kind: "person", says: `${sharedShore[0].title}: ${sharedShore[0].items} pieces across ${sharedShore[0].projects.map(short).join(", ")}`, after: "", projects: sharedShore[0].projects }
    : near ? { kind: "piece", says: `${short(near.title)}: ${(near.items.find((i) => i.waits.includes("You")) ?? near.items[0]).text}`,
        after: near.owed === 1 ? "and it reaches its shore" : `then ${near.owed - 1} left before its shore`, projects: [near.title] }
    : sharedPublish.length
    ? { kind: "person", says: `${sharedPublish[0].title}: ${sharedPublish[0].items} publishing pieces across ${sharedPublish[0].projects.map(short).join(", ")}`, after: "", projects: sharedPublish[0].projects }
    : null;

  // 4. Hoard pressure: saves pouring in while the work stands still.  5. Drift: still, and nothing coming in.
  const projects = d.prepare("SELECT id, title, status, origin FROM nodes WHERE type='project'").all() as { id: string; title: string; status: string | null; origin: string | null }[];
  const resting = new Set(["shipped", "scrapped", "live", "paused", "shipped (job)", "shipped (his product)"]);
  const pressure: { project: string; title: string; saves30: number; stillFor: number; moved: string }[] = [];
  const drift: typeof pressure = [];
  for (const p of projects) {
    if (resting.has(p.status ?? "") || shores.some((s) => s.project === p.id && s.status !== "yours")) continue;
    const moved = lastMoved(p.origin);
    const still = daysSince(moved, at);
    if (still === null) continue;
    const saves30 = (d.prepare(`SELECT count(*) n FROM links l JOIN sparks s ON s.id=l.src WHERE l.dst=? AND l.rel='feeds' AND s.saved_at >= ?`)
      .get(p.id, new Date(at - 30 * DAY).toISOString()) as { n: number }).n;
    const row = { project: p.id, title: p.title, saves30, stillFor: still, moved: moved! };
    if (saves30 >= 3 && still >= 14) pressure.push(row);
    else if (saves30 === 0 && still >= 21) drift.push(row);
  }
  pressure.sort((a, b) => b.saves30 * b.stillFor - a.saves30 * a.stillFor);
  drift.sort((a, b) => b.stillFor - a.stillFor);

  // 6. Loops: a candidate project whose saves keep coming back, season after season, and that never became a project.
  //    (Learning threads are left out: an interest is meant to keep coming back.)
  const loops = (d.prepare(`SELECT n.id, n.title, n.type, count(*) saves, min(s.saved_at) first, max(s.saved_at) last,
      count(DISTINCT substr(s.saved_at,1,4) || ((CAST(substr(s.saved_at,6,2) AS INTEGER)+2)/3)) quarters
    FROM nodes n JOIN links l ON l.dst=n.id JOIN sparks s ON s.id=l.src
    WHERE n.type='candidate' AND s.saved_at IS NOT NULL AND s.status!='compost'
      AND n.id NOT IN (SELECT src FROM links WHERE rel='grew')
    GROUP BY n.id HAVING quarters >= 3 AND julianday(last) - julianday(first) >= 270
    ORDER BY quarters DESC, saves DESC LIMIT 8`).all() as any[]);

  // 7. Merges: projects fed by so many of the same saves they may be one project.
  const feeds = new Map<string, Set<string>>();
  for (const r of d.prepare("SELECT l.src, l.dst FROM links l JOIN nodes n ON n.id=l.dst WHERE l.rel='feeds' AND n.type='project'").all() as { src: string; dst: string }[]) {
    (feeds.get(r.dst) ?? feeds.set(r.dst, new Set()).get(r.dst)!).add(r.src);
  }
  const ids = [...feeds.keys()];
  const merges: { a: string; b: string; shared: number; overlap: number }[] = [];
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
    const A = feeds.get(ids[i])!, B = feeds.get(ids[j])!;
    let s = 0; for (const x of A) if (B.has(x)) s++;
    const overlap = s / (A.size + B.size - s);
    if (s >= 5 && overlap >= 0.2) merges.push({ a: title.get(ids[i])!, b: title.get(ids[j])!, shared: s, overlap: Math.round(overlap * 100) / 100 });
  }
  merges.sort((a, b) => b.overlap - a.overlap);

  return {
    at: new Date(at).toISOString(),
    cards: { counted: im.counted, drafts: im.drafts },
    nearest,
    reached: shores.filter((s) => s.status === "reached").map((s) => ({ project: s.project, title: title.get(s.project) ?? s.project,
      toPublish: open_.filter((i) => i.project === s.project && i.kind === "publish").length,
      after: open_.filter((i) => i.project === s.project && i.kind === "after").length, publishItems: publishOf(s.project) })),
    anchored: shores.filter((s) => s.status === "paused").map((s) => ({ project: s.project, title: title.get(s.project) ?? s.project,
      waitsOn: (d.prepare("SELECT dst FROM links WHERE src=? AND rel='waits-on'").all(s.project) as { dst: string }[]).map((w) => title.get(w.dst) ?? w.dst) })),
    beached: shores.filter((s) => s.status === "scrapped").map((s) => title.get(s.project) ?? s.project),
    bottlenecks, rope, pressure, drift, loops, merges,
  };
}

// ── In words ────────────────────────────────────────────────────────────────

export function render(a: ReturnType<typeof analyse>, project?: string): string {
  const L: string[] = [];
  const short = (s: string) => s.split(" (")[0].split(":")[0];
  if (project) {
    const n = a.nearest.find((x) => x.project === project);
    const r = a.reached.find((x) => x.project === project);
    const p = a.anchored.find((x) => x.project === project);
    if (n) {
      L.push(`${n.title}: ${n.owed} owed before its shore${n.toPublish ? `, ${n.toPublish} more to publish` : ""}`);
      for (const i of n.items) L.push(`  - ${i.text}  (waits on ${i.waits.join(", ")}${i.claudeCan ? "; Claude can build it" : ""})`);
      if (n.publishItems.length) L.push("  to publish:", ...n.publishItems.map((i) => `  - ${i.text}  (waits on ${i.waits.join(", ")})`));
    } else if (r) {
      L.push(`${r.title}: shore reached; ${r.toPublish} to publish, ${r.after} after the shore`);
      L.push(...r.publishItems.map((i) => `  - ${i.text}  (waits on ${i.waits.join(", ")})`));
    }
    else if (p) L.push(`${p.title}: at anchor, waiting on ${p.waitsOn.join(", ")}`);
    else if (a.cards.drafts.includes(project)) L.push(`${project}: its shore card is still a draft; mark it yours to count it`);
    else L.push(`${project}: no shore card yet (data/shores/)`);
    return L.join("\n");
  }
  L.push(`Shores, ${new Date(a.at).toLocaleDateString("en-CA")}: ${a.cards.counted.length} cards count${a.cards.drafts.length ? `; not counted (draft): ${a.cards.drafts.map((d) => d.replace("project:", "")).join(", ")}` : ""}`);
  L.push("", "Nearest shore");
  for (const n of a.nearest) L.push(`  ${String(n.owed).padStart(2)} owed  ${short(n.title)}  (on you: ${n.waitsOnYou}${n.claudeCan ? `, Claude can build ${n.claudeCan}` : ""}${n.others.length ? `; also ${n.others.join(", ")}` : ""})`);
  for (const r of a.reached) L.push(`  reached  ${short(r.title)}  (${r.toPublish} to publish)`);
  for (const p of a.anchored) L.push(`  anchor   ${short(p.title)}  (waits on ${p.waitsOn.join(", ")})`);
  for (const b of a.beached) L.push(`  beached  ${short(b)}`);
  if (a.rope) L.push("", `The one rope: ${a.rope.says}${a.rope.after ? `; ${a.rope.after}` : ""}`);
  const bn = (label: string, xs: typeof a.bottlenecks.toShore) => {
    if (!xs.length) return;
    L.push("", label);
    for (const b of xs.slice(0, 5)) L.push(`  ${b.title}: ${b.items} piece${b.items === 1 ? "" : "s"} across ${b.projects.map(short).join(", ")}`);
  };
  bn("Bottlenecks before the shore", a.bottlenecks.toShore);
  bn("Bottlenecks before publishing", a.bottlenecks.toPublish);
  if (a.pressure.length) {
    L.push("", "Hoard pressure (saves pouring in, work standing still)");
    for (const p of a.pressure.slice(0, 6)) L.push(`  ${short(p.title)}: ${p.saves30} saves in 30 days; still for ${p.stillFor} days (since ${p.moved})`);
  }
  if (a.drift.length) {
    L.push("", "Drifting (still, and nothing coming in)");
    for (const p of a.drift.slice(0, 6)) L.push(`  ${short(p.title)}: still for ${p.stillFor} days`);
  }
  if (a.loops.length) {
    L.push("", "Loops (keeps coming back, never became a project)");
    for (const l of a.loops) L.push(`  ${l.title}: ${l.saves} saves over ${l.quarters} quarters, ${l.first.slice(0, 7)} to ${l.last.slice(0, 7)}`);
  }
  if (a.merges.length) {
    L.push("", "Maybe one project");
    for (const m of a.merges.slice(0, 5)) L.push(`  ${short(m.a)} + ${short(m.b)}: ${m.shared} saves shared (${Math.round(m.overlap * 100)}%)`);
  }
  return L.join("\n");
}
