# 保存確定足の増分延長と反映障害（2026-12-23 JST）

起点main `c436446b2cc9050c66962e874bcf2dd1752eef0f`、既存open PRは別件#50のみ。同日branch/PR重複なしを確認。
既存collectorを変更せず12/21 snapshotを再利用。変更は公開市場データarchiveと本記録だけ。
API/lib/workers/scripts/tests・売買条件・研究条件・429・cache・課金・リソース・scheduleは不変。

```bash
node scripts/collect-setup-history.mjs --start 2026-12-13T00:00:00+09:00 --end 2026-12-23T09:55:00+09:00 --reuse ../capture-20261221/dataset.json --out ../capture-20261223
```

終端排他、BTC/SUI/SOL/HYPE/NEAR × 4h/1h/15m/5m、250本warmup込み。
20組とも今回の要求範囲でCOMPLETE。保存26,550本＝再利用22,410本＋新規応答4,140本。独立標本数とは別。
全行の銘柄・時間足・OHLCV・確定時刻・連続性を再検査し、欠損・不正・重複・競合0。
原応答20件hash、親canonical hash、子dataset hash、親行＋suffixと保存全行の完全一致、archive抽出hashを確認。

## 検証と負荷

- 20 initial snapshots、129,108ms。各frame1回のbounded suffix取得。内部retry/実送信回数は未測定。
- handoff最小6,501ms、transport記録最小6,499ms。別の時刻証拠であり、物理送信の6.5秒保証とはしない。
- serial/6.5秒設定、共通API2/200ms、Retry-After/429最大4回は不変。
- Node.js24.24.0で480/480成功（fail/skip/cancel0）。Node22の本日再実行は未実施。
- collector構文・差分・逆binary patch dry-run、remote/local tree一致を確認。固定研究ソース5件のhashは登録値と一致。実行ファイル差分なし。
- readinessはUNKNOWN：研究期間未完了、要求期間不足、将来未収集足あり。今回範囲の欠損と区別する。
- シグナル・成績・方式間の途中比較は計算していない。新期間runnerと全14日＋最終4hの取得・性能評価は未完了。
- CPU/peakメモリ/通信量/実費差は未測定。archive865,568 bytes。追加費用ゼロとは保証しない。

## 本番の現在状態と停止条件

本番aliasのhealthは最新2回の読取で `DEPLOYMENT_PAUSED`。ヘッダー付き再確認は12/23 10:06:39 JST、HTTP503 / `x-vercel-error: DEPLOYMENT_PAUSED`。
管理情報上、既存deployment `dpl_GTBFZDUUZweNTMnhHuZ3jjmvzL4i` のstate/readyStateはREADY。このビルド状態を現在の可用性と同一視しない。
project/deploymentの取得可能な読取情報から停止理由は特定できなかった。料金上限到達・本人操作・障害等を断定しない。
停止解除、プラン/予算/稼働設定変更、手動再デプロイ、別リージョンへの迂回は行わない。
データは専用PRへ保存するが、反映後確認を通せない間はmain統合を保留。本番反映済み・復旧済みとは報告しない。
PRに保存と適用の状態、remote/local tree、取得可能なpreview状態を分けて記録する。

## 保存証拠とrollback

`data/setup-history-2026-12-23.tar.gz` はdataset.json / acquisition.json / raw20組を含む。12/21親archiveは不変に保持。

| 証拠 | SHA-256 |
| --- | --- |
| archive | 3202085c89524729ac2e360c353be3c1f824e76006bfa0167b0700a569bb2a3e |
| dataset.json（改行込み） | 00ae7bebd5b79ea7ad89c00f55c8e73872d88565174d7f67802f4c4231e05134 |
| 親canonical JSON | 083fc2718ca864816e5f925cac1fbb66c1deba07cb30387214c167f522fca9d5 |

未統合の間はmain変更なし。後日統合する場合も、rollbackは通常PRで本squashをrevertし追加2ファイルだけを除く。移行・設定変更不要。
口座・保有・注文を推定・変更せず、先物休止を維持する。
