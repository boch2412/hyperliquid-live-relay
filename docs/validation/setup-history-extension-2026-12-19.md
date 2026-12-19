# 保存確定足の増分延長（2026-12-19 JST）

起点mainは `d4927e64258fe865d2f12837ea349a538884360e`。既存open PRは別件#50のみ、同日branch/PR重複なしを確認。
既存collectorと12/17 snapshotの検証済み連続prefixを再利用し、公開市場データと本記録だけを追加する。
コード、API、判定条件、研究比較、transport、429制御、cache、課金・リソース・scheduleの変更はない。

```bash
node scripts/collect-setup-history.mjs --start 2026-12-13T00:00:00+09:00 --end 2026-12-19T09:55:00+09:00 --reuse ../capture-20261217/dataset.json --out ../capture-20261219
```

終端排他。BTC/SUI/SOL/HYPE/NEAR × 4h/1h/15m/5m、250本warmup込み。
20組とも今回の要求範囲でCOMPLETE。保存18,270本＝再利用14,130本＋今回応答4,140本。これを独立標本数とは呼ばない。
全行の銘柄、時間足、OHLCV、確定時刻、欠損、重複・競合を再検査し、不正・欠損・重複0を確認。
原応答20件のhash、親canonical hash、子dataset hash、親行＋suffixと保存全行の完全一致を確認した。

## 負荷と検証

- 20 initial snapshots、126,442ms。各frame1回のbounded suffix取得。実送信回数・内部retry回数は別途未測定。
- collector handoff最小6,500ms。transport記録は最小6,497msであり、物理送信の6.5秒保証とはしない。
- serial/6.5秒設定、共通API2/200ms、Retry-After/429最大4回は不変。
- Node.js24.24.0で480/480成功（fail/skip/cancel0）。Node22での本日再実行は未実施。
- collector構文、差分、逆binary patch dry-runを確認。既存実行ファイル差分なし。固定研究ソース5件のSHA-256は登録値と一致。
- 実データのreadinessはUNKNOWN：期間未完了、要求期間不足、将来未収集足あり。今回範囲の欠損と将来の不足は別物。
- 成績、シグナル、順行/逆行、比較方式の途中結果は計算していない。新期間runner・全14日＋最終4時間の取得・性能評価は未完了。
- CPU/peakメモリ/通信量/実費差は未測定。archive644,325 bytes。新サービス・常駐処理等を有効化せず、追加費用ゼロも保証しない。

## 保存証拠

`data/setup-history-2026-12-19.tar.gz` はdataset.json / acquisition.json / raw20組を含む。
親の12/17 archiveは不変に保持。snapshotの取得時刻を再利用足の新しい観測時刻と混同しない。

| 証拠 | SHA-256 |
| --- | --- |
| archive | 3aeb65ad3aa671ae58852a222d05e4244db494144170ed8e41947f3d586e236a |
| dataset.json（改行込み） | 9bfbd0ca98b5ec62ae182864eb1b0d237dfe8f7d93107aa057ddd743af7d9736 |
| 親canonical JSON | 5676558c019cb39aa09860bc58a3bc3932221928404626edd40535d8b39dda3a |

適用commit・Preview/本番READY・反映後healthとremote/local tree一致の証拠は本件PR最終記録を参照。
rollbackは本件squashを通常PRでrevertし追加2ファイルだけを除く。親データ・設定は不変で、移行不要。
口座・保有・注文の推定や変更は行わない。先物休止と既存売買条件を維持する。
