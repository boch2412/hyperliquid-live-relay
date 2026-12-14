# 確定足の増分収集：2026-12-14 JST

新しいコード変更は不要と判断し、`1552568e54acfddbe2e7d85c9b905bb37811567b` の既存CLIだけで保存期間を延長した。
対象はBTC/SUI/SOL/HYPE/NEAR×4h/1h/15m/5m。要求期間は12/13 00:00以上～12/14 09:55 JST未満、各時間足の250本warmupを含む。
全14日間の収集完了ではない。途中のシグナル・成績・方式間比較は計算していない。

## 結果と負荷

- 20組COMPLETE、保存7,920本、再利用5,850本、新規応答2,070本、欠損0・データ検査エラー0。
- 20 initial snapshot、処理126,150ms。HTTP内部retry総数・通信量・CPU/peakメモリ・実料金差は未測定。
- 取得時刻の独立検査で最小間隔6,499ms、他の区間は6,500ms以上。SOL4h→1hの1区間が設定6,500msより1ms短い記録だった。
- **全区間6,500ms以上という独立assertionは不合格**。タイマーとtransport記録時刻の差等の原因は未確定で、厳密な6.5秒間隔の実測合格とは報告しない。
- 今回記録された間隔に200ms未満はない。並列数・共通transport上限を緩めるコード変更は行っていない。時刻検証の論点とOHLCV完全性は別に記録する。
- 20原応答のhash、親snapshotのcanonical hash、子datasetのhash、実要求の開始範囲を確認した。
- 親prefixと各原応答を厳格検査で再合成し、子dataset全行との一致を独立に検証した。

## 保存・再現

`data/setup-history-2026-12-14.tar.gz` にdataset.json / acquisition.json / raw20組を保存。
親archiveは `data/setup-history-2026-12-13.tar.gz`（不変）。新しいdirectoryに展開したdataset.jsonを次回の `--reuse` に指定できる。

| 証拠 | SHA-256 |
| --- | --- |
| 今回のarchive（294,398 bytes） | cc49a9dc1407d6dc0008079591052776f3f52277ca989521b86e2d7b5655f04b |
| dataset.json（元の改行込み） | 8905f28ef69fc4f5090f37ecb8dd100dd567f3489d34db0aaeabfecf5ea1053d |
| 親のcanonical JSON | 6ea05bf74d6cafba335d7e8bee049e19f21e675a8b66350a96e988a352d9eb2d |
| 親archive | 3e5b570fe4e9caff187df9371e3744d4cbbf6976c3ad298114c3f32ce21e5c8c |

Node.js24.24.0で全464/464テスト成功（fail/skip/cancel0）。今日はNode.js22では再実行していない。
変更はデータarchiveと本記録のみ。API/CLIコード・研究detector・登録済み期間/閾値/方式・transport/429/8秒cache・先物休止・課金/リソース/scheduleは全て不変。
差分・reverse patchの適用確認、本番反映後確認はPR記録も参照。rollbackは今回のデータ/記録追加squashをPRでrevertするだけで、データ移行・稼働設定変更は不要。
新期間用runnerと残期間の収集は継続課題。性能評価はUNKNOWN、料金削減や追加費用ゼロも未確認。
