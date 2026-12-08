/* Cache game assets for fast reloads: disk parts, state images, BIOS */
const CACHE = "ra2-assets-v2";
const CACHE_RE = /\/(system\/.*\.zst|state\/.*\.zst|bios\/.*\.bin)(?:$|\?)/i;

self.addEventListener("install", (event) => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = event.request.url;
  if (event.request.method !== "GET" || !CACHE_RE.test(url)) return;

  event.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const hit = await cache.match(event.request);
      if (hit) return hit;
      try {
        const res = await fetch(event.request);
        if (res && res.ok) {
          cache.put(event.request, res.clone()).catch(() => {});
        }
        return res;
      } catch (err) {
        const again = await cache.match(event.request);
        if (again) return again;
        throw err;
      }
    })
  );
});
