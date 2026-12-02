/* 캘린더 앱 서비스 워커: 오프라인으로 열기 + 아침 알림 표시 */
const VERSION = "2026-12-02.1";
const CACHE = "cal-" + VERSION;
const SHELL = ["./", "index.html", "manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png", "icons/icon.svg"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith("cal-") && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function isAppPage(url) {
  const scope = self.registration.scope;
  const bare = url.origin + url.pathname;
  return bare === scope || bare === scope + "index.html";
}

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // Google requests go straight to the network

  if (req.mode === "navigate" && isAppPage(url)) {
    // newest app when online (3 s limit), last saved copy when offline
    e.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const net = await Promise.race([
          fetch(req, { cache: "no-store" }),
          new Promise((_, reject) => setTimeout(() => reject(new Error("slow")), 3000))
        ]);
        if (net.ok) { cache.put("index.html", net.clone()); return net; }
        return (await cache.match("index.html")) || net;
      } catch (err) {
        return (await cache.match("index.html")) || (await cache.match("./")) || Response.error();
      }
    })());
    return;
  }

  if (SHELL.some(p => url.pathname.endsWith("/" + p) && p !== "./")) {
    e.respondWith(caches.match(req, { ignoreSearch: true }).then(hit => hit || fetch(req)));
  }
});

self.addEventListener("push", e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : "" }; }
  e.waitUntil(self.registration.showNotification(d.title || "오늘 일정", {
    body: d.body || "",
    tag: d.tag || "today",
    icon: "icons/icon-192.png",
    data: { url: d.url || "./" }
  }));
});

self.addEventListener("notificationclick", e => {
  e.notification.close();
  const target = new URL((e.notification.data && e.notification.data.url) || "./", self.registration.scope).href;
  const today = /[?&]today=1/.test(target);
  e.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of list) {
      if (!c.url.startsWith(self.registration.scope)) continue;
      try { await c.focus(); } catch (err) {}
      if (today) c.postMessage({ type: "open-today" });
      return;
    }
    await self.clients.openWindow(target);
  })());
});
