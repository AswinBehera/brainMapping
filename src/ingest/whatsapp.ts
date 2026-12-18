// WhatsApp, from chat exports (Chat → Export chat → Without media). Point it at a folder of
// unzipped exports: each chat is a folder holding chat.txt (and chat.md, whose first line
// names the chat: "# WhatsApp Chat Export: <title>").
//
//   - every message goes into `messages`, word for word: people's stats and Claude's
//     reading passes come from there;
//   - everyone you talk to becomes a `person` node (named as saved in your phone);
//   - every link shared becomes a spark, tied `shared` to the person it came up with;
//   - a chat where only you write is notes to yourself: your longer messages come in as
//     sparks already sprouted, because they're your own words (like Obsidian notes).
//
// chat.txt lines look like "[9/1/26, 10:46:16 AM] Arya BoB: text"; a line without that
// prefix continues the message above. Dates are M/D/YY in the Mac's local time.

import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import { createHash } from "node:crypto";
import { open, upsertSpark, upsertNode, link, slug, log } from "../db.ts";

const LINE = /^\[(\d{1,2})\/(\d{1,2})\/(\d{2,4}), (\d{1,2}):(\d{2}):(\d{2})\s?([AP]M)\] ([^:]+?): ([\s\S]*)$/;
const NOISE = /^(<\w+ omitted>.*|You deleted this message|This message was deleted|Missed (voice|video) call.*|(Voice|Video) call.*|.*<This message was edited>)$/i;
const SKIP_URL = /(wa\.me|chat\.whatsapp\.com|web\.whatsapp|meet\.google|zoom\.us|calendar\.google|accounts\.google|upi:|teams\.microsoft)/i;
const URL_RE = /https?:\/\/[^\s<>"')\]]+/g;

export interface Msg { at: string; sender: string; text: string }

/** Secrets pasted into chats (connection strings, API keys) never reach the map. */
export function redact(t: string): string {
  // a message that is nothing but one random-looking token (mixed case + digits, no dots) is
  // treated as a pasted password
  const one = t.trim();
  if (/^[^\s.:/]{10,64}$/.test(one) && /[a-z]/.test(one) && /[A-Z]/.test(one) && /\d/.test(one)) return "[possible password removed]";
  return t
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)[^\s@/]+@/gi, "$1[password removed]@")
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|sk_live_[A-Za-z0-9]{16,}|rk_live_[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abp]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,})/g, "[key removed]");
}

export function parseChat(txt: string): Msg[] {
  const out: Msg[] = [];
  for (const raw of txt.replace(/\r/g, "").split("\n")) {
    const line = raw.replace(/^[‎‏﻿]+/, "");
    const m = line.match(LINE);
    if (m) {
      const [, mo, d, y, h, mi, s, ap, who, text] = m;
      const yr = Number(y) < 100 ? 2000 + Number(y) : Number(y);
      const hr = (Number(h) % 12) + (ap === "PM" ? 12 : 0);
      out.push({ at: new Date(yr, Number(mo) - 1, Number(d), hr, Number(mi), Number(s)).toISOString(), sender: who.trim(), text: text.replace(/[‎‏]/g, "") });
    } else if (out.length && line.trim()) {
      out[out.length - 1].text += "\n" + line.replace(/[‎‏]/g, "");
    }
  }
  return out;
}

const host = (u: string) => { try { const x = new URL(u); return (x.hostname.replace(/^www\./, "") + x.pathname).replace(/\/$/, "").slice(0, 90); } catch { return u.slice(0, 90); } };
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

export function ingestWhatsApp(dir: string) {
  const d = open();
  const chats = readdirSync(dir).map((f) => join(dir, f)).filter((p) => statSync(p).isDirectory() && existsSync(join(p, "chat.txt")));
  const report: Record<string, unknown>[] = [];
  const insMsg = d.prepare("INSERT OR IGNORE INTO messages (id, chat, chat_name, at, sender, person, text) VALUES (?,?,?,?,?,?,?)");
  for (const p of chats) {
    const md = existsSync(join(p, "chat.md")) ? readFileSync(join(p, "chat.md"), "utf8") : "";
    const chat = md.match(/^# WhatsApp Chat Export: (.+)$/m)?.[1]?.trim() ?? basename(p);
    const msgs = parseChat(readFileSync(join(p, "chat.txt"), "utf8"));
    const others = [...new Set(msgs.map((m) => m.sender).filter((s) => s !== "You"))];
    const self = others.length === 0;
    const group = others.length > 1 || !/^\+?\d[\d\s]+$/.test(chat);
    const chatName = self ? `${chat} (notes to yourself)` : group ? chat : others[0];
    const collection = `WhatsApp / ${chatName}`;
    const people = new Map<string, string>();
    for (const o of others) people.set(o, upsertNode({ id: `person:${slug(o)}`, type: "person", title: o, origin: `whatsapp:${chat}` }));

    let n = 0, links = 0, notes = 0;
    const seenSecond = new Map<string, number>();
    d.exec("BEGIN");
    try {
      for (const m of msgs) {
        if (NOISE.test(m.text.trim())) continue;
        const key = `${m.at}|${m.sender}`;
        const k = (seenSecond.get(key) ?? 0) + 1; seenSecond.set(key, k);
        const id = "wm_" + createHash("sha1").update(`${chat}|${key}|${k}`).digest("hex").slice(0, 12);
        const me = m.sender === "You";
        const person = me ? null : people.get(m.sender)!;
        m.text = redact(m.text);
        insMsg.run(id, chat, chatName, m.at, me ? "you" : m.sender, person, m.text);
        n++;

        // links → sparks, tied to who they came up with
        const urls = [...new Set((m.text.match(URL_RE) ?? []).map((u) => u.replace(/[.,;:!?*_]+$/, "")))].filter((u) => !SKIP_URL.test(u));
        const words = m.text.replace(URL_RE, "").trim();
        for (const u of urls) {
          const r = upsertSpark({
            source: "whatsapp", source_id: `${chat}|${u}`, url: u,
            title: clip(words.split("\n").find((l) => l.trim().length > 3)?.trim() || host(u), 140),
            text: words || null, author: me ? "you" : m.sender, collection, saved_at: m.at,
          });
          if (r.isNew) links++;
          const to = person ?? (others.length === 1 ? people.get(others[0])! : null);
          if (to) link(r.id, to, "shared", "you", 1, me ? "you sent it to them" : "they sent it to you");
        }

        // notes to yourself: your own words, so they arrive sprouted
        if (self && words.length >= 40) {
          const r = upsertSpark({
            source: "whatsapp", source_id: id, url: null,
            title: clip(words.split("\n")[0].trim(), 140), text: words, author: "you", collection, saved_at: m.at,
          });
          if (r.isNew) { d.prepare("UPDATE sparks SET status='sprouted', kind='note' WHERE id=?").run(r.id); notes++; }
        }
      }
      d.exec("COMMIT");
    } catch (e) { d.exec("ROLLBACK"); throw e; }
    log("ingest.whatsapp", chat, { messages: n, links, notes });
    report.push({ chat: chatName, messages: n, people: others.length, newLinks: links, newNotes: notes });
  }
  return report;
}

/** A chat as compact lines for a reading pass: drops chit-chat, keeps substance and links. */
export function chatDigest(chatName: string, minLen = 60) {
  const rows = open().prepare("SELECT id, at, sender, text FROM messages WHERE chat_name=? ORDER BY at, id").all(chatName) as { id: string; at: string; sender: string; text: string }[];
  const keep = (t: string) => t.length >= minLen || URL_RE.test(t);
  const out: string[] = [];
  rows.forEach((r, i) => {
    URL_RE.lastIndex = 0;
    if (!keep(r.text)) return;
    const prev = rows[i - 1];
    URL_RE.lastIndex = 0;
    if (prev && !keep(prev.text) && prev.text.length >= 15 && !out.at(-1)?.startsWith(prev.id)) out.push(`${prev.id} ${prev.at.slice(2, 10)} ${prev.sender === "you" ? "ME" : prev.sender.split(" ")[0]}: ${prev.text.replace(/\s+/g, " ")}`);
    out.push(`${r.id} ${r.at.slice(2, 10)} ${r.sender === "you" ? "ME" : r.sender.split(" ")[0]}: ${r.text.replace(/\s+/g, " ").slice(0, 600)}`);
  });
  return out.join("\n");
}
