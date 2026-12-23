// オフライン起動用の Service Worker。
// 画面の部品だけを扱う。大きなモデルは worker.ts が別のキャッシュ（reader-assets-*）で管理する。
const SHELL = "reader-shell-__BUILD__"; // ビルド時に内容のハッシュへ置き換わる
const FILES = __FILES__;                // ビルド時に一覧へ置き換わる

self.addEventListener("install", (e) => {
  // cache: "reload" で HTTP キャッシュを避け、必ず新しい版を保存する
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: "reload" })))).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  // 古い画面部品だけを消す。モデルは再取得に時間がかかるため残す
  e.waitUntil(caches.keys()
    .then((ks) => Promise.all(ks.filter((k) => k.startsWith("reader-shell-") && k !== SHELL).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET" || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(caches.open(SHELL).then((c) => c.match(e.request, { ignoreSearch: true })).then((hit) => hit || fetch(e.request)));
});
