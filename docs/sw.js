// オフライン起動用の Service Worker。
// 画面の部品だけを扱う。大きなモデルは worker.ts が別のキャッシュ（reader-assets-*）で管理する。
const SHELL = "reader-shell-50ce0b46b0d1"; // ビルド時に内容のハッシュへ置き換わる
const FILES = ["./","./main.js","./worker.js","./manifest.webmanifest","./icon-192.png","./assets/sample-doc.png","./assets/sample-digits.png","./ort-1.20.1/ort.wasm.min.mjs","./ort-1.20.1/ort-wasm-simd-threaded.mjs","./ort-1.31.1/ort.wasm.min.mjs","./ort-1.31.1/ort-wasm-simd-threaded.mjs"];                // ビルド時に一覧へ置き換わる

// 複数スレッドの WASM には COOP/COEP ヘッダーが必要だが、GitHub Pages では設定できないため、ここで付け足す。
// iPhone は 1 スレッドで合格しているので、動作条件を変えないよう対象から外す。
const ISOLATE = !/iPhone|iPad|iPod/.test(navigator.userAgent);
function isolate(res) {
  if (!ISOLATE || !res.ok) return res;
  const h = new Headers(res.headers);
  h.set("Cross-Origin-Opener-Policy", "same-origin");
  h.set("Cross-Origin-Embedder-Policy", "require-corp");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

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
  e.respondWith(caches.open(SHELL).then((c) => c.match(e.request, { ignoreSearch: true })).then((hit) => hit ? isolate(hit) : fetch(e.request)));
});
