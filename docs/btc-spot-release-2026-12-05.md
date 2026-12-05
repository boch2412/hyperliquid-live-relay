# BTC現物分析：EMA統合・リリース検証

2026年12月5日（日本時間）の「反映お願いします」に基づくリリースです。

## 統合元

元の現物分析は `f3594b6aebeb4fe00263bddd35ecd268c39acbc8` を基準に開発しました。反映前にmainを再取得し、EMA20/50機能が追加された `6e8dfec6b78a24e5ebcfb64f805a04b3b811835c` の上へ統合しています。

`api/rank.js` のBTC現物用追加2ブロックを除くと、EMA更新後のmainとバイト単位で一致します。`api/signal.js`、`api/intel.js`、`lib/ema-analysis.js`、EMA専用の3テストも変更していません。

売買評価関数・閾値・候補選定は維持しています。`mode=spot` の観測は `analysisOnly: true`、`appliedToTrading: false` です。

回帰テストで固定した既存rankのSHA-256（空行・行末空白のみ正規化）：

```text
9bac5cea17c4dfd98a83688dcb4669e798872255517e61648eb87cc41cb5492d
```

## 検証

EMA統合後、Node.js v22.23.5で既存72件＋現物分析94件の**166件が成功**しました。失敗・スキップ・取消は0件です。

その後、Daemon用の独立パッケージに関する3件を追加し、同じNode.js v22.23.5で**最終169件すべてが成功**しています。既存importとの互換性、workerディレクトリだけでの起動、秘密情報を含めないコンテナー構成を確認しました。実際のDockerイメージビルドはVercel上で確認します。

既存EMA機能はキャッシュ利用時にも判定時刻を再検証します。そのため、現物側の回帰テストでは、その `checkedAt` の更新だけを明示的に検証し、残りの出力すべての一致を確認しています。既存ソースの一致検査は緩めていません。

## 反映先

- GitHub：`boch2412/hyperliquid-live-relay` の `main`
- Vercelチーム：`r26vt5w9p6-1020`（既存Pro）
- Vercelプロジェクト：`hyperliquid-live-relay`
- 新しい取得先：`https://hyperliquid-live-relay.vercel.app/api/rank?mode=spot`
- 既存のproductionリージョン：`iad1`

## Bybit継続収集

Bybitの直近REST約定だけでは1時間を埋められないため、継続収集コードを既存プロジェクト内のVercel Daemon用にパッケージします。既存の `KV_REST_API_URL` / `KV_REST_API_TOKEN` を本番環境から利用し、値をコードへコピーしません。

Daemonは1インスタンス、最小メモリー1GiB、既存と同じiad1を使用します。APIキー・注文権限・取引所の私的データは使いません。常駐メモリーと実際に使用したCPUはVercelの従量課金対象です。8秒間隔の保存は、連続稼働30日で約324,000回のRedis SETに相当します。

起動直後・再起動後・接続断では、実装どおり未完了区間をUNKNOWNとして表示します。稼働しているだけで完全取得とみなさず、本番の応答で収集元・鮮度・欠損理由を確認します。

## 運用時の読み方

`ok: true` はレポートを生成できたことを示します。完全に比較可能な社数は `comparison.m15.availableExchanges` / `comparison.h1.availableExchanges` を確認してください。1社でも不完全なら、`allFiveAligned` はnullです。

取引所側のアクセス拒否・通信失敗・履歴不足は、原因を明示して部分結果を返します。既存の売買判定やEMA出力へ、欠損値を0として流し込む処理はありません。

本番デプロイの確定コミット・VercelのREADY状態・実API応答確認結果は、反映完了時の報告に記載します。詳細な計算定義は [利用仕様](btc-spot-flow.md) を参照してください。
