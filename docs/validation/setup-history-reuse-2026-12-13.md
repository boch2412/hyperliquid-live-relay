# 保存足の再利用：実装・実測記録 2026-12-13 JST

## 変更範囲

収集CLIへの明示的な `--reuse` 追加、回帰テスト、説明、および以下の初回取得archive。
本番API・取得transport・8秒cache・売買判定・研究detector/比較設定・schedule・課金・Daemon台数/メモリは変更しない。
旧経路は `--reuse` を指定しなければ利用可能。原snapshotは上書きしない。
詳細：[再利用の仕様](../setup-history-reuse.md)。

## 実測（研究成績の評価は未実施）

- 対象：BTC/SUI/SOL/HYPE/NEAR、4h/1h/15m/5mの20組。
- 要求期間：2026-12-13 00:00以上09:55 JST未満。各時間足の250本warmupを含める。
- 保存結果：COMPLETE、5,850本、要求範囲内の欠損0、検査エラー0。
- 再利用1,545本、新規レスポンス4,305本。要求する足の本数は再利用なしの同じ範囲5,850本に対して1,545本少ない。
- 初回snapshot20件、完了まで124,850ms。実レスポンスのrequestedAtMs間隔は全て6,500ms以上。
- transport内部の429再試行回数・通信量・CPU/peakメモリ・実課金差は未計測。snapshot数をHTTP総試行数と混同しない。
- 同じ取得済み子snapshotを再利用して同じ期間をもう一度CLI保存したところ、20組全てfetchRequired=false、API要求0、新規レスポンス0、再利用5,850本でCOMPLETE。
- 件数削減や取得成功は売買精度・利益改善の証拠ではない。14日期間は始まったばかりで、性能評価はUNKNOWN。

## 保存した証拠

`data/setup-history-2026-12-13.tar.gz` はdataset.json、acquisition.json、raw/以下の20応答を格納する。
研究の再現時は新しいdirectoryへ展開する。展開したdataset.jsonは次回の `--reuse` に指定できる。

| 対象 | SHA-256 |
| --- | --- |
| 今回のarchive（316,070 bytes） | 3e5b570fe4e9caff187df9371e3744d4cbbf6976c3ad298114c3f32ce21e5c8c |
| 今回のdataset.json（元の改行込み） | 955e16b51c46df72b9fcb14a0173ec151c7d35e01631cd6063c043bf5a5048f1 |
| 再利用元data/setup-history-2026-12-06.json.gz | e63d9191f1400aa493f95e5e06f783bebff8dc6321e97b54f151aac2301d53e2 |
| 再利用元のcanonical JSON（provenance参照） | ea6afaeb189533dfd3cd90ad0c78b421713fd230aded243b3c5e6f2a2c468f51 |
| 今回のscripts/collect-setup-history.mjs | afd232c1a9ecf64e94ed4aa64909396a3f0c6fb5d139afeafd5b6b6299c10119 |

原archiveのハッシュ一致、20応答のrawDataハッシュ、datasetハッシュ、親ハッシュ、実要求の開始時刻を独立に再検査した。
保存親prefixと各raw応答を再合成して、子datasetの全行と一致することも確認した。

## 回帰・差分・rollback

- Node.js22.23.5 / 24.24.0：各464/464成功、失敗/skip/cancelなし。
- focused19件時点でも成功。追加gzip CLIテストを含む最終対象は20件。
- 完全cacheで要求0、suffix限定、6.5秒間隔、90秒deadline、gap、取得失敗、誤銘柄/時刻/OHLCV/競合重複、原データ不変、実gzip入力を検証。
- 構文、git diff --check、逆patch適用dry-runを確認。main統合後のtree一致とVercel本番確認はPRの記録を参照。
- rollbackはこの機能追加のsquashをPRでrevert。データの移行・削除・稼働設定変更は不要。

## 事前登録との関係と未完了

12/12登録時のcollector SHAは旧版。今回は期間開始後に取得方法だけを明示的に変更したため、旧collectorと同一ソースとは主張しない。
再利用元・新規応答・取得日時・source hashを公開し、この取得実装差を記録する。価格/出来高の成績や方式間の結果は閲覧・計算していない。
登録済みの比較対象、detector5ファイルのhash、期間、最低標本数は維持した。
新期間用runner、複数snapshotの自動checkpoint管理、全14日＋結果4時間の収集、性能評価はまだ未完了。
BTC現物5社収集の完全性とは別のHyperliquid確定足収集であり、現物5社のUNKNOWN解消を意味しない。
新しい有料サービスや常駐処理は追加せず、追加費用ゼロとも保証しない。
