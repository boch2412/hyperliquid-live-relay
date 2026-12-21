# 保存確定足の増分延長（2026-12-21 JST）

起点main `0b464dc93ea978f36d6726112b813c7fb17fefc7`、既存open PRは別件#50のみ。同日branch/PR重複なしを確認。
既存collectorを変更せず、12/19 snapshotの検証済み連続prefixから公開市場データを延長した。
変更はarchiveと本記録のみ。API/lib/workers/scripts/tests・判定・研究条件・429・cache・課金・リソース・scheduleは不変。

```bash
node scripts/collect-setup-history.mjs --start 2026-12-13T00:00:00+09:00 --end 2026-12-21T09:55:00+09:00 --reuse ../capture-20261219/dataset.json --out ../capture-20261221
```

終端排他。BTC/SUI/SOL/HYPE/NEAR × 4h/1h/15m/5m、250本warmup込み。
今回要求範囲の20組はCOMPLETE。保存22,410本＝再利用18,270本＋今回応答4,140本。独立標本数とは別。
全行の銘柄・時間足・OHLCV・確定時刻・連続性を検査し、欠損・不正・重複・競合0。
原応答20件hash、親canonical hash、子dataset hash、親行＋suffixと保存全行の完全一致、archive抽出hashを確認。

## 検証と負荷

- 20 initial snapshots、125,624ms。各frame1回のbounded suffix取得。内部retry/実送信回数は未測定。
- collector handoff最小6,500ms、transport記録最小6,499ms。別の時刻証拠であり物理送信の6.5秒保証ではない。
- serial/6.5秒設定・共通API2/200ms・Retry-After/429最大4回を維持。
- Node.js24.24.0の480/480成功（fail/skip/cancel0）。Node22は本日再実行していない。
- collector構文、差分、逆binary patch dry-runを確認。固定研究ソース5件のSHA-256は登録値と一致。実行ファイル差分なし。
- readinessはUNKNOWN：期間未完了、要求期間不足、将来未収集足あり。今回範囲の欠損とは区別する。
- 成績・シグナル・順行/逆行・方式間途中比較は計算していない。新期間runner・全14日＋最終4hの収集・性能評価は未完了。
- CPU/peakメモリ/通信量/実費差は未測定。archive751,189 bytes。新サービス等を有効化せず、追加費用ゼロとも保証しない。

## 保存証拠

`data/setup-history-2026-12-21.tar.gz` はdataset.json / acquisition.json / raw20組を含む。12/19親archiveは不変に保持する。
再利用足の観測時刻を新snapshot取得時刻で上書きしたとは扱わない。

| 証拠 | SHA-256 |
| --- | --- |
| archive | e19e403bcbacd372acd5bb6b6a1affced28346229df464c4aba25ff96506bc4f |
| dataset.json（改行込み） | 1ccd5eaa6d942ea4a251d36210a689d7b18a842852ff0f71c2fafe3041c7519f |
| 親canonical JSON | 6110a19fd734e1ea393107bd7dc41287b02e4ee1905fd26b9a4d5bf7e848ca39 |

PR最終記録へ適用commit、remote/local tree一致、Preview/本番READY、反映後healthを記載する。
rollbackは本件squashを通常PRでrevertし追加2ファイルだけを除く。親データ・稼働設定は不変、移行不要。
口座・保有・注文を推定・変更せず、先物休止を維持する。
