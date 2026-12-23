// ============================================================
// worker.ts : OCR アダプター。画面を固めないよう Web Worker 内で推論する
// ============================================================
import {
  ctcDecode, dbPostprocess, detInputSize, fullRect, groupRows, joinRow, readingRect, recWidths, sampleToTensor,
  type RgbaImage, type TextRow,
} from "./core.ts";

// ONNX Runtime は版を切り替えて比較するため、実行時に動的 import する。必要な型だけを定義する
interface OrtTensor { data: Float32Array; dims: readonly number[]; dispose(): void }
interface OrtSession {
  inputNames: string[]; outputNames: string[];
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>;
}
interface Ort {
  env: { wasm: { numThreads: number; proxy: boolean; wasmPaths: unknown; wasmBinary?: ArrayBuffer } };
  Tensor: new (type: "float32", data: Float32Array, dims: number[]) => OrtTensor;
  InferenceSession: { create(model: Uint8Array, opt: object): Promise<OrtSession> };
}

export type ToWorker =
  | { type: "init"; base: string; runtime: string; threads: number }
  | { type: "ocr"; id: number; image: RgbaImage; maxSide: number };
export type FromWorker =
  | { type: "progress"; loaded: number; total: number; label: string }
  | { type: "ready"; loadMs: number }
  | { type: "row"; id: number; row: TextRow } // 1 行読めるたびに届く
  | { type: "result"; id: number; rows: TextRow[]; detMs: number; recMs: number }
  | { type: "error"; id: number | null; message: string };

/** モデルなど大きなファイルの保存先。中身を差し替えるときは末尾の番号を上げる */
export const ASSET_CACHE = "reader-assets-v1";

const post = (m: FromWorker) => (self as unknown as Worker).postMessage(m);
let ort: Ort, det: OrtSession, rec: OrtSession, dict: string[];

/** 端末内キャッシュを優先して取得し、なければダウンロードして保存する */
async function asset(url: string, label: string): Promise<ArrayBuffer> {
  const cache = await caches.open(ASSET_CACHE);
  const hit = await cache.match(url);
  if (hit) return hit.arrayBuffer();
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`${label}を取得できません（HTTP ${res.status}）`);
  // gzip 配信では Content-Length と展開後の大きさが一致しないため、進捗はあくまで目安
  const total = Number(res.headers.get("content-length")) || 0;
  const parts: BlobPart[] = [];
  let loaded = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); loaded += value.length;
    post({ type: "progress", loaded, total, label });
  }
  const blob = new Blob(parts);
  await cache.put(url, new Response(blob)); // 途中で切れた場合はここに到達しないので、壊れた断片は残らない
  return blob.arrayBuffer();
}

async function init(base: string, runtime: string, threads: number): Promise<void> {
  const t0 = performance.now();
  const dir = `${base}ort-${runtime}/`;
  ort = (await import(/* @vite-ignore */ `${dir}ort.wasm.min.mjs`)) as unknown as Ort;
  // WebGPU を含まない通常の WASM 版を明示する（iOS のメモリ異常の報告を避けるため）
  ort.env.wasm.wasmPaths = { mjs: `${dir}ort-wasm-simd-threaded.mjs`, wasm: `${dir}ort-wasm-simd-threaded.wasm` };
  ort.env.wasm.wasmBinary = await asset(`${dir}ort-wasm-simd-threaded.wasm`, "実行環境");
  ort.env.wasm.numThreads = self.crossOriginIsolated ? threads : 1; // 複数スレッドには COOP/COEP（sw.js が付与）が必須
  ort.env.wasm.proxy = false;  // すでに Worker の中にいる
  // 形状が毎回変わるため、形状ごとの割り当て計画を保持させず、メモリの増加を抑える
  const opt = { executionProviders: ["wasm"], graphOptimizationLevel: "all", enableMemPattern: false };
  dict = new TextDecoder().decode(await asset(`${base}assets/dict.txt`, "文字一覧")).split("\n");
  // 2 つのモデルは順番に読み込む。同時に展開するとメモリの山が重なる
  det = await ort.InferenceSession.create(new Uint8Array(await asset(`${base}assets/det.onnx`, "文字検出モデル")), opt);
  rec = await ort.InferenceSession.create(new Uint8Array(await asset(`${base}assets/rec.onnx`, "文字認識モデル")), opt);
  post({ type: "ready", loadMs: performance.now() - t0 });
}

/** 1 入力 1 出力のモデルを実行する。テンソルはその場で解放する */
async function run<T>(s: OrtSession, data: Float32Array, dims: number[], use: (o: OrtTensor) => T): Promise<T> {
  const input = new ort.Tensor("float32", data, dims);
  const out = (await s.run({ [s.inputNames[0]!]: input }))[s.outputNames[0]!]!;
  try { return use(out); } finally { input.dispose(); out.dispose(); }
}

async function ocr(id: number, image: RgbaImage, maxSide: number): Promise<void> {
  const t0 = performance.now();
  const { w, h } = detInputSize(image.width, image.height, maxSide);
  const rects = await run(det, sampleToTensor(image, fullRect(image.width, image.height), w, h), [1, 3, h, w],
    (o) => dbPostprocess(o.data, w, h, image.width, image.height));
  const t1 = performance.now();
  const rows: TextRow[] = [];
  // 検出が終わってから 1 領域ずつ認識する。まとめて処理するより遅いが、メモリの最大値は小さい
  // 上の行から順に認識し、1 行読めた時点で画面側へ渡す（読み上げを早く始めるため）
  for (const line of groupRows(rects)) {
    const parts: TextRow[] = [];
    for (const rect of line) {
      const r = readingRect(rect);
      const { content, tensor } = recWidths(r);
      parts.push(await run(rec, sampleToTensor(image, r, content, 48, tensor), [1, 3, 48, tensor],
        (o) => ctcDecode(o.data, o.dims[1]!, o.dims[2]!, dict)));
    }
    const row = joinRow(parts);
    if (row) { rows.push(row); post({ type: "row", id, row }); }
  }
  post({ type: "result", id, rows, detMs: t1 - t0, recMs: performance.now() - t1 });
}

self.onmessage = async (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  try {
    if (m.type === "init") await init(m.base, m.runtime, m.threads);
    else await ocr(m.id, m.image, m.maxSide);
  } catch (err) {
    post({ type: "error", id: m.type === "ocr" ? m.id : null, message: err instanceof Error ? err.message : String(err) });
  }
};
