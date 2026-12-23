// ビルド: TypeScript の結合、manifest の生成、Service Worker への一覧の埋め込み
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });
cpSync("static", "dist", { recursive: true });
await build({
  entryPoints: ["src/main.ts", "src/worker.ts"], outdir: "dist", bundle: true, format: "esm",
  minify: true, target: ["safari16.4", "chrome120"], charset: "utf8", logLevel: "warning",
});
// 相対パスだけを使い、GitHub Pages の /リポジトリ名/ 配下でも動くようにする
writeFileSync("dist/manifest.webmanifest", JSON.stringify({
  name: "文字読み上げ 段階0検証", short_name: "読み上げ検証", lang: "ja", id: "./", start_url: "./", scope: "./", display: "standalone",
  background_color: "#123456", theme_color: "#123456",
  icons: [192, 512].map((n) => ({ src: `icon-${n}.png`, sizes: `${n}x${n}`, type: "image/png" })),
}));
writeFileSync("dist/.nojekyll", ""); // GitHub Pages の変換処理を止める

// 起動に必要な小さなファイル。大きなモデルと WASM は初回の「開始」で取得する
const files = ["index.html", "main.js", "worker.js", "manifest.webmanifest", "icon-192.png", "assets/sample-doc.png", "assets/sample-digits.png",
  ...["1.20.1", "1.31.1"].flatMap((v) => [`ort-${v}/ort.wasm.min.mjs`, `ort-${v}/ort-wasm-simd-threaded.mjs`])];
const hash = createHash("sha256");
for (const f of files) hash.update(readFileSync(`dist/${f}`));
const sw = readFileSync("dist/sw.js", "utf8");
hash.update(sw);
writeFileSync("dist/sw.js", sw.replace("__BUILD__", hash.digest("hex").slice(0, 12)).replace("__FILES__", JSON.stringify(["./", ...files.slice(1).map((f) => `./${f}`)])));
