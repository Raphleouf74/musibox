// Musibox service worker: the app opens instantly and still opens offline.
// - the app shell (page, styles, script, icons) is served from cache and refreshed in the background
// - covers and fonts are cached as you browse, so saved playlists still look right offline
// - API calls are never cached: songs, search and previews always come from the network
const VERSION = 'musibox-v11';
const SHELL = ['/', '/style.css', '/app.js', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/favicon.svg'];
const MEDIA = 'musibox-media';
const MEDIA_MAX = 150;
const MEDIA_HOSTS = /(^|\.)(dzcdn\.net|fonts\.googleapis\.com|fonts\.gstatic\.com)$/;

self.addEventListener('install', (e) => {
    e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
    e.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(keys.filter((k) => k !== VERSION && k !== MEDIA).map((k) => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

async function trim(cache) {
    const keys = await cache.keys();
    if (keys.length > MEDIA_MAX) await Promise.all(keys.slice(0, keys.length - MEDIA_MAX).map((k) => cache.delete(k)));
}

self.addEventListener('fetch', (e) => {
    const req = e.request;
    if (req.method !== 'GET') return;
    const url = new URL(req.url);

    if (url.origin !== location.origin) {            // covers + fonts: cache first
        if (!MEDIA_HOSTS.test(url.hostname)) return;
        e.respondWith(caches.open(MEDIA).then(async (cache) => {
            const hit = await cache.match(req);
            if (hit) return hit;
            try {
                const res = await fetch(req);
                if (res.ok || res.type === 'opaque') { cache.put(req, res.clone()); trim(cache); }
                return res;
            } catch { return hit || Response.error(); }
        }));
        return;
    }

    if (url.pathname.startsWith('/embed/')) return;  // embeds always load fresh

    if (req.mode === 'navigate') {                   // pages: network first, cached shell when offline
        e.respondWith(fetch(req).catch(() => caches.match('/')));
        return;
    }

    e.respondWith(caches.open(VERSION).then(async (cache) => {   // files: show the cached copy, refresh behind it
        const hit = await cache.match(req);
        const fresh = fetch(req).then((res) => { if (res.ok) cache.put(req, res.clone()); return res; }).catch(() => hit);
        return hit || fresh;
    }));
});