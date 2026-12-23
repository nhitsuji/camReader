// ============================================================
// main.ts : 画面・カメラ・音声・記録のアダプターと、それらの組み立て
// ============================================================
import {
  alignRows, BATCH_SIZE, classifyExit, emptyLog, judge, matchRate, NO_TEXT, quantile, sweep, toSpeech, UNSURE,
  type Journal, type LineScore, type Log, type ResumeRecord, type RgbaImage, type RunRecord, type TextRow,
} from "./core.ts";
import { SHEETS } from "./sheets.ts";
import type { FromWorker, ToWorker } from "./worker.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const BASE = new URL("./", location.href).href;
const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
// iOS は独自の navigator.standalone、それ以外は display-mode で判定する
const IS_PWA = matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
/**
 * 実際に通信できるかを確かめる。navigator.onLine は端末の自己申告で、実態と食い違うことがあるため頼らない。
 * 対象は Service Worker が保存していない小さなファイルなので、圏外なら必ず失敗する。
 */
async function isOffline(): Promise<boolean> {
  try {
    const r = await fetch(`${BASE}assets/MODEL_LICENSES.md?t=${Date.now()}`, { method: "GET", cache: "no-store", signal: AbortSignal.timeout(4000) });
    return !r.ok;
  } catch { return true; }
}
let bootOffline: boolean | null = null; // 起動直後の確認結果。null は確認中
let nowOffline = !navigator.onLine;     // 直近の確認結果
const bootProbe = isOffline().then((v) => { bootOffline = nowOffline = v; renderEnv(); });
const LIMIT_MS = 3000; // 両機種共通
const CAN_THREAD = self.crossOriginIsolated === true; // 複数スレッドを使える状態か
const VERSION = 2; // 計測方式の版。測り方を変えたら上げ、古い記録と混ぜずに集計する

/** 内蔵画像と、その正解 */
const SAMPLES: Record<string, { file: string; expected: string }> = {
  doc: {
    file: "assets/sample-doc.png",
    expected: "取扱説明書ご使用の前に必ずお読みください。本製品は家庭用の空気清浄機です。フィルターは2週間に1回清掃してください。賞味期限2027.03.15保存方法:直射日光を避けて保存お客様相談室0120-000-000",
  },
  digits: { file: "assets/sample-digits.png", expected: "1288267" },
};

const ui = {
  start: $<HTMLButtonElement>("start"), read: $<HTMLButtonElement>("read"), stop: $<HTMLButtonElement>("stop"),
  bench: $<HTMLButtonElement>("bench"), copy: $<HTMLButtonElement>("copy"), compare: $<HTMLButtonElement>("compare"), acc: $<HTMLButtonElement>("acc"), accCopy: $<HTMLButtonElement>("accCopy"),
  accClear: $<HTMLButtonElement>("accClear"), accSummary: $("accSummary"), cond: $<HTMLSelectElement>("cond"), threads: $<HTMLSelectElement>("threads"), clear: $<HTMLButtonElement>("clear"),
  source: $<HTMLSelectElement>("source"), output: $<HTMLSelectElement>("output"), runtime: $<HTMLSelectElement>("runtime"),
  side: $<HTMLSelectElement>("side"), capture: $<HTMLSelectElement>("capture"), camera: $<HTMLSelectElement>("camera"),
  video: $<HTMLVideoElement>("video"), status: $("status"), result: $("result"), live: $("live"),
  verdict: $("verdict"), env: $("env"), report: $<HTMLTextAreaElement>("report"),
};
const say = (t: string) => { ui.status.textContent = t; };

// ---------- 記録（localStorage） ----------
// Android ではタブと PWA が保存領域を共有するため、表示形態と実行環境ごとにキーを分ける

const store = {
  get<T>(key: string, fallback: T): T {
    try { const v = localStorage.getItem(key); return v ? (JSON.parse(v) as T) : fallback; } catch { return fallback; }
  },
  set(key: string, v: unknown) { try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* 保存できなくても測定は続ける */ } },
  del(key: string) { try { localStorage.removeItem(key); } catch { /* 同上 */ } },
};
const mode = IS_PWA ? "pwa" : "tab";
ui.runtime.value = store.get("runtime", "1.20.1");
ui.threads.value = store.get("threads", "1");
ui.side.value = store.get("side", "960");
const threads = () => (CAN_THREAD ? Number(ui.threads.value) : 1);
const cfgName = () => `${threads()}スレッド ${ui.side.value}px`;
const logKey = () => `log:${mode}:${ui.runtime.value}`;
const journalKey = `journal:${mode}`;
let log: Log = store.get(logKey(), emptyLog());
const saveLog = () => { store.set(logKey(), log); renderVerdict(); };

let journal: Journal | null = null;
/** 処理の節目ごとに目印を書く。強制終了されると、最後の目印が残る */
function mark(where: string, batch = 0) {
  journal = { where, batch, hidden: document.hidden };
  store.set(journalKey, journal);
}
function unmark() { journal = null; store.del(journalKey); }

// 前回の終わり方を確認する
const exit = classifyExit(store.get<Journal | null>(journalKey, null));
unmark();
if (exit) {
  log.crashes.push(exit);
  store.set(logKey(), log);
  say(exit.kind === "crash"
    ? `前回は「${exit.where}」の途中で強制終了した可能性があります。記録に残しました。`
    : `前回は画面が隠れている間に終了しました（${exit.where}）。`);
}
// 利用者が自分で閉じたり再読み込みした場合は pagehide が届く。メモリ不足による終了では届かない
addEventListener("pagehide", unmark);

// ---------- OCR アダプター ----------

let worker: Worker | null = null;
let seq = 0;
const waiting = new Map<number, { row: (r: TextRow) => void; ok: (m: Extract<FromWorker, { type: "result" }>) => void; ng: (e: Error) => void }>();
let loadMs: number | null = null;

function loadOcr(): Promise<void> {
  return new Promise((ok, ng) => {
    worker = new Worker(`${BASE}worker.js`, { type: "module" });
    worker.onerror = (e) => ng(new Error(e.message || "OCR の起動に失敗しました"));
    worker.onmessage = (e: MessageEvent<FromWorker>) => {
      const m = e.data;
      if (m.type === "progress") {
        const mb = (n: number) => (n / 1048576).toFixed(0);
        say(`${m.label}を取得中 ${mb(m.loaded)}${m.total >= m.loaded ? `/${mb(m.total)}` : ""}MB`);
      } else if (m.type === "ready") { loadMs = m.loadMs; ok(); }
      else if (m.type === "row") waiting.get(m.id)?.row(m.row);
      else if (m.type === "result") { waiting.get(m.id)?.ok(m); waiting.delete(m.id); }
      else if (m.id === null) ng(new Error(m.message));
      else { waiting.get(m.id)?.ng(new Error(m.message)); waiting.delete(m.id); }
    };
    worker.postMessage({ type: "init", base: BASE, runtime: ui.runtime.value, threads: threads() } satisfies ToWorker);
  });
}

function recognize(image: RgbaImage, row: (r: TextRow) => void): Promise<Extract<FromWorker, { type: "result" }>> {
  const id = ++seq;
  return new Promise((ok, ng) => {
    const timer = setTimeout(() => { waiting.delete(id); ng(new Error("OCR が 60 秒以内に終わりませんでした")); }, 60_000);
    waiting.set(id, { row, ok: (m) => { clearTimeout(timer); ok(m); }, ng: (e) => { clearTimeout(timer); ng(e); } });
    // 画素データは複製せず所有権ごと渡し、メモリの重複を避ける
    worker!.postMessage({ type: "ocr", id, image, maxSide: Number(ui.side.value) } satisfies ToWorker, [image.data.buffer]);
  });
}

// ---------- カメラアダプター ----------

let stream: MediaStream | null = null;
let camError = ""; // 直近の起動失敗の理由。報告に載せて原因を追えるようにする
const canvas = document.createElement("canvas"); // 使い回して確保と解放の回数を減らす

async function openCamera(): Promise<void> {
  stream?.getTracks().forEach((t) => t.stop());
  const [w, h] = ui.capture.value.split("x").map(Number) as [number, number];
  const pick = ui.camera.value ? { deviceId: { exact: ui.camera.value } } : { facingMode: { ideal: "environment" } };
  stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { ...pick, width: { ideal: w }, height: { ideal: h } } });
  ui.video.srcObject = stream;
  await ui.video.play();
  // カメラ名は許可後にしか取得できないため、ここで選択肢を作る
  const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
  const now = stream.getVideoTracks()[0]!.getSettings().deviceId ?? "";
  ui.camera.replaceChildren(new Option("自動（背面）", ""), ...cams.map((c, i) => new Option(c.label || `カメラ${i + 1}`, c.deviceId)));
  if (pick.hasOwnProperty("deviceId")) ui.camera.value = now;
  renderEnv();
}

/** 新しい映像フレームが実際に届いているかを確かめる（映像が固まる不具合の検知） */
function framesFlow(timeout: number): Promise<boolean> {
  return new Promise((ok) => {
    let n = 0, done = false;
    const end = (v: boolean) => { if (!done) { done = true; clearTimeout(t); ok(v); } };
    const t = setTimeout(() => end(false), timeout);
    // 1 枚目は停止前の古いフレームの可能性があるため、3 枚続けて届くことを条件にする
    const next = () => { if (done) return; if (++n >= 3) end(true); else ui.video.requestVideoFrameCallback(next); };
    ui.video.requestVideoFrameCallback(next);
  });
}

let checking = false;
async function checkResume(): Promise<void> {
  if (!stream || checking) return;
  checking = true;
  const t0 = performance.now();
  let result: ResumeRecord["result"] = "failed";
  const track = stream.getVideoTracks()[0];
  const was = `${track?.readyState === "live" ? "接続中" : "切断"}${track?.muted ? "・映像休止" : ""}${ui.video.paused ? "・再生停止" : ""}`;
  try {
    // カメラは生きていて再生だけが止まっている場合は、再開を促すだけで済む。応答を待つと固まりうるので待たない
    if (ui.video.paused) ui.video.play().catch(() => {});
    // カメラが切断済みなら自然には戻らないため、待たずに再接続する
    if (track?.readyState === "live" && await framesFlow(2500)) result = "natural";
    else {
      say("カメラの映像が止まったため、再接続しています。");
      await openCamera();
      if (await framesFlow(5000)) result = "restarted";
    }
  } catch { /* 許可の取り消しなど。failed として記録する */ }
  checking = false;
  if (document.hidden) return; // 確認中に再び隠れた場合は、正しく測れていないため捨てる
  log.resumes.push({ result, was, ms: Math.round(performance.now() - t0) });
  saveLog();
  say({ natural: "カメラが復帰しました。", restarted: "カメラを再接続しました。", failed: "カメラを復帰できませんでした。もう一度「開始」を押してください。" }[result]);
  if (result === "failed") { ui.start.disabled = false; }
}
document.addEventListener("visibilitychange", () => {
  if (journal) { journal.hidden = document.hidden; store.set(journalKey, journal); }
  if (document.hidden) { aborted = true; speechSynthesis.cancel(); } // 裏での処理は測定値を歪めるため中断する
  else { void checkResume(); void keepAwake(); }
});

async function grab(): Promise<RgbaImage> {
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const src = ui.source.value;
  if (src === "camera") {
    const v = ui.video;
    if (!stream || !v.videoWidth) throw new Error("カメラの映像がありません");
    canvas.width = v.videoWidth; canvas.height = v.videoHeight;
    ctx.drawImage(v, 0, 0);
  } else {
    const img = new Image();
    img.src = BASE + SAMPLES[src]!.file;
    await img.decode();
    canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
    ctx.drawImage(img, 0, 0);
  }
  const d = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return { data: d.data, width: d.width, height: d.height };
}

/** 中央部の輝度の差分から鮮明さを求める。値は同じ対象どうしの比較にだけ意味がある */
function sharpness({ data, width: w, height: h }: RgbaImage): number {
  let sum = 0, n = 0;
  for (let y = h >> 2; y < (h * 3) >> 2; y += 2) for (let x = w >> 2; x < (w * 3) >> 2; x += 2) {
    const i = (y * w + x) * 4;
    const lap = 4 * data[i + 1]! - data[i - 3]! - data[i + 5]! - data[i + 1 - w * 4]! - data[i + 1 + w * 4]!;
    sum += lap * lap; n++;
  }
  return Math.round(sum / n);
}

// ---------- 音声アダプター ----------

let keep: SpeechSynthesisUtterance | null = null; // 参照を失うと終了イベントが届かないブラウザがあるため保持する

/** 1 文を読む。戻り値は読み上げが始まった時刻（始まらなければ null） */
function speak(text: string): Promise<number | null> {
  return new Promise((ok) => {
    const u = (keep = new SpeechSynthesisUtterance(text));
    u.lang = "ja-JP";
    const ja = speechSynthesis.getVoices().find((v) => v.lang.replace("_", "-").startsWith("ja"));
    if (ja) u.voice = ja;
    let begun: number | null = null;
    const end = () => { clearTimeout(noStart); clearTimeout(noEnd); if (keep === u) keep = null; ok(begun); };
    // iOS では無音のまま何のイベントも来ないことがあるため、時間切れを設ける
    const noStart = setTimeout(() => { speechSynthesis.cancel(); end(); }, 5000);
    const noEnd = setTimeout(() => { speechSynthesis.cancel(); end(); }, 8000 + text.length * 400);
    u.onstart = () => { begun = performance.now(); clearTimeout(noStart); };
    u.onend = u.onerror = end;
    speechSynthesis.speak(u);
  });
}

/**
 * 届いた行から順に読み上げる出力。認識が続いている間も話し始められる。
 * short は連続測定用で、1 回あたりの時間を短くするため 1 行目の冒頭だけを読む。
 */
class Reading {
  first: number | null = null;                     // 最初の発声時刻
  private chain: Promise<void> = Promise.resolve(); // 前の行を読み終えてから次を読む
  private count = 0;
  constructor(private short: boolean) {}

  push(line: string) {
    const i = this.count++;
    // スクリーンリーダーには最後にまとめて渡す。行ごとに通知すると、前の行の読み上げが打ち切られるため
    if (ui.output.value === "reader" || (this.short && i > 0)) return;
    const text = this.short ? [...line].slice(0, 12).join("") : line;
    this.chain = this.chain.then(async () => {
      if (aborted) return;
      const t = await speak(text);
      if (i === 0) this.first = t;
    });
  }

  async finish(all: string[]): Promise<number | null> {
    if (!this.count) this.push(NO_TEXT);
    if (ui.output.value === "reader" && !aborted) {
      ui.live.textContent = "";
      await sleep(50); // 同じ文が続いても変化として検知されるよう、いったん空にする
      ui.live.textContent = (all.length ? all : [NO_TEXT]).join("\n");
      return performance.now(); // 実際の発声時刻は Web から取得できないため、通知した時刻で代用する
    }
    await this.chain;
    return this.first;
  }
}

// ---------- 読み取りの流れ ----------

let aborted = false, busy = false;

function setBusy(b: boolean) {
  busy = b;
  ui.read.disabled = ui.bench.disabled = ui.compare.disabled = ui.acc.disabled = b || !worker;
  ui.stop.disabled = !b;
  ui.runtime.disabled = ui.threads.disabled = !!worker; // 実行環境は起動後に差し替えられない
}

async function readOnce(batch: number, label: string): Promise<RunRecord> {
  const src = ui.source.value;
  const base = {
    ver: VERSION, cfg: cfgName(), batch, source: src, detMs: 0, recMs: 0, ocrMs: 0, speakMs: null, lines: 0, score: 0, match: null, sharp: 0,
    bootOffline: bootOffline ?? !navigator.onLine, offline: nowOffline,
  };
  const t0 = performance.now();
  try {
    mark(`${label}撮影`, batch);
    const img = await grab();
    const sharp = sharpness(img);
    mark(`${label}文字認識`, batch);
    const reading = new Reading(batch > 0);
    const r = await recognize(img, (row) => reading.push(toSpeech(row)));
    const ocrMs = performance.now() - t0;
    const rows = r.rows;
    renderRows(rows);
    mark(`${label}読み上げ`, batch);
    const begun = await reading.finish(rows.map(toSpeech));
    const text = rows.map((x) => x.text).join("");
    const sample = SAMPLES[src];
    return {
      ...base, ok: true, detMs: r.detMs, recMs: r.recMs, ocrMs, sharp, lines: rows.length,
      speakMs: begun === null ? null : begun - t0,
      score: rows.length ? Math.min(...rows.map((x) => x.score)) : 0,
      match: sample ? matchRate(sample.expected, text) : null,
    };
  } catch (e) {
    return { ...base, ok: false, error: e instanceof Error ? e.message : String(e) };
  } finally { unmark(); }
}

const brief = (r: RunRecord) => r.ok
  ? `認識 ${(r.ocrMs / 1000).toFixed(2)}秒、発声まで ${r.speakMs === null ? "未確認" : (r.speakMs / 1000).toFixed(2) + "秒"}、${r.lines}行${r.match === null ? "" : `、一致率 ${(r.match * 100).toFixed(0)}%`}`
  : `失敗: ${r.error}`;

ui.start.onclick = async () => {
  ui.start.disabled = true;
  aborted = false;
  // iOS では操作の直後に一度発声しておかないと、以後の読み上げが無音になる。await より前に呼ぶこと
  if (ui.output.value === "app") void speak("準備します。");
  try {
    store.set("runtime", ui.runtime.value); store.set("threads", ui.threads.value); store.set("side", ui.side.value);
    mark("カメラの起動");
    // カメラが使えなくても内蔵画像の測定はできるよう、失敗しても先へ進む
    camError = "";
    try { await openCamera(); } catch (e) { camError = e instanceof Error ? `${e.name}: ${e.message}` : String(e); ui.source.value = "doc"; }
    if (!worker) { mark("モデルの読み込み"); await loadOcr(); }
    void navigator.storage?.persist?.(); // 端末内のモデルが自動削除されにくくなるよう依頼する
    void keepAwake();
    setBusy(false);
    renderEnv();
    const msg = camError ? `カメラを使えません（${camError}）。内蔵画像で測定できます。` : "準備ができました。文字にカメラを向けて「読み取る」を押してください。";
    say(msg);
    ui.read.focus();
    if (ui.output.value === "app") void speak(msg);
  } catch (e) {
    worker?.terminate(); worker = null;
    say(`起動に失敗しました: ${e instanceof Error ? e.message : e}`);
    ui.start.disabled = false;
    setBusy(false);
  } finally { unmark(); }
};

ui.read.onclick = async () => {
  if (busy) return;
  aborted = false; setBusy(true);
  say("読み取り中です。動かさないでください。");
  speechSynthesis.cancel();
  const r = await readOnce(0, "");
  // 通信の確認は、測定時間に影響しないよう読み取りの後に行う
  await bootProbe;
  r.bootOffline = bootOffline!; r.offline = nowOffline = await isOffline();
  log.runs.push(r); saveLog();
  say(`${brief(r)}${r.offline ? "（圏外）" : ""}`);
  setBusy(false);
};

ui.bench.onclick = async () => {
  if (busy) return;
  aborted = false; setBusy(true);
  speechSynthesis.cancel();
  const batch = Math.max(0, ...log.runs.map((r) => r.batch), ...log.crashes.map((c) => c.batch)) + 1;
  let i = 0;
  for (; i < BATCH_SIZE && !aborted; i++) {
    say(`連続測定 ${i + 1}/${BATCH_SIZE}`);
    const r = await readOnce(batch, `連続測定 ${i + 1} 回目の`);
    if (aborted) break;              // 中断した回は記録しない
    log.runs.push(r); saveLog();     // 途中で落ちても残るよう毎回保存する
    await sleep(200);
  }
  say(i === BATCH_SIZE ? "連続測定が終わりました。結果をコピーできます。" : `${i} 回で中断しました。合否には ${BATCH_SIZE} 回の完走が必要です。`);
  setBusy(false);
};
// ---------- 設定の比較 ----------

interface Trial { name: string; first: number; det: number; total: number; match: number }

/** 1 つの設定で内蔵画像を読み、最初の 1 回（準備運動）を除いた 3 回の中央値を返す。発声は行わない */
async function trial(runtime: string, th: string, side: string): Promise<Trial> {
  worker?.terminate(); worker = null; waiting.clear();
  ui.runtime.value = runtime; ui.threads.value = th; ui.side.value = side;
  await loadOcr();
  const firsts: number[] = [], dets: number[] = [], totals: number[] = [];
  let match = 0;
  for (let i = 0; i < 4 && !aborted; i++) {
    const img = await grab();
    const t0 = performance.now();
    let first = 0;
    const r = await recognize(img, () => { first ||= performance.now() - t0; }); // 1 行目が読めた時刻＝話し始められる時刻
    if (i === 0) continue;
    firsts.push(first); dets.push(r.detMs); totals.push(performance.now() - t0);
    match = matchRate(SAMPLES.doc!.expected, r.rows.map((x) => x.text).join(""));
  }
  const m = (v: number[]) => quantile(v, 0.5) ?? NaN;
  return { name: `${cfgName()} / ${runtime}`, first: m(firsts), det: m(dets), total: m(totals), match };
}

ui.compare.onclick = async () => {
  if (busy) return;
  aborted = false; setBusy(true);
  speechSynthesis.cancel();
  const before = { runtime: ui.runtime.value, threads: ui.threads.value, side: ui.side.value, source: ui.source.value };
  ui.source.value = "doc"; // 毎回同じ内容で比べる
  const done: Trial[] = [];
  let best = before.threads;
  const go = async (runtime: string, th: string, side: string) => {
    if (aborted) return null;
    say(`設定を比較中（${done.length + 1}件目）: ${CAN_THREAD ? th : 1}スレッド ${side}px / ${runtime}`);
    mark("設定の比較");
    const t = await trial(runtime, th, side);
    if (aborted) return null;
    done.push(t);
    return t;
  };
  let msg = "比較を中断しました。";
  try {
    // まず 960px でスレッド数を選び、その数で他の条件を試す
    let top = Infinity;
    for (const th of CAN_THREAD ? ["1", "2", "4"] : ["1"]) {
      const t = await go("1.20.1", th, "960");
      if (t && t.first < top) { top = t.first; best = th; }
    }
    await go("1.20.1", best, "640");
    await go("1.31.1", best, "960").catch(() => null); // 圏外などで取得できなくても、他の結果は活かす
    await go("1.20.1", "1", "960"); // 最初と同じ設定に戻し、発熱による減速の影響を見る
    if (!aborted) {
      store.set(`compare:${mode}`, done); store.set("threads", best); store.set("side", "960"); store.set("runtime", "1.20.1");
      msg = `比較が終わりました。${best}スレッドに設定しました。数分休ませてから30回測定してください。`;
    }
  } catch (e) { msg = `比較に失敗しました: ${e instanceof Error ? e.message : e}`; }
  // 選ばれた設定（中断や失敗のときは元の設定）で OCR を起動し直す
  const ok = msg.startsWith("比較が終わり");
  const stopped = aborted; aborted = false;
  ui.runtime.value = ok ? "1.20.1" : before.runtime; ui.threads.value = ok ? best : before.threads; ui.side.value = ok ? "960" : before.side;
  ui.source.value = before.source;
  worker?.terminate(); worker = null; waiting.clear();
  try { await loadOcr(); } catch (e) { msg += ` OCR を再起動できません: ${e instanceof Error ? e.message : e}`; ui.start.disabled = false; }
  aborted = stopped;
  unmark();
  log = store.get(logKey(), emptyLog()); renderVerdict(); renderEnv();
  say(msg); setBusy(false);
};

// ---------- 実物の精度 ----------

/** 1 回の撮影の採点結果 */
interface Shot { sheet: string; cond: string; cfg: string; lines: LineScore[]; extra: number; sharp: number }
const accKey = `accuracy:${mode}`;
let shots: Shot[] = store.get(accKey, []);
const mean = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN);
const pct = (v: number, d = 1) => (Number.isFinite(v) ? `${(v * 100).toFixed(d)}%` : "–");
/** 文字の一致率。見つけられなかった行は 0% として数える */
const rateOf = (l: LineScore[]) => mean(l.map((x) => x.rate ?? 0));

/** 読み取った行に最も合うシートで採点する。どれにも合わなければ null */
function grade(rows: TextRow[]): { sheet: string; lines: LineScore[]; extra: number } | null {
  const all = SHEETS.map((s) => {
    const { lines, extra } = alignRows([s.title, ...s.lines.map((l) => l.text)], rows);
    return { sheet: s.id, lines: lines.slice(1), extra }; // 1 行目の題名は見分けるためのもので、採点しない
  });
  const top = all.reduce((a, b) => (rateOf(b.lines) > rateOf(a.lines) ? b : a));
  return top.lines.filter((l) => l.rate !== null).length >= 3 ? top : null;
}

ui.acc.onclick = async () => {
  if (busy) return;
  aborted = false; setBusy(true);
  speechSynthesis.cancel();
  const cond = ui.cond.value, got: Shot[] = [];
  let msg = "";
  try {
    for (let i = 0; i < 3 && !aborted; i++) {
      say(`${cond}の条件で撮影中（${i + 1}/3）。動かさないでください。`);
      mark("精度の測定");
      const img = await grab();
      const sharp = sharpness(img);
      const { rows } = await recognize(img, () => {});
      if (aborted) break;
      renderRows(rows);
      const g = grade(rows);
      if (!g) throw new Error("評価シートを見分けられません。全体が写っているか確認してください。この回は記録しません");
      got.push({ ...g, cond, cfg: `${cfgName()} ${canvas.width}×${canvas.height}`, sharp });
      await sleep(300);
    }
    // 途中でやめた分は回数が揃わないため記録しない
    if (got.length === 3) {
      shots.push(...got); store.set(accKey, shots);
      const lines = got.flatMap((s) => s.lines);
      // 端の行が 3 回とも読めないときは、紙が画面からはみ出している疑いがある
      const cut = [0, -1].some((i) => got.every((s) => s.lines.at(i)!.rate === null));
      msg = `${cut ? "上端か下端の行が読めていません。はみ出していないか確認してください。" : ""}シート${got[0]!.sheet}、${cond}。文字の一致率 ${pct(rateOf(lines), 0)}、未検出 ${lines.filter((l) => l.rate === null).length}行。記録しました。`;
    } else msg = "中断したため、記録しませんでした。";
  } catch (e) { msg = e instanceof Error ? e.message : String(e); }
  unmark(); say(msg); renderAcc(); setBusy(false);
  if (ui.output.value === "app" && !aborted) void speak(msg);
};

function renderAcc() {
  const keys = [...new Set(shots.map((s) => `${s.sheet}・${s.cond}`))];
  ui.accSummary.textContent = keys.length ? `測定済み: ${keys.join("、")}（計${shots.length}回）` : "まだ測定していません。";
}

/** 精度の報告。シートの内容は公開しているものなので、誤読した文字列も載せる */
function accReport(): string {
  const table = (head: string, rows: string[]) => [`| ${head} |`, `|${head.split("|").map(() => "---").join("|")}|`, ...rows, ""];
  const kinds = SHEETS.flatMap((s) => [...new Set(s.lines.map((l) => l.kind))].map((k) => ({ s, k })));
  const conds = [...new Set(shots.map((s) => s.cond))];
  const pick = (s: (typeof SHEETS)[number], k: string, c: string) =>
    shots.filter((x) => x.sheet === s.id && x.cond === c).flatMap((x) => x.lines.filter((_, i) => s.lines[i]?.kind === k));
  const sheetRows = SHEETS.flatMap((s) => conds.flatMap((c) => {
    const v = shots.filter((x) => x.sheet === s.id && x.cond === c), l = v.flatMap((x) => x.lines);
    if (!v.length) return [];
    return [`| ${s.id} | ${c} | ${v.length} | ${pct(rateOf(l))} | ${pct(l.filter((x) => x.rate === 1).length / l.length)} | ${l.filter((x) => x.rate === null).length}/${l.length} | ${v.reduce((a, x) => a + x.extra, 0)} | ${quantile(v.map((x) => x.sharp), 0.5)} |`];
  }));
  // 誤読の一覧。同じ誤りは回数にまとめ、警告できなかったものを先に並べる
  const bad = new Map<string, { n: number; s: number }>();
  for (const x of shots) x.lines.forEach((l, i) => {
    if (l.rate === null || l.rate === 1) return;
    const k = `${x.cond} / ${SHEETS.find((s) => s.id === x.sheet)?.lines[i]?.text} → ${l.got}`, o = bad.get(k);
    bad.set(k, { n: (o?.n ?? 0) + 1, s: Math.max(o?.s ?? 0, l.score) });
  });
  return [
    `## 実物の精度（${new Date().toLocaleString("ja-JP")}）`, "",
    ...envInfo().map(([k, v]) => `- ${k}: ${v}`), `- 測定時の設定: ${[...new Set(shots.map((s) => s.cfg))].join("、")}`, "",
    ...table("シート | 条件 | 回数 | 文字一致率 | 完全一致の行 | 未検出 | 余分な行 | 鮮明さ", sheetRows),
    ...table(`種類別の文字一致率 | ${conds.join(" | ")}`, kinds.map(({ s, k }) => `| ${s.id} ${k} | ${conds.map((c) => pct(rateOf(pick(s, k, c)))).join(" | ")} |`)),
    ...table("警告の閾値 | 誤読の見逃し | 正しい行への過剰警告", sweep(shots.flatMap((s) => s.lines), [0.8, 0.85, 0.9, 0.95, 0.97, 0.99])
      .map((r) => `| ${r.th} | ${r.missed}/${r.wrong} | ${r.alarmed}/${r.right} |`)),
    "誤読の例（自信度の高い順、最大30件）", "",
    ...[...bad].sort((a, b) => b[1].s - a[1].s).slice(0, 30).map(([k, v]) => `- ${k}（自信度 ${v.s.toFixed(2)}、${v.n}回）`),
  ].join("\n");
}
ui.accClear.onclick = () => {
  if (confirm("精度の記録をすべて消去します。元に戻せません。")) { shots = []; store.set(accKey, shots); renderAcc(); say("精度の記録を消去しました。"); }
};

ui.stop.onclick = () => { aborted = true; speechSynthesis.cancel(); };
ui.camera.onchange = ui.capture.onchange = () => {
  if (stream) openCamera().catch((e) => say(`カメラを切り替えられません: ${e.name}`));
};
ui.runtime.onchange = () => { log = store.get(logKey(), emptyLog()); renderVerdict(); };
ui.clear.onclick = () => {
  if (confirm("この表示形態と実行環境の測定記録を消去します。元に戻せません。")) { log = emptyLog(); saveLog(); say("測定記録を消去しました。"); }
};

/** 測定中に画面が消えないようにする。未対応の端末では何もしない */
async function keepAwake(): Promise<void> { try { await navigator.wakeLock?.request("screen"); } catch { /* 省電力設定などで拒否される */ } }

// ---------- 表示と報告 ----------

function renderRows(rows: TextRow[]) {
  ui.result.replaceChildren(...(rows.length ? rows : [{ text: NO_TEXT, score: 1 }]).map((r) => {
    const li = document.createElement("li");
    li.textContent = r.text; // textContent のみを使い、読み取った文字列を HTML として解釈させない
    if (r.score < UNSURE) { const s = document.createElement("strong"); s.textContent = `不確か ${(r.score * 100).toFixed(0)}% `; li.prepend(s); }
    return li;
  }));
}

function renderVerdict() {
  ui.verdict.replaceChildren(...judge(log, LIMIT_MS).map((v) => {
    const tr = document.createElement("tr");
    const th = document.createElement("th"); th.scope = "row"; th.textContent = v.name;
    const st = document.createElement("td"); st.textContent = v.state; st.dataset.state = v.state;
    const dt = document.createElement("td"); dt.textContent = v.detail;
    tr.append(th, st, dt);
    return tr;
  }));
}

function envInfo(): [string, string][] {
  const t = stream?.getVideoTracks()[0], s = t?.getSettings();
  return [
    ["計測方式の版", String(VERSION)],
    ["表示形態", IS_PWA ? "ホーム画面のPWA" : "ブラウザのタブ"],
    ["実行環境", `onnxruntime-web ${ui.runtime.value}（WASM、${threads()}スレッド）`],
    ["モデル読み込み", loadMs === null ? "未実施" : `${(loadMs / 1000).toFixed(1)}秒`],
    ["使用カメラ", t ? `${t.label || "名称なし"} ${s?.width ?? "?"}×${s?.height ?? "?"}` : camError ? `起動失敗（${camError}）` : "未使用"],
    ["検出の長辺", `${ui.side.value}px`],
    ["音声出力", ui.output.value === "app" ? "アプリが話す" : "スクリーンリーダーに任せる"],
    ["起動時の通信", bootOffline === null ? "確認中" : bootOffline ? "圏外" : "接続あり"],
    ["ブラウザ", navigator.userAgent],
  ];
}
function renderEnv() {
  ui.env.replaceChildren(...envInfo().flatMap(([k, v]) => {
    const a = document.createElement("dt"), b = document.createElement("dd");
    a.textContent = k; b.textContent = v;
    return [a, b];
  }));
}

/** 貼り付けてそのまま共有できる Markdown。読み取った文章そのものは、私的な内容を含みうるため載せない */
function report(): string {
  const f = (v: number | null, d = 0) => (v === null ? "–" : v.toFixed(d));
  const groups = new Map<string, RunRecord[]>();
  for (const r of log.runs) { const k = `${r.batch ? `連続${r.batch}` : "単発"} / ${r.source} / 版${r.ver ?? 1} / ${r.cfg ?? "1スレッド"}`; groups.set(k, [...(groups.get(k) ?? []), r]); }
  const rows = [...groups].map(([k, v]) => {
    const ok = v.filter((r) => r.ok), q = (g: (r: RunRecord) => number) => f(quantile(ok.map(g), 0.5));
    const sp = ok.flatMap((r) => (r.speakMs === null ? [] : [r.speakMs]));
    const m = ok.flatMap((r) => (r.match === null ? [] : [r.match * 100]));
    // 後半で遅くなっていれば、発熱やメモリ圧迫を疑う手がかりになる
    const head = f(quantile(ok.slice(0, 5).map((r) => r.ocrMs), 0.5)), tail = f(quantile(ok.slice(-5).map((r) => r.ocrMs), 0.5));
    const n = ok.map((r) => r.lines);
    return `| ${k} | ${ok.length}/${v.length} | ${f(quantile(n, 0.5))}（${n.length ? Math.min(...n) : 0}–${Math.max(0, ...n)}） | ${q((r) => r.detMs)} | ${q((r) => r.recMs)} | ${f(quantile(sp, 0.5))} / ${f(quantile(sp, 0.95))} | ${head}→${tail} | ${f(quantile(m, 0.5))} | ${q((r) => r.sharp)} |`;
  });
  // 各回の内訳。検出は行数によらず一定の仕事量なので、検出も遅くなっていれば端末側の減速（発熱など）、
  // 認識だけなら行数や行の長さの変化と切り分けられる
  const series = [...groups].filter(([, v]) => v[0]!.batch > 0).map(([k, v]) =>
    `- 推移 ${k}（行数/検出ms/認識ms）: ${v.map((r) => (r.ok ? `${r.lines}/${f(r.detMs)}/${f(r.recMs)}` : "失敗")).join(", ")}`);
  // 単発は 1 回ずつ通信状態を示し、機内モードの判定の根拠を確かめられるようにする
  const net = (v: boolean) => (v ? "圏外" : "接続");
  const singles = log.runs.filter((r) => !r.batch).map((r) =>
    `${r.source}/${r.ok ? `${r.lines}行/${f(r.ocrMs)}ms` : "失敗"}/起動時${net(r.bootOffline)}/読取時${net(r.offline)}`);
  if (singles.length) series.push(`- 単発の内訳: ${singles.join(", ")}`);
  if (log.resumes.length) series.push(`- 復帰の内訳: ${log.resumes.map((r) =>
    `${{ natural: "自然", restarted: "再接続", failed: "失敗" }[r.result]}/${r.ms}ms${r.was ? `/${r.was}` : ""}`).join(", ")}`);
  const cmp = store.get<Trial[]>(`compare:${mode}`, []);
  if (cmp.length) series.push("", "| 設定の比較（内蔵画像7行） | 1行目まで ms | 検出 ms | 全体 ms | 一致率% |", "|---|---|---|---|---|",
    ...cmp.map((t) => `| ${t.name} | ${f(t.first)} | ${f(t.det)} | ${f(t.total)} | ${f(t.match * 100)} |`), "");
  const errors = [...new Set(log.runs.flatMap((r) => (r.error ? [r.error] : [])))];
  return [
    `## 段階0 測定結果（${new Date().toLocaleString("ja-JP")}）`, "",
    ...envInfo().map(([k, v]) => `- ${k}: ${v}`), "",
    "| 項目 | 判定 | 詳細 |", "|---|---|---|",
    ...judge(log, LIMIT_MS).map((v) => `| ${v.name} | ${v.state} | ${v.detail} |`), "",
    "| 測定 | 完走 | 行数 中央（最小–最大） | 検出ms | 認識ms | 発声まで 中央/95% ms | OCR 最初5回→最後5回 ms | 一致率% | 鮮明さ |", "|---|---|---|---|---|---|---|---|---|", ...rows, "", ...series,
    ...log.crashes.map((c) => `- ${c.kind === "crash" ? "強制再読み込み" : "裏での終了"}: ${c.where}`),
    ...errors.map((e) => `- エラー: ${e}`),
  ].join("\n");
}
async function copyText(t: string) {
  try { await navigator.clipboard.writeText(t); say("測定結果をコピーしました。"); }
  catch { ui.report.hidden = false; ui.report.value = t; ui.report.focus(); ui.report.select(); say("自動でコピーできないため、下の欄に表示しました。"); }
}
ui.copy.onclick = () => copyText(report());
ui.accCopy.onclick = () => copyText(accReport());

renderVerdict(); renderEnv(); renderAcc(); setBusy(false);
// 2 回目以降に圏外でも起動できるよう、画面の部品を保存する
if ("serviceWorker" in navigator) navigator.serviceWorker.register(`${BASE}sw.js`).then(async () => {
  await navigator.serviceWorker.ready;
  // 初回の表示には COOP/COEP が付いていない。操作が始まる前に 1 度だけ読み直して、複数スレッドを使えるようにする
  if (IS_IOS || CAN_THREAD || ui.start.disabled || sessionStorage.getItem("isolated")) return;
  sessionStorage.setItem("isolated", "1");
  location.reload();
}).catch((e) => say(`オフライン用の登録に失敗しました: ${e.message}`));
