// core.ts の単体テスト（npm test）
import assert from "node:assert/strict";
import { test } from "node:test";
import * as c from "../src/core.ts";

const near = (a: number, b: number, e: number) => assert.ok(Math.abs(a - b) <= e, `${a} ≒ ${b} (±${e})`);
const run = (o: Partial<c.RunRecord>): c.RunRecord => ({ batch: 1, ok: true, source: "camera", detMs: 1, recMs: 1, ocrMs: 2, speakMs: 1000, lines: 1, score: 1, match: null, sharp: 1, bootOffline: false, offline: false, ...o });

test("検出の入力寸法は 32 の倍数で、拡大しない", () => {
  assert.deepEqual(c.detInputSize(1920, 1080, 960), { w: 960, h: 544 });
  assert.deepEqual(c.detInputSize(320, 200, 960), { w: 320, h: 192 });
  assert.deepEqual(c.detInputSize(1920, 20, 960), { w: 960, h: 32 });
});

test("傾いた帯を検出し、元画像の座標と角度に戻す", () => {
  const w = 320, h = 160, p = new Float32Array(w * h), th = (10 * Math.PI) / 180;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const dx = x + .5 - 160, dy = y + .5 - 80;
    if (Math.abs(dx * Math.cos(th) + dy * Math.sin(th)) < 100 && Math.abs(-dx * Math.sin(th) + dy * Math.cos(th)) < 10) p[y * w + x] = .95;
  }
  const r = c.dbPostprocess(p, w, h, 640, 320);
  assert.equal(r.length, 1);
  near(r[0]!.cx, 320, 3); near(r[0]!.cy, 160, 3);
  near((Math.atan2(r[0]!.uy, r[0]!.ux) * 180) / Math.PI, 10, 1);
  assert.ok(r[0]!.w > 400 && r[0]!.h > 40); // 外側へ広がっている
});

test("自信の低い領域は捨てる", () => {
  assert.equal(c.dbPostprocess(new Float32Array(64 * 64).fill(.4), 64, 64, 64, 64).length, 0);
});

test("切り出しは BGR の順で、余白は 0", () => {
  const img = { width: 2, height: 2, data: new Uint8ClampedArray([255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255]) };
  const t = c.sampleToTensor(img, c.fullRect(2, 2), 2, 2, 3);
  near(t[0]!, -1, 1e-6); near(t[12]!, 1, 1e-6); assert.equal(t[2], 0);
});

test("縦長の領域は横向きに直す", () => {
  const r = c.readingRect({ cx: 0, cy: 0, w: 10, h: 40, ux: 1, uy: 0 });
  assert.deepEqual([r.w, r.h, Math.abs(r.ux), Math.abs(r.uy)], [40, 10, 0, 1]);
});

test("CTC: 空白を挟む同一文字は残し、連続は 1 つにまとめる", () => {
  const seq = [1, 1, 0, 1, 3, 2], p = new Float32Array(6 * 4); // 0:空白記号 1:あ 2:い 3:スペース
  seq.forEach((k, t) => { p[t * 4 + k] = .9; });
  const r = c.ctcDecode(p, 6, 4, ["あ", "い"]);
  assert.equal(r.text, "ああ い"); near(r.score, .9, 1e-6);
});

test("傾いた画像でも同じ高さの領域を 1 行にまとめ、上から並べる", () => {
  const th = .06, at = (x: number, y: number, w: number): c.RotRect =>
    ({ cx: x * Math.cos(th) - y * Math.sin(th), cy: x * Math.sin(th) + y * Math.cos(th), w, h: 30, ux: Math.cos(th), uy: Math.sin(th) });
  // 幅を目印にして順序を確かめる
  assert.deepEqual(c.groupRows([at(900, 100, 203), at(100, 160, 201), at(100, 100, 202)]).map((r) => r.map((q) => q.w)), [[202, 203], [201]]);
  assert.deepEqual(c.groupRows([]), []);
});

test("行の結合: 雑音を除き、最も低い自信度を採用する", () => {
  assert.deepEqual(c.joinRow([{ text: "左", score: 1 }, { text: "雑", score: .3 }, { text: "右", score: .7 }]), { text: "左 右", score: .7 });
  assert.equal(c.joinRow([{ text: " ", score: 1 }]), null);
});

test("不確かな行は断定しない", () => {
  assert.equal(c.toSpeech({ text: "128", score: .6 }), "不確かです。128"); assert.equal(c.toSpeech({ text: "82", score: .99 }), "82");
});

test("一致率", () => {
  assert.equal(c.matchRate("保存:1", "保 存：１"), 1); near(c.matchRate("1234", "1284"), .75, 1e-9); assert.equal(c.matchRate("ab", ""), 0);
});

test("採点: 順序を保って対応付け、未検出と余分な行を数える", () => {
  const row = (text: string, score = 1): c.TextRow => ({ text, score });
  const r = c.alignRows(["128", "83", "36.5", "保存、必要。"], [row("雑音ノイズ"), row("123", .9), row("36.5"), row("保存,必要.")]);
  assert.deepEqual(r.lines.map((l) => l.rate === null ? null : Math.round(l.rate * 100)), [67, null, 100, 100]);
  assert.equal(r.extra, 1);
  assert.deepEqual(c.alignRows(["あ"], []), { lines: [{ rate: null, score: 0, got: "" }], extra: 0 });
});

test("閾値の比較: 見逃しと過剰警告", () => {
  const l = (rate: number | null, score: number): c.LineScore => ({ rate, score, got: "" });
  assert.deepEqual(c.sweep([l(.5, .9), l(.5, .7), l(1, .8), l(1, .99), l(null, 0)], [.85]), [{ th: .85, wrong: 2, missed: 1, right: 2, alarmed: 1 }]);
});

test("前回の終了の分類", () => {
  assert.equal(c.classifyExit(null), null);
  assert.equal(c.classifyExit({ where: "x", batch: 1, hidden: false })!.kind, "crash");
  assert.equal(c.classifyExit({ where: "x", batch: 1, hidden: true })!.kind, "background");
});

test("判定: 未測定・合格・不合格", () => {
  const states = (l: c.Log) => c.judge(l, 3000).map((v) => v.state);
  assert.deepEqual(states(c.emptyLog()), ["未測定", "未測定", "未測定", "未測定"]);
  const good: c.Log = { runs: [...Array.from({ length: 30 }, () => run({})), run({ batch: 0, bootOffline: true, offline: true })], resumes: Array.from({ length: 10 }, () => ({ result: "natural" as const, ms: 1 })), crashes: [] };
  assert.deepEqual(states(good), ["合格", "合格", "合格", "合格"]);
  assert.equal(states({ ...good, crashes: [{ kind: "crash", where: "", batch: 1 }] })[0], "不合格");
  assert.equal(states({ ...good, runs: [run({ lines: 0 }), ...good.runs.slice(1)] })[0], "不合格");   // 文字なしが 1 回
  assert.equal(states({ ...good, runs: good.runs.slice(1) })[0], "不合格");               // 29 回
  assert.equal(states({ ...good, runs: [run({ speakMs: null }), ...good.runs.slice(1)] })[1], "不合格"); // 無音が 1 回
  assert.equal(states({ ...good, runs: [...good.runs, run({ batch: 2 })] })[0], "合格");         // 後から中断しても完走分を採用
  // 中央値が速くても、95% が遅ければ不合格
  assert.equal(states({ ...good, runs: good.runs.map((r, i) => (i < 3 ? run({ speakMs: 3100 }) : r)) })[1], "不合格");
  assert.equal(states({ ...good, resumes: [{ result: "failed", ms: 1 }] })[2], "不合格");
});
