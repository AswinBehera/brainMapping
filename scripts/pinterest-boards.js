// Resumable: run repeatedly until it prints {"done": true}; each run saves its boards in `state`.
//   ardia browse open https://www.pinterest.com/<you>/_saved/
//   ardia browse script --timeout 10m < scripts/pinterest-boards.js          (repeat)
//   ardia browse script --out data/inbox/pinterest-<date>.json <<< 'return state.pinRows'
// Private (secret) boards are included: they show on your own profile when signed in.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const started = Date.now();
if (!state.pinBoards) {
  const me = await page.evaluate(() => location.pathname.split('/')[1]);
  const found = new Map();
  await page.evaluate(() => window.scrollTo(0, 0)); await sleep(2500);
  // Pinterest virtualises the grid, so collect boards while scrolling, not after.
  for (let i = 0, still = 0; i < 40 && still < 4; i++) {
    const got = await page.evaluate((me) => [...document.querySelectorAll(`a[href^="/${me}/"]`)]
      .map((a) => [a.getAttribute('href'), a.innerText.split(',')[0].trim(), !!a.querySelector('[aria-label*="Private" i], [aria-label*="Secret" i]')])
      .filter(([h, t]) => t && h.split('/').length === 4 && !/\/_/.test(h)), me);
    const before = found.size;
    for (const [h, t, priv] of got) found.set(h, [h, t, priv]);
    still = found.size === before ? still + 1 : 0;
    await page.evaluate(() => window.scrollBy(0, 1200)); await sleep(800);
  }
  // Last: every pin you've saved, so pins outside any board are caught too.
  state.pinBoards = [...found.values(), [`/${me}/_pins/`, 'All pins', false]];
  state.pinDone = []; state.pinRows = [];
}
const have = new Set(state.pinRows.map((r) => r.source_id));
for (const [href, name, priv] of state.pinBoards) {
  if (state.pinDone.includes(href)) continue;
  if (Date.now() - started > 7 * 60e3) return { done: false, boards: state.pinDone.length, of: state.pinBoards.length, pins: state.pinRows.length };
  await page.goto('https://www.pinterest.com' + href);
  await sleep(2500);
  const pins = new Map();
  const cap = name === 'All pins' ? 120 : 40;
  for (let i = 0, still = 0; i < cap && still < 4; i++) {
    const got = await page.evaluate(() => {
      // stop at Pinterest's "More ideas" recommendations under a board
      const moreAt = [...document.querySelectorAll('h2, h3')].find((h) => /more ideas|more like this/i.test(h.innerText))?.getBoundingClientRect().top ?? Infinity;
      return [...document.querySelectorAll('[data-test-id="pin"], [data-grid-item="true"]')].filter((el) => el.getBoundingClientRect().top < moreAt).map((el) => {
        const a = el.querySelector('a[href*="/pin/"]');
        const img = el.querySelector('img');
        const src = img?.getAttribute('src') || '';
        return { pin: a?.getAttribute('href')?.match(/\/pin\/([^/]+)/)?.[1], alt: img?.getAttribute('alt') || '',
          title: el.querySelector('[data-test-id="pinrep-footer-organic-title"]')?.innerText || '',
          img: src.replace(/\/\d+x(\d+)?\//, '/736x/'), video: !!el.querySelector('video') };
      }).filter((p) => p.pin);
    });
    const before = pins.size;
    for (const p of got) if (!pins.has(p.pin)) pins.set(p.pin, p);
    still = pins.size === before ? still + 1 : 0;
    const more = await page.evaluate(() => [...document.querySelectorAll('h2, h3')].some((h) => /more ideas|more like this/i.test(h.innerText) && h.getBoundingClientRect().top < innerHeight));
    if (more) break;
    await page.evaluate(() => window.scrollBy(0, 1800));
    await sleep(700);
  }
  let i = 0;
  for (const p of pins.values()) {
    if (have.has(p.pin)) continue;
    have.add(p.pin);
    state.pinRows.push({ source: 'pinterest', source_id: p.pin, url: `https://www.pinterest.com/pin/${p.pin}/`,
      title: (p.title || p.alt || `Pin on ${name}`).slice(0, 140), text: p.alt && p.alt !== p.title ? p.alt : null,
      collection: name === 'All pins' ? 'Pinterest / no board' : `Pinterest / ${name}`, media: p.img ? [p.img] : [],
      raw: { board: href, order: ++i, video: p.video, private: priv } });
  }
  state.pinDone.push(href);
}
return { done: true, boards: state.pinDone.length, pins: state.pinRows.length };
