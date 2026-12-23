// ============================================================
// core.ts : ブラウザにも ONNX Runtime にも依存しない純粋なロジック
// ヘキサゴナル構成の「内側」。Node だけで単体テストできる。
// ============================================================

/** RGBA 画像（canvas の ImageData と同じ並び） */
export interface RgbaImage { data: Uint8ClampedArray; width: number; height: number }

/** 傾きを持つ矩形。u は文字の進行方向、v は文字の下方向の単位ベクトル */
export interface RotRect {
  cx: number; cy: number; // 中心座標
  w: number; h: number;   // u 方向の長さ、v 方向の長さ
  ux: number; uy: number; // u の成分（v は (-uy, ux)）
}

/** 読み上げの単位となる 1 行 */
export interface TextRow { text: string; score: number }

// ---------- 検出の前処理 ----------

/** 検出モデルの入力寸法。長辺を maxSide 以下に抑え、32 の倍数に丸める */
export function detInputSize(w: number, h: number, maxSide: number): { w: number; h: number } {
  const ratio = Math.min(1, maxSide / Math.max(w, h)); // 拡大はしない
  const round32 = (x: number) => Math.max(32, Math.round((x * ratio) / 32) * 32);
  return { w: round32(w), h: round32(h) };
}

/**
 * 元画像の傾いた矩形を outW×outH に切り出し、[-1, 1] の BGR・CHW テンソルへ書き込む。
 * PP-OCR は BGR 前提で学習されているため、RGBA の並びを入れ替える。
 * tensorW が outW より大きい場合、右側の余白は 0 のまま残る（公式実装と同じ）。
 */
export function sampleToTensor(
  img: RgbaImage, r: RotRect, outW: number, outH: number, tensorW = outW,
): Float32Array {
  const out = new Float32Array(3 * outH * tensorW);
  const plane = outH * tensorW;
  const sx = r.w / outW, sy = r.h / outH; // 出力 1px あたりの元画像の長さ
  // 縮小時のジャギーを防ぐため、縮小率に応じて 1px を複数点で平均する（最大 4×4）
  const kx = Math.min(4, Math.max(1, Math.round(sx)));
  const ky = Math.min(4, Math.max(1, Math.round(sy)));
  const vx = -r.uy, vy = r.ux;
  const { data, width: W, height: H } = img;
  const norm = 1 / (127.5 * kx * ky);
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      let R = 0, G = 0, B = 0;
      for (let j = 0; j < ky; j++) {
        const b = (y + (j + 0.5) / ky) * sy - r.h / 2;
        for (let i = 0; i < kx; i++) {
          const a = (x + (i + 0.5) / kx) * sx - r.w / 2;
          // 画素中心が整数座標になるよう 0.5 を引き、画像端で止める
          const px = Math.min(W - 1, Math.max(0, r.cx + a * r.ux + b * vx - 0.5));
          const py = Math.min(H - 1, Math.max(0, r.cy + a * r.uy + b * vy - 0.5));
          const x0 = px | 0, y0 = py | 0;
          const x1 = Math.min(W - 1, x0 + 1), y1 = Math.min(H - 1, y0 + 1);
          const fx = px - x0, fy = py - y0;
          const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
          const p00 = (y0 * W + x0) * 4, p10 = (y0 * W + x1) * 4;
          const p01 = (y1 * W + x0) * 4, p11 = (y1 * W + x1) * 4;
          R += data[p00]! * w00 + data[p10]! * w10 + data[p01]! * w01 + data[p11]! * w11;
          G += data[p00 + 1]! * w00 + data[p10 + 1]! * w10 + data[p01 + 1]! * w01 + data[p11 + 1]! * w11;
          B += data[p00 + 2]! * w00 + data[p10 + 2]! * w10 + data[p01 + 2]! * w01 + data[p11 + 2]! * w11;
        }
      }
      const o = y * tensorW + x;
      out[o] = B * norm - 1;
      out[plane + o] = G * norm - 1;
      out[2 * plane + o] = R * norm - 1;
    }
  }
  return out;
}

/** 画像全体を表す矩形 */
export const fullRect = (w: number, h: number): RotRect =>
  ({ cx: w / 2, cy: h / 2, w, h, ux: 1, uy: 0 });

// ---------- 検出の後処理（DB: Differentiable Binarization） ----------

type Pt = [number, number];

/** 凸包（単調鎖）。入力は x, y の順に並べ替えて使う */
function convexHull(pts: Pt[]): Pt[] {
  const p = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o: Pt, a: Pt, b: Pt) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (src: Pt[]) => {
    const s: Pt[] = [];
    for (const q of src) {
      while (s.length >= 2 && cross(s[s.length - 2]!, s[s.length - 1]!, q) <= 0) s.pop();
      s.push(q);
    }
    s.pop();
    return s;
  };
  return [...half(p), ...half(p.reverse())];
}

/** 最小面積の外接矩形。凸包の各辺を向きの候補として総当たりする */
export function minAreaRect(points: Pt[]): RotRect {
  const hull = convexHull(points);
  let best: RotRect | null = null, bestArea = Infinity;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i]!, b = hull[(i + 1) % hull.length]!;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len === 0) continue;
    const ux = (b[0] - a[0]) / len, uy = (b[1] - a[1]) / len;
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const [x, y] of hull) {
      const u = x * ux + y * uy, v = -x * uy + y * ux;
      if (u < u0) u0 = u; if (u > u1) u1 = u;
      if (v < v0) v0 = v; if (v > v1) v1 = v;
    }
    const w = u1 - u0, h = v1 - v0;
    if (w * h < bestArea) {
      bestArea = w * h;
      const cu = (u0 + u1) / 2, cv = (v0 + v1) / 2;
      best = { cx: cu * ux - cv * uy, cy: cu * uy + cv * ux, w, h, ux, uy };
    }
  }
  const p = points[0]!;
  return upright(best ?? { cx: p[0], cy: p[1], w: 0, h: 0, ux: 1, uy: 0 });
}

/** u が右向き（±45 度以内）になるように軸を選び直す */
export function upright(r: RotRect): RotRect {
  let { ux, uy, w, h } = r;
  if (Math.abs(uy) > Math.abs(ux)) { [ux, uy] = [-uy, ux]; [w, h] = [h, w]; } // 90 度回す
  if (ux < 0) { ux = -ux; uy = -uy; }                                       // 180 度回す
  return { cx: r.cx, cy: r.cy, w, h, ux, uy };
}

/** 確率マップから文字領域を取り出し、元画像の座標で返す */
export function dbPostprocess(
  prob: Float32Array, w: number, h: number, srcW: number, srcH: number,
  opt = { thresh: 0.3, boxThresh: 0.6, unclip: 1.6, minSide: 3, maxBoxes: 200 },
): RotRect[] {
  const label = new Uint8Array(w * h);      // 0: 背景, 1: 未訪問の文字, 2: 訪問済み
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (prob[y * w + x]! <= opt.thresh) continue;
    // 2×2 の膨張。文字のわずかな隙間で行が分断されるのを防ぐ
    label[y * w + x] = 1;
    if (x + 1 < w) label[y * w + x + 1] = 1;
    if (y + 1 < h) { label[(y + 1) * w + x] = 1; if (x + 1 < w) label[(y + 1) * w + x + 1] = 1; }
  }
  const out: RotRect[] = [];
  const stack: number[] = [];
  const kx = srcW / w, ky = srcH / h;
  for (let s = 0; s < label.length && out.length < opt.maxBoxes; s++) {
    if (label[s] !== 1) continue;
    // 8 近傍の塗りつぶしで連結成分を 1 つ集める
    label[s] = 2; stack.push(s);
    let sum = 0, n = 0;
    const span = new Map<number, [number, number]>(); // 行ごとの左端と右端（凸包にはこれで十分）
    while (stack.length) {
      const i = stack.pop()!;
      const x = i % w, y = (i / w) | 0;
      sum += prob[i]!; n++;
      const sp = span.get(y);
      if (!sp) span.set(y, [x, x]);
      else { if (x < sp[0]) sp[0] = x; if (x > sp[1]) sp[1] = x; }
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const j = ny * w + nx;
        if (label[j] === 1) { label[j] = 2; stack.push(j); }
      }
    }
    if (sum / n < opt.boxThresh) continue;
    const pts: Pt[] = [];
    // 画素の外周まで含め、元画像の座標へ拡大してから矩形を求める
    for (const [y, [l, r]] of span) {
      pts.push([l * kx, y * ky], [(r + 1) * kx, y * ky], [l * kx, (y + 1) * ky], [(r + 1) * kx, (y + 1) * ky]);
    }
    const r = minAreaRect(pts);
    if (Math.min(r.w, r.h) < opt.minSide * Math.min(kx, ky)) continue;
    // DB は文字を細らせて出力するので、面積÷周長に比例した幅だけ外へ広げる
    const d = (r.w * r.h * opt.unclip) / (2 * (r.w + r.h));
    out.push({ ...r, w: r.w + 2 * d, h: r.h + 2 * d });
  }
  return out;
}

/** 縦長の領域は 90 度回して横向きに読む（公式実装と同じ 1.5 倍を境界とする） */
export function readingRect(r: RotRect): RotRect {
  return r.h >= r.w * 1.5 ? { cx: r.cx, cy: r.cy, w: r.h, h: r.w, ux: -r.uy, uy: r.ux } : r;
}

/** 認識モデルの入力幅。毎回違う形状を渡すとメモリが断片化するため、160 刻みに揃える */
export function recWidths(r: RotRect): { content: number; tensor: number } {
  const content = Math.min(2400, Math.max(8, Math.ceil((48 * r.w) / r.h)));
  return { content, tensor: Math.max(320, Math.ceil(content / 160) * 160) };
}

// ---------- 認識の後処理 ----------

/** CTC 復号。index 0 は空白記号、末尾はスペース。連続する同一記号は 1 つにまとめる */
export function ctcDecode(p: Float32Array, steps: number, classes: number, dict: string[]): { text: string; score: number } {
  let text = "", total = 0, count = 0, prev = 0;
  for (let t = 0; t < steps; t++) {
    let best = 0, bv = -Infinity;
    const o = t * classes;
    for (let c = 0; c < classes; c++) { const v = p[o + c]!; if (v > bv) { bv = v; best = c; } }
    if (best !== 0 && best !== prev) {
      text += best === classes - 1 ? " " : (dict[best - 1] ?? "");
      total += bv; count++;
    }
    prev = best;
  }
  return { text, score: count ? total / count : 0 };
}

/** 領域を上から下、左から右の順に並べ、同じ高さのものを 1 行にまとめる（認識の前に行う） */
export function groupRows(rects: RotRect[]): RotRect[][] {
  // 画像全体の傾きを補正する。幅の広い領域ほど向きが信頼できるため、幅で重み付けする
  let ax = 0, ay = 0;
  for (const r of rects) if (r.w > r.h) { ax += r.ux * r.w; ay += r.uy * r.w; }
  const n = Math.hypot(ax, ay) || 1;
  const cos = ax ? ax / n : 1, sin = ay / n;
  const pos = rects
    .map((r) => ({ r, x: r.cx * cos + r.cy * sin, y: -r.cx * sin + r.cy * cos }))
    .sort((p, q) => p.y - q.y);
  const rows: (typeof pos)[] = [];
  for (const p of pos) {
    const row = rows[rows.length - 1];
    const head = row?.[0];
    // 中心の高さの差が、低い方の文字高の半分未満なら同じ行とみなす
    if (row && head && Math.abs(p.y - head.y) < Math.min(p.r.h, head.r.h) * 0.5) row.push(p);
    else rows.push([p]);
  }
  return rows.map((row) => row.sort((p, q) => p.x - q.x).map((p) => p.r));
}

/** 1 行分の認識結果をつなぐ。読める文字がなければ null */
export function joinRow(parts: TextRow[]): TextRow | null {
  // 自信の低すぎる結果は雑音として捨てる（公式系実装と同じ下限）
  const ok = parts.filter((p) => p.text.trim() !== "" && p.score >= 0.5);
  if (!ok.length) return null;
  // 1 か所でも不確かなら行全体を不確かとして扱えるよう、最小値を採用する
  return { text: ok.map((p) => p.text.trim()).join(" "), score: Math.min(...ok.map((p) => p.score)) };
}

/** この値を下回る行は、断定せず「不確か」と前置きして読む（仮の閾値） */
export const UNSURE = 0.85;

/** 読み上げ文の組み立て */
export const toSpeech = (r: TextRow): string => (r.score < UNSURE ? `不確かです。${r.text}` : r.text);
export const NO_TEXT = "文字が見つかりませんでした。";

/** 読み上げの意味に影響しない表記の差（全角と半角、空白、句読点の字形）を揃える */
export const normalize = (s: string): string =>
  s.normalize("NFKC").replace(/\s/g, "").replace(/、/g, ",").replace(/。/g, ".").replace(/[‐‑–—−]/g, "-").replace(/[·•･]/g, "・");

/** 文字の一致率（編集距離から算出。表記の差は無視） */
export function matchRate(expected: string, actual: string): number {
  const a = [...normalize(expected)];
  const b = [...normalize(actual)];
  if (!a.length) return b.length ? 0 : 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return Math.max(0, 1 - prev[b.length]! / a.length);
}

// ---------- 評価シートの採点 ----------

/** 正解 1 行の採点結果。rate が null なら、その行を見つけられなかった */
export interface LineScore { rate: number | null; score: number; got: string }

/**
 * 正解の行と読み取った行を、上からの順序を保ったまま対応付ける（一致率の合計が最大になる組み合わせ）。
 * 戻り値の extra は、どの正解にも対応しない余分な行の数。
 */
export function alignRows(expected: string[], rows: TextRow[]): { lines: LineScore[]; extra: number } {
  const n = expected.length, m = rows.length;
  const rate = expected.map((e) => rows.map((r) => matchRate(e, r.text)));
  // best[i][j]: 正解 i 行目以降と、読み取り j 行目以降で得られる最大の合計
  const best = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  const use = (i: number, j: number) => (rate[i]![j]! >= 0.3 ? rate[i]![j]! + best[i + 1]![j + 1]! : -1); // 似ていない行は対応付けない
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) best[i]![j] = Math.max(best[i + 1]![j]!, best[i]![j + 1]!, use(i, j));
  const lines: LineScore[] = expected.map(() => ({ rate: null, score: 0, got: "" }));
  let i = 0, j = 0, used = 0;
  while (i < n && j < m) {
    if (use(i, j) >= 0 && best[i]![j] === use(i, j)) { lines[i] = { rate: rate[i]![j]!, score: rows[j]!.score, got: rows[j]!.text }; used++; i++; j++; }
    else if (best[i]![j] === best[i + 1]![j]) i++;
    else j++;
  }
  return { lines, extra: m - used };
}

/** 警告の閾値ごとの、誤読の見逃しと過剰な警告 */
export interface Sweep { th: number; wrong: number; missed: number; right: number; alarmed: number }
export function sweep(lines: LineScore[], ths: number[]): Sweep[] {
  const read = lines.filter((l) => l.rate !== null);
  const wrong = read.filter((l) => l.rate! < 1), right = read.filter((l) => l.rate === 1);
  return ths.map((th) => ({
    th, wrong: wrong.length, missed: wrong.filter((l) => l.score >= th).length, // 誤読なのに警告しなかった
    right: right.length, alarmed: right.filter((l) => l.score < th).length,     // 正しいのに警告した
  }));
}

// ---------- 計測結果の集計 ----------

/** 1 回の読み取りの記録 */
export interface RunRecord {
  batch: number;          // 連続測定の識別子。単発の読み取りは 0
  ok: boolean;
  source: string;         // camera / doc / digits
  detMs: number; recMs: number; ocrMs: number;
  speakMs: number | null; // 撮影から読み上げ開始まで。開始を確認できなければ null
  lines: number; score: number; match: number | null;
  sharp: number;          // 鮮明さの目安。ピンぼけの比較に使う
  bootOffline: boolean;   // 圏外の状態でアプリを起動したか
  offline: boolean;       // 読み取り時に圏外だったか
  ver?: number;           // 計測方式の版。1（省略）: 全行の認識後に発声、2: 1 行目の認識後に発声
  cfg?: string;           // スレッド数と検出の長辺。設定の違う記録を混ぜずに集計する
  error?: string;
}
export interface ResumeRecord { result: "natural" | "restarted" | "failed"; ms: number; was?: string } // was: 戻った直後の映像の状態
export interface CrashRecord { kind: "crash" | "background"; where: string; batch: number }
export interface Log { runs: RunRecord[]; resumes: ResumeRecord[]; crashes: CrashRecord[] }
export const emptyLog = (): Log => ({ runs: [], resumes: [], crashes: [] });

/** 作業中の目印。ページが正常に閉じたときは消されるため、残っていれば強制終了を疑う */
export interface Journal { where: string; batch: number; hidden: boolean }

/** 前回の終わり方を判定する */
export function classifyExit(j: Journal | null): CrashRecord | null {
  if (!j) return null;
  // 画面が隠れている間の終了は、利用者による終了と区別できないため分けて記録する
  return { kind: j.hidden ? "background" : "crash", where: j.where, batch: j.batch };
}

/** 分位点（最近傍法） */
export function quantile(v: number[], q: number): number | null {
  if (!v.length) return null;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))]!;
}

export interface Verdict { name: string; state: "合格" | "不合格" | "未測定"; detail: string }
export const BATCH_SIZE = 30;

/** 段階 0 の合否判定。基準値はすべて仮の目安 */
export function judge(log: Log, limitMs: number): Verdict[] {
  // 途中で停止した測定が完走済みの結果を上書きしないよう、最新の完走分を優先する
  const ids = [...new Set(log.runs.map((r) => r.batch).filter((b) => b > 0))].sort((a, b) => b - a);
  const last = ids.find((b) => log.runs.filter((r) => r.batch === b).length >= BATCH_SIZE) ?? ids[0] ?? 0;
  const batch = last ? log.runs.filter((r) => r.batch === last) : [];
  const okRuns = batch.filter((r) => r.ok && r.lines > 0).length; // 文字を読めて初めて成功とする
  const empty = batch.filter((r) => r.ok && r.lines === 0).length;
  const crashed = log.crashes.filter((c) => c.kind === "crash").length;
  const speak = batch.flatMap((r) => (r.speakMs === null ? [] : [r.speakMs]));
  const p50 = quantile(speak, 0.5), p95 = quantile(speak, 0.95);
  const silent = batch.filter((r) => r.ok && r.speakMs === null).length;
  const back = log.resumes.filter((r) => r.result !== "failed").length;
  const natural = log.resumes.filter((r) => r.result === "natural").length;
  const off = log.runs.filter((r) => r.bootOffline && r.offline);
  const sec = (ms: number | null) => (ms === null ? "–" : `${(ms / 1000).toFixed(2)}秒`);
  return [
    {
      name: `連続${BATCH_SIZE}回の読み取り`,
      state: !last && !crashed ? "未測定" : okRuns === BATCH_SIZE && !crashed ? "合格" : "不合格",
      detail: `成功 ${okRuns}/${BATCH_SIZE}、文字なし ${empty}回、強制再読み込み ${crashed}回`,
    },
    {
      name: `読み上げ開始 95%が${limitMs / 1000}秒以内`,
      // 無音のまま終わった回が 1 回でもあれば、速さにかかわらず不合格とする
      // 遅い回も利用者は体験するため、中央値ではなく 95% で判定する
      state: !batch.length ? "未測定" : p95 !== null && p95 <= limitMs && !silent ? "合格" : "不合格",
      detail: `中央値 ${sec(p50)}（目標1.5秒）、95% ${sec(p95)}、無音 ${silent}回`,
    },
    {
      name: "他アプリから戻った後のカメラ復帰",
      state: log.resumes.length < 10 ? (back < log.resumes.length ? "不合格" : "未測定") : back === log.resumes.length ? "合格" : "不合格",
      detail: `${back}/${log.resumes.length}回（自然復帰 ${natural}、再接続 ${back - natural}）、目標10回`,
    },
    {
      name: "機内モードでの起動と読み取り",
      state: !off.length ? "未測定" : off.some((r) => r.ok && r.lines > 0) ? "合格" : "不合格",
      detail: `${off.filter((r) => r.ok && r.lines > 0).length}/${off.length}回`,
    },
  ];
}
