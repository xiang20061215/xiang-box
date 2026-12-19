/* 祥盒子 XiangBox Service Worker：只缓存页面外壳，绝不缓存接口和文件 */
const CACHE = "xiangbox-send-shell-20261220j";
const SHELL = [
  "/",
  "/send.css?v=20261220j",
  "/send.js?v=20261220j",
  "/features.css?v=20261220j",
  "/features.js?v=20261220j",
  "/framework7-bundle.min.css?v=20261220j",
  "/framework7-bundle.min.js?v=20261220j",
  "/app.css?v=20261220j",
  "/app.js?v=20261220j",
  "/extras.css?v=20261220j",
  "/extras.js?v=20261220j",
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
];
self.addEventListener("install", (ev) => {
  ev.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (ev) => {
  ev.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
self.addEventListener("fetch", (ev) => {
  const url = new URL(ev.request.url);
  // 接口、分享、文件下载一律走网络，绝不缓存
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/share/") || url.pathname.startsWith("/t/") || url.pathname.startsWith("/s/") || url.pathname.startsWith("/game/")) return;
  if (ev.request.method !== "GET") return;
  // 页面导航：网络优先（拿最新版），断网时用缓存外壳
  if (ev.request.mode === "navigate") {
    ev.respondWith(fetch(ev.request).catch(() => caches.match("/")));
    return;
  }
  // 静态外壳：缓存优先，后台更新
  ev.respondWith(
    caches.match(ev.request).then((hit) => {
      const net = fetch(ev.request).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(ev.request, copy));
        }
        return res;
      }).catch(() => hit);
      return hit || net;
    })
  );
});
