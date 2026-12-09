// Arc: pinned tabs in each Space, read straight from Arc's sidebar file.
// Your Space and folder names come along as `collection`, because they're your
// first sorting. Unpinned "today" tabs are skipped: Arc archives them anyway.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { upsertSpark } from "../db.ts";

const FILE = join(homedir(), "Library/Application Support/Arc/StorableSidebar.json");
const APPLE_EPOCH = 978307200; // Arc stores seconds since 2001-01-01

// Utility tabs, not saves.
const SKIP = /(mail\.google|calendar\.google|web\.whatsapp|localhost|127\.0\.0\.1|accounts\.google|chatgpt\.com\/?$|claude\.ai\/?(new)?$|^arc:|chrome:\/\/)/;

type Item = { id: string; parentID?: string; title?: string | null; childrenIds?: string[];
  createdAt?: number; data?: { tab?: { savedURL?: string; savedTitle?: string }; list?: unknown; itemContainer?: unknown } };

export function ingestArc(file = FILE) {
  const doc = JSON.parse(readFileSync(file, "utf8"));
  const c = doc.sidebar.containers.find((x: Record<string, unknown>) => x.spaces);
  const objs = <T>(a: unknown[]) => a.filter((x): x is T => typeof x === "object" && x !== null);
  const spaces = objs<{ title?: string; containerIDs: string[] }>(c.spaces);
  const items = new Map(objs<Item>(c.items).map((i) => [i.id, i]));

  let added = 0, seen = 0;
  for (const sp of spaces) {
    const ids = sp.containerIDs;
    const pinned = ids[ids.indexOf("pinned") + 1];
    if (!pinned) continue;
    const walk = (id: string, path: string[]) => {
      const it = items.get(id);
      if (!it) return;
      const tab = it.data?.tab;
      if (tab?.savedURL) {
        if (SKIP.test(tab.savedURL)) return;
        seen++;
        const r = upsertSpark({
          source: "arc",
          source_id: it.id,
          url: tab.savedURL,
          title: it.title || tab.savedTitle || tab.savedURL,
          collection: path.join(" / "),
          saved_at: it.createdAt ? new Date((it.createdAt + APPLE_EPOCH) * 1000).toISOString() : null,
        });
        if (r.isNew) added++;
        return;
      }
      const next = it.data?.list && it.title ? [...path, it.title] : path;
      for (const ch of it.childrenIds ?? []) walk(ch, next);
    };
    const root = items.get(pinned);
    for (const ch of root?.childrenIds ?? []) walk(ch, [sp.title ?? "Arc"]);
  }
  return { source: "arc", seen, added };
}
