# 押し目・戻り・リテスト／出来高分析の実装と検証結果

## 結果

2026年12月5日確認の `main`、`653e52df41486a6319a9bf7390aa49dd7f5af3e4` を基点に、
未承認の基準を観測する `setup-shadow-v1` を実装した。
**Node.js 22.23.5で全210件成功、失敗・スキップ・キャンセルは0件**。
既存169件と今回追加41件を一緒に実行した。所要時間は約22.72秒。

新しい判定は `analysisOnly: true`、`thresholdsApproved: false`、
`appliedToTrading: false`。既存の売買点数やA級条件には適用していない。
本番のmainへの適用や閾値の承認を、この文書で表明するものではない。

- [判定基準案・API仕様・欠損処理](setup-analysis.md)
- [実行ログ](validation/setup-tests-node22.tap)
- [合成データによるLONG／SHORTの出力例](validation/setup-examples.json)

## 検証したこと

| 検証 | 結果・範囲 |
| --- | --- |
| 既存を含む全テスト | Node.js 22.23.5、210件成功 |
| 新しい検出器 | 32件成功。押し目・戻り・ブレイクとリテストの両方向、独立したEMA検算、時系列・欠損・異常数値を検証 |
| 新しいAPI連携・分離 | 9件成功。既存取得再利用、キャッシュ、rank再検証、不正なPASS属性、既存判定との一致を検証 |
| 構文 | 変更したAPI・新しい分析モジュールとテストの構文確認が成功。Node22の全体テストでも実ファイルを読み込み済み |
| 差分 | `git diff --check` 成功 |
| 追加API呼び出し | コールド時に従来どおりmeta・板・1分足・ネイティブ4足の計7回。8秒内の2回目は板と1分足だけの計2回で、ネイティブ足の再取得0回 |
| 追加依存 | なし。`package.json` と `vercel.json` は変更なし |
| 既存429対策 | 最大2並列、200ms間隔、最大4回の再試行、バックオフ・Retry-After、DEX2並列、深掘り3並列、8秒キャッシュの既存検証を通過 |

API回数はネイティブ銘柄のモック試験の値。HIP-3の市場探索などを含む本番全体の
リクエスト数が常に7回であるという意味ではない。
追加計算と返却JSON量は増えるため、API追加取得ゼロを料金増加ゼロと解釈しない。

## 売買判定を変更していないことの確認

`api/rank.js` の追加は `BEGIN SETUP SHADOW ANALYTICS` と
`END SETUP SHADOW ANALYTICS` の間だけに限定した。
この追加表示部分を除いたソースは、基点mainの同ファイルと
空行・行末空白の正規化後にSHA-256が完全一致する。

```text
base commit: 653e52df41486a6319a9bf7390aa49dd7f5af3e4
normalized api/rank.js SHA-256:
ee9df2f05f585b561f00de65a0553ec13ad08fcbdd20e62bedaba64556eab741
```

さらにLONG／SHORT、観測結果PASS／FAIL／UNKNOWN、データ品質2通り、
Funding4通りの48組み合わせで、追加表示フィールド以外の評価結果が
元のrankと完全一致することを確認した。
比較対象にはスコア・信頼度・既存7条件・PASS件数・A級判定・候補条件を含む。

従来の `pullback_or_breakout_retest` と `volume_expansion` は引き続き
`{ passed: null, status: "UNKNOWN" }`。
新しい観測が両方PASSでも、7条件の合格数への加算はない。
`external_market_filter` も引き続き別の未接続条件であり、今回の変更では接続しない。

rank側では、上流が承認済みを装う属性や別ポリシー版を送った場合も観測をUNKNOWNにする。
PASSラベルだけでは通さず、価格イベントの順序、参照時刻、ATR・接触帯・距離、
出来高倍率の数値整合性、確定境界・銘柄・本数を再確認する。

## レビューで補強した箇所

1. **接触前に利用できたH4 EMA。** 後から確定した4時間足を過去の接触へ適用しない。
   当該H4の最終足を大きく変更しても、接触当時の参照値が変わらない試験を追加した。
2. **帯内の揉み合いの除外。** 0.1ATRのブレイク幅を超えても0.25ATRの接触帯内に
   留まることがあるため、終値が一度帯外へ離れてから戻ることを要求した。
3. **15分確認後の崩れを反映。** 後続の確定5分足が固定基準を破れば、EMA方向が
   まだ一致していても無効化する。途中で破ってから回復した場合も成立に戻さない。
4. **追随の抑制。** 15分確認足と、確認後の最新5分足に同じ1ATRの乖離上限案を適用した。
5. **価格と出来高の品質を分離。** 出来高だけの欠損や競合重複ではEMA・価格判定を壊さない。
6. **表示の再確認。** キャッシュが足の確定境界を跨いだ場合や、数値とPASSラベルが矛盾する場合、
   rankの表示用観測をUNKNOWNに戻す。

いずれも取得済みの確定足を使った観測処理であり、既存の取引可否に接続していない。

## 変更ファイル

| ファイル | 変更内容 |
| --- | --- |
| `lib/setup-analysis.js` | 新規の純粋関数。価格パターン、出来高、固定ポリシー、根拠と理由を生成 |
| `api/signal.js` | 既存取得・キャッシュの生配列を内部で共有し、追加分析を生成。例外時も既存応答を保持 |
| `api/intel.js` | `live.setupAnalysis` を追加 |
| `api/rank.js` | 追加表示・再検証のみ。取引条件・スコアは保持 |
| `tests/setup-analysis.test.mjs` | 32件の独立した検出器回帰テスト |
| `tests/helpers/setup-fixtures.mjs` | 公式OHLCV形式の決定的な合成データ。実装側の指標関数に依存しない |
| `tests/setup-integration.test.mjs` | 9件の連携・時刻・不正結果・判定維持の試験 |
| `tests/rank-spot-regression.test.mjs` | 追加表示ブロックをソース一致検査の対象外として明示し、再評価時刻を2種類とも確認。元のチェックサムは保持 |
| `docs/ema-analysis.md` | 新しい観測機能への案内を追記 |
| `docs/setup-analysis.md` | 基準案、制約、理由コード、API、今後の検証方針 |
| この検証書・`docs/validation/setup-*` | 実行ログと合成出力例 |

## 出力例の位置づけ

`setup-examples.json` の4ケースは、LONG押し目、SHORT戻り、LONGリテスト、
SHORTリテストを成立させる**合成データ**。実在銘柄の現在シグナルではない。
価格と出来高が観測上PASSでも、`appliedToTrading: false` を保持する。

元レポートの `byDirection` は両方向を示し、rankの `setupEvidence` は従来の観測方向だけを選ぶ。
元レポートが作成時にPASSでも、rankが後で読む時点の必要な確定足が古ければUNKNOWNになる。

## 再現方法

Node.js 22の環境で、リポジトリ直下から実行する。

```sh
npm test
node --test tests/setup-analysis.test.mjs tests/setup-integration.test.mjs
node --check lib/setup-analysis.js
node --check api/signal.js
node --check api/intel.js
node --check api/rank.js
git diff --check
```

今回の検証環境ではNode22を明示するため以下を実行した。
これは検証ランタイムの指定であり、プロジェクト依存の追加ではない。

```sh
npm exec --yes --package=node@22 -- node --test --test-reporter=tap tests/*.test.mjs
```

## 未検証の範囲

今回の試験は合成データとモックを使った回帰検証。
実相場での勝率・利益率・ダマシ率・期待値の改善、Vercelの実請求額、本番連続スキャンの
所要時間は測定していない。閾値1.5倍・0.25ATRなどが統計的に最適という根拠もまだない。

次はイベントの重複を除いた観測記録と時系列の保留期間を使い、誤成立率だけでなく
取り逃し・確認の遅れを比較する。仮想損益を検証する場合はエントリー・退出条件を先に固定し、
手数料・Funding・スプレッド・スリッページ・未約定を含める。
その評価と承認を経て初めて、売買条件への接続を別の変更として扱う。
