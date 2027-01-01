// Service worker: caches the app shell so the app opens offline.
// Roads (OSM) and relief (DEM) are kept by the app itself in IndexedDB; other
// origins (OSM API, Overpass, AWS terrain tiles, map tiles) are never touched.

const CACHE = 'ht3d-shell-v16';

function scopeRoot() {
  return new URL('./', self.registration.scope).href;
}

function sameOrigin(url) {
  return new URL(url, self.location.href).origin === self.location.origin;
}

async function precacheShell() {
  const root = scopeRoot();
  const indexUrl = new URL('index.html', root).href;
  const response = await fetch(indexUrl, { cache: 'reload' });
  if (!response.ok) throw new Error(`index.html: HTTP ${response.status}`);
  const html = await response.clone().text();

  const cache = await caches.open(CACHE);
  await cache.put(root, response.clone());
  await cache.put(indexUrl, response);

  const urls = new Set([
    new URL('manifest.webmanifest', root).href,
    new URL('icon.svg', root).href,
    new URL('icon-192.png', root).href,
    new URL('icon-512.png', root).href,
    new URL('icon-maskable-192.png', root).href,
    new URL('icon-maskable-512.png', root).href,
    new URL('apple-touch-icon.png', root).href,
    new URL('maplibre/maplibre-gl-worker.mjs', root).href,
  ]);
  // The built script and stylesheet carry hashed names: read them from the
  // fresh index.html so every deployment caches its own bundle.
  const attr = /(?:src|href)="([^"]+)"/g;
  let match;
  while ((match = attr.exec(html))) {
    const raw = match[1];
    if (/^(data:|blob:|#)/.test(raw)) continue;
    const resolved = new URL(raw, root).href;
    if (sameOrigin(resolved)) urls.add(resolved);
  }

  await Promise.all(
    Array.from(urls, (url) =>
      cache.add(new Request(url, { cache: 'reload' })).catch(() => {
        /* optional file: the rest of the shell is still cached */
      }),
    ),
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(precacheShell().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

async function cachedPage() {
  const root = scopeRoot();
  return (
    (await caches.match(root, { ignoreSearch: true })) ||
    (await caches.match(new URL('index.html', root).href))
  );
}

async function handleNavigation(request) {
  const root = scopeRoot();
  const indexUrl = new URL('index.html', root).href;
  const network = fetch(request).then(async (response) => {
    if (response.ok) {
      const copy = response.clone();
      const cache = await caches.open(CACHE);
      await Promise.all([cache.put(root, copy.clone()), cache.put(indexUrl, copy)]);
    }
    return response;
  });
  const cached = await cachedPage();
  if (!cached) return network;

  // Slow network: show the cached app quickly, the fresh copy still lands in
  // the cache for the next visit. Offline, the failed fetch returns the cache.
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), 2500);
  });
  try {
    const fresh = await Promise.race([network, timeout]);
    clearTimeout(timer);
    if (fresh) return fresh;
    network.catch(() => {});
    return cached;
  } catch {
    clearTimeout(timer);
    return cached;
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith('/sw.js')) return;

  if (request.mode === 'navigate') {
    event.respondWith(handleNavigation(request));
    return;
  }

  // The browser reads the manifest to decide whether the app can be installed:
  // always give it the network copy when there is one, the cache only offline.
  if (url.pathname.endsWith('/manifest.webmanifest')) {
    event.respondWith(
      fetch(request)
        .then(async (response) => {
          if (response.ok) {
            const cache = await caches.open(CACHE);
            void cache.put(request, response.clone());
          }
          return response;
        })
        .catch(async () => (await caches.match(request)) || Response.error()),
    );
    return;
  }

  event.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const hit = await cache.match(request);
      if (hit) return hit;
      try {
        const response = await fetch(request);
        if (response.ok && response.type === 'basic') {
          void cache.put(request, response.clone());
        }
        return response;
      } catch {
        return Response.error();
      }
    }),
  );
});
