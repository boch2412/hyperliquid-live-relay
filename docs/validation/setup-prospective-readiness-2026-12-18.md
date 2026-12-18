# 未見期間のデータ準備確認（2026-12-18 JST）

起点mainは `913e5694d8d40555f377daa2218a355a5de56bb9`。別件open PR #50のみを確認し、重複なし。

## 変更の境界

`lib/setup-prospective-readiness.js` にオフライン専用 `inspectProspectiveReadiness(dataset, { now })` を追加。
事前登録の12/13 00:00～12/27 00:00 JSTと最終結果用12/27 04:00 JSTを固定し、観測データの端点へ期間を短縮しない。
5銘柄×4時間足について250本warmupから必要終端まで、既存の厳格検査を再利用する。
period未完了、metadata/source/market/時刻不正、未観測足、欠損frame・内部gap・warmup不足・不正OHLCV・重複等はUNKNOWN。
同じ内容の重複も本準備確認ではREADYにせず、元データでの確認を求める。必要期間外の足は当該frameの検査範囲外であり、期間内のgapを埋めない。
`now` は既定Date.now、再現テスト時は呼出側で明示する信頼済みの観測時刻。実時刻確認を代替するものではない。

READYは**データ準備だけ**。`performanceStatus: UNKNOWN` / `strategyEvaluationPerformed: false` / `appliedToTrading: false` を必ず返す。
最低標本数、比較方式、結果計測、待機状態のリセット、未来情報排除等を行う新期間runnerはまだ未実装で、本変更をrunner完了と呼ばない。
既存の70/30 exploratory runnerにも本番APIにも接続しない。新API・CLI・自動実行・収集要求・保存要求は追加しない。

## 検証

- 合成fixtureによる新規14/14成功。14日＋4hの固定境界、完全fixture、期間途中、結果時間不足、warmup/internal gap、欠落frame、重複、銘柄誤認、OHLC/時刻不正、未来snapshot、別market、無効metadata/clock、不変性を確認。
- Node.js24.24.0で全480/480成功（fail/skip/cancel0）。Node22での本日再実行は未実施。
- 12/17保存済み実データ20組をreadinessへ入力し、`PERIOD_NOT_MATURE` / `REQUESTED_PERIOD_INCOMPLETE` / `FRAMES_INCOMPLETE_OR_INVALID`、全体UNKNOWNを確認。将来未収集範囲を現在の収集障害と解釈しない。
- 成績、シグナル、順行/逆行、方式間比較は計算していない。実データの収集延長は本日未実施で保存終端は12/17 09:55 JSTのまま。
- 事前登録ソース5ファイルのSHA-256一致。API/workers/既存scripts・収集/transport・本番gate・設定は差分なし。
- 構文、差分、逆patch dry-run、remote/local tree一致を確認。適用commit/Preview/本番READY/反映後healthは本件PR最終記録を参照する。

## 影響・未確認

変更は新module・test・本記録の3ファイルのみ。リソース/課金/台数/メモリ/リージョン/schedule/先物休止は変更しない。
通常リクエスト経路からのimportなし。実費差・本番全経路のruntime error/drain監査は未測定で、追加費用ゼロや性能向上は保証しない。
rollbackは本件squashを通常PRでrevertして追加3ファイルを除く。データ移行・稼働設定変更なし。
