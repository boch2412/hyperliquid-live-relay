# BTC現物フロー分析：使い方と判定の読み方

## 最初に見るポイント

追加した入口は **`GET /api/rank?mode=spot`** です。Binance、Coinbase、OKX、Bybit、KrakenのBTC現物約定を、同じ15分・1時間の期間で比較します。

- 買い・売りの数量と金額、その差額、出来高、1分刻みのCVD、取引所間の方向一致を返します。
- `analysisOnly: true`、`appliedToTrading: false` の観測用機能です。既存のランキング・候補選定・売買ゲート・閾値には接続しません。
- 期間全体を取得できた値だけを正式な比較に使います。欠損時は `null` / `UNKNOWN` にし、取得できた一部分は `observed` に残します。
- **Bybitの完全な15分・1時間集計には常時稼働する収集プロセスが必要です。** 公開RESTの現物約定は直近最大60件のため、その取得だけでは期間全体を保証できません。[Bybit公式REST仕様](https://bybit-exchange.github.io/docs/v5/market/recent-trade)

HTTP 200や `ok: true` は「分析レポートを生成できた」という意味です。5取引所すべての取得成功は、`comparison.m15` / `comparison.h1` の `availableExchanges` と `status` で確認します。この文書は実装仕様と実行手順であり、本番デプロイや実データの5取引所同時完全取得を証明するものではありません。

## 1. 呼び出し方

変更したコードを配置した環境で、次のURLにGETします。スマートフォンでもブラウザーからJSONを確認できます。

```text
https://<配置先のドメイン>/api/rank?mode=spot
```

コマンドからの例です。ドメイン部分は実際の配置先に置き換えます。

```bash
curl --fail-with-body 'https://YOUR_DEPLOYMENT/api/rank?mode=spot'
```

既存の通常モードや `mode=universe` は従来の経路を使用します。現物分析は `mode=spot` を指定したときにだけ実行されます。

## 2. 対象市場と取得方法

| 取引所 | 現物ペア | 主な取得API | 1ページの上限・履歴の扱い |
| --- | --- | --- | --- |
| Binance | BTCUSDT | `/api/v3/aggTrades` | 1,000件。開始・終了時刻で初回取得し、以後はaggregate trade IDで前進 |
| Coinbase Exchange | BTC-USD | `/products/BTC-USD/trades` | 1,000件。レスポンスの `CB-AFTER` を使って過去へページング |
| OKX | BTC-USDT | `/api/v5/market/history-trades` | 100件。`type=1` と約定IDの `after` で過去へページング |
| Bybit | BTCUSDT | WebSocket `publicTrade.BTCUSDT` | 常時収集した1分バケットを使用。履歴がなければRESTの直近最大60件を部分観測として取得 |
| Kraken | XBTUSD | `/0/public/Trades` | 1,000件。開始時刻の `since` と返却された `last` カーソルで前進 |

出典は末尾の公式資料一覧です。全5社の公開市場データを利用するため、取引所の口座APIキーや注文権限は不要です。Bybitの継続履歴の受け渡しには、別途Redis RESTの接続設定を使います。

買い・売りは全社で **taker側** に統一します。Binanceは `m=false` が買い、`m=true` が売りです。Coinbaseの `side` はmaker側なので、`sell` をtaker買い、`buy` をtaker売りへ反転します。OKX・Bybit・Krakenも各APIの約定方向を共通の `buy` / `sell` に正規化します。

Binanceのデータは集約約定です。数量・金額の集計に利用できますが、`tradeCount` は各社APIの重複除去後レコード数であり、全社で同じ粒度の個別注文数を意味しません。

## 3. 時間と指標の定義

### 共通の締め時刻

全取引所に同じ `asOfMs` を使います。

```text
asOfMs = floor((取得開始時刻 - 5秒) / 1分) × 1分
15分窓 = [asOfMs - 15分, asOfMs)
1時間窓 = [asOfMs - 60分, asOfMs)
```

確定したUTCの分単位を対象にし、開始時刻を含め、終了時刻を含めません。処理中に時計が進んでも、取引所ごとに異なる期間へずれることはありません。5秒の余裕を設けていますが、配信元の遅延を完全に解消する保証ではありません。

たとえば日本時間10:05:03に取得を開始した場合、締め時刻は10:04:00です。10:05:08に開始した場合は10:05:00です。JSONの時刻はUnix epochのミリ秒で返します。

### 計算式

| 項目 | フィールド | 定義・単位 |
| --- | --- | --- |
| 買い数量 / 売り数量 | `buyBase` / `sellBase` | taker買い / taker売りのBTC数量 |
| 買い金額 / 売り金額 | `buyQuote` / `sellQuote` | 各約定の価格×BTC数量。取引所ペアのUSDまたはUSDT |
| 出来高 | `volumeBase` / `volumeQuote` | 買い＋売り。1約定を1回だけ計上 |
| 買い売り差 | `deltaBase` / `deltaQuote` | 買い−売り。正は買い優勢、負は売り優勢 |
| CVD | `cvd.base` / `cvd.quote` | その窓の開始時刻を0として累積した差 |
| CVDの推移 | `cvd.series` | 1分ごとの出来高・差・累積差。15分窓は15点、1時間窓は60点 |
| 方向 | `direction` | BTC数量差の符号による `BUY` / `SELL` / `FLAT`。不完全な窓は `UNKNOWN` |

CVDの原点は毎回の窓の開始に置きます。長期の連続CVDではありません。窓の最終CVDは同じ窓の買い売り差と一致するため、両者を足して資金量を計算しません。ゼロ判定には浮動小数点の誤差許容だけを使い、売買シグナル用の閾値は追加していません。

**USDとUSDTの金額は別々に集計します。** `quoteTotals.USD` と `quoteTotals.USDT` を返し、暗黙に1USDT=1USDとはしません。共通のBTC数量は `baseTotals` に合計できます。

買い売り差は約定を積極的に成立させた側の偏りです。取引所への純入金額、ETFフロー、投資家全体の保有増減を表すものではありません。

## 4. JSONの主要項目

### レポート全体

| パス | 内容 |
| --- | --- |
| `schemaVersion` | このレスポンスの形式。現在は `1` |
| `asset` / `marketType` | `BTC` / `SPOT` |
| `analysisOnly` / `appliedToTrading` | `true` / `false` |
| `asOfMs` | 全取引所に共通する締め時刻 |
| `generatedAtMs` | レポート生成時刻 |
| `servedAtMs` / `cacheAgeMs` | HTTP応答時刻 / レポート生成からの経過ミリ秒 |
| `collectionDurationMs` | 収集開始からレポート生成までの所要時間 |
| `status` | 全体の `COMPLETE` / `PARTIAL` / `UNAVAILABLE` |
| `methodology` | 時間境界、CVDの原点、単位、取得予算などの定義 |
| `exchanges` | 取引所別の配列 |
| `comparison.m15` / `comparison.h1` | 15分 / 1時間の取引所間比較 |

各取引所には `exchange`、`market`、`quoteCurrency`、`source`、`pages`、取得時刻、重複・不正レコード数、`reasonCodes`、`error` が入ります。窓別の値は `windows.m15` と `windows.h1` にあります。

### 窓の完全性

| フィールド | 読み方 |
| --- | --- |
| `status: COMPLETE` / `complete: true` | その時間窓の取得範囲を確認できた。正式な数値とCVDを返す |
| `status: PARTIAL` | 取得できた観測はあるが、時間窓を完全には確認できない |
| `status: UNAVAILABLE` | 利用できる観測がない |
| `coverageRatio` | 時間範囲として確認できた割合。市場全体の出来高シェアや取得件数比率ではない |
| `observed` | 実際に受け取った部分の集計。欠損部分を推計・水増ししない |
| `reasonCodes` | 不完全・欠損の理由 |

不完全な窓では、正式な `buyBase`、`sellBase`、`volumeBase`、`deltaBase`、金額指標、`tradeCount` が `null`、`cvd` が `null`、`direction` が `UNKNOWN` になります。部分観測が正でも負でも、正式な比較には加えません。

**0とnullは別です。** `COMPLETE` の出来高0は、完全に確認した期間に約定がなかったことを表します。欠損で取得できなかった数量は0に置換しません。`observed` の0も、期間全体の出来高0の証明にはなりません。

### 方向一致の比較

| フィールド | 内容 |
| --- | --- |
| `availableExchanges` / `totalExchanges` | 完全な窓を持つ社数 / 対象5社 |
| `includedExchanges` / `excludedExchanges` | 比較に含めた / 除外した取引所 |
| `counts` | `BUY` / `SELL` / `FLAT` / `UNKNOWN` の社数 |
| `dominantDirection` | 最多方向。同数なら `MIXED`、有効社なしなら `UNKNOWN` |
| `agreementRatio` | 最多方向の社数÷有効社数。分母は常に5ではない |
| `unanimousAvailable` | 有効な取引所の方向が全部一致したか |
| `allFiveAligned` | 5社すべてが買い、またはすべてが売りならtrue。1社でも欠損ならnull |
| `baseTotals` / `aggregateCvdBase` | 完全な取引所だけのBTC数量合計 / 窓内CVD合計 |
| `quoteTotals` | 完全な取引所だけをUSD・USDT別に合計 |

たとえば「3社取得でき、3社とも買い」の説明用ケースでは、`agreementRatio=1`、`unanimousAvailable=true` でも、`availableExchanges=3`、`allFiveAligned=null` です。これを「5社一致」と表示しないでください。5社すべてが `FLAT` の場合も、買い・売りの一致を表す `allFiveAligned` はfalseです。

## 5. 既存の `external_market_filter` との関係

既存の売買判定で使う `external_market_filter` の基準は変更しません。従来のゲートを通過させる材料として現物データを自動適用する処理はありません。

`mode=spot` のレポート内では、観測できる完全な窓が1つ以上ある場合に `external_market_filter.status="OBSERVED"`、なければ `"UNKNOWN"` を返します。同時に以下を明示します。

```json
{
  "appliedToTrading": false,
  "legacyGateStatus": "UNKNOWN",
  "reason": "observation_only_existing_trading_criteria_unchanged"
}
```

`OBSERVED` は「現物観測がある」という表示であり、既存ゲートのPASSや買い推奨を意味しません。

## 6. 429対策と収集予算

`rank.js` の既存schedulerを現物RESTにも注入し、同一プロセス内でAPI最大2並列・開始間隔200msを共有します。既存のDEX探索2並列・深掘り3並列も変更しません。

| 設定 | 動作 |
| --- | --- |
| HTTP/API rate-limit | 指数バックオフで最大4回再試行。初回を含め最大5回 |
| 待機 | `Retry-After`、Bybitのreset時刻、Krakenのthrottle時刻とバックオフを比較し、長い方を尊重 |
| HTTP200の制限エラー | OKX `50011/50040`、Bybit `10006`、Kraken rate-limitを検出 |
| Kraken | 同一ホストの開始間隔を追加で1秒以上に制限 |
| HTTP418/403 | 自動再試行なし。Bybit403はそのホストを最低10分cooldown |
| キャッシュ | 既存の8秒キャッシュと進行中リクエストの共有を利用 |
| タイムアウト | rank経由は既存の `RANK_API_TIMEOUT_MS` を使用、未設定時15秒。独立transportは標準8秒 |
| deadline | キュー待機、fetch、本文読込を制限。期限後にキューが動いても新たなfetchをしない |

現物収集の予算は次の環境変数で調整できます。

| 環境変数 | 既定値 | 許容範囲 | 対象 |
| --- | --- | --- | --- |
| `BTC_SPOT_BUDGET_MS` | `20000` | 100〜120000ms | 5社をまとめた1回のレポート収集 |
| `BTC_SPOT_MAX_PAGES` | `100` | 1〜300 | 取引所ごとのREST最大ページ数 |

予算やページ数に達した場合、完了扱いにはせず、取得範囲に応じて `PARTIAL` / `UNAVAILABLE` を返します。出来高が大きい時間帯は、既定予算内で1時間分を取り切れない場合があります。設定を増やしても完全取得は保証されず、配置先のHTTP実行時間上限も別途必要です。

キャッシュ・同時実行制御・cooldownは各実行プロセス内の状態です。複数のサーバーレスinstanceを横断する分散IP制限ではありません。部分レポートも8秒間再利用されるため、障害からの回復が表示されるまで短い遅れが生じます。

## 7. Bybitの継続収集

### Vercelでの配置

このリリースには `vercel.json` の `bybit-spot` Daemon設定を含めています。既存の本番と同じiad1に1インスタンス、最小メモリー1GiBで配置し、既存Redisの本番環境変数を利用します。Daemonはproductionのみで稼働します。常駐リソースはVercelの従量課金対象です。

独立したDockerビルドコンテキストは `workers/bybit` です。Bybitバッファー・transport・収集コードの正本をこのディレクトリに置き、従来の `lib/`・`scripts/` のimportとコマンドはwrapperで維持します。詳細は [リリース検証](btc-spot-release-2026-12-05.md) を参照してください。

### 稼働するプロセス

`scripts/collect-bybit-spot.mjs` を **Node.js 22.4以上の常時稼働プロセスとして1つ** 実行します。Vercelのリクエスト処理の中では起動しません。公開Spot WebSocket `wss://stream.bybit.com/v5/public/spot` を使い、`publicTrade.BTCUSDT` を購読します。

```bash
npm run spot:bybit
```

直接起動する場合は次のコマンドです。

```bash
node scripts/collect-bybit-spot.mjs
```

同じ保存キーへ複数workerが書き込むと、後の書込みで履歴が入れ替わります。この実装では1つのworkerを前提とします。

### 保存先の設定

workerと `rank.js` の実行環境に、**同じRedis REST保存先**のURLとtokenを設定します。既存の次の環境変数ペアを、この優先順で利用できます。

| 優先順 | URL | Token |
| --- | --- | --- |
| 1 | `STORAGE_REDIS_REST_URL` | `STORAGE_REDIS_REST_TOKEN` |
| 2 | `UPSTASH_REDIS_REST_URL` | `UPSTASH_REDIS_REST_TOKEN` |
| 3 | `KV_REST_API_URL` | `KV_REST_API_TOKEN` |
| 4 | `STORAGE_KV_REST_API_URL` | `STORAGE_KV_REST_API_TOKEN` |
| 5 | `REDIS_REST_URL` | `REDIS_REST_TOKEN` |
| 6 | `STORAGE_URL` | `STORAGE_TOKEN` |
| 7 | `STORAGE_REST_API_URL` | `STORAGE_REST_API_TOKEN` |
| 8 | `STORAGE_UPSTASH_REDIS_REST_URL` | `STORAGE_UPSTASH_REDIS_REST_TOKEN` |

最初に見つかったペアを使います。一方だけ設定されている場合やHTTPSでないURLは設定不正として扱います。tokenは実行環境の秘密設定に置き、コードや公開JSONに含めません。workerにはスナップショットの書込み権限、rankには読込み権限が必要です。

保存キーは `hl:btc-spot:bybit:v1` です。1分バケット60本を含むスナップショットを **8秒ごと**に書き、**TTLは90秒**です。45秒を超えて古いスナップショット、または切断状態のスナップショットは、比較に使いません。TTLが残っていることと、分析上新鮮であることは別です。

### 開始直後・切断・再起動

接続成功だけでは収集済みとは扱わず、購読成功の応答から連続観測を開始します。取引データまたはpongの受信で健全性を更新し、1分全体を観測できたバケットだけを完全とします。ローカル時計が進んだだけで、未受信の時間を出来高0として埋めません。

さらに、約定イベントの時刻が各分の終端に達したことを必要条件にします。pongだけ届き、約定の配信が遅れている状態では、新しい分を完全な出来高0にしません。新規の約定がイベント時刻から5秒を超えて遅れて届いた場合、その分は `LATE_TRADE` として不完全にし、取得量だけを観測値として保持します。

起動直後はwarmupが必要です。15分窓には15本、1時間窓には60本の連続した完全な分が必要で、起動した分の途中・5秒の締め余裕・8秒の公開間隔により、単純な15分/60分より少し長くかかります。

切断、45秒超の無通信、不正な約定、同一IDの内容矛盾、バッファー上限到達などが起きた分は不完全にします。切断は指数バックオフで再接続しますが、Bybit RESTの直近60件で失われた1時間を復元したことにはしません。問題の分が対象窓から外れ、必要な完全な分がそろうまで、その窓は比較対象から外れます。

バッファーはメモリー上に保持し、既定で約70分、重複排除IDは最大500,000件です。Redisには集計スナップショットを保存します。**プロセス再起動時に旧履歴を取り込んで継続する設計ではないため、再起動後は再びwarmupが必要です。**

保存先未設定・履歴なし・読込み失敗時は、Bybit RESTの直近約定を部分観測として試します。保存済みの履歴が古い、切断済み、時間窓が遅れている場合も、その不完全性を保持して返します。

WebSocketの完全性は、購読確認・受信継続・検知した欠損を根拠にしています。取引所の全履歴との独立照合によって、配信元の未通知の欠落まで保証するものではありません。

## 8. 欠損時の確認箇所

| 主な理由コード | 意味・確認する対象 |
| --- | --- |
| `DEADLINE_EXCEEDED` / `PAGE_LIMIT` | 取得予算またはページ上限に到達。窓別のcoverageを確認 |
| `RATE_LIMITED` / `HTTP_ERROR` / `TIMEOUT` / `NETWORK_ERROR` | rate-limit、HTTP応答、通信・本文読込の失敗 |
| `INVALID_JSON` / `INVALID_SCHEMA` / `INVALID_TRADES` | 想定外のレスポンス形式、方向・価格・数量・時刻などの不正 |
| `MISSING_CURSOR` / `INVALID_CURSOR` / `CURSOR_STALLED` | 過去・次ページへ安全に進めない |
| `INVALID_RANGE` | 指定した時間範囲より古い約定だけが返り、対象期間の完了を確認できない |
| `NUMERIC_OVERFLOW` / `LATE_TRADE` | 集計数値の上限超過、または5秒を超える新規約定の配信遅延 |
| `RECENT_TRADES_ONLY` / `CONTINUOUS_COLLECTOR_REQUIRED` | Bybit RESTだけでは期間全体を確認できない |
| `COLLECTOR_STORAGE_UNAVAILABLE` / `INVALID_STORED_SNAPSHOT` | Bybit履歴の読込みまたは保存形式に問題 |
| `STALE_OR_MISSING_RESPONSE` / `STALE_OR_DISCONNECTED_COLLECTOR` | 応答や収集プロセスが古い・欠落・切断 |
| `COLLECTOR_WINDOW_BEHIND` / `MISSING_COVERAGE` | 共通の締め時刻まで履歴がそろっていない |

取引所単体の失敗で他社の取得結果を捨てません。レポートを構成できない内部エラーだけはHTTP 500、`SPOT_ANALYTICS_UNAVAILABLE` を返します。

## 9. 検証と実装ファイル

リポジトリのルートで回帰テストを実行します。

```bash
npm test
```

読み取りだけの実API確認は次のコマンドです。接続確認は1社1レコードを要求し、15分・1時間の完全取得を証明するものではありません。

```bash
npm run spot:check -- --probe
npm run spot:check
```

主な対象は、5社の方向正規化、時刻境界、ページ重複、カーソル異常、部分取得・全件取得失敗、0とnull、CVDと通貨別合計、方向一致の分母、429とdeadline、Bybitのwarmup・切断・保存障害、および既存売買判定の非変更です。具体的な実行件数・結果は別途の検証記録を参照してください。mockによる回帰検証と、実APIへの接続確認は区別します。

| ファイル | 役割 |
| --- | --- |
| `api/rank.js` | `mode=spot` の入口、既存scheduler・8秒キャッシュとの接続 |
| `lib/spot-flow.js` | 正規化、履歴取得、窓集計、CVD、取引所比較 |
| `lib/spot-transport.js` | 429制御、timeout・deadline、共通HTTP取得 |
| `lib/bybit-spot.js` | WebSocketバッファー、分単位coverage、Redisスナップショット入出力 |
| `scripts/collect-bybit-spot.mjs` | 常時稼働するBybit収集worker |
| `scripts/check-btc-spot.mjs` | 公開APIへの接続確認と現物分析の実行 |

対象は各社で選択したBTCペアです。他のUSD・USDC・法定通貨ペア、先物建玉、清算、注文板、ETFはこの集計に含みません。数値はJavaScriptの倍精度浮動小数点による分析用で、会計用の厳密な固定小数点計算ではありません。

## 10. 公式資料

仕様確認日：2026年12月5日。APIの数値上限やレスポンス形式は、変更時にこれらの一次資料と照合してください。

| 資料 | URL | この実装で確認した事項 |
| --- | --- | --- |
| Binance Spot Market | [公式API](https://developers.binance.com/en/docs/catalog/core-trading-spot-trading/api/rest-api/market) | aggregate trades、ID・時刻、makerフラグ、最大1,000件 |
| Binance REST General | [公式仕様](https://developers.binance.com/en/docs/products/spot/rest-api) | 時刻単位、429/418、Retry-After |
| Coinbase Product Trades | [公式API](https://docs.cdp.coinbase.com/api-reference/exchange-api/rest-api/products/get-product-trades) | `side` がmaker側であること、約定フィールド |
| Coinbase Pagination | [公式仕様](https://docs.cdp.coinbase.com/exchange/rest-api/pagination) | CB-AFTER、過去方向、最大1,000件 |
| Coinbase Rate Limits | [公式仕様](https://docs.cdp.coinbase.com/exchange/rest-api/rate-limits) | 公開APIのIP制限と429 |
| OKX Market History Trades | [公式API](https://www.okx.com/docs-v5/en/#rest-api-market-data-get-trades-history) | history-trades、IDページング、約定方向 |
| Bybit Recent Public Trades | [公式API](https://bybit-exchange.github.io/docs/v5/market/recent-trade) | Spotの最大60件、taker側方向 |
| Bybit Public Trade WebSocket | [公式API](https://bybit-exchange.github.io/docs/v5/websocket/public/trade) | `publicTrade`、ID・時刻・数量・方向、1メッセージの複数約定 |
| Bybit WebSocket Connect | [公式仕様](https://bybit-exchange.github.io/docs/v5/ws/connect) | Spot接続先、subscribe、heartbeat |
| Bybit Rate Limits | [公式仕様](https://bybit-exchange.github.io/docs/v5/rate-limit) | 10006、resetヘッダー、403時の待機 |
| Kraken Recent Trades | [公式API](https://docs.kraken.com/api-reference/market-data/get-recent-trades) | XBTUSD、`since` / `last`、約定配列 |
| Node.js WebSocket | [公式仕様](https://nodejs.org/api/globals.html#class-websocket) | Node.js 22.4以降の安定した標準WebSocket |
