// Archive what a spark looks like, locally, because saves rot: posts get
// deleted, pins vanish, sites die. A 404/410 at the source turns the spark
// into a ghost (alive = 0): the board still has your copy, drawn as an outline.

import { writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { open, MEDIA, log } from "./db.ts";

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

async function get(url: string, ms = 12000) {
  return fetch(url, { headers: { "user-agent": UA, accept: "*/*" }, redirect: "follow", signal: AbortSignal.timeout(ms) });
}

function extFor(type: string | null, url: string) {
  if (type?.includes("png")) return "png";
  if (type?.includes("webp")) return "webp";
  if (type?.includes("gif")) return "gif";
  if (type?.includes("svg")) return "svg";
  const m = url.match(/\.(jpe?g|png|webp|gif)(\?|$)/i);
  return m ? m[1].toLowerCase().replace("jpeg", "jpg") : "jpg";
}

/** og:image / twitter:image / first <img> from a page. */
async function previewImage(pageUrl: string): Promise<{ img: string | null; status: number; title?: string; desc?: string }> {
  const res = await get(pageUrl);
  if (!res.ok) return { img: null, status: res.status };
  const ct = res.headers.get("content-type") ?? "";
  if (ct.startsWith("image/")) return { img: pageUrl, status: res.status };
  if (!ct.includes("html")) return { img: null, status: res.status };
  const html = (await res.text()).slice(0, 400_000);
  const meta = (p: string) => html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${p}["'][^>]*content=["']([^"']+)`, "i"))?.[1]
    ?? html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']${p}["']`, "i"))?.[1];
  const img = meta("og:image") ?? meta("twitter:image");
  return { img: img ? new URL(img.replace(/&amp;/g, "&"), pageUrl).href : null, status: res.status,
    title: meta("og:title"), desc: meta("og:description") ?? meta("description") };
}

const run = promisify(execFile);

/** 360px JPEG thumbnail via macOS sips, in data/media/t/. The board loads these; the panel loads the original. */
export async function thumb(name: string) {
  const dir = join(MEDIA, "t");
  mkdirSync(dir, { recursive: true });
  const out = join(dir, name.replace(/\.\w+$/, ".jpg"));
  if (existsSync(out) || name.endsWith(".svg")) return;
  await run("sips", ["-Z", "360", "-s", "format", "jpeg", "-s", "formatOptions", "70", join(MEDIA, name), "--out", out]).catch(() => {});
}

export async function backfillThumbs() {
  const files = readdirSync(MEDIA).filter((f) => /\.(jpe?g|png|webp|gif)$/.test(f));
  const q = [...files];
  await Promise.all(Array.from({ length: 8 }, async () => { while (q.length) await thumb(q.shift()!); }));
  return { files: files.length };
}

export async function archiveMedia(limit = Infinity) {
  const d = open();
  const rows = d.prepare(`SELECT id, url, media, text FROM sparks
    WHERE local_media='[]' AND alive=1 AND (media!='[]' OR url IS NOT NULL) AND coalesce(json_extract(raw,'$.media_tried'),0)=0
    LIMIT ?`).all(Math.min(limit, 1e6)) as { id: string; url: string | null; media: string; text: string | null }[];
  let saved = 0, ghosts = 0, none = 0;
  const work = rows.map((r) => async () => {
    try {
      let urls: string[] = JSON.parse(r.media);
      let desc: string | undefined;
      if (!urls.length && r.url) {
        const p = await previewImage(r.url);
        if (p.status === 404 || p.status === 410) {
          d.prepare("UPDATE sparks SET alive=0 WHERE id=?").run(r.id); log("spark.ghost", r.id, { status: p.status }); ghosts++; return;
        }
        if (p.img) urls = [p.img];
        desc = p.desc;
      }
      const local: string[] = [];
      for (const [i, u] of urls.slice(0, 4).entries()) {
        const res = await get(u);
        if (!res.ok) continue;
        const name = `${r.id}-${i}.${extFor(res.headers.get("content-type"), u)}`;
        writeFileSync(join(MEDIA, name), Buffer.from(await res.arrayBuffer()));
        await thumb(name);
        local.push(name);
      }
      d.prepare(`UPDATE sparks SET local_media=?, text=coalesce(text, ?),
        raw=json_set(coalesce(raw,'{}'),'$.media_tried',1) WHERE id=?`).run(JSON.stringify(local), desc ?? null, r.id);
      local.length ? saved++ : none++;
    } catch {
      d.prepare("UPDATE sparks SET raw=json_set(coalesce(raw,'{}'),'$.media_tried',1) WHERE id=?").run(r.id);
      none++;
    }
  });
  // 6 at a time
  const q = [...work];
  await Promise.all(Array.from({ length: 6 }, async () => { while (q.length) await q.shift()!(); }));
  return { checked: rows.length, saved, ghosts, none };
}
