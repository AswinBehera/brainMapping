// brain — the command line.
//
//   node src/cli.ts ingest [arc|obsidian|inbox|all]   pull saves in
//   node src/cli.ts instagram <unzipped export dir>   Instagram saved posts + collections
//   node src/cli.ts whatsapp <dir of unzipped chats>  WhatsApp: messages, people, shared links
//   node src/cli.ts chat [name] [--min 60]            list chats, or one chat as compact lines
//   node src/cli.ts import <file.json>                import a scraped batch (array of SparkIn)
//   node src/cli.ts media [--limit N]                 archive images locally
//   node src/cli.ts queue [N] [--source s]            sparks waiting for Claude's reading (json)
//   node src/cli.ts apply <file.json|file.txt>        write readings + links back (see SORTING.md)
//   node src/cli.ts graft <file.json>                 add nodes + sparks + links at once (Notion, via MCP)
//   node src/cli.ts stats                             what's in the map
//   node src/cli.ts search <words>                    full-text search
//   node src/cli.ts shores [project:<slug>] [--json]  shores, bottlenecks and the rest (src/shores.ts)

import { readFileSync, readdirSync, renameSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { open, upsertSpark, DATA, parseRow, type SparkIn } from "./db.ts";
import { ingestArc } from "./ingest/arc.ts";
import { ingestInstagram } from "./ingest/instagram.ts";
import { ingestWhatsApp, chatDigest } from "./ingest/whatsapp.ts";
import { ingestObsidian, ingestSiteProjects } from "./ingest/obsidian.ts";
import { archiveMedia, backfillThumbs } from "./media.ts";
import { applyReadings, graft } from "./apply.ts";
import { parseCompact } from "./compact.ts";
import { analyse, render } from "./shores.ts";

const [cmd, ...args] = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };

function importFile(file: string) {
  const rows = JSON.parse(readFileSync(file, "utf8")) as SparkIn[];
  let added = 0;
  for (const r of rows) if (upsertSpark(r).isNew) added++;
  return { file, rows: rows.length, added };
}

function ingestInbox() {
  const inbox = join(DATA, "inbox"), done = join(inbox, "done");
  mkdirSync(done, { recursive: true });
  return readdirSync(inbox).filter((f) => f.endsWith(".json")).map((f) => {
    const r = importFile(join(inbox, f));
    renameSync(join(inbox, f), join(done, f));
    return r;
  });
}

switch (cmd) {
  case "whatsapp":
    console.table(ingestWhatsApp(args[0]));
    break;
  case "chat":
    if (!args[0]) console.table(open().prepare("SELECT chat_name, count(*) n, min(at) first, max(at) last FROM messages GROUP BY 1 ORDER BY n DESC").all());
    else console.log(chatDigest(args[0], Number(flag("min") ?? 60)));
    break;
  case "instagram":
    console.log(ingestInstagram(args[0]));
    break;
  case "ingest": {
    const what = args[0] ?? "all";
    const out: unknown[] = [];
    if (what === "all" || what === "obsidian") out.push(ingestSiteProjects(), ingestObsidian());
    if (what === "all" || what === "arc") out.push(ingestArc());
    if (what === "all" || what === "inbox") out.push(...ingestInbox());
    console.log(JSON.stringify(out, null, 1));
    break;
  }
  case "import":
    console.log(importFile(args[0]));
    break;
  case "media":
    console.log(await archiveMedia(Number(flag("limit") ?? 1e9)), await backfillThumbs());
    break;
  case "queue": {
    const n = Number(args[0] && !args[0].startsWith("--") ? args[0] : 40);
    const src = flag("source");
    const rows = open().prepare(`SELECT id, source, url, title, text, author, collection, saved_at, local_media
      FROM sparks WHERE status='raw' ${src ? "AND source=?" : ""} ORDER BY source, collection LIMIT ?`)
      .all(...(src ? [src, n] : [n])) as Record<string, unknown>[];
    console.log(JSON.stringify(rows.map((r) => { const o = parseRow(r); if (typeof o.text === "string") o.text = o.text.slice(0, 500); return o; }), null, 1));
    break;
  }
  case "apply": {
    const src = readFileSync(args[0], "utf8");
    console.log(applyReadings(args[0].endsWith(".json") ? JSON.parse(src) : parseCompact(src) as never));
    break;
  }
    break;
  case "graft":
    console.log(graft(JSON.parse(readFileSync(args[0], "utf8"))));
    break;
  case "stats": {
    const d = open();
    const q = (s: string) => d.prepare(s).all();
    console.log("sparks by source/status:"); console.table(q("SELECT source, status, count(*) n FROM sparks GROUP BY 1,2"));
    console.log("nodes:"); console.table(q("SELECT type, count(*) n FROM nodes GROUP BY 1"));
    console.log("links:"); console.table(q("SELECT rel, by, count(*) n FROM links GROUP BY 1,2"));
    break;
  }
  case "shores":
    // node src/cli.ts shores [project:<slug>] [--json]   the analysis, or one project's owed list
    if (args.includes("--json")) console.log(JSON.stringify(analyse(), null, 1));
    else console.log(render(analyse(), args.find((a) => !a.startsWith("--"))));
    break;
  case "search": {
    const rows = open().prepare(`SELECT s.id, s.source, s.title, s.url FROM sparks_fts f JOIN sparks s ON s.rowid=f.rowid
      WHERE sparks_fts MATCH ? ORDER BY rank LIMIT 20`).all(args.join(" "));
    console.table(rows);
    break;
  }
  default:
    console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(0, 14).join("\n"));
    if (!existsSync(join(DATA, "brain.db"))) console.log("\n(no database yet — run: node src/cli.ts ingest)");
}
