# 保存済み確定足を再利用する収集（明示指定のみ）

`scripts/collect-setup-history.mjs` の `--reuse dataset.json[.gz]` は、保存済みsnapshotの検証済み連続prefixだけを再利用する。
既定動作は従来どおり。API handler・売買条件・研究の比較条件には接続しない。

```bash
node scripts/collect-setup-history.mjs --start 2026-12-13T00:00:00+09:00 --end 2026-12-13T09:55:00+09:00 --reuse data/setup-history-2026-12-06.json.gz --out setup-history-new
```

終了時刻は実行時点以前の確定足境界を指定する。例の終了時刻を将来の実行で「現在」として流用しない。
親ファイルを上書きせず、新しい空の出力先を使う。既存ファイルは従来どおり排他的作成で保護する。

## 安全条件

- schema/source/marketType/endpoint/取得日時/要求期間を確認し、対象の全coin・intervalをAPI取得前にpreflightする。
- 再利用範囲内の銘柄・時間足・OHLCV・確定時刻・重複競合が不正なら停止する。取得日時以後の足も使わない。
- 同じ内容の重複は再利用時に1本へ集約する。競合を黙って上書きしない。元ファイルは不変に保持する。
- 要求の先頭から連続する足だけを利用する。途中でgapがあれば、その時刻から後ろを1回のbounded snapshotで取得する。後ろのcacheでgapを隠さない。
- 必要範囲が全部あれば、そのintervalのAPI要求は0件。欠損frameは通常のsnapshot取得へ戻る。
- suffix取得失敗は親の観測済みprefixだけを保持し、状態をUNKNOWN/PARTIALにする。古いprefixを最新までの完全取得と呼ばない。
- 実レスポンスが再利用範囲と競合した場合は、両方を保存して従来の厳格検査で不正を明示する。
- 本処理は1ファイルの再利用であり、自動checkpoint探索・複数snapshotの競合解決・長期保管の自動運用ではない。

## 証拠と負荷

`provenance.reuse.datasetSha256` は親JSONをparse後に `JSON.stringify` したcanonicalなバイト列のSHA-256。
圧縮ファイルそのものや原APIレスポンスのハッシュと混同しない。`sourceCollectedAt` は親の取得日時。
子の `collectedAt` を、再利用した足の新しい取引所観測日時と解釈しない。

coverageの `reusedBars` は再利用本数、`returnedBars` は今回のレスポンス本数、`retainedBars` は合成した保存本数。
`fetchRequired` / `fetchStartTime` で実要求の有無と範囲を区別する。
要求0件のintervalは `responseSha256` / `requestedAtMs` / `receivedAtMs` / rawのrequestをnull、rawDataを空配列として保存する。
これは空の取引所応答が観測されたという意味ではなく、親への参照が証拠となる。

`snapshotStartedAtMs` はcollectorからtransportへ渡す直前のwall-clock時刻で、取得0件ならnull。
`requestedAtMs` はtransport側の記録のまま保持する。両者を同一時点とみなさず、物理的な送信時刻や内部retry間隔の保証にも使わない。
collectorは設定した次回境界を待機後にも再確認し、タイマーが早く復帰しても境界前にhandoffしない。

serial/初回6.5秒以上・API最大2/200ms・429最大4回/Retry-After・deadline90秒を維持する。
1 coin×intervalあたりの初回snapshot数は最大1件で増やさない。API側の過去5000本制限はそのままで、失われた足を復元しない。
warmupを含む親JSONの読込・検証・hash・copyにはCPU/メモリが必要。入力は128MiB、gzip展開は256MiBを上限とする。
要求削減と費用削減は別であり、実料金・リソース差が未測定なら「追加費用ゼロ」や利益改善は保証しない。
既存Pro/Daemon/保存先/課金/台数/メモリ/リージョン/cron設定は変更しない。

rollback：この機能追加commitをPRでrevertする。保存済み親・子データは変更せず、`--reuse` を使わない従来経路へ戻せる。
前向き評価の途中結果は本処理で算出しない。事前登録した期間・方式・閾値・最低標本数は維持する。
