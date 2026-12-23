// Lets the dashboard open without a signal. The newest version always wins when there is one.
// When app.css or app.js changes, raise the number here and in index.html.
const CACHE = "assignments-2";
const SHELL = ["./", "app.css?v=2", "app.js?v=2", "icon.svg", "manifest.webmanifest"];

self.addEventListener("install", event => {
  self.skipWaiting();
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL)));
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith("assignments-") && name !== CACHE) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  // The list itself (data.json) and other sites are not our business: app.js handles those.
  if (event.request.method !== "GET" || url.origin !== self.location.origin
      || url.pathname.endsWith("/data.json")) return;
  event.respondWith(newestOrKept(event.request));
});

async function newestOrKept(request) {
  const cache = await caches.open(CACHE);
  const key = request.mode === "navigate" ? "./" : request.url;
  try {
    const answer = await Promise.race([
      fetch(request.url, { cache: "no-cache" }),
      new Promise((_, giveUp) => setTimeout(giveUp, 2500)),
    ]);
    if (answer.ok) {
      await cache.put(key, answer.clone());
      return answer;
    }
  } catch { /* no signal, or too slow: use the kept copy */ }
  return (await cache.match(key)) || fetch(request.url);
}
