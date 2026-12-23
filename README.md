# camReader（文字読み上げ 段階0検証用PWA）

カメラ → OCR → 読み上げを 1 画面で実行し、合否を自動で記録します。画像と読み取った文章は端末の外へ送りません。

## 配信（カメラの利用には HTTPS が必要）

公開物は `docs/` にあります。GitHub の Settings → Pages で、Source を「Deploy from a branch」、Branch を `main`、フォルダを `/docs` にします。

## 測定の手順（SE3 と Pixel 11、タブと PWA のそれぞれで行う）

1. 端末を再起動し、「開始」を押す
2. 設定の「読み取る対象」を「内蔵画像（書類とラベル）」にして「30回連続で測定」（カメラの影響を除いた測定）
3. 対象を「カメラ」に戻し、同じ印刷物に向けて固定し「30回連続で測定」
4. 他アプリへ切り替えて 5 秒待ち、戻る。これを 10 回繰り返す
5. アプリを終了し、機内モード（Wi-Fi も切）で起動して「開始」→「読み取る」
6. 「結果をコピー」で報告を取得する

SE3 で強制再読み込みが起きた場合は、実行環境を変えずに「文字検出の長辺」を 640px、「撮影の大きさ」を 1280×720 に下げて比べます。

## 変更してビルドする場合

大きなファイルの重複を避けるため、`static/` には一部しか置いていません。初回だけ `docs/` から補います。

    cp -r docs/assets docs/ort-* docs/icon-*.png static/
    npm install && npm run check && npm test && npm run build
    rm -rf docs && cp -r dist docs

| ファイル | 役割 |
|---|---|
| `src/core.ts` | 純粋なロジック（行の並べ替え、判定など） |
| `src/worker.ts` | OCR アダプター |
| `src/main.ts` | 画面・カメラ・音声・記録のアダプター |

## 同梱物のライセンス

- PP-OCRv6 small（rapidocr 3.10.1 同梱の ONNX 版）: Apache-2.0。`assets/` に全文と出典を同梱
- onnxruntime-web 1.20.1 / 1.31.1: MIT
