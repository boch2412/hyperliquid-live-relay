import { buildSetupAnalysis } from "./setup-analysis.js";
import { TIMEFRAMES, EMA_CANDLE_COUNT } from "./ema-analysis.js";

// Research-only replay. These constants never enter an API trading gate.
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const STEP = TIMEFRAMES["5m"];
const MAX_HORIZON = TIMEFRAMES["4h"];
const HORIZONS = Object.freeze({ "1h": TIMEFRAMES["1h"], "4h": MAX_HORIZON });
const COINS = Object.freeze(["BTC", "SUI", "SOL", "HYPE", "NEAR"]);

function deepFreeze(value) {
  for (const child of Object.values(value)) {
    if (child && typeof child === "object") deepFreeze(child);
  }
  return Object.freeze(value);
}

export const VALIDATION_DEFAULTS = deepFreeze({
  coins: [...COINS], trainingFraction: 0.7, decisionStepMs: STEP,
  horizons: { ...HORIZONS }, primaryHorizon: "4h", purgeMs: MAX_HORIZON,
  clusterDetectionMs: MAX_HORIZON, minTrainingSignals: 30,
  minHoldoutSignals: 30, minHoldoutSignalsPerCoin: 5, minHoldoutDays: 14,
});

export const VALIDATION_CANDIDATES = deepFreeze([
  { id: "baseline", overrides: {} },
  { id: "touch_0_15", overrides: { touchBandAtr: 0.15 } },
  { id: "touch_0_35", overrides: { touchBandAtr: 0.35 } },
  { id: "distance_0_75", overrides: { maxConfirmationDistanceAtr: 0.75 } },
  { id: "distance_1_25", overrides: { maxConfirmationDistanceAtr: 1.25 } },
  { id: "volume_15m_1_25", overrides: { volume: { m15MinimumRatio: 1.25 } } },
  { id: "volume_15m_1_75", overrides: { volume: { m15MinimumRatio: 1.75 } } },
  { id: "volume_5m_1_0", overrides: { volume: { m5MinimumRatio: 1 } } },
  { id: "volume_5m_1_4", overrides: { volume: { m5MinimumRatio: 1.4 } } },
]);

function number(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" ||
      !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function time(value) {
  const parsed = number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function collectionTime(value) {
  const parsed = time(value);
  if (parsed != null) return parsed;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  const result = Date.parse(value);
  return Number.isSafeInteger(result) && result >= 0 ? result : null;
}

function lowerBound(rows, t) {
  let left = 0;
  let right = rows.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (rows[mid].t < t) left = mid + 1;
    else right = mid;
  }
  return left;
}

function indexedRows(input) {
  if (!Array.isArray(input)) return { rows: [], malformed: [], absent: true };
  const rows = [];
  const malformed = [];
  for (const raw of input) {
    const t = time(raw?.t);
    if (t == null) malformed.push(raw);
    else rows.push({ t, raw });
  }
  rows.sort((a, b) => a.t - b.t);
  return { rows, malformed, absent: false };
}

function candleWindow(index, interval, asOf) {
  if (index.absent) return undefined;
  const duration = TIMEFRAMES[interval];
  const boundary = Math.floor(asOf / duration) * duration;
  const first = lowerBound(index.rows, boundary - EMA_CANDLE_COUNT * duration);
  const last = lowerBound(index.rows, boundary);
  // Preserve bad timestamps and conflicting duplicates for the production
  // validator. Filtering them away would turn UNKNOWN data into valid data.
  return [...index.rows.slice(first, last).map(item => item.raw), ...index.malformed];
}

function normalizedForwardCandle(raw, coin) {
  const t = time(raw?.t);
  const closeTime = time(raw?.T);
  const values = [raw?.o, raw?.h, raw?.l, raw?.c].map(number);
  const [open, high, low, close] = values;
  if (t == null || t % STEP !== 0 || closeTime !== t + STEP - 1 ||
      raw?.s !== coin || raw?.i !== "5m" ||
      values.some(value => value == null || value <= 0) ||
      high < Math.max(open, low, close) || low > Math.min(open, high, close)) return null;
  return { t, closeTime, open, high, low, close };
}

function forwardIndex(candles, coin) {
  const rows = new Map();
  const invalid = new Set();
  let unplacedInvalid = false;
  if (!Array.isArray(candles)) return { rows, invalid, unplacedInvalid: true };
  for (const raw of candles) {
    const t = time(raw?.t);
    if (t == null) { unplacedInvalid = true; continue; }
    const normalized = normalizedForwardCandle(raw, coin);
    if (!normalized) { invalid.add(t); continue; }
    const prior = rows.get(t);
    if (prior && Object.keys(normalized).some(key => normalized[key] !== prior[key])) invalid.add(t);
    else if (!prior) rows.set(t, normalized);
  }
  return { rows, invalid, unplacedInvalid };
}

function unknownOutcome(reason, extra = {}) {
  return { status: "UNKNOWN", reason, label: null, entryTime: null, entryPrice: null,
    horizonMs: null, completionTime: null, firstBarrierTime: null, atr: null,
    mfeAtr: null, maeAtr: null, mfePct: null, maePct: null,
    terminalReturnAtr: null, terminalReturnPct: null, ...extra };
}

function outcomeFromIndex(index, { asOf, direction, atr, horizonMs }) {
  const t = time(asOf);
  const unit = number(atr);
  if (t == null || t % STEP !== 0 || !["LONG", "SHORT"].includes(direction) ||
      !(unit > 0) || !Number.isSafeInteger(horizonMs) || horizonMs < STEP || horizonMs % STEP !== 0) {
    return unknownOutcome("invalid_outcome_context");
  }
  const context = { entryTime: t, horizonMs, completionTime: t + horizonMs - 1, atr: unit };
  if (!Number.isSafeInteger(context.completionTime)) return unknownOutcome("invalid_outcome_context", context);
  if (index.unplacedInvalid) return unknownOutcome("unplaced_invalid_forward_candle", context);
  const future = [];
  for (let current = t; current < t + horizonMs; current += STEP) {
    if (index.invalid.has(current)) return unknownOutcome("invalid_forward_candle", context);
    const row = index.rows.get(current);
    if (!row) return unknownOutcome("incomplete_forward_horizon", context);
    future.push(row);
  }
  const entry = future[0].open;
  const sign = direction === "LONG" ? 1 : -1;
  let favorable = 0;
  let adverse = 0;
  let label = "TIMEOUT";
  let firstBarrierTime = null;
  for (const row of future) {
    const best = sign > 0 ? row.high - entry : entry - row.low;
    const worst = sign > 0 ? entry - row.low : row.high - entry;
    favorable = Math.max(favorable, best);
    adverse = Math.max(adverse, worst);
    if (firstBarrierTime != null) continue;
    // A gap through a barrier is known to occur at the opening print; only
    // subsequent high/low crossings within one candle have unknown ordering.
    const opening = sign * (row.open - entry);
    if (opening >= unit) label = "TARGET_FIRST";
    else if (opening <= -unit) label = "STOP_FIRST";
    else if (best >= unit && worst >= unit) label = "AMBIGUOUS";
    else if (best >= unit) label = "TARGET_FIRST";
    else if (worst >= unit) label = "STOP_FIRST";
    else continue;
    firstBarrierTime = row.t;
  }
  const terminal = sign * (future.at(-1).close - entry);
  const metrics = { mfeAtr: favorable / unit, maeAtr: adverse / unit,
    mfePct: favorable / entry * 100, maePct: adverse / entry * 100,
    terminalReturnAtr: terminal / unit, terminalReturnPct: terminal / entry * 100 };
  if (!Object.values(metrics).every(Number.isFinite)) return unknownOutcome("non_finite_outcome", context);
  return { status: "READY", reason: null, label, entryPrice: entry, firstBarrierTime,
    ...context, ...metrics };
}

/** Measure one causal decision from the next 5m opening print. No fees or
 * execution simulation is implied; MFE/MAE span the entire fixed horizon. */
export function evaluateForwardOutcome(candles5m, context = {}) {
  return outcomeFromIndex(forwardIndex(candles5m, context.coin), context);
}

function evaluationAtr(candles15m, asOf) {
  // Independent of the candidate's chosen touch/breakout event: the last 14
  // completed 15m true ranges, with the preceding close, at the decision.
  const boundary = Math.floor(asOf / TIMEFRAMES["15m"]) * TIMEFRAMES["15m"];
  const selected = new Map();
  for (const raw of candles15m ?? []) {
    const t = time(raw?.t);
    if (t != null && t >= boundary - 15 * TIMEFRAMES["15m"] && t < boundary) selected.set(t, raw);
  }
  let previous = null;
  let atr = 0;
  let count = 0;
  for (let t = boundary - 15 * TIMEFRAMES["15m"]; t < boundary; t += TIMEFRAMES["15m"]) {
    const row = selected.get(t);
    if (!row) return null;
    const [high, low, close] = [row.h, row.l, row.c].map(number);
    if (![high, low, close].every(value => value != null && value > 0)) return null;
    if (previous != null) {
      const tr = Math.max(high - low, Math.abs(high - previous), Math.abs(low - previous));
      count += 1;
      atr += (tr - atr) / count;
    }
    previous = close;
  }
  return count === 14 && Number.isFinite(atr) && atr > 0 ? atr : null;
}

function distribution(values) {
  const clean = values.filter(value => typeof value === "number" && Number.isFinite(value)).sort((a, b) => a - b);
  if (!clean.length) return { count: 0, mean: null, median: null, p90: null };
  const mean = clean.reduce((acc, value, i) => acc + (value - acc) / (i + 1), 0);
  const quantile = q => {
    const position = (clean.length - 1) * q;
    const lower = Math.floor(position);
    const upper = Math.ceil(position);
    return clean[lower] + (clean[upper] - clean[lower]) * (position - lower);
  };
  return { count: clean.length, mean, median: quantile(0.5), p90: quantile(0.9) };
}

function metricFor(opportunities, candidateId, channel, horizon) {
  const signals = opportunities.map(opportunity => opportunity.candidates[candidateId][channel]).filter(Boolean);
  const outcomes = signals.map(signal => signal.outcomes[horizon]);
  const count = label => outcomes.filter(outcome => outcome.label === label).length;
  const targetFirst = count("TARGET_FIRST");
  const stopFirst = count("STOP_FIRST");
  const timeout = count("TIMEOUT");
  const ambiguous = count("AMBIGUOUS");
  const unknown = outcomes.filter(outcome => outcome.status !== "READY").length;
  const resolvedSignals = targetFirst + stopFirst;
  const successfulOpportunities = opportunities.filter(opportunity => opportunity.outcomes[horizon].label === "TARGET_FIRST");
  const capturedInTime = opportunity => {
    const signal = opportunity.candidates[candidateId][channel];
    return signal != null && signal.asOf <= opportunity.outcomes[horizon].firstBarrierTime;
  };
  const unknownBeforeTarget = opportunity => {
    const firstUnknown = opportunity.candidates[candidateId].firstUnknownTime[channel];
    const targetTime = opportunity.outcomes[horizon].firstBarrierTime;
    return (firstUnknown != null && firstUnknown <= targetTime) || targetTime >= opportunity.detectionEndTime;
  };
  const unknownSuccessfulOpportunities = successfulOpportunities.filter(opportunity =>
    !capturedInTime(opportunity) && unknownBeforeTarget(opportunity)).length;
  const evaluatedSuccessfulOpportunities = successfulOpportunities.length - unknownSuccessfulOpportunities;
  const missedOpportunities = successfulOpportunities.filter(opportunity =>
    !capturedInTime(opportunity) && !unknownBeforeTarget(opportunity)).length;
  const capturedSuccessfulOpportunities = successfulOpportunities.filter(capturedInTime).length;
  const lateDetectedSuccessfulOpportunities = successfulOpportunities.filter(opportunity =>
    opportunity.candidates[candidateId][channel] != null && !capturedInTime(opportunity)).length;
  const censoredSuccessfulOpportunities = successfulOpportunities.filter(opportunity =>
    !capturedInTime(opportunity) && opportunity.outcomes[horizon].firstBarrierTime >= opportunity.detectionEndTime).length;
  const known = outcomes.filter(outcome => outcome.status === "READY");
  return { signalCount: signals.length, measuredSignals: known.length, resolvedSignals,
    targetFirst, stopFirst, timeout, ambiguous, unknown,
    falseSignalRate: resolvedSignals ? stopFirst / resolvedSignals : null,
    successRate: resolvedSignals ? targetFirst / resolvedSignals : null,
    unsuccessfulIncludingTimeoutRate: targetFirst + stopFirst + timeout
      ? (stopFirst + timeout) / (targetFirst + stopFirst + timeout) : null,
    timeoutRate: known.length ? timeout / known.length : null,
    ambiguityRate: known.length ? ambiguous / known.length : null,
    successfulOpportunities: successfulOpportunities.length, evaluatedSuccessfulOpportunities,
    capturedSuccessfulOpportunities, unknownSuccessfulOpportunities,
    lateDetectedSuccessfulOpportunities, censoredSuccessfulOpportunities, missedOpportunities,
    missedOpportunityRate: evaluatedSuccessfulOpportunities ? missedOpportunities / evaluatedSuccessfulOpportunities : null,
    mfeAtr: distribution(known.map(outcome => outcome.mfeAtr)),
    maeAtr: distribution(known.map(outcome => outcome.maeAtr)),
    mfePct: distribution(known.map(outcome => outcome.mfePct)),
    maePct: distribution(known.map(outcome => outcome.maePct)),
    terminalReturnPct: distribution(known.map(outcome => outcome.terminalReturnPct)),
    byDirection: Object.fromEntries(["LONG", "SHORT"].map(direction => [direction,
      signals.filter(signal => signal.direction === direction).length])),
    byKind: signals.reduce((counts, signal) => {
      counts[signal.kind ?? "UNKNOWN"] = (counts[signal.kind ?? "UNKNOWN"] ?? 0) + 1;
      return counts;
    }, {}) };
}

function candidateSummary(opportunities, candidateId, coins, rawCounts) {
  const channels = rows => Object.fromEntries(["priceOnly", "joint"].map(channel => [channel,
    { byHorizon: Object.fromEntries(Object.keys(HORIZONS).map(horizon => [horizon,
      metricFor(rows, candidateId, channel, horizon)])) } ]));
  return { ...channels(opportunities), rawDecisionCounts: rawCounts[candidateId],
    byCoin: Object.fromEntries(coins.map(coin => [coin,
      channels(opportunities.filter(opportunity => opportunity.coin === coin))])) };
}

function newCounts() {
  const statuses = () => ({ PASS: 0, FAIL: 0, UNKNOWN: 0 });
  return { decisionPoints: 0, priceOnly: statuses(), volumeOnly: statuses(), joint: statuses() };
}

function statusAny(values) {
  return values.includes("PASS") ? "PASS" : values.includes("UNKNOWN") ? "UNKNOWN" : "FAIL";
}

function decision(report) {
  const byDirection = {};
  for (const direction of ["LONG", "SHORT"]) {
    const row = report.byDirection[direction];
    const priceOnly = row.pullbackOrRetest.status;
    const volumeOnly = row.volumeExpansion.status;
    const joint = priceOnly === "PASS" && volumeOnly === "PASS" ? "PASS"
      : priceOnly === "UNKNOWN" || volumeOnly === "UNKNOWN" ? "UNKNOWN" : "FAIL";
    byDirection[direction] = { priceOnly, volumeOnly, joint, kind: row.pullbackOrRetest.kind,
      event: row.pullbackOrRetest.event };
  }
  return { byDirection,
    priceOnly: statusAny(Object.values(byDirection).map(row => row.priceOnly)),
    volumeOnly: statusAny(Object.values(byDirection).map(row => row.volumeOnly)),
    joint: statusAny(Object.values(byDirection).map(row => row.joint)) };
}

function buildSignal(coin, asOf, direction, observed, atr, future) {
  return { coin, asOf, direction, kind: observed.kind, atr,
    eventTouchTime: observed.event?.touchOpenTime ?? null,
    eventAtr: observed.event?.atr ?? null,
    eventLevel: observed.event?.level ?? null,
    eventReferenceCloseTime: observed.event?.referenceCloseTime ?? null,
    outcomes: Object.fromEntries(Object.entries(HORIZONS).map(([horizon, horizonMs]) => [horizon,
      outcomeFromIndex(future, { asOf, direction, atr, horizonMs })])) };
}

function replayPeriod(prepared, coins, period, { includeEvents }) {
  const opportunities = [];
  const rawCounts = Object.fromEntries(VALIDATION_CANDIDATES.map(candidate => [candidate.id, newCounts()]));
  const dataQuality = { decisionPoints: 0, readyPoints: 0, unknownPoints: 0,
    priceUnknownPoints: 0, volumeUnknownPoints: 0, reasons: {}, byCoin: {} };
  const perCoinRaw = Object.fromEntries(coins.map(coin => [coin,
    Object.fromEntries(VALIDATION_CANDIDATES.map(candidate => [candidate.id, newCounts()]))]));
  let ignoredDuringEmbargo = 0;
  for (const coin of coins) {
    const item = prepared[coin];
    const quality = { decisionPoints: 0, readyPoints: 0, unknownPoints: 0,
      priceUnknownPoints: 0, volumeUnknownPoints: 0 };
    dataQuality.byCoin[coin] = quality;
    if (!item || !period || period.endTime <= period.startTime) continue;
    let active = null;
    let busyUntil = -1;
    for (let asOf = period.startTime; asOf < period.endTime; asOf += STEP) {
      const windows = Object.fromEntries(Object.entries(item.frames).map(([interval, index]) =>
        [interval, candleWindow(index, interval, asOf)]));
      const reports = {};
      const decisions = {};
      for (const candidate of VALIDATION_CANDIDATES) {
        // The implementation under test is reused directly for every policy.
        reports[candidate.id] = buildSetupAnalysis(windows, { coin, asOf }, candidate.overrides);
        decisions[candidate.id] = decision(reports[candidate.id]);
        for (const counts of [rawCounts[candidate.id], perCoinRaw[coin][candidate.id]]) {
          counts.decisionPoints += 1;
          for (const channel of ["priceOnly", "volumeOnly", "joint"]) {
            counts[channel][decisions[candidate.id][channel]] += 1;
          }
        }
      }
      const source = reports.baseline.source.timeframes;
      const failures = Object.entries(source).filter(([, frame]) => frame.status !== "READY");
      const volumeFailures = ["15m", "5m"].map(interval => [interval, reports.baseline.timeframes[interval].volume])
        .filter(([, volume]) => volume.status !== "READY");
      dataQuality.decisionPoints += 1;
      quality.decisionPoints += 1;
      if (failures.length || volumeFailures.length) {
        dataQuality.unknownPoints += 1;
        quality.unknownPoints += 1;
        if (failures.length) { dataQuality.priceUnknownPoints += 1; quality.priceUnknownPoints += 1; }
        if (volumeFailures.length) { dataQuality.volumeUnknownPoints += 1; quality.volumeUnknownPoints += 1; }
        for (const [interval, frame] of failures) {
          const reason = `${coin}:${interval}:${frame.reason ?? "unavailable"}`;
          dataQuality.reasons[reason] = (dataQuality.reasons[reason] ?? 0) + 1;
        }
        for (const [interval, volume] of volumeFailures) {
          const reason = `${coin}:${interval}:volume:${volume.reason ?? "unavailable"}`;
          dataQuality.reasons[reason] = (dataQuality.reasons[reason] ?? 0) + 1;
        }
      } else {
        dataQuality.readyPoints += 1;
        quality.readyPoints += 1;
      }
      if (active && asOf >= active.detectionEndTime) active = null;
      const firstPassing = VALIDATION_CANDIDATES.flatMap(candidate => ["LONG", "SHORT"].map(direction =>
        ({ candidateId: candidate.id, direction, observed: decisions[candidate.id].byDirection[direction] })))
        .find(row => row.observed.priceOnly === "PASS");
      if (!active && asOf < busyUntil) {
        if (firstPassing) ignoredDuringEmbargo += 1;
        continue;
      }
      const atr = firstPassing || active ? evaluationAtr(windows["15m"], asOf) : null;
      if (!active && firstPassing) {
        const initial = buildSignal(coin, asOf, firstPassing.direction, firstPassing.observed, atr, item.future);
        active = { id: `${coin}:${asOf}:${firstPassing.direction}`, coin, direction: firstPassing.direction,
          asOf, atr, detectionEndTime: Math.min(asOf + MAX_HORIZON, period.endTime),
          reservedUntil: asOf + MAX_HORIZON, outcomes: initial.outcomes,
          candidates: Object.fromEntries(VALIDATION_CANDIDATES.map(candidate => [candidate.id,
            { priceOnly: null, joint: null, unknownObservations: { priceOnly: 0, joint: 0 },
              firstUnknownTime: { priceOnly: null, joint: null } }])) };
        opportunities.push(active);
        busyUntil = active.reservedUntil;
      }
      if (!active) continue;
      for (const candidate of VALIDATION_CANDIDATES) {
        const observed = decisions[candidate.id].byDirection[active.direction];
        for (const channel of ["priceOnly", "joint"]) {
          if (observed[channel] === "UNKNOWN") {
            active.candidates[candidate.id].unknownObservations[channel] += 1;
            active.candidates[candidate.id].firstUnknownTime[channel] ??= asOf;
          }
          if (observed[channel] === "PASS" && !active.candidates[candidate.id][channel]) {
            active.candidates[candidate.id][channel] = buildSignal(coin, asOf, active.direction, observed, atr, item.future);
            active.reservedUntil = Math.max(active.reservedUntil, asOf + MAX_HORIZON);
            busyUntil = active.reservedUntil;
          }
        }
      }
    }
  }
  const candidates = Object.fromEntries(VALIDATION_CANDIDATES.map(candidate => [candidate.id,
    candidateSummary(opportunities, candidate.id, coins, rawCounts)]));
  for (const candidate of VALIDATION_CANDIDATES) {
    for (const coin of coins) candidates[candidate.id].byCoin[coin].rawDecisionCounts = perCoinRaw[coin][candidate.id];
  }
  return { period, dataQuality, candidates,
    opportunities: { count: opportunities.length, ignoredDuringEmbargo,
      successfulByHorizon: Object.fromEntries(Object.keys(HORIZONS).map(horizon => [horizon,
        opportunities.filter(opportunity => opportunity.outcomes[horizon].label === "TARGET_FIRST").length])),
      unknownOutcomesByHorizon: Object.fromEntries(Object.keys(HORIZONS).map(horizon => [horizon,
        opportunities.filter(opportunity => opportunity.outcomes[horizon].status !== "READY").length])),
      byCoin: Object.fromEntries(coins.map(coin => [coin,
        opportunities.filter(opportunity => opportunity.coin === coin).length])) },
    ...(includeEvents ? { events: opportunities } : {}) };
}

function prepareData(dataset, coins) {
  const requested = { startTime: time(dataset?.requested?.startTime), endTime: time(dataset?.requested?.endTime) };
  const collectedAt = collectionTime(dataset?.collectedAt);
  const upper = requested.endTime == null ? collectedAt : collectedAt == null
    ? requested.endTime : Math.min(requested.endTime, collectedAt);
  const prepared = {};
  const byCoin = {};
  const unavailableCoins = [];
  for (const coin of coins) {
    const source = dataset?.coins?.[coin];
    const frames = Object.fromEntries(Object.keys(TIMEFRAMES).map(interval =>
      [interval, indexedRows(source?.candlesByInterval?.[interval])]));
    const frameCoverage = {};
    const starts = [];
    const ends = [];
    let available = upper != null;
    for (const [interval, index] of Object.entries(frames)) {
      const duration = TIMEFRAMES[interval];
      const completed = index.rows.filter(row => row.t + duration <= upper);
      const unique = [...new Set(completed.map(row => row.t))];
      const firstOpenTime = unique[0] ?? null;
      const lastOpenTime = unique.at(-1) ?? null;
      const readyStart = unique.length >= EMA_CANDLE_COUNT ? unique[EMA_CANDLE_COUNT - 1] + duration : null;
      const readyEnd = lastOpenTime == null ? null : lastOpenTime + 2 * duration;
      let gaps = 0;
      for (let i = 1; i < unique.length; i += 1) gaps += Math.max(0, Math.round((unique[i] - unique[i - 1]) / duration) - 1);
      frameCoverage[interval] = { rows: index.rows.length + index.malformed.length,
        completedUniqueBars: unique.length, firstOpenTime, lastCloseTime: lastOpenTime == null ? null : lastOpenTime + duration - 1,
        missingBarsBetweenEndpoints: gaps, malformedTimestamps: index.malformed.length,
        earliestPossibleDecision: readyStart, latestPossibleDecisionExclusive: readyEnd };
      if (readyStart == null || readyEnd == null) available = false;
      else { starts.push(readyStart); ends.push(readyEnd); }
    }
    const lastFiveMinuteClose = frameCoverage["5m"].lastCloseTime;
    const startTime = available ? Math.ceil(Math.max(requested.startTime ?? 0, ...starts) / STEP) * STEP : null;
    // Include a decision exactly MAX_HORIZON before the last completed candle.
    const endTime = available ? Math.floor(Math.min(upper,
      ...ends, lastFiveMinuteClose + 1 - MAX_HORIZON + STEP) / STEP) * STEP : null;
    if (startTime == null || endTime == null || endTime <= startTime) available = false;
    byCoin[coin] = { status: available ? "AVAILABLE" : "UNKNOWN", frames: frameCoverage,
      evaluablePeriod: available ? { startTime, endTime } : null,
      collectionErrors: Array.isArray(source?.errors) ? source.errors : [],
      reason: available ? null : "insufficient_completed_candles_or_warmup" };
    if (available) prepared[coin] = { frames, future: forwardIndex(source.candlesByInterval["5m"], coin) };
    else unavailableCoins.push(coin);
  }
  const availableCoins = coins.filter(coin => prepared[coin]);
  const commonStart = availableCoins.length ? Math.max(...availableCoins.map(coin => byCoin[coin].evaluablePeriod.startTime)) : null;
  const commonEnd = availableCoins.length ? Math.min(...availableCoins.map(coin => byCoin[coin].evaluablePeriod.endTime)) : null;
  const commonPeriod = commonStart != null && commonEnd > commonStart ? { startTime: commonStart, endTime: commonEnd } : null;
  return { prepared, coverage: { requested, collectedAt, byCoin, availableCoins, unavailableCoins,
    commonPeriod, allRequestedCoinsAvailable: unavailableCoins.length === 0,
    commonPeriodScope: unavailableCoins.length ? "available_coins_only_provisional" : "all_requested_coins",
    missingRequestedHistoryMs: commonPeriod && requested.startTime != null
      ? Math.max(0, commonPeriod.startTime - requested.startTime) : null } };
}

function score(summary, coins) {
  const values = coins.map(coin => summary.byCoin[coin]?.joint.byHorizon["4h"]);
  if (!values.length || values.some(row => row?.falseSignalRate == null || row.missedOpportunityRate == null)) return null;
  return values.reduce((acc, row) => acc + (row.falseSignalRate + row.missedOpportunityRate) / 2, 0) / values.length;
}

function selectOnTraining(training, coins) {
  const baseline = training.candidates.baseline;
  const baselineScore = score(baseline, coins);
  const evaluated = VALIDATION_CANDIDATES.map(candidate => {
    const summary = training.candidates[candidate.id];
    const objective = score(summary, coins);
    const resolved = summary.joint.byHorizon["4h"].resolvedSignals;
    return { candidateId: candidate.id, score: objective, resolvedSignals: resolved,
      eligible: objective != null && resolved >= VALIDATION_DEFAULTS.minTrainingSignals };
  });
  const baselineEligible = evaluated[0].eligible;
  let selected = evaluated[0];
  if (baselineEligible) {
    for (const candidate of evaluated.slice(1)) {
      if (candidate.eligible && candidate.score < selected.score - 1e-12) selected = candidate;
    }
  }
  return { selectedCandidateId: selected.candidateId, selectionPeriod: "training_only",
    objective: "equal_coin_mean_of_half_false_signal_rate_plus_half_union_missed_opportunity_rate",
    baselineScore, selectedScore: selected.score, candidateScores: evaluated,
    trainingEvidenceStatus: baselineEligible ? "EVALUABLE" : "UNKNOWN",
    reason: baselineEligible ? selected.candidateId === "baseline" ? "no_training_improvement" : "training_objective_improved"
      : "insufficient_training_joint_signals_or_common_opportunities" };
}

/** Replay exact production analysis over strictly historical windows. Dataset
 * acquisition is separate; this function makes no network requests or writes. */
export function runSetupValidation(dataset, options = {}) {
  if (!options || typeof options !== "object" || Array.isArray(options) ||
      Object.keys(options).some(key => !["coins", "includeEvents"].includes(key))) {
    throw new TypeError("unsupported_validation_options");
  }
  if (Object.hasOwn(options, "includeEvents") && typeof options.includeEvents !== "boolean") {
    throw new TypeError("include_events_must_be_boolean");
  }
  if (Object.hasOwn(options, "coins") && (!Array.isArray(options.coins) || !options.coins.length ||
      options.coins.length > COINS.length || new Set(options.coins).size !== options.coins.length ||
      options.coins.some(coin => !COINS.includes(coin)))) {
    throw new TypeError("coins_must_be_a_unique_nonempty_subset_of_supported_markets");
  }
  const requestedCoins = options.coins ? [...options.coins] : [...COINS];
  const requestStart = time(dataset?.requested?.startTime);
  const requestEnd = time(dataset?.requested?.endTime);
  const metadataValid = dataset?.schemaVersion === 1 && requestStart != null && requestEnd != null && requestEnd > requestStart;
  // Invalid metadata must not trigger an accidental unbounded replay before
  // the error is reported. Valid requested ranges are intersected with actual
  // observed history and the collection clock by prepareData.
  const { prepared, coverage } = prepareData(metadataValid ? dataset : { ...dataset, coins: {} }, requestedCoins);
  const common = coverage.commonPeriod;
  const boundary = common ? Math.floor((common.startTime +
    (common.endTime - common.startTime) * VALIDATION_DEFAULTS.trainingFraction) / STEP) * STEP : null;
  const split = { boundary, trainingFraction: VALIDATION_DEFAULTS.trainingFraction,
    purgeMs: MAX_HORIZON,
    training: common ? { startTime: common.startTime, endTime: Math.max(common.startTime, boundary - MAX_HORIZON) } : null,
    holdout: common ? { startTime: boundary, endTime: common.endTime } : null,
    holdoutDays: common ? (common.endTime - boundary) / DAY : 0,
    sameBoundariesForAllCoins: true };
  const replayOptions = { includeEvents: options.includeEvents !== false };
  const training = replayPeriod(prepared, requestedCoins, split.training, replayOptions);
  // Selection is completed before holdout is evaluated. Neither holdout
  // returns nor the later holdout ranking enter candidate selection.
  const selection = selectOnTraining(training, requestedCoins);
  const holdout = replayPeriod(prepared, requestedCoins, split.holdout, replayOptions);
  const insufficientData = [];
  if (dataset?.schemaVersion !== 1) insufficientData.push("unsupported_dataset_schema");
  if (dataset?.source !== "hyperliquid") insufficientData.push("source_is_not_hyperliquid");
  if (coverage.requested.startTime == null || coverage.requested.endTime == null ||
      coverage.requested.endTime <= coverage.requested.startTime) insufficientData.push("invalid_requested_period");
  if (coverage.collectedAt == null) insufficientData.push("collection_time_unknown");
  if (coverage.unavailableCoins.length) insufficientData.push("one_or_more_requested_coins_unavailable");
  if (!common) insufficientData.push("no_common_evaluable_period");
  if (selection.trainingEvidenceStatus !== "EVALUABLE") insufficientData.push("insufficient_training_evidence");
  if (split.holdoutDays < VALIDATION_DEFAULTS.minHoldoutDays) insufficientData.push("holdout_shorter_than_14_days");
  const selectedHoldout = holdout.candidates[selection.selectedCandidateId];
  const selectedMetric = selectedHoldout.joint.byHorizon["4h"];
  if (selectedMetric.resolvedSignals < VALIDATION_DEFAULTS.minHoldoutSignals) insufficientData.push("fewer_than_30_resolved_holdout_joint_signals");
  const lowCountCoins = requestedCoins.filter(coin => selectedHoldout.byCoin[coin].joint.byHorizon["4h"].resolvedSignals < VALIDATION_DEFAULTS.minHoldoutSignalsPerCoin);
  if (lowCountCoins.length) insufficientData.push("fewer_than_5_resolved_holdout_joint_signals_in_one_or_more_coins");
  if (training.dataQuality.unknownPoints || holdout.dataQuality.unknownPoints) insufficientData.push("unknown_decision_windows_present");
  if ([training, holdout].some(period => period.candidates[selection.selectedCandidateId].rawDecisionCounts.joint.UNKNOWN > 0)) {
    insufficientData.push("unknown_joint_decision_windows_present");
  }
  if ([training, holdout].some(period => Object.keys(HORIZONS).some(horizon =>
    period.opportunities.unknownOutcomesByHorizon[horizon] > 0 || ["priceOnly", "joint"].some(channel =>
      period.candidates[selection.selectedCandidateId][channel].byHorizon[horizon].unknown > 0)))) {
    insufficientData.push("unknown_forward_outcomes_present");
  }
  const selectedScore = score(selectedHoldout, requestedCoins);
  const baselineScore = score(holdout.candidates.baseline, requestedCoins);
  selection.holdoutEvaluation = { selectedCandidateId: selection.selectedCandidateId,
    selectedScore, baselineScore,
    objectiveImproved: selectedScore == null || baselineScore == null ? null : selectedScore < baselineScore - 1e-12,
    lowCountCoins, evidenceStatus: insufficientData.length ? "UNKNOWN" : "EVALUABLE" };
  selection.decision = insufficientData.length ? "RETAIN_BASELINE_INSUFFICIENT_EVIDENCE"
    : selection.selectedCandidateId === "baseline" ? "RETAIN_BASELINE"
      : selection.holdoutEvaluation.objectiveImproved ? "PROMISING_CANDIDATE_REQUIRES_REVIEW" : "RETAIN_BASELINE_HOLDOUT_NOT_IMPROVED";
  selection.appliedToTrading = false;
  const candidatePolicies = VALIDATION_CANDIDATES.map(candidate => ({ ...candidate,
    values: { touchBandAtr: candidate.overrides.touchBandAtr ?? 0.25,
      maxConfirmationDistanceAtr: candidate.overrides.maxConfirmationDistanceAtr ?? 1,
      m15MinimumRatio: candidate.overrides.volume?.m15MinimumRatio ?? 1.5,
      m5MinimumRatio: candidate.overrides.volume?.m5MinimumRatio ?? 1.2 } }));
  return { schemaVersion: 1, validationVersion: "setup-validation-v1",
    status: insufficientData.length ? "UNKNOWN" : "EVALUATED", executionStatus: "COMPLETED",
    source: dataset?.source ?? "UNKNOWN", collectedAt: coverage.collectedAt,
    analysisOnly: true, thresholdsApproved: false, appliedToTrading: false,
    candidatePolicies, defaults: VALIDATION_DEFAULTS,
    methodology: {
      implementation: "buildSetupAnalysis(candlesByInterval, context, policyOverrides)",
      selectionBeforeHoldout: true, candidatesPredeclared: true, oneFactorAtATime: true,
      entry: "next_5m_open_at_decision_time_no_fees_or_execution_simulation",
      evaluationAtr: "last_14_completed_15m_true_ranges_with_prior_close_at_each_decision",
      barriers: "plus_1_atr_target_and_minus_1_atr_stop_first_hit",
      falseSignalRate: "stop_first_divided_by_target_first_plus_stop_first_excludes_timeout_ambiguous_unknown",
      excursionWindow: "entire_fixed_horizon_including_prices_after_first_barrier",
      sameCandleDualBarrier: "AMBIGUOUS_unless_opening_gap_resolves_first_barrier",
      opportunityUniverse: "union_of_all_candidate_price_PASS_events_not_all_market_opportunities",
      opportunityOutcome: "first_union_price_signal_next_open_and_decision_ATR_shared_by_all_candidates",
      missedOpportunityRate: "successful_common_opportunities_without_same_direction_signal_by_reference_target_bar_open_excludes_opportunities_with_UNKNOWN_observation_before_target_and_no_timely_signal",
      lateSignalTreatment: "signals_after_reference_target_bar_are_missed_opportunities_but_keep_their_own_forward_outcomes",
      endOfPeriodCensoring: "no_timely_signal_and_reference_target_after_the_observed_detection_window_is_UNKNOWN_not_a_miss",
      clustering: "first_union_price_signal_starts_4h_detection_window_each_candidate_first_signal_then_shared_embargo_until_last_accepted_signal_plus_4h",
      statisticalLimitation: "nonoverlapping_windows_reduce_duplicate_counting_but_do_not_prove_independence_or_out_of_sample_significance",
      thresholdsForEvidence: "predeclared_descriptive_minima_not_a_significance_test_or_trading_approval",
      missingData: "UNKNOWN_is_never_converted_to_FAIL_zero_loss_or_zero_missed_rate",
      holdoutHistory: "earlier_training_and_purge_candles_may_supply_causal_EMA_warmup_only",
      pairVolumeDependence: "5m_and_15m_volume_windows_overlap_and_are_not_independent_confirmations",
    },
    coverage, split, training, holdout, selection, insufficientData,
    byCoin: Object.fromEntries(requestedCoins.map(coin => [coin, {
      coverage: coverage.byCoin[coin],
      training: Object.fromEntries(VALIDATION_CANDIDATES.map(candidate => [candidate.id, training.candidates[candidate.id].byCoin[coin]])),
      holdout: Object.fromEntries(VALIDATION_CANDIDATES.map(candidate => [candidate.id, holdout.candidates[candidate.id].byCoin[coin]])),
    }])) };
}
