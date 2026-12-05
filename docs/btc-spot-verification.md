# BTC現物フロー分析：実装と検証結果

検証日：2026年12月5日（日本時間）

> この文書は、最初の開発成果物（基準 `f3594b6`）の記録です。その後のEMA機能との統合・本番反映用の検証は [リリース検証](btc-spot-release-2026-12-05.md) を参照してください。以下の「未反映」は、この開発段階の状態を記したものです。

## 結果

Binance、Coinbase、OKX、Bybit、KrakenのBTC現物約定を取得・正規化し、買い売り差額、CVD、15分・1時間出来高、取引所間の方向一致を比較する機能を実装しました。

**自動テスト121件がすべて成功しました。** Node.js **v22.23.5** と **v24.22.3** の両方で、失敗・取消・スキップは0件です。既存テスト27件を残し、新規94件を追加しています。

追加入口は `GET /api/rank?mode=spot` です。既存の売買判断と観測結果を明示的に分け、`analysisOnly: true`、`appliedToTrading: false` を返します。通常のrank、universe、screenerは従来のコードを通ります。

### 実装の基準

- 対象リポジトリ：[boch2412/hyperliquid-live-relay](https://github.com/boch2412/hyperliquid-live-relay)
- 取得した `main` のコミット：[f3594b6aebeb4fe00263bddd35ecd268c39acbc8](https://github.com/boch2412/hyperliquid-live-relay/commit/f3594b6aebeb4fe00263bddd35ecd268c39acbc8)
- 元の `api/rank.js` のGit blob：`05f6d6c01dee1559eafa0c3401a508ff86738d00`
- `api/rank.js` の変更は、観測用の読み込み関数と `mode=spot` の分岐、合計50行の追加だけです。
- `package.json` のNode.js指定は従来の `22.x` のままです。外部依存パッケージの追加はありません。

GitHubへのpush、PR投稿、mainの更新、本番デプロイ、継続workerの起動、外部Redisへの書き込みは実施していません。提出物は検証済みのコードと差分です。

## 1. 実装した指標

| 項目 | 内容 |
| --- | --- |
| 取得ペア | Binance BTCUSDT / Coinbase BTC-USD / OKX BTC-USDT / Bybit BTCUSDT / Kraken XBTUSD |
| 売買方向 | 全社をtaker側に統一。Coinbaseのmaker側表示は反転 |
| 買い・売り金額 | 価格×BTC数量を方向別に合計 |
| 買い売り差額 | taker買い金額−taker売り金額。USD・USDTを区別 |
| BTC数量差 | taker買いBTC数量−taker売りBTC数量 |
| CVD | 各窓の開始を0とした累積差。BTCとペアの決済通貨、1分刻みの時系列を返す |
| 出来高 | 同じ終端時刻にそろえた15分・1時間の約定数量と約定金額 |
| 方向一致 | BUY / SELL / FLAT / UNKNOWNの社数、有効社数、一致率、5社の一致判定 |
| 完全性 | COMPLETE / PARTIAL / UNAVAILABLE、時間のcoverage、欠損理由、部分観測値 |

`asOfMs = floor((取得開始時刻 - 5秒) / 1分) × 1分` とし、全社で同じ確定UTC分までを比較します。期間は `[開始, 終了)` です。現在進行中の分を含む秒単位のローリング値ではありません。

CVDの原点は窓ごとにリセットします。長期間を連続して足し続けたCVDとは異なります。また、ここでいう買い売り差は約定の積極側の偏りで、取引所への純資金流入を表すものではありません。現物と先物の主導関係を断定するには、別途先物の出来高やOI等との照合が必要です。

## 2. 既存の売買判定を維持した証拠

`tests/rank-spot-regression.test.mjs` では、追加した2ブロックだけを除いた `rank.js` を元コードのSHA-256と比較します。空行・行末空白のみを正規化し、それ以外の既存コードが一致することを確認しました。

```text
395243696bc77d06851ad673574673e86194905e0f0d9d50bf3f7ae61a500da3
```

この検証には、スコア計算、confidence、threshold、A判定、チェック数、persistence、候補順位、`tradeAllowed`、DEX・深掘りの並列数、既存HTTP制御が含まれます。買い優勢・売り優勢・不一致・古いデータ・5社取得失敗を渡しても、従来の評価結果が変わらないことも実行テストで確認しました。

**既存売買チェックの `external_market_filter` はUNKNOWNを維持しています。** 新しい判定ルールや重みを追加しないためです。新しい `mode=spot` の観測欄では、完全な窓を取得できた場合に `OBSERVED` を返し、同時に `legacyGateStatus: "UNKNOWN"` と `appliedToTrading: false` を明記します。`OBSERVED` はPASSや売買推奨を意味しません。

## 3. 429・通信制御

| 対策 | 検証した動作 |
| --- | --- |
| 同時接続数 | 既存rankのAPI schedulerを共有し、最大2並列 |
| 開始間隔 | 200ms以上。Krakenには追加で1,000ms以上 |
| 429再試行 | 最大4回、初回を含め5回まで |
| 指数待機 | 500 / 1,000 / 2,000 / 4,000ms |
| サーバー待機指示 | Retry-After秒数・HTTP日時、Bybit reset時刻、Kraken throttle時刻を尊重 |
| HTTP200内のエラー | OKX 50011/50040、Bybit 10006、Krakenのrate-limitを検出 |
| キャッシュ | 8秒。並行する同一要求は1回の取得を共有 |
| 時間制限 | キュー待機・接続・本文読込をdeadlineとtimeoutで制限 |
| 403/418 | 短い自動再試行なし。Bybit403は同一transport内で最低10分待機 |
| 情報の扱い | 外部応答本文、URLに含まれる情報、秘密tokenをエラー出力に含めない |

既存のDEX探索2並列・深掘り3並列も維持しています。キャッシュとレート制御は各実行プロセス内の制御であり、複数instanceをまたぐIP全体の分散制御ではありません。

## 4. 自動テスト結果

| 区分 | 件数 | 確認内容 |
| --- | ---: | --- |
| 既存回帰 | 27 | 元のランキング、候補分類、永続化、実行品質、ポジション計画等 |
| 現物HTTP transport | 35 | 2並列・200ms、429、Retry-After、API内エラー、各種timeout、deadline、秘密情報除外 |
| Bybit収集・保存 | 19 | 売買方向、同一seq、ID重複、warmup、切断、無通信、遅延、保存障害、起動・停止 |
| 集計・5社比較 | 22 | 金額、CVD、期間境界、IDページング、単位、部分取得、全社失敗、欠損と0 |
| 独立した追加レビュー | 7 | 不正ID、数値上限、同一ms、Kraken cursor欠落、重複ページ、範囲違い |
| 既存rankの非変更 | 9 | 元コード一致、既存429制御、8秒キャッシュ、売買判定の不変性 |
| `mode=spot`の実ハンドラー | 2 | 5社の公式spot URL、single-flight、cache、全社障害の応答 |
| **合計** | **121** | **すべて成功** |

| 実行環境 | 成功 | 失敗 | スキップ | 所要時間 |
| --- | ---: | ---: | ---: | ---: |
| Node.js v22.23.5 | 121 | 0 | 0 | 約11.86秒 |
| Node.js v24.22.3 | 121 | 0 | 0 | 約11.83秒 |

Node.js 22の検証用バイナリーは公式配布のSHA-256照合後に使用しました。`package.json` のruntime指定を変更してテストを通したものではありません。

完全な実行記録：

- [Node.js 22のテスト出力](validation/tests-node22.tap)
- [Node.js 24のテスト出力](validation/tests-node24.tap)
- [変更前27件のテスト出力](validation/baseline-tests.log)

### 欠損・失敗時の重要な確認

- 1社の失敗で、取得できた他社の結果を捨てない。
- 5社すべてが失敗したとき、出来高・差額・CVDはnull、方向はUNKNOWN。
- 一致率100%でも有効社が4社なら、5社一致の `allFiveAligned` はnull。
- ページ数上限・締切・途中エラーのとき、取得量を期間全体へ引き延ばさない。
- 不正方向・null価格・負の数量・不正ID・未来時刻・矛盾する重複を有効な約定にしない。
- 同一ミリ秒の約定が1,000件を超えても、timestamp+1ではなく約定IDで続ける。
- サーバーが同じページを繰り返した場合、短いページでも「最後まで取得できた」としない。
- 指定した時間より古い約定だけが返る場合、対象期間を「出来高0」としない。
- Krakenのナノ秒カーソルをNumberへ変換せず、文字列として保持する。
- 本当に対象期間の取得が完了していて約定0件だった場合に限り、0とFLATを返す。

## 5. 実APIへの接続確認

**2026年12月5日14:27 JSTに、各社の公開現物APIへ1レコードを要求する接続確認を行いました。** 各要求のtimeoutは5秒、再試行は0回です。

| 取引所 | 結果 | 確認範囲 |
| --- | --- | --- |
| Binance | TIMEOUT | この実行環境から5秒内に応答を取得できず |
| Coinbase | 成功 | HTTP/API応答・JSON解析、CB-AFTER受領 |
| OKX | 成功 | HTTP/API応答・JSON解析 |
| Bybit | HTTP 403 | この実行環境で拒否。理由は断定していない |
| Kraken | 成功 | HTTP/API応答・JSON解析 |

[実接続確認の記録](validation/live-connectivity-probe.json)

この確認は**5社同時の15分・1時間全量取得を証明するものではありません**。正規化・集計・異常系は公式形式に沿った固定データで自動検証しました。BybitのWebSocket実接続、Redis実保存、長時間稼働、配置先からのアクセスは未検証です。403を回避するための別ホストや別経路への切替は行っていません。

## 6. Bybitと本運用の条件

Bybitの現物REST APIは最新最大60件で、期間指定や過去へのページングはありません。完全な窓の集計用に、公開WebSocketを受け続ける `scripts/collect-bybit-spot.mjs` を実装しました。

- Node.js 22.4以上の専用常駐プロセスで1つ実行する。
- 既存Redis RESTの接続設定を利用し、rankと同じ保存先へ8秒ごとに集計を保存する。
- 保存TTLは90秒、分析上の鮮度判定は45秒。
- 15分・1時間は、それぞれ必要な連続履歴がそろってから完全になる。
- 起動した分の途中、切断、時刻欠損、不正データ、5秒を超えた新規約定遅延は不完全扱い。
- pongだけ届く場合は、新しい分を完全な出来高0にしない。約定イベントの時刻が対象分の終端まで進む必要がある。
- プロセス再起動後は履歴を再蓄積する。既存Redisの集計だけで欠損のない継続状態を復元した扱いにしない。

ほかの4社はREST履歴を取得します。既定の収集予算は全体20秒、各社最大100ページです。取引が活発な時間帯に取り切れなければ部分取得として返します。設定と完全性の詳細は[利用仕様](btc-spot-flow.md)を参照してください。

## 7. 再現方法

Node.js 22系でリポジトリのルートから実行します。追加のnpm packageインストールは不要です。

```bash
npm test
npm run spot:check -- --probe
npm run spot:check
```

Bybit継続履歴は、Redis RESTのURL・tokenを実行環境に設定してから、専用の常駐環境で次を実行します。

```bash
npm run spot:bybit
```

差分は基準コミットに対する `git diff HEAD` 形式で提供します。既存作業と衝突しない作業ブランチで `git apply --check btc-spot-analysis.patch` を先に実行してから適用できます。ZIPには元リポジトリの実行に必要なファイル、新規実装、回帰テスト、利用仕様、検証記録を含めています。

公式仕様の出典一覧は[利用仕様の「公式資料」](btc-spot-flow.md#10-公式資料)にまとめています。
