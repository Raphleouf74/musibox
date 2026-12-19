// Draws the 1200x630 card shown when a playlist link is pasted in WhatsApp, Discord, iMessage...
// A blurred cover as background, with the first 4 covers as a rounded 2x2 mosaic on top.
// Needs `sharp` (npm install). Without it, server.js falls back to the playlist's first cover.
let sharp = null;
try { sharp = (await import('sharp')).default; } catch { console.warn('[OG] sharp is not installed: link previews will use a single cover'); }

const W = 1200, H = 630, T = 268, GAP = 14;
const TTL = 60 * 60 * 1000;
const cache = new Map();

const bigger = (url) => url.replace('250x250', '500x500'); // Deezer serves the same cover in several sizes
const trusted = (url) => { try { return new URL(url).hostname.endsWith('dzcdn.net'); } catch { return false; } };

async function grab(url) {
  if (!trusted(url)) return null; // covers only ever come from Deezer
  for (const u of [bigger(url), url]) {
    try {
      const res = await fetch(u, { signal: AbortSignal.timeout(6000) });
      if (res.ok) return Buffer.from(await res.arrayBuffer());
    } catch { /* try the next size */ }
  }
  return null;
}

const generic = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#4a3cf7"/><stop offset="1" stop-color="#ff4f81"/></linearGradient></defs>
  <rect width="${W}" height="${H}" fill="url(#g)"/>
  <g fill="#fff"><rect x="472" y="285" width="68" height="160" rx="34"/><rect x="566" y="185" width="68" height="260" rx="34"/><rect x="660" y="252" width="68" height="193" rx="34"/></g>
</svg>`;

export async function render(key, covers) {
  if (!sharp) return null;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.image;

  const images = (await Promise.all(covers.slice(0, 4).map(grab))).filter(Boolean);
  let image;
  if (!images.length) {
    image = await sharp(Buffer.from(generic)).jpeg({ quality: 85 }).toBuffer();
  } else {
    const mask = Buffer.from(`<svg width="${T}" height="${T}"><rect width="${T}" height="${T}" rx="36"/></svg>`);
    const background = await sharp(images[0]).resize(W, H, { fit: 'cover' }).blur(45).modulate({ brightness: 0.5, saturation: 1.4 }).toBuffer();
    const tiles = await Promise.all([0, 1, 2, 3].map((i) =>
      sharp(images[i % images.length]).resize(T, T, { fit: 'cover' }).composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer()));
    const size = 2 * T + GAP, x0 = (W - size) / 2, y0 = (H - size) / 2;
    image = await sharp(background)
      .composite(tiles.map((input, i) => ({ input, left: x0 + (i % 2) * (T + GAP), top: y0 + Math.floor(i / 2) * (T + GAP) })))
      .jpeg({ quality: 84 }).toBuffer();
  }
  cache.set(key, { image, at: Date.now() });
  if (cache.size > 100) cache.delete(cache.keys().next().value);
  return image;
}
