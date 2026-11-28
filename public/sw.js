// RaRRcord service worker: makes the app installable and keeps static files on the device.
// Pages and the API always come from the network, because they carry signed-in, per-user data and
// a fresh CSP nonce on every load; only when the network is down does a page fall back to offline.html.
const VERSION = "rarrcord-v1";
const STATIC = VERSION + "-static";
const PRECACHE = ["/offline.html", "/favicon.svg", "/icons/icon-192.png", "/appearance.js", "/manifest.webmanifest"];

self.addEventListener("install", event => {
  event.waitUntil(caches.open(STATIC).then(cache => cache.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (!key.startsWith(VERSION)) await caches.delete(key);
    if (self.registration.navigationPreload) await self.registration.navigationPreload.enable();
    await self.clients.claim();
  })());
});

// Build output under /assets/ has content hashes in its names, so a cached copy never goes stale.
const hashed = path => path.startsWith("/assets/");
// Other public files keep their names between releases: serve the cached copy, refresh it in the background.
const publicFile = path => /^\/(fonts|noise|voice|icons)\//.test(path) || path === "/favicon.svg" || path === "/appearance.js";

self.addEventListener("fetch", event => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Never touch the API, sign-in and sign-out, or uploaded files.
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/signin") || url.pathname.startsWith("/signout") || url.pathname.startsWith("/cdn-cgi/")) return;

  if (request.mode === "navigate") {
    event.respondWith((async () => {
      try {
        return (await event.preloadResponse) || await fetch(request);
      } catch {
        return (await caches.match("/offline.html")) || Response.error();
      }
    })());
    return;
  }

  if (hashed(url.pathname)) {
    event.respondWith((async () => {
      const cached = await caches.match(request);
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok) {
        const copy = response.clone();
        event.waitUntil(caches.open(STATIC).then(cache => cache.put(request, copy)));
      }
      return response;
    })());
    return;
  }

  if (publicFile(url.pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(STATIC);
      const cached = await cache.match(request);
      const refresh = fetch(request).then(response => {
        if (response.ok) return cache.put(request, response.clone()).then(() => response);
        return response;
      });
      if (cached) {
        event.waitUntil(refresh.catch(() => {}));
        return cached;
      }
      return refresh;
    })());
  }
});
