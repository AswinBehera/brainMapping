// Instagram, from the data download (Settings → Your activity → Download your information, JSON).
// Reads your_instagram_activity/saved/saved_posts.json and saved_collections.json.
// The export has no images, only links, captions, owners and hashtags; pictures are fetched
// later by `cli media` (og:image), where Instagram allows it.
//
// Instagram writes UTF-8 bytes as if they were Latin-1 ("ð¡" for an emoji); fixText undoes that.

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { upsertSpark } from "../db.ts";

type LV = { label?: string; value?: string; href?: string; timestamp_value?: number; title?: string; dict?: LV[] };

export function fixText(s: string): string {
  try {
    if (![...s].every((c) => c.charCodeAt(0) < 256)) return s;
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from([...s].map((c) => c.charCodeAt(0))));
  } catch { return s; }
}

function fields(lvs: LV[]) {
  const out: { url?: string; caption?: string; title?: string; owner?: string; ownerName?: string; tags: string[] } = { tags: [] };
  for (const lv of lvs) {
    if (lv.label === "URL") out.url = lv.href ?? lv.value;
    else if (lv.label === "Caption") out.caption = fixText(lv.value ?? "");
    else if (lv.label === "Title") out.title = fixText(lv.value ?? "");
    else if (lv.title === "Hashtags") out.tags = (lv.dict ?? []).flatMap((d) => (d.dict ?? []).map((x) => fixText(x.value ?? ""))).filter(Boolean);
    else if (lv.title === "Owner") {
      const o = lv.dict?.[0]?.dict ?? [];
      out.owner = o.find((x) => x.label === "Username")?.value;
      out.ownerName = fixText(o.find((x) => x.label === "Name")?.value ?? "");
    }
  }
  return out;
}

const shortcode = (url: string) => url.match(/\/(?:p|reel|tv)\/([\w-]+)/)?.[1] ?? url;

export function ingestInstagram(dir: string) {
  const saved = join(dir, "your_instagram_activity/saved");
  if (!existsSync(join(saved, "saved_posts.json"))) throw new Error(`no saved_posts.json under ${saved}`);
  // collection membership by post URL
  const inCollection = new Map<string, string>();
  const colPath = join(saved, "saved_collections.json");
  if (existsSync(colPath)) {
    for (const col of JSON.parse(readFileSync(colPath, "utf8")) as { label_values: LV[] }[]) {
      const name = fixText(col.label_values.find((x) => x.label === "Name")?.value ?? "").trim();
      for (const m of col.label_values.find((x) => x.title === "Media")?.dict ?? []) {
        const f = fields(m.dict ?? []);
        if (f.url && name) inCollection.set(shortcode(f.url), name);
      }
    }
  }
  let n = 0, fresh = 0;
  for (const p of JSON.parse(readFileSync(join(saved, "saved_posts.json"), "utf8")) as { timestamp: number; label_values: LV[] }[]) {
    const f = fields(p.label_values);
    if (!f.url) continue;
    const code = shortcode(f.url);
    const caption = f.caption?.trim() ?? "";
    const first = (f.title || caption.split("\n").find((l) => l.trim()) || "").trim();
    const r = upsertSpark({
      source: "instagram", source_id: code, url: f.url,
      title: first.length > 140 ? first.slice(0, 139) + "…" : first || `@${f.owner ?? "instagram"}`,
      text: caption || null, author: f.owner ? `@${f.owner}` : null,
      collection: `Instagram / ${inCollection.get(code) ?? "saved"}`,
      saved_at: p.timestamp ? new Date(p.timestamp * 1000).toISOString() : null,
      raw: { owner_name: f.ownerName, hashtags: f.tags },
    });
    n++; if (r.isNew) fresh++;
  }
  return { posts: n, new: fresh, inCollections: inCollection.size };
}
