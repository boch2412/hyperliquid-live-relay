import { buildSetupAnalysis } from './setup-analysis.js';
import { TIMEFRAMES, EMA_CANDLE_COUNT } from './ema-analysis.js';
import { VALIDATION_CANDIDATES, VALIDATION_DEFAULTS, evaluateForwardOutcome } from './setup-validation.js';
import { SEQUENTIAL_METHODS, createConfirmationTracker } from './setup-sequential-state.js';
import { summarizeMethod } from './setup-sequential-metrics.js';

// Offline research only. No API handler imports this module. All observations
// are frozen before the separate forward-outcome and lag-diagnostic passes.
const STEP = TIMEFRAMES['5m'];
const HOUR = TIMEFRAMES['1h'];
const MAX_HORIZON = TIMEFRAMES['4h'];
const DAY = 24 * HOUR;
const DIRECTIONS = ['LONG', 'SHORT'];
const HORIZONS = { '1h': HOUR, '4h': MAX_HORIZON };
const COINS = VALIDATION_DEFAULTS.coins;
const METHOD_IDS = SEQUENTIAL_METHODS.map(method => method.id);
const METHOD_KEYS = VALIDATION_CANDIDATES.flatMap(candidate =>
  METHOD_IDS.map(method => `${candidate.id}/${method}`));

function numeric(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function timestamp(value) {
  const parsed = numeric(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function collectedTime(value) {
  const parsed = timestamp(value);
  if (parsed != null) return parsed;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isSafeInteger(time) && time >= 0 ? time : null;
}

function indexRows(input) {
  const rows = [], malformed = [];
  if (!Array.isArray(input)) return { rows, malformed, absent: true };
  for (const raw of input) {
    const t = timestamp(raw?.t);
    if (t == null) malformed.push(raw);
    else rows.push({ t, raw });
  }
  rows.sort((a, b) => a.t - b.t);
  return { rows, malformed, absent: false };
}

function lowerBound(rows, time) {
  let left = 0, right = rows.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (rows[mid].t < time) left = mid + 1;
    else right = mid;
  }
  return left;
}

function windowAt(index, interval, asOf) {
  if (index.absent) return undefined;
  const duration = TIMEFRAMES[interval];
  const boundary = Math.floor(asOf / duration) * duration;
  return [
    ...index.rows.slice(lowerBound(index.rows, boundary - EMA_CANDLE_COUNT * duration),
      lowerBound(index.rows, boundary)).map(item => item.raw),
    // Never hide malformed timestamps or conflicting duplicates from the
    // strict existing validator. Unknown time cannot be assumed to be future.
    ...index.malformed,
  ];
}

function windowsAt(frames, asOf) {
  return Object.fromEntries(Object.keys(TIMEFRAMES).map(interval =>
    [interval, windowAt(frames[interval], interval, asOf)]));
}

function normalize5m(raw, coin) {
  const openTime = timestamp(raw?.t), closeTime = timestamp(raw?.T);
  const [open, high, low, close] = [raw?.o, raw?.h, raw?.l, raw?.c].map(numeric);
  if (openTime == null || openTime % STEP !== 0 || closeTime !== openTime + STEP - 1 ||
      raw?.s !== coin || raw?.i !== '5m' || [open, high, low, close].some(value => !(value > 0)) ||
      high < Math.max(open, low, close) || low > Math.min(open, high, close)) return null;
  return { openTime, closeTime, open, high, low, close };
}

function last5mAt(windows, report, coin) {
  if (report.source.timeframes['5m'].status !== 'READY') return null;
  const t = report.source.timeframes['5m'].lastCloseTime + 1 - STEP;
  return normalize5m(windows['5m'].find(row => timestamp(row?.t) === t), coin);
}

/** Public audit seam: the exact bounded input supplied to the production
 * detector can be checked for invariance under appended future candles. */
export function observeSetupAt(candlesByInterval, context, overrides = {}) {
  if (!context || timestamp(context.asOf) == null || context.asOf % STEP !== 0) {
    throw new TypeError('invalid_research_observation_time');
  }
  const frames = Object.fromEntries(Object.keys(TIMEFRAMES).map(interval =>
    [interval, indexRows(candlesByInterval?.[interval])]));
  const windows = windowsAt(frames, context.asOf);
  const report = buildSetupAnalysis(windows, context, overrides);
  return { report, last5m: last5mAt(windows, report, context.coin) };
}

function prepare(dataset, coins) {
  const startTime = timestamp(dataset?.requested?.startTime);
  const endTime = timestamp(dataset?.requested?.endTime);
  const collectedAt = collectedTime(dataset?.collectedAt);
  const metadataReasons = [];
  if (dataset?.schemaVersion !== 1) metadataReasons.push('unsupported_dataset_schema');
  if (dataset?.source !== 'hyperliquid') metadataReasons.push('source_is_not_hyperliquid');
  if (startTime == null || endTime == null || endTime <= startTime) metadataReasons.push('invalid_requested_period');
  if (collectedAt == null) metadataReasons.push('collection_time_unknown');
  const upper = metadataReasons.length ? null : Math.min(endTime, collectedAt);
  const prepared = {}, byCoin = {};
  for (const coin of coins) {
    const source = dataset?.coins?.[coin]?.candlesByInterval;
    const frames = Object.fromEntries(Object.keys(TIMEFRAMES).map(interval => [interval, indexRows(source?.[interval])]));
    const coverage = {}, starts = [], ends = [];
    let available = upper != null;
    for (const [interval, index] of Object.entries(frames)) {
      const duration = TIMEFRAMES[interval];
      const times = [...new Set(index.rows.filter(row => upper != null && row.t + duration <= upper).map(row => row.t))];
      const first = times[0] ?? null, last = times.at(-1) ?? null;
      const readyStart = times.length >= EMA_CANDLE_COUNT ? times[EMA_CANDLE_COUNT - 1] + duration : null;
      const readyEnd = last == null ? null : last + 2 * duration;
      let gaps = 0;
      for (let i = 1; i < times.length; i += 1) gaps += Math.max(0, Math.round((times[i] - times[i - 1]) / duration) - 1);
      coverage[interval] = { rows: index.rows.length + index.malformed.length,
        completedUniqueBars: times.length, firstOpenTime: first,
        lastCloseTime: last == null ? null : last + duration - 1,
        missingBarsBetweenEndpoints: gaps, malformedTimestamps: index.malformed.length,
        earliestPossibleDecision: readyStart, latestPossibleDecisionExclusive: readyEnd };
      if (readyStart == null || readyEnd == null) available = false;
      else { starts.push(readyStart); ends.push(readyEnd); }
    }
    const a = available ? Math.ceil(Math.max(startTime, ...starts) / STEP) * STEP : null;
    const b = available ? Math.floor(Math.min(upper, ...ends,
      coverage['5m'].lastCloseTime + 1 - MAX_HORIZON + STEP) / STEP) * STEP : null;
    available &&= a != null && b != null && b > a;
    byCoin[coin] = { status: available ? 'AVAILABLE' : 'UNKNOWN',
      reason: available ? null : 'insufficient_completed_candles_or_warmup',
      frames: coverage, evaluablePeriod: available ? { startTime: a, endTime: b } : null };
    if (available) prepared[coin] = { frames, raw5m: source['5m'].filter(row => {
      const time = timestamp(row?.t);
      return time == null || time + STEP <= upper;
    }) };
  }
  const availableCoins = coins.filter(coin => prepared[coin]);
  const unavailableCoins = coins.filter(coin => !prepared[coin]);
  const a = availableCoins.length ? Math.max(...availableCoins.map(coin => byCoin[coin].evaluablePeriod.startTime)) : null;
  const b = availableCoins.length ? Math.min(...availableCoins.map(coin => byCoin[coin].evaluablePeriod.endTime)) : null;
  const commonPeriod = a != null && b > a ? { startTime: a, endTime: b } : null;
  const boundary = commonPeriod ? Math.floor((a + (b - a) * 0.7) / STEP) * STEP : null;
  const split = { boundary, trainingFraction: 0.7, purgeMs: MAX_HORIZON,
    training: commonPeriod ? { startTime: a, endTime: Math.max(a, boundary - MAX_HORIZON) } : null,
    holdout: commonPeriod ? { startTime: boundary, endTime: b } : null,
    holdoutDays: commonPeriod ? (b - boundary) / DAY : 0,
    sameBoundariesForAllCoins: true,
    holdoutPreviouslyInspected: true, interpretation: 'chronological_exploratory_replication_not_fresh_unseen_validation' };
  return { prepared, split, metadataReasons,
    coverage: { requested: { startTime, endTime }, collectedAt, observationUpperBound: upper, byCoin, availableCoins, unavailableCoins,
      commonPeriod, allRequestedCoinsAvailable: unavailableCoins.length === 0 } };
}

function evaluationAtr(windows, report) {
  if (report.source.timeframes['15m'].status !== 'READY') return null;
  const unique = [...new Map(windows['15m'].map(row => [timestamp(row?.t), row])).values()]
    .sort((a, b) => Number(a.t) - Number(b.t)).slice(-15);
  if (unique.length !== 15) return null;
  let value = 0;
  for (let i = 1; i < unique.length; i += 1) {
    const [high, low, previous] = [unique[i].h, unique[i].l, unique[i - 1].c].map(Number);
    const range = Math.max(high - low, Math.abs(high - previous), Math.abs(low - previous));
    value += (range - value) / i;
  }
  return Number.isFinite(value) && value > 0 ? value : null;
}

const statuses = () => ({ PASS: 0, FAIL: 0, UNKNOWN: 0 });
const anyStatus = values => values.includes('PASS') ? 'PASS' : values.includes('UNKNOWN') ? 'UNKNOWN' : 'FAIL';
const bump = (object, key) => { object[key] = (object[key] ?? 0) + 1; };
const CONDITIONALS = ['recentCandidateGivenAlignment', 'pricePassGivenRecentCandidate', 'jointGivenPricePass'];

function newDiagnostics() {
  return { decisionPoints: 0, conditions: {}, conditionCounts: {}, raw: { price: statuses(), volume: statuses(), joint: statuses() },
    conditionalCounts: Object.fromEntries(CONDITIONALS.map(key => [key, { ...statuses(), antecedentUnknown: 0 }])),
    priceReasonsByDirection: {}, volumeReasonsByDirection: {}, alignedPriceReasons: {},
    sourceUnknownReasons: {}, byCoin: {} };
}

function ratioPass(summary, threshold) {
  return summary?.status === 'READY' && summary.meanRatio >= threshold && summary.medianRatio >= threshold;
}

function tally(diagnostics, report) {
  diagnostics.decisionPoints += 1;
  const rows = DIRECTIONS.map(direction => report.byDirection[direction]);
  const prices = rows.map(row => row.pullbackOrRetest.status);
  const volumes = rows.map(row => row.volumeExpansion.status);
  const joint = rows.map(row => row.pullbackOrRetest.status === 'PASS' && row.volumeExpansion.status === 'PASS' ? 'PASS'
    : [row.pullbackOrRetest.status, row.volumeExpansion.status].includes('UNKNOWN') ? 'UNKNOWN' : 'FAIL');
  for (const [key, values] of [['price', prices], ['volume', volumes], ['joint', joint]]) {
    diagnostics.raw[key][anyStatus(values)] += 1;
  }
  const directions = Object.values(report.timeframes).map(frame => frame.direction);
  const sourceReady = Object.values(report.source.timeframes).every(frame => frame.status === 'READY');
  const volumeReady = ['15m', '5m'].every(interval => report.timeframes[interval].volume.status === 'READY');
  const aligned = DIRECTIONS.find(direction => directions.every(value => value === direction));
  const m15 = report.timeframes['15m'].volume, m5 = report.timeframes['5m'].volume;
  const v15 = ratioPass(m15, report.policy.volume.m15MinimumRatio);
  const v5 = ratioPass(m5, report.policy.volume.m5MinimumRatio);
  const shapes = rows.some(row => row.volumeExpansion.metrics.m15Shape?.confirmed && row.volumeExpansion.metrics.m5Shape?.confirmed);
  const conditions = { sourceReady, volumeReady, allTimeframesAligned: Boolean(aligned),
    recentCandidateAfterAlignment: Boolean(aligned && report.byDirection[aligned].pullbackOrRetest.event),
    pricePass: prices.includes('PASS'), volume15Ratio: v15, volume5Ratio: v5,
    bothVolumeRatios: v15 && v5, bothDirectionalShapes: shapes,
    volumePass: volumes.includes('PASS'), alignedAndVolumePass: Boolean(aligned && report.byDirection[aligned].volumeExpansion.status === 'PASS'),
    simultaneousPass: joint.includes('PASS') };
  const conditionKnown = { sourceReady, volumeReady,
    allTimeframesAligned: sourceReady, recentCandidateAfterAlignment: sourceReady &&
      !(aligned && report.byDirection[aligned].pullbackOrRetest.status === 'UNKNOWN' && !report.byDirection[aligned].pullbackOrRetest.event),
    pricePass: anyStatus(prices) !== 'UNKNOWN',
    volume15Ratio: m15.status === 'READY', volume5Ratio: m5.status === 'READY',
    bothVolumeRatios: volumeReady, bothDirectionalShapes: volumeReady,
    volumePass: anyStatus(volumes) !== 'UNKNOWN', alignedAndVolumePass: sourceReady && volumeReady,
    simultaneousPass: anyStatus(joint) !== 'UNKNOWN' };
  for (const [name, pass] of Object.entries(conditions)) {
    diagnostics.conditions[name] ??= 0;
    diagnostics.conditionCounts[name] ??= statuses();
    diagnostics.conditionCounts[name][!conditionKnown[name] ? 'UNKNOWN' : pass ? 'PASS' : 'FAIL'] += 1;
    if (pass) diagnostics.conditions[name] += 1;
  }
  const alignedPrice = aligned ? report.byDirection[aligned].pullbackOrRetest : null;
  const pricePassingRow = rows.find(row => row.pullbackOrRetest.status === 'PASS');
  const conditionalObservations = [
    ['recentCandidateGivenAlignment', !sourceReady ? 'UNKNOWN' : aligned ? 'PASS' : 'FAIL',
      !conditionKnown.recentCandidateAfterAlignment ? 'UNKNOWN' : alignedPrice?.event ? 'PASS' : 'FAIL'],
    ['pricePassGivenRecentCandidate', !conditionKnown.recentCandidateAfterAlignment ? 'UNKNOWN'
      : alignedPrice?.event ? 'PASS' : 'FAIL', alignedPrice?.status ?? 'UNKNOWN'],
    ['jointGivenPricePass', anyStatus(prices), pricePassingRow?.volumeExpansion.status ?? 'UNKNOWN'],
  ];
  for (const [key, antecedent, consequent] of conditionalObservations) {
    if (antecedent === 'UNKNOWN') diagnostics.conditionalCounts[key].antecedentUnknown += 1;
    else if (antecedent === 'PASS') diagnostics.conditionalCounts[key][consequent] += 1;
  }
  for (const direction of DIRECTIONS) {
    const row = report.byDirection[direction];
    bump(diagnostics.priceReasonsByDirection, row.pullbackOrRetest.reason ?? row.pullbackOrRetest.status);
    bump(diagnostics.volumeReasonsByDirection, row.volumeExpansion.reason ?? row.volumeExpansion.status);
  }
  if (aligned) {
    const price = report.byDirection[aligned].pullbackOrRetest;
    bump(diagnostics.alignedPriceReasons, price.reason ?? price.status);
  }
  for (const [interval, frame] of Object.entries(report.source.timeframes)) {
    if (frame.status !== 'READY') bump(diagnostics.sourceUnknownReasons, `${interval}:${frame.reason}`);
  }
}

function finalizeDiagnostics(diag) {
  diag.passRates = Object.fromEntries(Object.entries(diag.conditionCounts).map(([key, counts]) => {
    const denominator = counts.PASS + counts.FAIL;
    const descriptiveValue = denominator ? counts.PASS / denominator : null;
    return [key, { status: counts.UNKNOWN || !denominator ? 'UNKNOWN' : 'OBSERVED',
      value: counts.UNKNOWN || !denominator ? null : descriptiveValue,
      descriptiveValue, numerator: counts.PASS, denominator, unknown: counts.UNKNOWN,
      allDecisionPoints: diag.decisionPoints,
      interpretation: 'descriptive_known_decision_frequency_not_strategy_success_probability' }];
  }));
  diag.conditionalRates = Object.fromEntries(Object.entries(diag.conditionalCounts).map(([key, counts]) => {
    const denominator = counts.PASS + counts.FAIL;
    const descriptiveValue = denominator ? counts.PASS / denominator : null;
    const unknown = counts.UNKNOWN + counts.antecedentUnknown;
    return [key, { status: unknown || !denominator ? 'UNKNOWN' : 'OBSERVED',
      value: unknown || !denominator ? null : descriptiveValue,
      descriptiveValue, numerator: counts.PASS, denominator, unknown,
      consequentUnknown: counts.UNKNOWN, antecedentUnknown: counts.antecedentUnknown,
      interpretation: 'descriptive_known_conditional_frequency_not_strategy_success_probability' }];
  }));
  diag.reasonDenominators = { priceReasonsByDirection: diag.decisionPoints * 2,
    volumeReasonsByDirection: diag.decisionPoints * 2, alignedPriceReasons: diag.conditions.allTimeframesAligned ?? 0 };
  for (const child of Object.values(diag.byCoin)) finalizeDiagnostics(child);
  return diag;
}

function forwardOutcomes(raw5m, signal) {
  return Object.fromEntries(Object.entries(HORIZONS).map(([horizon, horizonMs]) => [horizon,
    evaluateForwardOutcome(raw5m, { coin: signal.coin, asOf: signal.asOf, direction: signal.direction, atr: signal.atr, horizonMs })]));
}

function replayPeriod(prepared, coins, period, phase, onProgress) {
  const diagnostics = Object.fromEntries(VALIDATION_CANDIDATES.map(candidate => [candidate.id, newDiagnostics()]));
  const rawMethods = Object.fromEntries(METHOD_KEYS.map(key => [key, { ...statuses(),
    directionalDecisionPoints: 0, reasons: {}, emittedSignals: 0 }]));
  const opportunities = [];
  let ignoredDuringEmbargo = 0;
  for (const coin of coins) {
    for (const candidate of VALIDATION_CANDIDATES) diagnostics[candidate.id].byCoin[coin] = newDiagnostics();
    if (!prepared[coin] || !period || period.endTime <= period.startTime) continue;
    const item = prepared[coin];
    const trackers = {};
    let active = null, busyUntil = -1;
    for (let asOf = period.startTime; asOf < period.endTime; asOf += STEP) {
      const windows = windowsAt(item.frames, asOf);
      const reports = {}, observed = {};
      let firstPassing = null;
      for (const candidate of VALIDATION_CANDIDATES) {
        const report = buildSetupAnalysis(windows, { coin, asOf }, candidate.overrides);
        reports[candidate.id] = report;
        tally(diagnostics[candidate.id], report);
        tally(diagnostics[candidate.id].byCoin[coin], report);
        const directions = Object.fromEntries(Object.entries(report.timeframes).map(([key, value]) => [key, value.direction]));
        const last5m = last5mAt(windows, report, coin);
        for (const direction of DIRECTIONS) {
          const row = report.byDirection[direction];
          if (!firstPassing && row.pullbackOrRetest.status === 'PASS') firstPassing = { direction, candidateId: candidate.id, price: row.pullbackOrRetest };
          for (const method of SEQUENTIAL_METHODS) {
            const key = `${candidate.id}/${method.id}`;
            const trackerKey = `${key}/${direction}`;
            trackers[trackerKey] ??= createConfirmationTracker({ coin, direction, policy: report.policy, method });
            let output = trackers[trackerKey].observe({ asOf, price: row.pullbackOrRetest,
              volume: row.volumeExpansion, directions, last5m, closed5m: last5m ? [last5m] : [] });
            // Each phase starts with empty event state. Missing pre-period
            // leading-volume evidence must not become a known missed trade.
            if (method.order === 'volume_then_price' && asOf < period.startTime + method.windowMs && !output.signal) {
              output = { ...output, status: 'UNKNOWN', reason: 'pre_period_volume_history_not_observed' };
            }
            observed[trackerKey] = output;
            rawMethods[key].directionalDecisionPoints += 1;
            rawMethods[key][output.status] += 1;
            bump(rawMethods[key].reasons, output.reason ?? output.status);
            if (output.signal) rawMethods[key].emittedSignals += 1;
          }
        }
      }
      if (active && asOf >= active.detectionEndTime) active = null;
      if (!active && asOf < busyUntil) {
        if (firstPassing) ignoredDuringEmbargo += 1;
        continue;
      }
      const atr = firstPassing || active ? evaluationAtr(windows, reports.baseline) : null;
      if (!active && firstPassing) {
        const pricePassCandidates = VALIDATION_CANDIDATES.filter(candidate =>
          reports[candidate.id].byDirection[firstPassing.direction].pullbackOrRetest.status === 'PASS').map(candidate => candidate.id);
        active = { id: `${coin}:${asOf}:${firstPassing.direction}`, coin, direction: firstPassing.direction, asOf, atr,
          phase, firstPricePassCandidates: pricePassCandidates, firstPriceEvent: firstPassing.price.event,
          detectionEndTime: Math.min(asOf + MAX_HORIZON, period.endTime), reservedUntil: asOf + MAX_HORIZON,
          // The common reference is always the first union price opportunity,
          // never retrospectively chosen using favorable future returns.
          methods: Object.fromEntries(METHOD_KEYS.map(key => [key, { signal: null, firstUnknownTime: null }])),
          priceOnlyByCandidate: {} };
        opportunities.push(active);
        busyUntil = active.reservedUntil;
      }
      if (!active) continue;
      for (const candidate of VALIDATION_CANDIDATES) {
        const price = reports[candidate.id].byDirection[active.direction].pullbackOrRetest;
        if (price.status === 'PASS' && !active.priceOnlyByCandidate[candidate.id]) {
          active.priceOnlyByCandidate[candidate.id] = { coin, direction: active.direction, asOf, atr, event: price.event, kind: price.kind };
          active.reservedUntil = Math.max(active.reservedUntil, asOf + MAX_HORIZON);
        }
        for (const method of SEQUENTIAL_METHODS) {
          const key = `${candidate.id}/${method.id}`;
          const result = observed[`${key}/${active.direction}`];
          const target = active.methods[key];
          if (result.status === 'UNKNOWN') target.firstUnknownTime ??= asOf;
          if (result.signal && !target.signal) {
            target.signal = { ...result.signal, coin, direction: active.direction, atr };
            active.reservedUntil = Math.max(active.reservedUntil, asOf + MAX_HORIZON);
          }
        }
      }
      busyUntil = active.reservedUntil;
    }
    onProgress?.({ phase, coin, decisionPoints: diagnostics.baseline.byCoin[coin].decisionPoints });
  }
  // No future outcome exists in the tracker/replay loop above. Only after
  // decisions have been frozen is forward data used for measurement.
  for (const opportunity of opportunities) {
    const raw = prepared[opportunity.coin].raw5m;
    opportunity.referenceOutcomes = forwardOutcomes(raw, opportunity);
    for (const target of Object.values(opportunity.methods)) {
      if (target.signal) target.signal.outcomes = forwardOutcomes(raw, target.signal);
    }
    for (const signal of Object.values(opportunity.priceOnlyByCandidate)) signal.outcomes = forwardOutcomes(raw, signal);
  }
  const holdoutDays = phase === 'holdout' && period ? (period.endTime - period.startTime) / DAY : null;
  const methodMetrics = Object.fromEntries(METHOD_KEYS.map(key => [key,
    Object.fromEntries(Object.keys(HORIZONS).map(horizon => {
      const summary = summarizeMethod({ opportunities, methodId: key, horizon, holdoutDays });
      for (const coin of coins) {
        summary.byCoin[coin] ??= summarizeMethod({ opportunities: [], methodId: key, horizon, holdoutDays });
      }
      return [horizon, summary];
    }))]));
  return { period, decisionPoints: diagnostics.baseline.decisionPoints, opportunities, ignoredDuringEmbargo,
    diagnostics: Object.fromEntries(Object.entries(diagnostics).map(([key, value]) => [key, finalizeDiagnostics(value)])),
    rawMethods, methodMetrics };
}

function nearestEvidence(rows, anchor, field, radiusMs) {
  const start = anchor - radiusMs, end = anchor + radiusMs;
  const beforeRows = rows.filter(row => row.asOf >= start && row.asOf < anchor);
  const afterRows = rows.filter(row => row.asOf > anchor && row.asOf <= end);
  const complete = selected => selected.length === radiusMs / STEP &&
    selected.every(row => row.volumeStatus !== 'UNKNOWN');
  const beforeComplete = complete(beforeRows), afterComplete = complete(afterRows);
  const anchorRow = rows.find(row => row.asOf === anchor);
  const evidence = new Map();
  for (const row of rows) {
    const value = row.components[field];
    if (!value) continue;
    const time = field.startsWith('m15') ? row.m15.availableAt : row.asOf;
    if (time != null && time >= start && time <= end) evidence.set(time, time);
  }
  const times = [...evidence.keys()].sort((a, b) => a - b);
  const before = times.filter(time => time < anchor).at(-1) ?? null;
  const after = times.find(time => time > anchor) ?? null;
  return { atAnchor: !anchorRow || anchorRow.volumeStatus === 'UNKNOWN' ? null : times.includes(anchor),
    previousStatus: beforeComplete ? before == null ? 'NOT_OBSERVED' : 'OBSERVED' : 'UNKNOWN',
    nextStatus: afterComplete ? after == null ? 'NOT_OBSERVED' : 'OBSERVED' : 'UNKNOWN',
    previousMinutes: !beforeComplete || before == null ? null : (before - anchor) / 60_000,
    nextMinutes: !afterComplete || after == null ? null : (after - anchor) / 60_000,
    previousAt: beforeComplete ? before : null, nextAt: afterComplete ? after : null,
    absenceMeaning: 'no_matching_completed_evidence_in_this_observation_window_not_proof_of_permanent_absence' };
}

function lagDiagnostics(prepared, opportunities, upper) {
  return opportunities.map(opportunity => {
    const { coin, direction, asOf } = opportunity;
    const item = prepared[coin];
    const rows = [];
    for (let time = asOf - MAX_HORIZON; time <= asOf + MAX_HORIZON; time += STEP) {
      if (time < 0 || time > upper) continue;
      const windows = windowsAt(item.frames, time);
      const report = buildSetupAnalysis(windows, { coin, asOf: time });
      const volume = report.byDirection[direction].volumeExpansion;
      const price = report.byDirection[direction].pullbackOrRetest;
      const m15 = report.timeframes['15m'].volume, m5 = report.timeframes['5m'].volume;
      const m15Ratio = m15.status === 'READY' ? ratioPass(m15, report.policy.volume.m15MinimumRatio) : null;
      const m5Ratio = m5.status === 'READY' ? ratioPass(m5, report.policy.volume.m5MinimumRatio) : null;
      const m15Shape = volume.metrics.m15Shape?.confirmed ?? null;
      const m5Shape = volume.metrics.m5Shape?.confirmed ?? null;
      rows.push({ asOf: time, offsetMinutes: (time - asOf) / 60_000,
        priceStatus: price.status, priceReason: price.reason,
        confirmationDistanceAtr: price.metrics.confirmationDistanceAtr ?? null,
        m5ConfirmationDistanceAtr: price.metrics.m5ConfirmationDistanceAtr ?? null,
        volumeStatus: volume.status, volumeReason: volume.reason,
        m15: { status: m15.status, availableAt: m15.lastCloseTime == null ? null : m15.lastCloseTime + 1,
          meanRatio: m15.meanRatio, medianRatio: m15.medianRatio },
        m5: { status: m5.status, availableAt: m5.lastCloseTime == null ? null : m5.lastCloseTime + 1,
          meanRatio: m5.meanRatio, medianRatio: m5.medianRatio },
        components: { m15Ratio, m5Ratio, m15Shape, m5Shape,
          m15RatioAndShape: m15Ratio == null || m15Shape == null ? null : m15Ratio && m15Shape,
          m5RatioAndShape: m5Ratio == null || m5Shape == null ? null : m5Ratio && m5Shape,
          fullVolume: volume.status === 'UNKNOWN' ? null : volume.status === 'PASS' } });
    }
    const fields = ['m15Ratio', 'm5Ratio', 'm15Shape', 'm5Shape', 'm15RatioAndShape', 'm5RatioAndShape', 'fullVolume'];
    const unknownRows = rows.filter(row => row.volumeStatus === 'UNKNOWN').length;
    const expectedRows = 2 * MAX_HORIZON / STEP + 1;
    return { id: opportunity.id, coin, direction, phase: opportunity.phase, priceAsOf: asOf,
      firstPricePassCandidates: opportunity.firstPricePassCandidates,
      firstPriceEvent: opportunity.firstPriceEvent,
      referenceOutcomes: opportunity.referenceOutcomes,
      descriptiveOnly: true, usedForSignalDecisions: false, unknownRows,
      expectedRows, observedRows: rows.length, windowComplete: rows.length === expectedRows && unknownRows === 0,
      observationStatus: unknownRows || rows.length !== expectedRows ? 'UNKNOWN' : 'OBSERVED',
      nearestWithin60m: Object.fromEntries(fields.map(field => [field, nearestEvidence(rows, asOf, field, HOUR)])),
      nearestFullVolumeWithin240m: nearestEvidence(rows, asOf, 'fullVolume', MAX_HORIZON),
      timeline: rows };
  });
}

/** Reuse saved completed candles; never fetch exchange data or change policy.
 * Candidate/window grids are declared before replay and no winner is selected. */
export function runSequentialResearch(dataset, options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      Object.keys(options).some(key => !['coins', 'onProgress'].includes(key))) throw new TypeError('unsupported_sequential_research_options');
  if (Object.hasOwn(options, 'onProgress') && typeof options.onProgress !== 'function') throw new TypeError('invalid_research_progress_callback');
  const coins = options.coins ?? [...COINS];
  if (!Array.isArray(coins) || !coins.length || new Set(coins).size !== coins.length || coins.some(coin => !COINS.includes(coin))) {
    throw new TypeError('coins_must_be_a_unique_nonempty_subset_of_supported_markets');
  }
  const { prepared, coverage, split, metadataReasons } = prepare(dataset, coins);
  const training = replayPeriod(prepared, coins, split.training, 'training', options.onProgress);
  const holdout = replayPeriod(prepared, coins, split.holdout, 'holdout', options.onProgress);
  const insufficientData = [...metadataReasons];
  if (!coverage.commonPeriod) insufficientData.push('no_common_evaluable_period');
  if (coverage.unavailableCoins.length) insufficientData.push('one_or_more_requested_coins_unavailable');
  if (split.holdoutDays < 14) insufficientData.push('holdout_shorter_than_14_days');
  if ([training, holdout].some(period => Object.keys(period.diagnostics.baseline.sourceUnknownReasons).length)) {
    insufficientData.push('unknown_decision_windows_present');
  }
  if (Object.values(holdout.methodMetrics).some(metrics => metrics['4h'].evidenceStatus !== 'EVALUABLE')) {
    insufficientData.push('one_or_more_methods_have_insufficient_or_incomplete_holdout_evidence');
  }
  insufficientData.push('chronological_holdout_already_inspected_new_unseen_validation_required');
  const events = [...training.opportunities, ...holdout.opportunities];
  return { schemaVersion: 1, researchVersion: 'setup-sequential-research-v1',
    executionStatus: 'COMPLETED', status: 'UNKNOWN', analysisOnly: true,
    thresholdsApproved: false, appliedToTrading: false, source: dataset?.source ?? 'UNKNOWN',
    candidatePolicies: VALIDATION_CANDIDATES, methods: SEQUENTIAL_METHODS,
    horizons: HORIZONS, coverage, split, training, holdout,
    lagDiagnostics: lagDiagnostics(prepared, events, coverage.observationUpperBound),
    insufficientData, selection: { selectedMethod: null, selectedCandidate: null,
      decision: 'RETAIN_EXISTING_POLICY_RESEARCH_ONLY', evidenceStatus: 'UNKNOWN' },
    methodology: {
      implementation: 'unchanged_buildSetupAnalysis_on_250_completed_bars_per_timeframe',
      noFutureInputs: '5m_decisions_use_only_candles_closed_before_asOf_future_measurement_in_separate_pass',
      stagedDecisionTime: 'later_confirmation_time_never_backdated_to_price_or_volume_seed',
      priceThenVolume: 'freeze_original_event_wait_15_30_60m_cancel_invalid_extended_misaligned_new_touch_or_unknown_state',
      volumeThenPrice: 'latest_same_direction_volume_after_touch_followed_by_first_price_PASS_for_same_event',
      stageExpiry: 'configured_wait_and_original_touch_close_plus_60m_both_apply_no_refresh_by_repeated_price_PASS',
      waitingPriceGuard: 'price_then_volume_cancels_return_into_positive_touch_band_in_addition_to_adverse_and_extension_guards',
      phaseInitialization: 'event_state_reset_at_each_period_leading_volume_lookback_not_observed_is_UNKNOWN_until_complete',
      entry: 'next_5m_open_at_actual_confirmation_time_no_fees_or_execution_simulation',
      evaluationAtr: 'last_14_completed_15m_true_ranges_with_prior_close_at_each_actual_decision',
      eventAtr: 'original_event_ATR_is_frozen_only_for_setup_safety_guards',
      barriers: 'plus_1_evaluation_ATR_target_minus_1_evaluation_ATR_stop_first_hit',
      falseSignalRate: 'STOP_FIRST_divided_by_TARGET_FIRST_plus_STOP_FIRST_exclude_timeout_ambiguous_unknown',
      missedOpportunityRate: 'common_reference_TARGET_FIRST_without_same_direction_signal_by_target_bar_open',
      opportunityUniverse: 'first_union_price_PASS_across_9_existing_threshold_candidates_not_all_market_turns',
      clustering: 'shared_4h_detection_window_and_embargo_until_last_accepted_signal_plus_4h',
      censoring: 'missing_before_target_or_target_after_detection_window_without_timely_signal_is_UNKNOWN',
      excursionWindow: 'entire_fixed_1h_or_4h_period_even_after_first_barrier_not_realized_PnL_or_drawdown',
      ambiguousBar: 'both_barriers_in_one_5m_bar_UNKNOWN_order_unless_opening_gap_resolves_first',
      sampleMinimums: 'rates_and_excursion_evidence_UNKNOWN_below_30_observations_holdout_also_requires_14_days',
      minimumsAreNotSignificanceTests: true,
      noStrategySelection: true,
      holdoutCaveat: 'previous_2026_12_06_results_were_seen_this_is_exploratory_not_new_out_of_sample_proof',
      lagCaveat: 'future_lags_are_descriptive_only_not_inputs_15m_evidence_deduplicated_by_actual_close_time',
      dependence: '5m_15m_volumes_overlap_repeated_decisions_and_cross_coin_events_are_not_independent_samples',
    } };
}
