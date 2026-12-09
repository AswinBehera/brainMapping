// ardia browse script --timeout 10m --out data/inbox/youtube-<date>.json < scripts/youtube-watch-later.js
// Run with https://www.youtube.com/playlist?list=WL open in your Ardia tab.
let still = 0, last = 0;
for (let i = 0; i < 300 && still < 5; i++) {
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await new Promise((r) => setTimeout(r, 1500));
  const n = await page.evaluate(() => document.querySelectorAll('ytd-playlist-video-renderer').length);
  still = n === last ? still + 1 : 0; last = n;
}
const rows = await page.evaluate(() => [...document.querySelectorAll('ytd-playlist-video-renderer')].map((v) => {
  const a = v.querySelector('a#video-title');
  const id = new URL(a.href).searchParams.get('v');
  return { id, title: a.getAttribute('title') || a.innerText.trim(),
    channel: v.querySelector('ytd-channel-name a, #channel-name a')?.innerText.trim() || null,
    meta: v.querySelector('#video-info')?.innerText.replace(/\s+/g, ' ').trim() || null,
    length: v.querySelector('badge-shape .yt-badge-shape__text, ytd-thumbnail-overlay-time-status-renderer')?.innerText.trim() || null };
}));
return rows.filter((r) => r.id).map((r) => ({
  source: 'youtube', source_id: r.id, url: `https://www.youtube.com/watch?v=${r.id}`,
  title: r.title, text: [r.meta, r.length && `Length ${r.length}`].filter(Boolean).join(' · '),
  author: r.channel, collection: 'YouTube Watch Later',
  media: [`https://i.ytimg.com/vi/${r.id}/hqdefault.jpg`],
}));
