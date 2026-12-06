// Rendering only. No network calls, detector overrides, or order permissions.
const COINS = ['BTC', 'SUI', 'SOL', 'HYPE', 'NEAR'];
const finite = value => typeof value === 'number' && Number.isFinite(value);
const number = (value, digits = 2) => finite(value) ? value.toFixed(digits) : '未確認';
const count = value => Number.isSafeInteger(value) && value >= 0 ? String(value) : '未確認';
const rate = value => finite(value) ? `${(value * 100).toFixed(1)}%` : '未確認';
const percent = value => finite(value) ? `${value.toFixed(2)}%` : '未確認';
const falseRate = item => finite(item.falseSignalRate)
  ? `${rate(item.falseSignalRate)} (${count(item.stopFirst)}/${count(item.resolvedSignals)})` : '未確認';
const missedRate = item => finite(item.missedOpportunityRate)
  ? `${rate(item.missedOpportunityRate)} (${count(item.missedOpportunities)}/${count(item.evaluatedSuccessfulOpportunities)})` : '未確認';
const candidateNames = { baseline: '現行値', touch_0_15: '接触0.15ATR', touch_0_35: '接触0.35ATR',
  distance_0_75: '乖離0.75ATR', distance_1_25: '乖離1.25ATR', volume_15m_1_25: '15分出来高1.25倍',
  volume_15m_1_75: '15分出来高1.75倍', volume_5m_1_0: '5分出来高1.0倍', volume_5m_1_4: '5分出来高1.4倍' };
const candidateName = id => Object.hasOwn(candidateNames, id) ? candidateNames[id] : id;
const time = value => finite(value) ? new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).format(value) + ' JST' : '未確認';
const escape = value => String(value ?? '').replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const cell = value => String(value ?? '').replace(/\|/g, '\\|').replace(/[\r\n]/g, ' ');
const table = (headers, rows) => [headers, headers.map(() => '---'), ...rows]
  .map(row => `| ${row.map(cell).join(' | ')} |`).join('\n');
const htmlTable = (headers, rows) => `<div class="scroll"><table><thead><tr>${headers.map(x => `<th>${escape(x)}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(x => `<td>${escape(x)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
const metric = (report, phase, id = 'baseline', mode = 'joint', coin, horizon = '4h') => {
  const candidate = report?.[phase]?.candidates?.[id];
  return (coin ? candidate?.byCoin?.[coin]?.[mode] : candidate?.[mode])?.byHorizon?.[horizon] ?? {};
};

function comparison(report, phase, mode) {
  return (report.candidatePolicies ?? []).map(candidate => {
    const item = metric(report, phase, candidate.id, mode);
    const policy = candidate.overrides ?? {};
    return [candidateName(candidate.id), `${policy.touchBandAtr ?? 0.25} / ${policy.maxConfirmationDistanceAtr ?? 1}`,
      `${policy.volume?.m15MinimumRatio ?? 1.5} / ${policy.volume?.m5MinimumRatio ?? 1.2}`,
      count(item.signalCount), `${count(item.targetFirst)} / ${count(item.stopFirst)}`,
      falseRate(item), missedRate(item),
      `${number(item.mfeAtr?.median)} / ${number(item.maeAtr?.median)}`];
  });
}

function coinRows(report, mode) {
  return COINS.map(coin => {
    const item = metric(report, 'holdout', 'baseline', mode, coin);
    return [coin, count(item.signalCount), `${count(item.targetFirst)} / ${count(item.stopFirst)}`,
      falseRate(item), `${percent(item.mfePct?.median)} / ${percent(item.maePct?.median)}`,
      `${number(item.mfeAtr?.median)} / ${number(item.maeAtr?.median)}`];
  });
}

function eventRows(report) {
  return ['training', 'holdout'].flatMap(phase => (report[phase]?.events ?? []).map(event => {
    const outcome = event.outcomes?.['4h'] ?? {};
    const detected = Object.entries(event.candidates ?? {}).filter(([, value]) => value.priceOnly);
    const hasBaseline = detected.some(([id]) => id === 'baseline');
    const timing = finite(outcome.firstBarrierTime) && finite(event.asOf)
      ? `${(outcome.firstBarrierTime - event.asOf) / 60000}〜${(outcome.firstBarrierTime - event.asOf) / 60000 + 5}分後の足` : '未確認';
    const labels = { TARGET_FIRST: '順行1ATRが先', STOP_FIRST: '逆行1ATRが先', TIMEOUT: '時間切れ', AMBIGUOUS: '足内順序不明' };
    return [phase === 'training' ? '候補選択' : '保留', event.coin, time(event.asOf), event.direction === 'SHORT' ? '売り方向' : '買い方向',
      hasBaseline ? '現行値でも検出' : detected.map(([id]) => candidateName(id)).join('・'),
      labels[outcome.label] ?? '未確認', timing,
      `${percent(outcome.mfePct)} / ${percent(outcome.maePct)}`,
      `${number(outcome.mfeAtr)} / ${number(outcome.maeAtr)}`];
  }));
}

function outcomeRows(report) {
  return ['1h', '4h'].flatMap(horizon => ['priceOnly', 'joint'].map(mode => {
    const item = metric(report, 'holdout', 'baseline', mode, undefined, horizon);
    return [horizon, mode === 'joint' ? '価格＋出来高' : '価格条件のみ', count(item.signalCount),
      count(item.targetFirst), count(item.stopFirst), count(item.timeout),
      count(item.ambiguous), count(item.unknown), falseRate(item), missedRate(item)];
  }));
}

const comparisonHeaders = ['候補', '接触 / 乖離 ATR', '出来高 15分 / 5分', '件数', '順行先 / 逆行先', 'ダマシ率', '取り逃し率', '順行 / 逆行 ATR中央値'];
const coinHeaders = ['銘柄', '件数', '順行先 / 逆行先', 'ダマシ率', '順行 / 逆行 %中央値', '順行 / 逆行 ATR中央値'];
const outcomeHeaders = ['観測時間', '条件', '件数', '順行先', '逆行先', '時間切れ', '足内順序不明', 'データ不足', 'ダマシ率', '取り逃し率'];
const eventHeaders = ['期間', '銘柄', '判定時刻', '方向', '価格条件', '先に達した基準', '到達時間帯', '4時間の順行 / 逆行 %', '4時間の順行 / 逆行 ATR'];
const definitions = [
  '5分ごとの各判定時点で、その時点に確定済みの4時間・1時間・15分・5分足を250本ずつ使用。実装済みbuildSetupAnalysisを呼び出します。',
  '取得できた共通期間の古い70%で候補を選び、新しい30%を保留期間として評価。境界前の4時間を除外し、結果を見る期間が選択用データへ漏れるのを防ぎます。保留期間を見て候補を選び直しません。',
  '判定後の5分足始値を仮想エントリー価格とし、直前までの15分足ATRを固定。1時間・4時間後までの価格推移を測定します。指値約定、手数料、Funding、注文管理はこの価格検証には含みません。',
  'ダマシは、+1ATRへ到達する前に−1ATRへ到達したケース。ダマシ率の分母は、どちらへ先に到達したか確認できたケースです。時間切れ・同じ5分足で両方到達・欠損は別集計にします。',
  '取り逃し率の分母は、9候補のいずれかで価格条件が成立した共通機会のうち、先に+1ATRへ達したものです。+1ATR到達後の遅い検出を捕捉には数えず、必要データや観測期間が不足する機会は別にします。市場全体の全チャンスを網羅する指標ではありません。',
  '同じ銘柄の連発シグナルは共通の機会にまとめ、次の機会との4時間の観測重複を除外。順行幅・逆行幅は観測期間全体の最大幅で、表はその中央値です。',
  '計算に必要な分母が0件の率は「未確認」。率には分子/分母を添えます。シグナルが0件でも比較対象が確認できれば取り逃しを測れます。価格条件のみと出来高を追加した条件を比較してください。',
];

export function renderValidationMarkdown(report) {
  const training = report.split?.training ?? {};
  const holdout = report.split?.holdout ?? {};
  const headline = report.status === 'UNKNOWN' ? '実行完了。閾値の優劣は証拠不足で未確認。' : '実行完了。検証結果は以下のとおり。';
  const sections = [
    '# EMA押し目・戻り・リテスト・出来高 実相場検証', '',
    `**${headline}**`, '',
    '対象：HyperliquidのBTC・SUI・SOL・HYPE・NEAR（無期限先物）の公式ネイティブ確定足。', '',
    `- 候補選択期間：${time(training.startTime)} 〜 ${time(training.endTime)}（終端を含まない）`,
    `- 時系列の保留期間：${time(holdout.startTime)} 〜 ${time(holdout.endTime)}（終端を含まない）`,
    `- 選択した候補：${candidateName(report.selection?.selectedCandidateId) ?? '未確認'}`,
    '- 本番の分析基準：接触0.25ATR、乖離上限1ATR、15分出来高1.5倍・5分1.2倍を維持。',
    '- 売買への接続：なし。既存の売買条件・429対策・先物休止方針を維持。', '',
    '## 現行値の保留期間：価格条件と出来高条件の違い', '',
    table(outcomeHeaders, outcomeRows(report)), '',
    '## 銘柄別：現行値、保留期間、4時間観測', '',
    '### 価格＋出来高', '', table(coinHeaders, coinRows(report, 'joint')), '',
    '### 価格条件のみ', '', table(coinHeaders, coinRows(report, 'priceOnly')), '',
    '## 実際に検出した価格条件の機会', '',
    '共通機会の最初の検出時点から測った結果。4時間の順行・逆行は、途中の±1ATR到達後も含む全期間の最大幅です。出来高条件を含めた成立とは区別します。', '',
    table(eventHeaders, eventRows(report)), '',
    '## 9候補の比較', '',
    '現行値から1項目だけを上下させた8候補を比較。価格条件のみの表では出来高閾値の変更は価格判定を変えません。', '',
  ];
  for (const [phase, label] of [['training', '候補選択期間'], ['holdout', '保留期間']]) {
    for (const [mode, description] of [['joint', '価格＋出来高'], ['priceOnly', '価格条件のみ']]) {
      sections.push(`### ${label}：${description}・4時間観測`, '',
        table(comparisonHeaders, comparison(report, phase, mode)), '');
    }
  }
  sections.push('## 評価方法', '', ...definitions.map(value => `- ${value}`), '',
    '## 不足データ・判定根拠', '',
    '以下は検証エンジンが保存した不足理由と選択過程です。期間・件数の下限は今回の研究上の確認条件で、売買条件ではありません。', '',
    '```json', JSON.stringify({ insufficientData: report.insufficientData, selection: report.selection }, null, 2), '```', '',
    '## 再現', '', '```sh', report.reproducibility?.command ?? '', '```', '',
    '終了コード2は検証完了・証拠不足、1は実行失敗、0は検証上の充足条件を満たした結果です。0でも売買設定の自動変更は行いません。', '',
    '```json', JSON.stringify(report.reproducibility ?? {}, null, 2), '```', '',
    '### 一次資料', '',
    '- [Hyperliquid公式 Candle snapshot](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint#candle-snapshot)',
    '- [Hyperliquid公式 レート制限](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/rate-limits-and-user-limits)',
    '- [判定基準の実装](../lib/setup-analysis.js)',
    '- [時系列検証の実装](../lib/setup-validation.js)',
    '- [取得監査](validation/setup-acquisition-2026-12-06.json)', '',
  );
  return sections.join('\n');
}

export function renderValidationHtml(report) {
  const unknown = report.status === 'UNKNOWN';
  const rows = outcomeRows(report);
  const training = report.split?.training ?? {};
  const holdout = report.split?.holdout ?? {};
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>EMA実相場検証</title><style>
  :root{font-family:-apple-system,BlinkMacSystemFont,"Noto Sans JP",sans-serif;color:#172534;background:#f3f6f8;line-height:1.75}*{box-sizing:border-box}body{margin:0}main{max-width:1000px;margin:auto;padding:22px 16px 64px}h1{font-size:1.65rem;line-height:1.4}h2{font-size:1.25rem;margin-top:32px}h3{font-size:1.05rem}section,.card{background:white;padding:18px;border-radius:14px;margin:16px 0;border:1px solid #dce4ea}.badge{display:inline-block;padding:5px 12px;border-radius:24px;background:#fff1d6;color:#674000;font-weight:700}.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:.88rem}td,th{padding:10px;text-align:left;border-bottom:1px solid #dce4ea;white-space:nowrap}th{background:#edf3f6}p{margin:.7em 0}li{margin:.7em 0}small,.muted{color:#516273}a{color:#145c99}summary{cursor:pointer;font-weight:700;padding:10px 0}pre{overflow:auto;font-size:.75rem;line-height:1.6;background:#edf3f6;padding:12px}.params{font-variant-numeric:tabular-nums;font-weight:600}@media(prefers-color-scheme:dark){:root{color:#e5edf3;background:#101820}section,.card{background:#192631;border-color:#33414d}th,pre{background:#243440}td,th{border-color:#33414d}.muted,small{color:#b2c1cc}a{color:#81bef4}}</style></head><body><main>
  <p class="muted">Hyperliquid ／ 5銘柄の確定足 ／ 過去データの検証</p><h1>EMA実相場検証</h1>
  <span class="badge">${unknown ? 'データ不足：閾値の優劣は未確認' : '時系列検証の実行完了'}</span>
  <section><h2 style="margin-top:0">今回の結論</h2><p>${unknown ? '取得できた実相場データで検証を実行しました。閾値を変更するだけの期間・件数は確認できていません。' : '候補選択用と保留期間を分けて評価した結果を掲載しています。'}</p>
  <p class="params">現行値を維持：接触 0.25ATR ／ 乖離上限 1ATR<br>出来高：15分 1.5倍 ／ 5分 1.2倍</p><p>既存の売買条件と先物休止方針を維持しています。</p>
  <p><strong>候補選択期間</strong><br>${escape(time(training.startTime))} 〜 ${escape(time(training.endTime))}</p><p><strong>結果を確認する保留期間</strong><br>${escape(time(holdout.startTime))} 〜 ${escape(time(holdout.endTime))}</p><small>各期間の終端を含みません。対象は無期限先物の価格と出来高です。</small></section>
  <h2>現行値の結果</h2><p>計算の分母が0件の率は「未確認」です。率の括弧内は分子/分母です。表は横にスクロールできます。</p>${htmlTable(outcomeHeaders, rows)}
  <h2>銘柄別・4時間後まで観測</h2><h3>価格＋出来高</h3>${htmlTable(coinHeaders, coinRows(report, 'joint'))}<h3>価格条件のみ</h3>${htmlTable(coinHeaders, coinRows(report, 'priceOnly'))}
  <h2>実際に検出した価格条件の機会</h2><p>共通機会の最初の検出から測定。途中の±1ATR到達と、4時間全体の最大順行・逆行を分けて確認できます。</p>${htmlTable(eventHeaders, eventRows(report))}
  <h2>候補値との比較</h2>${['joint', 'priceOnly'].map(mode => `<details class="card"><summary>${mode === 'joint' ? '価格＋出来高' : '価格条件のみ'}・4時間観測</summary><h3>候補選択期間</h3>${htmlTable(comparisonHeaders, comparison(report, 'training', mode))}<h3>保留期間</h3>${htmlTable(comparisonHeaders, comparison(report, 'holdout', mode))}</details>`).join('')}
  <section><h2 style="margin-top:0">数字の読み方</h2><ul>${definitions.map(value => `<li>${escape(value)}</li>`).join('')}</ul></section>
  <details class="card"><summary>不足データと再現情報</summary><pre>${escape(JSON.stringify({ insufficientData: report.insufficientData, selection: report.selection, reproducibility: report.reproducibility }, null, 2))}</pre></details>
  <p><a href="?view=json">全結果のJSON</a> · <a href="https://github.com/boch2412/hyperliquid-live-relay/blob/main/docs/setup-validation-2026-12-06.md">詳しい報告と再現コード</a></p>
  </main></body></html>`;
}
