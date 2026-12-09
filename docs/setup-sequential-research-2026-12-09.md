# EMA価格・出来高の段階的確認：保存済み確定足による研究

**処理完了。方式の優劣・ダマシ率・取り逃し率の性能評価はUNKNOWNです。**

本番の売買条件、EMA判定、429対策、先物休止方針へは接続していません。研究用のコードと再現結果です。

## 対象と評価区分

- 対象：BTC・SUI・SOL・HYPE・NEAR。Hyperliquid無期限先物の保存済み確定足。
- 「9候補」は取引機会9件ではなく、既存の閾値設定9通りです。
- 学習区間：2026/11/20 03:35 JST ～ 2026/12/01 09:35 JST（終端排他）。
- 保留区間：2026/12/01 13:35 JST ～ 2026/12/06 11:05 JST（終端排他、4.896日）。
- 区間境界前の4時間を除外。各区間で状態をリセットし、出来高先行の過去待機窓が未観測ならUNKNOWNとします。
- 元の保留区間はすでに閲覧済みです。時系列を保った探索的再検証であり、新方式の完全未見データによる実証ではありません。
- 判定回数：学習16,200＋保留7,050＝23,250銘柄・時点。
- 重複をまとめた共通価格機会：学習2件、保留1件。

## 現行条件の通過数

次表の通過率は保存期間内の判定頻度です。同じ機会を5分ごとに再判定した回数を含み、独立した取引数や勝率ではありません。欠損はFAILに含めません。

| 条件 | PASS | FAIL | UNKNOWN | 既知判定内の通過率 |
| --- | --- | --- | --- | --- |
| 4時間・1時間・15分・5分の価格データが利用可能 | 23,250 | 0 | 0 | 100.0000% |
| 15分・5分の出来高データが利用可能 | 23,250 | 0 | 0 | 100.0000% |
| 4時間・1時間・15分・5分の方向一致 | 5,031 | 18,219 | 0 | 21.6387% |
| 方向一致＋最近の押し目・戻り・リテスト候補 | 80 | 23,170 | 0 | 0.3441% |
| 価格条件すべて成立 | 2 | 23,248 | 0 | 0.0086% |
| 15分出来高：平均・中央値の双方で1.5倍以上 | 4,567 | 18,683 | 0 | 19.6430% |
| 5分出来高：平均・中央値の双方で1.2倍以上 | 5,943 | 17,307 | 0 | 25.5613% |
| 15分・5分の出来高倍率が両方成立 | 1,927 | 21,323 | 0 | 8.2882% |
| 15分・5分の足形状が同じ方向で成立 | 6,806 | 16,444 | 0 | 29.2731% |
| 出来高倍率＋足形状すべて成立 | 619 | 22,631 | 0 | 2.6624% |
| 時間足方向一致＋出来高条件成立 | 148 | 23,102 | 0 | 0.6366% |
| 価格・出来高が同時成立 | 0 | 23,250 | 0 | 0.0000% |

### 方向一致後の最初の不成立理由

判定コードが最初に返した停止理由です。独立した全原因の網羅的な数え上げではありません。

| 理由 | 判断数 |
| --- | --- |
| no_recent_confirmable_setup | 4,951 |
| confirmation_extended | 44 |
| rejection_not_confirmed | 22 |
| historical_h4_direction_mismatch | 8 |
| awaiting_distinct_confirmation | 3 |
| PASS | 2 |
| post_confirmation_extended | 1 |

## 9設定の原判定を再現

| 閾値設定 | 価格PASS判断数 | 出来高PASS判断数 | 同時PASS判断数 | 独立した価格機会数 |
| --- | --- | --- | --- | --- |
| 現行値 | 2 | 619 | 0 | 1 |
| 接触0.15ATR | 2 | 619 | 0 | 1 |
| 接触0.35ATR | 2 | 619 | 0 | 1 |
| 乖離0.75ATR | 0 | 619 | 0 | 0 |
| 乖離1.25ATR | 7 | 619 | 0 | 3 |
| 15分出来高1.25倍 | 2 | 740 | 0 | 1 |
| 15分出来高1.75倍 | 2 | 509 | 0 | 1 |
| 5分出来高1.0倍 | 2 | 708 | 0 | 1 |
| 5分出来高1.4倍 | 2 | 547 | 0 | 1 |

## 時差の観測

価格条件が初めて成立した共通機会を起点に、出来高全条件の直前・直後を調べています。15分出来高は同じ確定足を重複せず、実際に利用可能になった時刻で記録します。後方の足は診断専用で、シグナル生成には入力しません。

| 銘柄・価格確認時刻 | 成立した設定 | 15分平均倍率 | 5分平均倍率 | 前後60分の出来高全成立 | 前後240分の最寄り全成立 |
| --- | --- | --- | --- | --- | --- |
| SOL 2026/12/01 03:15 JST | 乖離1.25ATR | 0.376 | 0.338 | なし / なし | なし / なし |
| NEAR 2026/12/01 04:30 JST | 現行値、接触0.15ATR、接触0.35ATR、乖離1.25ATR、15分出来高1.25倍、15分出来高1.75倍、5分出来高1.0倍、5分出来高1.4倍 | 0.524 | 0.782 | なし / なし | なし / なし |
| SUI 2026/12/03 12:00 JST | 乖離1.25ATR | 0.138 | 0.462 | なし / なし | -135分 / +140分 |

### SOL：価格確認後60分の経過

価格判定列は現行閾値の結果です。SOL・SUIなど1.25ATR設定だけで価格成立した機会では、起点でも現行判定はFAILになり得ます。

| 経過分 | 15分倍率 平均 / 中央値 | 5分倍率 平均 / 中央値 | 15分 / 5分形状 | 出来高判定 | 現行価格判定 | 最新5分価格の距離ATR |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | 0.376 / 0.409 | 0.338 / 0.399 | PASS / PASS | FAIL: volume_not_expanded | FAIL: confirmation_extended | 1.173 |
| 5 | 0.376 / 0.409 | 0.451 / 0.568 | PASS / FAIL | FAIL: volume_candle_direction_unconfirmed | FAIL: confirmation_extended | 0.800 |
| 10 | 0.376 / 0.409 | 0.389 / 0.562 | PASS / PASS | FAIL: volume_not_expanded | FAIL: confirmation_extended | 1.173 |
| 15 | 0.245 / 0.270 | 0.123 / 0.177 | PASS / PASS | FAIL: volume_not_expanded | FAIL: confirmation_extended | 1.287 |
| 20 | 0.245 / 0.270 | 0.652 / 1.013 | PASS / FAIL | FAIL: volume_candle_direction_unconfirmed | FAIL: confirmation_extended | 1.519 |
| 25 | 0.245 / 0.270 | 0.199 / 0.311 | PASS / PASS | FAIL: volume_not_expanded | FAIL: confirmation_extended | 1.534 |
| 30 | 0.339 / 0.376 | 0.638 / 0.995 | FAIL / FAIL | FAIL: volume_candle_direction_unconfirmed | FAIL: no_recent_confirmable_setup | UNKNOWN |
| 35 | 0.339 / 0.376 | 0.634 / 1.003 | FAIL / FAIL | FAIL: volume_candle_direction_unconfirmed | FAIL: no_recent_confirmable_setup | UNKNOWN |
| 40 | 0.339 / 0.376 | 0.411 / 0.646 | FAIL / FAIL | FAIL: volume_candle_direction_unconfirmed | FAIL: no_recent_confirmable_setup | UNKNOWN |
| 45 | 0.294 / 0.318 | 0.287 / 0.469 | PASS / PASS | FAIL: volume_not_expanded | FAIL: no_recent_confirmable_setup | UNKNOWN |
| 50 | 0.294 / 0.318 | 0.366 / 0.528 | PASS / FAIL | FAIL: volume_candle_direction_unconfirmed | FAIL: no_recent_confirmable_setup | UNKNOWN |
| 55 | 0.294 / 0.318 | 0.945 / 1.300 | PASS / PASS | FAIL: volume_not_expanded | FAIL: no_recent_confirmable_setup | UNKNOWN |
| 60 | 0.408 / 0.436 | 1.205 / 1.632 | FAIL / FAIL | FAIL: volume_candle_direction_unconfirmed | FAIL: no_recent_confirmable_setup | UNKNOWN |

### NEAR：価格確認後60分の経過

価格判定列は現行閾値の結果です。SOL・SUIなど1.25ATR設定だけで価格成立した機会では、起点でも現行判定はFAILになり得ます。

| 経過分 | 15分倍率 平均 / 中央値 | 5分倍率 平均 / 中央値 | 15分 / 5分形状 | 出来高判定 | 現行価格判定 | 最新5分価格の距離ATR |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | 0.524 / 0.784 | 0.782 / 0.954 | PASS / PASS | FAIL: volume_not_expanded | PASS | 0.948 |
| 5 | 0.524 / 0.784 | 1.391 / 1.717 | PASS / FAIL | FAIL: volume_candle_direction_unconfirmed | PASS | 0.956 |
| 10 | 0.524 / 0.784 | 1.951 / 2.469 | PASS / PASS | FAIL: volume_not_expanded | FAIL: post_confirmation_extended | 1.370 |
| 15 | 0.953 / 1.522 | 3.540 / 4.578 | PASS / PASS | FAIL: volume_not_expanded | FAIL: confirmation_extended | 1.628 |
| 20 | 0.953 / 1.522 | 1.677 / 2.348 | PASS / FAIL | FAIL: volume_candle_direction_unconfirmed | FAIL: confirmation_extended | 1.657 |
| 25 | 0.953 / 1.522 | 0.922 / 1.212 | PASS / FAIL | FAIL: volume_candle_direction_unconfirmed | FAIL: confirmation_extended | 1.454 |
| 30 | 0.892 / 1.197 | 1.862 / 2.444 | PASS / PASS | FAIL: volume_not_expanded | FAIL: confirmation_extended | 1.705 |
| 35 | 0.892 / 1.197 | 0.398 / 0.506 | PASS / FAIL | FAIL: volume_candle_direction_unconfirmed | FAIL: confirmation_extended | 1.457 |
| 40 | 0.892 / 1.197 | 1.207 / 1.521 | PASS / PASS | FAIL: volume_not_expanded | FAIL: confirmation_extended | 1.766 |
| 45 | 0.633 / 0.805 | 1.151 / 1.337 | PASS / FAIL | FAIL: volume_candle_direction_unconfirmed | FAIL: no_recent_confirmable_setup | UNKNOWN |
| 50 | 0.633 / 0.805 | 0.914 / 1.005 | PASS / FAIL | FAIL: volume_candle_direction_unconfirmed | FAIL: no_recent_confirmable_setup | UNKNOWN |
| 55 | 0.633 / 0.805 | 0.649 / 0.725 | PASS / FAIL | FAIL: volume_candle_direction_unconfirmed | FAIL: no_recent_confirmable_setup | UNKNOWN |
| 60 | 0.408 / 0.553 | 0.203 / 0.229 | PASS / PASS | FAIL: volume_not_expanded | FAIL: no_recent_confirmable_setup | UNKNOWN |

### SUI：価格確認後60分の経過

価格判定列は現行閾値の結果です。SOL・SUIなど1.25ATR設定だけで価格成立した機会では、起点でも現行判定はFAILになり得ます。

| 経過分 | 15分倍率 平均 / 中央値 | 5分倍率 平均 / 中央値 | 15分 / 5分形状 | 出来高判定 | 現行価格判定 | 最新5分価格の距離ATR |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | 0.138 / 0.160 | 0.462 / 1.541 | PASS / PASS | FAIL: volume_not_expanded | FAIL: confirmation_extended | 1.189 |
| 5 | 0.138 / 0.160 | 2.142 / 7.136 | PASS / FAIL | FAIL: volume_candle_direction_unconfirmed | FAIL: confirmation_extended | 1.026 |
| 10 | 0.138 / 0.160 | 0.151 / 0.545 | PASS / FAIL | FAIL: volume_candle_direction_unconfirmed | FAIL: timeframe_direction_mismatch | UNKNOWN |
| 15 | 0.460 / 0.710 | 0.134 / 0.590 | FAIL / PASS | FAIL: volume_candle_direction_unconfirmed | FAIL: rejection_not_confirmed | 0.933 |
| 20 | 0.460 / 0.710 | 0.179 / 0.596 | FAIL / FAIL | FAIL: volume_candle_direction_unconfirmed | FAIL: rejection_not_confirmed | 0.912 |
| 25 | 0.460 / 0.710 | 0.517 / 1.757 | FAIL / FAIL | FAIL: volume_candle_direction_unconfirmed | FAIL: timeframe_direction_mismatch | UNKNOWN |
| 30 | 0.109 / 0.167 | 0.548 / 1.188 | PASS / PASS | FAIL: volume_not_expanded | FAIL: no_recent_confirmable_setup | UNKNOWN |
| 35 | 0.109 / 0.167 | 1.836 / 3.885 | PASS / FAIL | FAIL: volume_candle_direction_unconfirmed | FAIL: timeframe_direction_mismatch | UNKNOWN |
| 40 | 0.109 / 0.167 | 0.057 / 0.117 | PASS / FAIL | FAIL: volume_candle_direction_unconfirmed | FAIL: timeframe_direction_mismatch | UNKNOWN |
| 45 | 0.150 / 0.226 | 0.410 / 0.844 | FAIL / FAIL | FAIL: volume_candle_direction_unconfirmed | FAIL: timeframe_direction_mismatch | UNKNOWN |
| 50 | 0.150 / 0.226 | 0.707 / 1.442 | FAIL / FAIL | FAIL: volume_candle_direction_unconfirmed | FAIL: timeframe_direction_mismatch | UNKNOWN |
| 55 | 0.150 / 0.226 | 0.075 / 0.150 | FAIL / PASS | FAIL: volume_candle_direction_unconfirmed | FAIL: timeframe_direction_mismatch | UNKNOWN |
| 60 | 0.083 / 0.171 | 0.537 / 0.986 | FAIL / FAIL | FAIL: volume_candle_direction_unconfirmed | FAIL: timeframe_direction_mismatch | UNKNOWN |

## 比較方式

| 方式 | 発火条件 |
| --- | --- |
| 同時確認 | 同じ判定時刻に価格と出来高の両方が成立 |
| 価格→出来高・15分 | 先に価格を確認し、同じ接触の有効性を維持したまま期限内に出来高を確認 |
| 価格→出来高・30分 | 先に価格を確認し、同じ接触の有効性を維持したまま期限内に出来高を確認 |
| 価格→出来高・60分 | 先に価格を確認し、同じ接触の有効性を維持したまま期限内に出来高を確認 |
| 出来高→価格・15分 | 接触後の同方向の出来高を先に確認し、期限内にその接触の最初の価格成立を確認 |
| 出来高→価格・30分 | 接触後の同方向の出来高を先に確認し、期限内にその接触の最初の価格成立を確認 |
| 出来高→価格・60分 | 接触後の同方向の出来高を先に確認し、期限内にその接触の最初の価格成立を確認 |

待機中は全時間足の方向一致を維持し、当初の接触水準・ATRを固定します。価格先行は接触帯への再進入、逆行、伸び過ぎ、新しい接触、欠損で失効し、回復しても同じイベントを復活させません。最大待機時間に加えて、元の接触確定後60分以内という上限があります。出来高先行は接触前の出来高を借用せず、保持期間中の5分足経路も検査します。

**価格先行の「最新5分終値が正側接触帯へ戻れば失効」は、この研究で明示した追加の維持条件です。既存の同時判定と完全に同じガードではないため、将来差が出た場合は時間差の効果だけと解釈できません。**

### 現行値・乖離1.25ATR設定の独立シグナル数

| 方式 | 現行・学習 | 現行・保留 | 乖離1.25・学習 | 乖離1.25・保留 |
| --- | --- | --- | --- | --- |
| 同時確認 | 0 | 0 | 0 | 0 |
| 価格→出来高・15分 | 0 | 0 | 0 | 0 |
| 価格→出来高・30分 | 0 | 0 | 0 | 0 |
| 価格→出来高・60分 | 0 | 0 | 0 | 0 |
| 出来高→価格・15分 | 0 | 0 | 0 | 0 |
| 出来高→価格・30分 | 0 | 0 | 0 | 0 |
| 出来高→価格・60分 | 0 | 0 | 0 | 0 |

## 評価指標の定義と限界

- エントリー基準は、後段の確認が完了した時刻の次の5分足始値。先に価格が成立した時刻へ遡りません。
- 評価用ATRは、その実際の判断時点で確定済みの15分足14本の真の値幅平均。接触の有効性判定用に固定したATRとは分けます。
- ダマシは、順行＋1ATRより先に逆行−1ATRへ到達したケース。ダマシ率の分母は順行先着＋逆行先着。時間切れ、足内順序不明、欠損は別計数。
- 取り逃しは、9閾値設定の共通価格機会のうち順行1ATRへ先着したものを、目標到達足の始値時刻までに検出できなかった件数。市場全体のすべての好機を対象とした率ではありません。
- 目標到達前の欠損や観測期間終了はUNKNOWNとして除外し、失敗や取り逃しゼロに置き換えません。
- 同じ5分足で順行・逆行の両水準へ達した場合、始値のギャップで順序が決まる場合を除きAMBIGUOUS。
- 順行幅（MFE）・逆行幅（MAE）は1時間・4時間の固定期間全体。最初の水準到達後の値動きも含み、実現損益や取引の最大ドローダウンではありません。手数料・Funding・スリッページはモデル化していません。
- 30標本未満、保留期間14日未満、関連する欠損などは性能指標をUNKNOWNとします。これは記述的な最低条件であり、統計的有意性を保証しません。
- 5分・15分出来高の時間範囲は重なっています。判断時点間や銘柄間も独立とは限りません。

### 価格機会そのものの値動き（方式のシグナル成績とは別）

| 銘柄 | 1時間・先着 | 4時間・先着 | 4時間順行 ATR / % | 4時間逆行 ATR / % |
| --- | --- | --- | --- | --- |
| SOL | TIMEOUT | TARGET_FIRST | 1.205 / 0.724% | 2.780 / 1.670% |
| NEAR | TARGET_FIRST | TARGET_FIRST | 1.103 / 0.925% | 7.400 / 6.205% |
| SUI | STOP_FIRST | STOP_FIRST | 12.015 / 5.706% | 1.518 / 0.721% |

後の大きな順行だけで成功判定しません。先に逆行1ATRへ達していれば、その後に大きく戻ってもSTOP_FIRSTのままです。

## 学習：全9設定×7方式の4時間評価

| 設定 | 方式 | 発火数 | 順行先 / 逆行先 | 時間切れ / 足内不明 / 欠損 | ダマシ率 | 取り逃し率 | MFE / MAE ATR中央値 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 現行値 | 同時確認 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 現行値 | 価格→出来高・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 現行値 | 価格→出来高・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 現行値 | 価格→出来高・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 現行値 | 出来高→価格・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 現行値 | 出来高→価格・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 現行値 | 出来高→価格・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.15ATR | 同時確認 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.15ATR | 価格→出来高・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.15ATR | 価格→出来高・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.15ATR | 価格→出来高・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.15ATR | 出来高→価格・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.15ATR | 出来高→価格・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.15ATR | 出来高→価格・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.35ATR | 同時確認 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.35ATR | 価格→出来高・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.35ATR | 価格→出来高・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.35ATR | 価格→出来高・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.35ATR | 出来高→価格・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.35ATR | 出来高→価格・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.35ATR | 出来高→価格・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離0.75ATR | 同時確認 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離0.75ATR | 価格→出来高・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離0.75ATR | 価格→出来高・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離0.75ATR | 価格→出来高・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離0.75ATR | 出来高→価格・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離0.75ATR | 出来高→価格・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離0.75ATR | 出来高→価格・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離1.25ATR | 同時確認 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離1.25ATR | 価格→出来高・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離1.25ATR | 価格→出来高・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離1.25ATR | 価格→出来高・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離1.25ATR | 出来高→価格・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離1.25ATR | 出来高→価格・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離1.25ATR | 出来高→価格・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.25倍 | 同時確認 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.25倍 | 価格→出来高・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.25倍 | 価格→出来高・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.25倍 | 価格→出来高・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.25倍 | 出来高→価格・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.25倍 | 出来高→価格・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.25倍 | 出来高→価格・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.75倍 | 同時確認 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.75倍 | 価格→出来高・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.75倍 | 価格→出来高・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.75倍 | 価格→出来高・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.75倍 | 出来高→価格・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.75倍 | 出来高→価格・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.75倍 | 出来高→価格・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.0倍 | 同時確認 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.0倍 | 価格→出来高・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.0倍 | 価格→出来高・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.0倍 | 価格→出来高・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.0倍 | 出来高→価格・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.0倍 | 出来高→価格・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.0倍 | 出来高→価格・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.4倍 | 同時確認 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.4倍 | 価格→出来高・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.4倍 | 価格→出来高・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.4倍 | 価格→出来高・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.4倍 | 出来高→価格・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.4倍 | 出来高→価格・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.4倍 | 出来高→価格・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 2/2） | UNKNOWN / UNKNOWN（UNKNOWN） |

## 保留：全9設定×7方式の4時間評価

| 設定 | 方式 | 発火数 | 順行先 / 逆行先 | 時間切れ / 足内不明 / 欠損 | ダマシ率 | 取り逃し率 | MFE / MAE ATR中央値 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 現行値 | 同時確認 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 現行値 | 価格→出来高・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 現行値 | 価格→出来高・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 現行値 | 価格→出来高・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 現行値 | 出来高→価格・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 現行値 | 出来高→価格・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 現行値 | 出来高→価格・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.15ATR | 同時確認 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.15ATR | 価格→出来高・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.15ATR | 価格→出来高・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.15ATR | 価格→出来高・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.15ATR | 出来高→価格・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.15ATR | 出来高→価格・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.15ATR | 出来高→価格・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.35ATR | 同時確認 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.35ATR | 価格→出来高・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.35ATR | 価格→出来高・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.35ATR | 価格→出来高・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.35ATR | 出来高→価格・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.35ATR | 出来高→価格・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 接触0.35ATR | 出来高→価格・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離0.75ATR | 同時確認 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離0.75ATR | 価格→出来高・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離0.75ATR | 価格→出来高・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離0.75ATR | 価格→出来高・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離0.75ATR | 出来高→価格・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離0.75ATR | 出来高→価格・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離0.75ATR | 出来高→価格・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離1.25ATR | 同時確認 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離1.25ATR | 価格→出来高・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離1.25ATR | 価格→出来高・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離1.25ATR | 価格→出来高・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離1.25ATR | 出来高→価格・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離1.25ATR | 出来高→価格・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 乖離1.25ATR | 出来高→価格・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.25倍 | 同時確認 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.25倍 | 価格→出来高・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.25倍 | 価格→出来高・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.25倍 | 価格→出来高・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.25倍 | 出来高→価格・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.25倍 | 出来高→価格・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.25倍 | 出来高→価格・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.75倍 | 同時確認 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.75倍 | 価格→出来高・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.75倍 | 価格→出来高・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.75倍 | 価格→出来高・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.75倍 | 出来高→価格・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.75倍 | 出来高→価格・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 15分出来高1.75倍 | 出来高→価格・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.0倍 | 同時確認 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.0倍 | 価格→出来高・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.0倍 | 価格→出来高・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.0倍 | 価格→出来高・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.0倍 | 出来高→価格・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.0倍 | 出来高→価格・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.0倍 | 出来高→価格・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.4倍 | 同時確認 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.4倍 | 価格→出来高・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.4倍 | 価格→出来高・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.4倍 | 価格→出来高・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.4倍 | 出来高→価格・15分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.4倍 | 出来高→価格・30分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |
| 5分出来高1.4倍 | 出来高→価格・60分 | 0 | 0 / 0 | 0 / 0 / 0 | UNKNOWN（観測 0/0） | UNKNOWN（観測 0/0） | UNKNOWN / UNKNOWN（UNKNOWN） |

## 不足している証拠

- holdout_shorter_than_14_days
- one_or_more_methods_have_insufficient_or_incomplete_holdout_evidence
- chronological_holdout_already_inspected_new_unseen_validation_required

同時確認で0件という事実だけから、出来高閾値を下げるべきとは結論しません。今回の7方式も優劣選択や本番変更の根拠にはせず、未見の新しい期間と追加の独立機会が必要です。

## 再現方法

```bash
npm run setup:sequential -- --input data/setup-history-2026-12-06.json.gz --output docs/validation/setup-sequential-research-2026-12-09.json --markdown docs/setup-sequential-research-2026-12-09.md
npm test
```

研究の実行が完了していても証拠評価がUNKNOWNの場合、CLIは終了コード2を返します。終了コード1は実行エラーです。JSONには1時間・4時間の全指標、5銘柄別の0件/UNKNOWN、条件別分母、時差の全時系列を保持します。

入力SHA-256：`9af3c859bdab7bda4dc8a81faee2b003ac60db1ff0185989619146b77a74d9c1`

圧縮ファイルSHA-256：`e63d9191f1400aa493f95e5e06f783bebff8dc6321e97b54f151aac2301d53e2`

検証環境：v22.23.5。全入力とソースのハッシュはJSONのreproducibilityに保存。
