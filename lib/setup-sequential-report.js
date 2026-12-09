const names = {
  baseline: '現行値', touch_0_15: '接触0.15ATR', touch_0_35: '接触0.35ATR',
  distance_0_75: '乖離0.75ATR', distance_1_25: '乖離1.25ATR',
  volume_15m_1_25: '15分出来高1.25倍', volume_15m_1_75: '15分出来高1.75倍',
  volume_5m_1_0: '5分出来高1.0倍', volume_5m_1_4: '5分出来高1.4倍',
};
const methodName = method => method.order === 'simultaneous' ? '同時確認'
  : `${method.order === 'price_then_volume' ? '価格→出来高' : '出来高→価格'}・${method.windowMs / 60_000}分`;
const jst = value => value == null ? 'UNKNOWN' : new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).format(new Date(value)) + ' JST';
const num = (value, digits = 3) => typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : 'UNKNOWN';
const count = value => Number.isFinite(value) ? value.toLocaleString('en-US') : 'UNKNOWN';
const condition = value => value === true ? 'PASS' : value === false ? 'FAIL' : 'UNKNOWN';
const evidenceRate = value => value.status === 'UNKNOWN'
  ? `UNKNOWN（観測 ${value.numerator}/${value.denominator}）`
  : `${num(value.value * 100, 2)}%（${value.numerator}/${value.denominator}）`;
const table = (head, rows) => [
  `| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`,
  ...rows.map(row => `| ${row.join(' | ')} |`), '',
].join('\n');

function combine(report, candidate = 'baseline') {
  const phases = [report.training.diagnostics[candidate], report.holdout.diagnostics[candidate]];
  const keys = [...new Set(phases.flatMap(phase => Object.keys(phase.conditions)))];
  return { decisions: phases.reduce((sum, phase) => sum + phase.decisionPoints, 0),
    conditions: Object.fromEntries(keys.map(key => [key, phases.reduce((sum, phase) => sum + (phase.conditions[key] ?? 0), 0)])),
    conditionCounts: Object.fromEntries(keys.map(key => [key,
      Object.fromEntries(['PASS', 'FAIL', 'UNKNOWN'].map(status => [status,
        phases.reduce((sum, phase) => sum + (phase.conditionCounts[key]?.[status] ?? 0), 0)]))])),
    reasons: phases.reduce((all, phase) => {
      for (const [key, value] of Object.entries(phase.alignedPriceReasons)) all[key] = (all[key] ?? 0) + value;
      return all;
    }, {}) };
}

export function renderSequentialResearchMarkdown(report) {
  const total = combine(report);
  const lines = ['# EMA価格・出来高の段階的確認：保存済み確定足による研究', '',
    '**処理完了。方式の優劣・ダマシ率・取り逃し率の性能評価はUNKNOWNです。**', '',
    '本番の売買条件、EMA判定、429対策、先物休止方針へは接続していません。研究用のコードと再現結果です。', '',
    '## 対象と評価区分', '',
    `- 対象：${Object.keys(report.coverage.byCoin).join('・')}。Hyperliquid無期限先物の保存済み確定足。`,
    '- 「9候補」は取引機会9件ではなく、既存の閾値設定9通りです。',
    `- 学習区間：${jst(report.split.training?.startTime)} ～ ${jst(report.split.training?.endTime)}（終端排他）。`,
    `- 保留区間：${jst(report.split.holdout?.startTime)} ～ ${jst(report.split.holdout?.endTime)}（終端排他、${num(report.split.holdoutDays, 3)}日）。`,
    '- 区間境界前の4時間を除外。各区間で状態をリセットし、出来高先行の過去待機窓が未観測ならUNKNOWNとします。',
    '- 元の保留区間はすでに閲覧済みです。時系列を保った探索的再検証であり、新方式の完全未見データによる実証ではありません。',
    `- 判定回数：学習${count(report.training.decisionPoints)}＋保留${count(report.holdout.decisionPoints)}＝${count(total.decisions)}銘柄・時点。`,
    `- 重複をまとめた共通価格機会：学習${report.training.opportunities.length}件、保留${report.holdout.opportunities.length}件。`, '',
    '## 現行条件の通過数', '',
    '次表の通過率は保存期間内の判定頻度です。同じ機会を5分ごとに再判定した回数を含み、独立した取引数や勝率ではありません。欠損はFAILに含めません。', '',
    table(['条件', 'PASS', 'FAIL', 'UNKNOWN', '既知判定内の通過率'], [
      ['sourceReady', '4時間・1時間・15分・5分の価格データが利用可能'],
      ['volumeReady', '15分・5分の出来高データが利用可能'],
      ['allTimeframesAligned', '4時間・1時間・15分・5分の方向一致'],
      ['recentCandidateAfterAlignment', '方向一致＋最近の押し目・戻り・リテスト候補'],
      ['pricePass', '価格条件すべて成立'],
      ['volume15Ratio', '15分出来高：平均・中央値の双方で1.5倍以上'],
      ['volume5Ratio', '5分出来高：平均・中央値の双方で1.2倍以上'],
      ['bothVolumeRatios', '15分・5分の出来高倍率が両方成立'],
      ['bothDirectionalShapes', '15分・5分の足形状が同じ方向で成立'],
      ['volumePass', '出来高倍率＋足形状すべて成立'],
      ['alignedAndVolumePass', '時間足方向一致＋出来高条件成立'],
      ['simultaneousPass', '価格・出来高が同時成立'],
    ].map(([key, label]) => {
      const c = total.conditionCounts[key] ?? { PASS: 0, FAIL: 0, UNKNOWN: 0 };
      return [label, count(c.PASS), count(c.FAIL), count(c.UNKNOWN),
        c.UNKNOWN || c.PASS + c.FAIL === 0 ? 'UNKNOWN' : `${num(c.PASS / (c.PASS + c.FAIL) * 100, 4)}%`];
    })),
    '### 方向一致後の最初の不成立理由', '',
    '判定コードが最初に返した停止理由です。独立した全原因の網羅的な数え上げではありません。', '',
    table(['理由', '判断数'], Object.entries(total.reasons).sort((a, b) => b[1] - a[1]).map(([reason, value]) => [reason, count(value)])),
    '## 9設定の原判定を再現', '',
    table(['閾値設定', '価格PASS判断数', '出来高PASS判断数', '同時PASS判断数', '独立した価格機会数'],
      report.candidatePolicies.map(candidate => {
        const c = combine(report, candidate.id);
        const opportunities = [...report.training.opportunities, ...report.holdout.opportunities]
          .filter(opportunity => opportunity.priceOnlyByCandidate[candidate.id]);
        return [names[candidate.id], c.conditions.pricePass, c.conditions.volumePass,
          c.conditions.simultaneousPass, opportunities.length];
      })),
    '## 時差の観測', '',
    '価格条件が初めて成立した共通機会を起点に、出来高全条件の直前・直後を調べています。15分出来高は同じ確定足を重複せず、実際に利用可能になった時刻で記録します。後方の足は診断専用で、シグナル生成には入力しません。', '',
    table(['銘柄・価格確認時刻', '成立した設定', '15分平均倍率', '5分平均倍率', '前後60分の出来高全成立', '前後240分の最寄り全成立'],
      report.lagDiagnostics.map(event => {
        const row = event.timeline.find(item => item.offsetMinutes === 0);
        const near = event.nearestWithin60m.fullVolume;
        const wide = event.nearestFullVolumeWithin240m;
        const lag = (value, side) => value[`${side}Status`] === 'UNKNOWN' ? 'UNKNOWN'
          : value[`${side}Minutes`] == null ? 'なし' : `${value[`${side}Minutes`] > 0 ? '+' : ''}${value[`${side}Minutes`]}分`;
        return [`${event.coin} ${jst(event.priceAsOf)}`, event.firstPricePassCandidates.map(id => names[id]).join('、'),
          num(row?.m15.meanRatio), num(row?.m5.meanRatio),
          `${lag(near, 'previous')} / ${lag(near, 'next')}`, `${lag(wide, 'previous')} / ${lag(wide, 'next')}`];
      })),
  ];
  for (const event of report.lagDiagnostics) {
    lines.push(`### ${event.coin}：価格確認後60分の経過`, '',
      '価格判定列は現行閾値の結果です。SOL・SUIなど1.25ATR設定だけで価格成立した機会では、起点でも現行判定はFAILになり得ます。', '',
      table(['経過分', '15分倍率 平均 / 中央値', '5分倍率 平均 / 中央値', '15分 / 5分形状', '出来高判定', '現行価格判定', '最新5分価格の距離ATR'],
        event.timeline.filter(row => row.offsetMinutes >= 0 && row.offsetMinutes <= 60).map(row => [
          row.offsetMinutes, `${num(row.m15.meanRatio)} / ${num(row.m15.medianRatio)}`,
          `${num(row.m5.meanRatio)} / ${num(row.m5.medianRatio)}`,
          row.volumeStatus === 'UNKNOWN' ? 'UNKNOWN / UNKNOWN'
            : `${condition(row.components.m15Shape)} / ${condition(row.components.m5Shape)}`,
          row.volumeStatus === 'PASS' ? 'PASS' : `${row.volumeStatus}: ${row.volumeReason}`,
          row.priceStatus === 'PASS' ? 'PASS' : `${row.priceStatus}: ${row.priceReason}`,
          num(row.m5ConfirmationDistanceAtr),
        ])));
  }
  lines.push('## 比較方式', '',
    table(['方式', '発火条件'], report.methods.map(method => [methodName(method),
      method.order === 'simultaneous' ? '同じ判定時刻に価格と出来高の両方が成立'
        : method.order === 'price_then_volume' ? '先に価格を確認し、同じ接触の有効性を維持したまま期限内に出来高を確認'
          : '接触後の同方向の出来高を先に確認し、期限内にその接触の最初の価格成立を確認'])),
    '待機中は全時間足の方向一致を維持し、当初の接触水準・ATRを固定します。価格先行は接触帯への再進入、逆行、伸び過ぎ、新しい接触、欠損で失効し、回復しても同じイベントを復活させません。最大待機時間に加えて、元の接触確定後60分以内という上限があります。出来高先行は接触前の出来高を借用せず、保持期間中の5分足経路も検査します。', '',
    '**価格先行の「最新5分終値が正側接触帯へ戻れば失効」は、この研究で明示した追加の維持条件です。既存の同時判定と完全に同じガードではないため、将来差が出た場合は時間差の効果だけと解釈できません。**', '',
    '### 現行値・乖離1.25ATR設定の独立シグナル数', '',
    table(['方式', '現行・学習', '現行・保留', '乖離1.25・学習', '乖離1.25・保留'],
      report.methods.map(method => [methodName(method), ...['baseline', 'distance_1_25'].flatMap(candidate =>
        [report.training, report.holdout].map(phase => phase.methodMetrics[`${candidate}/${method.id}`]['4h'].signalCount))])),
    '## 評価指標の定義と限界', '',
    '- エントリー基準は、後段の確認が完了した時刻の次の5分足始値。先に価格が成立した時刻へ遡りません。',
    '- 評価用ATRは、その実際の判断時点で確定済みの15分足14本の真の値幅平均。接触の有効性判定用に固定したATRとは分けます。',
    '- ダマシは、順行＋1ATRより先に逆行−1ATRへ到達したケース。ダマシ率の分母は順行先着＋逆行先着。時間切れ、足内順序不明、欠損は別計数。',
    '- 取り逃しは、9閾値設定の共通価格機会のうち順行1ATRへ先着したものを、目標到達足の始値時刻までに検出できなかった件数。市場全体のすべての好機を対象とした率ではありません。',
    '- 目標到達前の欠損や観測期間終了はUNKNOWNとして除外し、失敗や取り逃しゼロに置き換えません。',
    '- 同じ5分足で順行・逆行の両水準へ達した場合、始値のギャップで順序が決まる場合を除きAMBIGUOUS。',
    '- 順行幅（MFE）・逆行幅（MAE）は1時間・4時間の固定期間全体。最初の水準到達後の値動きも含み、実現損益や取引の最大ドローダウンではありません。手数料・Funding・スリッページはモデル化していません。',
    '- 30標本未満、保留期間14日未満、関連する欠損などは性能指標をUNKNOWNとします。これは記述的な最低条件であり、統計的有意性を保証しません。',
    '- 5分・15分出来高の時間範囲は重なっています。判断時点間や銘柄間も独立とは限りません。', '',
    '### 価格機会そのものの値動き（方式のシグナル成績とは別）', '',
    table(['銘柄', '1時間・先着', '4時間・先着', '4時間順行 ATR / %', '4時間逆行 ATR / %'],
      report.lagDiagnostics.map(event => {
        const value = event.referenceOutcomes['4h'];
        return [event.coin, event.referenceOutcomes['1h'].label ?? 'UNKNOWN', value.label ?? 'UNKNOWN',
          `${num(value.mfeAtr)} / ${num(value.mfePct)}%`, `${num(value.maeAtr)} / ${num(value.maePct)}%`];
      })),
    '後の大きな順行だけで成功判定しません。先に逆行1ATRへ達していれば、その後に大きく戻ってもSTOP_FIRSTのままです。', '');
  for (const [phaseName, phase] of [['学習', report.training], ['保留', report.holdout]]) {
    lines.push(`## ${phaseName}：全9設定×7方式の4時間評価`, '',
      table(['設定', '方式', '発火数', '順行先 / 逆行先', '時間切れ / 足内不明 / 欠損', 'ダマシ率', '取り逃し率', 'MFE / MAE ATR中央値'],
        report.candidatePolicies.flatMap(candidate => report.methods.map(method => {
          const m = phase.methodMetrics[`${candidate.id}/${method.id}`]['4h'];
          return [names[candidate.id], methodName(method), m.signalCount, `${m.targetFirst} / ${m.stopFirst}`,
            `${m.timeout} / ${m.ambiguous} / ${m.unknown}`, evidenceRate(m.falseSignalRate), evidenceRate(m.missedOpportunityRate),
            `${num(m.mfeAtr.median)} / ${num(m.maeAtr.median)}（${m.mfeAtr.evidenceStatus}）`];
        }))));
  }
  lines.push('## 不足している証拠', '', ...report.insufficientData.map(reason => `- ${reason}`), '',
    '同時確認で0件という事実だけから、出来高閾値を下げるべきとは結論しません。今回の7方式も優劣選択や本番変更の根拠にはせず、未見の新しい期間と追加の独立機会が必要です。', '',
    '## 再現方法', '',
    '```bash',
    'npm run setup:sequential -- --input data/setup-history-2026-12-06.json.gz --output docs/validation/setup-sequential-research-2026-12-09.json --markdown docs/setup-sequential-research-2026-12-09.md',
    'npm test', '```', '',
    '研究の実行が完了していても証拠評価がUNKNOWNの場合、CLIは終了コード2を返します。終了コード1は実行エラーです。JSONには1時間・4時間の全指標、5銘柄別の0件/UNKNOWN、条件別分母、時差の全時系列を保持します。', '');
  if (report.reproducibility) {
    lines.push(`入力SHA-256：\`${report.reproducibility.inputSha256}\``, '',
      `圧縮ファイルSHA-256：\`${report.reproducibility.archiveSha256 ?? '非圧縮入力'}\``, '',
      `検証環境：${report.reproducibility.nodeVersion}。全入力とソースのハッシュはJSONのreproducibilityに保存。`, '');
  }
  return lines.join('\n');
}
