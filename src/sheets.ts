// ============================================================
// sheets.ts : 評価用シートの内容（印刷物と採点の正解を、この 1 か所から作る）
// ============================================================

export interface SheetLine { text: string; kind: string; css: string; seg?: boolean }
export interface Sheet { id: string; title: string; lines: SheetLine[] }

const M = "font-family:'Noto Serif CJK JP'", G = "font-family:'Noto Sans CJK JP'";
/** 同じ大きさを明朝とゴシックで 1 行ずつ */
const pair = (pt: number, a: string, b: string): SheetLine[] => [
  { text: a, kind: `${pt}pt`, css: `${M};font-size:${pt}pt` },
  { text: b, kind: `${pt}pt`, css: `${G};font-size:${pt}pt` },
];
const seg = (text: string): SheetLine => ({ text, kind: "7セグメント", css: "", seg: true });

export const SHEETS: Sheet[] = [
  {
    id: "A", title: "評価シートA 文章", lines: [
      ...pair(14, "窓を開けて部屋の空気を入れ替えます。", "電源を切ってからお手入れしてください。"),
      ...pair(12, "説明書は大切に保管し、必要なときに読みます。", "ぬれた手でプラグに触れないでください。"),
      ...pair(10.5, "申込書の締切は9月18日(金)の午後5時です。", "変更がある場合は、窓口までご連絡ください。"),
      ...pair(9, "冷蔵庫で保存し、開封後は3日以内に使い切ってください。", "この部品は消耗品です。約6か月ごとに交換します。"),
      ...pair(8, "強い衝撃を与えると、故障や発熱の原因になります。", "小さなお子様の手の届かない場所に置いてください。"),
      ...pair(7, "修理を依頼する前に、もう一度接続を確認してください。", "廃棄するときは、お住まいの地域の規則に従ってください。"),
      ...pair(6, "記載の内容は、改良のため予告なく変更することがあります。", "本書の一部または全部を無断で複製することを禁じます。"),
    ],
  },
  {
    id: "B", title: "評価シートB ラベル", lines: [
      { text: "賞味期限 2027.08.31", kind: "期限・数量", css: `${G};font-weight:700;font-size:16pt` },
      { text: "内容量 350g(70g×5袋)", kind: "期限・数量", css: `${G};font-size:11pt` },
      { text: "1回2錠、1日3回、食後に服用", kind: "期限・数量", css: `${G};font-weight:700;font-size:13pt` },
      { text: "原材料名:小麦粉、砂糖、卵、食塩", kind: "細かい表示", css: `${G};font-size:8pt` },
      { text: "アレルギー物質:小麦・卵・乳成分・大豆", kind: "細かい表示", css: `${G};font-size:8pt` },
      { text: "栄養成分表示 熱量 368kcal", kind: "細かい表示", css: `${G};font-size:7pt` },
      { text: "要冷蔵 10℃以下で保存", kind: "白抜き・色付き", css: `${G};font-weight:700;font-size:15pt;color:#fff;background:#0b3d91` },
      { text: "火気厳禁", kind: "白抜き・色付き", css: `${G};font-weight:900;font-size:26pt;color:#fff;background:#c4161c` },
      { text: "使用前によく振ってください", kind: "白抜き・色付き", css: `${G};font-weight:700;font-size:13pt;color:#222;background:#ffd800` },
      { text: "開け口はこちら側です", kind: "薄い文字", css: `${G};font-size:12pt;color:#9a9a9a` },
      { text: "裏面の注意書きもお読みください", kind: "薄い文字", css: `${G};font-size:10pt;color:#8a8a8a` },
    ],
  },
  {
    id: "C", title: "評価シートC 数値", lines: [
      seg("128"), seg("83"), seg("36.5"), seg("10:47"), seg("60.8"),
      { text: "1,980円", kind: "印刷の数字", css: `${G};font-weight:700;font-size:24pt` },
      { text: "3,860円", kind: "印刷の数字", css: `${M};font-size:14pt` },
      { text: "0120-000-000", kind: "印刷の数字", css: `${G};font-size:12pt` },
      { text: "LOT 8B0D15S", kind: "印刷の数字", css: `${G};font-size:10pt` },
      { text: "製造番号 1717-6089-3381", kind: "印刷の数字", css: `${G};font-size:9pt` },
    ],
  },
];

// ---------- 印刷用の HTML（アプリ本体には含まれない） ----------

const SEG: Record<string, string> = { 0: "abcdef", 1: "bc", 2: "abged", 3: "abgcd", 4: "fgbc", 5: "afgcd", 6: "afgedc", 7: "abc", 8: "abcdefg", 9: "abcdfg" };
/** 7 セグメント表示を SVG で描く。単位は 1 文字 = 60×100 */
function segSvg(text: string): string {
  const H = (y: number) => `<path d="M8 ${y}l6-6h32l6 6-6 6H14z"/>`, V = (x: number, y: number) => `<path d="M${x} ${y}l6 6v30l-6 6-6-6v-30z"/>`;
  const part: Record<string, string> = { a: H(7), g: H(50), d: H(93), f: V(7, 8), b: V(53, 8), e: V(7, 51), c: V(53, 51) };
  let x = 0, out = "";
  for (const ch of text) {
    if (ch === ".") { out += `<circle cx="${x + 2}" cy="93" r="6"/>`; x += 14; }
    else if (ch === ":") { out += `<circle cx="${x + 6}" cy="32" r="6"/><circle cx="${x + 6}" cy="68" r="6"/>`; x += 26; }
    else { out += `<g transform="translate(${x})">${[...SEG[ch]!].map((s) => part[s]).join("")}</g>`; x += 76; }
  }
  return `<svg viewBox="-10 -6 ${x + 10} 112" style="height:20mm;background:#b9c4b2;fill:#1c221e;padding:2mm 5mm">${out}</svg>`;
}

export const sheetsHtml = (): string => `<!doctype html><html lang="ja"><meta charset="utf-8"><title>文字読み上げ 評価シート</title><style>
@page{size:A4;margin:0} *{box-sizing:border-box} body{margin:0;-webkit-print-color-adjust:exact;color:#111}
section{width:210mm;height:296mm;padding:16mm 18mm;break-after:page;display:flex;flex-direction:column;justify-content:space-between;align-items:flex-start}
section:last-child{break-after:auto} h1{${G};font-size:22pt;font-weight:900;margin:0} div{padding:1mm 2.5mm;white-space:nowrap;line-height:1.4}
</style>${SHEETS.map((s) => `<section><h1>${s.title}</h1>${s.lines.map((l) => (l.seg ? segSvg(l.text) : `<div style="${l.css}">${l.text}</div>`)).join("")}</section>`).join("")}</html>`;
