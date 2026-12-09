// ardia browse script < scripts/x-bookmarks.js --out data/inbox/x-<date>.json
// Run with the X bookmarks page (x.com/i/history, Bookmarks tab) open in your Ardia tab.
const seen = new Map();
let still = 0;
for (let round = 0; round < 400 && still < 6; round++) {
  const batch = await page.evaluate(() => [...document.querySelectorAll('article[data-testid="tweet"]')].map((a) => {
    const time = a.querySelector('time');
    const link = time?.closest('a')?.getAttribute('href');
    const user = a.querySelector('[data-testid="User-Name"]')?.innerText.split('\n');
    const texts = [...a.querySelectorAll('[data-testid="tweetText"]')].map((t) => t.innerText);
    const imgs = [...a.querySelectorAll('img[src*="pbs.twimg.com/media"], video[poster]')]
      .map((m) => (m.getAttribute('poster') || m.getAttribute('src')).replace(/name=\w+/, 'name=medium'));
    const card = a.querySelector('[data-testid="card.wrapper"]');
    const cardLink = card?.querySelector('a')?.getAttribute('href') || null;
    const cardImg = card?.querySelector('img')?.getAttribute('src') || null;
    return { link, author: user ? `${user[0]} ${user.find((u) => u.startsWith('@')) || ''}`.trim() : null,
      text: texts[0] || '', quoted: texts.slice(1).join('\n---\n') || null,
      cardText: card?.innerText || null, cardLink, time: time?.getAttribute('datetime'),
      media: [...new Set(cardImg ? [...imgs, cardImg] : imgs)], video: !!a.querySelector('video') };
  }));
  const before = seen.size;
  for (const t of batch) if (t.link && !seen.has(t.link)) seen.set(t.link, t);
  still = seen.size === before ? still + 1 : 0;
  await page.evaluate(() => window.scrollBy(0, window.innerHeight * 1.5));
  await new Promise((r) => setTimeout(r, 1300));
}
return [...seen.values()].map((t) => ({
  source: 'x',
  source_id: t.link.split('/status/')[1]?.split('/')[0] || t.link,
  url: 'https://x.com' + t.link.replace(/\/(photo|video|analytics).*$/, ''),
  title: (t.text || t.cardText || '').split('\n')[0].slice(0, 140) || `post by ${t.author}`,
  text: [t.text, t.quoted && `Quoting: ${t.quoted}`, t.cardText && `Card: ${t.cardText}`, t.cardLink && `Link: ${t.cardLink}`,
    t.video && '(has video)'].filter(Boolean).join('\n\n'),
  author: t.author,
  collection: 'X bookmarks',
  saved_at: t.time,  // X doesn't expose when you bookmarked; this is when it was posted
  media: t.media,
}));
