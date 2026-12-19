// minimal-service-worker-rule:
// Maintain this app so it always works cleanly without this service worker.
// The service worker is strictly for offline caching and PWA installability.

const CACHE_NAME = 'video-recompressor-v2';
const LOCAL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './recompress-math.js',
  './manifest.webmanifest',
  './icon.svg',
  './icon-192.png',
  './icon-512.png',
];

const MEDIABUNNY_URL =
  'https://cdn.jsdelivr.net/npm/mediabunny@1.66.8/dist/bundles/mediabunny.min.mjs';

function isCacheableCorsResponse(response) {
  return Boolean(response && response.ok && response.type === 'cors' && !response.redirected);
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(LOCAL_ASSETS);
    // Best-effort precache of pinned Mediabunny bundle; offline-shell install still succeeds if CDN is unreachable.
    try {
      const resp = await fetch(new Request(MEDIABUNNY_URL, { mode: 'cors' }));
      if (isCacheableCorsResponse(resp)) {
        await cache.put(MEDIABUNNY_URL, resp);
      }
    } catch {
      // Ignored: runtime fetch handler caches on first online load.
    }
  })());
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key)),
      ),
    ),
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  if (request.mode === 'navigate') {
    event.respondWith(
      caches.match(request).then(
        (cached) => cached || fetch(request).catch(() => caches.match('./index.html')),
      ),
    );
    return;
  }

  if (request.url === MEDIABUNNY_URL) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((resp) => {
          if (isCacheableCorsResponse(resp)) {
            const copy = resp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return resp;
        });
      }),
    );
    return;
  }

  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.match(request).then((cached) => cached || fetch(request)),
    );
  }
});
