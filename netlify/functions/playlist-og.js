// Netlify Edge Function: gives /playlist/:id its own link-preview card.
// Link-preview robots (WhatsApp, Discord, Slack, iMessage...) don't run JavaScript, so they would only
// ever see the generic page. For them, this swaps in the playlist's name and a cover mosaic.
// Real visitors get the normal page untouched, with no extra delay.
const API = 'https://musibox.onrender.com'; // keep in sync with API_BASE in app.js
const BOTS = /bot|crawl|spider|facebookexternalhit|facebot|whatsapp|discord|slack|telegram|twitter|linkedin|skype|embedly|preview|pinterest|mastodon|bluesky|applebot/i;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export default async (request, context) => {
  const response = await context.next();
  if (!BOTS.test(request.headers.get('user-agent') || '')) return response;

  const url = new URL(request.url);
  const id = url.pathname.split('/').filter(Boolean)[1] || '';
  if (!/^[A-Za-z0-9]{4,16}$/.test(id)) return response;

  let info = null;
  try {
    const res = await fetch(`${API}/api/playlists/${id}/preview`, { signal: AbortSignal.timeout(6000) });
    if (res.ok) info = await res.json();
  } catch { /* the server may be waking up: the generic card is better than nothing */ }

  const open = info && !info.protected;
  const title = open ? `${info.name} · Musibox` : info ? 'A private playlist on Musibox' : 'A playlist on Musibox';
  const description = open
    ? `${info.count} song${info.count === 1 ? '' : 's'}. Open it to hear 30-second previews.`
    : 'Open it to hear 30-second previews.';
  const image = `${API}/og/${open ? id : 'default'}.jpg`;

  const tags = `<!-- og:start -->
    <meta name="description" content="${esc(description)}" />
    <meta property="og:site_name" content="Musibox" />
    <meta property="og:type" content="website" />
    <meta property="og:url" content="${esc(url.origin + url.pathname)}" />
    <meta property="og:title" content="${esc(title)}" />
    <meta property="og:description" content="${esc(description)}" />
    <meta property="og:image" content="${esc(image)}" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta name="twitter:card" content="summary_large_image" />
    <!-- og:end -->`;

  const html = (await response.text())
    .replace(/<!-- og:start -->[\s\S]*?<!-- og:end -->/, tags)
    .replace(/<title>[^<]*<\/title>/, `<title>${esc(title)}</title>`);
  const headers = new Headers(response.headers);
  headers.set('content-type', 'text/html; charset=utf-8');
  headers.delete('content-length');
  return new Response(html, { status: response.status, headers });
};

export const config = { path: '/playlist/*' };
