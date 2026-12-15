# 収集開始境界の再確認と時刻の分離（2026-12-15 JST）

## 変更と再現

standalone collectorの待機を、1回sleepするだけでなく、設定した次回開始境界を再確認する形に変更した。
early timerを模した修正前テストでは開始が0/6499/12999/19499msとなり、修正後は0/6500/13000/19500msとなった。
collectorの `snapshotStartedAtMs` とtransportの `requestedAtMs` は別の証拠として保存する。失敗時にもcollectorの時刻を残し、cacheのみならnullとする。
昨日のtransport記録6,499msの原因をearly timerと確定したものではない。物理的な送信やtransport内部retryの間隔は別である。
API handler・transport scheduler・429 Retry-After/最大4回・8秒cache・本番判定・研究detector・課金/台数/メモリ/scheduleは変更しない。

## 回帰と実測

- 新規2テストは修正前に不合格、修正後に成功。cache-onlyの開始時刻nullも既存テストで確認。
- Node.js22.23.5 / 24.24.0で各466/466成功（fail/skip/cancel0）、focused22/22成功。
- 構文、差分、逆patch適用dry-run、remote/local tree一致を確認する。適用commit・Preview/本番確認はPR記録を参照。
- 既存snapshotを使い、BTC/SUI/SOL/HYPE/NEAR×4時間足を12/13 00:00～12/15 09:55 JST（終端排他、warmup含む）まで延長。
- 20組COMPLETE、保存9,990本、再利用7,920本、新規応答2,070本、欠損0。20 initial snapshot、処理123,963ms。
- **collector開始間隔は最小6,501ms、全19区間で6,500ms以上を確認。transport記録の最小は6,459msで、こちらを6.5秒以上合格とは報告しない。**
- 20原応答hash・親canonical hash・子dataset hash・合成した全行を再検査し一致。成績や方式間の途中比較は計算していない。
- wire送信時刻・内部retry数・CPU/peakメモリ・通信/実費差は未測定。新たな有料サービスや常駐処理は有効化せず、追加費用ゼロも保証しない。

## 保存証拠

`data/setup-history-2026-12-15.tar.gz` にdataset.json / acquisition.json / raw20組を保存。親archiveは12/14版を不変に保持。

| 証拠 | SHA-256 |
| --- | --- |
| archive（354,720 bytes） | 4170af64a059c93d91e02921da57d1a4345bb71ceedb2570d7a9633409638550 |
| dataset.json（元の改行込み） | 4419ed5c2a49ca3a1d398bf2c675f746eede44f9d30319bba5330dfcf49ca714 |
| 親canonical JSON | 89f198692a2b8c86cdbf140349fe7a0a7bc429c7da83ed1264dbeb242cd5ce23 |
| collectorソース | 988508b72c2a54ada7c27f2c933a81896ea59fbd65c13c81ecf36e7fb6c98715 |

今回も事前登録後の取得実装変更として明示する。登録済み期間/方式/閾値/最低数とdetector5ファイルのhashは不変。
新期間用runner・全14日＋結果4時間の収集は未完了で、性能評価はUNKNOWN。口座や注文を推定・変更しない。
rollbackは本squashをPRでrevertする。保存済み親データの移行や稼働設定変更は不要。
