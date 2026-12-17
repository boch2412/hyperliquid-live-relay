# 保存確定足の増分延長（2026-12-17 JST）

## 範囲と変更

実行時のmainは `3d44bfffca5ce8a3aca7efefed0eb8057d27a43d`。既存open PRは別件の#50のみで、本件の重複PRなし。
既存collectorをそのまま使用し、12/15版snapshotの検証済みprefixを再利用した。
変更は本記録と公開市場データarchiveの2ファイルのみ。API/lib/workers/scripts/tests・判定・429制御・cache・課金・台数・メモリ・scheduleは変更しない。

```bash
node scripts/collect-setup-history.mjs --start 2026-12-13T00:00:00+09:00 --end 2026-12-17T09:55:00+09:00 --reuse ../capture-20261215/dataset.json --out ../capture-20261217
```

終端排他。BTC/SUI/SOL/HYPE/NEAR × 4h/1h/15m/5m。各時間足250本warmup込みで、14,130本を独立標本数と呼ばない。
過去の途中評価は行わず、事前登録14日間・比較方式・閾値・最低標本数を維持する。

## 検証と負荷

- 全20組COMPLETE。保存14,130本、親からの再利用9,990本、新規応答4,140本。
- 全行の銘柄・時間足・OHLCV・確定時刻・連続性を再検査。欠損、時刻ずれ、不正値、重複競合、重複行は0。
- 原応答20件のhash、親canonical hash、子dataset hash、親行＋suffixと保存全行の完全一致を確認。
- 20 initial snapshot、127,756ms。collector handoff最小6,500ms、transport記録最小6,498ms。物理送信や内部retryの間隔保証ではない。
- 1組1回のbounded suffix取得。API2/200ms、429 Retry-After/最大4回、serial/6.5秒設定は既存どおり。
- Node.js24.24.0で466/466試験成功（fail/skip/cancel0）。collector/transport構文、差分、逆patch dry-runを確認。Node22での本日再実行は未実施。
- detector等の事前登録ソース5ファイルのSHA-256は全て一致。実行コードはbaseから不変。
- CPU/peakメモリ/通信量/実費差は未測定。保存archiveは531,677 bytes。新しいサービス・常駐処理を有効化せず、追加費用ゼロとも保証しない。

## 保存証拠

`data/setup-history-2026-12-17.tar.gz` はdataset.json / acquisition.json / raw20組を含む。親archive `data/setup-history-2026-12-15.tar.gz` は不変に保持。

| 証拠 | SHA-256 |
| --- | --- |
| archive | 8b0316a01bde4c41af6300aad3e1c1b993a1a8a8f0940ea5d1e678d0853f5dad |
| dataset.json（改行込み） | c4b6af46f5dfb96116154f43337f26db8a7d56f3a843d4fa1dcd3645cd14a2d2 |
| 親canonical JSON | b26ee7bad9cdd7e15984789e00efa55436ae5ac1dc0a42f10a6fb44f3be0a9ab |

新期間用runner、14日間＋最終4時間の収集、性能評価は未完了でUNKNOWN。口座・保有・注文の推定や変更は行わない。
PR・適用commit・Preview/本番READY・反映後healthの証拠は本件PRの最終記録を参照する。
rollbackは本件squashを通常PRでrevertし、追加2ファイルだけを除く。親データ・稼働設定・データ移行への影響なし。
