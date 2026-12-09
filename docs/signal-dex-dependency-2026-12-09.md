# DEX明示時のネイティブ市場メタデータ依存を解消

検証日：2026年12月9日（JST）

基準コミット：`be2d78b3e65cccc53c47d9315675e6ad6ca31cba`

検証環境：Node.js **v22.23.5**（本番の `package.json` 指定は `22.x`）

## 結果

`api/signal.js` の `resolveMarket()` を修正し、`xyz:BTC` などDEXを明示した
リクエストでは、使用しないネイティブ市場の `metaAndAssetCtxs` を取得しない。
ネイティブ市場だけが503・429・通信断・タイムアウトになっても、指定DEXの
メタデータと市場データが正常なら、そのDEXの応答を返せる。

既存361件に新規15件（親テスト1件・子ケース14件）を追加し、
**全376件成功、失敗・キャンセル・スキップ0件**。回帰テストは公開ハンドラーへ
リクエストを渡し、上流HTTPを模擬して、応答・送信先・呼び出し回数を検証した。

## 実装差分

- `api/signal.js`：ネイティブメタデータ取得・照合・返却を
  `requestedDex === null` の内側へ移動。DEXループの添字はローカルな `const i` に変更。
- `tests/system-efficiency.test.mjs`：既存のDEX指定キャッシュテスト2箇所で、
  ネイティブメタデータの期待呼び出し数を1から0へ変更。他の期待値は維持。
- `tests/signal-market-dependency.test.mjs`：API回数、障害分離、キャッシュ境界等の回帰テストを追加。

変更後のネイティブ検索部分：

```js
const requestedDex = coin.includes(":")
  ? coin.split(":")[0].toLowerCase()
  : null;
if (requestedDex === null) {
  // Explicit DEX requests do not use native metadata and must not depend
  // on its availability, retries, or timeout before searching their venue.
  const native = parseMetaCtx(
    (await postMarketInfo({ type: "metaAndAssetCtxs" })).data
  );
  const i = native.universe.findIndex((u) => sameCoin(u?.name, coin));

  if (i >= 0) {
    return {
      dex: "",
      universeIndex: i,
      ctxs: native.ctxs,
      assetName: native.universe[i]?.name,
      bookCoin: baseName(native.universe[i]?.name),
    };
  }
}
```

この後の `perpDexs` 取得、指定DEXへの絞り込み、プレフィックスを含む完全一致検査は
従来どおり。実行コードの変更は `resolveMarket()` の中だけで、API制御・キャッシュ実装・
EMA/セットアップ計算・売買条件・先物休止ゲートには変更を加えていない。

## API呼び出し回数

以下はキャッシュが空で、指定DEXと銘柄が存在し、429再試行がない場合のHTTPリクエスト数。
料金・IP全体のAPI消費量・本番の応答時間を実測した値ではない。

| 取得内容 | 変更前 | 変更後 |
| --- | ---: | ---: |
| ネイティブ市場メタデータ | 1 | **0** |
| DEX一覧 `perpDexs` | 1 | 1 |
| 指定DEXのメタデータ | 1 | 1 |
| 板 `l2Book` | 1 | 1 |
| 従来の1分足ローリング集計 | 1 | 1 |
| 確定4h・1h・15m・5m足 | 4 | 4 |
| **合計** | **9** | **8** |

市場特定用のメタデータ取得は3回から2回。正常なメタデータと確定足がキャッシュ内に
あり、足の境界をまたがない同一銘柄の再取得は、従来どおり板と1分足の**2回**。
DEX未指定でネイティブ市場に見つかる場合の**7回**、ネイティブ市場になく最初の
探索DEXに見つかる場合の**9回**も維持した。

## 検証結果

| 検証 | 結果 | 記録 |
| --- | --- | --- |
| 基準コミットの既存テスト | 361/361成功、約22.33秒 | [基準ログ](validation/signal-dex-baseline-node22-2026-12-09.tap) |
| 新規テストを旧コードへ適用 | 子14ケース中11ケースが期待どおり失敗、3ケース成功 | [問題再現ログ](validation/signal-dex-regression-before-node22-2026-12-09.tap) |
| 新規テストを修正後へ適用 | 親を含む15/15成功、約26.42秒 | [修正後ログ](validation/signal-dex-regression-after-node22-2026-12-09.tap) |
| 修正後の全テスト | **376/376成功、約26.78秒** | [全件ログ](validation/signal-dex-tests-node22-2026-12-09.tap) |
| 変更したJS/MJSのNode 22構文確認 | 成功 | `node --check` |
| 差分の空白・パッチ整合性 | 成功 | `git diff --check` |
| 独立レビュー | 修正を止める不具合の指摘なし | 実装・テストの読み合わせ |

保存したTAPログは行末の空白のみ除去している。

Node標準テストランナーの合計は親テストを含む。問題再現ログでは、失敗した子11ケースに
親1件が加わり、集計上は15件中12件失敗・3件成功となる。旧コードの既存361件が
失敗したという意味ではない。

実行コマンド：

```sh
node --test --test-reporter=tap tests/signal-market-dependency.test.mjs
node --test --test-reporter=tap tests/*.test.mjs
node --check api/signal.js
node --check tests/signal-market-dependency.test.mjs
node --check tests/system-efficiency.test.mjs
git diff --check
```

## 追加した14ケース

| ケース | 確認事項 |
| --- | --- |
| 初回DEX指定 | 大小文字・空白を正規化し、メタデータ2回・全8回。板・EMA・セットアップの銘柄が指定DEXと一致 |
| ネイティブ503 | ネイティブ要求の失敗を先に確認後、DEX指定が成功。ネイティブへの追加呼び出し0回 |
| ネイティブ429 | ネイティブ要求は初回＋4回再試行で失敗。DEX指定はネイティブを取得せず成功 |
| ネイティブ通信断 | ネイティブ要求の通信エラーがDEX指定を妨げない |
| ネイティブタイムアウト | ネイティブ要求のタイムアウトがDEX指定を妨げない |
| 指定DEXの503と回復 | `live:false`、別市場への代替なし、板・足の取得なし。失敗を成功キャッシュに入れず次回回復 |
| 指定DEXの429と回復 | 初回＋4回再試行、開始間隔200msを維持。別市場に代替せず、次回は再取得して回復 |
| DEX未指定のネイティブ優先 | メタデータ1回・全7回。DEX一覧は取得しない |
| DEX未指定の探索 | ネイティブにない場合の探索順とプレフィックスなしメタデータの扱いを維持 |
| 同時取得・再取得 | メタデータと確定足の取得を共有。最大2並列・開始間隔200msを維持 |
| 8秒キャッシュの境界 | 7,999msでは再利用し、8,000msでは再取得 |
| 同名銘柄のキャッシュ分離 | ネイティブBTC、xyz:BTC、flx:BTCの価格・確定足を混同しない |
| 一覧にないDEX | DEX一覧1回のみで未解決。ネイティブや他DEXを取得しない |
| DEX一覧の503 | 既存の500エラー応答を維持し、ネイティブは取得しない |

既存の銘柄誤認防止テスト、429・指数バックオフ・EMAの欠損処理、セットアップの観測専用運用、
売買条件および先物休止ゲートの回帰テストも全件成功した。

## 維持する障害時の動作

- 指定DEXのメタデータを取得できない、銘柄がない、プレフィックスが矛盾する場合は
  未解決のままにし、同名のネイティブ市場・他DEXへ置き換えない。
- `perpDexs` の取得依存は維持する。その取得失敗を成功扱いにしたり、一覧確認を省略したりしない。
- DEX未指定でネイティブ市場の取得に失敗した場合の500応答は維持する。
- EMAの必要データが欠けた場合のUNKNOWN、既存の売買基準、先物休止方針を維持する。
- ネイティブとDEXは既存のAPIキューを共有する。別リクエストとの待ち行列まで独立化した変更ではない。

本記録の障害注入とAPI回数は合成データによる回帰検証であり、本番サービスに故意の障害は発生させていない。
