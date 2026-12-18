// Instagram pictures for brainMapping: one post every 2–3 s, resumable through state.
const CODES = ["C1ZXcIMSvBX", "C0SouEavk-Q", "C0mpq9nMG0Q"];
state.done ??= {};
for (const k in state.done) if (!state.done[k]?.img) delete state.done[k];   // retry misses (the first run hit a dead endpoint)
const t0 = Date.now();
await page.goto("https://www.instagram.com/");
let n = 0;
for (const code of CODES) {
  if (code in state.done) continue;
  if (Date.now() - t0 > 2 * 60 * 1000) break;   // short runs: if Ardia goes away, little is lost
  // no navigation: fetch the post's HTML from the Instagram page we're already on and read og:image
  // (opening ~700 post pages crashed Ardia three times, in its console capture)
  state.done[code] = await page.evaluate(async (code) => {
    try {
      const r = await fetch("/p/" + code + "/", { credentials: "include" });
      if (r.status === 429) return { wait: true };
      if (!r.ok) return { status: r.status };
      const html = await r.text();
      const m = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/) || html.match(/content="([^"]+)"[^>]+property="og:image"/);
      return { img: m ? m[1].replace(/&amp;/g, "&") : null };
    } catch (e) { return { error: String(e).slice(0, 80) }; }
  }, code);
  if (state.done[code]?.wait) { delete state.done[code]; await new Promise((r) => setTimeout(r, 60000)); continue; }
  n++;
  await new Promise((r) => setTimeout(r, 3500 + Math.random() * 1500));
}
const vals = Object.values(state.done);
return { thisRun: n, done: vals.length, of: CODES.length, withImage: vals.filter((v) => v.img).length, results: state.done };
