# 4時間足EMA20・50を基準とする分析

対象は2026年12月5日確認の `main`、コミット
`f3594b6aebeb4fe00263bddd35ecd268c39acbc8`。
11月6日の「4時間足EMA20・50を基準に1時間・15分・5分の流れを見る」分析用データを追加する。

### 追加開発：押し目・戻り・リテストと出来高拡大

`653e52df41486a6319a9bf7390aa49dd7f5af3e4` を基点に、同じ取得済み確定足を再利用する
検証用の [`setupAnalysis`](setup-analysis.md) を追加した。
下表の売買条件は引き続き `UNKNOWN` のまま、新しい未承認の閾値による観測結果を
`shortTerm.setupEvidence` として別に返す。4時間足EMAの既存計算・売買の点数・A級判定は変更しない。
新機能の基準案、APIフィールド、欠損とダマシの扱いはリンク先を参照。

## 取得と確定足の扱い

`api/signal.js` は既存の62分間の1分足取得を維持し、別途Hyperliquid公式
`candleSnapshot` のネイティブ時間足を取得する。

| 時間足 | 取得する確定足 | 期間 |
| --- | ---: | --- |
| 4h | 250本 | 41日16時間 |
| 1h | 250本 | 10日10時間 |
| 15m | 250本 | 2日14時間30分 |
| 5m | 250本 | 20時間50分 |

全時間足の基準時刻 `asOf` はリクエスト受信時刻で共通。時間足の長さを `duration` とすると、
`boundary = floor(asOf / duration) * duration`、取得開始は `boundary - 250 * duration`、
取得終了は `boundary - 1`（ミリ秒、終端を含む）。時刻はUnixミリ秒で扱う。
形成中の足、未来の足、固定した計算窓より古い足はEMA計算に含めない。

以下をすべて満たした時間足だけを `READY` / `confirmed: true` とする。

- 銘柄 `s` と時間足 `i` が一致する。HIP-3はDEX接頭辞を含む。
- 始値時刻 `t` が時間足境界に一致し、終値時刻 `T` が `t + duration - 1` と一致する。
- OHLCは正の有限値で、高値・安値と始値・終値に矛盾がない。
- 対象窓の250本が連続し、直近の確定足まで存在する。
- 同じ時刻の重複データは同じOHLCである。同一重複は1本にまとめ、矛盾する重複は無効とする。

不足、途中の欠落、最終足の遅延、不正な値、取得失敗は `UNKNOWN`。
該当時間足のEMA・傾き・乖離率を `null` にし、`reason` / `reasons` を返す。
1つの時間足が取得できなくても、他の時間足と既存の集計は返す。
250本未満の新規銘柄や、休場に伴い足の欠落がある銘柄も確認済みとは扱わない。

## 計算仕様

各時間足は250本の確定終値を使用する。

- EMA20の初期値は最初の20本の終値の単純平均。
- EMA50の初期値は最初の50本の終値の単純平均。
- 以後は `EMA = previousEMA + 2 / (period + 1) * (close - previousEMA)`。
- `slope20` / `slope50` は直近確定足のEMAから1本前のEMAを引いた価格差。
- `slope20Pct` / `slope50Pct` は `slope / previousEMA * 100`。
- `deviation20Pct` / `deviation50Pct` は `(lastClose - EMA) / EMA * 100`。
- `returnPct` は直近のネイティブ確定足の `(close - open) / open * 100`。

傾きの単位は各時間足の1本分。4時間足の1本と5分足の1本を、同じ時間幅の変化量としては比較しない。
固定250本・SMA初期化のため、さらに長い履歴や形成中足を使うチャートとは値が多少異なる場合がある。

### EMA方向と方向一致

表示するEMA方向を次のように定義する。売買の新しい閾値を追加するものではない。

| `direction` | 条件 |
| --- | --- |
| `LONG` | EMA20 > EMA50、かつ両方の傾きが正 |
| `SHORT` | EMA20 < EMA50、かつ両方の傾きが負 |
| `NEUTRAL` | データはそろっているが、上記のいずれでもない |
| `UNKNOWN` | 必要なデータを確認できない |

`alignment` は4時間足に対する各足の一致、各足の方向、および全体の状態を返す。

| `alignment.status` | 意味 |
| --- | --- |
| `ALIGNED` | 4つすべてが同じLONG、または同じSHORT |
| `CONFLICT` | 完全な4足データの中にLONGとSHORTが混在 |
| `NEUTRAL` | 完全な4足データだが、方向不明瞭な足を含む |
| `UNKNOWN` | 1つ以上の時間足を確認できない |

`confirmedTimeframes` は「4つの時間足のデータがそろうこと」を示す。
4つの方向が一致するかどうかは `alignment` で確認する。

### 4時間足EMAとの距離

`h4Reference` は4時間足EMA20・50、EMAの最終確定時刻、板の参照価格・時刻と、
現在価格から各EMAまでの距離 `(referencePrice - EMA) / EMA * 100` を返す。
値が正ならEMAより上、負ならEMAより下。絶対値が小さい方を `nearestPeriod` とする。

参照価格は既存の板のmid。EMA取得終了時点で板時刻が未来、または10秒より古い場合は、
参照価格・時刻・現在価格との距離を `null` とする。確定足自身の終値からの乖離率は別の情報として残す。
旧 `live` と旧 `timing.freshnessMs` の受信時刻基準の意味は変更していない。

「ビタ付近」の数値幅、ストップの距離、指値の距離は未定義なので新設しない。
`proximityStatus` は `UNKNOWN`、理由は `threshold_not_configured`。
EMAに近いことだけを根拠にリテスト成立とは判定しない。

## APIとスクリーナーへの連携

分析結果の追加先は以下。

| API | 新しいフィールド |
| --- | --- |
| `/api/signal?coin=SUI` | `technicalAnalysis` |
| `/api/intel?coin=SUI` | `live.technicalAnalysis` |
| `/api/rank` の評価済み銘柄 | `marketSnapshot.technicalAnalysis`、`shortTerm.emaEvidence` |

`technicalAnalysis.timeframes` のキーは `4h`、`1h`、`15m`、`5m`。
`shortTerm.emaEvidence.frameStatus` はrankが評価時点で再検証した状態。
キャッシュされた分析が次の確定足境界を越えている場合は、rankで `UNKNOWN` に戻す。
上流の `READY` ラベルだけでは通さず、銘柄、時刻、250本の確認情報、数値の存在と整合性も検証する。

### 既存の売買基準との関係

従来の `momentum.m5/m15/m60`、ローリングリターンによる方向、0.03%の閾値、
スイングの重み・信頼度・候補選出を維持する。EMA方向は追加の分析情報として返す。

既存の7つのデイトレ条件は増減しない。

| 条件 | 今回の扱い |
| --- | --- |
| `m15_m60_direction` | 確定15分足・1時間足のリターンが従来と同じ0.03%以上かつ従来の観測方向と一致すればPASS。完全だが弱い／逆方向ならFAIL、欠損ならUNKNOWN |
| `price_oi_alignment` | 従来の方向一致とOI増減基準を維持 |
| `funding_not_overheated` | 従来の±0.00015の過熱閾値を維持 |
| `orderbook_alignment` | Top5とTop20の両方が従来の方向に一致する条件を維持 |
| `pullback_or_breakout_retest` | UNKNOWNを維持 |
| `volume_expansion` | UNKNOWNを維持 |
| `external_market_filter` | UNKNOWNを維持 |

`h4NonAdverse` は確認済み4時間足EMAの方向が従来の観測方向と一致すればPASS、
逆ならFAIL、横ばい・混在・欠損・観測方向なしならUNKNOWN。

A判定に必要な5/7以上、execution 0.70以上、data quality 0.70以上、必要証拠の完備を維持する。
今回、確定4足とH4条件の実データ確認を接続するが、上表の売買へ未接続の3条件は残るため、
EMAだけで新たなA判定や `daytradeCandidates` への昇格は起こらない。
既存のスイング候補・`tradeAllowed` は別の既存基準のまま。

空白文字列・配列・オブジェクトなどを数値0に変換して、Funding等の短期条件をPASSにすることも防ぐ。
有効な数値・数値文字列に対する売買閾値は変更しない。

## 429対策と実行上の範囲

追加する取得も、既存の `postInfo` → `fetchTextWithRateLimit` を通す。
API最大2並列、開始間隔200ms、429時の最大4回再試行、指数バックオフ、
`Retry-After`、signal側のジッターを維持する。
rankのDEX探索2並列、深掘り3並列、既存8秒キャッシュも変更しない。

ネイティブ確定足にも8秒キャッシュと同一リクエストの共有を追加。
銘柄・時間足ごとに確定足境界を確認し、境界が変われば期限内でも再取得する。
古い境界の応答が遅れて到着しても、新しい境界のキャッシュを上書きしない。
失敗・不完全な足を成功キャッシュへ保存せず、キャッシュは最大256件に制限する。
1分足の旧ローリング集計をこのキャッシュで代替しない。

コールド取得では1銘柄につき4リクエスト増える。既定18銘柄の深掘りでは最大72回の追加取得となる。
Hyperliquid公式のIP単位の重み制限は、単純な200ms間隔とは別の制約であり、
ローソク足の応答本数も重みに加算される。
この変更は分散したVercelインスタンス間で共有する重み制御を新設していない。
本番の連続・全銘柄スキャンの負荷と所要時間は、モック回帰テストの保証範囲に含まれない。
制限やタイムアウトが発生した時間足はUNKNOWNとなる。

## 再現方法

`package.json` の指定どおりNode.js 22で以下を実行する。追加npmパッケージは不要。

```sh
npm test
git diff --check
node --check api/signal.js
node --check api/intel.js
node --check api/rank.js
node --check lib/ema-analysis.js
```

新しいテストは `ema-analysis.test.mjs`（計算・データ検証）、
`ema-integration.test.mjs`（API・キャッシュ・429）、
`rank-ema-evidence.test.mjs`（判定の連携と既存基準）に分けている。
テストは合成データを用いる回帰検証であり、実取引の勝率・収益性検証ではない。

## 仕様の参照元

- [Hyperliquid Info endpoint / Candle snapshot](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint#candle-snapshot)
- [Hyperliquid Rate limits and user limits](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/rate-limits-and-user-limits)
