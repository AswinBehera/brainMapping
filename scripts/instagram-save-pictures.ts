// Download the pictures collected by scripts/instagram-pictures.js (an Ardia run's --out JSON)
// into data/media and record them on each Instagram spark. Then thumbnails as usual.
//   node scripts/instagram-save-pictures.ts <run.json> [more.json…]
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { open, sparkId, MEDIA, log } from "../src/db.ts";
import { backfillThumbs } from "../src/media.ts";

const d = open();
const todo: [string, string][] = [];
for (const f of process.argv.slice(2)) {
  for (const [code, v] of Object.entries(JSON.parse(readFileSync(f, "utf8")).results ?? {}) as [string, { img?: string }][]) {
    if (v?.img) todo.push([code, v.img]);
  }
}
let saved = 0, skipped = 0, failed = 0;
const has = d.prepare("SELECT local_media FROM sparks WHERE id=?");
const set = d.prepare("UPDATE sparks SET local_media=?, media=? WHERE id=?");
async function one([code, url]: [string, string]) {
  const id = sparkId("instagram", code);
  const row = has.get(id) as { local_media: string } | undefined;
  if (!row) { failed++; return; }
  if (row.local_media !== "[]") { skipped++; return; }
  try {
    const r = await fetch(url, { headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" } });
    if (!r.ok) { failed++; return; }
    const name = `${id}-0.jpg`;
    writeFileSync(join(MEDIA, name), Buffer.from(await r.arrayBuffer()));
    set.run(JSON.stringify([name]), JSON.stringify([url]), id);
    saved++;
  } catch { failed++; }
}
for (let i = 0; i < todo.length; i += 4) {          // gentle: 4 at a time, a short pause between
  await Promise.all(todo.slice(i, i + 4).map(one));
  await new Promise((r) => setTimeout(r, 300));
}
if (saved) log("media.instagram", null, { saved });
console.log({ found: todo.length, saved, skipped, failed }, await backfillThumbs());
